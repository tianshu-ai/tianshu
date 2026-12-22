// Bell button + dropdown — the notification center.
//
// Sits in the chat top bar. Badge shows the unread count; opening the
// menu fetches the latest page and marks rows read on click.
//
// Every colour comes from the semantic token set so all three themes
// (dark / light / classical) work without a branch here:
//   surface     — opaque panel background
//   bg-raised   — row hover, ghost button hover
//   border-subtle — dividers
//   accent      — unread dot, badge fill
//   fg-*        — text ladder

import { useEffect, useRef, useState } from "react";
import { Bell, BellOff, BellRing, Kanban, MessageSquare, SlidersHorizontal, Volume2, VolumeX } from "lucide-react";
import { useNotificationStore as useDesktopNotify } from "../stores/notification-store";
import { ICONS_BY_NAME } from "../lib/plugin-icons";
import { usePluginStore } from "../stores/plugin-store";
import { useT } from "../hooks/useT";
import {
  useNotificationStore,
  type AppNotification,
} from "../stores/notification-center-store";

function relativeTime(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ms).toLocaleDateString();
}

/** Strip markdown that older rows may still carry. */
function plain(text: string): string {
  return text
    .replace(/^\s*[✅⚠️]?\s*\*\*[^*]+\*\*\s*:?\s*/u, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(workspace:\/\/[^)]*\)/g, "$1")
    .replace(/\(workspace:\/\/[^)]*\)/g, "")
    .trim();
}

/**
 * Icon for a row. The source plugin decides the glyph so a row reads as
 * "projecthub" or "workboard" at a glance — the same icon the top bar
 * shows for that plugin. Falls back by kind when source is missing
 * (rows written before the source column existed).
 */
function SourceIcon({ source, kind }: { source: string | null; kind: string }) {
  const size = 13;
  if (source) {
    // Plugins declare their own icon name in the manifest; the web keeps
    // a whitelist so the bundle stays tree-shakeable.
    const declared = usePluginIcon(source);
    if (declared) {
      const Icon = declared;
      return <Icon size={size} />;
    }
  }
  // Host-owned sources, or a row from before the column existed.
  if (source === "chat" || kind === "ask_user") return <MessageSquare size={size} />;
  if (source === "workboard" || kind.startsWith("task_")) return <Kanban size={size} />;
  return <Bell size={size} />;
}

/**
 * Icons the built-in sources show in the top bar. Kept here as a static
 * map rather than reading the plugin manifest: the bell must render
 * correctly before the plugin list has loaded, and for rows written
 * before `source` existed.
 */
const SOURCE_ICONS: Record<string, string> = {
  projecthub: "FolderKanban",
  workboard: "ListTodo",
  datasource: "Cylinder",
  wiki: "FileText",
  messenger: "MessageSquare",
  chat: "MessageSquare",
};

function usePluginIcon(pluginId: string) {
  const plugins = usePluginStore((s) => s.plugins);
  const entry = plugins?.find((p) => p.id === pluginId);
  const buttons = (entry?.contributes as
    | { topBarButtons?: Array<{ icon?: string }> }
    | undefined)?.topBarButtons;
  // Prefer what the plugin actually declares, then the static map.
  const name = buttons?.[0]?.icon ?? SOURCE_ICONS[pluginId];
  if (!name) return null;
  return ICONS_BY_NAME[name] ?? null;
}

