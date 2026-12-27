import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { importKeyFromRedis } from '../../src/migration/import-one.ts';
import { openDb } from '../../src/storage/sqlite/db.ts';

function makeStorages() {
  const calls = {
    zsetAdds: [],
    setExpires: [],
  };
  return {
    calls,
    storages: {
      db: openDb(':memory:'),
      keys: {
        delete() {},
        setExpires(key, expiresAt, updatedAt) {
          calls.setExpires.push({ key, expiresAt, updatedAt });
        },
      },
      strings: {},
      hashes: {},
      sets: {},
      lists: {},
      zsets: {
        add(key, pairs) {
          calls.zsetAdds.push({ key, pairs });
        },
      },
    },
  };
}

describe('importKeyFromRedis zset handling', () => {
  it('imports large zsets with ZSCAN chunks', async () => {
    const { storages, calls } = makeStorages();
    let scanCalls = 0;
    const redis = {
      async type() {
        return 'zset';
      },
      async pTTL() {
        return -1;
      },
      async sendCommand(argv) {
        assert.equal(argv[0], 'ZSCAN');
        scanCalls += 1;
        if (scanCalls === 1) return ['7', ['a', '1', 'b', '2']];
        if (scanCalls === 2) return ['0', ['c', '3']];
        return ['0', []];
      },
      async zRangeWithScores() {
        throw new Error('fallback should not be used when ZSCAN works');
      },
    };

    const result = await importKeyFromRedis(redis, 'big:zset', storages, { now: 1000, zsetScanCount: 2 });

    assert.equal(result.ok, true);
    assert.equal(result.skipped, undefined);
    assert.equal(scanCalls, 2);
    assert.equal(calls.zsetAdds.length, 2);
    assert.equal(calls.zsetAdds[0].pairs.length, 2);
    assert.equal(calls.zsetAdds[1].pairs.length, 1);
    assert.deepEqual(calls.setExpires.map(({ expiresAt }) => expiresAt), [null, null]);
    // key bytes + member bytes + score metadata estimate (8 bytes/member)
    assert.equal(result.bytes, Buffer.byteLength('big:zset') + (1 + 1 + 1) + (3 * 8));
  });

  it('uses zRangeWithScores when the client has no command passthrough', async () => {
    const { storages, calls } = makeStorages();
    let fallbackUsed = false;
    const redis = {
      async type() {
        return 'zset';
      },
      async pTTL() {
        return -1;
      },
      async zRangeWithScores() {
        fallbackUsed = true;
        return [{ value: 'member-1', score: 42 }];
      },
    };

    const result = await importKeyFromRedis(redis, 'legacy:zset', storages, { now: 1000 });

    assert.equal(result.ok, true);
    assert.equal(fallbackUsed, true);
    assert.equal(calls.zsetAdds.length, 1);
    assert.equal(calls.zsetAdds[0].pairs.length, 1);
    assert.equal(calls.setExpires.length, 1);
  });

  it('keeps infinite scores and falls back to ZRANGE when the server has no ZSCAN', async () => {
    const { storages, calls } = makeStorages();
    const redis = {
      async type() { return 'zset'; },
      async pTTL() { return -1; },
      async sendCommand([command]) {
        if (command === 'ZSCAN') throw new Error("ERR unknown command 'ZSCAN'");
        assert.equal(command, 'ZRANGE');
        return [Buffer.from('low'), Buffer.from('-inf'), Buffer.from('high'), Buffer.from('inf')];
      },
    };
    const result = await importKeyFromRedis(redis, 'z', storages, { now: 1000 });
    assert.equal(result.ok, true);
    assert.deepEqual(calls.zsetAdds[0].pairs.map(({ score }) => score), [-Infinity, Infinity]);
  });
});

it('reports a failed read as an error instead of decoding the value as text', async () => {
  const { storages } = makeStorages();
  const redis = {
    async type() { return 'string'; },
    async pTTL() { return -1; },
    async sendCommand() { throw new Error('connection lost'); },
    async get() { throw new Error('the typed read must not be used'); },
  };
  const result = await importKeyFromRedis(redis, 'k', storages);
  assert.deepEqual(result, { ok: false, error: true, message: 'connection lost' });
});
