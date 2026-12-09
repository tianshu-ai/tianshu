// MySQL driver implementation using mysql2.

import type { DataSourceDriver, QueryResult, ExecuteResult, SchemaInfo } from "./interface.js";

/**
 * Fallback when neither the connection nor the plugin supplies a value.
 *
 * 180s is sized for reporting: an aggregate over a large table routinely
 * runs past a minute, and the earlier 60s default would have killed exactly
 * the queries this data source exists to serve. Anything longer belongs in a
 * scheduled job, not behind an interactive request.
 */
const DEFAULT_QUERY_TIMEOUT_MS = 180_000;
const DEFAULT_LOCK_WAIT_SEC = 30;

interface MysqlConfig {
  host: string;
  port?: number;
  username: string;
  password: string;
  database: string;
  /** This connection's statement limit; falls back to the plugin default. */
  queryTimeoutMs?: number;
  /** This connection's lock-wait limit, in seconds. */
  lockWaitTimeoutSec?: number;
}

export class MysqlDriver implements DataSourceDriver {
  type = "mysql";
  private pool: import("mysql2/promise").Pool | null = null;
  private cfg: MysqlConfig;

  constructor(cfg: MysqlConfig) {
    this.cfg = cfg;
  }

  /** Effective limits for this connection: its own values, else the defaults. */
  private limits(): { queryMs: number; lockWaitSec: number } {
    const q = Number(this.cfg.queryTimeoutMs);
    const l = Number(this.cfg.lockWaitTimeoutSec);
    return {
      queryMs: Number.isFinite(q) && q > 0 ? q : DEFAULT_QUERY_TIMEOUT_MS,
      lockWaitSec: Number.isFinite(l) && l > 0 ? l : DEFAULT_LOCK_WAIT_SEC,
    };
  }

  private async getPool(): Promise<import("mysql2/promise").Pool> {
    if (!this.pool) {
      const mysql = await import("mysql2/promise");
      this.pool = mysql.createPool({
        host: this.cfg.host,
        port: this.cfg.port ?? 3306,
        user: this.cfg.username,
        password: this.cfg.password,
        database: this.cfg.database,
        waitForConnections: true,
        connectionLimit: 5,
        idleTimeout: 60000,
        // A connection establishment that hangs is as bad as a query that
        // hangs: it occupies one of five slots forever.
        connectTimeout: 10_000,
        // Ask the server to drop abandoned sockets rather than trusting the
        // client to close them. A client killed mid-query leaves the server
        // session alive until it notices the peer is gone.
        enableKeepAlive: true,
        keepAliveInitialDelay: 10_000,
      });

      // Server-side limits, applied to each connection as it is created.
      //
      // mysql2's own `timeout` only abandons the client's wait. Measured
      // against a local server: a 5s client timeout returned at 5002ms while
      // PROCESSLIST still showed `COMMAND=Query, INFO=SELECT SLEEP(120)` —
      // the statement kept running, and on the production box those sessions
      // stayed visible for days.
      //
      // max_execution_time is enforced by the server: the same test with a 3s
      // limit returned at 3009ms, the statement killed rather than finishing.
      // It covers SELECT only, so a lock-wait limit handles the write side.
      // Both are best-effort — a server unfamiliar with these variables must
      // not break ordinary queries.
      const poolLike = this.pool as unknown as {
        on(ev: string, cb: (c: unknown) => void): void;
        pool?: { on(ev: string, cb: (c: unknown) => void): void };
      };
      const emitter = poolLike.pool ?? poolLike;
      emitter.on("connection", (raw) => {
        const c = raw as { query(sql: string, cb?: (e: unknown) => void): void };
        const { queryMs, lockWaitSec } = this.limits();
        c.query(`SET SESSION max_execution_time = ${queryMs}`, () => {});
        c.query(`SET SESSION innodb_lock_wait_timeout = ${lockWaitSec}`, () => {});
      });
    }
    return this.pool;
  }

