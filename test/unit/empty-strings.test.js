import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../../src/engine/engine.ts';
import { createExpirationSweeper } from '../../src/engine/expiration.ts';
import { openDb } from '../../src/storage/sqlite/db.ts';
import { getDirtyBatch, upsertDirtyKey } from '../../src/migration/registry.ts';

describe('Empty strings read from SQLite can be written back', () => {
  let db;
  let engine;
  let now;

  beforeEach(() => {
    now = 1_000;
    db = openDb(':memory:');
    engine = createEngine({ db, clock: () => now });
  });

  afterEach(() => db.close());

  it('stores an empty Buffer whose memory was exposed, as sending it through a socket does', () => {
    const empty = () => {
      const value = Buffer.alloc(0);
      assert.equal(value.buffer.byteLength, 0);
      return value;
    };
    engine.set(empty(), empty());
    engine.hset('hash', empty(), empty());
    engine.sadd('set', empty());
    engine.rpush('list', empty());
    engine.lpush('list', empty(), 'a');
    engine.lset('list', 0, empty());
    engine.zadd('zset', [1, empty()]);
    upsertDirtyKey(db, 'run', empty(), 'set');

    assert.equal(engine.get('').toString(), '');
    assert.equal(engine.hget('hash', '').toString(), '');
    assert.deepEqual(engine.smembers('set').map(String), ['']);
    assert.deepEqual(engine.lrange('list', 0, -1).map(String), ['', '', '']);
    assert.equal(engine.lrem('list', 0, empty()), 3);
    assert.deepEqual(engine.zrange('zset', 0, -1).map(String), ['']);
    assert.deepEqual(getDirtyBatch(db, 'run', 'dirty', 1).map(({ key }) => String(key)), ['']);
    assert.equal(db.prepare('SELECT COUNT(*) FROM redis_keys WHERE key IS NULL').pluck().get(), 0);
  });

  it('RENAME keeps empty values, fields and members of every type', () => {
    engine.set('string', '');
    engine.hset('hash', '', 'v', 'f', '');
    engine.sadd('set', '', 'a');
    engine.rpush('list', '', 'a', '');
    engine.zadd('zset', [1, '', 2, 'a']);
    for (const key of ['string', 'hash', 'set', 'list', 'zset']) engine.rename(key, `${key}:new`);

    assert.equal(engine.get('string:new').toString(), '');
    assert.equal(engine.hget('hash:new', '').toString(), 'v');
    assert.equal(engine.hget('hash:new', 'f').toString(), '');
    assert.deepEqual(engine.smembers('set:new').map(String).sort(), ['', 'a']);
    assert.deepEqual(engine.lrange('list:new', 0, -1).map(String), ['', 'a', '']);
    assert.deepEqual(engine.zrange('zset:new', 0, -1).map(String), ['', 'a']);
  });

  it('LREM removes empty items and keeps the ones it must not touch', () => {
    engine.rpush('list', '', 'a', '', 'b');
    assert.equal(engine.lrem('list', 1, 'a'), 1);
    assert.deepEqual(engine.lrange('list', 0, -1).map(String), ['', '', 'b']);
    assert.equal(engine.lrem('list', 0, ''), 2);
    assert.deepEqual(engine.lrange('list', 0, -1).map(String), ['b']);
  });

  it('removes an empty member chosen by the server', () => {
    engine.zadd('zmpop', [1, '', 2, 'a']);
    engine.zmpop(['zmpop'], 'MIN', 1);
    assert.deepEqual(engine.zrange('zmpop', 0, -1).map(String), ['a']);

    engine.zadd('byrank', [1, '', 2, 'a']);
    assert.equal(engine.zremrangebyrank('byrank', 0, 0), 1);
    assert.deepEqual(engine.zrange('byrank', 0, -1).map(String), ['a']);

    engine.sadd('spop', '');
    assert.equal(engine.spop('spop').toString(), '');
    assert.equal(engine.type('spop'), 'none');
  });

  it('sweeps an expired field with an empty name', async () => {
    engine.hset('hash', '', 'v', 'live', 'v');
    engine.hexpire('hash', now + 10, ['']);
    now += 11;
    const sweeper = createExpirationSweeper({ db, clock: () => now, sweepIntervalMs: 1 });
    sweeper.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    sweeper.stop();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM redis_hashes').get().n, 1);
    assert.deepEqual(engine.hgetall('hash').map(String), ['live', 'v']);
  });
});
