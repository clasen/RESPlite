/**
 * DECRBY key decrement - subtract integer from key.
 */

import type { CommandReply, Engine } from '../types.ts';

export function handleDecrby(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length !== 2) {
    return { error: 'ERR wrong number of arguments for \'DECRBY\' command' };
  }
  try {
    const n = engine.decrby(args[0], args[1]);
    return n;
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message : String(e);
    return { error: msg.startsWith('ERR ') ? msg : msg.startsWith('WRONGTYPE') ? msg : 'ERR ' + msg };
  }
}
