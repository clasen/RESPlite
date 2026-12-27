/**
 * Minimal structural view of the `redis` v4 client used by the migration steps.
 * A client from `createClient()` satisfies it; tests can pass lightweight fakes.
 */

/**
 * SCAN reply: `redis` v4 returns the object form; the raw `[cursor, keys]` form is
 * accepted for clients that pass the RESP reply through unchanged.
 */
export type MigrationScanReply = { cursor: number; keys: string[] } | [cursor: string, keys: string[]];

export interface MigrationRedisClient {
  /** With `returnBuffers`, bulk strings must be returned as Buffers so binary data survives. */
  sendCommand(args: (string | Buffer)[], options?: { returnBuffers?: boolean }): Promise<unknown>;
  dbSize(): Promise<number>;
  scan(cursor: number, options: { MATCH?: string; COUNT?: number }): Promise<MigrationScanReply>;
  type(key: string | Buffer): Promise<string>;
  pTTL(key: string | Buffer): Promise<number>;
  get(key: string | Buffer): Promise<string | null>;
  hGetAll(key: string | Buffer): Promise<Record<string, string>>;
  sMembers(key: string | Buffer): Promise<string[]>;
  lRange(key: string | Buffer, start: number, stop: number): Promise<string[]>;
  zRangeWithScores(key: string | Buffer, start: number, stop: number): Promise<Array<{ value: string; score: number }>>;
}
