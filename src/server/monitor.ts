/**
 * MONITOR support: track monitor clients and broadcast command traces.
 */

import { encodeSimpleString } from '../resp/encoder.ts';
import type { CommandContext } from '../types.ts';

const monitorsByServer = new WeakMap<object, Set<CommandContext>>();

export function monitorClientsFor(server: object): Set<CommandContext> {
  let clients = monitorsByServer.get(server);
  if (!clients) {
    clients = new Set();
    monitorsByServer.set(server, clients);
  }
  return clients;
}

function escapeArg(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function formatCommand(argv: readonly (Buffer | string)[]): string {
  const parts: string[] = [];
  for (const arg of argv) {
    const text = Buffer.isBuffer(arg) ? arg.toString('utf8') : String(arg);
    parts.push('"' + escapeArg(text) + '"');
  }
  return parts.join(' ');
}

function timestamp(): string {
  const now = Date.now();
  const sec = Math.floor(now / 1000);
  const micros = String((now % 1000) * 1000).padStart(6, '0');
  return sec + '.' + micros;
}

function sourceLabel(sourceContext: CommandContext | undefined): string {
  const label = sourceContext && sourceContext.clientAddress ? sourceContext.clientAddress : 'unknown';
  return '[0 ' + label + ']';
}

export function broadcastMonitorCommand(
  monitorClients: Set<CommandContext>,
  argv: readonly (Buffer | string)[],
  sourceContext: CommandContext
): void {
  if (monitorClients.size === 0) return;
  const line = timestamp() + ' ' + sourceLabel(sourceContext) + ' ' + formatCommand(argv);
  const payload = encodeSimpleString(line);
  for (const monitor of monitorClients.values()) {
    if (monitor && typeof monitor.writeResponse === 'function') {
      monitor.writeResponse(payload);
    }
  }
}
