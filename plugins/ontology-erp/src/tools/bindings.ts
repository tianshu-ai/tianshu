/**
 * Agent tool: two-phase live binding evaluation.
 *
 * Phase 1 (no args): api-sourced bindings are evaluated directly; tool-sourced
 * bindings are returned as pendingToolCalls for the agent to fulfil.
 * Phase 2 (report arg): agent passes the raw JSON result of each tool call
 * back, keyed by binding IRI; matching happens against those rows.
 */
import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";

export interface CheckBindingsDeps {
  check(): Promise<{ evaluated: unknown[]; pending: unknown[] }>;
  report(bindingIri: string, rows: unknown): Promise<unknown>;
}

export function createOntologyCheckBindingsTool(deps: CheckBindingsDeps): AgentTool {
  return {
    schema: {
      name: "ontology_check_bindings",
      description:
        "Evaluate live bindings. Result has two parts: (1) legacy bind: Vocabulary — apiSource entries are fetched, " +
        "toolSource entries come back under pendingToolCalls for you to fulfil and report. " +
        "(2) dataBindings — class->method mappings (erp:hasMethod or legacy step:DataBinding): each row shows the class, " +
        "its API method, endpoint, instanceCount and a sample of up to 3 live rows fetched from the business API. " +
        "Use this to fetch real business data (orders, customers, products...) for ontology classes. Read-only; does not modify the graph.",
      parameters: {
        type: "object",
        properties: {
          report: {
            type: "array",
            description: "Optional. One entry per fulfilled tool call: {binding: IRI, rows: raw JSON result}.",
            items: {
              type: "object",
              properties: {
                binding: { type: "string" },
                rows: {},
              },
              required: ["binding", "rows"],
            },
          },
        },
      },
    },
    async execute(args: Record<string, unknown>, _ctx: AgentToolContext): Promise<unknown> {
      try {
        const report = args.report;
        if (Array.isArray(report) && report.length > 0) {
          const reported = [];
          for (const entry of report) {
            const e = entry as { binding?: string; rows?: unknown };
            if (!e.binding) continue;
            reported.push(await deps.report(e.binding, e.rows));
          }
          return { ok: true, evaluatedAt: new Date().toISOString(), reported };
        }
        const outcome = await deps.check();
        return {
          ok: true,
          evaluatedAt: new Date().toISOString(),
          matched: outcome.evaluated,
          pendingToolCalls: outcome.pending,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
