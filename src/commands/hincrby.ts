/**
 * HINCRBY key field increment
 */

import type { CommandReply, Engine } from '../types.ts';

export function handleHincrby(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length !== 3) {
    return { error: 'ERR wrong number of arguments for \'HINCRBY\' command' };
  }
  try {
    const n = engine.hincrby(args[0], args[1], args[2]);
    return n;
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message : String(e);
    return { error: msg.startsWith('ERR ') ? msg : msg.startsWith('WRONGTYPE') ? msg : 'ERR ' + msg };
  }
}
