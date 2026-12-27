/**
 * Verification: sample keys and compare Redis vs RespLite destination (SPEC_F §F.9 Step 7).
 */

import { openDb } from '../storage/sqlite/db.ts';
import { createKeysStorage } from '../storage/sqlite/keys.ts';
import { createStringsStorage } from '../storage/sqlite/strings.ts';
import { createHashesStorage } from '../storage/sqlite/hashes.ts';
import { createSetsStorage } from '../storage/sqlite/sets.ts';
import { createListsStorage } from '../storage/sqlite/lists.ts';
import { createZsetsStorage } from '../storage/sqlite/zsets.ts';
import { typeName } from '../engine/validate.ts';
import { migrationConfig } from './config.ts';
import {
  readSourceHash,
  readSourceList,
  readSourcePttl,
  readSourceSet,
  readSourceString,
  readSourceType,
  readSourceZset,
  scanSourceKeys,
} from './source-reader.ts';
import type { ImportStorages } from './import-one.ts';
import type { MigrationRedisClient } from './redis-client.ts';

const VERIFY_SCAN_COUNT = 500;

export interface VerifyOptions {
  /** PRAGMA preset. Default `'default'`. */
  pragmaTemplate?: string;
  /** Sample percentage (0.5 = 0.5%). Default 0.5. */
  samplePct?: number;
  /** Default 10000. */
  maxSample?: number;
}

export interface VerifyMismatch {
  key: string;
  reason: string;
}

export interface VerifyResult {
  sampled: number;
  matched: number;
  mismatches: VerifyMismatch[];
}

/** Comparable text of a binary value: one character per byte, so nothing is lost in decoding. */
function text(value: Buffer): string {
  return value.toString('latin1');
}

function sameItems(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function sameTtl(source: number | null, destination: number | null): boolean {
  if (source === null || destination === null) return source === destination;
  return Math.abs(source - destination) <= migrationConfig.ttlToleranceMs;
}

/** @returns why the stored value differs from the source, or null when they match. */
async function compareValue(
  client: MigrationRedisClient,
  storages: ImportStorages,
  key: Buffer,
  type: string
): Promise<string | null> {
  const { strings, hashes, sets, lists, zsets } = storages;
  if (type === 'string') {
    const source = await readSourceString(client, key);
    const stored = strings.get(key);
    return source && stored && source.equals(stored) ? null : 'value mismatch (string)';
  }
  if (type === 'hash') {
    const source = await readSourceHash(client, key);
    const stored = new Map<string, Buffer>();
    const flat = hashes.getAll(key);
    for (let i = 0; i < flat.length; i += 2) stored.set(text(flat[i]), flat[i + 1]);
    if (source.length !== stored.size || !source.every(({ field }) => stored.has(text(field)))) {
      return 'hash field mismatch';
    }
    for (const { field, value, expiresAt } of source) {
      if (!value.equals(stored.get(text(field))!)) return `hash field '${field}' value mismatch`;
      const storedExpiry = hashes.getFieldExpireAt(key, field).value;
      if (!sameTtl(expiresAt, storedExpiry < 0 ? null : storedExpiry)) return `hash field '${field}' TTL mismatch`;
    }
    return null;
  }
  if (type === 'set') {
    const source = (await readSourceSet(client, key)).map(text).sort();
    return sameItems(source, sets.members(key).map(text).sort()) ? null : 'set members mismatch';
  }
  if (type === 'list') {
    const source = (await readSourceList(client, key)).map(text);
    return sameItems(source, lists.lrange(key, 0, -1).map(text)) ? null : 'list elements mismatch';
  }
  if (type === 'zset') {
    const source = new Map<string, number>();
    for await (const entries of readSourceZset(client, key, VERIFY_SCAN_COUNT)) {
      for (const { member, score } of entries) source.set(text(member), score);
    }
    const flat = zsets.rangeByRank(key, 0, -1, { withScores: true });
    if (flat.length / 2 !== source.size) return 'zset cardinality mismatch';
    for (let i = 0; i < flat.length; i += 2) {
      if (source.get(text(flat[i] as Buffer)) !== Number(flat[i + 1])) return 'zset member/score mismatch';
    }
  }
  return null;
}

/**
 * Run verification: sample keys from Redis, compare with destination DB.
 */
export async function runVerify(
  redisClient: MigrationRedisClient,
  dbPath: string,
  options: VerifyOptions = {}
): Promise<VerifyResult> {
  const { pragmaTemplate = 'default', samplePct = 0.5, maxSample = 10000 } = options;

  const db = openDb(dbPath, { pragmaTemplate });
  const keys = createKeysStorage(db);
  const strings = createStringsStorage(db, keys);
  const hashes = createHashesStorage(db, keys);
  const sets = createSetsStorage(db, keys);
  const lists = createListsStorage(db, keys);
  const zsets = createZsetsStorage(db, keys);
  const storages = { db, keys, strings, hashes, sets, lists, zsets };

  const keyList: Buffer[] = [];
  let cursor = 0;
  const takeEvery = Math.max(1, Math.floor(100 / samplePct));
  let index = 0;

  do {
    const page = await scanSourceKeys(redisClient, cursor, VERIFY_SCAN_COUNT);
    cursor = page.cursor;
    for (const k of page.keys) {
      if (index++ % takeEvery === 0) keyList.push(k);
      if (keyList.length >= maxSample) break;
    }
    if (keyList.length >= maxSample) break;
  } while (cursor !== 0);

  let matched = 0;
  const mismatches: VerifyMismatch[] = [];

  for (const key of keyList) {
    const keyName = key.toString('utf8');
    try {
      const meta = keys.get(key);
      const type = await readSourceType(redisClient, key);
      const pttl = await readSourcePttl(redisClient, key);
      if (!meta) {
        mismatches.push({ key: keyName, reason: 'missing in destination' });
        continue;
      }
      if (typeName(meta) !== type) {
        mismatches.push({ key: keyName, reason: `type mismatch: Redis=${type} dest=${typeName(meta)}` });
        continue;
      }
      const now = Date.now();
      const ttl = pttl < 0 ? null : pttl;
      const storedTtl = meta.expiresAt == null ? null : Number(meta.expiresAt) - now;
      if (!sameTtl(ttl, storedTtl)) {
        const seconds = (ms: number | null) => (ms === null ? 'none' : `${Math.floor(ms / 1000)}s`);
        mismatches.push({ key: keyName, reason: `TTL mismatch: Redis=${seconds(ttl)} dest=${seconds(storedTtl)}` });
        continue;
      }
      const reason = await compareValue(redisClient, storages, key, type);
      if (reason) mismatches.push({ key: keyName, reason });
      else matched++;
    } catch (err) {
      mismatches.push({ key: keyName, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { sampled: keyList.length, matched, mismatches };
}
