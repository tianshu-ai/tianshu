// Agent tools for the mail plugin.
//
// Three tools, one per verb: list a folder, read one message, send one
// message. They are separate rather than one dispatcher because the
// model's intent is unambiguous from the name — "what arrived" vs "what
// did this one say" vs "tell someone something" — and a single tool with
// a mode switch makes every call a guess about which mode.
//
// Account selection: `account` is required when the user has more than
// one mailbox, and the error lists the names. Picking the first one
// silently would let an agent read the wrong person's inbox, which is a
// privacy failure rather than an inconvenience.

import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { AgentTool, AgentToolContext, ToolResult } from "@tianshu-ai/plugin-sdk";
import type { MailDb } from "../db.js";
import { findAccount, readAccounts, type MailAccount } from "../account.js";
import {
  createFolder,
  deleteFolder,
  deleteMessage,
  findFolderByRole,
  listFolders,
  listMessages,
  moveMessage,
  readMessage,
  renameFolder,
  setSeen,
} from "../driver/imap.js";
import { sendMail } from "../driver/smtp.js";

export interface MailToolDeps {
  db: MailDb;
}

/** Resolve which mailbox a call refers to, or explain why it cannot. */
function pickAccount(
  db: MailDb,
  userId: string,
  requested: unknown,
): { account: MailAccount } | { error: string } {
  const all = readAccounts(db, userId);
  if (all.length === 0) {
    return {
      error:
        "No mail account configured. Add one in the Email panel (邮箱 → 添加账号).",
    };
  }
  if (typeof requested === "string" && requested.trim()) {
    const hit = findAccount(db, userId, requested);
    if (!hit) {
      return {
        error: `No mail account named "${requested}". Available: ${all
          .map((a) => `${a.name} <${a.email}>`)
          .join(", ")}`,
      };
    }
    return { account: hit };
  }
  if (all.length === 1) return { account: all[0]! };
  return {
    error: `Multiple mail accounts — pass \`account\`: ${all
      .map((a) => `${a.name} <${a.email}>`)
      .join(", ")}`,
  };
}

