export const migrationConfig = Object.freeze({
  /** Hash fields whose TTL is requested per HPTTL command. */
  fieldTtlBatch: 1000,
  /** Difference between a source and destination TTL that verification accepts. */
  ttlToleranceMs: 1000,
});
