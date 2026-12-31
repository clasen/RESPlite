/**
 * In-memory rank indexes for large sorted sets, so ZRANK and ZREVRANK do not count
 * every member ahead of the one asked for.
 *
 * An index cuts a zset, ordered by score and member, into blocks and keeps how many
 * members each one holds. A rank is the sum of the blocks before the member plus a
 * count inside its own block. Nothing is stored in the database: an index is built by
 * the first rank asked of a zset, and every write to that zset updates it.
 */

import { EMPTY_BUFFER } from '../../util/buffers.ts';
import { zsetRankConfig } from './config.ts';
import type { ZsetRankConfig } from './config.ts';
import type Database from './driver.ts';

interface Position {
  score: number;
  member: Buffer;
}

/** Members from low (inclusive) up to the low of the next block. */
interface Block {
  low: Position;
  count: number;
}

const START: Position = { score: Number.NEGATIVE_INFINITY, member: EMPTY_BUFFER };

/** Same order as the (score, member) index: BLOBs compare byte by byte. */
function comparePositions(a: Position, b: Position): number {
  if (a.score !== b.score) return a.score < b.score ? -1 : 1;
  return Buffer.compare(a.member, b.member);
}

class RankIndex {
  readonly blocks: Block[];
  total: number;

  constructor(blocks: Block[]) {
    this.blocks = blocks;
    this.total = blocks.reduce((sum, block) => sum + block.count, 0);
  }

  /** Index of the block that holds position. */
  locate(position: Position): number {
    let first = 0;
    let last = this.blocks.length - 1;
    while (first < last) {
      const middle = (first + last + 1) >> 1;
      if (comparePositions(this.blocks[middle].low, position) <= 0) first = middle;
      else last = middle - 1;
    }
    return first;
  }
}

/** Applies writes made to one zset to its index. Call each method after its statement ran. */
export interface RankWriter {
  insert(score: number, member: Buffer): void;
  remove(score: number, member: Buffer): void;
}

export interface ZsetRanks {
  /**
   * 0-based ascending rank of an existing member and the zset size, or null when the
   * zset is too small to index. countMembers is only called when there is no index yet.
   */
  find(key: Buffer, score: number, member: Buffer, countMembers: () => number): { rank: number; total: number } | null;
  /** Writer for the index of key, or null when it has none. Call inside the write's transaction. */
  writer(key: Buffer): RankWriter | null;
  /** Forget the index of key: its rows were created, replaced or removed in bulk. */
  drop(key: Buffer): void;
}

const ranksByDatabase = new WeakMap<Database, ZsetRanks>();

/**
 * Rank indexes of a connection. Commits by other connections change PRAGMA data_version,
 * which drops them all.
 */
export function getZsetRanks(db: Database, config: ZsetRankConfig = zsetRankConfig): ZsetRanks {
  let ranks = ranksByDatabase.get(db);
  if (!ranks) {
    ranks = createZsetRanks(db, config);
    ranksByDatabase.set(db, ranks);
  }
  return ranks;
}

function createZsetRanks(db: Database, config: ZsetRankConfig): ZsetRanks {
  const { minMembers, blockMembers, maxIndexes } = config;
  const dataVersion = db.prepare('PRAGMA data_version').pluck();
  const positionAfterStmt = db.prepare(
    `SELECT score, member FROM redis_zsets
     WHERE key = ? AND (score, member) >= (?, ?)
     ORDER BY score ASC, member ASC
     LIMIT 1 OFFSET ?`
  );
  const countFromStmt = db.prepare(
    'SELECT COUNT(*) FROM redis_zsets WHERE key = ? AND (score, member) >= (?, ?)'
  ).pluck();
  const countBetweenStmt = db.prepare(
    `SELECT COUNT(*) FROM redis_zsets
     WHERE key = ? AND (score, member) >= (?, ?) AND (score, member) < (?, ?)`
  ).pluck();

  /** By key as latin1, least recently used first. */
  const indexes = new Map<string, RankIndex>();
  let seenVersion = dataVersion.get();

  const readBlocks = db.transaction((key: Buffer): Block[] => {
    const blocks: Block[] = [];
    let low = START;
    for (;;) {
      const next: Position | undefined = positionAfterStmt.get(key, low.score, low.member, blockMembers);
      if (!next) break;
      blocks.push({ low, count: blockMembers });
      low = next;
    }
    blocks.push({ low, count: countFromStmt.get(key, low.score, low.member) });
    return blocks;
  });

  function drop(key: Buffer): void {
    if (indexes.size > 0) indexes.delete(key.toString('latin1'));
  }

  function build(key: Buffer, id: string): RankIndex {
    const index = new RankIndex(readBlocks(key));
    // The rows read may belong to an open transaction.
    db.onRollback(() => indexes.delete(id));
    if (indexes.size >= maxIndexes) indexes.delete(indexes.keys().next().value!);
    return index;
  }

  function split(key: Buffer, index: RankIndex, at: number): void {
    const block = index.blocks[at];
    const middle: Position | undefined = positionAfterStmt.get(key, block.low.score, block.low.member, blockMembers);
    if (!middle) {
      // Another connection removed rows since the index was built.
      drop(key);
      return;
    }
    index.blocks.splice(at + 1, 0, { low: middle, count: block.count - blockMembers });
    block.count = blockMembers;
  }

  return {
    find(key, score, member, countMembers) {
      const version = dataVersion.get();
      if (version !== seenVersion) {
        seenVersion = version;
        indexes.clear();
      }
      const id = key.toString('latin1');
      let index = indexes.get(id);
      if (index) indexes.delete(id);
      else if (countMembers() < minMembers) return null;
      else index = build(key, id);
      indexes.set(id, index);

      const at = index.locate({ score, member });
      const { low } = index.blocks[at];
      let rank: number = countBetweenStmt.get(key, low.score, low.member, score, member);
      for (let i = 0; i < at; i++) rank += index.blocks[i].count;
      return { rank, total: index.total };
    },

    writer(key) {
      if (indexes.size === 0) return null;
      const id = key.toString('latin1');
      const index = indexes.get(id);
      if (!index) return null;
      db.onRollback(() => indexes.delete(id));
      return {
        insert(score, member) {
          const at = index.locate({ score, member });
          index.total++;
          if (++index.blocks[at].count >= blockMembers * 2) split(key, index, at);
        },
        remove(score, member) {
          const { blocks } = index;
          const at = index.locate({ score, member });
          index.total--;
          blocks[at].count--;
          const left = Math.max(0, at - 1);
          if (left + 1 < blocks.length && blocks[left].count + blocks[left + 1].count <= blockMembers) {
            blocks[left].count += blocks[left + 1].count;
            blocks.splice(left + 1, 1);
          }
        },
      };
    },

    drop,
  };
}
