import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../../src/engine/engine.ts';
import { zsetRankConfig } from '../../src/storage/sqlite/config.ts';
import { openDb } from '../../src/storage/sqlite/db.ts';
import { getZsetRanks } from '../../src/storage/sqlite/zset-ranks.ts';
import { tmpDbPath } from '../helpers/tmp.js';

const SMALL_BLOCKS = { minMembers: 1, blockMembers: 4, maxIndexes: 8 };

/** Deterministic generator (mulberry32), so a failing seed can be replayed. */
function randomFrom(seed) {
  return (limit) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
}

function setup({ path = ':memory:', config = SMALL_BLOCKS } = {}) {
  const db = openDb(path);
  const ranks = getZsetRanks(db, config);
  let now = 1_000;
  const engine = createEngine({ db, clock: () => now });
  const ordered = db.prepare('SELECT member FROM redis_zsets WHERE key = ? ORDER BY score, member').pluck();
  return {
    db,
    engine,
    advance: (ms) => { now += ms; },
    isIndexed: (key) => db.transaction(() => ranks.writer(Buffer.from(key)) !== null)(),
    /** Compare every rank of key with its position in a full ordered read. */
    assertRanks(key, context) {
      const members = engine.type(key) === 'zset' ? ordered.all(Buffer.from(key)) : [];
      for (const [i, member] of members.entries()) {
        assert.equal(engine.zrank(key, member), i, `ZRANK ${key} ${member} ${context}`);
        assert.equal(engine.zrevrank(key, member), members.length - 1 - i, `ZREVRANK ${key} ${member} ${context}`);
      }
      return members.length;
    },
  };
}

const fill = (count, score = (i) => i) => (
  Array.from({ length: count }, (_, i) => [score(i), `m${String(i).padStart(5, '0')}`]).flat()
);

