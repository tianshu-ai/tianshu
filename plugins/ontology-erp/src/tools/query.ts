/**
 * Agent tool: run a SPARQL query against the tenant ontology graph.
 *
 * When no explicit version is specified, reads the user's persisted
 * version preference from <userHome>/ontology-erp/.version so the
 * agent automatically queries whichever version the user last selected.
 */

import fs from "node:fs";
import path from "node:path";
import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";

export interface QueryDeps {
  selectAll(sparql: string, version?: string, userId?: string): Array<Record<string, string>>;
}

function readVersionPref(userHomeDir: string): string {
  try {
    const p = path.join(userHomeDir, "ontology-erp", ".version");
    const content = fs.readFileSync(p, "utf-8").trim();
    return content === "draft" ? "draft" : "published";
  } catch {
    return "published";
  }
}

export function createOntologyQueryTool(deps: QueryDeps): AgentTool {
  return {
    schema: {
      name: "ontology_query",
      description:
        "Run a SPARQL query against the tenant ontology graph. " +
        "Use to find entities, relationships, capabilities, or any RDF data. " +
        "When version is omitted, uses the user's saved preference (draft or published). " +
        "Prefixes: define your own or use common ones (rdf, rdfs, owl, xsd).",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "SPARQL SELECT/ASK/CONSTRUCT query string.",
          },
          version: {
            type: "string",
            enum: ["published", "draft"],
            description:
              "Which version to query. Omit to use the user's saved preference.",
          },
        },
        required: ["query"],
      },
    },
    async execute(
      args: Record<string, unknown>,
      ctx: AgentToolContext,
    ): Promise<unknown> {
      const query = args.query as string;
      if (!query) return { error: "missing 'query' argument" };

      // Resolve version: explicit arg > user preference > default published
      let version = args.version as string | undefined;
      if (!version) {
        version = readVersionPref(ctx.userHomeDir);
      }

      try {
        const rows = deps.selectAll(query, version, ctx.userId);
        return { bindings: rows, count: rows.length, version };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
