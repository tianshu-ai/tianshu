/**
 * Agent tools for ontology draft/publish/graph synchronization.
 *
 * - ontology_update_from_workspace: published files → graph (reload)
 * - ontology_reset_workspace:       graph → published files (persist live state)
 * - ontology_publish:              drafts → published dir (+ auto reload)
 */

import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@tianshu-ai/plugin-sdk";

export interface SyncDeps {
  /** Published dir the graph reads from: <tenant>/workspace/_tenant/plugins/ontology-erp */
  publishedDir: string;
  /** Resolve draft dir for a given userId. Falls back to tenant-shared if no userId. */
  resolveDraftDir: (userId?: string) => string;
  /** Force-reload published TTL files into the live graph. */
  reload(): { triples: number; sources: Array<{ filePath: string; tripleCount: number }> };
  /** Dump the live graph; returns the serialized content + format. */
  dumpGraph(): { content: string; format: "turtle" | "nquads" };
  /**
   * Check a draft directory before it is promoted. Publishing used to
   * copy the files straight over, so a draft that failed validation
   * became the live graph and took the panel down with it.
   */
  validateDraft(draftDir: string): {
    errors: Array<{ code: string; message: string }>;
    warnings: Array<{ code: string; message: string }>;
  };
}

/** Recursively copy .ttl files from src to dest, removing stale .ttl
 *  files in dest that no longer exist in src. Returns a manifest. */
function syncTtlTree(src: string, dest: string): { copied: string[]; removed: string[] } {
  const listTtl = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    const walk = (d: string, prefix: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(d, entry.name), rel);
        else if (entry.name.endsWith(".ttl")) out.push(rel);
      }
    };
    walk(dir, "");
    return out.sort();
  };

  const srcFiles = new Set(listTtl(src));
  const destFiles = new Set(listTtl(dest));

  // Copy src → dest
  const copied: string[] = [];
  for (const rel of srcFiles) {
    const srcPath = path.join(src, rel);
    const destPath = path.join(dest, rel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    copied.push(rel);
  }

  // Remove stale files in dest no longer in src
  const removed: string[] = [];
  for (const rel of destFiles) {
    if (!srcFiles.has(rel)) {
      const destPath = path.join(dest, rel);
      try {
        fs.unlinkSync(destPath);
        removed.push(rel);
      } catch { /* ignore */ }
    }
  }

  return { copied, removed };
}

export function createOntologySyncTools(deps: SyncDeps): Record<string, AgentTool> {
  const updateFromWorkspace: AgentTool = {
    schema: {
      name: "ontology_update_from_workspace",
      description:
        "Reload all published .ttl files into the live graph. " +
        "Published files live in the plugin's data directory; edit them via " +
        "ontology_publish from drafts, or ontology_reset_workspace from live graph state.",
      parameters: { type: "object", properties: {} },
    },
    async execute(): Promise<unknown> {
      try {
        const result = deps.reload();
        return {
          ok: true,
          triples: result.triples,
          files: result.sources.length,
          details: result.sources,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };

  const resetWorkspace: AgentTool = {
    schema: {
      name: "ontology_reset_workspace",
      description:
        "Overwrite the published TTL directory with the current live graph state. " +
        "Use this to persist in-memory changes (e.g. from SPARQL updates) back to disk. " +
        "Existing .ttl files in the published directory are removed first — " +
        "the graph becomes the single source of truth.",
      parameters: {
        type: "object",
        properties: {
          filename: {
            type: "string",
            description:
              "Target filename in the published directory (default 'graph.ttl'). " +
              "Must end in .ttl.",
          },
        },
      },
    },
    async execute(args: Record<string, unknown>): Promise<unknown> {
      try {
        let filename = (args.filename as string) || "graph.ttl";
        if (!filename.endsWith(".ttl")) {
          return { error: "filename must end in .ttl" };
        }
        // Prevent path escape
        filename = path.basename(filename);

        const { content, format } = deps.dumpGraph();
        const filePath = path.join(deps.publishedDir, filename);

        fs.mkdirSync(deps.publishedDir, { recursive: true });

        // Remove existing .ttl files except the target, so the published
        // dir truly reflects the current graph (no stale fragments).
        const removed: string[] = [];
        if (fs.existsSync(deps.publishedDir)) {
          for (const f of fs.readdirSync(deps.publishedDir)) {
            if (f.endsWith(".ttl") && path.join(deps.publishedDir, f) !== filePath) {
              fs.unlinkSync(path.join(deps.publishedDir, f));
              removed.push(f);
            }
          }
        }

        fs.writeFileSync(filePath, content, "utf-8");

        return {
          ok: true,
          path: filePath,
          bytes: Buffer.byteLength(content),
          format,
          removedFiles: removed,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };

  const publish: AgentTool = {
    schema: {
      name: "ontology_publish",
      description:
        "Publish ontology drafts to the live graph. Copies all .ttl files from " +
        "the drafts directory to the plugin's published directory, replacing any " +
        "previously published files, then reloads the graph. " +
        "Optionally specify a userId to publish that user's drafts; defaults to " +
        "tenant-shared drafts if omitted.",
      parameters: {
        type: "object",
        properties: {
          userId: {
            type: "string",
            description:
              "User ID whose drafts to publish. Omit for tenant-shared drafts.",
          },
        },
      },
    },
    async execute(args: Record<string, unknown>): Promise<unknown> {
      try {
        const userId = args.userId as string | undefined;
        const draftDir = deps.resolveDraftDir(userId);
        if (!fs.existsSync(draftDir)) {
          return {
            ok: false,
            error: `draft directory does not exist: ${draftDir}`,
            hint: userId
              ? `Create users/${userId}/ontology/ and add .ttl files first.`
              : "Create workspace/ontology-drafts/ and add .ttl files first.",
          };
        }
        // Refuse to publish a draft that would not load. Warnings do not
        // block — a model can be useful while still incomplete.
        const check = deps.validateDraft(draftDir);
        if (check.errors.length > 0) {
          return {
            ok: false,
            error: `draft failed validation (${check.errors.length} error(s)); nothing was published`,
            errors: check.errors,
            warnings: check.warnings,
            hint: "Fix these, then run ontology_lint() to confirm before publishing again.",
          };
        }

        fs.mkdirSync(deps.publishedDir, { recursive: true });
        const { copied, removed } = syncTtlTree(draftDir, deps.publishedDir);

        if (copied.length === 0) {
          return {
            ok: false,
            error: "no .ttl files found in drafts directory",
            draftDir,
          };
        }

        // Reload graph with the newly published files
        const result = deps.reload();

        return {
          ok: true,
          published: copied,
          removed,
          triples: result.triples,
          warnings: check.warnings,
        };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  };

  return {
    ontology_update_from_workspace: updateFromWorkspace,
    ontology_reset_workspace: resetWorkspace,
    ontology_publish: publish,
  };
}