function fmtDate(iso: string | null): string {
  if (!iso) return "?";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}`;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Errors that mean "the credential is wrong", rendered actionably. */
function explainError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/REQCODE/i.test(msg)) {
    return `${msg}\n\nThis provider requires a client authorization code (客户端授权码), not the login password.`;
  }
  if (/AUTHENTICATIONFAILED|Login failed|Invalid credentials/i.test(msg)) {
    return `${msg}\n\nCheck the authorization code — 163/QQ mailboxes reject the login password here.`;
  }
  return msg;
}

/**
 * Write a message's attachments to a predictable scratch directory and
 * report their paths.
 *
 * Nothing is inlined into the tool result. A 2 MB photo is ~2.7M
 * characters of base64, so inlining turns "read one email" into
 * "consume the whole turn budget" — and it forces every attachment
 * into the context whether or not the model needs it. Paths cost a line
 * each, and the model already has `read_file`, which returns images as
 * base64 when it actually wants to look at one.
 *
 *   <userHome>/tmp/mail/<account>/<uid>/
 *     01_<filename>
 *     02_<filename>
 *     manifest.json
 *
 * The numeric prefix makes ordering stable regardless of what the
 * sender named things, and the manifest lets a later turn recover the
 * mapping without re-reading the message.
 */
interface SavedAttachment {
  filename: string;
  size: number;
  contentType: string;
  /** Workspace-relative path, e.g. "tmp/mail/work/1796030451/01_a.pdf". */
  path: string;
  cid?: string;
}

function safeFilename(name: string, fallbackIdx: number): string {
  // Strip any path separators a sender may have put in the name: the
  // attachment name is attacker-controlled and this value is used as a
  // filename on the host.
  const base = name.replace(/[\\/]+/g, "_").replace(/^\.+/, "").trim();
  return base || `attachment-${fallbackIdx}`;
}

function persistAttachments(
  msg: {
    uid: string;
    subject: string;
    from: string;
    date: string | null;
    attachments: Array<{
      filename: string;
      size: number;
      contentType: string;
      cid?: string;
      content: Buffer;
    }>;
  },
  opts: { userHomeDir?: string; accountName: string },
): { saved: SavedAttachment[]; dir?: string; note?: string } {
  const saved: SavedAttachment[] = [];
  if (!opts.userHomeDir || msg.attachments.length === 0) {
    return { saved };
  }

  const dir = path.join(
    opts.userHomeDir,
    "tmp",
    "mail",
    opts.accountName,
    msg.uid,
  );

  const manifest: Array<Record<string, unknown>> = [];
  msg.attachments.forEach((att, i) => {
    const seq = String(i + 1).padStart(2, "0");
    const name = `${seq}_${safeFilename(att.filename, i)}`;
    const abs = path.join(dir, name);
    const rel = path.relative(opts.userHomeDir!, abs).split(path.sep).join("/");
    try {
      // Re-create the directory per file rather than once up front:
      // the scratch tree may have been swept between the previous read
      // and this one, and a single mkdir at the top would have made
      // every later write fail with ENOENT.
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(abs, att.content);
    } catch (e) {
      manifest.push({
        filename: att.filename,
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    saved.push({
      filename: name,
      size: att.size,
      contentType: att.contentType,
      path: rel,
      ...(att.cid ? { cid: att.cid } : {}),
    });
    manifest.push({
      filename: name,
      originalName: att.filename,
      size: att.size,
      contentType: att.contentType,
      path: rel,
      ...(att.cid ? { cid: att.cid } : {}),
    });
  });

  try {
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify(
        {
          account: opts.accountName,
          uid: msg.uid,
          subject: msg.subject,
          from: msg.from,
          date: msg.date,
          attachments: manifest,
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch {
    /* the files are what matter; a missing index is recoverable */
  }

  return {
    saved,
    dir: path.relative(opts.userHomeDir, dir).split(path.sep).join("/"),
  };
}

/**
 * Read the manifest written by a previous `persistAttachments` call.
 *
 * The scratch tree is not durable: `tmp/` may be swept between turns,
 * and the agent may hold a path from an earlier turn that no longer
 * exists. Checking here lets a stale path become a re-download instead
 * of an ENOENT the caller has to interpret.
 */
interface ManifestEntry {
  filename: string;
  originalName?: string;
  size: number;
  contentType: string;
  path: string;
  cid?: string;
}

function readManifest(
  userHomeDir: string | undefined,
  accountName: string,
  uid: string,
): ManifestEntry[] | null {
  if (!userHomeDir) return null;
  const file = path.join(
    userHomeDir,
    "tmp",
    "mail",
    accountName,
    uid,
    "manifest.json",
  );
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as { attachments?: ManifestEntry[] };
    const list = parsed.attachments;
    if (!Array.isArray(list)) return null;
    return list.filter(
      (a): a is ManifestEntry =>
        !!a && typeof a.path === "string" && typeof a.filename === "string",
    );
  } catch {
    return null;
  }
}

/** True when every file the manifest names is still on disk. */
function attachmentsOnDisk(
  userHomeDir: string | undefined,
  entries: ManifestEntry[],
): boolean {
  if (!userHomeDir || entries.length === 0) return false;
  return entries.every((e) => {
    try {
      return fs.statSync(path.join(userHomeDir, e.path)).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Resolve an agent-supplied attachment path against the user's home
 * and refuse anything that escapes it.
 *
 * The path arrives from the model, so `../../etc/passwd` is a real
 * input — not a hypothetical. Everything under `userHomeDir` is fair
 * game (workspace files the agent wrote, tmp/mail output it just read);
 * anything resolving outside is rejected rather than silently read.
 */
function resolveInsideHome(
  userHomeDir: string | undefined,
  raw: string,
): { abs: string } | { error: string } {
  if (!userHomeDir) return { error: "no user home directory available" };
  const cleaned = raw.replace(/^workspace:\/\/\/?/, "").replace(/^\/+/, "");
  const abs = path.resolve(userHomeDir, cleaned);
  const home = path.resolve(userHomeDir);
  if (abs !== home && !abs.startsWith(home + path.sep)) {
    return { error: `path escapes the workspace: ${raw}` };
  }
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return { error: `not a file: ${raw}` };
  } catch {
    return { error: `file not found: ${raw}` };
  }
  return { abs };
}

// ── mail_list ───────────────────────────────────────────────────

export const MailListTool: AgentTool = {
  schema: {
    name: "mail_list",
    description: `List messages in one of the user's mailboxes.