  async ping(): Promise<string | null> {
    try {
      const pool = await this.getPool();
      const conn = await pool.getConnection();
      await conn.ping();
      conn.release();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  async query(sql: string, params?: Record<string, unknown>, _headers?: Record<string, string>, signal?: AbortSignal): Promise<QueryResult> {
    const pool = await this.getPool();
    const conn = await pool.getConnection();
    // A connection whose query timed out or was aborted is not reusable:
    // the server may still be running it. Destroy rather than return it to
    // the pool, or the next caller inherits a session mid-query.
    let poisoned = false;
    const onAbort = () => { poisoned = true; conn.destroy(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const { text, values } = namedToPositional(sql, params);
      // No client-side `timeout` here on purpose. mysql2's option abandons
      // the client's wait but leaves the statement running server-side —
      // measured: a 5s timeout returned at 5002ms while PROCESSLIST still
      // showed COMMAND=Query on the same statement. The session limits set at
      // connection time are what actually stop it.
      const [rows, fields] = await conn.query({ sql: text, values } as never);
      const arr = Array.isArray(rows) ? rows : [];
      const columns = fields && Array.isArray(fields) ? fields.map((f: { name: string }) => f.name) : [];
      return {
        columns,
        rows: arr as Record<string, unknown>[],
        rowCount: arr.length,
      };
    } catch (err) {
      poisoned = true;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (poisoned) {
        try { conn.destroy(); } catch { /* already gone */ }
      } else {
        conn.release();
      }
    }
  }

  async execute(sql: string, params?: Record<string, unknown>, _headers?: Record<string, string>, signal?: AbortSignal): Promise<ExecuteResult> {
    const pool = await this.getPool();
    const conn = await pool.getConnection();
    let poisoned = false;
    const onAbort = () => { poisoned = true; conn.destroy(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
    const { text, values } = namedToPositional(sql, params);
    const [result] = await conn.execute({ sql: text, values } as never);
    const r = result as { affectedRows?: number; changedRows?: number; insertId?: number };
    const parts: string[] = [];
    if (r.affectedRows) parts.push(`affected: ${r.affectedRows}`);
    if (r.changedRows) parts.push(`changed: ${r.changedRows}`);
    if (r.insertId) parts.push(`insertId: ${r.insertId}`);
    return {
      affectedRows: r.affectedRows ?? 0,
      details: parts.join(", ") || "OK",
    };
    } catch (err) {
      poisoned = true;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (poisoned) {
        try { conn.destroy(); } catch { /* already gone */ }
      } else {
        conn.release();
      }
    }
  }

  async schema(detail?: string): Promise<SchemaInfo> {
    const pool = await this.getPool();
    const db = this.cfg.database;

    // Tables
    const [tables] = await pool.query(
      `SELECT TABLE_NAME, TABLE_ROWS, TABLE_COMMENT
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [db],
    );
    const tableList = tables as Array<{ TABLE_NAME: string; TABLE_ROWS: number; TABLE_COMMENT: string }>;

    const lines = [
      `# MySQL Schema: ${db}`,
      `Tables: ${tableList.length}`,
      ``,
    ];

    for (const t of tableList) {
      const comment = t.TABLE_COMMENT ? ` — ${t.TABLE_COMMENT}` : "";
      lines.push(`## ${t.TABLE_NAME} (~${t.TABLE_ROWS ?? "?"} rows)${comment}`);

      if (detail === "full" || detail === "sample") {
        // Columns
        const [cols] = await pool.query(
          `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, COLUMN_COMMENT
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
          [db, t.TABLE_NAME],
        );
        const colList = cols as Array<{
          COLUMN_NAME: string; COLUMN_TYPE: string; IS_NULLABLE: string;
          COLUMN_KEY: string; COLUMN_DEFAULT: string | null; COLUMN_COMMENT: string;
        }>;

        lines.push(`| Column | Type | Key | Nullable | Comment |`);
        lines.push(`|---|---|---|---|---|`);
        for (const c of colList) {
          const key = c.COLUMN_KEY === "PRI" ? "🔑 PK" : c.COLUMN_KEY === "MUL" ? "FK" : c.COLUMN_KEY === "UNI" ? "UQ" : "";
          lines.push(`| ${c.COLUMN_NAME} | ${c.COLUMN_TYPE} | ${key} | ${c.IS_NULLABLE} | ${c.COLUMN_COMMENT || ""} |`);
        }
        lines.push(``);

        // Indexes
        const [idxs] = await pool.query(`SHOW INDEX FROM \`${t.TABLE_NAME}\``);
        const idxList = idxs as Array<{ Key_name: string; Column_name: string; Non_unique: number }>;
        const idxMap = new Map<string, { cols: string[]; unique: boolean }>();
        for (const idx of idxList) {
          if (!idxMap.has(idx.Key_name)) idxMap.set(idx.Key_name, { cols: [], unique: !idx.Non_unique });
          idxMap.get(idx.Key_name)!.cols.push(idx.Column_name);
        }
        if (idxMap.size > 0) {
          lines.push(`Indexes:`);
          for (const [name, info] of idxMap) {
            lines.push(`- ${name}${info.unique ? " (UNIQUE)" : ""}: (${info.cols.join(", ")})`);
          }
          lines.push(``);
        }
      }

      if (detail === "sample") {
        const [sampleRows] = await pool.query(`SELECT * FROM \`${t.TABLE_NAME}\` LIMIT 3`);
        const samples = sampleRows as Record<string, unknown>[];
        if (samples.length > 0) {
          lines.push(`Sample rows:`);
          for (const row of samples) {
            lines.push(`  ${Object.entries(row as Record<string, unknown>).map(([k,v]) => `${k}:${v === null ? '' : v}`).join(', ')}`);
          }
          lines.push(``);
        }
      }
    }

    return { text: lines.join("\n") };
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }
}

/** Convert `:name` style params to `?` positional for mysql2. */
function namedToPositional(sql: string, params?: Record<string, unknown>): { text: string; values: unknown[] } {
  if (!params || Object.keys(params).length === 0) return { text: sql, values: [] };
  const values: unknown[] = [];
  const text = sql.replace(/:(\w+)/g, (_, name) => {
    values.push(params[name] ?? null);
    return "?";
  });
  return { text, values };
}
