/**
 * RESP2 parser. Binary-safe: bulk strings returned as Buffer.
 * Handles fragmented input and multiple complete commands per chunk.
 * Does not consume buffer until a full value is parsed.
 */

import { TYPES, CRLF_BUF } from './types.ts';

/** A value decoded from the wire. */
export type ParsedValue = string | number | Buffer | null | { error: string } | ParsedValue[];

/**
 * Try to parse one RESP value from buffer at offset.
 * @returns value and end offset, or null if incomplete
 */
export function tryParseValue(buf: Buffer, i: number): { value: ParsedValue; end: number } | null {
  return parseValue(buf, i);
}

/** The byte stream is not valid RESP, so the reader cannot find the next command. */
export class ProtocolError extends Error {}

function parseLength(buf: Buffer, start: number, end: number, kind: string): number {
  const text = buf.toString('latin1', start, end);
  if (!/^(?:-1|\d{1,10})$/.test(text)) throw new ProtocolError(`ERR Protocol error: invalid ${kind} length`);
  return Number(text);
}

interface ArrayProgress {
  items: ParsedValue[];
  position: number;
}

function parseValue(buf: Buffer, i: number, progress?: ArrayProgress): { value: ParsedValue; end: number } | null {
  if (i >= buf.length) return null;
  const type = String.fromCharCode(buf[i]);
  const lineEnd = buf.indexOf(CRLF_BUF, i + 1);
  if (lineEnd === -1) return null;

  if (type === TYPES.SIMPLE_STRING || type === TYPES.ERROR) {
    const line = buf.subarray(i + 1, lineEnd).toString('utf8');
    return { value: type === TYPES.ERROR ? { error: line } : line, end: lineEnd + 2 };
  }

  if (type === TYPES.INTEGER) {
    const line = buf.subarray(i + 1, lineEnd).toString('ascii');
    return { value: parseInt(line, 10), end: lineEnd + 2 };
  }

  if (type === TYPES.BULK_STRING) {
    const len = parseLength(buf, i + 1, lineEnd, 'bulk');
    const payloadStart = lineEnd + 2;
    if (len === -1) return { value: null, end: payloadStart };
    if (buf.length < payloadStart + len + 2) return null;
    const bulk = Buffer.from(buf.subarray(payloadStart, payloadStart + len));
    return { value: bulk, end: payloadStart + len + 2 };
  }

  if (type === TYPES.ARRAY) {
    const count = parseLength(buf, i + 1, lineEnd, 'multibulk');
    let pos = lineEnd + 2;
    if (count === -1) return { value: null, end: pos };
    const arr = progress?.items ?? [];
    if (progress?.position) pos = progress.position;
    for (let k = arr.length; k < count; k++) {
      const next = parseValue(buf, pos);
      if (next === null) {
        if (progress) progress.position = pos;
        return null;
      }
      arr.push(next.value);
      pos = next.end;
    }
    return { value: arr, end: pos };
  }

  return null;
}

const EMPTY = Buffer.alloc(0);

export class RESPReader {
  buffer: Buffer = EMPTY;
  /** Set by parseCommands when the stream is malformed; nothing after it can be parsed. */
  protocolError: ProtocolError | null = null;
  #storage: Buffer = EMPTY;
  #progress: ArrayProgress = { items: [], position: 0 };

  /** Borrow complete input chunks and grow private storage only for fragmented frames. */
  feed(chunk: Buffer): void {
    if (!chunk?.length) return;
    if (!this.buffer.length) {
      this.buffer = chunk;
      return;
    }
    const used = this.buffer.length;
    const required = used + chunk.length;
    if (this.#storage.length < required) {
      const storage = Buffer.allocUnsafe(Math.max(required, used * 2));
      this.buffer.copy(storage);
      this.#storage = storage;
    }
    chunk.copy(this.#storage, used);
    this.buffer = this.#storage.subarray(0, required);
  }

  /**
   * Parse one RESP value from current buffer. Only consumes buffer when a full value is parsed.
   */
  parseOne(): { value: ParsedValue; done: boolean } {
    const result = parseValue(this.buffer, 0, this.#progress);
    if (result === null) return { value: null, done: false };
    this.#progress = { items: [], position: 0 };
    this.buffer = result.end === this.buffer.length ? EMPTY : this.buffer.subarray(result.end);
    this.#storage = EMPTY;
    return { value: result.value, done: true };
  }

  /**
   * Parse all complete commands from the buffer. Each command is an array of Buffer (args).
   * Commands before a malformed one are still returned.
   * @returns array of commands
   */
  parseCommands(): Buffer[][] {
    const commands: Buffer[][] = [];
    while (this.buffer.length) {
      let result: ReturnType<RESPReader['parseOne']>;
      try {
        result = this.parseOne();
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        this.protocolError = error;
        break;
      }
      if (!result.done) break;
      if (result.value != null && Array.isArray(result.value)) {
        const args = result.value.map((v) =>
          Buffer.isBuffer(v) ? v : v != null ? Buffer.from(String(v)) : Buffer.alloc(0)
        );
        commands.push(args);
      }
    }
    return commands;
  }
}