export default function NotificationBell({
  onNavigate,
}: {
  /** Called with the target tab when a row is clicked. */
  onNavigate?: (tab: string, n: AppNotification) => void;
}) {
  const items = useNotificationStore((s) => s.items);
  const unread = useNotificationStore((s) => s.unread);
  const loading = useNotificationStore((s) => s.loading);
  const refresh = useNotificationStore((s) => s.refresh);
  const markRead = useNotificationStore((s) => s.markRead);
  const markAllRead = useNotificationStore((s) => s.markAllRead);
  const poller = useNotificationStore((s) => s.poller);
  // Browser/desktop pop-up toggle (distinct from this menu's contents).
  const popupsEnabled = useDesktopNotify((s) => s.enabled);
  const setPopupsEnabled = useDesktopNotify((s) => s.setEnabled);
  const soundEnabled = useDesktopNotify((s) => s.soundEnabled);
  const setSoundEnabled = useDesktopNotify((s) => s.setSoundEnabled);
  const prefs = useNotificationStore((s) => s.prefs);
  const setPref = useNotificationStore((s) => s.setPref);
  const loadPrefs = useNotificationStore((s) => s.loadPrefs);
  const [prefsOpen, setPrefsOpen] = useState(false);

  useEffect(() => {
    void loadPrefs();
  }, [loadPrefs]);

  const t = useT();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Clicking a row navigates but leaves the menu open: you often want to
  // work through several notifications, and closing on every click meant
  // reopening the bell each time. The bell itself toggles the menu shut.
  const handleRow = (n: AppNotification) => {
    if (!n.readAt) void markRead([n.id]);
    onNavigate?.(n.targetTab, n);
  };

  return (
    <div className="relative" ref={boxRef}>
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          if (!open) void refresh();
        }}
        className="relative rounded-lg p-1.5 text-fg-muted transition-colors hover:bg-bg-raised hover:text-fg-default"
        aria-label={t("nc.title")}
        title={t("nc.title")}
      >
        {unread > 0 ? <BellRing size={16} /> : <Bell size={16} />}
        {unread > 0 && (
          <span
            className="absolute bottom-0.5 right-0.5 min-w-[13px] rounded-full px-1 text-center text-[8px] font-medium leading-[13px] text-fg-on-accent"
            style={{ background: "var(--color-accent)" }}
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div
          // The bell sits in the sidebar, which is too narrow to contain a
          // 340px panel. Anchor the panel's left edge to the bell's left
          // edge so it opens rightwards over the chat area.
          className="absolute left-0 top-8 z-50 w-[340px] overflow-hidden rounded-xl border shadow-2xl"
          style={{
            background: "var(--color-bg-surface)",
            borderColor: "var(--color-border-default)",
            boxShadow: "0 12px 32px rgba(0,0,0,.28)",
          }}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-3.5 py-2.5">
            <span className="text-[12.5px] font-medium text-fg-default">
              {t("nc.title")}
              {unread > 0 && (
                <span className="ml-1.5 text-[11px] font-normal text-fg-faint">
                  {t("nc.unread", { count: unread })}
                </span>
              )}
            </span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => void markAllRead()}
                disabled={unread === 0}
                className="rounded px-1.5 py-0.5 text-[11.5px] transition-colors hover:bg-bg-raised disabled:opacity-40"
                style={{ color: "var(--color-accent)" }}
              >
                {t("nc.markAllRead")}
              </button>
              {/* Sound and pop-ups are separate preferences: muting the
                  chime should not stop the OS banner. */}
              <button
                type="button"
                onClick={() => setSoundEnabled(!soundEnabled)}
                className="rounded p-1 text-fg-fainter transition-colors hover:bg-bg-raised hover:text-fg-muted"
                title={soundEnabled ? t("nc.soundOn") : t("nc.soundOff")}
                aria-label="Toggle notification sound"
              >
                {soundEnabled ? <Volume2 size={12} /> : <VolumeX size={12} />}
              </button>
              <button
                type="button"
                onClick={() => setPopupsEnabled(!popupsEnabled)}
                className="rounded p-1 text-fg-fainter transition-colors hover:bg-bg-raised hover:text-fg-muted"
                title={popupsEnabled ? t("nc.popupsOn") : t("nc.popupsOff")}
                aria-label="Toggle system notifications"
              >
                {popupsEnabled ? <Bell size={12} /> : <BellOff size={12} />}
              </button>
              <button
                type="button"
                onClick={() => setPrefsOpen((v) => !v)}
                className="rounded p-1 text-fg-fainter transition-colors hover:bg-bg-raised hover:text-fg-muted"
                title={t("nc.types")}
                aria-label="Notification types"
              >
                <SlidersHorizontal size={12} />
              </button>
            </div>
          </div>

          <div
            className="h-px w-full"
            style={{ background: "var(--color-border-subtle)" }}
          />

          {/* Which kinds to deliver. Saved to user preferences so the
              choice follows the account across devices. */}
          {prefsOpen && (
            <div
              className="flex flex-col gap-1.5 border-b px-3.5 py-2.5"
              style={{ borderColor: "var(--color-border-subtle)" }}
            >
              {(
                [
                  ["taskDone", t("nc.type.taskDone")],
                  ["issueChanged", t("nc.type.issueChanged")],
                ] as Array<[keyof typeof prefs, string]>
              ).map(([key, label]) => (
                <label
                  key={key}
                  className="flex cursor-pointer items-center justify-between text-[12px] text-fg-default"
                >
                  <span>{label}</span>
                  <input
                    type="checkbox"
                    checked={prefs[key]}
                    onChange={(e) => void setPref(key, e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                  />
                </label>
              ))}
            </div>
          )}

          {/* Rows */}
          <div className="max-h-[400px] overflow-y-auto">
            {loading && items.length === 0 && (
              <div className="px-3 py-8 text-center text-[11.5px] text-fg-faint">
                {t("nc.loading")}
              </div>
            )}
            {!loading && items.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-3 py-9">
                <Bell size={20} className="text-fg-fainter opacity-50" />
                <span className="text-[11.5px] text-fg-faint">{t("nc.empty")}</span>
                {poller && poller.cursors === 0 && (
                  <span className="text-center text-[10px] leading-[1.5] text-fg-fainter">
                    {t("nc.baselinePending")}
                    <br />
                    {t("nc.baselineHint")}
                  </span>
                )}
              </div>
            )}

            {items.map((n, i) => (
              <div key={n.id}>
                {i > 0 && (
                  <div
                    className="h-px w-full"
                    style={{ background: "var(--color-border-subtle)" }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => handleRow(n)}
                  className="flex w-full items-start gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-bg-raised"
                >
                  <span className="mt-[1px] shrink-0 leading-5 text-fg-muted">
                    <SourceIcon source={n.source} kind={n.kind} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium text-fg-default">
                      {plain(n.title)}
                    </span>
                    {n.body && (
                      <span className="mt-1 line-clamp-2 block text-[11px] leading-[1.6] text-fg-muted">
                        {plain(n.body)}
                      </span>
                    )}
                    <span className="mt-1.5 flex items-center gap-1.5 text-[10px] text-fg-fainter">
                      <span>{relativeTime(n.createdAt)}</span>
                      {n.targetTab === "tasks" && (
                        <>
                          <span className="opacity-40">·</span>
                          <span>{t("nc.section.tasks")}</span>
                        </>
                      )}
                      {n.targetTab === "projects" && (
                        <>
                          <span className="opacity-40">·</span>
                          <span>{t("nc.section.projects")}</span>
                        </>
                      )}
                    </span>
                  </span>
                  {/* Explicit state instead of a dot — unambiguous at a
                      glance and readable in every theme. */}
                  <span
                    className="mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[9.5px] leading-none"
                    style={
                      n.readAt
                        ? {
                            color: "var(--color-fg-fainter)",
                            border: "0.5px solid var(--color-border-subtle)",
                          }
                        : {
                            color: "var(--color-fg-on-accent)",
                            background: "var(--color-accent)",
                          }
                    }
                  >
                    {n.readAt ? t("nc.read") : t("nc.unreadBadge")}
                  </span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
