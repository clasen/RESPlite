/**
 * Import a single key from Redis into RespLite storages (shared by bulk and delta apply).
 * SPEC_F §F.7.1, F.8.2.
 */

import { asKey } from '../util/buffers.ts';
import { runInTransaction } from '../storage/sqlite/tx.ts';
import {
  readSourceHash,
  readSourceList,
  readSourcePttl,
  readSourceSet,
  readSourceString,
  readSourceType,
  readSourceZset,
} from './source-reader.ts';
import type Database from '../storage/sqlite/driver.ts';
import type { createKeysStorage } from '../storage/sqlite/keys.ts';
import type { createStringsStorage } from '../storage/sqlite/strings.ts';
import type { createHashesStorage } from '../storage/sqlite/hashes.ts';
import type { createSetsStorage } from '../storage/sqlite/sets.ts';
import type { createListsStorage } from '../storage/sqlite/lists.ts';
import type { createZsetsStorage } from '../storage/sqlite/zsets.ts';
import type { MigrationRedisClient } from './redis-client.ts';

/** Destination storages a key is written to. */
export interface ImportStorages {
  db: Database;
  keys: ReturnType<typeof createKeysStorage>;
  strings: ReturnType<typeof createStringsStorage>;
  hashes: ReturnType<typeof createHashesStorage>;
  sets: ReturnType<typeof createSetsStorage>;
  lists: ReturnType<typeof createListsStorage>;
  zsets: ReturnType<typeof createZsetsStorage>;
}

export interface ImportKeyOptions {
  now?: number;
  zsetScanCount?: number;
}

export interface ImportKeyResult {
  ok: boolean;
  skipped?: boolean;
  /** Set with `skipped` when the key no longer exists in Redis. */
  missing?: boolean;
  error?: boolean;
  /** Why the import failed; set with `error`. */
  message?: string;
  bytes?: number;
}

const SUPPORTED_TYPES = new Set(['string', 'hash', 'set', 'list', 'zset']);

const MISSING: ImportKeyResult = { ok: false, skipped: true, missing: true };

/**
 * Fetch one key from Redis and replace it in the destination. Idempotent: whatever the
 * destination held under that name, of any type, is gone once the first write commits.
 */
export async function importKeyFromRedis(
  redisClient: MigrationRedisClient,
  keyName: string | Buffer,
  storages: ImportStorages,
  options: ImportKeyOptions = {}
): Promise<ImportKeyResult> {
  const now = options.now ?? Date.now();
  const zsetScanCount = Number.isFinite(options.zsetScanCount)
    ? Math.max(10, Math.floor(options.zsetScanCount as number))
    : 1000;
  const { db, keys, strings, hashes, sets, lists, zsets } = storages;
  const key = asKey(keyName);

  try {
    const [type, pttl] = await Promise.all([readSourceType(redisClient, key), readSourcePttl(redisClient, key)]);
    if (type === 'none') return MISSING;
    if (!SUPPORTED_TYPES.has(type)) return { ok: false, skipped: true };

    if (pttl === -2) return MISSING;
    const expiresAt = pttl >= 0 ? now + pttl : null;
    let bytes = key.length;

    if (type === 'string') {
      const value = await readSourceString(redisClient, key);
      if (value === null) return MISSING;
      bytes += value.length;
      runInTransaction(db, () => {
        keys.delete(key);
        strings.set(key, value, { expiresAt, updatedAt: now });
      });
    } else if (type === 'hash') {
      const fields = await readSourceHash(redisClient, key);
      if (fields.length === 0) return MISSING;
      for (const { field, value } of fields) bytes += field.length + value.length;
      runInTransaction(db, () => {
        keys.delete(key);
        hashes.setMultiple(key, fields.flatMap(({ field, value }) => [field, value]), { updatedAt: now });
        for (const field of fields) {
          if (field.expiresAt !== null) hashes.setFieldExpire(key, field.field, field.expiresAt);
        }
        keys.setExpires(key, expiresAt, now);
      });
    } else if (type === 'set') {
      const members = await readSourceSet(redisClient, key);
      if (members.length === 0) return MISSING;
      for (const member of members) bytes += member.length;
      runInTransaction(db, () => {
        keys.delete(key);
        sets.add(key, members, { updatedAt: now });
        keys.setExpires(key, expiresAt, now);
      });
    } else if (type === 'list') {
      const items = await readSourceList(redisClient, key);
      if (items.length === 0) return MISSING;
      for (const item of items) bytes += item.length;
      lists.replace(key, items, expiresAt, now);
    } else {
      let replaced = false;
      for await (const entries of readSourceZset(redisClient, key, zsetScanCount)) {
        if (entries.length === 0) continue;
        for (const { member } of entries) bytes += member.length + 8;
        runInTransaction(db, () => {
          if (!replaced) keys.delete(key);
          zsets.add(key, entries, { updatedAt: now });
          keys.setExpires(key, expiresAt, now);
        });
        replaced = true;
      }
      if (!replaced) return MISSING;
    }
    return { ok: true, bytes };
  } catch (err) {
    return { ok: false, error: true, message: err instanceof Error ? err.message : String(err) };
  }
}

export { SUPPORTED_TYPES };
