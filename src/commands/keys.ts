/**
 * KEYS pattern - return all keys matching the glob pattern.
 */

import type { CommandReply, Engine } from '../types.ts';

function escapeRegexChar(ch: string): string {
  return /[\\^$+?.()|{}]/.test(ch) ? '\\' + ch : ch;
}

function globToRegExp(glob: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '\\') {
      if (i + 1 < glob.length) {
        out += escapeRegexChar(glob[i + 1]);
        i += 2;
      } else {
        out += '\\\\';
        i += 1;
      }
      continue;
    }
    if (ch === '*') {
      out += '.*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '.';
      i += 1;
      continue;
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

export function handleKeys(engine: Engine, args: Buffer[]): CommandReply {
  if (!args || args.length !== 1) {
    return { error: 'ERR wrong number of arguments for \'KEYS\' command' };
  }
  const pattern = args[0].toString('utf8');
  const matcher = globToRegExp(pattern);
  const matches = [];

  let cursor = 0;
  do {
    const scanned = engine.scan(cursor, { count: 256 });
    for (const key of scanned.keys) {
      if (pattern === '*' || matcher.test(key.toString('utf8'))) matches.push(key);
    }
    cursor = scanned.cursor;
  } while (cursor !== 0);

  return matches;
}
