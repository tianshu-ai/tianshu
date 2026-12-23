/**
 * Agent tool: read past business-action runs.
 *
 * "Did the order get created, and if not, which step failed" is a
 * question that arrives after the panel has been reloaded and the
 * in-memory receipt is gone. The runs are stored for exactly that.
 *
 * Newest first, because the useful question is almost always about what
 * just happened rather than what happened last month.
 */

import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";
import type { ActionRunRow } from "../run-store.js";

export interface RunHistoryDeps {
  list(opts: {
    actionIri?: string;
    status?: "completed" | "failed";
    limit?: number;
    offset?: number;
    mineOnly?: boolean;
    userId?: string;
  }): { runs: ActionRunRow[]; total: number };
}

/** Accept a prefixed name or full IRI. */
function normaliseIri(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("http://") || t.startsWith("https://")) return t;
  const m = t.match(/^([\w-]+):(.+)$/);
  if (m) {
    const [, prefix, local] = m;
    if (prefix === "erp") return `http://tianshu.local/erp#${local}`;
    if (prefix === "wf") return `http://tianshu.local/workflow#${local}`;
  }
  return t;
}

/** A run, trimmed to what is readable in a conversation. */
function summarise(run: ActionRunRow): Record<string, unknown> {
  return {
    id: run.id,
    action: run.actionLabel ?? run.actionIri.split("#").pop(),
    actionIri: run.actionIri,
    workflow: run.workflowLabel ?? run.workflowIri?.split("#").pop(),
    status: run.status,
    executed: run.executed,
    failed: run.failed,
    startedAt: new Date(run.startedAt).toISOString(),
    error: run.errorMessage,
    inputs: run.inputs,
    params: run.params,
    steps: run.steps.map((s) => ({
      step: s.label ?? s.step,
      status: s.status,
      detail: s.detail,
      durationMs: s.durationMs,
    })),
  };
}

export function createOntologyRunHistoryTool(deps: RunHistoryDeps): AgentTool {
  return {
    schema: {
      name: "ontology_run_history",
      description:
        "Read past business-action runs, newest first. Use it to answer 'did that order get created?', " +
        "'what failed last time?', or 'how many receipts did we issue this week?'. Each entry carries the " +
        "per-step trace and the inputs the run used. Defaults to the current tenant's runs; pass mine=true " +
        "to see only the caller's own.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description:
              "Only runs of this action, e.g. 'erp:CreateSalesOrder'. Omit for all actions.",
          },
          status: {
            type: "string",
            enum: ["completed", "failed"],
            description: "Filter by outcome.",
          },
          mine: {
            type: "boolean",
            description: "Only the caller's own runs.",
          },
          limit: {
            type: "number",
            description: "How many runs to return (1-200, default 20).",
          },
          offset: {
            type: "number",
            description: "Skip this many, for paging older history.",
          },
        },
      },
    },
    async execute(
      args: Record<string, unknown>,
      ctx: AgentToolContext,
    ): Promise<unknown> {
      const action = typeof args.action === "string" ? args.action : undefined;
      const status =
        args.status === "completed" || args.status === "failed"
          ? args.status
          : undefined;
      const mine = args.mine === true;
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const offset = typeof args.offset === "number" ? args.offset : 0;

      try {
        const { runs, total } = deps.list({
          actionIri: action ? normaliseIri(action) : undefined,
          status,
          limit,
          offset,
          mineOnly: mine,
          userId: ctx.userId,
        });
        return {
          total,
          returned: runs.length,
          offset,
          runs: runs.map(summarise),
        };
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