Returns envelope metadata only — uid, subject, from, to, date, size,
seen. Use mail_read with the uid to get the body of one message.

Parameters:
- account: mailbox name (required when the user has several).
- folder: folder path, default "INBOX".
- limit: how many recent messages, default 20 (max 100).
- unreadOnly: only messages still marked unseen.
- folders: when true, return the folder list instead of messages.
- before: paging cursor — the uid of the last row from the previous
  page. When a page has more messages the response ends with the exact
  cursor to pass.`,
    parameters: Type.Object({
      account: Type.Optional(Type.String({ description: "Mailbox name" })),
      folder: Type.Optional(Type.String({ description: 'Folder, default "INBOX"' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      unreadOnly: Type.Optional(Type.Boolean()),
      folders: Type.Optional(Type.Boolean({ description: "List folders instead of messages" })),
      before: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            "Paging cursor: the uid of the LAST message from the previous page. Omit for the newest page.",
        }),
      ),
    }),
  },
  execute: async (raw, ctx: AgentToolContext): Promise<ToolResult> => {
    const p = raw as Record<string, unknown>;
    const deps = (ctx as unknown as { mailDeps?: MailToolDeps }).mailDeps;
    // The deps object is injected by the plugin's activate() via a
    // closure instead; see buildMailListTool below.
    if (!deps) return { ok: false, text: "mail plugin not initialised" };
    return runList(deps, ctx.userId ?? "", p);
  },
};

/** Factory form — activate() calls this with the live db handle. */
export function buildMailListTool(deps: MailToolDeps): AgentTool {
  return {
    ...MailListTool,
    execute: async (raw, ctx) =>
      runList(deps, ctx?.userId ?? "", raw as Record<string, unknown>),
  };
}

async function runList(
  deps: MailToolDeps,
  userId: string,
  p: Record<string, unknown>,
): Promise<ToolResult> {
  const picked = pickAccount(deps.db, userId, p.account);
  if ("error" in picked) return { ok: false, text: picked.error };
  const account = picked.account;

  try {
    if (p.folders === true) {
      const folders = await listFolders(account);
      return {
        ok: true,
        text: [
          `Account: ${account.name} <${account.email}>`,
          `${folders.length} folder(s):`,
          ...folders.map(
            (f) =>
              `  ${f.path}${f.specialUse ? `  (${f.specialUse.replace(/^\\/, "")})` : ""}`,
          ),
        ].join("\n"),
        data: folders,
      };
    }

    const page = await listMessages(account, {
      folder: typeof p.folder === "string" ? p.folder : undefined,
      limit: typeof p.limit === "number" ? p.limit : undefined,
      unreadOnly: p.unreadOnly === true,
      beforeUid:
        typeof p.before === "number" && p.before > 0 ? p.before : undefined,
    });

    const folder = typeof p.folder === "string" ? p.folder : "INBOX";
    const msgs = page.messages;
    if (msgs.length === 0) {
      return {
        ok: true,
        text: `No messages in ${folder} (account ${account.name}).`,
      };
    }

    const oldest = msgs[msgs.length - 1]!;
    return {
      ok: true,
      text: [
        `Account: ${account.name} <${account.email}>  ·  ${folder}  ·  ` +
          `${msgs.length} of ${page.total} message(s)`,
        "",
        ...msgs.map((m) => {
          const mark = m.seen ? "  " : "● ";
          const clip = m.attachments ? `  📎${m.attachments}` : "";
          return `${mark}[uid ${m.uid}] ${fmtDate(m.date)}  ${m.from}  —  ${m.subject}  (${fmtBytes(m.size)})${clip}`;
        }),
        ...(page.hasMore
          ? ["", `More messages exist — pass before:${oldest.uid} for the next page.`]
          : []),
      ].join("\n"),
      data: { messages: msgs, hasMore: page.hasMore, total: page.total },
    };
  } catch (err) {
    return { ok: false, text: `mail_list failed: ${explainError(err)}` };
  }
}

// ── mail_read ───────────────────────────────────────────────────

export function buildMailReadTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_read",
      description: `Read one message by uid.

