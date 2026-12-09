// Unified driver interface for all data sources.

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
}

export interface ExecuteResult {
  affectedRows: number;
  details: string;
}

export interface SchemaInfo {
  text: string; // Markdown-formatted schema
}

export interface DataSourceDriver {
  type: string;
  /** Test connectivity. Returns null on success, error message on failure. */
  ping(): Promise<string | null>;
  /** Read-only query. */
  query(sql: string, params?: Record<string, unknown>, headers?: Record<string, string>, signal?: AbortSignal): Promise<QueryResult>;
  /** Write / DDL. */
  execute(sql: string, params?: Record<string, unknown>, headers?: Record<string, string>, signal?: AbortSignal): Promise<ExecuteResult>;
  /** Inspect schema. */
  schema(detail?: string): Promise<SchemaInfo>;
  /** Close connections. */
  close(): Promise<void>;
}

export interface ConnectionConfig {
  type: "neo4j" | "mysql" | "rest";
  description?: string;
  /** Per-connection override; the plugin-level default applies when absent. */
  queryTimeoutMs?: number;
  [key: string]: unknown;
}

/**
 * Driver-agnostic limits supplied by the plugin configuration rather than
 * per connection.
 *
 * One value for the whole tenant: the operator sets it once in the plugin
 * settings, and every connection inherits it unless a connection carries its
 * own override. Splitting it per connection would mean editing five forms to
 * change one number.
 */
export interface DriverLimits {
  queryTimeoutMs: number;
  lockWaitTimeoutSec: number;
}
