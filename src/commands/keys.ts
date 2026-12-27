/**
 * KEYS pattern - return all keys matching the glob pattern.
 */

import type { CommandReply, Engine } from '../types.ts';

export function handleKeys(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length !== 1) {
    return { error: 'ERR wrong number of arguments for \'KEYS\' command' };
  }
  const matches: Buffer[] = [];
  let cursor = 0;
  do {
    const page = engine.scan(cursor, { count: 256, match: args[0] });
    matches.push(...page.keys);
    cursor = page.cursor;
  } while (cursor !== 0);
  return matches;
}
