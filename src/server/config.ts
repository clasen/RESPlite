export const connectionConfig = Object.freeze({
  /** Work one connection may do before yielding the event loop to other connections. */
  turnBudgetMs: 10,
  /** Input a blocked client may queue before its socket stops being read. */
  blockedInputMaxBytes: 1024 * 1024,
});
