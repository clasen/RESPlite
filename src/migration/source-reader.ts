/**
 * Binary-safe reads from the source Redis, shared by import and verification.
 *
 * Replies are requested as Buffers through raw commands. The typed client methods
 * decode replies as UTF-8, so they only serve clients without `sendCommand`.
 */

import { asValue } from '../util/buffers.ts';
import { migrationConfig } from './config.ts';
import type { MigrationRedisClient } from './redis-client.ts';

export interface SourceHashField {
  field: Buffer;
  value: Buffer;
  /** Null when the field does not expire. */
  expiresAt: number | null;
}

export interface SourceZsetEntry {
  member: Buffer;
  score: number;
}

const withoutFieldTtl = new WeakSet<MigrationRedisClient>();

function toBuffer(value: unknown): Buffer {
  return asValue(Buffer.isBuffer(value) ? value : String(value));
}

/** Text keys stay strings, as MigrationRedisClient documents; only binary names need a Buffer. */
function keyArgument(key: Buffer): string | Buffer {
  const text = key.toString('utf8');
  return Buffer.from(text, 'utf8').equals(key) ? text : key;
}

function hasRawCommands(client: MigrationRedisClient): boolean {
  return typeof client.sendCommand === 'function';
}

async function rawArray(client: MigrationRedisClient, args: (string | Buffer)[]): Promise<unknown[]> {
  return (await client.sendCommand(args, { returnBuffers: true }) as unknown[] | null) ?? [];
}

/** Redis answers `unknown command`; a RESPLite source answers `command not supported yet`. */
function isUnknownCommand(error: unknown): boolean {
  return error instanceof Error && /unknown command|command not supported/i.test(error.message);
}

function parseScore(raw: unknown): number {
  const text = String(raw);
  if (/^\+?inf$/i.test(text)) return Infinity;
  if (/^-inf$/i.test(text)) return -Infinity;
  return Number(text);
}

function toZsetEntries(flat: unknown[]): SourceZsetEntry[] {
  const entries: SourceZsetEntry[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    entries.push({ member: toBuffer(flat[i]), score: parseScore(flat[i + 1]) });
  }
  return entries;
}

export async function scanSourceKeys(
  client: MigrationRedisClient,
  cursor: number,
  count: number
): Promise<{ cursor: number; keys: Buffer[] }> {
  let next: unknown;
  let keys: unknown[];
  if (hasRawCommands(client)) {
    [next, keys] = await rawArray(client, ['SCAN', String(cursor), 'COUNT', String(count)]) as [unknown, unknown[]];
  } else {
    const reply = await client.scan(cursor, { COUNT: count });
    [next, keys] = Array.isArray(reply) ? reply : [reply.cursor, reply.keys];
  }
  return { cursor: Number(String(next)), keys: keys.map(toBuffer) };
}

/** @returns the type in lower case; 'none' when the key does not exist. */
export async function readSourceType(client: MigrationRedisClient, key: Buffer): Promise<string> {
  return (await client.type(keyArgument(key))).toLowerCase();
}

/** @returns milliseconds left; -1 without expiry, -2 when the key does not exist. */
export function readSourcePttl(client: MigrationRedisClient, key: Buffer): Promise<number> {
  return client.pTTL(keyArgument(key));
}

export async function readSourceString(client: MigrationRedisClient, key: Buffer): Promise<Buffer | null> {
  const value = hasRawCommands(client)
    ? await client.sendCommand(['GET', key], { returnBuffers: true })
    : await client.get(keyArgument(key));
  return value == null ? null : toBuffer(value);
}

export async function readSourceHash(client: MigrationRedisClient, key: Buffer): Promise<SourceHashField[]> {
  if (!hasRawCommands(client)) {
    return Object.entries(await client.hGetAll(keyArgument(key)))
      .map(([field, value]) => ({ field: toBuffer(field), value: toBuffer(value), expiresAt: null }));
  }
  const flat = await rawArray(client, ['HGETALL', key]);
  const fields: SourceHashField[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    fields.push({ field: toBuffer(flat[i]), value: toBuffer(flat[i + 1]), expiresAt: null });
  }
  return withFieldTtls(client, key, fields);
}

/** Add each field's expiry and drop the fields that expired after they were read. */
async function withFieldTtls(
  client: MigrationRedisClient,
  key: Buffer,
  fields: SourceHashField[]
): Promise<SourceHashField[]> {
  if (withoutFieldTtl.has(client)) return fields;
  const live: SourceHashField[] = [];
  for (let start = 0; start < fields.length; start += migrationConfig.fieldTtlBatch) {
    const batch = fields.slice(start, start + migrationConfig.fieldTtlBatch);
    let ttls: unknown[];
    try {
      ttls = await rawArray(client, ['HPTTL', key, 'FIELDS', String(batch.length), ...batch.map(({ field }) => field)]);
    } catch (error) {
      // Servers older than Redis 7.4 have no field expiration, so there is nothing to copy.
      if (!isUnknownCommand(error)) throw error;
      withoutFieldTtl.add(client);
      return fields;
    }
    const now = Date.now();
    batch.forEach((entry, i) => {
      const ttl = Number(ttls[i] ?? -2);
      if (ttl !== -2) live.push({ ...entry, expiresAt: ttl === -1 ? null : now + ttl });
    });
  }
  return live;
}

export async function readSourceSet(client: MigrationRedisClient, key: Buffer): Promise<Buffer[]> {
  const members = hasRawCommands(client)
    ? await rawArray(client, ['SMEMBERS', key])
    : await client.sMembers(keyArgument(key));
  return members.map(toBuffer);
}

export async function readSourceList(client: MigrationRedisClient, key: Buffer): Promise<Buffer[]> {
  const items = hasRawCommands(client)
    ? await rawArray(client, ['LRANGE', key, '0', '-1'])
    : await client.lRange(keyArgument(key), 0, -1);
  return items.map(toBuffer);
}

/** Yield a sorted set in pages, so a very large one is never held in a single reply. */
export async function* readSourceZset(
  client: MigrationRedisClient,
  key: Buffer,
  scanCount: number
): AsyncGenerator<SourceZsetEntry[]> {
  if (!hasRawCommands(client)) {
    const entries = await client.zRangeWithScores(keyArgument(key), 0, -1);
    yield entries.map(({ value, score }) => ({ member: toBuffer(value), score: Number(score) }));
    return;
  }
  let cursor = '0';
  do {
    let reply: unknown[];
    try {
      reply = await rawArray(client, ['ZSCAN', key, cursor, 'COUNT', String(scanCount)]);
    } catch (error) {
      if (!isUnknownCommand(error)) throw error;
      yield toZsetEntries(await rawArray(client, ['ZRANGE', key, '0', '-1', 'WITHSCORES']));
      return;
    }
    cursor = String(reply[0]);
    yield toZsetEntries(reply[1] as unknown[]);
  } while (cursor !== '0');
}
