// Mail panel — account management, folder browser, message reader.
//
// Layout follows the job: pick an account on the left, see its
// messages in the middle, read one on the right. The same three-column
// shape as any mail client, because that is the model users already
// have and a different arrangement would need re-learning.
//
// The account list carries a "+" that opens a form. Secrets are never
// rendered: the server sends `"***"` for a stored authorization code and
// echoes it back unchanged on save.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  subscribeToWsEvent,
  usePluginT,
  useUiPrimitives,
} from "@tianshu-ai/plugin-sdk/client";
import type { PanelProps, PluginClientExports } from "@tianshu-ai/plugin-sdk/client";
import {
  AlertTriangle,
  ChevronLeft,
  Loader2,
  Download,
  Eye,
  Mail,
  Paperclip,
  Pencil,
  ChevronDown,
  Plus,
  RefreshCw,
  Settings,
  Trash2,
} from "lucide-react";

const API = "/api/p/mail";

interface Account {
  name: string;
  email: string;
  authCode: string; // "***" once stored
  imapHost: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  displayName?: string;
}

interface Summary {
  uid: string;
  seq: number;
  folder: string;
  subject: string;
  from: string;
  to: string;
  date: string | null;
  size: number;
  seen: boolean;
  /** Attachment count when the envelope reported one. Mail clients
   *  show a paperclip in the row rather than making the user open the
   *  message to find out. */
  attachments?: number;
}

/** Full message: envelope fields plus the body and the attachment
 *  LIST. `Body` deliberately does not extend `Summary` — `Summary`
 *  carries an attachment COUNT for the list row, `Body` carries the
 *  attachments themselves, and one name cannot be both. */
interface Body extends Omit<Summary, "attachments"> {
  text: string;
  html?: string;
  attachments: Array<{ filename: string; size: number; contentType: string }>;
  truncated?: boolean;
}

interface FolderInfo {
  path: string;
  name: string;
  specialUse?: string;
  /** Message count, when the server reported one. */
  messages?: number;
}

/** Provider presets: `labelKey` is resolved through usePluginT at
 *  render time, so the list itself stays locale-independent. */
const PRESETS: Array<{
  id: string;
  labelKey: string;
  imapHost: string;
  imapPort: string;
  smtpHost: string;
  smtpPort: string;
}> = [
  { id: "163qiye", labelKey: "provider.163qiye", imapHost: "imaphz.qiye.163.com", imapPort: "993", smtpHost: "smtphz.qiye.163.com", smtpPort: "465" },
  { id: "163", labelKey: "provider.163", imapHost: "imap.163.com", imapPort: "993", smtpHost: "smtp.163.com", smtpPort: "465" },
  { id: "qq", labelKey: "provider.qq", imapHost: "imap.qq.com", imapPort: "993", smtpHost: "smtp.qq.com", smtpPort: "465" },
  { id: "gmail", labelKey: "provider.gmail", imapHost: "imap.gmail.com", imapPort: "993", smtpHost: "smtp.gmail.com", smtpPort: "465" },
  { id: "outlook", labelKey: "provider.outlook", imapHost: "outlook.office365.com", imapPort: "993", smtpHost: "smtp.office365.com", smtpPort: "587" },
  { id: "custom", labelKey: "provider.custom", imapHost: "", imapPort: "993", smtpHost: "", smtpPort: "465" },
];

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Render a From header for the list column.
 *
 * Envelopes arrive as "Display Name <addr@host>" or a bare address.
 * The list has ~38% of the row for this, so prefer the display name
 * and fall back to the local part — a full address there truncates to
 * the same three letters for every send from one domain.
 */
function displaySender(from: string): string {
  if (!from) return "(unknown)";
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(from);
  if (m) {
    const name = (m[1] ?? "").trim();
    if (name) return name;
    return (m[2] ?? "").split("@")[0] ?? from;
  }
  const bare = from.trim();
  if (bare.includes("@")) return bare.split("@")[0]!;
  return bare;
}

/** Two-character avatar label from a From header. */
function initialsOf(from: string): string {
  const name = displaySender(from);
  const parts = name.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
}

/** The bare address inside a From header, or "" when there is none. */
function senderAddressOf(from: string): string {
  const m = /<([^>]+)>/.exec(from ?? "");
  if (m) return m[1]!.trim();
  return (from ?? "").includes("@") ? from.trim() : "";
}

/** Date with the year, for a header where the full date matters more
 *  than the compact list format. */