Parameters:
- account: mailbox name (required when the user has several).
- uid: the uid shown by mail_list.
- folder: the folder that message lives in, default "INBOX".

The body is truncated at 30,000 characters. Attachments are listed by
name, size and type; their contents are not returned.`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
        uid: Type.String({ description: "Message uid from mail_list" }),
        folder: Type.Optional(Type.String({ description: 'Folder, default "INBOX"' })),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const userId = ctx?.userId ?? "";
      const picked = pickAccount(deps.db, userId, p.account);
      if ("error" in picked) return { ok: false, text: picked.error };

      try {
        const folder = typeof p.folder === "string" ? p.folder : undefined;
        const msg = await readMessage(picked.account, String(p.uid), folder);
        // Reading IS the event that marks a message seen — the agent
        // and the panel must behave the same way, otherwise an inbox
        // stays "unread" simply because a background agent looked at
        // it. Best-effort: a failed flag write must not fail the read,
        // the content is already in hand.
        if (!msg.seen) {
          try {
            await setSeen(picked.account, msg.uid, true, msg.folder);
            msg.seen = true;
          } catch (e) {
            console.warn(
              `[mail] could not mark ${msg.uid} as read:`,
              e instanceof Error ? e.message : e,
            );
          }
        }
        const head = [
          `Subject: ${msg.subject}`,
          `From:    ${msg.from}`,
          `To:      ${msg.to}`,
          `Date:    ${fmtDate(msg.date)}`,
          `Folder:  ${msg.folder}  uid ${msg.uid}`,
        ];
        // Attachments: persist to the workspace and inline the images.
        // A chat model receives text, so "here is a PDF" is only useful
        // once the bytes are reachable by path; an image additionally
        // needs to arrive as content or the model can only describe
        // that it exists.
        // Attachments are cached under tmp/ and reused when still
        // present: re-reading a message the agent already opened should
        // not re-download megabytes, but a swept scratch dir must not
        // hand back paths that no longer resolve. Check the manifest,
        // and re-persist when it is missing or a file is gone.
        const existing = msg.attachments.length
          ? readManifest(ctx?.userHomeDir, picked.account.name, msg.uid)
          : null;
        let saved = existing ?? [];
        let dirRel: string | undefined;
        let note: string | undefined;
        if (msg.attachments.length > 0) {
          if (existing && attachmentsOnDisk(ctx?.userHomeDir, existing)) {
            dirRel = path
              .join("tmp", "mail", picked.account.name, msg.uid)
              .split(path.sep)
              .join("/");
          } else {
            const persisted = persistAttachments(msg, {
              userHomeDir: ctx?.userHomeDir,
              accountName: picked.account.name,
            });
            saved = persisted.saved;
            dirRel = persisted.dir;
            note = persisted.note;
          }
        }
        if (saved.length > 0) {
          head.push("");
          head.push(`Attachments (${saved.length}) in ${dirRel}:`);
          for (const a of saved) {
            head.push(`  - ${a.filename}  ${fmtBytes(a.size)}  ${a.contentType}`);
          }
          head.push(
            `Read one with read_file("<path>") — e.g. read_file("${saved[0]!.path}"). Images come back inline when read that way.`,
          );
        } else if (msg.attachments.length > 0) {
          // No userHomeDir (tool invoked outside a session) — still say
          // what is there rather than silently dropping it.
          head.push(
            `Attachments: ${msg.attachments
              .map((a) => `${a.filename} (${fmtBytes(a.size)}, ${a.contentType})`)
              .join(", ")}`,
          );
        }
        if (note) head.push(`(attachment save failed: ${note})`);

        if (msg.truncated) head.push("(body truncated to 30,000 characters)");

        return {
          ok: true,
          text: [
            ...head,
            "",
            "---",
            "",
            msg.text || (msg.html ? "(HTML-only body; see webmail or the panel)" : "(no text body)"),
          ].join("\n"),
          data: {
            ...msg,
            // Buffers are on disk; echoing them would double the cost
            // for nothing.
            attachments: saved,
            attachmentsDir: dirRel,
          },
        } as ToolResult;
      } catch (err) {
        return { ok: false, text: `mail_read failed: ${explainError(err)}` };
      }
    },
  };
}

// ── mail_folders ────────────────────────────────────────────────

export function buildMailFoldersTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_folders",
      description: `List the folders of one of the user's mailboxes.

