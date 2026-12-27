/**
 * RPOP key [count]
 */

import { parsePopCount } from '../util/integers.ts';
import type { CommandReply, Engine } from '../types.ts';

export function handleRpop(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length < 1 || args.length > 2) {
    return { error: 'ERR wrong number of arguments for \'RPOP\' command' };
  }
  try {
    const count = args.length === 2 ? parsePopCount(args[1]) : null;
    const result = engine.rpop(args[0], count);
    return result;
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message : String(e);
    return { error: msg.startsWith('ERR ') ? msg : msg.startsWith('WRONGTYPE') ? msg : 'ERR ' + msg };
  }
}
