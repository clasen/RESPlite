export const zsetRankConfig = Object.freeze({
  /** Smallest sorted set that gets a rank index; below it, counting rows is cheap enough. */
  minMembers: 5_000,
  /** Members per block when it is created. A block splits at twice this size. */
  blockMembers: 512,
  /** Rank indexes kept per database; the least recently used is dropped first. */
  maxIndexes: 256,
});

export type ZsetRankConfig = Readonly<Record<keyof typeof zsetRankConfig, number>>;