Returns each folder's server path (use it verbatim as \`folder\` in the
other mail tools), its display name, and its special role when the
server declares one (Inbox / Sent / Drafts / Junk / Trash).

Parameters:
- account: mailbox name (required when the user has several).`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const userId = ctx?.userId ?? "";
      const picked = pickAccount(deps.db, userId, p.account);
      if ("error" in picked) return { ok: false, text: picked.error };
      try {
        const folders = await listFolders(picked.account);
        if (folders.length === 0) {
          return { ok: true, text: "No folders reported by the server." };
        }
        return {
          ok: true,
          text: [
            `Account: ${picked.account.name} <${picked.account.email}>`,
            "",
            ...folders.map((f) => {
              const role = f.specialUse
                ? `  (${f.specialUse.replace(/^\\/, "")})`
                : "";
              const count = f.messages !== undefined ? `  ${f.messages} msg` : "";
              return `  ${f.path}${role}${count}`;
            }),
          ].join("\n"),
          data: folders,
        };
      } catch (err) {
        return { ok: false, text: `mail_folders failed: ${explainError(err)}` };
      }
    },
  };
}

// ── mail_move ───────────────────────────────────────────────────

export function buildMailMoveTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_move",
      description: `Move a message to another folder.

Parameters:
- account: mailbox name (required when several exist).
- uid: the uid shown by mail_list.
- from: folder the message is currently in, default "INBOX".
- to: destination folder path, exactly as mail_folders reports it.

Unlike mail_delete this does not special-case Trash — it is the general
archive/file operation.`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
        uid: Type.String({ description: "Message uid from mail_list" }),
        from: Type.Optional(Type.String({ description: 'Source folder, default "INBOX"' })),
        to: Type.String({ description: "Destination folder path" }),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const userId = ctx?.userId ?? "";
      const picked = pickAccount(deps.db, userId, p.account);
      if ("error" in picked) return { ok: false, text: picked.error };

      const to = String(p.to ?? "").trim();
      if (!to) return { ok: false, text: "missing 'to' — destination folder required" };
      const from = typeof p.from === "string" && p.from.trim() ? p.from : "INBOX";

      try {
        const folders = await listFolders(picked.account);
        if (!folders.some((f) => f.path === to)) {
          return {
            ok: false,
            text: `No folder "${to}". Available: ${folders.map((f) => f.path).join(", ")}`,
          };
        }
        await moveMessage(picked.account, String(p.uid), to, from);
        return { ok: true, text: `Moved uid ${p.uid} from ${from} to ${to}.` };
      } catch (err) {
        return { ok: false, text: `mail_move failed: ${explainError(err)}` };
      }
    },
  };
}

// ── mail_folder_create / rename / delete ────────────────────────

export function buildMailFolderCreateTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_folder_create",
      description: `Create a folder.

