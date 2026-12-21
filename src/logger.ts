import { inspect } from 'node:util';
import { getDb, registerMigration } from './db.js';
import { logAudit } from './features/admin/audit-store.js';
import { envSecrets, redactSecrets } from './redact.js';

// ─── Schema ──────────────────────────────────────────────────────────────────

registerMigration((db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY,
      timestamp TEXT DEFAULT (datetime('now')),
      level TEXT NOT NULL,
      tag TEXT NOT NULL,
      message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs(timestamp);
    CREATE INDEX IF NOT EXISTS idx_logs_tag ON logs(tag);
  `);
});

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AuditEntry {
  type: string;
  channel_id?: string;
  channel_name?: string;
  model?: string;
  input_summary?: string;
  output_json?: string;
  result?: string;
  tokens_in?: number;
  tokens_out?: number;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: string;
  tag: string;
  message: string;
}

export interface Logger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  /** Write a structured entry to the SQLite audit log. */
  audit(entry: AuditEntry): void;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

export function getRecentLogs(opts: {
  hours?: number;
  tag?: string;
  level?: string;
  search?: string;
  limit?: number;
} = {}): LogEntry[] {
  const hours = opts.hours ?? 24;
  const limit = Math.min(opts.limit ?? 200, 500);
  const cutoff = `-${hours} hours`;

  let sql = `SELECT * FROM logs WHERE timestamp > datetime('now', ?)`;
  const params: unknown[] = [cutoff];

  if (opts.tag) {
    sql += ` AND tag = ?`;
    params.push(opts.tag);
  }
  if (opts.level) {
    sql += ` AND level = ?`;
    params.push(opts.level);
  }
  if (opts.search) {
    sql += ` AND message LIKE ?`;
    params.push(`%${opts.search}%`);
  }

  sql += ` ORDER BY timestamp DESC LIMIT ?`;
  params.push(limit);

  return getDb().prepare(sql).all(...params) as LogEntry[];
}

// ─── Persistence ─────────────────────────────────────────────────────────────

import type Database from 'better-sqlite3';

let insertStmt: Database.Statement | null = null;

function persistLog(level: string, tag: string, message: string): void {
  try {
    if (!insertStmt) {
      insertStmt = getDb().prepare(
        `INSERT INTO logs (level, tag, message) VALUES (?, ?, ?)`
      );
    }
    insertStmt.run(level, tag, message);
  } catch {
    // If DB isn't ready yet (early startup), just skip — console still has it
  }
}

// ─── Secret scrubbing of stored rows ────────────────────────────────────────

// Cheap SQL prefilter so only rows that might hold a credential are scanned in
// JS. Mirrors the families in redact.ts; env exact-values are matched via instr.
const SUSPECT_GLOBS = [
  '*gh[pousr]_*', '*github_pat_*', '*://*:*@*', '*sk-*', '*AIza*',
  '*PRIVATE KEY*', '*eyJ*', '*[Bb]earer *', '*[Aa]uthorization*',
];

function suspectClause(column: string, envValues: string[]): { sql: string; params: string[] } {
  const parts = SUSPECT_GLOBS.map(() => `${column} GLOB ?`);
  const params = [...SUSPECT_GLOBS];
  for (const value of envValues) {
    parts.push(`instr(${column}, ?) > 0`);
    params.push(value);
  }
  return { sql: parts.join(' OR '), params };
}

/**
 * Redact credentials already persisted in `logs` and `audit_log` (e.g. a git
 * error that echoed a tokenized remote URL). Idempotent; returns rows changed.
 */
export function scrubStoredSecrets(): number {
  const db = getDb();
  const envValues = envSecrets();
  let changed = 0;

  const targets: Array<{ table: string; columns: string[] }> = [
    { table: 'logs', columns: ['message'] },
    { table: 'audit_log', columns: ['input_summary', 'output_json', 'result'] },
  ];

  const tx = db.transaction(() => {
    for (const { table, columns } of targets) {
      for (const column of columns) {
        const { sql, params } = suspectClause(column, envValues);
        const rows = db.prepare(`SELECT id, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND (${sql})`)
          .all(...params) as Array<{ id: number; value: string }>;
        const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
        for (const row of rows) {
          const redacted = redactSecrets(row.value);
          if (redacted !== row.value) {
            update.run(redacted, row.id);
            changed++;
          }
        }
      }
    }
  });
  tx();
  return changed;
}

// ─── Pruning ─────────────────────────────────────────────────────────────────

const LOG_RETENTION_DAYS = 365;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 1 day

/** Delete log entries older than LOG_RETENTION_DAYS. */
export function pruneLogs(): number {
  const deleted = getDb()
    .prepare(`DELETE FROM logs WHERE timestamp < datetime('now', ?)`)
    .run(`-${LOG_RETENTION_DAYS} days`);
  return deleted.changes;
}

/** Start daily log pruning. Runs once immediately, then every 24 h. */
export function startLogPruning(): void {
  const run = () => {
    try {
      const n = pruneLogs();
      if (n > 0) console.log(`[Logger] Pruned ${n} log entries older than ${LOG_RETENTION_DAYS} days`);
    } catch { /* startup race — ignore */ }
  };
  run();
  setInterval(run, PRUNE_INTERVAL_MS).unref();
}

// ─── Factory ─────────────────────────────────────────────────────────────────

function formatArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack ?? arg.message;
  if (typeof arg === 'string') return arg;
  if (arg !== null && typeof arg === 'object') return inspect(arg, { depth: 4, breakLength: Infinity });
  return String(arg);
}

/**
 * Create a tagged logger. Every log line is prefixed with `[tag]`, persisted
 * to the `logs` SQLite table, and the `audit()` method writes to the
 * structured `audit_log` table.
 *
 * Usage:
 * ```ts
 * const log = createLogger('MyFeature');
 * log.info('starting up');            // → console + logs table
 * log.error('boom', err);             // → console + logs table
 * log.audit({ type: 'my-op', ... }); // → audit_log table
 * ```
 */
export function createLogger(tag: string): Logger {
  const prefix = `[${tag}]`;

  const write = (level: string, method: (...args: unknown[]) => void, message: string, args: unknown[]) => {
    // Flatten extra args so errors/objects are captured, then scrub secrets
    // before anything reaches the console or the `logs` table.
    const full = redactSecrets(args.length > 0 ? `${message} ${args.map(formatArg).join(' ')}` : message);
    method(`${prefix} ${full}`);
    persistLog(level, tag, full);
  };

  return {
    info: (message, ...args) => write('info', console.log, message, args),
    warn: (message, ...args) => write('warn', console.warn, message, args),
    error: (message, ...args) => write('error', console.error, message, args),
    audit: (entry) => logAudit(entry),
  };
}
