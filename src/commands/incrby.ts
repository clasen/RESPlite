/**
 * INCRBY key increment - add integer to key.
 */

import type { CommandReply, Engine } from '../types.ts';

export function handleIncrby(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length !== 2) {
    return { error: 'ERR wrong number of arguments for \'INCRBY\' command' };
  }
  try {
    const n = engine.incrby(args[0], args[1]);
    return n;
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message : String(e);
    return { error: msg.startsWith('ERR ') ? msg : msg.startsWith('WRONGTYPE') ? msg : 'ERR ' + msg };
  }
}
