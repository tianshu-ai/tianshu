// Notification center store — the bell menu.
//
// Server-backed: GET /api/notifications returns newest-first rows plus an
// unread count; POST /api/notifications/read marks them read. The store
// keeps a small local cache so reopening the menu is instant, but the
// server stays the source of truth (multi-device).

import { create } from "zustand";
import { useNotificationStore as useDesktopNotify } from "./notification-store";

export interface AppNotification {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  targetTab: string;
  /** Plugin or host that raised it (projecthub, workboard, chat, system). */
  source: string | null;
  refId: string | null;
  sessionId: string | null;
  createdAt: number;
  readAt: number | null;
}

/** Which notification kinds this user wants. Persisted server-side. */
export interface NotificationPrefs {
  taskDone: boolean;
  issueChanged: boolean;
  turnEnded: boolean;
}

const DEFAULT_PREFS: NotificationPrefs = {
  taskDone: true,
  issueChanged: true,
  turnEnded: true,
};

export interface PollerStatus {
  cursors: number;
  intervalSec: number;
  lastSwept: number;
  users: string[];
  /** Per-user watermark: the newest change already accounted for. */
  watermarks?: Record<string, string>;
}

interface NotificationState {
  items: AppNotification[];
  unread: number;
  loading: boolean;
  error: string | null;
  /** Issue poller state: has the first baseline sweep run yet? */
  poller: PollerStatus | null;
  /** Per-kind delivery preferences. */
  prefs: NotificationPrefs;

  loadPrefs: () => Promise<void>;
  setPref: (key: keyof NotificationPrefs, on: boolean) => Promise<void>;

  refresh: () => Promise<void>;
  refreshPoller: () => Promise<void>;
  markRead: (ids?: string[]) => Promise<void>;
  markAllRead: () => Promise<void>;
  /** Called by the WS layer when the server pushes a new notification. */
  prepend: (n: AppNotification) => void;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const useNotificationStore = create<NotificationState>((set, get) => ({
  items: [],
  unread: 0,
  loading: false,
  error: null,
  poller: null,
  prefs: DEFAULT_PREFS,

  loadPrefs: async () => {
    try {
      const data = await api<{ value: string | null }>(
        "/api/preferences/notification.prefs",
      );
      const parsed = data.value ? JSON.parse(data.value) : {};
      set({ prefs: { ...DEFAULT_PREFS, ...parsed } });
    } catch {
      /* keep defaults */
    }
  },

  setPref: async (key, on) => {
    const next = { ...get().prefs, [key]: on };
    set({ prefs: next });
    try {
      await api("/api/preferences/notification.prefs", {
        method: "POST",
        body: JSON.stringify({ value: JSON.stringify(next) }),
      });
    } catch {
      /* the toggle still applies locally */
    }
  },

  refreshPoller: async () => {
    try {
      const data = await api<PollerStatus>("/api/notifications/poller");
      set({ poller: data });
    } catch {
      /* poller status is diagnostic */
    }
  },

  refresh: async () => {
    set({ loading: true, error: null });
    try {
      const data = await api<{ notifications: AppNotification[]; unread: number }>(
        "/api/notifications?limit=50",
      );

      // Chime when something new arrived since the last poll. The first
      // load establishes the baseline, so opening the app stays quiet.
      const known = get().items;
      if (known.length > 0) {
        const knownIds = new Set(known.map((n) => n.id));
        const fresh = data.notifications.filter((n) => !knownIds.has(n.id));
        if (fresh.length > 0) {
          // Chime only: the row already appeared in the bell, so an OS
          // banner here would double up.
          useDesktopNotify.getState().chime();
        }
      }

      set({ items: data.notifications, unread: data.unread, loading: false });
      void get().refreshPoller();
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  markRead: async (ids) => {
    const body = ids && ids.length > 0 ? { ids } : {};
    try {
      await api("/api/notifications/read", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const now = Date.now();
      set((s) => {
        const items = ids && ids.length > 0
          ? s.items.map((n) => (ids.includes(n.id) ? { ...n, readAt: now } : n))
          : s.items.map((n) => ({ ...n, readAt: n.readAt ?? now }));
        return { items, unread: items.filter((n) => !n.readAt).length };
      });
    } catch {
      /* the badge will correct itself on the next refresh */
    }
  },

  markAllRead: async () => {
    await get().markRead(undefined);
  },

  prepend: (n) =>
    set((s) => {
      if (s.items.some((x) => x.id === n.id)) return s;
      const items = [n, ...s.items].slice(0, 100);
      return { items, unread: items.filter((x) => !x.readAt).length };
    }),
}));
