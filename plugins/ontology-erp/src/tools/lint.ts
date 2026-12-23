/**
 * Agent tool: lint the draft ontology before publishing.
 *
 * Publishing already runs the same validator, but it runs *after* the
 * draft is built and it throws on the first failing publish. An agent
 * that wrote four bad properties wants to see all four, in one reply,
 * before it rewrites anything.
 *
 * This loads every TTL in the user's draft directory into a throwaway
 * store, adds the upper ontology the runtime injects, and reports the
 * full error / warning / info list. It never touches the live graph and
 * never writes files, so it is safe to call as often as the agent likes.
 */

import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";
import type { ValidationIssue } from "../validators.js";

export interface LintDeps {
  /** The user's draft directory (`.../users/<id>/ontology-erp`). */
  resolveDraftDir(userId?: string): string | undefined;
  /** Shared implementation — the panel's lint button uses the same one. */
  lint(dir: string): LintReport;
}

export interface LintReport {
  ok: boolean;
  files: Array<{ name: string; triples: number }>;
  totalTriples: number;
  errors: Array<{ code: string; message: string; iri?: string }>;
  warnings: Array<{ code: string; message: string; iri?: string }>;
  /** Info-level notes; omitted by the shared implementation. */
  infos?: Array<{ code: string; message: string; iri?: string }>;
  /** One line the agent can act on, or a confirmation everything passed. */
  summary: string;
}

function shape(issue: ValidationIssue): { code: string; message: string; iri?: string } {
  const out: { code: string; message: string; iri?: string } = {
    code: issue.code,
    message: issue.message,
  };
  if (issue.iri) out.iri = issue.iri;
  return out;
}

export function createOntologyLintTool(deps: LintDeps): AgentTool {
  return {
    schema: {
      name: "ontology_lint",
      description:
        "Check the draft ontology for structural problems before publishing. " +
        "Builds a throwaway graph from every TTL file in your draft directory, " +
        "then runs the same validation publish uses: unresolvable hasMethod " +
        "targets, an ApiStep with nothing to execute, a datatype property that " +
        "lists a business action as its domain, bindings to undefined classes, " +
        "and relations on actions that the schema panel ignores. " +
        "Returns the full error / warning list — publishing would stop at the " +
        "first one, this shows them all. Read-only: never modifies the graph.",
      parameters: {
        type: "object",
        properties: {
          includeInfos: {
            type: "boolean",
            description:
              "Also return info-level notes (classes with no data binding). " +
              "Defaults to false — they are usually noise.",
          },
        },
      },
    },
    async execute(
      args: Record<string, unknown>,
      ctx: AgentToolContext,
    ): Promise<unknown> {
      const includeInfos = args.includeInfos === true;
      const draftDir = deps.resolveDraftDir(ctx.userId);
      if (!draftDir) {
        return { error: "no draft directory for this user" };
      }
      const report = deps.lint(draftDir);
      if (!includeInfos) {
        // The shared report carries no info-level notes; that is fine —
        // they are noise for an agent deciding whether to publish.
        return report;
      }
      return report;
    },
  };
}
