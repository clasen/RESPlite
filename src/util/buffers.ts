/**
 * Helpers for binary-safe key/value handling (Buffer as default).
 */

/**
 * node:sqlite binds an empty view without backing memory as NULL, which any empty Buffer
 * becomes once its `buffer` is read, as sockets do. A view into allocated memory never does.
 */
export const EMPTY_BUFFER = Buffer.alloc(1).subarray(1);

/**
 * Coerce value to a Buffer that is safe to store. Accepts string or Buffer.
 */
export function toBuffer(value: string | Buffer): Buffer {
  if (Buffer.isBuffer(value)) return value.length === 0 ? EMPTY_BUFFER : value;
  if (typeof value === 'string') return value === '' ? EMPTY_BUFFER : Buffer.from(value, 'utf8');
  throw new TypeError('Value must be string or Buffer');
}

/**
 * Coerce value to Buffer for storage. Null/undefined not allowed for values.
 */
export function asKey(value: string | Buffer): Buffer {
  return toBuffer(value);
}

/**
 * Same as toBuffer; alias for value coercion.
 */
export function asValue(value: string | Buffer): Buffer {
  return toBuffer(value);
}
