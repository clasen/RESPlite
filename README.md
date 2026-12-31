# RESPLite

A RESP server backed by SQLite. Compatible with `redis` clients and `redis-cli`, persistent by default, with zero external daemons and a configurable application cache.

## Overview

RESPLite speaks **RESP** (the Redis Serialization Protocol), so your existing `redis` npm client and `redis-cli` work without changes. The storage layer is **SQLite**: WAL mode, FTS5 for full-text search, and a single `.db` file that survives restarts without snapshots or AOF.

It is not a Redis clone. It covers a practical subset of commands that map naturally to SQLite, suited for single-node workloads where Redis' in-memory latency is not a hard requirement.

- **Zero external services** — just Node.js or Bun and a `.db` file.
- **Client-compatible** — works with the official `redis` npm client and `redis-cli` for the supported command subset.
- **Persistent by default** — no snapshots, no AOF, no config.
- **Embeddable** — start the server and connect from the same script.
- **Full-text search** — FT.\* commands via SQLite FTS5.
- **Simple queues** — lists with BLPOP/BRPOP.

### Comparing local and container deployments

A local RESPLite process can have lower latency than Redis in Docker on the same host. Docker networking adds overhead, so [benchmark your deployment](#benchmark-redis-vs-resplite) with the network path your clients use. The [version benchmarks](#version-benchmarks) compare two releases of RESPLite on the same host.

If you run a large Redis instance without replicas, see [Migration from Redis](#migration-from-redis) for a walkthrough of the bulk import, dirty-key tracking, and cutover to SQLite.

## What's new in 3.1.5

- **Sorted-set ranks.** `ZRANK` and `ZREVRANK` no longer count every member ahead of the one you ask for. Sorted sets with 5,000 members or more keep member counts per block in memory. With 1,000,000 members, calling the engine directly on Bun, a typical `ZREVRANK` dropped from 6.5 ms to 0.02 ms. The first rank asked of each sorted set after a restart, or after another process writes to the database, reads the whole set once (39 ms in the same test). The database format does not change.

## What's new in 3.1.4

- **Sorted sets.** `ZRANK` and `ZREVRANK` take about half the time on large sorted sets. `ZRANGE` and `ZREVRANGE` with negative indexes, and `ZREMRANGEBYRANK`, start from the nearer end, and removing a range no longer recounts the whole set. With 200,000 members, calling the engine directly, `ZRANGE key -10 -1` dropped from 2.6 ms to 10 µs, and a `ZREMRANGEBYSCORE` that matches nothing from 2.7 ms to 5 µs.
- **Development.** The repository uses Bun to install, build, lint, type-check, and test. The published package still runs on Node and Bun.

## What's new in 3.1.3

- **Performance.** Empty Buffers are normalized once, when they enter the engine, where 3.1.1 and 3.1.2 checked every parameter of every query. Pipelined writes are about 1.5% faster.
- **Documentation.** The [version benchmarks](#version-benchmarks) and the [comparison with Redis](#benchmark-redis-vs-resplite) have new measurements.

## What's new in 3.1.2

- **`HSCAN`.** `MATCH` works on hashes with very long field names. A 20 KB field used to fail with `Maximum call stack size exceeded`. As in `SCAN` and `KEYS`, a pattern with an unclosed `[` now matches nothing; write `\[` to match a literal bracket.

## What's new in 3.1.1

- **Migration.** 3.1.0 could not import a key with an empty name or a hash with an empty field name. If your Redis data has either and you migrated it with 3.1.0, import it again into a new database.
- **Embedded engine.** Empty Buffers that had already been sent through a socket are stored as empty strings. `set()` used to fail with them, and `sadd()` lost the member.
- **`KEYS`.** A pattern with many wildcards no longer blocks the server. Matching works on bytes, as in Redis, so `?` stands for one byte and patterns match binary keys.

## What's new in 3.1.0

You can reuse a 3.0 database as it is. **If you migrated binary data or hashes with field expirations from Redis using an earlier version, import them again:** the importer could corrupt binary values, skip keys with binary names, and drop field expirations, and `verify()` could miss it.

- **Migration.** Keys and values are copied byte by byte, along with hash field expirations. `applyDirty()` replaces each changed key, so it drops removed elements and handles type changes. `verify()` compares bytes and field expirations.
- **Stability.** A malformed RESP length closes that connection with an error; it used to exhaust the server's memory. The expiration sweeper retries later when another process holds the database, where it used to crash the server.
- **Queues.** An item is no longer lost when a client blocked in `BLPOP` or `BRPOP` disconnects with commands still pending.
- **Empty strings.** `RENAME`, `LREM`, `ZMPOP`, `ZREMRANGEBYRANK`, and field expiry handle empty values, fields, and members.
- **Commands.** `SCAN` accepts `MATCH`, `COUNT`, and `TYPE`, and rejects invalid cursors and options. `LPOP`, `RPOP`, and `SPOP` remove nothing for a count of `0` and reject negative or invalid counts. Earlier versions could remove an element in those cases.
- **Performance.** Rewriting a cached key is faster: with 50,000 keys in the cache and pipelines of 100 commands over TCP, repeated `SET` rose from 32,000 to 162,000 operations per second and `INCR` from 20,000 to 144,000 in the [version benchmarks](#pipelined-writes-with-a-full-cache). `LREM`, `ZRANK`, `RENAME`, multi-key `DEL`, and single-member `SPOP` and `SRANDMEMBER` also do less work on large collections.

If you pass your own client to `runBulkImport()`, `runApplyDirty()`, or `runVerify()`, its `sendCommand(args, { returnBuffers: true })` must return bulk strings as Buffers for binary data to survive. A key whose raw read fails is reported as an error.

## What's new in 3.0.0

- Integer counters now support the full signed 64-bit range. If you call `createEngine()` directly, [update your counter handling](#upgrading-from-2x) for `number | bigint` results. RESP2 clients still receive integer replies.
- Incrementing or decrementing a string counter preserves its TTL. `RENAME` preserves hash field expirations, and a hash disappears when its last field expires. Servers started with `createRESPlite()` now clean up expired data in the background.
- `MONITOR` only sees commands on its own server. A blocked `BLPOP` or `BRPOP` receives an item after the write batch commits. If the batch rolls back, the client keeps waiting.
- The Redis importer saves its position after each complete `SCAN` page. Replaying a page replaces lists without duplicating their elements.
- `SCAN` and sequential `HSCAN` calls can skip earlier pages. `KEYS` avoids a lookup per key, `SET` does less database work, and the RESP parser copies less data when a large command arrives in chunks.

In the [version benchmarks](#version-benchmarks), a full in-memory scan of 50,000 keys in pages of 10 took 58 ms, down from 404 ms in 2.1.0.

## Install

```bash
npm install resplite
```

Requires Node.js 22.18+ or Bun. RESPLite uses the runtime's built-in `node:sqlite` module, so there is no native dependency to compile. On Node.js 22 the module still prints an `ExperimentalWarning` on first use.

## Upgrading from 2.x

Stop the 2.x server cleanly and back up the SQLite database. Run `npm install resplite@3` in your application, then restart with the same `db` path. You can reuse the existing database without exporting it or running the Redis importer. Check `resplite_version` in `INFO server` after startup.

### Embedded counters

If you use `createEngine()` from `resplite/embed`, **five methods now return `number | bigint`**. In 2.x, `incr`, `decr`, `incrby`, `decrby`, and `hincrby` always returned `number`. In 3.0.0 they return `bigint` for results outside JavaScript's safe integer range and `number` otherwise.

Let TypeScript infer the result or change explicit `number` annotations to `number | bigint`. Use `BigInt(result)` for exact integer arithmetic and `result.toString()` to serialize a decimal string in JSON. Pass large increments as decimal strings so JavaScript preserves every digit.

```javascript
import { createEngine, openDb } from 'resplite/embed';

const db = openDb(':memory:');
try {
  const engine = createEngine({ db });
  engine.set('count', '9007199254740991');
  const count = engine.incr('count'); // 9007199254740992n
  console.log(JSON.stringify({ count: count.toString() })); // {"count":"9007199254740992"}
} finally {
  db.close();
}
```

If you connect over TCP, check how your client decodes large integer replies. A client that decodes integers as a JavaScript `number` can round the result. `GET` and `HGET` return the current value as exact decimal text.

### Behavior to check before switching traffic

- **Integer inputs.** Use signed 64-bit decimal integers. Integer counter commands reject values such as `1.5`, `12abc`, `+1`, and `01`. Overflow leaves the stored value unchanged.
- **Scan cursors.** Restart any unfinished 2.x `SCAN` at `0`. The cursor now identifies the last row visited. Treat it as opaque and pass it back unchanged until it reaches `0`. Key order can change.
- **Expiration.** `DEL` and `UNLINK` exclude expired keys from their counts. `PERSIST` returns `0` for a key without a TTL. A hash with no live fields counts as absent for `EXISTS`, `TYPE`, `SET NX`, `DBSIZE`, and `SCAN`. Check critical counters and TTLs against your source of truth if 2.x may have rounded a value or dropped an expiration.
- **Interrupted Redis imports.** A 2.x checkpoint could skip part of a page or replay list entries. Compare keys and list contents with the source even if a resumed run reported `completed`. If you cannot confirm completeness, [import from Redis](#migration-from-redis) into a fresh database with a new `runId` and verify it before cutover.

## AI Skill

```bash
npx skills add https://github.com/clasen/RESPLite
```

## JavaScript quick start

The recommended way to use RESPLite is from your own Node.js script, creating the server with the options and observability hooks your app needs. If you prefer a standalone server or terminal workflow, see [CLI and standalone server reference](#cli-and-standalone-server-reference) below.

### Recommended server script

In a typical app, you start RESPLite from your own process and attach hooks for observability. The client still receives the same RESP responses; hooks are for logging and monitoring only.

```javascript
import LemonLog from 'lemonlog';
const log = new LemonLog('RESPlite');

const srv = await createRESPlite({
  port: 6380,
  db: './data.db',
  cache: {
    maxEntries: 50_000,
    maxBytes: 64 * 1024 * 1024,
    maxHashFields: 256,
    maxHashBytes: 256 * 1024,
    maxSetMembers: 256,
    maxSetBytes: 256 * 1024,
    maxListItems: 256,
    maxListBytes: 256 * 1024,
    maxZsetMembers: 256,
    maxZsetBytes: 256 * 1024,
  },
  search: {
    minPrefix: 3,     // FT.SEARCH rejects shorter prefix terms such as "ab*"
    maxResults: 10_000,
    timeoutMs: 500,   // 0 disables the default budget
  },
  commandPolicy: {
    rename: { KEYS: 'SAFE_KEYS' }, // original KEYS is blocked
    disabled: ['MONITOR'],         // blocked as unsupported
  },
  hooks: {
    onUnknownCommand({ command, argv, clientAddress }) {
      log.warn({ command, argv, clientAddress }, 'unsupported command');
    },
    onCommandError({ command, argv, error, clientAddress }) {
      log.warn({ command, argv, error, clientAddress }, 'command error');
    },
    onSocketError({ error, clientAddress }) {
      log.error({ error, clientAddress }, 'connection error');
    },
  },
});
```

The hot string and small-collection cache is enabled by default with the limits shown above. SQLite remains the source of truth. Complete hashes, sets, lists, and sorted sets above their per-type limits are not cached; hashes with field TTLs are also excluded. Pass `cache: false` to disable it, or provide only the limits you want to override.

Use one RESPlite server per database in production. Independent processes do not invalidate each other's hot caches. Disable caching if another process accesses the same database; this alone does not guarantee cross-process atomicity for every command.

Available hooks:

- `onUnknownCommand`: client sent an unsupported command, such as `XADD` or `EVAL` on an instance without scripting. Payload includes `argv` (full command line as strings, e.g. `['CLIENT','LIST']`) so you can log exactly what was sent.
- `onCommandError`: a command failed because of wrong type, invalid args, or a handler error. Payload includes `argv` for the full command line.
- `onSocketError`: the connection socket emitted an error, for example `ECONNRESET`.

If you want a tiny in-process smoke test that starts RESPLite and connects with the `redis` client in the same script, see [Minimal embedded example](#minimal-embedded-example) below.

### Optional Lua scripting

#### Fengari adapter (trusted scripts)

Start with Fengari for trusted application scripts. `resplite/scripting` exports `createFengariScripting(fengari, options)`, a stable adapter for application-controlled, trusted scripts, tested with `fengari@0.1.5`. Only enable it where callers allowed to execute or load scripts are trusted. Install Fengari in the consuming application; RESPLite does not import or install it at runtime. Both Lua libraries are development dependencies of RESPLite for testing only.

```bash
npm install fengari@0.1.5
```

```javascript
import fengari from 'fengari';
import { createRESPlite } from 'resplite/embed';
import { createFengariScripting } from 'resplite/scripting';

const srv = await createRESPlite({
  db: './data.db',
  scripting: createFengariScripting(fengari),
});
```

Fengari needs no asynchronous module initialization. The commands, source cache, RESP2 conversions, command policy, atomic execution and lifecycle described below apply to both adapters.

**The supported scope has these resource and compatibility limits:**

- Fengari implements Lua 5.3 with 32-bit integers and double-precision floats. Integer arithmetic can wrap at 32 bits; it is not interchangeable with Lua 5.4 or Redis Lua 5.1 for all scripts.
- Memory belongs to the JavaScript garbage collector. There is no per-state memory cap; passing `maxMemoryBytes` is rejected explicitly.
- Instruction hooks interrupt yieldable Lua loops. In native callbacks such as `table.sort` comparators, interruption raises a catchable Lua error. A script that repeatedly catches it can keep running past `timeoutMs`; commands after the deadline are refused, but execution is not guaranteed to terminate. Native operations and synchronous SQLite calls also cannot be preempted.

#### Shared scripting behavior

This enables `EVAL script numkeys [keys...] [args...]`, `EVALSHA sha numkeys [keys...] [args...]`, `SCRIPT LOAD`, `SCRIPT EXISTS`, and `SCRIPT FLUSH [SYNC]` for that instance. Without the plugin, these commands remain unsupported and are absent from `COMMAND`. `SCRIPT FLUSH ASYNC` is not supported.

Scripts receive `KEYS`, `ARGV`, `redis.call`, `redis.pcall`, `redis.error_reply`, and `redis.status_reply`. `redis.call` raises command errors; `redis.pcall` returns `{err=message}`. Missing values become Lua `false`; returned `false`/`nil` becomes RESP null, `true` becomes `1`, and numeric replies are truncated to integers. Numeric replies outside JavaScript's safe integer range are rejected. Arrays stop at the first Lua `nil`; nested status/error replies are supported. Keys, arguments, source and bulk replies preserve arbitrary bytes, including NUL and invalid UTF-8. Error/status messages are text with line breaks replaced by spaces.

Available commands inside scripts are the implemented string, hash, set, non-blocking list, sorted-set, key and TTL commands, plus `PING` and `ECHO`. Administrative commands, Pub/Sub, `FT.*`, blocking commands and nested scripting are rejected. Existing command rename/disable rules also apply inside scripts. Hooks and `MONITOR` report the outer invocation, not each internal command.

Each execution has a fresh Lua state. Basic functions (`assert`, `error`, `ipairs`, `next`, `pairs`, `pcall`, `select`, `tonumber`, `tostring`, `type`, `xpcall`) and the `string`, `table`, and `math` libraries are available, except `string.dump`. Filesystem, OS, JavaScript, module loading, metatable access, coroutines and external bytecode are not exposed.

`cjson.encode`, `cjson.decode` and `cjson.null` follow Redis' default `cjson` behavior: `/` is escaped, numbers use 14 significant digits, empty tables encode as `{}`, arrays with holes encode `null` unless excessively sparse, and nesting is limited to 1,000 levels. JSON `null` decodes to `cjson.null`, which a script reply converts to RESP null. Strings are bytes in both directions; `\u` escapes decode to UTF-8. Decoding accepts standard JSON numbers only and returns Lua integers for integral values within the runtime's integer range. Other `cjson` functions and settings are not available.

The trusted internal bootstrap is compiled once per supplied Lua module and reused as bytecode. User scripts remain text-only and are compiled for each execution; `EVALSHA` reuses the cached SHA-1 without hashing the source again.

Scripts execute synchronously: other clients of the same server cannot interleave commands, TTL checks use the script's starting time, and blocked list consumers wake after execution finishes. **Errors and timeouts preserve writes already performed.** Atomic execution does not imply rollback or isolation from other processes independently opening the SQLite file.

`EVAL` and `SCRIPT LOAD` cache successfully compiled source by SHA-1; execution errors do not remove it. The cache is per plugin, uses LRU eviction, and disappears on flush, close or restart. `EVALSHA` avoids transferring source but still compiles it in a fresh state; a missing or evicted hash returns `NOSCRIPT`. `SCRIPT EXISTS` does not refresh LRU order.

Limits are centralized in `src/scripting/config.js`. Override only the required values in the second argument to `createFengariScripting(fengari, options)` or `createWasmoonScripting(luaModule, options)`:

| Option | Default | Applies to |
| --- | --- | --- |
| `timeoutMs` | 1,000 | Execution budget, checked during Lua instructions and between commands |
| `maxMemoryBytes` | 16 MiB | Lua state allocations (Wasmoon only; rejected by Fengari) |
| `maxScriptBytes` | 256 KiB | Individual source size |
| `maxCachedScripts` | 256 | Cached source count |
| `maxCacheBytes` | 4 MiB | Total cached source bytes |

All limits must be positive safe integers. A script larger than either source/cache byte limit is rejected before execution. Returned tables are limited to 128 levels and cycles are rejected. With Wasmoon, timeouts cannot be suppressed by Lua `pcall`/`xpcall`; Fengari has the timeout limitations described above. Neither adapter can interrupt a synchronous SQLite operation or a native Lua operation already running. Wasmoon memory limits do not cap the Node process, command results in JavaScript, or the entire shared WebAssembly module.

`createRESPlite()` and synchronous `startServer()` both accept the prepared `scripting` option. They own the plugin and close it on shutdown or startup failure. One plugin can belong to only one server; to use the same Lua module in a group, create a separate plugin for each instance. Closed plugins cannot be reused.

For manual wiring, pass `{ pubSub, scripting }` as the fifth argument to `handleConnection()`, reuse the same engine/plugin for that server, and call `scripting.close()` during teardown. Closing is idempotent; the injected Lua module remains owned by the application. Plain CLI startup does not load a plugin automatically; use a JavaScript launcher to prepare one.

The adapters provide Lua 5.3 (Fengari) or Lua 5.4 (Wasmoon) scripting subsets, not full compatibility with Redis Lua 5.1. `cmsgpack`, `bit`, `SCRIPT KILL`, `BUSY`, Redis Functions, read-only scripting variants and persistent scripts are not implemented.

#### Wasmoon adapter (resource limits)

Use Wasmoon when a per-state memory cap and a protected-call-resistant timeout are required.

Install Wasmoon in the application that hosts RESPLite. RESPLite does not install or import it at runtime; the adapter is tested with `wasmoon@1.16.0` (Lua 5.4).

```bash
npm install wasmoon@1.16.0
```

```javascript
import { LuaFactory } from 'wasmoon';
import { createRESPlite } from 'resplite/embed';
import { createWasmoonScripting } from 'resplite/scripting';

const luaModule = await new LuaFactory().getLuaModule();
const srv = await createRESPlite({
  db: './data.db',
  scripting: createWasmoonScripting(luaModule),
});
```

#### Scripting benchmark

Fengari performance measurements should run in a child process with an external watchdog; they do not establish equivalent compatibility or resource limits.

From a development checkout, run the comparison against Redis on `127.0.0.1:6379` with:

```bash
BENCH_OUTPUT=/tmp/resplite-scripting-benchmark.json node scripts/benchmark-scripting.js
```

The benchmark starts separate Wasmoon and Fengari servers with temporary SQLite WAL databases, rotates target order over three rounds, and measures one and eight clients. It uses unique Redis keys and deletes them afterward; it does not flush Redis. Counts, warmup and watchdog duration are defined in the benchmark's `config` object.

### Command hardening (rename/disable)

You can harden the command surface by renaming sensitive commands and/or disabling them:

```javascript
const srv = await createRESPlite({
  db: './secure.db',
  commandPolicy: {
    rename: {
      KEYS: 'SAFE_KEYS',
      DEL: 'RMDEL',
    },
    disabled: ['MONITOR', 'CLIENT'],
  },
});
```

Behavior:
- `rename`: only the new alias is accepted; the original command name is blocked.
- `disabled`: command is blocked and replies with `ERR command not supported yet`.
- `COMMAND`, `COMMAND COUNT`, and `COMMAND INFO` hide renamed commands entirely (both original names and aliases), and exclude disabled commands.

## Migration from Redis

RESPLite is a good fit for migrating **non-replicated Redis** instances that have **grown large** (e.g. tens of GB) and where RESPLite's latency is acceptable. The recommended path is to drive the migration from a Node.js script via `resplite/migration`, keeping preflight, dirty tracking, bulk import, cutover, and verification in one place.

`resplite/migration` connects to the source with the `redis` client, an optional peer dependency. Install it in the application that runs the migration:

```bash
npm install redis@4
```

### Recommended migration script

The full flow can run from a single script: inspect Redis, enable keyspace notifications, track dirty keys in-process, bulk import with checkpoints, apply dirty keys during cutover, verify, and disconnect cleanly.

```javascript
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { createMigration } from 'resplite/migration';

const m = createMigration({
  from:  'redis://127.0.0.1:6379',  // source Redis URL (default)
  to:    './resplite.db',           // destination SQLite DB path (required)
  runId: 'my-migration-1',          // unique run ID (required for bulk/status/applyDirty)

  // optional
  scanCount:      5000,
  batchKeys:      1000,
  batchBytes:     64 * 1024 * 1024,  // 64 MB
  maxRps:         0,                  // 0 = unlimited
  concurrency:    8,                  // parallel key imports during bulk
  // estimatedTotalKeys: info.keyCountEstimate, // optional ETA baseline (can also be set per bulk call)

  // If your Redis deployment renamed CONFIG for security:
  // configCommand: 'MYCONFIG',
});

// Step 0 — Preflight: inspect Redis before starting
const info = await m.preflight();
console.log('keys (estimate):', info.keyCountEstimate);
console.log('type distribution:', info.typeDistribution);
console.log('notify-keyspace-events:', info.notifyKeyspaceEvents);
console.log('CONFIG available:', info.configCommandAvailable);  // false if renamed
console.log('recommended params:', info.recommended);

// Step 0b — Enable keyspace notifications (required for dirty-key tracking)
// Reads the current value and merges the new flags — existing flags are preserved.
const ks = await m.enableKeyspaceNotifications();
// → { ok: true, previous: '', applied: 'KEA' }
// If CONFIG is renamed and configCommand was not set, ok=false and error explains how to fix it.

// Start dirty tracking (in-process, same script)
let dirtyLogging = true;
await m.startDirtyTracker({
  onProgress: (p) => {
    if (dirtyLogging) {
      console.log(`[dirty ${p.totalEvents}] event=${p.event} key=${p.key}`);
    }
  },
});

// Step 1 — Bulk import (checkpointed, resumable). Same script to start or continue.
// Use keyCountEstimate from preflight to compute ETA/progress during bulk.
await m.bulk({
  estimatedTotalKeys: info.keyCountEstimate,
  onProgress: (r) => {
    const pct = r.progress_pct != null ? r.progress_pct.toFixed(1) : '—';
    const eta = r.eta_seconds != null ? `${r.eta_seconds}s` : '—';
    console.log(
      `scanned=${r.scanned_keys} migrated=${r.migrated_keys} errors=${r.error_keys} progress=${pct}% eta=${eta} rate=${r.keys_per_second.toFixed(1)} keys/s`
    );
  },
});

// Check status at any point (synchronous, no Redis needed)
const { run, dirty } = m.status();
console.log('bulk status:', run.status, '— dirty counts:', dirty);

// Stop dirty progress logs so the next prompt is visible (tracker keeps recording until stopDirtyTracker)
dirtyLogging = false;

// Step 2 — Pause for cutover:
// stop the app that is still writing to Redis, then press Enter.
// (readline reads from stdin, so Enter is captured even if anything else writes to stdout.)
const rl = createInterface({ input: stdin, output: stdout });
await rl.question('Stop app traffic to Redis, then press Enter to apply the final dirty set...');
rl.close();

// Step 3 — Apply dirty keys that changed in Redis during bulk
await m.applyDirty({
  concurrency: 32,
  batchKeys: 5000,
  onProgress: (r) => {
    console.log(
      `dirty processed=${r.dirty_keys_processed} pending=${r.dirty_pending} ` +
      `applied=${r.dirty_keys_applied} deleted=${r.dirty_keys_deleted} ` +
      `rate=${r.dirty_keys_per_second.toFixed(1)} keys/s eta=${r.dirty_eta_seconds ?? '—'}s`
    );
  },
});

// Step 3b — Stop tracker after cutover
await m.stopDirtyTracker();

// If the source also uses FT.*, this is where you would run m.migrateSearch().
// Step 3c — Migrate RediSearch indices after writes are frozen
await m.migrateSearch({
  onProgress: (r) => {
    console.log(`[search ${r.name}] docs=${r.docsImported} skipped=${r.docsSkipped} warnings=${r.warnings.length}`);
  },
});

// Step 4 — Verify a sample of keys match between Redis and the destination
const result = await m.verify({ samplePct: 0.5, maxSample: 10000 });
console.log(`verified ${result.sampled} keys — mismatches: ${result.mismatches.length}`);

// Disconnect Redis when done
await m.close();
```

**Resuming a bulk import**

With `resume: true` (the default), rerun the script with the same Redis source, SQLite destination, and `runId`. Starting in 3.0.0, the importer saves the cursor and counters together after it processes a full Redis `SCAN` page. An `onProgress` callback can report work beyond the last saved page.

On `SIGINT` or `SIGTERM`, the importer marks the run `aborted`, closes its SQLite connection, and rejects `m.bulk()` with code `BULK_ABORTED`. The next run replays the interrupted page. Each list import replaces the contents and TTL in one transaction, so replaying a page cannot append the same items twice.

The JS API can run the dirty-key tracker in-process via `m.startDirtyTracker()` / `m.stopDirtyTracker()`, so the full flow stays inside a single script.

For a real cutover, the simplest flow is: let bulk finish, stop the app that still writes to Redis, press Enter to apply the final dirty set, run `migrateSearch()` if you use `FT.*`, and then switch traffic to RESPLite.

The KV bulk flow imports strings, hashes, sets, lists, and zsets. If your source also uses `FT.*` indices, see [Migrating RediSearch indices](#migrating-redisearch-indices).

#### Renamed CONFIG command

If your Redis instance has the `CONFIG` command renamed (a common hardening practice), pass the new name to `createMigration`:

```javascript
const m = createMigration({
  from: 'redis://10.0.0.10:6379',
  to:   './resplite.db',
  runId: 'run_001',
  configCommand: 'MYCONFIG',  // the renamed command
});

// preflight will use MYCONFIG GET notify-keyspace-events
const info = await m.preflight();
// info.configCommandAvailable → false if the name is wrong

// enableKeyspaceNotifications will use MYCONFIG SET notify-keyspace-events KEA
const result = await m.enableKeyspaceNotifications({ value: 'KEA' });
```

The same `configCommand` override is used by `preflight()` and `enableKeyspaceNotifications()` in the programmatic flow.

#### Low-level re-exports

If you need more control, the individual functions and registry helpers are also exported:

```javascript
import {
  runPreflight, runBulkImport, runApplyDirty, runVerify,
  getRun, getDirtyCounts, createRun, setRunStatus, logError,
} from 'resplite/migration';
```

## JavaScript examples

Once connected through the `redis` client, you can use RESPLite with the usual Redis-style API.

### Minimal embedded example

```javascript
import { createClient } from 'redis';
import { createRESPlite } from 'resplite/embed';

const srv = await createRESPlite({ db: './my-app.db' });
const client = createClient({ socket: { port: srv.port, host: '127.0.0.1' } });
await client.connect();

await client.set('hello', 'world');
console.log(await client.get('hello'));  // → "world"

await client.quit();
await srv.close();
```

### Multiple embedded instances

Use `createRESPliteGroup` when one process owns two or more independent RESPLite servers:

```javascript
import { createRESPliteGroup } from 'resplite/embed';

const group = await createRESPliteGroup({
  main: {
    port: 6380,
    db: './main.db',
  },
  volatile: {
    port: 6379,
    db: ':memory:',
  },
});

console.log(group.servers.main.port);
await group.close();
```

The group starts instances in declaration order, rolls back those already running if a later start fails, and owns one `SIGTERM`/`SIGINT` handler pair. `group.close()` is idempotent and attempts to close every instance before reporting an `AggregateError`. Pass `{ gracefulShutdown: false }` as the second argument when the application owns process shutdown. Persistent instances in the same group must use different SQLite files.

The group coordinates lifecycle only. Its instances do not share data, cache, or Pub/Sub subscriptions.

### Strings, TTL, and key operations

```javascript
// SET with expiration
await client.set('session:abc', JSON.stringify({ user: 'alice' }));
await client.expire('session:abc', 3600);      // expire in 1 hour
console.log(await client.ttl('session:abc'));  // → 3600 (approx)

// Set only when absent, with a TTL (locks and singletons)
console.log(await client.set('lock:report', 'worker-1', { NX: true, EX: 30 }));  // → "OK", or null when taken
console.log(await client.set('lock:report', 'worker-2', { XX: true, GET: true })); // → "worker-1"

// Atomic counters
await client.set('visits', '0');
await client.incr('visits');
await client.incrBy('visits', 10);
console.log(await client.get('visits'));       // → "11"

// Multi-key operations
await client.mSet(['k1', 'v1', 'k2', 'v2']);
const values = await client.mGet(['k1', 'k2', 'missing']);
console.log(values);  // → ["v1", "v2", null]

const created = await client.mSetNX({ 'new:1': 'v1', 'new:2': 'v2' });
console.log(created); // → true only when every key was absent

// Key existence and deletion
console.log(await client.exists('k1'));        // → 1
await client.del('k1');
console.log(await client.exists('k1'));        // → 0
```

### Pub/Sub

Use a duplicated client because a RESP2 connection enters subscriber mode after `SUBSCRIBE` or `PSUBSCRIBE`:

```javascript
const subscriber = client.duplicate();
await subscriber.connect();

await subscriber.subscribe('events:orders', (message, channel) => {
  console.log(channel, message);
});

console.log(await client.publish('events:orders', 'order-42')); // → 1

await subscriber.unsubscribe('events:orders');
await subscriber.quit();
```

RESPLite also supports pattern subscriptions through `pSubscribe()` and the `PUBSUB CHANNELS`, `PUBSUB NUMSUB`, and `PUBSUB NUMPAT` introspection commands. Pub/Sub state is ephemeral and belongs to one running RESPLite server instance: messages are not stored in SQLite, offline subscribers miss them, and separate server processes that open the same database do not share subscriptions.

Subscriber connections buffer outgoing messages in order while the socket is congested and resume writing on `drain`. Pending output is limited to 32 MiB per connection, including both the application queue and the socket buffer. Exceeding this limit disconnects that subscriber and discards its pending messages; other subscribers continue receiving. Embedded servers report the error code `PUBSUB_OUTPUT_LIMIT` through `hooks.onSocketError`.

### Hashes

```javascript
await client.hSet('user:1', { name: 'Martin', age: '42', city: 'BCN' });

console.log(await client.hGet('user:1', 'name'));     // → "Martin"

const user = await client.hGetAll('user:1');
console.log(user);  // → { name: "Martin", age: "42", city: "BCN" }

await client.hIncrBy('user:1', 'age', 1);
console.log(await client.hGet('user:1', 'age'));      // → "43"

console.log(await client.hExists('user:1', 'email')); // → false
```

### Sets

```javascript
await client.sAdd('tags', ['node', 'sqlite', 'redis']);
console.log(await client.sMembers('tags'));           // → ["node", "sqlite", "redis"]
console.log(await client.sIsMember('tags', 'node'));  // → true
console.log(await client.smIsMember('tags', ['node', 'missing'])); // → [true, false]
console.log(await client.sCard('tags'));              // → 3

await client.sRem('tags', 'redis');
console.log(await client.sCard('tags'));              // → 2
```

### Lists

```javascript
await client.lPush('queue', ['c', 'b', 'a']);      // push left: a, b, c
await client.rPush('queue', ['d', 'e']);           // push right: d, e

console.log(await client.lLen('queue'));           // → 5
console.log(await client.lRange('queue', 0, -1));  // → ["a", "b", "c", "d", "e"]
console.log(await client.lIndex('queue', 0));      // → "a"

console.log(await client.lPop('queue'));           // → "a"
console.log(await client.rPop('queue'));           // → "e"

const popped = await client.lmPop(['primary', 'queue'], 'LEFT', { COUNT: 2 });
console.log(popped); // → ["queue", ["b", "c"]] (first non-empty key)
```

### Blocking list commands (BLPOP / BRPOP)

`BLPOP` and `BRPOP` block until an element is available or a timeout (seconds) is reached. Use them for simple queues or coordination between producers and consumers.

```javascript
// Consumer: block up to 10 seconds for an element from "tasks" or "fallback"
const result = await client.blPop(['tasks', 'fallback'], 10);
// result is { key: 'tasks', element: 'item1' } or null on timeout

// Producer (e.g. another client or process)
await client.rPush('tasks', 'item1');
```

- **Timeout**: `0` = block indefinitely; `> 0` = block up to that many seconds.
- **Return**: `{ key, element }` on success, or `null` on timeout.
- **Multi-key**: Keys are checked in order; the first key that has an element wins. One push wakes at most one blocked client (FIFO per key).

### Sorted sets

```javascript
await client.zAdd('leaderboard', [
  { score: 100, value: 'alice' },
  { score: 250, value: 'bob' },
  { score: 175, value: 'carol' },
]);

console.log(await client.zCard('leaderboard'));                // → 3
console.log(await client.zScore('leaderboard', 'bob'));        // → 250
console.log(await client.zmScore('leaderboard', ['bob', 'missing'])); // → [250, null]
console.log(await client.zRange('leaderboard', 0, -1));        // → ["alice", "carol", "bob"]
console.log(await client.zRangeByScore('leaderboard', 100, 200)); // → ["alice", "carol"]

const top = await client.zmPop('leaderboard', 'MAX', { COUNT: 2 });
// → { key: "leaderboard", elements: [{ value: "bob", score: 250 }, ...] }
```

### Full-text search (RediSearch-like)

```javascript
// Create an index
await client.sendCommand(['FT.CREATE', 'articles', 'SCHEMA', 'payload', 'TEXT']);

// Add documents
await client.sendCommand([
  'FT.ADD', 'articles', 'doc:1', '1', 'REPLACE', 'FIELDS',
  'payload', 'Introduction to SQLite full-text search'
]);
await client.sendCommand([
  'FT.ADD', 'articles', 'doc:2', '1', 'REPLACE', 'FIELDS',
  'payload', 'Building a Redis-compatible server in Node.js'
]);

// Search
const results = await client.sendCommand([
  'FT.SEARCH', 'articles', 'SQLite', 'NOCONTENT', 'LIMIT', '0', '10'
]);
console.log(results);  // → [1, "doc:1"]  (count + matching doc IDs)

// Autocomplete suggestions
await client.sendCommand(['FT.SUGADD', 'articles', 'sqlite full-text', '10']);
await client.sendCommand(['FT.SUGADD', 'articles', 'sqlite indexing', '5']);
const suggestions = await client.sendCommand(['FT.SUGGET', 'articles', 'sqlite']);
console.log(suggestions);  // → ["sqlite full-text", "sqlite indexing"]
```

RESPLite runs one command at a time, so `FT.SEARCH` is bounded to keep a broad query from stalling every client. The `search` option of `createRESPlite()` and `startServer()` sets the guards, modeled on RediSearch:

| Option | Default | Effect |
|---|---|---|
| `minPrefix` | `3` | Prefix terms need at least this many characters before `*` (RediSearch `MINPREFIX` defaults to 2). `"ab*"` returns an error instead of making SQLite merge the postings of every term that starts with `ab`. |
| `maxResults` | `10000` | Matches read per query. The reply's total stops at this value, and results are ranked by BM25 among the matches read, so a capped query ranks only its first `maxResults` matches in index order. |
| `timeoutMs` | `500` | Time budget per query; `0` disables it. `FT.SEARCH ... TIMEOUT <ms>` overrides it per query, and `TIMEOUT 0` disables it for that query. A query over budget fails with `ERR Timeout limit was reached`. |

`node:sqlite` cannot interrupt a running statement, so the budget is checked between matched rows. The work SQLite does before returning the first match is bounded by `minPrefix`, not by the budget.

`FT.INFO` reads `num_docs`, `fts_rows` and `num_suggestions` from in-memory counters kept in step with every write, so it costs the same on any index size. Like the key count below, they are restored from the last clean shutdown or counted when the server starts.

### Introspection and admin

```javascript
// Follow the cursor through every page (node-redis 4.x).
let cursor = 0;
do {
  const page = await client.scan(cursor);
  console.log(page.keys);
  cursor = page.cursor;
} while (cursor !== 0);

// Key type
console.log(await client.type('user:1'));  // → "hash"

// Redis-style server report and per-key stored size
const info  = await client.info();             // all sections
const stats = await client.info('keyspace');   // one section
const bytes = await client.memoryUsage('user:1');

// Admin commands (via sendCommand)
const sqliteInfo = await client.sendCommand(['SQLITE.INFO']);
const cacheInfo  = await client.sendCommand(['CACHE.INFO']);
const memInfo    = await client.sendCommand(['MEMORY.INFO']);
```

### Data persists across restarts

```javascript
import { createClient } from 'redis';
import { createRESPlite } from 'resplite/embed';

const DB_PATH = './persistent.db';

// --- First session: write data ---
const srv1 = await createRESPlite({ db: DB_PATH });
const c1 = createClient({ socket: { port: srv1.port, host: '127.0.0.1' } });
await c1.connect();
await c1.set('persistent_key', 'survives restart');
await c1.hSet('user:1', { name: 'Alice' });
await c1.quit();
await srv1.close();

// --- Second session: data is still there ---
const srv2 = await createRESPlite({ db: DB_PATH });
const c2 = createClient({ socket: { port: srv2.port, host: '127.0.0.1' } });
await c2.connect();
console.log(await c2.get('persistent_key'));     // → "survives restart"
console.log(await c2.hGet('user:1', 'name'));    // → "Alice"
await c2.quit();
await srv2.close();
```

## Migrating RediSearch indices

If your Redis source uses **RediSearch** (Redis Stack or the `redis/search` module), the best moment to run `migrateSearch()` is after the final KV cutover, once writes to Redis are already frozen. It reads index schemas with `FT.INFO`, creates them in RESPLite, and imports documents by scanning the matching hash keys.

**Programmatic API:**

```javascript
const m = createMigration({ from, to, runId });

const result = await m.migrateSearch({
  onlyIndices:     ['products', 'articles'], // omit to migrate all
  batchDocs:       200,
  maxSuggestions:  10000,
  skipExisting:    true,   // reuse existing destination index if already created
  withSuggestions: true,   // default
  onProgress: (r) => console.log(r.name, r.docsImported, r.warnings),
});
// result.indices: [{ name, created, skipped, docsImported, docsSkipped, docErrors, sugsImported, warnings, error? }]
// result.aborted: true if interrupted by SIGINT/SIGTERM
```

**What gets migrated:**

| RediSearch type | RESPLite | Notes |
|---|---|---|
| TEXT | TEXT | Direct |
| TAG | TEXT | Values preserved; TAG filtering lost |
| NUMERIC | TEXT | Stored as string; numeric range queries not supported |
| GEO, VECTOR, … | skipped | Warning emitted per field |

- Only **HASH**-based indices are supported. JSON (RedisJSON) indices are skipped.
- A `payload` field is added automatically if none of the source fields maps to it.
- Suggestions are imported via `FT.SUGGET "" MAX n WITHSCORES` (no cursor; capped at `maxSuggestions`).
- Graceful shutdown: Ctrl+C finishes the current document, closes SQLite cleanly, and exits with a non-zero code.

## CLI and standalone server reference

If you prefer operating RESPLite from the terminal, or want separate long-running processes, use the commands below.

### Run as a standalone server

```bash
bun start
```

By default the server listens on port **6379** and stores data in `data.db` in the current directory.

With Node, run the same entry point directly: `node src/index.ts`.

```bash
redis-cli -p 6379
> PING
PONG
> SET foo bar
OK
> GET foo
"bar"
```

### Standalone server script (fixed port)

Run this as a persistent background process (`node server.js`). RESPLite will listen on port 6380 and stay up until the process receives SIGINT (Ctrl+C) or SIGTERM; then it closes the server and exits cleanly. If you kill the process (for example, SIGKILL or force quit), all client connections are closed as well.

```javascript
// server.js
import { createRESPlite } from 'resplite/embed';

const srv = await createRESPlite({ port: 6380, db: './data.db' });
console.log(`RESPLite listening on ${srv.host}:${srv.port}`);
```

Then connect from any other script or process:

```bash
redis-cli -p 6380 PING
```

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `RESPLITE_PORT` | `6379` | Server port |
| `RESPLITE_DB` | `./data.db` | SQLite database file |
| `RESPLITE_PRAGMA_TEMPLATE` | `default` | SQLite PRAGMA preset (see below) |

### PRAGMA (convention over configuration)

A **template** is applied by default (`default`); you usually don't pass anything. Only pass **overrides** when you need to change specific pragmas.

| Template | Description | Key settings |
|----------|-------------|--------------|
| `default` | Balanced durability and speed (recommended) | WAL, synchronous=NORMAL, 20 MB cache |
| `performance` | Maximum throughput, reduced crash safety | WAL, synchronous=OFF, 64 MB cache, 512 MB mmap, exclusive locking |
| `safety` | Crash-safe writes at the cost of speed | WAL, synchronous=FULL, 20 MB cache |
| `minimal` | Only WAL, sync mode and foreign keys | WAL, synchronous=NORMAL, foreign_keys=ON |
| `none` | No pragmas applied, pure SQLite defaults | - |

Override specific pragmas only when needed. Overrides are applied after the template. Example — 1 GB cache:

```javascript
const srv = await createRESPlite({
  db: './data.db',
  pragma: { cache_size: -1024 * 1024 },  // negative = KiB, so 1 GiB
});
```

### Pipelining

Pipelined commands (for example, concurrent calls from the `redis` client in the same tick) are grouped into SQLite write transactions of up to 10 ms of work each, and each group's replies are sent once it commits. This removes most of the per-command commit cost. Between groups the connection yields, so one client's long pipeline does not stall the others. As in Redis, a pipeline is not atomic: other clients can run commands between its groups. Each command still succeeds or fails on its own, and replies keep their order. `QUIT`, `MONITOR`, blocking and subscription commands are never batched; commands queued behind a blocking command run once it returns.

A batch holds the database write lock until it commits. If several processes write to the same `.db` file, they wait for each other's batches.

## Version benchmarks

### TCP throughput

We ran 2.1.0, 3.0.1, and 3.1.2 on the same host with Node.js 22.23.2 and `--resplite-only`. Each run used a separate RESPLite process, a file-backed SQLite database, the `default` PRAGMA template, and the default application cache.

The table shows median **iterations per second** across twelve runs of 3,000 iterations per workload, covering every order of the three versions. Higher is better. One `SET+GET` iteration includes both commands. Differences of up to about 5% are within the noise between runs.

| Workload | 2.1.0 | 3.0.1 | 3.1.2 | Change from 3.0.1 |
|---|---:|---:|---:|---:|
| `SET+GET` | 12,550 | 13,160 | 13,400 | +1.8% |
| `GET (hot)` | 39,980 | 39,900 | 40,490 | +1.5% |
| `INCR` | 21,780 | 21,690 | 21,960 | +1.2% |
| `HGET (uncached)` | 29,260 | 29,760 | 30,450 | +2.3% |
| `LREM` | 6,650 | 6,660 | 9,530 | +43.1% |
| `SPOP` | 16,940 | 16,770 | 18,610 | +11.0% |
| `SRANDMEMBER` | 20,210 | 20,120 | 28,280 | +40.6% |
| `HSCAN(20/1000)` | 13,580 | 13,040 | 15,380 | +17.9% |

<details>
<summary>All 56 TCP workloads</summary>

| Workload | 2.1.0 | 3.0.1 | 3.1.2 | Change from 3.0.1 |
|---|---:|---:|---:|---:|
| `PING` | 22,420 | 22,380 | 22,800 | +1.9% |
| `SET+GET` | 12,550 | 13,160 | 13,400 | +1.8% |
| `GET (hot)` | 39,980 | 39,900 | 40,490 | +1.5% |
| `MSET+MGET(10)` | 8,250 | 8,230 | 8,370 | +1.7% |
| `INCR` | 21,780 | 21,690 | 21,960 | +1.2% |
| `HSET+HGET` | 12,120 | 12,080 | 12,090 | +0.1% |
| `HGET (uncached)` | 29,260 | 29,760 | 30,450 | +2.3% |
| `HGET (hot)` | 35,740 | 35,460 | 36,400 | +2.7% |
| `HMGET(10) (hot)` | 28,760 | 28,370 | 28,860 | +1.7% |
| `HGETALL(50)` | 20,700 | 20,540 | 20,840 | +1.5% |
| `HLEN(50) (uncached)` | 29,950 | 30,140 | 30,550 | +1.4% |
| `HLEN(50) (hot)` | 39,650 | 39,660 | 40,700 | +2.6% |
| `SMEMBERS(50) (hot)` | 26,300 | 26,060 | 26,060 | +0.0% |
| `SISMEMBER(50) (hot)` | 37,540 | 37,280 | 38,100 | +2.2% |
| `LRANGE(20/50) (hot)` | 30,160 | 29,970 | 30,440 | +1.6% |
| `LINDEX(50) (hot)` | 37,430 | 36,580 | 37,050 | +1.3% |
| `ZRANGE(20/100) (hot)` | 30,070 | 30,040 | 30,260 | +0.7% |
| `ZSCORE(100) (hot)` | 37,420 | 37,400 | 37,600 | +0.5% |
| `SADD+SMEMBERS` | 18,600 | 18,760 | 18,890 | +0.7% |
| `LPUSH+LRANGE` | 16,390 | 15,760 | 16,360 | +3.8% |
| `LREM` | 6,650 | 6,660 | 9,530 | +43.1% |
| `ZADD+ZRANGE` | 17,520 | 17,420 | 18,100 | +3.9% |
| `ZADD+ZREVRANGE` | 18,410 | 18,160 | 18,440 | +1.5% |
| `ZRANK+ZREVRANK` | 12,690 | 12,560 | 13,500 | +7.5% |
| `ZREVRANGEBYSCORE` | 19,270 | 19,200 | 19,450 | +1.3% |
| `SET+DEL` | 9,580 | 9,950 | 9,960 | +0.1% |
| `STRLEN` | 39,600 | 40,300 | 40,780 | +1.2% |
| `HKEYS(50)` | 25,610 | 25,670 | 25,660 | +0.0% |
| `HVALS(50)` | 25,480 | 25,760 | 25,710 | -0.2% |
| `LSET` | 22,420 | 22,600 | 21,760 | -3.7% |
| `LTRIM` | 4,760 | 4,740 | 4,510 | -4.9% |
| `RENAME` | 9,040 | 9,000 | 8,600 | -4.4% |
| `ZCOUNT` | 28,320 | 28,060 | 28,480 | +1.5% |
| `ZCARD(100)` | 30,100 | 29,520 | 29,600 | +0.3% |
| `ZINCRBY` | 21,190 | 20,620 | 20,000 | -3.0% |
| `ZREMRANGEBYRANK (pure)` | 7,220 | 7,370 | 7,080 | -3.9% |
| `ZREMRANGEBYSCORE (pure)` | 8,340 | 8,280 | 7,910 | -4.5% |
| `ZREMRANGEBYRANK (churn)` | 2,070 | 2,090 | 2,020 | -3.3% |
| `ZREMRANGEBYSCORE (churn)` | 1,950 | 1,940 | 1,920 | -1.0% |
| `SPOP` | 16,940 | 16,770 | 18,610 | +11.0% |
| `SRANDMEMBER` | 20,210 | 20,120 | 28,280 | +40.6% |
| `HINCRBY` | 21,150 | 20,780 | 20,960 | +0.9% |
| `FT.SEARCH` | 9,150 | 9,020 | 9,180 | +1.8% |
| `HSETNX (insert+reset)` | 8,200 | 8,140 | 8,100 | -0.5% |
| `HSETNX (no-op)` | 28,680 | 27,860 | 28,120 | +0.9% |
| `HMSET(10)` | 14,940 | 14,840 | 14,730 | -0.7% |
| `HINCRBYFLOAT` | 20,900 | 20,410 | 19,840 | -2.8% |
| `HSTRLEN` | 29,050 | 29,060 | 29,600 | +1.9% |
| `HSCAN(20/1000)` | 13,580 | 13,040 | 15,380 | +17.9% |
| `HRANDFIELD(10) WITHVALUES` | 26,010 | 25,560 | 25,880 | +1.3% |
| `HPEXPIRE` | 20,680 | 20,550 | 20,460 | -0.4% |
| `HEXPIREAT` | 21,500 | 21,220 | 21,520 | +1.4% |
| `HPEXPIREAT` | 21,660 | 21,780 | 21,920 | +0.6% |
| `HPTTL` | 27,660 | 28,000 | 27,760 | -0.9% |
| `HEXPIRETIME` | 27,540 | 27,610 | 27,560 | -0.2% |
| `HPEXPIRETIME` | 27,390 | 27,460 | 27,440 | -0.1% |

</details>

To repeat the TCP comparison, alternate between source checkouts of each version, run both commands twelve times in each, and take the median for each row.

```bash
bun run benchmark --resplite-only --template default --iterations 3000 --resplite-port 35921
bun run benchmark:hash --resplite-only --iterations 3000 --resplite-port 35921
```

### Pipelined writes with a full cache

The workloads above keep only a few keys in the cache. This test fills it with 50,000 keys, its default limit, and sends commands over one TCP connection to a file-backed database with a local script outside the repository. The table shows median **commands per second** across three runs. Higher is better.

| Workload | 2.1.0 | 3.0.1 | 3.1.2 | Change from 3.0.1 |
|---|---:|---:|---:|---:|
| `PING`, pipelines of 100 | 873,700 | 884,300 | 901,100 | +1.9% |
| `GET`, pipelines of 100 | 740,400 | 743,800 | 761,100 | +2.3% |
| `SET` on one key, pipelines of 100 | 30,300 | 31,900 | 162,100 | +408.2% |
| `INCR`, pipelines of 100 | 20,500 | 20,300 | 144,300 | +610.8% |
| `SET` on one key, no pipeline | 10,200 | 10,500 | 24,400 | +132.4% |

### In-memory engine and RESP parser

We measured the engine and parser separately with a local script outside the repository. These timings exclude sockets and disk I/O. The engine used SQLite `:memory:` with the application cache enabled. Each workload ran once to warm up, followed by seven samples for `SET` and `INCR`, five for key and hash traversals, three for the large list and set, and fifteen for parsing. The table shows **median milliseconds per workload**. Lower is better.

| Workload | 2.1.0 (ms) | 3.0.1 (ms) | 3.1.2 (ms) |
|---|---:|---:|---:|
| 10,000 `SET` calls on one key | 51.719 | 36.742 | 37.270 |
| 10,000 `INCR` calls on one key | 41.083 | 42.222 | 42.556 |
| 10,000 `SET` calls on one key, 50,000 keys cached | 897.970 | 872.070 | 45.266 |
| 10,000 `INCR` calls on one key, 50,000 keys cached | 854.528 | 848.388 | 50.271 |
| Full `SCAN`, 50,000 keys, 10 per page | 403.529 | 57.849 | 64.032 |
| Full `SCAN`, 50,000 keys, 256 per page | 28.271 | 15.658 | 18.336 |
| `KEYS *`, 50,000 keys | 94.587 | 17.503 | 23.341 |
| Full `HSCAN`, 20,001 fields, 10 per page | 340.726 | 23.809 | 24.232 |
| 100 `LREM` + `RPUSH` pairs, list of 20,000 | 4,431.302 | 4,598.526 | 77.302 |
| 1,000 `SRANDMEMBER` calls, set of 20,000 | 5,890.509 | 5,744.476 | 117.662 |
| Parse a `SET` with a 4 MiB value in one buffer | 0.445 | 0.247 | 0.069 |
| Parse the same command in 64 KiB chunks | 3.980 | 0.473 | 0.390 |

The TCP `HSCAN(20/1000)` workload requests the first 20 fields repeatedly. The in-memory test follows the cursor through an unchanged hash. Since 3.0.0, that sequential access resumes from the previous field, which cut the full traversal from 341 ms to 24 ms. Interleaving scans or modifying the database can prevent that optimization.

## Benchmark (Redis vs RESPLite)

This run compared native Redis 8.4 with four PRAGMA templates of RESPLite 3.1.2 on the same host using Node.js 22 and 10,000 iterations per suite. Each template ran in its own process. The figures below show complete suite iterations per second. For the effect of upgrading, see the [version benchmarks](#version-benchmarks).

| Suite | Redis (native) | default | performance | safety | minimal |
|---|---:|---:|---:|---:|---:|
| PING | 14.68K/s | 26.22K/s | 26.16K/s | 26.23K/s | 26.23K/s |
| SET+GET | 7.64K/s | 12.09K/s | 14.12K/s | 9.34K/s | 12.15K/s |
| GET (hot) | 15.54K/s | 28.18K/s | 28.04K/s | 28.08K/s | 28.02K/s |
| MSET+MGET(10) | 7.26K/s | 7.87K/s | 9.05K/s | 6.59K/s | 7.84K/s |
| INCR | 15.34K/s | 17.50K/s | 23.64K/s | 12.74K/s | 17.49K/s |
| HSET+HGET | 7.25K/s | 11.43K/s | 12.70K/s | 9.01K/s | 11.39K/s |
| HGET (uncached) | 14.78K/s | 22.97K/s | 23.84K/s | 22.86K/s | 22.80K/s |
| HGET (hot) | 15.08K/s | 26.77K/s | 26.77K/s | 26.88K/s | 26.76K/s |
| HMGET(10) (hot) | 14.25K/s | 22.78K/s | 22.83K/s | 22.78K/s | 22.75K/s |
| HGETALL(50) | 13.37K/s | 14.13K/s | 14.13K/s | 14.13K/s | 14.12K/s |
| HLEN(50) (uncached) | 15.13K/s | 24.02K/s | 24.97K/s | 24.07K/s | 24.07K/s |
| HLEN(50) (hot) | 15.20K/s | 27.48K/s | 27.60K/s | 27.59K/s | 27.53K/s |
| SMEMBERS(50) (hot) | 14.20K/s | 18.81K/s | 18.83K/s | 18.84K/s | 18.84K/s |
| SISMEMBER(50) (hot) | 14.94K/s | 27.03K/s | 27.07K/s | 27.07K/s | 27.12K/s |
| LRANGE(20/50) (hot) | 14.04K/s | 22.18K/s | 22.20K/s | 22.18K/s | 22.20K/s |
| LINDEX(50) (hot) | 14.03K/s | 26.39K/s | 26.48K/s | 26.48K/s | 26.42K/s |
| ZRANGE(20/100) (hot) | 14.40K/s | 21.90K/s | 21.89K/s | 21.88K/s | 21.90K/s |
| ZSCORE(100) (hot) | 14.73K/s | 25.86K/s | 25.81K/s | 25.78K/s | 25.71K/s |
| SADD+SMEMBERS | 13.33K/s | 18.98K/s | 19.73K/s | 13.68K/s | 18.98K/s |
| LPUSH+LRANGE | 13.57K/s | 11.93K/s | 13.11K/s | 9.26K/s | 11.91K/s |
| LREM | 7.25K/s | 6.21K/s | 6.90K/s | 4.85K/s | 6.22K/s |
| ZADD+ZRANGE | 13.10K/s | 13.49K/s | 14.73K/s | 10.12K/s | 13.42K/s |
| ZADD+ZREVRANGE | 13.38K/s | 14.20K/s | 15.49K/s | 10.83K/s | 14.16K/s |
| ZRANK+ZREVRANK | 7.35K/s | 10.57K/s | 11.28K/s | 10.57K/s | 10.53K/s |
| ZREVRANGEBYSCORE | 14.40K/s | 15.57K/s | 16.15K/s | 15.58K/s | 15.56K/s |
| SET+DEL | 7.42K/s | 6.42K/s | 6.93K/s | 4.99K/s | 6.39K/s |
| STRLEN | 15.84K/s | 28.30K/s | 28.30K/s | 28.37K/s | 28.25K/s |
| HKEYS(50) | 14.16K/s | 18.41K/s | 18.46K/s | 18.45K/s | 18.41K/s |
| HVALS(50) | 13.81K/s | 17.72K/s | 17.75K/s | 17.76K/s | 17.73K/s |
| LSET | 14.82K/s | 20.26K/s | 21.98K/s | 14.16K/s | 20.26K/s |
| LTRIM | 4.90K/s | 2.97K/s | 3.20K/s | 2.52K/s | 2.96K/s |
| RENAME | 7.64K/s | 5.58K/s | 6.05K/s | 4.32K/s | 5.58K/s |
| ZCOUNT | 14.72K/s | 22.61K/s | 23.78K/s | 22.65K/s | 22.64K/s |
| ZCARD(100) | 14.98K/s | 23.25K/s | 24.38K/s | 23.25K/s | 23.28K/s |
| ZINCRBY | 14.53K/s | 16.20K/s | 17.12K/s | 12.19K/s | 16.15K/s |
| ZREMRANGEBYRANK (pure) | 7.03K/s | 6.05K/s | 6.34K/s | 4.73K/s | 6.04K/s |
| ZREMRANGEBYSCORE (pure) | 7.09K/s | 6.73K/s | 7.21K/s | 5.22K/s | 6.71K/s |
| ZREMRANGEBYRANK (churn) | 3.26K/s | 1.59K/s | 1.67K/s | 1.44K/s | 1.59K/s |
| ZREMRANGEBYSCORE (churn) | 3.22K/s | 1.78K/s | 1.87K/s | 1.60K/s | 1.78K/s |
| SPOP | 14.72K/s | 18.06K/s | 19.62K/s | 13.11K/s | 18.09K/s |
| SRANDMEMBER | 15.38K/s | 22.65K/s | 23.39K/s | 22.49K/s | 22.54K/s |
| HINCRBY | 14.91K/s | 19.97K/s | 21.76K/s | 13.90K/s | 19.94K/s |
| FT.SEARCH | — | 7.61K/s | 8.22K/s | 8.10K/s | 8.14K/s |

The native Redis build does not include the search module, so `FT.SEARCH` has no Redis figure.

In this run, the `default` template was faster than Redis in 33 of the 42 suites with a Redis figure. Redis stayed ahead on `LPUSH+LRANGE`, `LREM`, `SET+DEL`, `LTRIM`, `RENAME`, and the four sorted-set range removals.

**Memory after the same run:**

Redis `used_memory` and Node.js `heapUsed` describe different allocators and should not be compared as equivalent measurements; RSS is included as the common process-level metric.

| Process | Reported memory | RSS | RSS delta |
|---|---:|---:|---:|
| Redis | `used_memory` 4.25 MB | 8.23 MB | — |
| RESPLite `default` | `heapUsed` 21.86 MB | 139.23 MB | +40.09 MB |
| RESPLite `performance` | `heapUsed` 38.87 MB | 143.25 MB | +42.77 MB |
| RESPLite `safety` | `heapUsed` 39.85 MB | 143.38 MB | +43.20 MB |
| RESPLite `minimal` | `heapUsed` 27.04 MB | 135.77 MB | +34.86 MB |

All four RESPLite variants finished with the application cache enabled and the same counters: 26 entries (8.46 KB), 259,999 hits, 94,012 misses, and a 73.44% hit ratio. The benchmark coordinator process finished at 40.71 MB heap used and 134.55 MB RSS; its heap delta was +8.10 MB.

To reproduce the all-template benchmark, run `bun run benchmark`. Use `bun run benchmark --template default` to measure only the default template. Numbers depend on the host, process state, and whether Redis is native or in Docker; compare results from the same run rather than treating this snapshot as a universal performance guarantee.

To benchmark only the hash commands added after the original snapshot:

```bash
bun run benchmark:hash
```

This focused run compares `HSETNX` (successful insert and existing-field no-op), `HMSET`, `HINCRBYFLOAT`, `HSTRLEN`, `HSCAN`, `HRANDFIELD`, and the millisecond/absolute hash-field expiration commands against Redis. `HSETNX (insert+reset)` is a two-command workload because each successful insertion is preceded by `HDEL`; every other row is one measured command per iteration. Use `--iterations`, `--redis-port`, `--resplite-port`, or `--resplite-only` as with the main benchmark.

To compare the cache behavior under the same workload:

```bash
bun run benchmark --template default --compare-caches --cache-only
```

This starts three isolated RESPlite processes:

| Variant | RESPlite cache | SQLite cache configuration |
|---|---|---|
| `cache-off` | Disabled | Selected PRAGMA template |
| `cache-default` | 50k entries / 64 MiB | Selected PRAGMA template |
| `cache-production` | 200k entries / 512 MiB | 1 GiB page cache / 2 GiB mmap |

The report includes hot and uncached reads for strings, hashes, sets, lists, and sorted sets, uplift relative to `cache-off`, RSS per process, and `CACHE.INFO` counters. `--cache-only` limits execution to the cache-sensitive workloads; omit it to run the complete benchmark. Add `--resplite-only` when Redis is not available:

```bash
bun run benchmark --template default --compare-caches --cache-only --resplite-only
```

### Pub/Sub benchmark

Run the dedicated Pub/Sub comparison with:

```bash
bun run benchmark:pubsub
```

The default matrix measures direct-channel and pattern delivery with 1, 10, and 100 subscribers, plus a zero-subscriber `PUBLISH` baseline, using 64-byte and 1-KiB payloads. Connection setup, subscription acknowledgements, and a 100-publication warmup are excluded from the measured interval. The report includes publications per second, delivered messages per second, and end-to-end delivery latency at p50, p95, and p99.

Use smaller settings for a quick local run:

```bash
bun run benchmark:pubsub --iterations 100 --warmup 10 --subscribers 0,1,10 --message-sizes 64
```

Redis must be listening on port 6379 unless `--redis-port` is provided. To measure only RESPLite, use `--resplite-only`. The benchmark starts one isolated RESPLite process with an in-memory database because Pub/Sub messages and subscriptions are ephemeral; select its PRAGMA template with `--template` if needed.

## Compatibility matrix

### Supported commands

| Category | Commands |
|---|---|
| **Connection** | PING, ECHO, QUIT |
| **Strings** | GET, SET, SETNX, MGET, MSET, MSETNX, DEL, UNLINK, EXISTS, INCR, DECR, INCRBY, DECRBY, STRLEN |
| **TTL** | EXPIRE, PEXPIRE, TTL, PTTL, PERSIST |
| **Hashes** | HSET, HSETNX, HMSET, HGET, HMGET, HGETALL, HKEYS, HVALS, HDEL, HEXISTS, HLEN, HSTRLEN, HINCRBY, HINCRBYFLOAT, HSCAN, HRANDFIELD, HEXPIRE, HPEXPIRE, HEXPIREAT, HPEXPIREAT, HTTL, HPTTL, HEXPIRETIME, HPEXPIRETIME, HPERSIST |
| **Sets** | SADD, SREM, SMEMBERS, SISMEMBER, SMISMEMBER, SCARD, SPOP, SRANDMEMBER |
| **Lists** | LPUSH, RPUSH, LLEN, LRANGE, LINDEX, LPOP, RPOP, LMPOP, LSET, LTRIM, BLPOP, BRPOP |
| **Sorted sets** | ZADD, ZREM, ZCARD, ZSCORE, ZMSCORE, ZMPOP, ZRANGE, ZREVRANGE, ZRANGEBYSCORE, ZREVRANGEBYSCORE, ZRANK, ZREVRANK, ZCOUNT, ZINCRBY, ZREMRANGEBYRANK, ZREMRANGEBYSCORE |
| **Search (FT.\*)** | FT.CREATE, FT.INFO, FT.ADD, FT.DEL, FT.GET, FT.SEARCH, FT.SUGADD, FT.SUGGET, FT.SUGDEL |
| **Pub/Sub** | PUBLISH, SUBSCRIBE, UNSUBSCRIBE, PSUBSCRIBE, PUNSUBSCRIBE, PUBSUB CHANNELS, PUBSUB NUMSUB, PUBSUB NUMPAT |
| **Introspection** | TYPE, OBJECT IDLETIME, SCAN, KEYS, RENAME, MONITOR |
| **Admin** | INFO, MEMORY USAGE, MEMORY STATS, MEMORY PURGE, MEMORY HELP, DBSIZE, FLUSHDB, FLUSHALL, SQLITE.INFO, CACHE.INFO, MEMORY.INFO |

`INFO [section ...]` returns the Redis text format with the `server`, `clients`, `memory`, `persistence`, `stats` and `keyspace` sections, plus RESPlite's `sqlite` and `cache` sections. Memory figures come from the Node.js process; `redis_version` reports the Redis release whose semantics RESPlite follows and `resplite_version` the package version. `MEMORY USAGE` reports the stored bytes of the key name and its payload in SQLite (exact, so `SAMPLES` is accepted but ignored), not Redis allocator overhead. `MEMORY PURGE` is a no-op.

RESPlite has one logical database, so `FLUSHDB` and `FLUSHALL` have the same effect. Both accept `SYNC` and `ASYNC` for client compatibility, but SQLite completes either form synchronously. A flush removes the keyspace and all `FT.*` indices, documents, and suggestions; internal migration bookkeeping is preserved.

`DBSIZE` and the `keys` figure of `INFO keyspace` read an in-memory key counter kept in step with every write, including expiry, renames, flushes and migration imports; rolled-back writes are undone. At read time, RESPLite subtracts expired keys and hashes with no live fields that still await cleanup. The cost depends on the expiry backlog. On a clean shutdown the server saves its counters to the database, and the next start reads them instead of counting. After a crash, a kill, or a process that opened the database without RESPlite's server (such as a migration script), there is no saved snapshot and the server counts every key and index once at startup (about 40 ms per million keys and million documents on a warm cache). While running, counters are counted again on the next read after another process commits to the same database.

`SCAN cursor [MATCH pattern] [COUNT count] [TYPE type]` visits `COUNT` keys per call, 10 by default, and then applies the filters. A page can come back empty before the scan ends, so continue until the cursor is `0`.

`HMSET` is retained as a legacy compatibility alias and returns `OK`; new applications should use multi-field `HSET`. Hash field expiration follows Redis 7.4 semantics: `HSET` clears the affected field TTL, while `HINCRBY` and `HINCRBYFLOAT` preserve it.

`SET` follows the Redis 7 option set: `[NX | XX] [GET] [EX seconds | PX milliseconds | EXAT unix-time-seconds | PXAT unix-time-milliseconds | KEEPTTL]`, in any order and case-insensitive. A skipped write replies nil, `GET` replies with the previous value, and `KEEPTTL` preserves the existing expiration while every other form clears it. `SETNX` is retained as the legacy alias of `SET key value NX`. Like Redis, `SET`, `SETEX` and `MSET` replace a key of any type, while reads and numeric mutations (`GET`, `INCR`, `HGET`, ...) still report `WRONGTYPE` on a mismatched key.

### Unsupported features

- Streams (XADD, XRANGE, etc.)
- Full Redis Lua 5.1 compatibility (optional scripting is available through Fengari (Lua 5.3) or Wasmoon (Lua 5.4))
- Transactions (MULTI, EXEC, WATCH)
- BRPOPLPUSH, BLMOVE (blocking list moves)
- SELECT (multiple logical DBs)

Unsupported commands return: `ERR command not supported yet`.

## Scripts

RESPLite is written in TypeScript and developed with [Bun](https://bun.com) 1.5 or later. Run `bun install` first. `bun run build` compiles `src/` to `dist/`, which is what the package publishes. Development scripts run the TypeScript sources directly.

| Script | Description |
|---|---|
| `bun start` | Run the server |
| `bun run build` | Compile TypeScript to `dist/` |
| `bun check` | Type-check without emitting |
| `bun lint` | Lint sources, tests, and scripts |
| `bun run test` | Run all tests under Bun, in parallel |
| `bun test unit` | Run one suite: `unit`, `integration`, `contract`, or `stress` |
| `bun run test:node` | Run all tests under Node |
| `bun run benchmark` | Comparative benchmark Redis vs RESPLite |
| `bun run benchmark:hash` | Hash command benchmarks |
