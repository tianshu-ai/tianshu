// Rewrite the canonical `workspace://` URI scheme that every fs
// tool emits (see plugins/files/src/tools/path-helper.ts:
// toWorkspaceUri) into the host's `/api/p/files/raw` route so the
// chat UI's <ReactMarkdown> can render `![](workspace:///x.png)`
// inline.
//
// Behaviour:
//   - `workspace:///foo`   →  /api/p/files/raw?path=%2Ffoo (canonical)
//   - `workspace://foo`    →  same  (two-slash alias \u2014 LLMs sometimes
//                                    drop the third slash)
//   - `data:` / `http(s):` →  unchanged
//   - anything else        →  unchanged. We deliberately do NOT
//                             try to repair malformed paths
//                             (e.g. bare `./foo`, absolute host
//                             paths) so a broken image surfaces
//                             a real bug instead of silently
//                             pointing somewhere wrong.

/**
 * How a `workspace:///` path should be resolved.
 *
 * The chat UI resolves against the reader's own home, which is correct when
 * the reader is the author. An admin reading someone else's conversation
 * needs the target user's home instead, reached through the admin route.
 */
export interface WorkspaceScope {
  /** Tenant the files live in (admin scope only). */
  tenantId?: string;
  /** Whose home the paths mean. */
  userId?: string;
}

import { createContext, useContext } from "react";

/**
 * The scope, as React state rather than a module-level cell.
 *
 * A module variable is set in an effect, which runs after the children have
 * already rendered — so the first paint of every attachment resolved against
 * the reader's own home and the images 404'd. Context is read during render,
 * so the value is correct on the first pass.
 */
export const WorkspaceScopeContext = createContext<WorkspaceScope | undefined>(undefined);

export function useWorkspaceScope(): WorkspaceScope | undefined {
  return useContext(WorkspaceScopeContext);
}

// Module-level holder for the active scope.
//
// MarkdownBlock hands `urlTransform` to ReactMarkdown as a module reference,
// and the chat renders a dozen places that all need the same rewrite. Threading
// a prop through every one of them would mean touching each call site and
// remembering the next time; a scoped override lets an admin viewer say "for
// everything under here, resolve workspace paths against this user" once.
let activeScope: WorkspaceScope | undefined;

export function setWorkspaceScope(scope: WorkspaceScope | undefined): void {
  activeScope = scope;
}

export function currentWorkspaceScope(): WorkspaceScope | undefined {
  return activeScope;
}

/** Rewrite using an explicit scope; falls back to the reader's own home. */
export function rewriteWorkspaceUriScoped(url: string, scope?: WorkspaceScope): string {
  const userId = scope?.userId;
  if (!userId) return rewriteWorkspaceUri(url);
  const tenant = scope.tenantId ? `&tenantId=${encodeURIComponent(scope.tenantId)}` : "";

  const toAdmin = (path: string): string =>
    `/api/admin/usage/file?userId=${encodeURIComponent(userId)}&path=${encodeURIComponent(path)}${tenant}`;

  // 1. A path already flattened into the raw route. Messages written by older
  // builds, and every attachment the files plugin rendered, carry this form —
  // not `workspace:///`. Handling only the scheme missed all of them.
  const rawIdx = url.indexOf("/api/p/files/raw?");
  if (rawIdx >= 0) {
    const q = url.slice(rawIdx + "/api/p/files/raw?".length);
    const path = new URLSearchParams(q).get("path") ?? "";
    if (!path) return url;
    return url.slice(0, rawIdx) + toAdmin(path);
  }

  // 2. The canonical scheme, rewritten then re-targeted.
  const base = rewriteWorkspaceUri(url);
  if (base.startsWith("/api/p/files/raw?")) {
    const p = new URLSearchParams(base.slice(base.indexOf("?") + 1)).get("path") ?? "";
    return p ? toAdmin(p) : base;
  }
  return base;
}

/**
 * Rewrite every file reference inside a block of text.
 *
 * Some historical rows paste the raw route into markdown, and images arrive
 * through both that form and `workspace:///`. One pass over the whole string
 * covers both, so the viewer does not have to know which shape a given
 * message happens to use.
 */
export function rewriteWorkspaceUrisInText(text: string, scope?: WorkspaceScope): string {
  const userId = scope?.userId;
  if (!userId || !text) return text;
  const tenant = scope.tenantId
    ? `&tenantId=${encodeURIComponent(scope.tenantId)}`
    : "";

  // Bare workspace-relative references, as written into message bodies by
  // older builds and by the attachment marker:
  //   ./uploads/x.png   uploads/x.png   /uploads/x.png
  // Anything already absolute, protocol-based or an API route is left to the
  // passes below.
  const toAdminPath = (rawPath: string): string => {
    const p = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    return `/api/admin/usage/file?userId=${encodeURIComponent(userId)}&path=${encodeURIComponent(p)}${tenant}`;
  };

  return (
    text
      // 1. The canonical scheme.
      .replace(/workspace:\/\/\/?([^\s)"'<>\]]+)/g, (_m, rest: string) =>
        toAdminPath(rest),
      )
      // 2. A route already flattened into the text.
      .replace(/\/api\/p\/files\/raw\?[^\s)"'<>\]]+/g, (m) => {
        const q = m.slice(m.indexOf("?") + 1);
        const path = new URLSearchParams(q).get("path") ?? "";
        return path ? toAdminPath(path) : m;
      })
      // 3. A bare workspace path — the shape left behind by the
      //    "[Attached file: … — readable at ./uploads/x.png]" marker and by
      //    hand-written relative image links. Only rewrite when it points into
      //    a known workspace folder, so ordinary prose stays untouched.
      .replace(
        /(^|[\s("'=])(\.?\/?(?:uploads|exports|scratch|workspace)\/[^\s)"'<>\]]+)/g,
        (_m, lead: string, rel: string) => `${lead}${toAdminPath(rel.replace(/^\.\//, "/"))}`,
      )
  );
}

/** The transform Markdown renderers should call: applies the active scope. */
export function scopedUrlTransform(url: string): string {
  return rewriteWorkspaceUriScoped(url, activeScope);
}

export function rewriteWorkspaceUri(url: string): string {
  if (!url) return url;
  if (url.startsWith("data:")) return url;
  if (/^https?:\/\//i.test(url)) return url;
  let m = url.match(/^workspace:\/\/\/(.*)$/);
  if (!m) m = url.match(/^workspace:\/\/(.*)$/);
  if (!m) return url;
  const rest = m[1] ?? "";
  // /api/p/files/raw expects an absolute (leading slash) path.
  const abs = rest.startsWith("/") ? rest : "/" + rest;
  return `/api/p/files/raw?path=${encodeURIComponent(abs)}`;
}
