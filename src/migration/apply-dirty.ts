/**
 * Delta apply: reimport or delete keys from dirty registry (SPEC_F §F.8).
 */

import { openDb } from '../storage/sqlite/db.ts';
import { createKeysStorage } from '../storage/sqlite/keys.ts';
import { createStringsStorage } from '../storage/sqlite/strings.ts';
import { createHashesStorage } from '../storage/sqlite/hashes.ts';
import { createSetsStorage } from '../storage/sqlite/sets.ts';
import { createListsStorage } from '../storage/sqlite/lists.ts';
import { createZsetsStorage } from '../storage/sqlite/zsets.ts';
import { getRun, getDirtyBatch, settleDirtyKey, logError, RUN_STATUS } from './registry.ts';
import type { MigrationRun } from './registry.ts';
import { importKeyFromRedis } from './import-one.ts';
import type { MigrationRedisClient } from './redis-client.ts';

/** Run row plus dirty-apply throughput, pending counts and ETA, passed to `onProgress`. */
export interface DirtyProgress extends MigrationRun {
  dirty_elapsed_seconds: number;
  dirty_keys_per_second: number;
  dirty_keys_processed: number;
  dirty_keys_fetched: number;
  dirty_reconciled_total: number;
  dirty_pending: number;
  dirty_pending_dirty: number;
  dirty_pending_deleted: number;
  dirty_eta_seconds: number | null;
}

export interface ApplyDirtyOptions {
  /** PRAGMA preset. Default `'default'`. */
  pragmaTemplate?: string;
  /** Dirty keys fetched per batch. Default 200. */
  batch_keys?: number;
  /** Max requests/s; 0 = no limit. Default 0. */
  max_rps?: number;
  /** Concurrent key imports. Default 1. */
  concurrency?: number;
  /** Minimum interval between progress callbacks. Default 2000. */
  progress_interval_ms?: number;
  /** Called after each batch with the current run row. */
  onProgress?: (run: DirtyProgress) => void | Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildDirtyProgressPayload(
  run: MigrationRun,
  startedAtMs: number,
  totalProcessed: number,
  totalFetched: number,
  pendingDirty: number,
  pendingDeleted: number
): DirtyProgress;
function buildDirtyProgressPayload(
  run: MigrationRun | undefined,
  startedAtMs: number,
  totalProcessed: number,
  totalFetched: number,
  pendingDirty: number,
  pendingDeleted: number
): DirtyProgress | null;
function buildDirtyProgressPayload(
  run: MigrationRun | undefined,
  startedAtMs: number,
  totalProcessed: number,
  totalFetched: number,
  pendingDirty: number,
  pendingDeleted: number
): DirtyProgress | null {
  if (!run) return null;
  const elapsedSec = Math.max(0.001, (Date.now() - startedAtMs) / 1000);
  const keysPerSec = totalProcessed / elapsedSec;
  const pendingTotal = pendingDirty + pendingDeleted;
  const etaSeconds = keysPerSec > 0 ? Math.ceil(pendingTotal / keysPerSec) : null;
  const applied = Number(run.dirty_keys_applied || 0);
  const deleted = Number(run.dirty_keys_deleted || 0);
  const reconciled = applied + deleted;

  return {
    ...run,
    dirty_elapsed_seconds: elapsedSec,
    dirty_keys_per_second: keysPerSec,
    dirty_keys_processed: totalProcessed,
    dirty_keys_fetched: totalFetched,
    dirty_reconciled_total: reconciled,
    dirty_pending: pendingTotal,
    dirty_pending_dirty: pendingDirty,
    dirty_pending_deleted: pendingDeleted,
    dirty_eta_seconds: etaSeconds,
  };
}

/**
 * Apply dirty keys: for each key in registry with state=dirty, reimport from Redis or delete in destination.
 */
export async function runApplyDirty(
  redisClient: MigrationRedisClient,
  dbPath: string,
  runId: string,
  options: ApplyDirtyOptions = {}
): Promise<MigrationRun | undefined> {
  const {
    pragmaTemplate = 'default',
    batch_keys = 200,
    max_rps = 0,
    concurrency = 1,
    progress_interval_ms = 2000,
    onProgress,
  } = options;

  const db = openDb(dbPath, { pragmaTemplate });
  const run = getRun(db, runId);
  if (!run) throw new Error(`Run ${runId} not found`);

  const keys = createKeysStorage(db);
  const strings = createStringsStorage(db, keys);
  const hashes = createHashesStorage(db, keys);
  const sets = createSetsStorage(db, keys);
  const lists = createListsStorage(db, keys);
  const zsets = createZsetsStorage(db, keys);
  const storages = { db, keys, strings, hashes, sets, lists, zsets };

  const minIntervalMs = max_rps > 0 ? 1000 / max_rps : 0;
  const workerCount = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
  let nextAllowedAt = 0;
  const startedAtMs = Date.now();
  let totalProcessed = 0;
  let totalFetched = 0;
  let lastProgressAt = 0;

  async function awaitRateLimit() {
    if (minIntervalMs <= 0) return;
    const now = Date.now();
    const scheduled = Math.max(now, nextAllowedAt);
    nextAllowedAt = scheduled + minIntervalMs;
    if (scheduled > now) {
      await sleep(scheduled - now);
    }
  }

  function emitProgress(force: boolean = false, pendingDirty: number = 0, pendingDeleted: number = 0): void {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < progress_interval_ms) return;
    const current = getRun(db, runId);
    lastProgressAt = now;
    if (current) {
      const payload = buildDirtyProgressPayload(
        current,
        startedAtMs,
        totalProcessed,
        totalFetched,
        pendingDirty,
        pendingDeleted
      );
      Promise.resolve(onProgress(payload)).catch(() => {});
    }
  }

