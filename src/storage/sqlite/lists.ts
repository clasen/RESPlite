/**
 * List storage: redis_list_meta + redis_list_items (SPEC_B).
 * Monotonic sequence per key; empty list = no meta row.
 */

import { KEY_TYPES } from './schema.ts';
import { runInTransaction } from './tx.ts';
import { asValue } from '../../util/buffers.ts';
import type Database from './driver.ts';
import type { KeysStorage } from './keys.ts';

interface ListMeta {
  headSeq: number;
  tailSeq: number;
}

export function createListsStorage(db: Database, keys: KeysStorage) {
  const getMetaStmt = db.prepare(
    'SELECT head_seq AS headSeq, tail_seq AS tailSeq FROM redis_list_meta WHERE key = ?'
  );
  const insertMetaStmt = db.prepare(
    'INSERT INTO redis_list_meta (key, head_seq, tail_seq) VALUES (?, ?, ?)'
  );
  const updateMetaStmt = db.prepare(
    'UPDATE redis_list_meta SET head_seq = ?, tail_seq = ? WHERE key = ?'
  );
  const deleteMetaStmt = db.prepare('DELETE FROM redis_list_meta WHERE key = ?');

  const insertItemStmt = db.prepare(
    'INSERT INTO redis_list_items (key, seq, value) VALUES (?, ?, ?)'
  );
  const deleteItemStmt = db.prepare(
    'DELETE FROM redis_list_items WHERE key = ? AND seq = ?'
  );
  const selectRangeStmt = db.prepare(
    'SELECT value FROM redis_list_items WHERE key = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC'
  );
  const selectBySeqStmt = db.prepare(
    'SELECT value FROM redis_list_items WHERE key = ? AND seq = ?'
  );
  const deleteRangeStmt = db.prepare(
    'DELETE FROM redis_list_items WHERE key = ? AND seq BETWEEN ? AND ?'
  );
  const deleteAllItemsStmt = db.prepare('DELETE FROM redis_list_items WHERE key = ?');
  const updateItemStmt = db.prepare(
    'UPDATE redis_list_items SET value = ? WHERE key = ? AND seq = ?'
  );
  const deleteBeforeSeqStmt = db.prepare(
    'DELETE FROM redis_list_items WHERE key = ? AND seq < ?'
  );
  const deleteAfterSeqStmt = db.prepare(
    'DELETE FROM redis_list_items WHERE key = ? AND seq > ?'
  );

  const findForwardStmt = db.prepare(
    'SELECT seq FROM redis_list_items WHERE key = ? AND value = ? ORDER BY seq ASC LIMIT ?'
  ).pluck();
  const findBackwardStmt = db.prepare(
    'SELECT seq FROM redis_list_items WHERE key = ? AND value = ? ORDER BY seq DESC LIMIT ?'
  ).pluck();
  const moveItemStmt = db.prepare('UPDATE redis_list_items SET seq = ? WHERE key = ? AND seq = ?');
  const copyRowsStmt = db.prepare(
    `INSERT INTO redis_list_items (key, seq, value)
     SELECT ?, seq, value FROM redis_list_items WHERE key = ?`
  );

  function getMeta(key: Buffer): ListMeta | null {
    return getMetaStmt.get(key) || null;
  }

  function length(meta: ListMeta | null): number {
    if (!meta) return 0;
    return meta.tailSeq - meta.headSeq + 1;
  }

  return {
    lpush(key: Buffer, values: Buffer[], options: { updatedAt?: number } = {}): number {
      if (!values || values.length === 0) return 0;
      return runInTransaction(db, () => {
        const now = options.updatedAt ?? Date.now();
        const keyMeta = keys.get(key);
        if (keyMeta) {
          if (keyMeta.type !== KEY_TYPES.LIST) {
            throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          }
        } else {
          keys.set(key, KEY_TYPES.LIST, { updatedAt: now });
        }

        const existing = getMeta(key);
        if (!existing) {
          // New list: LPUSH v1 v2 v3 -> [v3, v2, v1], seq 0,1,2
          const headSeq = 0;
          const tailSeq = values.length - 1;
          for (let i = 0; i < values.length; i++) {
            insertItemStmt.run(key, i, values[values.length - 1 - i]);
          }
          insertMetaStmt.run(key, headSeq, tailSeq);
        } else {
          const startSeq = existing.headSeq - values.length;
          for (let i = 0; i < values.length; i++) {
            insertItemStmt.run(key, startSeq + i, values[values.length - 1 - i]);
          }
          updateMetaStmt.run(startSeq, existing.tailSeq, key);
        }
        keys.bumpVersion(key);
        return length(getMeta(key));
      });
    },

    replace(key: Buffer, values: Buffer[], expiresAt: number | null, updatedAt: number): void {
      runInTransaction(db, () => {
        keys.delete(key);
        if (!values.length) return;
        keys.set(key, KEY_TYPES.LIST, { existingMeta: null, expiresAt, updatedAt });
        for (let i = 0; i < values.length; i++) insertItemStmt.run(key, i, values[i]);
        insertMetaStmt.run(key, 0, values.length - 1);
      });
    },

    rpush(key: Buffer, values: Buffer[], options: { updatedAt?: number } = {}): number {
      if (!values || values.length === 0) return 0;
      return runInTransaction(db, () => {
        const now = options.updatedAt ?? Date.now();
        const keyMeta = keys.get(key);
        if (keyMeta) {
          if (keyMeta.type !== KEY_TYPES.LIST) {
            throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
          }
        } else {
          keys.set(key, KEY_TYPES.LIST, { updatedAt: now });
        }

        const existing = getMeta(key);
        if (!existing) {
          const headSeq = 0;
          const tailSeq = values.length - 1;
          for (let i = 0; i < values.length; i++) {
            insertItemStmt.run(key, i, values[i]);
          }
          insertMetaStmt.run(key, headSeq, tailSeq);
        } else {
          const startSeq = existing.tailSeq + 1;
          for (let i = 0; i < values.length; i++) {
            insertItemStmt.run(key, startSeq + i, values[i]);
          }
          updateMetaStmt.run(existing.headSeq, startSeq + values.length - 1, key);
        }
        keys.bumpVersion(key);
        return length(getMeta(key));
      });
    },

    llen(key: Buffer): number {
      const meta = getMeta(key);
      return length(meta);
    },

    lrange(key: Buffer, start: number, stop: number): Buffer[] {
      const meta = getMeta(key);
      const len = length(meta);
      if (len === 0) return [];

      // Redis: 0-based, negative from end. Start clamps at 0, a negative stop
      // may fall below 0 so the range collapses, and stop caps at len-1.
      const s = start < 0 ? Math.max(0, len + start) : start;
      let e = stop < 0 ? len + stop : stop;
      if (s > e || s >= len) return [];
      e = Math.min(e, len - 1);

      const seqStart = meta!.headSeq + s;
      const seqStop = meta!.headSeq + e;
      const rows = selectRangeStmt.all(key, seqStart, seqStop);
      return rows.map((r) => r.value);
    },

    lindex(key: Buffer, index: number): Buffer | null {
      const meta = getMeta(key);
      const len = length(meta);
      if (len === 0) return null;
      const i = index < 0 ? len + index : index;
      if (i < 0 || i >= len) return null;
      const seq = meta!.headSeq + i;
      const row = selectBySeqStmt.get(key, seq);
      return row ? row.value : null;
    },

    lpop(key: Buffer, count: number | null = null): Buffer | Buffer[] | null {
      const meta = getMeta(key);
      const len = length(meta);
      if (len === 0) return count != null && count > 0 ? [] : null;

      if (count == null) {
        return runInTransaction(db, () => {
          const seq = meta!.headSeq;
          const row = selectBySeqStmt.get(key, seq);
          const value = row ? row.value : null;
          deleteItemStmt.run(key, seq);
          const newHead = meta!.headSeq + 1;
          if (newHead > meta!.tailSeq) {
            deleteMetaStmt.run(key);
            keys.delete(key);
          } else {
            updateMetaStmt.run(newHead, meta!.tailSeq, key);
            keys.bumpVersion(key);
          }
          return value;
        });
      }

      return runInTransaction(db, () => {
        const take = Math.min(count, len);
        const seqEnd = meta!.headSeq + take - 1;
        const rows = selectRangeStmt.all(key, meta!.headSeq, seqEnd);
        const values = rows.map((r) => r.value);
        deleteRangeStmt.run(key, meta!.headSeq, seqEnd);
        const newHead = meta!.headSeq + take;
        if (newHead > meta!.tailSeq) {
          deleteMetaStmt.run(key);
          keys.delete(key);
        } else {
          updateMetaStmt.run(newHead, meta!.tailSeq, key);
          keys.bumpVersion(key);
        }
        return values;
      });
    },

    rpop(key: Buffer, count: number | null = null): Buffer | Buffer[] | null {
      const meta = getMeta(key);
      const len = length(meta);
      if (len === 0) return count != null && count > 0 ? [] : null;

      if (count == null) {
        return runInTransaction(db, () => {
          const seq = meta!.tailSeq;
          const row = selectBySeqStmt.get(key, seq);
          const value = row ? row.value : null;
          deleteItemStmt.run(key, seq);
          const newTail = meta!.tailSeq - 1;
          if (meta!.headSeq > newTail) {
            deleteMetaStmt.run(key);
            keys.delete(key);
          } else {
            updateMetaStmt.run(meta!.headSeq, newTail, key);
            keys.bumpVersion(key);
          }
          return value;
        });
      }

      return runInTransaction(db, () => {
        const take = Math.min(count, len);
        const seqStart = meta!.tailSeq - take + 1;
        const rows = selectRangeStmt.all(key, seqStart, meta!.tailSeq);
        // Redis returns rightmost (tail) first, so reverse the order
        const values = rows.map((r) => r.value).reverse();
        deleteRangeStmt.run(key, seqStart, meta!.tailSeq);
        const newTail = meta!.tailSeq - take;
        if (meta!.headSeq > newTail) {
          deleteMetaStmt.run(key);
          keys.delete(key);
        } else {
          updateMetaStmt.run(meta!.headSeq, newTail, key);
          keys.bumpVersion(key);
        }
        return values;
      });
    },

    lrem(key: Buffer, count: number, element: Buffer | string): number {
      return runInTransaction(db, () => {
        const meta = getMeta(key);
        if (!meta) return 0;

        const value = asValue(element);
        const seqs: number[] = count < 0
          ? findBackwardStmt.all(key, value, -count).reverse()
          : findForwardStmt.all(key, value, count === 0 ? -1 : count);
        if (seqs.length === 0) return 0;
        for (const seq of seqs) deleteItemStmt.run(key, seq);

        const removed = seqs.length;
        if (removed === length(meta)) {
          deleteMetaStmt.run(key);
          keys.delete(key);
          return removed;
        }
        // Close the gaps by moving the items on the side that has fewer of them.
        if (seqs[removed - 1] - meta.headSeq < meta.tailSeq - seqs[0]) {
          let gap = removed - 1;
          for (let seq = seqs[gap] - 1; seq >= meta.headSeq; seq--) {
            if (gap > 0 && seq === seqs[gap - 1]) gap--;
            else moveItemStmt.run(seq + removed - gap, key, seq);
          }
          updateMetaStmt.run(meta.headSeq + removed, meta.tailSeq, key);
        } else {
          let gap = 0;
          for (let seq = seqs[0] + 1; seq <= meta.tailSeq; seq++) {
            if (gap < removed - 1 && seq === seqs[gap + 1]) gap++;
            else moveItemStmt.run(seq - gap - 1, key, seq);
          }
          updateMetaStmt.run(meta.headSeq, meta.tailSeq - removed, key);
        }
        keys.bumpVersion(key);
        return removed;
      });
    },

    lset(key: Buffer, index: number, value: Buffer): void {
      return runInTransaction(db, () => {
        const meta = getMeta(key);
        const len = length(meta);
        if (len === 0) throw new Error('ERR no such key');
        const idx = parseInt(String(index), 10);
        if (Number.isNaN(idx)) throw new Error('ERR index out of range');
        const i = idx < 0 ? len + idx : idx;
        if (i < 0 || i >= len) throw new Error('ERR index out of range');
        const seq = meta!.headSeq + i;
        const r = updateItemStmt.run(value, key, seq);
        if (r.changes === 0) throw new Error('ERR index out of range');
        keys.bumpVersion(key);
      });
    },

    ltrim(key: Buffer, start: number, stop: number): void {
      return runInTransaction(db, () => {
        const meta = getMeta(key);
        const len = length(meta);
        if (len === 0) return;

        const s = start < 0 ? Math.max(0, len + start) : start;
        let e = stop < 0 ? len + stop : stop;
        if (s > e || s >= len) {
          deleteAllItemsStmt.run(key);
          deleteMetaStmt.run(key);
          keys.delete(key);
          return;
        }
        e = Math.min(e, len - 1);

        const newHead = meta!.headSeq + s;
        const newTail = meta!.headSeq + e;
        deleteBeforeSeqStmt.run(key, newHead);
        deleteAfterSeqStmt.run(key, newTail);
        updateMetaStmt.run(newHead, newTail, key);
        keys.bumpVersion(key);
      });
    },

    /** Copy list from oldKey to newKey. Caller ensures newKey exists in redis_keys. */
    copyKey(oldKey: Buffer, newKey: Buffer): void {
      const meta = getMeta(oldKey);
      if (!meta) return;
      insertMetaStmt.run(newKey, meta.headSeq, meta.tailSeq);
      copyRowsStmt.run(newKey, oldKey);
    },
  };
}

export type ListsStorage = ReturnType<typeof createListsStorage>;
