import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RESPReader } from '../../src/resp/parser.ts';
import { encode } from '../../src/resp/encoder.ts';

describe('RESP parser', () => {
  it('parses simple string', () => {
    const r = new RESPReader();
    r.feed(Buffer.from('+OK\r\n', 'ascii'));
    const cmd = r.parseCommands();
    assert.equal(cmd.length, 0); // simple string is not a command (array)
  });

  it('parses array command', () => {
    const r = new RESPReader();
    r.feed(Buffer.from('*2\r\n$4\r\nPING\r\n$5\r\nhello\r\n', 'ascii'));
    const cmd = r.parseOne();
    assert.equal(cmd.done, true);
    assert.ok(Array.isArray(cmd.value));
    assert.equal(cmd.value.length, 2);
    assert.ok(Buffer.isBuffer(cmd.value[0]));
    assert.equal(cmd.value[0].toString(), 'PING');
    assert.equal(cmd.value[1].toString(), 'hello');
  });

  it('parses multiple commands in one chunk', () => {
    const r = new RESPReader();
    r.feed(Buffer.from('*1\r\n$4\r\nPING\r\n*1\r\n$4\r\nPING\r\n', 'ascii'));
    const commands = r.parseCommands();
    assert.equal(commands.length, 2);
    assert.equal(commands[0][0].toString(), 'PING');
    assert.equal(commands[1][0].toString(), 'PING');
  });

  it('handles fragmented input', () => {
    const r = new RESPReader();
    r.feed(Buffer.from('*2\r\n$4\r\n', 'ascii'));
    let commands = r.parseCommands();
    assert.equal(commands.length, 0);
    r.feed(Buffer.from('PING\r\n$4\r\n', 'ascii'));
    commands = r.parseCommands();
    assert.equal(commands.length, 0);
    r.feed(Buffer.from('test\r\n', 'ascii'));
    commands = r.parseCommands();
    assert.equal(commands.length, 1);
    assert.equal(commands[0][0].toString(), 'PING');
    assert.equal(commands[0][1].toString(), 'test');
  });

  it('parses bulk string as Buffer', () => {
    const r = new RESPReader();
    r.feed(Buffer.from('*1\r\n$3\r\nfoo\r\n', 'ascii'));
    const commands = r.parseCommands();
    assert.equal(commands.length, 1);
    assert.ok(Buffer.isBuffer(commands[0][0]));
    assert.equal(commands[0][0].toString('utf8'), 'foo');
  });

  for (const [name, malformed, message] of [
    ['bulk length', '*1\r\n$abc\r\n', /invalid bulk length/],
    ['empty bulk length', '*1\r\n$\r\n', /invalid bulk length/],
    ['negative bulk length', '*1\r\n$-5\r\nAB\r\n', /invalid bulk length/],
    ['array length', '*abc\r\n', /invalid multibulk length/],
  ]) {
    it(`reports a malformed ${name} after the commands that precede it`, () => {
      const r = new RESPReader();
      r.feed(Buffer.from('*1\r\n$4\r\nPING\r\n' + malformed));
      assert.deepEqual(r.parseCommands().map((args) => args.map(String)), [['PING']]);
      assert.match(r.protocolError.message, message);
    });
  }
});

it('keeps fragmented binary arguments intact across bulk and pipeline boundaries', () => {
  const frame = [Buffer.from('MSET'), Buffer.from('a'), Buffer.alloc(8192, 255), Buffer.from('b'), Buffer.from('\r\n')];
  const wire = Buffer.concat([encode(frame), encode([Buffer.from('PING')])]);
  for (const size of [1, 37, 4096, wire.length]) {
    const reader = new RESPReader();
    const commands = [];
    for (let i = 0; i < wire.length; i += size) {
      reader.feed(wire.subarray(i, i + size));
      commands.push(...reader.parseCommands());
    }
    assert.deepEqual(commands, [frame, [Buffer.from('PING')]]);
    assert.equal(reader.parseOne().done, false);
  }
});