Parameters:
- account: mailbox name (required when several exist).
- name: new folder name (a single component, not a path).
- parent: optional parent folder path; the server's own delimiter is
  used to join them, so pass components rather than pre-joined paths.`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
        name: Type.String({ description: "Folder name" }),
        parent: Type.Optional(Type.String({ description: "Parent folder path" })),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const picked = pickAccount(deps.db, ctx?.userId ?? "", p.account);
      if ("error" in picked) return { ok: false, text: picked.error };
      try {
        const path = await createFolder(
          picked.account,
          String(p.name ?? ""),
          typeof p.parent === "string" && p.parent.trim() ? p.parent : undefined,
        );
        return { ok: true, text: `Created folder ${path}.` };
      } catch (err) {
        return { ok: false, text: `mail_folder_create failed: ${explainError(err)}` };
      }
    },
  };
}

export function buildMailFolderRenameTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_folder_rename",
      description: `Rename a folder. System folders (Inbox / Sent / Drafts /
Junk / Trash, as declared by the server) cannot be renamed.

Parameters:
- account: mailbox name (required when several exist).
- from: current folder path.
- to: new name (a single component).`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
        from: Type.String({ description: "Current folder path" }),
        to: Type.String({ description: "New folder name" }),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const picked = pickAccount(deps.db, ctx?.userId ?? "", p.account);
      if ("error" in picked) return { ok: false, text: picked.error };
      try {
        await renameFolder(picked.account, String(p.from ?? ""), String(p.to ?? ""));
        return { ok: true, text: `Renamed ${p.from} → ${p.to}.` };
      } catch (err) {
        return { ok: false, text: `mail_folder_rename failed: ${explainError(err)}` };
      }
    },
  };
}

export function buildMailFolderDeleteTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_folder_delete",
      description: `Delete an empty folder.

Refuses system folders, and refuses a folder that still holds messages
— move or delete those first. IMAP servers differ on whether they allow
deleting a non-empty mailbox, so this does not guess: silently emptying
someone's folder is not a reasonable default for a delete.

Parameters:
- account: mailbox name (required when several exist).
- path: folder path to remove.`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
        path: Type.String({ description: "Folder path" }),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const picked = pickAccount(deps.db, ctx?.userId ?? "", p.account);
      if ("error" in picked) return { ok: false, text: picked.error };
      try {
        await deleteFolder(picked.account, String(p.path ?? ""));
        return { ok: true, text: `Deleted folder ${p.path}.` };
      } catch (err) {
        return { ok: false, text: `mail_folder_delete failed: ${explainError(err)}` };
      }
    },
  };
}

// ── mail_delete ─────────────────────────────────────────────────

export function buildMailDeleteTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_delete",
      description: `Delete a message.

By default the message is MOVED to the account's Trash folder, where
the user can still recover it — that is what "delete" means in a mail
client. Pass \`permanent: true\` only when the user explicitly asks to
purge it; that removes it from the server with no undo.

Parameters:
- account: mailbox name (required when several exist).
- uid: the uid shown by mail_list.
- folder: folder the message is in, default "INBOX".
- permanent: skip Trash and expunge immediately.`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox name" })),
        uid: Type.String({ description: "Message uid from mail_list" }),
        folder: Type.Optional(Type.String({ description: 'Folder, default "INBOX"' })),
        permanent: Type.Optional(Type.Boolean()),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const userId = ctx?.userId ?? "";
      const picked = pickAccount(deps.db, userId, p.account);
      if ("error" in picked) return { ok: false, text: picked.error };
      const account = picked.account;
      const folder = typeof p.folder === "string" ? p.folder : "INBOX";
      const uid = String(p.uid);

      try {
        if (p.permanent === true) {
          await deleteMessage(account, uid, folder);
          return { ok: true, text: `Deleted uid ${uid} from ${folder} permanently.` };
        }

        const trash = await findFolderByRole(account, "Trash");
        if (!trash || trash === folder) {
          // No Trash folder on this account — say so rather than
          // silently doing something less recoverable than promised.
          return {
            ok: false,
            text: `Account "${account.name}" has no Trash folder. Pass permanent:true to delete uid ${uid} from ${folder} without recovery.`,
          };
        }
        await moveMessage(account, uid, trash, folder);
        return {
          ok: true,
          text: `Moved uid ${uid} from ${folder} to ${trash}.`,
        };
      } catch (err) {
        return { ok: false, text: `mail_delete failed: ${explainError(err)}` };
      }
    },
  };
}

