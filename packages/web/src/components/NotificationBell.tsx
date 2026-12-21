// Bell button + dropdown — the notification center.
//
// Sits in the chat top bar. Badge shows the unread count; opening the
// menu fetches the latest page and marks the visible rows read on close.

import { useEffect, useRef, useState } from "react";
import { useNotificationStore, type AppNotification } from "../stores/notification-center-store";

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

function iconFor(kind: string): string {
  switch (kind) {
    case "task_done": return "✅";
    case "task_failed": return "⚠️";
    case "ask_user": return "💬";
    case "issue_changed": return "📋";
    default: return "🔔";
  }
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

  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);

  // Load once on mount so the badge is right without opening the menu.
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(t);
  }, [refresh]);

  // Close on outside click.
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

  const handleRow = (n: AppNotification) => {
    if (!n.readAt) void markRead([n.id]);
    setOpen(false);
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
        className="relative flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-raised)]"
        aria-label="通知"
        title="通知"
      >
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {unread > 0 && (
          <span
            className="absolute bottom-0 right-0 min-w-[13px] rounded-full px-[3px] text-center text-[8px] font-medium leading-[13px] text-white"
            style={{ background: "var(--accent-cinnabar, #ba1e0f)" }}
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div
          className="absolute right-0 top-10 z-50 w-[360px] overflow-hidden rounded-lg border shadow-xl"
          style={{
            background: "var(--bg-card, #faf6ee)",
            borderColor: "var(--border-subtle, rgba(0,0,0,.08))",
          }}
        >
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-[12.5px] font-medium">通知</span>
            <button
              type="button"
              onClick={() => void markAllRead()}
              className="rounded px-1.5 py-1 text-[11.5px] hover:bg-[var(--bg-raised)]"
              style={{ color: "var(--accent-cinnabar, #ba1e0f)" }}
            >
              全部已读
            </button>
          </div>

          <div className="max-h-[420px] overflow-y-auto">
            {loading && items.length === 0 && (
              <div className="px-3 py-6 text-center text-[11.5px] text-[var(--text-muted)]">
                加载中…
              </div>
            )}
            {!loading && items.length === 0 && (
              <div className="px-3 py-6 text-center text-[11.5px] text-[var(--text-muted)]">
                暂无通知
              </div>
            )}
            {items.map((n) => (
              <button
                key={n.id}
                type="button"
                onClick={() => handleRow(n)}
                className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-[var(--bg-raised)]"
                style={{
                  borderTop: "0.5px solid var(--border-subtle, rgba(0,0,0,.06))",
                  opacity: n.readAt ? 0.62 : 1,
                }}
              >
                <span className="mt-[1px] text-[13px]">{iconFor(n.kind)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium">
                    {n.title}
                  </span>
                  {n.body && (
                    <span className="mt-0.5 block line-clamp-2 text-[11px] text-[var(--text-muted)]">
                      {n.body}
                    </span>
                  )}
                  <span className="mt-0.5 block text-[10px] text-[var(--text-muted)] opacity-70">
                    {relativeTime(n.createdAt)}
                  </span>
                </span>
                {!n.readAt && (
                  <span
                    className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: "var(--accent-cinnabar, #ba1e0f)" }}
                  />
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
