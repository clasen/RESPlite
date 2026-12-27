const MIN_INTEGER = -9223372036854775808n;
const MAX_INTEGER = 9223372036854775807n;

/** Parse a Redis signed 64-bit integer for indexing and range limits. */
export function parseInteger(raw: Buffer | string | number | bigint): number {
  return Number(parseInteger64(raw));
}

/** Parse without losing precision before expiry arithmetic or SQLite binding. */
export function parseInteger64(raw: Buffer | string | number | bigint): bigint {
  const text = String(raw);
  if (!/^(?:0|-?[1-9][0-9]*)$/.test(text) || text.length > 20) {
    throw new Error('ERR value is not an integer or out of range');
  }
  const value = BigInt(text);
  if (value < MIN_INTEGER || value > MAX_INTEGER) {
    throw new Error('ERR value is not an integer or out of range');
  }
  return value;
}

/** Parse the count of a pop command. Anything but a non-negative integer is NaN, which the engine rejects. */
export function parsePopCount(raw: Buffer): number {
  const text = raw.toString('latin1');
  return /^(?:0|[1-9]\d{0,18})$/.test(text) ? Number(text) : NaN;
}

export function addInteger64(value: bigint, delta: bigint): bigint {
  const result = value + delta;
  if (result < MIN_INTEGER || result > MAX_INTEGER) {
    throw new Error('ERR increment or decrement would overflow');
  }
  return result;
}

export function numberIfSafe(value: number | bigint): number | bigint {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}
