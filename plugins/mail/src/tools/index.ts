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
  deleteMessage,
  findFolderByRole,
  listFolders,
  listMessages,
  moveMessage,
  readMessage,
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
 * Persist a message's attachments into the user's workspace and
 * collect inline images the vision model can actually see.
 *
 * Why both: an attachment's *content* is the whole point of having it,
 * but a chat model has no way to receive a Buffer. Two delivery forms
 * cover the real cases —
 *
 *   - images are returned inline (base64) so a vision-capable model
 *     sees them in this turn, exactly like a pasted screenshot;
 *   - everything is also written under `workspace/mail/<account>/<uid>/`
 *     and referenced by path, so the model can `read_file` it, hand it
 *     to a tool, or the user can open it.
 *
 * Inline images are capped: a message with 20 photos would otherwise
 * push megabytes into the context in one shot.
 */
const MAX_INLINE_IMAGES = 5;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

interface SavedAttachment {
  filename: string;
  size: number;
  contentType: string;
  /** Workspace-relative path, e.g. "mail/work/1796030451/report.pdf". */
  path: string;
  cid?: string;
  /** True when the bytes were also handed to the model inline. */
  inline?: boolean;
}

function safeFilename(name: string, fallbackIdx: number): string {
  // Strip any path separators a sender may have put in the name: the
  // attachment name is attacker-controlled and this value is used as a
  // filename on the host.
  const base = name.replace(/[\\/]+/g, "_").replace(/^\.+/, "").trim();
  return base || `attachment-${fallbackIdx}`;
}

function persistAttachments(
  msg: { uid: string; attachments: Array<{ filename: string; size: number; contentType: string; cid?: string; content: Buffer }> },
  opts: { userHomeDir?: string; accountName: string },
): { saved: SavedAttachment[]; images: Array<{ base64: string; mimeType: string }>; note?: string } {
  const saved: SavedAttachment[] = [];
  const images: Array<{ base64: string; mimeType: string }> = [];
  if (!opts.userHomeDir || msg.attachments.length === 0) {
    return { saved, images };
  }

  const dir = path.join(opts.userHomeDir, "mail", opts.accountName, msg.uid);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    return {
      saved,
      images,
      note: `could not create ${dir}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  msg.attachments.forEach((att, i) => {
    const name = safeFilename(att.filename, i);
    const abs = path.join(dir, name);
    try {
      fs.writeFileSync(abs, att.content);
      saved.push({
        filename: name,
        size: att.size,
        contentType: att.contentType,
        path: path.relative(opts.userHomeDir!, abs).split(path.sep).join("/"),
        ...(att.cid ? { cid: att.cid } : {}),
      });
    } catch {
      return;
    }

    if (
      images.length < MAX_INLINE_IMAGES &&
      att.contentType.startsWith("image/") &&
      att.content.length > 0 &&
      att.content.length <= MAX_INLINE_IMAGE_BYTES
    ) {
      images.push({
        base64: att.content.toString("base64"),
        mimeType: att.contentType,
      });
      saved[saved.length - 1]!.inline = true;
    }
  });

  return { saved, images };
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
- folders: when true, return the folder list instead of messages.`,
    parameters: Type.Object({
      account: Type.Optional(Type.String({ description: "Mailbox name" })),
      folder: Type.Optional(Type.String({ description: 'Folder, default "INBOX"' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      unreadOnly: Type.Optional(Type.Boolean()),
      folders: Type.Optional(Type.Boolean({ description: "List folders instead of messages" })),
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

    const msgs = await listMessages(account, {
      folder: typeof p.folder === "string" ? p.folder : undefined,
      limit: typeof p.limit === "number" ? p.limit : undefined,
      unreadOnly: p.unreadOnly === true,
    });

    const folder = typeof p.folder === "string" ? p.folder : "INBOX";
    if (msgs.length === 0) {
      return {
        ok: true,
        text: `No messages in ${folder} (account ${account.name}).`,
      };
    }

    return {
      ok: true,
      text: [
        `Account: ${account.name} <${account.email}>  ·  ${folder}  ·  ${msgs.length} message(s)`,
        "",
        ...msgs.map((m) => {
          const mark = m.seen ? "  " : "● ";
          return `${mark}[uid ${m.uid}] ${fmtDate(m.date)}  ${m.from}  —  ${m.subject}  (${fmtBytes(m.size)})`;
        }),
      ].join("\n"),
      data: msgs,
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
        const persisted = persistAttachments(msg, {
          userHomeDir: ctx?.userHomeDir,
          accountName: picked.account.name,
        });
        if (persisted.saved.length > 0) {
          head.push("");
          head.push(`Attachments (${persisted.saved.length}):`);
          for (const a of persisted.saved) {
            head.push(
              `  - ${a.filename}  ${fmtBytes(a.size)}  ${a.contentType}` +
                (a.inline ? "  [shown inline]" : "") +
                `\n    path: ${a.path}`,
            );
          }
          head.push(
            "Files are saved under the workspace path shown; use read_file on the path, or pass it to a tool that accepts files.",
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
        if (persisted.note) head.push(`(attachment save failed: ${persisted.note})`);

        // Inline images referenced by cid: in the HTML body are the
        // "pictures" a reader expects to see; simpleParser already
        // detaches them as attachments, so they arrive via `images`.
        const inlineNote =
          persisted.images.length > 0
            ? `\n[${persisted.images.length} image(s) attached inline]`
            : "";
        if (msg.truncated) head.push("(body truncated to 30,000 characters)");

        return {
          ok: true,
          text:
            [...head, "", "---", "", msg.text || (msg.html ? "(HTML-only body; see webmail or the panel)" : "(no text body)")].join(
              "\n",
            ) + inlineNote,
          data: {
            ...msg,
            // Drop the raw buffers from the tool payload: they are in
            // `images` (base64) or on disk by now, and echoing them
            // would double the context cost for nothing.
            attachments: persisted.saved,
          },
          ...(persisted.images.length > 0 ? { images: persisted.images } : {}),
        } as ToolResult;
      } catch (err) {
        return { ok: false, text: `mail_read failed: ${explainError(err)}` };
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

      const result = await sendMail(account, {
        to: String(p.to ?? ""),
        subject: typeof p.subject === "string" ? p.subject : "",
        text: typeof p.text === "string" ? p.text : undefined,
        html: typeof p.html === "string" ? p.html : undefined,
        cc: typeof p.cc === "string" ? p.cc : undefined,
        bcc: typeof p.bcc === "string" ? p.bcc : undefined,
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