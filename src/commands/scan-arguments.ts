const UNSIGNED_INTEGER = /^\d+$/;
const INTEGER = /^-?\d+$/;

interface ScanArguments {
  error?: undefined;
  cursor: number;
  match?: Buffer;
  count?: number;
  type?: string;
  noValues?: boolean;
}

/**
 * Parse `cursor [MATCH pattern] [COUNT count]` plus the one option each scan command adds.
 */
export function parseScanArguments(
  args: Buffer[],
  ownOption: 'TYPE' | 'NOVALUES',
): ScanArguments | { error: `ERR ${string}` } {
  const cursorText = args[0].toString('latin1');
  const cursor = Number(cursorText);
  if (!UNSIGNED_INTEGER.test(cursorText) || !Number.isSafeInteger(cursor)) return { error: 'ERR invalid cursor' };

  const parsed: ScanArguments = { cursor };
  for (let index = 1; index < args.length; index++) {
    const option = args[index].toString('latin1').toUpperCase();
    const hasValue = index + 1 < args.length;
    if (option === 'MATCH' && hasValue) {
      parsed.match = args[++index];
    } else if (option === 'COUNT' && hasValue) {
      const countText = args[++index].toString('latin1');
      const count = Number(countText);
      if (!INTEGER.test(countText) || !Number.isSafeInteger(count)) {
        return { error: 'ERR value is not an integer or out of range' };
      }
      if (count < 1) return { error: 'ERR syntax error' };
      parsed.count = count;
    } else if (option === 'TYPE' && ownOption === 'TYPE' && hasValue) {
      parsed.type = args[++index].toString('latin1');
    } else if (option === 'NOVALUES' && ownOption === 'NOVALUES') {
      parsed.noValues = true;
    } else {
      return { error: 'ERR syntax error' };
    }
  }
  return parsed;
}
