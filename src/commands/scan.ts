/**
 * SCAN cursor [MATCH pattern] [COUNT count] [TYPE type] - returns [nextCursor, keys].
 */

import { parseScanArguments } from './scan-arguments.ts';
import type { CommandReply, Engine } from '../types.ts';

export function handleScan(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length < 1) {
    return { error: 'ERR wrong number of arguments for \'SCAN\' command' };
  }
  const parsed = parseScanArguments(args, 'TYPE');
  if (parsed.error) return parsed;
  const { cursor: next, keys } = engine.scan(parsed.cursor, parsed);
  return [String(next), keys];
}