describe('Sorted-set rank index', () => {
  it('matches a full ordered read after every random write', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const { db, engine, assertRanks, isIndexed } = setup();
      const random = randomFrom(seed);
      const key = () => (random(4) === 0 ? 'other' : 'z');
      // Few distinct scores leave long runs of ties, which only the member can order.
      const score = () => [random(5), random(400) - 200, random(100) / 8, Infinity, -Infinity][random(20) % 5];
      const member = () => (random(60) === 0 ? '' : `m${random(120)}`);
      const pairs = () => Array.from({ length: 1 + random(12) }, () => [score(), member()]).flat();
      const operations = [
        ...Array(8).fill(() => engine.zadd(key(), pairs())),
        ...Array(5).fill(() => engine.zincrby(key(), random(9) - 4, `m${random(120)}`)),
        ...Array(4).fill(() => engine.zrem(key(), Array.from({ length: 1 + random(8) }, member))),
        () => { const start = random(30); engine.zremrangebyrank(key(), start, start + random(10)); },
        () => { const min = random(5); engine.zremrangebyscore(key(), min, min + random(3)); },
        () => engine.zmpop([key()], 'MIN', 1 + random(5)),
        () => random(3) === 0 && engine.del([key()]),
        () => random(3) === 0 && engine.exists(['z']) && engine.rename('z', 'other'),
        () => assert.throws(() => db.transaction(() => {
          engine.zadd('z', pairs());
          engine.zrem('z', [member(), member()]);
          assertRanks('z', `seed ${seed} inside a transaction`);
          throw new Error('undo');
        })(), /undo/),
      ];
      try {
        let indexed = 0;
        for (let step = 0; step < 250; step++) {
          operations[random(operations.length)]();
          const context = `seed ${seed} step ${step}`;
          if (assertRanks('z', context) > 0) {
            assert.ok(isIndexed('z'), context);
            indexed++;
          }
          assertRanks('other', context);
        }
        assert.ok(indexed > 100);
      } finally { db.close(); }
    }
  });

  it('starts over when a key is removed and created again', () => {
    const { db, engine, advance, assertRanks, isIndexed } = setup();
    const removals = {
      DEL: () => engine.del(['z']),
      ZREM: () => engine.zrem('z', fill(30).filter((_, i) => i % 2 === 1)),
      FLUSHDB: () => engine.flushDatabase(),
      SET: () => { engine.set('z', 'text'); engine.del(['z']); },
      EXPIRE: () => { engine.expire('z', 1); advance(2_000); },
    };
    try {
      for (const [name, remove] of Object.entries(removals)) {
        for (const create of [
          () => engine.zadd('z', [5, 'a', 1, 'b', 9, 'm00001']),
          () => engine.zincrby('z', 3, 'm00002'),
          () => { engine.zadd('source', fill(12, (i) => -i)); engine.rename('source', 'z'); },
        ]) {
          engine.zadd('z', fill(30));
          assertRanks('z', `before ${name}`);
          assert.ok(isIndexed('z'));
          remove();
          assert.equal(engine.zrank('z', 'm00001'), null);
          create();
          assertRanks('z', `after ${name}`);
          engine.del(['z']);
        }
      }
    } finally { db.close(); }
  });

  it('sees writes committed by another connection', () => {
    const path = tmpDbPath();
    const { db, engine, assertRanks } = setup({ path });
    const other = openDb(path);
    const otherEngine = createEngine({ db: other });
    try {
      engine.zadd('z', fill(40));
      assertRanks('z', 'before');
      otherEngine.zadd('z', [-1, 'first', 12.5, 'middle', 99, 'last']);
      assertRanks('z', 'after inserts');
      otherEngine.zremrangebyrank('z', 5, 30);
      // Written before any rank notices the other connection.
      engine.zadd('z', fill(20, () => 6));
      assertRanks('z', 'after removals');
    } finally { other.close(); db.close(); }
  });

  it('forgets an index built from writes that are rolled back', () => {
    const { db, engine, assertRanks, isIndexed } = setup();
    try {
      engine.zadd('z', fill(20));
      assert.equal(isIndexed('z'), false);
      assert.throws(() => db.transaction(() => {
        engine.zadd('z', [-1, 'first', 4.5, 'middle']);
        assertRanks('z', 'inside the transaction');
        throw new Error('undo');
      })(), /undo/);
      assertRanks('z', 'after the rollback');
    } finally { db.close(); }
  });

  it('accepts writes to a block that another connection emptied', () => {
    const path = tmpDbPath();
    const { db, engine, assertRanks } = setup({ path });
    const other = openDb(path);
    try {
      engine.zadd('z', fill(20));
      assertRanks('z', 'before');
      createEngine({ db: other }).zremrangebyscore('z', 4, 19);
      assert.equal(engine.zadd('z', [4, 'na', 4, 'nb', 4, 'nc', 4, 'nd']), 4);
      assertRanks('z', 'after');
    } finally { other.close(); db.close(); }
  });

  it('indexes by default only sorted sets large enough to need it', () => {
    const { db, engine, assertRanks, isIndexed } = setup({ config: zsetRankConfig });
    const { minMembers, blockMembers } = zsetRankConfig;
    try {
      engine.zadd('small', fill(minMembers - 1));
      assert.equal(engine.zrevrank('small', 'm00000'), minMembers - 2);
      assert.equal(isIndexed('small'), false);

      engine.zadd('large', fill(minMembers, (i) => i % 7));
      assertRanks('large', 'built');
      assert.equal(isIndexed('large'), true);
      engine.zadd('large', Array.from({ length: blockMembers * 3 }, (_, i) => [3, `n${i}`]).flat());
      assertRanks('large', 'after filling one block');
    } finally { db.close(); }
  });

  it('keeps no more indexes than its limit', () => {
    const { db, engine, assertRanks, isIndexed } = setup({ config: { ...SMALL_BLOCKS, maxIndexes: 2 } });
    try {
      for (const key of ['a', 'b', 'c']) engine.zadd(key, fill(20));
      for (const key of ['a', 'b', 'a', 'c']) assertRanks(key, key);
      assert.deepEqual(['a', 'b', 'c'].map(isIndexed), [true, false, true]);
    } finally { db.close(); }
  });
});
