import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleKeys } from '../../src/commands/keys.ts';
import { createEngine } from '../../src/engine/engine.ts';
import { createExpirationSweeper } from '../../src/engine/expiration.ts';
import { openDb } from '../../src/storage/sqlite/db.ts';
import { tmpDbPath } from '../helpers/tmp.js';
import { fixedClock } from '../helpers/clock.js';

describe('Expiration', () => {
  const dbPath = tmpDbPath();
  const db = openDb(dbPath);
  const now = 1000000;
  const clock = fixedClock(now);
  const engine = createEngine({ db, clock });

  it('TTL missing key returns -2', () => {
    assert.equal(engine.ttl('nokey'), -2);
  });

  it('TTL key without expiry returns -1', () => {
    engine.set('foo', 'bar');
    assert.equal(engine.ttl('foo'), -1);
  });

  it('EXPIRE sets TTL and TTL returns remaining seconds', () => {
    engine.set('k', 'v');
    engine.expire('k', 10);
    assert.equal(engine.ttl('k'), 10);
  });

  it('lazy expiration: expired key is treated as missing', () => {
    engine.set('x', 'y');
    engine.expire('x', 5); // 5 seconds from now
    const clock2 = fixedClock(now + 6000);
    const engine2 = createEngine({ db, clock: clock2 });
    assert.equal(engine2.get('x'), null);
    assert.equal(engine2.ttl('x'), -2);
  });

  it('PERSIST removes TTL', () => {
    engine.set('p', 'q');
    engine.expire('p', 10);
    assert.equal(engine.persist('p'), true);
    assert.equal(engine.ttl('p'), -1);
  });
});

describe('Hash field expiration sweeper', () => {
  it('sweeps expired hash fields and removes now-empty hash keys', () => {
    const dbPath = tmpDbPath();
    const db = openDb(dbPath);
    let t = 1_000_000;
    const clock = () => t;
    const engine = createEngine({ db, clock });
    const sweeper = createExpirationSweeper({ db, clock, sweepIntervalMs: 30 });

    engine.hset('h1', 'f1', 'v1', 'f2', 'v2');
    engine.hset('h2', 'only', 'gone');
    engine.hexpire('h1', t + 500, [Buffer.from('f1')]);
    engine.hexpire('h2', t + 500, [Buffer.from('only')]);

    t += 1000;

    // Drive a single sweep via start()/stop() bookends plus a manual flush.
    // Sweeper's sweep() is internal; expose it by creating one tick's worth of behavior.
    const row = db.prepare('SELECT COUNT(*) AS n FROM redis_hash_field_ttl WHERE expires_at <= ?').get(t);
    assert.equal(row.n, 2);

    // Drain by advancing: reuse setInterval semantics indirectly by stepping logic.
    // Emulate a tick by starting the sweeper with a very short interval and waiting briefly.
    sweeper.start();
    return new Promise((resolve) => {
      setTimeout(() => {
        try {
          sweeper.stop();
          const ttlRows = db.prepare('SELECT COUNT(*) AS n FROM redis_hash_field_ttl').get();
          assert.equal(ttlRows.n, 0, 'TTL rows should be swept');
          assert.equal(engine.hget('h1', 'f1'), null);
          assert.equal(engine.hlen('h1'), 1);
          assert.equal(engine.type('h2'), 'none');
          resolve();
        } catch (e) {
          resolve(Promise.reject(e));
        }
      }, 120);
    });
  });
});

it('skips a sweep while another connection holds the database and retries it later', async () => {
  const dbPath = tmpDbPath();
  const db = openDb(dbPath, { pragmaTemplate: 'minimal' });
  db.exec('PRAGMA busy_timeout = 0');
  const other = openDb(dbPath, { pragmaTemplate: 'minimal' });
  let now = 100;
  const engine = createEngine({ db, clock: () => now });
  engine.set('gone', 'v', { px: 10 });
  now += 11;
  const rows = () => db.prepare('SELECT COUNT(*) AS n FROM redis_keys').get().n;
  const sweeper = createExpirationSweeper({ db, clock: () => now, sweepIntervalMs: 1 });
  try {
    other.exec('BEGIN IMMEDIATE');
    sweeper.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(rows(), 1);

    other.exec('ROLLBACK');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(rows(), 0);
  } finally {
    sweeper.stop();
    other.close();
    db.close();
  }
});

it('counts only live deletions and only removes an existing expiry once', () => {
  const db = openDb(':memory:');
  const engine = createEngine({ db, clock: () => 100 });
  try {
    engine.set('expired', 'v', { pxat: 99 });
    engine.set('live', 'v', { px: 10 });
    assert.equal(engine.del(['expired']), 0);
    assert.equal(engine.persist('live'), true);
    assert.equal(engine.persist('live'), false);
  } finally { db.close(); }
});

it('treats hashes with no live fields as absent for reads and conditional writes', () => {
  const db = openDb(':memory:');
  let now = 100;
  const engine = createEngine({ db, clock: () => now });
  try {
    for (const key of ['h', 'nx', 'del']) {
      engine.hset(key, 'f', 'v');
      engine.hexpire(key, 110, ['f']);
    }
    now = 110;
    assert.equal(engine.dbsize(), 0);
    assert.equal(engine.exists(['h']), 0);
    assert.equal(engine.type('h'), 'none');
    assert.equal(engine.set('nx', 'new', { nx: true }).written, true);
    assert.equal(engine.del(['del']), 0);
  } finally { db.close(); }
});

it('scans only live keys across pages without skipping neighbors of expired rows', () => {
  const db = openDb(':memory:');
  let now = 100;
  const engine = createEngine({ db, clock: () => now });
  try {
    engine.set('a', 'v', { px: 1 });
    engine.hset('h', 'f', 'v');
    engine.hexpire('h', 101, ['f']);
    const live = Array.from({ length: 255 }, (_, i) => 'k' + i);
    live.push('line\nbreak');
    for (const key of live) engine.set(key, 'v');
    now++;
    let cursor = 0;
    const keys = [];
    do {
      const page = engine.scan(cursor);
      keys.push(...page.keys.map(String));
      cursor = page.cursor;
    } while (cursor);
    assert.equal(keys.length, live.length);
    assert.deepEqual(keys.sort(), live.sort());
    assert.deepEqual(handleKeys(engine, [Buffer.from('*')]).map(String).sort(), live);
  } finally { db.close(); }
});

it('continues SCAN after a previously returned key is removed', () => {
  const db = openDb(':memory:');
  const engine = createEngine({ db });
  try {
    engine.mset(['a', '1', 'b', '2', 'c', '3']);
    const page = engine.scan(0, { count: 1 });
    engine.del(page.keys);
    const remaining = engine.scan(page.cursor).keys;
    assert.deepEqual([...page.keys, ...remaining].map(String).sort(), ['a', 'b', 'c']);
  } finally { db.close(); }
});
