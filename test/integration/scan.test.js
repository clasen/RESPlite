import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestServer } from '../helpers/server.js';
import { sendCommand, argv } from '../helpers/client.js';
import { tryParseValue } from '../../src/resp/parser.ts';

describe('SCAN integration', () => {
  let s;
  let port;

  before(async () => {
    s = await createTestServer();
    port = s.port;
  });

  after(async () => {
    await s.closeAsync();
  });

  it('SCAN 0 returns cursor and keys', async () => {
    await sendCommand(port, argv('SET', 'k1', 'v1'));
    await sendCommand(port, argv('SET', 'k2', 'v2'));
    const reply = await sendCommand(port, argv('SCAN', '0'));
    const s = reply.toString('ascii');
    assert.ok(s.startsWith('*2'));
    assert.ok(s.includes('$1'));
  });

  async function scan(...args) {
    const { value } = tryParseValue(await sendCommand(port, argv('SCAN', ...args)), 0);
    return value.error ?? { cursor: String(value[0]), keys: value[1].map(String).sort() };
  }

  async function scanAll(...options) {
    const keys = [];
    let cursor = '0';
    do {
      const page = await scan(cursor, ...options);
      keys.push(...page.keys);
      cursor = page.cursor;
    } while (cursor !== '0');
    return keys.sort();
  }

  it('returns only the keys that pass MATCH and TYPE across every page', async () => {
    const users = Array.from({ length: 30 }, (_, i) => `user:${String(i).padStart(2, '0')}`);
    for (const key of users) {
      s.engine.set(key, 'v');
      s.engine.sadd(`tag:${key}`, 'm');
    }
    assert.deepEqual(await scanAll('MATCH', 'user:*'), users);
    assert.deepEqual(await scanAll('MATCH', 'user:0[^1-9]', 'COUNT', '3'), ['user:00']);
    assert.deepEqual(await scanAll('TYPE', 'SET', 'COUNT', '7'), users.map((key) => `tag:${key}`));
    assert.deepEqual(await scanAll('type', 'set', 'match', '*:29'), ['tag:user:29']);
    assert.deepEqual(await scanAll('TYPE', 'unknown'), []);
  });

  it('visits COUNT keys per call', async () => {
    const page = await scan('0', 'COUNT', '4');
    assert.equal(page.keys.length, 4);
    assert.notEqual(page.cursor, '0');
  });

  it('rejects invalid cursors and options', async () => {
    for (const cursor of ['abc', '-1', '1.5', '']) assert.equal(await scan(cursor), 'ERR invalid cursor');
    for (const options of [['FOO'], ['MATCH'], ['COUNT'], ['TYPE'], ['COUNT', '0'], ['COUNT', '-5']]) {
      assert.equal(await scan('0', ...options), 'ERR syntax error', options.join(' '));
    }
    assert.equal(await scan('0', 'COUNT', 'abc'), 'ERR value is not an integer or out of range');
  });
});
