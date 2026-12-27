import { commandError } from './hash-field-expiration.ts';
import { parseScanArguments } from './scan-arguments.ts';
import type { CommandReply, Engine } from '../types.ts';

export function handleHscan(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length < 2) {
    return { error: "ERR wrong number of arguments for 'HSCAN' command" };
  }
  const parsed = parseScanArguments(args.slice(1), 'NOVALUES');
  if (parsed.error) return parsed;

  try {
    const result = engine.hscan(args[0], parsed.cursor, parsed);
    return [String(result.cursor), result.values];
  } catch (error) {
    return commandError(error);
  }
}
