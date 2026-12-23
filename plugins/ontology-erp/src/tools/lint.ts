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

import fs from "node:fs";
import path from "node:path";
import { Store } from "oxigraph";
import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";
import { validate, type ValidationIssue } from "../validators.js";
import { UPPER_TTL } from "../upper.js";

export interface LintDeps {
  /** The user's draft directory (`.../users/<id>/ontology-erp`). */
  resolveDraftDir(userId?: string): string | undefined;
}

export interface LintReport {
  ok: boolean;
  files: Array<{ name: string; triples: number }>;
  totalTriples: number;
  errors: Array<{ code: string; message: string; iri?: string }>;
  warnings: Array<{ code: string; message: string; iri?: string }>;
  infos: Array<{ code: string; message: string; iri?: string }>;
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
      if (!fs.existsSync(draftDir)) {
        return {
          error: `draft directory does not exist: ${draftDir}`,
          hint: "write schema.ttl there first",
        };
      }

      // The runtime injects the upper ontology into every tenant graph,
      // so a draft must be checked in the same context. Without it every
      // rdfs:subClassOf upper:* would look like a dangling reference.
      const store = new Store();
      try {
        store.load(UPPER_TTL, { format: "text/turtle" });
      } catch (err) {
        return { error: `internal: upper ontology failed to load: ${String(err)}` };
      }

      const files: Array<{ name: string; triples: number }> = [];
      const parseErrors: Array<{ code: string; message: string; iri?: string }> = [];

      const entries = fs
        .readdirSync(draftDir)
        .filter((name) => name.endsWith(".ttl"))
        .sort();

      if (entries.length === 0) {
        return {
          ok: false,
          files: [],
          totalTriples: 0,
          errors: [
            {
              code: "NO_DRAFT_FILES",
              message: `No .ttl files in the draft directory (${draftDir})`,
            },
          ],
          warnings: [],
          infos: [],
          summary: "Nothing to lint — the draft directory has no TTL files.",
        };
      }

      for (const name of entries) {
        const filePath = path.join(draftDir, name);
        const before = store.size;
        try {
          store.load(fs.readFileSync(filePath, "utf-8"), {
            format: "text/turtle",
          });
          files.push({ name, triples: store.size - before });
        } catch (err) {
          // A file that will not parse is the first thing to fix; report
          // it alongside the semantic findings rather than bailing out, so
          // the agent sees the whole picture in one round.
          const message = err instanceof Error ? err.message : String(err);
          parseErrors.push({
            code: "TTL_SYNTAX",
            message: `${name}: ${message}`,
          });
          files.push({ name, triples: 0 });
        }
      }

      const result = validate(store);
      const errors = parseErrors.concat(result.errors.map(shape));
      const warnings = result.warnings.map(shape);
      const infos = includeInfos ? result.infos.map(shape) : [];

      const ok = errors.length === 0;
      const summary = ok
        ? warnings.length > 0
          ? `Lint passed with ${warnings.length} warning(s) — safe to publish, but review them.`
          : "Lint passed — safe to publish."
        : `${errors.length} error(s) block publishing: ` +
          errors.map((e) => `[${e.code}] ${e.message}`).join(" ");

      const report: LintReport = {
        ok,
        files,
        totalTriples: store.size,
        errors,
        warnings,
        infos,
        summary,
      };
      return report;
    },
  };
}
