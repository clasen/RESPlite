/**
 * SQLite driver on node:sqlite, which both Node and Bun provide.
 * Exposes the small statement/transaction surface RESPLite uses and returns BLOB
 * columns as Buffer (node:sqlite returns Uint8Array).
 */

import { DatabaseSync } from 'node:sqlite';
import type { DatabaseSyncOptions, SQLInputValue, StatementResultingChanges, StatementSync } from 'node:sqlite';

/** Column value as read back: BLOBs become Buffers, INTEGERs are BigInt with safeIntegers(). */
export type SqlValue = null | number | bigint | string | Buffer;
/**
 * A row keyed by column name. Columns are typed `any` because each query
 * defines its own shape; storage modules narrow them at the call site.
 */
export type Row = Record<string, any>;
export type { SQLInputValue };

/**
 * node:sqlite binds an empty view without backing memory as NULL, which any empty Buffer
 * becomes once its `buffer` is read, as sockets do. A view into allocated memory never does.
 */
const EMPTY_BLOB = Buffer.alloc(1).subarray(1);

function bindable(params: SQLInputValue[]): SQLInputValue[] {
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (typeof param === 'object' && param?.byteLength === 0) params[i] = EMPTY_BLOB;
  }
  return params;
}

function toBuffer(value: unknown): SqlValue {
  if (!(value instanceof Uint8Array) || Buffer.isBuffer(value)) return value as SqlValue;
  if (value.byteLength === 0) return Buffer.alloc(0);
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function normalizeValues(values: unknown[]): SqlValue[] {
  for (let i = 0; i < values.length; i++) values[i] = toBuffer(values[i]);
  return values as SqlValue[];
}

/**
 * Statements always read rows as arrays: building plain objects from column
 * names is faster than copying node:sqlite's null-prototype row objects.
 */
export class Statement {
  #stmt: StatementSync;
  #mode: 'object' | 'raw' | 'pluck' = 'object';
  #names: string[] | null = null;

  constructor(stmt: StatementSync) {
    this.#stmt = stmt;
    stmt.setReturnArrays(true);
  }

  /** Return only the first column of each row. */
  pluck(toggle = true): this {
    this.#mode = toggle ? 'pluck' : 'object';
    return this;
  }

  /** Return rows as arrays of column values. */
  raw(toggle = true): this {
    this.#mode = toggle ? 'raw' : 'object';
    return this;
  }

  #toRow(values: unknown[]): any {
    if (this.#mode === 'pluck') return toBuffer(values[0]);
    if (this.#mode === 'raw') return normalizeValues(values);
    const names = (this.#names ??= this.#stmt.columns().map((column) => column.name));
    const row: Row = {};
    for (let i = 0; i < names.length; i++) row[names[i]] = toBuffer(values[i]);
    return row;
  }

  /** Read INTEGER columns as BigInt. */
  safeIntegers(toggle = true): this {
    this.#stmt.setReadBigInts(toggle);
    return this;
  }

  run(...params: SQLInputValue[]): StatementResultingChanges {
    return this.#stmt.run(...bindable(params));
  }

  /** Row object, value array (raw) or first column (pluck); undefined when no row matches. */
  get(...params: SQLInputValue[]): any {
    const values = this.#stmt.get(...bindable(params)) as unknown[] | undefined;
    return values === undefined ? undefined : this.#toRow(values);
  }

  /** Rows one at a time; breaking out of the loop resets the statement. */
  *iterate(...params: SQLInputValue[]): Generator<any, void, undefined> {
    for (const values of this.#stmt.iterate(...bindable(params))) yield this.#toRow(values as unknown as unknown[]);
  }

  all(...params: SQLInputValue[]): any[] {
    const rows = this.#stmt.all(...bindable(params)) as unknown[];
    for (let i = 0; i < rows.length; i++) rows[i] = this.#toRow(rows[i] as unknown[]);
    return rows;
  }
}

type AnyFunction = (...args: any[]) => any;

const SQLITE_BUSY = 5;

/** Another connection held the database lock for longer than busy_timeout. */
export function isDatabaseBusy(error: unknown): boolean {
  // Extended result codes keep the primary code in the low byte.
  return error instanceof Error && ((error as { errcode?: number }).errcode! & 0xff) === SQLITE_BUSY;
}

export default class Database {
  #db: DatabaseSync;
  #savepointDepth = 0;
  /** Undo callbacks per open transaction level: [outer transaction, savepoint 1, ...]. */
  #rollbackFrames: (() => void)[][] = [];
  readonly name: string;

  /**
   * @param filename - Database file path or ':memory:'
   */
  constructor(filename: string, options: DatabaseSyncOptions = {}) {
    this.#db = new DatabaseSync(filename, { enableForeignKeyConstraints: false, ...options });
    this.name = filename;
  }

  prepare(sql: string): Statement {
    return new Statement(this.#db.prepare(sql));
  }

  exec(sql: string): this {
    this.#db.exec(sql);
    return this;
  }

  get inTransaction(): boolean {
    return this.#db.isTransaction;
  }

  /**
   * Register undo for in-memory state that mirrors a write just made. It runs if the
   * enclosing transaction or savepoint rolls back; outside a transaction the write is
   * already committed and nothing is registered.
   */
  onRollback(undo: () => void): void {
    const frame = this.#rollbackFrames.at(-1);
    if (frame && this.#db.isTransaction) frame.push(undo);
  }

  #runUndo(frame: (() => void)[]): void {
    for (let i = frame.length - 1; i >= 0; i--) frame[i]();
  }

  /**
   * Wrap fn so each call runs in a transaction; nested calls use savepoints.
   * The `.immediate` variant takes the write lock at BEGIN.
   */
  transaction<F extends AnyFunction>(fn: F): F & { immediate: F } {
    const wrapped = this.#wrapTransaction(fn, 'BEGIN') as F & { immediate: F };
    wrapped.immediate = this.#wrapTransaction(fn, 'BEGIN IMMEDIATE');
    return wrapped;
  }

  #wrapTransaction<F extends AnyFunction>(fn: F, begin: string): F {
    const db = this.#db;
    return ((...args: Parameters<F>): ReturnType<F> => {
      const nested = db.isTransaction;
      const savepoint = `resplite_sp_${this.#savepointDepth}`;
      if (nested) {
        db.exec(`SAVEPOINT ${savepoint}`);
        this.#savepointDepth++;
      } else {
        db.exec(begin);
      }
      const frame: (() => void)[] = [];
      this.#rollbackFrames.push(frame);
      try {
        const result = fn(...args);
        db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
        this.#rollbackFrames.pop();
        if (nested) this.#rollbackFrames.at(-1)!.push(...frame);
        return result;
      } catch (err) {
        this.#rollbackFrames.pop();
        // SQLite may already have rolled back the whole transaction (e.g. SQLITE_FULL);
        // every level still undoes its own frame as the error propagates.
        if (db.isTransaction) {
          if (nested) db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
          else db.exec('ROLLBACK');
        }
        this.#runUndo(frame);
        throw err;
      } finally {
        if (nested) this.#savepointDepth--;
      }
    }) as F;
  }

  close(): void {
    this.#db.close();
  }
}
