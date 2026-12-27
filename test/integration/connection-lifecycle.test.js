import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createTestServer } from '../helpers/server.js';
import { argv } from '../helpers/client.js';
import { encode } from '../../src/resp/encoder.ts';
import { connectionConfig } from '../../src/server/config.ts';

const BAD_LENGTH = '*1\r\n$abc\r\n';
const BAD_LENGTH_REPLY = '-ERR Protocol error: invalid bulk length\r\n';

const command = (...args) => encode(argv(...args));

async function until(condition) {
  const deadline = performance.now() + 5_000;
  while (!(await condition())) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function connect(port) {
  const socket = net.createConnection({ port, host: '127.0.0.1' });
  await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));
  const client = { socket, received: '', ended: false };
  socket.on('data', (chunk) => { client.received += chunk.toString('latin1'); });
  socket.on('end', () => { client.ended = true; });
  return client;
}

describe('Connection lifecycle', () => {
  let s;
  const blockedClients = () => s.engine._blockingManager.blockedClientCount();
  const openConnections = () => new Promise((resolve, reject) => {
    s.server.getConnections((error, count) => (error ? reject(error) : resolve(count)));
  });

  before(async () => {
    s = await createTestServer();
  });

  after(async () => {
    await s.closeAsync();
  });

  it('answers the commands before a malformed one, then the error, and closes', async () => {
    const client = await connect(s.port);
    client.socket.write(Buffer.concat([command('PING'), Buffer.from(BAD_LENGTH), command('PING')]));
    await until(() => client.ended);
    assert.equal(client.received, `+PONG\r\n${BAD_LENGTH_REPLY}`);
  });

  it('answers a long pipeline in full before reporting the malformed command', async () => {
    const count = 20_000;
    const client = await connect(s.port);
    const commands = Array.from({ length: count }, (_, i) => command('SET', `long:${i}`, 'v'));
    client.socket.write(Buffer.concat([...commands, Buffer.from(BAD_LENGTH)]));
    await until(() => client.ended);
    assert.equal(client.received, '+OK\r\n'.repeat(count) + BAD_LENGTH_REPLY);
  });

  it('reports a malformed command sent by a blocked client after it is served', async () => {
    const client = await connect(s.port);
    client.socket.write(Buffer.concat([command('BLPOP', 'malformed', '0'), Buffer.from(BAD_LENGTH)]));
    await until(() => blockedClients() === 1);
    s.engine.rpush('malformed', 'job');
    await until(() => client.ended);
    assert.equal(client.received, `*2\r\n$9\r\nmalformed\r\n$3\r\njob\r\n${BAD_LENGTH_REPLY}`);
  });

  it('keeps the item when a blocked client with queued commands disconnects', async () => {
    const client = await connect(s.port);
    client.socket.write(command('BLPOP', 'jobs', '0'));
    await until(() => blockedClients() === 1);
    client.socket.write(command('PING'));
    client.socket.end();
    await until(() => blockedClients() === 0);
    s.engine.rpush('jobs', 'job');
    assert.equal(s.engine.llen('jobs'), 1);
  });

  it('runs everything a blocked client sent, even past the read-ahead limit', async () => {
    const value = 'x'.repeat(64 * 1024);
    const count = Math.ceil((connectionConfig.blockedInputMaxBytes * 4) / value.length);
    const client = await connect(s.port);
    client.socket.write(command('BLPOP', 'ahead', '0'));
    await until(() => blockedClients() === 1);
    for (let i = 0; i < count; i++) client.socket.write(command('RPUSH', 'ahead:out', value));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(s.engine.llen('ahead:out'), 0);

    s.engine.rpush('ahead', 'go');
    await until(() => client.received.endsWith(`:${count}\r\n`));
    assert.equal(s.engine.llen('ahead:out'), count);
    client.socket.destroy();
  });

  it('releases the connection when input arrives after a QUIT that is still queued', async () => {
    await until(async () => (await openConnections()) === 0);
    const client = await connect(s.port);
    s.engine.rpush('quit', ...Array.from({ length: 5_000 }, (_, i) => `item-${i}`));
    const slow = Array.from({ length: 50 }, () => command('LRANGE', 'quit', '0', '-1'));
    client.socket.write(Buffer.concat([...slow, command('QUIT')]));
    await until(() => client.received.length > 0);
    client.socket.write(command('PING'));
    await until(() => client.ended);
    await until(async () => (await openConnections()) === 0);
  });
});
