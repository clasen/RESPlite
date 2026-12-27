import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestServer } from '../helpers/server.js';
import { sendCommand, argv } from '../helpers/client.js';
import { tryParseValue } from '../../src/resp/parser.ts';

const OUT_OF_RANGE = 'ERR value is out of range, must be positive';

describe('Count of LPOP, RPOP and SPOP', () => {
  let s;

  before(async () => {
    s = await createTestServer();
  });

  after(async () => {
    await s.closeAsync();
  });

  async function run(...args) {
    const { value } = tryParseValue(await sendCommand(s.port, argv(...args)), 0);
    if (Array.isArray(value)) return value.map(String);
    return value?.error ?? (Buffer.isBuffer(value) ? String(value) : value);
  }

  for (const [command, add, size] of [
    ['LPOP', 'RPUSH', 'LLEN'],
    ['RPOP', 'RPUSH', 'LLEN'],
    ['SPOP', 'SADD', 'SCARD'],
  ]) {
    it(`${command} removes nothing when the count is zero or invalid`, async () => {
      const key = `${command}:key`;
      await run(add, key, 'a', 'b', 'c');
      assert.deepEqual(await run(command, key, '0'), []);
      for (const count of ['-1', 'abc', '1x', '1.5', '+1', '', ' 1']) {
        assert.equal(await run(command, key, count), OUT_OF_RANGE, `count ${JSON.stringify(count)}`);
      }
      assert.match(await run(command, key, '1', '2'), /^ERR (wrong number of arguments|syntax error)/);
      assert.equal(await run(size, key), 3);
    });

    it(`${command} pops up to count elements`, async () => {
      const key = `${command}:key`;
      assert.equal((await run(command, key, '2')).length, 2);
      assert.equal((await run(command, key, '9')).length, 1);
      assert.equal(await run('EXISTS', key), 0);
    });

    it(`${command} checks the count before the key type`, async () => {
      await run('SET', 'string', 'v');
      assert.equal(await run(command, 'string', 'abc'), OUT_OF_RANGE);
      assert.match(await run(command, 'string', '0'), /^WRONGTYPE/);
    });
  }
});
