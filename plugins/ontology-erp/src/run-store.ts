/**
 * Durable record of every business-action run.
 *
 * Running an action changes business data, so the trace is worth keeping:
 * "did this create the order, and which step failed" is a question people
 * ask afterwards, and the in-memory receipt is gone as soon as the panel
 * reloads.
 *
 * Rows live in the tenant database, not in the RDF graph — they are
 * operational history, not ontology, and the graph is loaded into memory
 * on every change. Every row carries tenant_id because the same database
 * serves all tenants of this deployment.
 */

import { randomUUID } from "node:crypto";
import type { TenantDbHandle } from "@tianshu-ai/plugin-sdk";

export interface StepRecord {
  step: string;
  label?: string;
  consumes: string[];
  produces: string[];
  status: "ok" | "missing-input" | "failed" | "skipped";
  detail?: string;
  output?: string;
  durationMs?: number;
}

export interface ActionRunInput {
  tenantId: string;
  userId: string;
  actionIri: string;
  actionLabel?: string;
  workflowIri?: string;
  workflowLabel?: string;
  /** Instance ids per consumed class. */
  inputs: Record<string, string>;
  /** Scalar and structured parameters as sent. */
  params: Record<string, string>;
  steps: StepRecord[];
  status: "completed" | "failed";
  executed: number;
  failed: number;
  errorMessage?: string;
}

export interface ActionRunRow {
  id: string;
  actionIri: string;
  actionLabel?: string;
  workflowIri?: string;
  workflowLabel?: string;
  status: string;
  userId: string;
  inputs: Record<string, string>;
  params: Record<string, string>;
  steps: StepRecord[];
  executed: number;
  failed: number;
  errorMessage?: string;
  startedAt: number;
  finishedAt: number;
}

/** Create the table once per process; safe to call on every activation. */
export function ensureRunTable(db: TenantDbHandle): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ontology_action_runs (
      tenant_id      TEXT NOT NULL,
      id             TEXT NOT NULL,
      user_id        TEXT NOT NULL,
      action_iri     TEXT NOT NULL,
      action_label   TEXT,
      workflow_iri   TEXT,
      workflow_label TEXT,
      status         TEXT NOT NULL,
      inputs_json    TEXT NOT NULL DEFAULT '{}',
      params_json    TEXT NOT NULL DEFAULT '{}',
      steps_json     TEXT NOT NULL DEFAULT '[]',
      executed       INTEGER NOT NULL DEFAULT 0,
      failed         INTEGER NOT NULL DEFAULT 0,
      error_message  TEXT,
      started_at     INTEGER NOT NULL,
      finished_at    INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, id)
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ontology_runs_started
      ON ontology_action_runs (tenant_id, started_at DESC)
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ontology_runs_action
      ON ontology_action_runs (tenant_id, action_iri, started_at DESC)
  `);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function recordRun(
  db: TenantDbHandle,
  input: ActionRunInput,
): { id: string; startedAt: number; finishedAt: number } {
  const id = `orun_${randomUUID()}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO ontology_action_runs
       (tenant_id, id, user_id, action_iri, action_label, workflow_iri,
        workflow_label, status, inputs_json, params_json, steps_json,
        executed, failed, error_message, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.tenantId,
    id,
    input.userId,
    input.actionIri,
    input.actionLabel ?? null,
    input.workflowIri ?? null,
    input.workflowLabel ?? null,
    input.status,
    JSON.stringify(input.inputs),
    JSON.stringify(input.params),
    JSON.stringify(input.steps),
    input.executed,
    input.failed,
    input.errorMessage ?? null,
    now,
    now,
  );
  return { id, startedAt: now, finishedAt: now };
}

export interface ListRunsOptions {
  tenantId: string;
  /** Restrict to one action, e.g. erp:CreateSalesOrder. */
  actionIri?: string;
  /** Restrict to the caller's own runs. */
  userId?: string;
  status?: "completed" | "failed";
  limit?: number;
  offset?: number;
}

function rowToRun(row: Record<string, unknown>): ActionRunRow {
  return {
    id: String(row.id),
    actionIri: String(row.action_iri),
    actionLabel: row.action_label ? String(row.action_label) : undefined,
    workflowIri: row.workflow_iri ? String(row.workflow_iri) : undefined,
    workflowLabel: row.workflow_label ? String(row.workflow_label) : undefined,
    status: String(row.status),
    userId: String(row.user_id),
    inputs: parseJson<Record<string, string>>(row.inputs_json, {}),
    params: parseJson<Record<string, string>>(row.params_json, {}),
    steps: parseJson<StepRecord[]>(row.steps_json, []),
    executed: Number(row.executed ?? 0),
    failed: Number(row.failed ?? 0),
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    startedAt: Number(row.started_at),
    finishedAt: Number(row.finished_at),
  };
}

/** Most recent first, which is how "what happened just now" is asked. */
export function listRuns(db: TenantDbHandle, opts: ListRunsOptions): ActionRunRow[] {
  const where: string[] = ["tenant_id = ?"];
  const args: unknown[] = [opts.tenantId];

  if (opts.actionIri) {
    where.push("action_iri = ?");
    args.push(opts.actionIri);
  }
  if (opts.userId) {
    where.push("user_id = ?");
    args.push(opts.userId);
  }
  if (opts.status) {
    where.push("status = ?");
    args.push(opts.status);
  }

  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);

  const rows = db
    .prepare(
      `SELECT * FROM ontology_action_runs
       WHERE ${where.join(" AND ")}
       ORDER BY started_at DESC, rowid DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset) as Array<Record<string, unknown>>;

  return rows.map(rowToRun);
}

export function countRuns(
  db: TenantDbHandle,
  opts: Omit<ListRunsOptions, "limit" | "offset">,
): number {
  const where: string[] = ["tenant_id = ?"];
  const args: unknown[] = [opts.tenantId];
  if (opts.actionIri) {
    where.push("action_iri = ?");
    args.push(opts.actionIri);
  }
  if (opts.userId) {
    where.push("user_id = ?");
    args.push(opts.userId);
  }
  if (opts.status) {
    where.push("status = ?");
    args.push(opts.status);
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ontology_action_runs WHERE ${where.join(" AND ")}`)
    .get(...args) as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

export function getRun(
  db: TenantDbHandle,
  tenantId: string,
  id: string,
): ActionRunRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM ontology_action_runs WHERE tenant_id = ? AND id = ?`,
    )
    .get(tenantId, id) as Record<string, unknown> | undefined;
  return row ? rowToRun(row) : undefined;
}