// ── mail_send ───────────────────────────────────────────────────

export function buildMailSendTool(deps: MailToolDeps): AgentTool {
  return {
    schema: {
      name: "mail_send",
      description: `Send an email from one of the user's accounts.

Parameters:
- account: which mailbox to send from (required when there are several).
- to: recipient address(es). Required.
- subject: subject line.
- text: plain-text body.
- html: optional HTML body; when both are given most clients show the
  HTML one and fall back to text.
- cc / bcc: optional, comma-separated or as separate arguments.
- attachments: optional workspace-relative path(s). Pass several as an
  array in ONE call — that sends a single message with all of them.

The From address is always the account's own address. Sending is
irreversible — confirm the recipient with the user first if the request
did not name one explicitly.`,
      parameters: Type.Object({
        account: Type.Optional(Type.String({ description: "Mailbox to send from" })),
        to: Type.String({ description: "Recipient address(es)" }),
        subject: Type.Optional(Type.String()),
        text: Type.Optional(Type.String({ description: "Plain-text body" })),
        html: Type.Optional(Type.String({ description: "HTML body" })),
        cc: Type.Optional(Type.String()),
        bcc: Type.Optional(Type.String()),
        attachments: Type.Optional(
          Type.Union(
            [Type.String(), Type.Array(Type.String())],
            {
              description:
                'Workspace-relative file path(s) to attach — e.g. "tmp/mail/test/1796030451/02_doc.pdf" or "exports/report.csv". Pass several as an array in ONE call; one call = one message.',
            },
          ),
        ),
      }),
    },
    execute: async (raw, ctx): Promise<ToolResult> => {
      const p = raw as Record<string, unknown>;
      const userId = ctx?.userId ?? "";
      const picked = pickAccount(deps.db, userId, p.account);
      if ("error" in picked) return { ok: false, text: picked.error };
      const account = picked.account;

      if (!account.smtpHost) {
        return {
          ok: false,
          text: `Account "${account.name}" has no SMTP server configured, so it can only read mail. Add smtpHost to send.`,
        };
      }

      // Resolve attachment paths before sending: a bad path must fail
      // the call, not silently produce a message with fewer files than
      // the user expected.
      const rawAtt = p.attachments;
      const requested: string[] = Array.isArray(rawAtt)
        ? rawAtt.map(String)
        : typeof rawAtt === "string" && rawAtt.trim()
          ? [rawAtt]
          : [];
      const resolved: Array<{ filename: string; path: string }> = [];
      for (const r of requested) {
        const hit = resolveInsideHome(ctx?.userHomeDir, r);
        if ("error" in hit) return { ok: false, text: `attachment: ${hit.error}` };
        resolved.push({
          filename: path.basename(hit.abs),
          path: hit.abs,
        });
      }

      const result = await sendMail(account, {
        to: String(p.to ?? ""),
        subject: typeof p.subject === "string" ? p.subject : "",
        text: typeof p.text === "string" ? p.text : undefined,
        html: typeof p.html === "string" ? p.html : undefined,
        cc: typeof p.cc === "string" ? p.cc : undefined,
        bcc: typeof p.bcc === "string" ? p.bcc : undefined,
        ...(resolved.length > 0 ? { attachments: resolved } : {}),
      });

      if (!result.ok) {
        return {
          ok: false,
          text: `mail_send failed: ${explainError(result.error ?? "unknown error")}`,
        };
      }
      return {
        ok: true,
        text: [
          `Sent from ${account.name} <${account.email}>`,
          `To: ${result.accepted?.join(", ") ?? p.to}`,
          result.rejected?.length ? `Rejected: ${result.rejected.join(", ")}` : "",
          `Message-ID: ${result.messageId ?? "?"}`,
        ]
          .filter(Boolean)
          .join("\n"),
        data: result,
      };
    },
  };
}