function fmtDateFull(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Errors carry a user-facing `message`; fall back to `error` code. */
/**
 * Turn an error response into a message in the caller's language.
 *
 * The server classifies failures into stable codes (`needs_app_code`,
 * `bad_credentials`, …) and returns the raw transport text alongside.
 * The panel maps the code through i18n and falls back to the raw text
 * only when the code is unknown — so a new provider-specific failure
 * still surfaces something instead of an empty string, and a known one
 * reads in the user's language rather than the server's.
 */
async function readError(r: Response, t: (k: string) => string): Promise<string> {
  const body = (await r.json().catch(() => ({}))) as {
    message?: string;
    error?: string;
    code?: string;
  };
  if (body.code) {
    const key = `err.${body.code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return body.message || body.error || `HTTP ${r.status}`;
}

// ── Panel ───────────────────────────────────────────────────────

function MailPanel(_props: PanelProps) {
  const t = usePluginT("mail");
  const { Modal } = useUiPrimitives();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [active, setActive] = useState<string>("");
  const [folders, setFolders] = useState<FolderInfo[]>([]);
  const [folder, setFolder] = useState("INBOX");
  const [messages, setMessages] = useState<Summary[]>([]);
  const [open, setOpen] = useState<Body | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);

  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState(0);
  const [loadingBody, setLoadingBody] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [showFolders, setShowFolders] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // ── accounts ─────────────────────────────────────────────────
  const loadAccounts = useCallback(async () => {
    setLoadingAccounts(true);
    setError(null);
    try {
      const r = await fetch(`${API}/accounts`, { credentials: "include" });
      if (!r.ok) throw new Error(await readError(r, t));
      const body = (await r.json()) as { accounts: Account[] };
      setAccounts(body.accounts ?? []);
      setActive((cur) =>
        cur && body.accounts.some((a) => a.name === cur)
          ? cur
          : (body.accounts[0]?.name ?? ""),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingAccounts(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  // ── folders + messages ───────────────────────────────────────
  const loadFolders = useCallback(async (account: string) => {
    if (!account) return;
    try {
      const r = await fetch(
        `${API}/folders?account=${encodeURIComponent(account)}`,
        { credentials: "include" },
      );
      if (!r.ok) throw new Error(await readError(r, t));
      const body = (await r.json()) as { folders: FolderInfo[] };
      setFolders(body.folders ?? []);
    } catch {
      // Folder list is a convenience; a failure here must not block
      // reading INBOX.
      setFolders([]);
    }
  }, []);

  const PAGE_SIZE = 50;

  const loadMessages = useCallback(
    async (
      account: string,
      f: string,
      unread: boolean,
      opts: { append?: boolean; before?: number } = {},
    ) => {
      if (!account) {
        setMessages([]);
        setTotal(0);
        setHasMore(false);
        return;
      }
      if (opts.append) setLoadingMore(true);
      else setLoadingMessages(true);
      setError(null);
      try {
        const qs = new URLSearchParams({
          account,
          folder: f,
          limit: String(PAGE_SIZE),
        });
        if (unread) qs.set("unread", "1");
        if (opts.before) qs.set("before", String(opts.before));
        const r = await fetch(`${API}/messages?${qs}`, { credentials: "include" });
        if (!r.ok) throw new Error(await readError(r, t));
        const body = (await r.json()) as {
          messages: Summary[];
          hasMore: boolean;
          total: number;
        };
        const rows = body.messages ?? [];
        setMessages((cur) => (opts.append ? [...cur, ...rows] : rows));
        setHasMore(!!body.hasMore);
        setTotal(body.total ?? rows.length);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        if (!opts.append) {
          setMessages([]);
          setHasMore(false);
          setTotal(0);
        }
      } finally {
        setLoadingMessages(false);
        setLoadingMore(false);
      }
    },
    [],
  );

  /** Fetch the next page using the last loaded row as the cursor. */
  const loadMore = useCallback(() => {
    if (!active || !hasMore || loadingMore || messages.length === 0) return;
    const cursor = Number(messages[messages.length - 1]!.uid);
    if (!Number.isFinite(cursor)) return;
    void loadMessages(active, folder, unreadOnly, {
      append: true,
      before: cursor,
    });
  }, [active, folder, unreadOnly, hasMore, loadingMore, messages, loadMessages]);

  useEffect(() => {
    if (!active) return;
    void loadFolders(active);
    void loadMessages(active, folder, unreadOnly);
  }, [active, folder, unreadOnly, loadFolders, loadMessages]);

  // Any mailbox mutation — by the panel or by the agent — broadcasts
  // `mail_changed`. Without this the panel showed stale flags after an
  // agent read or deleted a message, which reads as "the agent did
  // nothing".
  useEffect(() => {
    return subscribeToWsEvent<{ type: string; event?: string }>(
      "plugin_event",
      (ev) => {
        if (ev.event !== "mail:mail_changed") return;
        void loadAccounts();
        if (active) void loadMessages(active, folder, unreadOnly);
      },
    );
  }, [active, folder, unreadOnly, loadAccounts, loadMessages]);

  const refresh = useCallback(() => {
    if (!active) return;
    void loadMessages(active, folder, unreadOnly);
  }, [active, folder, unreadOnly, loadMessages]);

  // ── open one message ─────────────────────────────────────────
  const openMessage = useCallback(
    async (m: Summary) => {
      if (!active) return;
      setLoadingBody(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ account: active, folder: m.folder });
        const r = await fetch(`${API}/messages/${encodeURIComponent(m.uid)}?${qs}`, {
          credentials: "include",
        });
        if (!r.ok) throw new Error(await readError(r, t));
        const body = (await r.json()) as { message: Body };
        setOpen(body.message);
        // Mark read, then refetch so the list reflects the SERVER's
        // state rather than a guess. Optimistically flipping the local
        // row used to hide a 404 on this route: the row looked read
        // until the next reload pulled the real (still unread) flags.
        if (!m.seen) {
          try {
            const mr = await fetch(
              `${API}/messages/${encodeURIComponent(m.uid)}/seen?${qs}`,
              {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ seen: true }),
              },
            );
            if (!mr.ok) {
              console.warn(
                `[mail] marking ${m.uid} as read failed:`,
                await readError(mr, t),
              );
            }
          } catch (e) {
            console.warn(`[mail] marking ${m.uid} as read failed`, e);
          }
          void loadMessages(active, m.folder, unreadOnly);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingBody(false);
      }
    },
    [active, folder, unreadOnly, loadMessages],
  );

  /** Delete an account. Confirmation lives in a dialog above, so this
   *  only runs once the user has decided. */
  const removeAccount = useCallback(
    async (name: string) => {
      setDeleting(true);
      setDeleteError(null);
      try {
        const r = await fetch(`${API}/accounts/${encodeURIComponent(name)}`, {
          method: "DELETE",
          credentials: "include",
        });
        if (!r.ok) throw new Error(await readError(r, t));
        if (active === name) {
          setActive("");
          setMessages([]);
          setOpen(null);
          setFolders([]);
          setHasMore(false);
          setTotal(0);
        }
        await loadAccounts();
        setConfirmDelete(null);
      } catch (err) {
        setDeleteError(err instanceof Error ? err.message : String(err));
      } finally {
        setDeleting(false);
      }
    },
    [active, loadAccounts, t],
  );

  const activeAccount = useMemo(
    () => accounts.find((a) => a.name === active),
    [accounts, active],
  );

  // ── render ───────────────────────────────────────────────────
  if (loadingAccounts) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-fg-muted" />
      </div>
    );
  }

  if (accounts.length === 0) {
    return (
      <div className="relative flex h-full flex-col">
        <Header
          onAdd={() => setShowForm(true)}
          onRefresh={() => void loadAccounts()}
        />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <Mail className="h-10 w-10 text-fg-fainter" />
          <p className="text-sm text-fg-muted">{t("panel.empty.title")}</p>
          <p className="max-w-xs text-xs text-fg-fainter">
            {t("panel.empty.hint")}
          </p>
          <button
            onClick={() => setShowForm(true)}
            className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-fg-on-accent"
          >
            {t("panel.empty.add")}
          </button>
        </div>
        {showForm && (
          <AccountForm
            onClose={() => setShowForm(false)}
            onSaved={() => {
              setShowForm(false);
              void loadAccounts();
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col">
      <Header onAdd={() => setShowForm(true)} onRefresh={refresh} />

      {/* Account tabs */}
      <div className="flex flex-shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle px-2 py-1">
        {accounts.map((a) => (
          <button
            key={a.name}
            onClick={() => {
              setActive(a.name);
              setOpen(null);
            }}
            className={
              "flex flex-shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs transition-colors " +
              (a.name === active
                ? "bg-accent/15 text-accent"
                : "text-fg-muted hover:bg-bg-hover")
            }
            title={a.email}
          >
            {a.name}
          </button>
        ))}
        {activeAccount && (
          <button
            onClick={() => {
              setDeleteError(null);
              setConfirmDelete(activeAccount.name);
            }}
            title={t("panel.deleteAccount")}
            className="ml-auto flex-shrink-0 rounded p-1 text-fg-fainter hover:bg-bg-hover hover:text-danger"
          >
            <Trash2 size={11} />
          </button>
        )}
      </div>

      {error && (
        <div className="mx-2 mt-2 flex items-start gap-2 rounded border border-rose-700/50 bg-rose-950/40 px-2.5 py-1.5 text-xs text-danger">
          <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* Body: list + reader */}
      {open ? (
        <Reader
          message={open}
          folders={folders}
          account={active}
          onBack={() => setOpen(null)}
          onMoved={() => {
            setOpen(null);
            if (active) void loadMessages(active, folder, unreadOnly);
          }}
        />
      ) : (
        <>
          {/* Folder + filter bar */}
          <div className="flex flex-shrink-0 items-center gap-1.5 border-b border-border-subtle px-2 py-1">
            <select
              value={folder}
              onChange={(e) => setFolder(e.target.value)}
              className="rounded border border-border-default bg-bg-base px-1.5 py-0.5 text-xs text-fg-default focus:border-accent focus:outline-none"
            >
              {(folders.length > 0
                ? folders
                : [{ path: "INBOX", name: "INBOX" }]
              ).map((f) => (
                <option key={f.path} value={f.path}>
                  {f.path}
                </option>
              ))}
            </select>
            <button
              onClick={() => setUnreadOnly((v) => !v)}
              className={
                "rounded-full px-2 py-0.5 text-xs transition-colors " +
                (unreadOnly
                  ? "bg-accent/15 text-accent"
                  : "text-fg-muted hover:bg-bg-hover")
              }
            >
              {t("list.unreadOnly")}
            </button>
            <button
              onClick={() => setShowFolders(true)}
              title={t("folders.manage")}
              className="rounded p-1 text-fg-fainter hover:bg-bg-hover hover:text-fg-default"
            >
              <Settings size={11} />
            </button>
            <span className="ml-auto text-xs tabular-nums text-fg-fainter">
              {loadingMessages
                ? "…"
                : hasMore
                  ? t("list.countOf", { loaded: messages.length, total })
                  : t("list.count", { n: total || messages.length })}
            </span>
          </div>

          <div className="flex-1 overflow-y-auto">
            {loadingMessages && messages.length === 0 && (
              <div className="flex justify-center py-8">
                <Loader2 className="h-4 w-4 animate-spin text-fg-muted" />
              </div>
            )}
            {!loadingMessages && messages.length === 0 && (
              <div className="py-10 text-center text-xs text-fg-fainter">
                {t("list.empty")}
              </div>
            )}
            {messages.map((m, idx) => {
              const sender = displaySender(m.from);
              return (
                <button
                  key={m.uid}
                  onClick={() => void openMessage(m)}
                  className={
                    "flex w-full items-start gap-2 border-b border-border-subtle/40 px-3 py-2 text-left transition-colors hover:bg-bg-hover " +
                    // Zebra striping driven by `--color-fg-default` at a
                    // low alpha rather than a literal grey or
                    // `bg-bg-raised`. The token flips with the theme
                    // (frost white in dark, slate ink in light, black in
                    // classical), so one rule gives a correct contrast
                    // in all three — `bg-bg-raised` was too close to the
                    // body colour to see at all.
                    (idx % 2 === 1 ? "bg-fg-default/[0.045] " : "")
                  }
                >
                  {/* Unread rail: Outlook marks the row rather than
                      prepending a bullet, which shifts the text. */}
                  <span
                    aria-hidden
                    className={
                      "mt-1 h-1.5 w-1.5 flex-shrink-0 rounded-full " +
                      (m.seen ? "bg-transparent" : "bg-accent")
                    }
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-baseline gap-2">
                      {/* Sender leads, subject follows — the order a
                          mail client actually scans in. */}
                      <span
                        className={
                          "w-[38%] flex-shrink-0 truncate text-xs " +
                          (m.seen
                            ? "text-fg-muted"
                            : "font-semibold text-fg-default")
                        }
                        title={m.from}
                      >
                        {sender}
                      </span>
                      <span
                        className={
                          "min-w-0 flex-1 truncate text-xs " +
                          (m.seen
                            ? "text-fg-muted"
                            : "font-medium text-fg-default")
                        }
                        title={m.subject}
                      >
                        {m.subject}
                      </span>
                      <span className="flex-shrink-0 text-[10px] tabular-nums text-fg-fainter">
                        {fmtDate(m.date)}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2 pl-0">
                      {m.attachments && m.attachments > 0 ? (
                        <span className="flex-shrink-0 text-[10px] text-fg-fainter">
                          <Paperclip size={9} className="mr-0.5 inline" />
                          {m.attachments}
                        </span>
                      ) : null}
                      {/* Recipient, label-led. The old "→ addr"
                          read as a from→to arrow and collided with the
                          sender in the row above it; a small "to" label
                          says what the address IS without implying a
                          direction. */}
                      {m.to ? (
                        <span className="flex min-w-0 flex-1 items-baseline gap-1 truncate text-[11px] text-fg-fainter">
                          <span className="flex-shrink-0 text-[10px] uppercase tracking-wide text-fg-fainter/70">
                            {t("list.to")}
                          </span>
                          <span className="min-w-0 truncate">{m.to}</span>
                        </span>
                      ) : (
                        <span className="min-w-0 flex-1" />
                      )}
                      <span className="flex-shrink-0 text-[10px] tabular-nums text-fg-fainter">
                        {fmtBytes(m.size)}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}

            {hasMore && (
              <div className="px-3 py-2">
                <button
                  onClick={loadMore}
                  disabled={loadingMore}
                  className="flex w-full items-center justify-center gap-1.5 rounded border border-border-default px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default disabled:opacity-50"
                >
                  {loadingMore ? (
                    <>
                      <Loader2 size={11} className="animate-spin" />
                      {t("list.loadingMore")}
                    </>
                  ) : (
                    <>
                      <ChevronDown size={11} />
                      {t("list.loadMore")}
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {loadingBody && (
        <div className="absolute inset-0 flex items-center justify-center bg-bg-base/60">
          <Loader2 className="h-5 w-5 animate-spin text-fg-muted" />
        </div>
      )}

      {confirmDelete && (
        <Modal
          isOpen
          onClose={() => setConfirmDelete(null)}
          title={t("delete.title")}
          size="sm"
          allowMaximize={false}
        >
          <div className="flex flex-col gap-3 p-1">
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                size={16}
                className="mt-0.5 flex-shrink-0 text-rose-400"
              />
              <div className="min-w-0">
                <p className="text-sm text-fg-default">
                  {t("delete.confirm", { name: confirmDelete })}
                </p>
                <p className="mt-1 text-xs text-fg-fainter">
                  {t("delete.detail")}
                </p>
              </div>
            </div>

            {deleteError && (
              <div className="rounded border border-rose-700/50 bg-rose-950/40 px-2.5 py-1.5 text-xs text-danger">
                {deleteError}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmDelete(null)}
                disabled={deleting}
                className="rounded-md px-3 py-1.5 text-xs text-fg-muted ring-1 ring-inset ring-border-default hover:bg-bg-hover disabled:opacity-50"
              >
                {t("delete.cancel")}
              </button>
              <button
                onClick={() => void removeAccount(confirmDelete)}
                disabled={deleting}
                className="flex items-center gap-1.5 rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                {deleting && <Loader2 size={11} className="animate-spin" />}
                {deleting ? t("delete.deleting") : t("delete.confirmBtn")}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {showFolders && activeAccount && (
        <FolderManager
          account={activeAccount.name}
          folders={folders}
          onClose={() => setShowFolders(false)}
          onChanged={() => {
            void loadFolders(active);
            if (active) void loadMessages(active, folder, unreadOnly);
          }}
        />
      )}

      {showForm && (
        <AccountForm
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false);
            void loadAccounts();
          }}
        />
      )}
    </div>
  );
}

function Header({
  onAdd,
  onRefresh,
}: {
  onAdd: () => void;
  onRefresh: () => void;
}) {
  const t = usePluginT("mail");
  return (
    <div className="flex flex-shrink-0 items-center gap-2 border-b border-border-subtle px-3 py-1.5">
      <Mail size={14} className="text-accent" />
      <span className="flex-1 text-xs font-medium text-fg-default">{t("panel.title")}</span>
      <button
        onClick={onRefresh}
        title={t("panel.refresh")}
        className="rounded p-1 text-fg-fainter hover:bg-bg-hover hover:text-fg-default"
      >
        <RefreshCw size={12} />
      </button>
      <button
        onClick={onAdd}
        title={t("panel.addAccount")}
        className="rounded p-1 text-fg-fainter hover:bg-bg-hover hover:text-fg-default"
      >
        <Plus size={12} />
      </button>
    </div>
  );
}

function Reader({
  message,
  folders,
  account,
  onBack,
  onMoved,
}: {
  message: Body;
  folders: FolderInfo[];
  account: string;
  onBack: () => void;
  onMoved: () => void;
}) {
  const t = usePluginT("mail");
  const { Modal } = useUiPrimitives();
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);

  const moveTo = async (to: string) => {
    if (!to || to === message.folder) return;
    setMoving(true);
    setMoveError(null);
    try {
      const qs = new URLSearchParams({ account, from: message.folder });
      const r = await fetch(
        `${API}/messages/${encodeURIComponent(message.uid)}/move?${qs.toString()}`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ to }),
        },
      );
      if (!r.ok) throw new Error(await readError(r, t));
      onMoved();
    } catch (err) {
      setMoveError(err instanceof Error ? err.message : String(err));
    } finally {
      setMoving(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onBack}
      title={message.subject}
      size="xl"
      allowMaximize
    >
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Message header. Sender gets an avatar and prominence, the
          addressing rows collapse to one meta line, and the actions sit
          with the header instead of floating in their own strip above
          it — the previous layout stacked three plain rows and left a
          lone "move to" button stranded top-right. */}
      <div className="flex-shrink-0 border-b border-border-subtle px-4 py-3">
        <div className="flex items-start gap-3">
          <div
            aria-hidden
            className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-accent/15 text-xs font-semibold text-accent"
          >
            {initialsOf(message.from)}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 truncate text-sm font-medium text-fg-default">
                {displaySender(message.from)}
              </span>
              <span className="ml-auto flex-shrink-0 text-[11px] tabular-nums text-fg-fainter">
                {fmtDateFull(message.date)}
              </span>
            </div>
            <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11px] text-fg-fainter">
              <span className="flex-shrink-0 text-[10px] uppercase tracking-wide text-fg-fainter/70">
                {t("reader.to")}
              </span>
              <span className="min-w-0 truncate">{message.to}</span>
            </div>
            {senderAddressOf(message.from) && (
              <div className="mt-0.5 text-[11px] text-fg-fainter/80">
                {senderAddressOf(message.from)}
              </div>
            )}
          </div>

          <select
            value=""
            disabled={moving || folders.length === 0}
            onChange={(e) => {
              const to = e.target.value;
              e.currentTarget.value = "";
              void moveTo(to);
            }}
            title={t("reader.moveTo")}
            className="flex-shrink-0 rounded-md border border-border-default bg-bg-surface px-2 py-1 text-xs text-fg-muted hover:text-fg-default focus:border-accent focus:outline-none disabled:opacity-50"
          >
            <option value="">{moving ? t("reader.moving") : t("reader.moveTo")}</option>
            {folders
              .filter((f) => f.path !== message.folder)
              .map((f) => (
                <option key={f.path} value={f.path}>
                  {f.path}
                </option>
              ))}
          </select>
        </div>

        {message.attachments.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border-subtle/60 pt-2.5">
            {message.attachments.map((a, i) => {
              const base = `${API}/messages/${encodeURIComponent(message.uid)}/attachments/${i}`;
              const qs = `?account=${encodeURIComponent(account)}&folder=${encodeURIComponent(message.folder)}`;
              // Images and PDFs preview in a new tab; anything else
              // downloads. Sending everything inline would hand the
              // browser arbitrary sender markup under our origin.
              const previewable = /^(image\/|application\/pdf$|text\/plain$)/i.test(
                a.contentType,
              );
              return (
                <span
                  key={`${a.filename}-${i}`}
                  className="group flex max-w-full items-center gap-1 rounded-md bg-bg-raised/60 px-2 py-1 text-[11px] text-fg-muted"
                  title={`${a.contentType} · ${fmtBytes(a.size)}`}
                >
                  <Paperclip size={10} className="flex-shrink-0 text-fg-fainter" />
                  <span className="max-w-[14rem] truncate">{a.filename}</span>
                  <span className="flex-shrink-0 text-[10px] tabular-nums text-fg-fainter">
                    {fmtBytes(a.size)}
                  </span>
                  <span className="ml-1 flex flex-shrink-0 items-center gap-0.5">
                    {previewable && (
                      <a
                        href={`${base}${qs}&download=0`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={t("attachments.open")}
                        className="rounded p-0.5 text-fg-fainter hover:bg-bg-hover hover:text-fg-default"
                      >
                        <Eye size={11} />
                      </a>
                    )}
                    <a
                      href={`${base}${qs}`}
                      title={t("attachments.download")}
                      className="rounded p-0.5 text-fg-fainter hover:bg-bg-hover hover:text-fg-default"
                    >
                      <Download size={11} />
                    </a>
                  </span>
                </span>
              );
            })}
          </div>
        )}
      </div>
      {moveError && (
        <div className="border-b border-rose-700/40 bg-rose-950/30 px-4 py-1 text-[11px] text-danger">
          {moveError}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {message.html ? (
          /* HTML bodies (most transactional mail: security notices,
             receipts, newsletters) carry no text/plain part at all, so
             rendering `text` showed "(没有文本正文)" for a message that
             clearly had content. The iframe is sandboxed with no
             allow-scripts, so remote markup cannot run code here; it
             can still load remote images, which is what most senders
             expect for their layout. */
          <iframe
            title={message.subject}
            srcDoc={message.html}
            sandbox=""
            className="h-full min-h-[60vh] w-full rounded border border-border-subtle bg-white"
          />
        ) : (
          <pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-fg-default">
            {message.text || t("reader.noBody")}
          </pre>
        )}
        {message.truncated && (
          <div className="mt-2 rounded border border-amber-700/40 bg-amber-950/20 px-2 py-1 text-[11px] text-amber-200">
            {t("reader.truncated")}
          </div>
        )}
      </div>
    </div>
    </Modal>
  );
}

// ── Folder manager ──────────────────────────────────────────────

/**
 * Folder management dialog.
 *
 * Only what the server actually exposes is listed — the webmail's
 * "unread" / "flagged" entries are saved searches, not mailboxes, and
 * `LIST` never returns them. Showing invented rows here would imply
 * they were real folders a user could move mail into.
 */
function FolderManager({
  account,
  folders,
  onClose,
  onChanged,
}: {
  account: string;
  folders: FolderInfo[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = usePluginT("mail");
  const { Modal } = useUiPrimitives();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameTo, setRenameTo] = useState("");

  const post = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`${API}${path}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account, ...body }),
      });
      if (!r.ok) throw new Error(await readError(r, t));
      onChanged();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!newName.trim()) return;
    if (await post("/folders/create", { name: newName.trim() })) {
      setNewName("");
      setCreating(false);
    }
  };

  const rename = async (from: string) => {
    if (!renameTo.trim()) return;
    if (await post("/folders/rename", { from, to: renameTo.trim() })) {
      setRenaming(null);
      setRenameTo("");
    }
  };

  const remove = async (path: string) => {
    // Deliberately a confirm(): the server refuses non-empty folders,
    // but a mis-click on the wrong row should still cost a decision,
    // not a round trip that happens to succeed.
    if (!window.confirm(t("folders.confirmDelete", { path }))) return;
    await post("/folders/delete", { path });
  };

  return (
    <Modal isOpen onClose={onClose} title={t("folders.title")} size="md" allowMaximize={false}>
      <div className="flex flex-col gap-2 p-1">
        {error && (
          <div className="flex items-start gap-2 rounded border border-rose-700/50 bg-rose-950/40 px-2.5 py-1.5 text-xs text-danger">
            <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        <div className="divide-y divide-border-subtle/50 rounded border border-border-subtle">
          {folders.map((f) => {
            const role = f.specialUse?.replace(/^\\/, "");
            const locked = !!role;
            if (renaming === f.path) {
              return (
                <div key={f.path} className="flex items-center gap-2 px-3 py-1.5">
                  <input
                    value={renameTo}
                    onChange={(e) => setRenameTo(e.target.value)}
                    autoFocus
                    className="flex-1 rounded border border-border-default bg-bg-base px-2 py-0.5 text-xs text-fg-default focus:border-accent focus:outline-none"
                  />
                  <button
                    onClick={() => void rename(f.path)}
                    disabled={busy || !renameTo.trim()}
                    className="rounded bg-accent px-2 py-0.5 text-xs text-fg-on-accent disabled:opacity-40"
                  >
                    {t("common.save")}
                  </button>
                  <button
                    onClick={() => {
                      setRenaming(null);
                      setRenameTo("");
                    }}
                    className="rounded px-2 py-0.5 text-xs text-fg-muted hover:bg-bg-hover"
                  >
                    {t("common.cancel")}
                  </button>
                </div>
              );
            }
            return (
              <div key={f.path} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                <span className="min-w-0 flex-1 truncate text-fg-default">{f.path}</span>
                {role && (
                  <span className="rounded-full bg-bg-raised px-1.5 py-0.5 text-[10px] text-fg-fainter">
                    {role}
                  </span>
                )}
                {f.messages !== undefined && (
                  <span className="text-fg-fainter">{f.messages}</span>
                )}
                {!locked && (
                  <>
                    <button
                      onClick={() => {
                        setRenaming(f.path);
                        setRenameTo(f.name);
                      }}
                      title={t("folders.rename")}
                      className="rounded p-0.5 text-fg-fainter hover:bg-bg-hover hover:text-fg-default"
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      onClick={() => void remove(f.path)}
                      title={t("folders.delete")}
                      className="rounded p-0.5 text-fg-fainter hover:bg-bg-hover hover:text-danger"
                    >
                      <Trash2 size={11} />
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>

        {creating ? (
          <div className="flex items-center gap-2">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              autoFocus
              placeholder={t("folders.namePlaceholder")}
              className="flex-1 rounded border border-border-default bg-bg-base px-2 py-1 text-xs text-fg-default placeholder:text-fg-fainter focus:border-accent focus:outline-none"
              onKeyDown={(e) => {
                if (e.key === "Enter") void create();
              }}
            />
            <button
              onClick={() => void create()}
              disabled={busy || !newName.trim()}
              className="rounded bg-accent px-2 py-1 text-xs text-fg-on-accent disabled:opacity-40"
            >
              {t("common.create")}
            </button>
            <button
              onClick={() => {
                setCreating(false);
                setNewName("");
              }}
              className="rounded px-2 py-1 text-xs text-fg-muted hover:bg-bg-hover"
            >
              {t("common.cancel")}
            </button>
          </div>
        ) : (
          <button
            onClick={() => setCreating(true)}
            className="flex items-center justify-center gap-1.5 rounded border border-dashed border-border-default px-3 py-1.5 text-xs text-fg-muted hover:bg-bg-hover hover:text-fg-default"
          >
            <Plus size={12} /> {t("folders.create")}
          </button>
        )}

        <p className="text-[11px] text-fg-fainter">{t("folders.hint")}</p>
      </div>
    </Modal>
  );
}

// ── Account form ────────────────────────────────────────────────

function AccountForm({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = usePluginT("mail");
  const { Modal } = useUiPrimitives();
  const [preset, setPreset] = useState("163qiye");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [imapHost, setImapHost] = useState("imaphz.qiye.163.com");
  const [imapPort, setImapPort] = useState("993");
  const [smtpHost, setSmtpHost] = useState("smtphz.qiye.163.com");
  const [smtpPort, setSmtpPort] = useState("465");
  const [displayName, setDisplayName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const applyPreset = (id: string) => {
    setPreset(id);
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setImapHost(p.imapHost);
    setImapPort(p.imapPort);
    setSmtpHost(p.smtpHost);
    setSmtpPort(p.smtpPort);
  };

  const canSave = name.trim() && email.trim() && authCode && imapHost.trim();

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    setNote(null);
    try {
      const r = await fetch(`${API}/accounts`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account: {
            name: name.trim(),
            email: email.trim(),
            authCode,
            imapHost: imapHost.trim(),
            imapPort: Number(imapPort) || 993,
            ...(smtpHost.trim()
              ? { smtpHost: smtpHost.trim(), smtpPort: Number(smtpPort) || 465 }
              : {}),
            ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
          },
        }),
      });
      if (!r.ok) throw new Error(await readError(r, t));

      // Verify immediately. A failure keeps the account (retyping the
      // form is worse than a banner) but does not close the dialog.
      const probe = await fetch(`${API}/accounts/${encodeURIComponent(name.trim())}/test`, {
        method: "POST",
        credentials: "include",
      })
        .then((x) => (x.ok ? x.json() : null))
        .catch(() => null);
      if (probe && probe.ok === false) {
        setError(`连接测试失败（${probe.stage ?? "imap"}）：${probe.error ?? ""}`);
        setNote("账号已保存，修正后可重新测试。");
        return;
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const field =
    "w-full rounded-md border border-border-default bg-bg-base px-2.5 py-1.5 text-sm text-fg-default placeholder:text-fg-fainter focus:border-accent focus:outline-none";

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t("form.title")}
      size="md"
      allowMaximize={false}
    >
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-fg-muted">{t("form.provider")}</label>
            <select
              value={preset}
              onChange={(e) => applyPreset(e.target.value)}
              className={field}
            >
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {t(p.labelKey)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-fg-muted">
              {t("form.name")}
            </label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="work"
              className={field}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-fg-muted">{t("form.address")}</label>
            <input
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className={field}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-fg-muted">
              {t("form.authCode")}
            </label>
            <input
              type="password"
              value={authCode}
              onChange={(e) => setAuthCode(e.target.value)}
              autoComplete="off"
              data-1p-ignore
              className={field}
            />
            <p className="mt-1 text-[11px] text-fg-fainter">
              {t("form.authCodeHint")}
            </p>
            <details className="mt-1">
              <summary className="cursor-pointer text-[11px] text-accent hover:underline">
                {t("form.howToGet")}
              </summary>
              <div className="mt-1.5 space-y-0.5 rounded border border-border-subtle bg-bg-raised/40 px-2.5 py-2 text-[11px] leading-relaxed text-fg-fainter">
                <p className="font-medium text-fg-muted">{t("form.howToGet.163qiye.title")}</p>
                <p>{t("form.howToGet.163qiye.step1")}</p>
                <p>{t("form.howToGet.163qiye.step2")}</p>
                <p className="mt-1 font-medium text-fg-muted">{t("form.howToGet.qq.title")}</p>
                <p>{t("form.howToGet.qq.step1")}</p>
              </div>
            </details>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-fg-muted">{t("form.imapHost")}</label>
              <input value={imapHost} onChange={(e) => setImapHost(e.target.value)} className={field} />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-fg-muted">{t("form.port")}</label>
              <input value={imapPort} onChange={(e) => setImapPort(e.target.value)} className={field} />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2">
              <label className="mb-1 block text-xs font-medium text-fg-muted">
                {t("form.smtpHost")}
              </label>
              <input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} className={field} />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-fg-muted">{t("form.port")}</label>
              <input value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} className={field} />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-fg-muted">
              {t("form.displayName")}
            </label>
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className={field}
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded border border-rose-700/50 bg-rose-950/40 px-2.5 py-1.5 text-xs text-danger">
              <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}
          {note && (
            <div className="rounded border border-amber-700/40 bg-amber-950/20 px-2.5 py-1.5 text-xs text-amber-200">
              {note}
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-shrink-0 justify-end gap-2 border-t border-border-subtle px-3 py-2">
        <button
          onClick={onClose}
          className="rounded-md px-3 py-1.5 text-xs text-fg-muted ring-1 ring-inset ring-border-default hover:bg-bg-hover"
        >
          {t("form.cancel")}
        </button>
        <button
          onClick={() => void save()}
          disabled={!canSave || saving}
          className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-fg-on-accent disabled:opacity-40"
        >
          {saving && <Loader2 size={11} className="animate-spin" />}
          {saving ? t("form.saving") : t("form.save")}
        </button>
      </div>
    </div>
    </Modal>
  );
}

// ── Plugin exports ──────────────────────────────────────────────

const exports: PluginClientExports = {
  components: { MailPanel },
};

export default exports;