  for (;;) {
    let r = getRun(db, runId);
    if (r && r.status === RUN_STATUS.ABORTED) break;
    while (r && r.status === RUN_STATUS.PAUSED) {
      await sleep(2000);
      r = getRun(db, runId);
    }

    const dirtyBatch   = getDirtyBatch(db, runId, 'dirty',   batch_keys);
    const deletedBatch = getDirtyBatch(db, runId, 'deleted', batch_keys);
    if (dirtyBatch.length === 0 && deletedBatch.length === 0) break;

    totalFetched += dirtyBatch.length + deletedBatch.length;
    let aborted = false;

    // ── Re-import (or remove) keys that changed while bulk was running ──
    for (let i = 0; i < dirtyBatch.length; i += workerCount) {
      r = getRun(db, runId);
      if (r && r.status === RUN_STATUS.ABORTED) {
        aborted = true;
        break;
      }
      while (r && r.status === RUN_STATUS.PAUSED) {
        await sleep(2000);
        r = getRun(db, runId);
      }
      if (r && r.status === RUN_STATUS.ABORTED) {
        aborted = true;
        break;
      }

      const chunk = dirtyBatch.slice(i, i + workerCount);
      const results = await Promise.all(
        chunk.map(async (row) => {
          await awaitRateLimit();
          return { row, outcome: await importKeyFromRedis(redisClient, row.key, storages, {}) };
        })
      );

      for (const { row, outcome } of results) {
        try {
          if (outcome.ok) {
            settleDirtyKey(db, runId, row, 'applied');
          } else if (outcome.skipped) {
            // The source no longer holds what the destination may have from the bulk import.
            keys.delete(row.key);
            settleDirtyKey(db, runId, row, outcome.missing ? 'deleted' : 'skipped');
          } else {
            logError(db, runId, 'dirty_apply', `Import failed: ${outcome.message}`, row.key);
            settleDirtyKey(db, runId, row, 'error');
          }
        } catch (err) {
          logError(db, runId, 'dirty_apply', err instanceof Error ? err.message : String(err), row.key);
          settleDirtyKey(db, runId, row, 'error');
        } finally {
          totalProcessed++;
        }
      }

      emitProgress(false, Math.max(0, dirtyBatch.length - (i + chunk.length)), deletedBatch.length);
    }

    if (aborted) {
      emitProgress(true, dirtyBatch.length, deletedBatch.length);
      break;
    }

    // ── Apply deletions recorded by the tracker (del / expired events) ──
    // The tracker already determined these keys are gone; delete from destination.
    for (let i = 0; i < deletedBatch.length; i += workerCount) {
      r = getRun(db, runId);
      if (r && r.status === RUN_STATUS.ABORTED) {
        aborted = true;
        break;
      }
      while (r && r.status === RUN_STATUS.PAUSED) {
        await sleep(2000);
        r = getRun(db, runId);
      }
      if (r && r.status === RUN_STATUS.ABORTED) {
        aborted = true;
        break;
      }

      const chunk = deletedBatch.slice(i, i + workerCount);
      for (const row of chunk) {
        try {
          keys.delete(row.key);
          settleDirtyKey(db, runId, row, 'deleted');
        } catch (err) {
          logError(db, runId, 'dirty_apply', err instanceof Error ? err.message : String(err), row.key);
          settleDirtyKey(db, runId, row, 'error');
        } finally {
          totalProcessed++;
        }
      }
      emitProgress(false, 0, Math.max(0, deletedBatch.length - (i + chunk.length)));
      if (aborted) break;
    }

    if (aborted) {
      emitProgress(true, dirtyBatch.length, deletedBatch.length);
      break;
    }

    const pendingDirty = db.prepare(
      `SELECT COUNT(*) as n FROM migration_dirty_keys WHERE run_id = ? AND state = 'dirty'`
    ).get(runId).n;
    const pendingDeleted = db.prepare(
      `SELECT COUNT(*) as n FROM migration_dirty_keys WHERE run_id = ? AND state = 'deleted'`
    ).get(runId).n;
    emitProgress(true, pendingDirty, pendingDeleted);
  }

  const finalPendingDirty = db.prepare(
    `SELECT COUNT(*) as n FROM migration_dirty_keys WHERE run_id = ? AND state = 'dirty'`
  ).get(runId).n;
  const finalPendingDeleted = db.prepare(
    `SELECT COUNT(*) as n FROM migration_dirty_keys WHERE run_id = ? AND state = 'deleted'`
  ).get(runId).n;
  emitProgress(true, finalPendingDirty, finalPendingDeleted);
  return getRun(db, runId);
}
