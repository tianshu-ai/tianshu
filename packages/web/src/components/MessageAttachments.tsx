import { fileIconLabelFix } from "../lib/file-icon-utils";
import { currentWorkspaceScope, useWorkspaceScope } from "../lib/workspace-uri";
// Renders attachment chips/thumbnails on a user message.
//
// Renders nothing itself \u2014 it dispatches each attachment to the
// first plugin-contributed `attachmentRenderers` entry that matches
// the mime type. This keeps the web shell decoupled from any
// specific file plugin's URL scheme.
//
// Fallback: if no plugin claims the mime (e.g. all renderer plugins
// disabled), we render a minimal builtin chip so the user at least
// sees that they attached something.

import type {
  AttachmentRendererProps,
  AttachmentDescriptor,
} from "@tianshu-ai/plugin-sdk/client";
// @ts-expect-error react-file-icon has no types
import { FileIcon as ReactFileIcon, defaultStyles as fileIconStyles } from "react-file-icon";
import { useChatStore } from "../stores/chat-store";
import { usePluginStore } from "../stores/plugin-store";
import {
  collectRenderers,
  pickRenderer,
} from "../lib/attachment-renderers";
import { resolveComponent } from "../lib/plugin-registry";
import type { WireAttachment } from "../types/chat";

const KB = 1024;
const MB = KB * 1024;
function formatSize(bytes: number | undefined): string {
  if (bytes == null) return "";
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / KB).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(1)} MB`;
}

/**
 * Host-side raw URL resolver. Today the only plugin offering
 * arbitrary workspace-file streaming is `files`, so we route
 * through it. If files is disabled or replaced, this URL will 404
 * \u2014 which is exactly the right failure mode (\"plugin not\n * installed = not visible\", per ADR-0003).
 *
 * Centralising the URL here means:
 *  1. Renderer plugins (which receive `rawUrl` via props) don't\n *     hard-code `/api/p/files/raw`.\n *  2. We can swap to a CDN cache or signed URL later in one place.
 */
function hostRawUrl(p: string, scope?: { tenantId?: string; userId?: string }): string {
  // Synthetic paths from the message-image API are already full URLs.
  if (p.startsWith("/api/")) return p;
  // Honour the active workspace scope: an admin reading another user's
  // conversation must resolve attachments against that user's home. Without
  // this the image URL points at the reader's own directory and 404s — the
  // failure was a broken image, not an error.
  if (scope?.userId) {
    const extra = scope.tenantId ? `&tenantId=${encodeURIComponent(scope.tenantId)}` : "";
    // `p` is a bare workspace path ("/uploads/x.png"), so it goes through
    // verbatim — the admin route resolves it against the target user's home.
    return `/api/admin/usage/file?userId=${encodeURIComponent(scope.userId)}&path=${encodeURIComponent(p)}${extra}`;
  }
  return `/api/p/files/raw?path=${encodeURIComponent(p)}`;
}

function asDescriptor(a: WireAttachment): AttachmentDescriptor {
  return { path: a.path, mimeType: a.mimeType, name: a.name, size: a.size };
}

export default function MessageAttachments({
  attachments,
  align,
}: {
  attachments: WireAttachment[];
  align: "start" | "end";
}) {
  const me = useChatStore((s) => s.me);
  const plugins = usePluginStore((s) => s.plugins);
  // Read during render, not from a module cell set in an effect: the effect
  // runs after these children have already painted, so the first pass would
  // resolve paths against the reader's own home and the files 404'd.
  const scope = useWorkspaceScope();
  if (!attachments || attachments.length === 0) return null;

  const renderers = plugins ? collectRenderers(plugins) : [];
  const items = attachments.slice(0, 8); // sanity cap on render
  const justify = align === "end" ? "justify-end" : "justify-start";

  return (
    <div className={`mt-1.5 flex max-w-full flex-wrap gap-1.5 ${justify}`}>
      {items.map((a) => {
        const match = pickRenderer(renderers, a.mimeType);
        if (match && me) {
          const Comp = resolveComponent(match.clientEntry, match.component);
          if (Comp) {
            const props: AttachmentRendererProps = {
              tenantId: me.tenantId,
              userId: me.userId,
              plugin: {
                id: match.pluginId,
                version: match.pluginVersion,
                displayName: match.pluginDisplayName,
              },
              attachment: asDescriptor(a),
              align,
              rawUrl: (p: string) => hostRawUrl(p, scope),
            };
            return <Comp key={a.path} {...props} />;
          }
        }
        // Builtin fallback chip \u2014 plugins all disabled or none
        // matches the mime. Better than rendering nothing.
        const fileName = a.name ?? a.path.split("/").pop() ?? "file";
        const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() ?? "" : "";
        const styles = (fileIconStyles as Record<string, Record<string, unknown>>)[ext] ?? {};
        const rawUrl = hostRawUrl(a.path, scope);
        return (
          <a
            key={a.path}
            href={rawUrl}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-3 rounded-lg border border-border-subtle file-att-card px-3 py-2.5 min-w-[200px] max-w-[280px] hover:brightness-105 transition-all text-fg-default no-underline"
            title={a.path}
          >
            <div className="w-6 h-7 shrink-0 file-icon-wrap">
              <ReactFileIcon extension={ext} {...styles} {...fileIconLabelFix(styles)} />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-fg-default">{fileName}</div>
              <div className="text-xs text-fg-faint mt-0.5">
                {a.size != null ? formatSize(a.size) : ext.toUpperCase()}
              </div>
            </div>
          </a>
        );
      })}
    </div>
  );
}
