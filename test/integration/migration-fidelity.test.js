/**
 * Migration through a real `redis` client. A RESPLite server plays the source, so the
 * test needs no external Redis; both sides are compared as raw bytes.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from 'redis';
import { createEngine } from '../../src/engine/engine.ts';
import { openDb } from '../../src/storage/sqlite/db.ts';
import { runBulkImport } from '../../src/migration/bulk.ts';
import { runApplyDirty } from '../../src/migration/apply-dirty.ts';
import { runVerify } from '../../src/migration/verify.ts';
import { upsertDirtyKey } from '../../src/migration/registry.ts';
import { createTestServer } from '../helpers/server.js';
import { tmpDbPath } from '../helpers/tmp.js';

const RUN_ID = 'fidelity';
const binary = (...bytes) => Buffer.from([0xff, 0xfe, 0x00, ...bytes]);

describe('Migration fidelity', () => {
  let source;
  let client;
  let dbPath;
  let db;
  let destination;

  beforeEach(async () => {
    const server = await createTestServer();
    source = server;
    client = createClient({ url: `redis://127.0.0.1:${server.port}` });
    await client.connect();
    dbPath = tmpDbPath();
    db = openDb(dbPath);
    destination = createEngine({ db });
  });

  afterEach(async () => {
    await client.disconnect();
    await source.closeAsync();
    db.close();
  });

  const bulk = () => runBulkImport(client, dbPath, RUN_ID, { sourceUri: 'redis://source' });
  const verify = () => runVerify(client, dbPath, { samplePct: 100 });

  async function applyDirty(...keys) {
    for (const key of keys) upsertDirtyKey(db, RUN_ID, key, 'changed');
    return runApplyDirty(client, dbPath, RUN_ID);
  }

  it('copies binary keys, fields, members and values byte by byte', async () => {
    const { engine } = source;
    engine.set(binary(1), binary(2));
    engine.set('empty', '');
    engine.hset('hash', binary(3), binary(4), 'text', 'ñ');
    engine.sadd('set', binary(5), binary(6));
    engine.rpush('list', binary(7), '', binary(8));
    engine.zadd('zset', ['1.5', binary(9), '-2', binary(10)]);

    const run = await bulk();
    assert.equal(run.migrated_keys, 6);
    assert.equal(run.skipped_keys + run.error_keys, 0);

    assert.deepEqual(destination.get(binary(1)), binary(2));
    assert.deepEqual(destination.get('empty'), Buffer.alloc(0));
    assert.deepEqual(destination.hget('hash', binary(3)), binary(4));
    assert.equal(destination.hget('hash', 'text').toString(), 'ñ');
    assert.deepEqual(destination.smembers('set'), [binary(5), binary(6)]);
    assert.deepEqual(destination.lrange('list', 0, -1), [binary(7), Buffer.alloc(0), binary(8)]);
    assert.deepEqual(destination.zrange('zset', 0, -1), [binary(10), binary(9)]);
    assert.deepEqual(await verify(), { sampled: 6, matched: 6, mismatches: [] });
  });

  it('copies empty key names, fields and members', async () => {
    const { engine } = source;
    engine.set('', 'v');
    engine.hset('hash', '', 'v', 'f', '');
    engine.sadd('set', '');
    engine.zadd('zset', ['1', '']);

    const run = await bulk();
    assert.equal(run.migrated_keys, 4);
    assert.equal(run.error_keys, 0);
    assert.equal(destination.get('').toString(), 'v');
    assert.deepEqual(destination.hgetall('hash').map(String), ['', 'v', 'f', '']);
    assert.deepEqual((await verify()).mismatches, []);

    engine.set('', 'changed');
    engine.hdel('hash', ['f']);
    await applyDirty('', 'hash');
    assert.equal(destination.get('').toString(), 'changed');
    assert.deepEqual(destination.hgetall('hash').map(String), ['', 'v']);
  });

  it('copies key and field expirations', async () => {
    const { engine } = source;
    const now = Date.now();
    engine.set('key', 'v', { px: 60_000 });
    engine.hset('hash', binary(1), 'v', 'forever', 'v');
    engine.hexpire('hash', now + 90_000, [binary(1)]);
    await bulk();

    assert.ok(Math.abs(destination.pttl('key') - 60_000) < 5_000);
    const [expiring, forever] = destination.hpttl('hash', [binary(1), 'forever']);
    assert.ok(Math.abs(expiring - 90_000) < 5_000);
    assert.equal(forever, -1);
    assert.deepEqual((await verify()).mismatches, []);
  });

  it('reconciles removed elements, changed types and removed expirations', async () => {
    const { engine } = source;
    engine.hset('hash', 'kept', '1', 'removed', '2');
    engine.hexpire('hash', Date.now() + 90_000, ['kept']);
    engine.sadd('set', 'kept', 'removed');
    engine.zadd('zset', ['1', 'kept', '2', 'removed']);
    engine.sadd('type', 'member');
    engine.set('gone', 'v');
    await bulk();

    engine.hdel('hash', ['removed']);
    engine.hpersist('hash', ['kept']);
    engine.srem('set', ['removed']);
    engine.zrem('zset', ['removed']);
    engine.del(['type', 'gone']);
    engine.hset('type', 'field', 'value');
    const run = await applyDirty('hash', 'set', 'zset', 'type', 'gone');

    assert.equal(run.dirty_keys_applied, 4);
    assert.equal(run.dirty_keys_deleted, 1);
    assert.deepEqual(destination.hgetall('hash').map(String), ['kept', '1']);
    assert.deepEqual(destination.hpttl('hash', ['kept']), [-1]);
    assert.deepEqual(destination.smembers('set').map(String), ['kept']);
    assert.deepEqual(destination.zrange('zset', 0, -1).map(String), ['kept']);
    assert.equal(destination.type('type'), 'hash');
    assert.equal(destination.hget('type', 'field').toString(), 'value');
    assert.equal(destination.type('gone'), 'none');
    assert.deepEqual((await verify()).mismatches, []);
  });

  it('verification reports binary, expiration and type differences', async () => {
    const { engine } = source;
    engine.set('value', binary(1));
    engine.sadd('members', 'a,b', 'c');
    engine.set('ttl', 'v');
    engine.hset('field-ttl', 'f', 'v');
    engine.set('type', 'v');
    engine.set('missing', 'v');

    destination.set('value', binary(1).toString('utf8'));
    destination.sadd('members', 'a', 'b,c');
    destination.set('ttl', 'v', { px: 60_000 });
    destination.hset('field-ttl', 'f', 'v');
    destination.hexpire('field-ttl', Date.now() + 60_000, ['f']);
    destination.sadd('type', 'v');

    const { matched, mismatches } = await verify();
    assert.equal(matched, 0);
    const reasons = Object.fromEntries(mismatches.map(({ key, reason }) => [key, reason]));
    assert.equal(reasons.value, 'value mismatch (string)');
    assert.equal(reasons.members, 'set members mismatch');
    assert.match(reasons.ttl, /^TTL mismatch: Redis=none dest=\d+s$/);
    assert.equal(reasons['field-ttl'], "hash field 'f' TTL mismatch");
    assert.equal(reasons.type, 'type mismatch: Redis=string dest=set');
    assert.equal(reasons.missing, 'missing in destination');
  });
});
