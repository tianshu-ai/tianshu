// IMAP transport: list folders, list messages, read one message.
//
// One connection per call, closed in `finally`. A long-lived IDLE
// session per account would be a real resource commitment (one socket
// per user per account, reconnect handling, backoff) and this version
// does not need unsolicited push — the user refreshes, or the agent
// asks. That decision stays reversible.
//
// Listing returns envelope metadata only. Bodies are fetched by uid,
// because a folder of 50 messages is ~2 MB of body text and none of it
// helps someone decide which message to open.

import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { MailAccount } from "../account.js";

/** Cap on returned body characters. A mail body is model context and
 *  panel DOM; an unbounded one displaces everything else. */
const MAX_BODY_CHARS = 30_000;

export interface MailSummary {
  /** IMAP UID — stable within a folder, unlike the sequence number,
   *  which shifts when messages are expunged. */
  uid: string;
  seq: number;
  folder: string;
  subject: string;
  from: string;
  to: string;
  date: string | null;
  size: number;
  seen: boolean;
}

export interface MailAttachment {
  filename: string;
  size: number;
  contentType: string;
  /** Content-Id without angle brackets, for inline `cid:` references
   *  in the HTML body. */
  cid?: string;
  /** Raw bytes. Held so callers can persist or inline them; the tool
   *  layer decides what to do rather than the driver. */
  content: Buffer;
}

export interface MailBody extends MailSummary {
  text: string;
  html?: string;
  attachments: MailAttachment[];
  /** True when `text` was cut to honour MAX_BODY_CHARS. */
  truncated?: boolean;
}

export interface FolderInfo {
  path: string;
  name: string;
  /** Server-declared role: \Inbox, \Sent, \Drafts, \Junk, \Trash. */
  specialUse?: string;
  messages?: number;
}

function client(acct: MailAccount): ImapFlow {
  return new ImapFlow({
    host: acct.imapHost,
    port: acct.imapPort ?? 993,
    secure: true,
    auth: { user: acct.email, pass: acct.authCode },
    logger: false,
  });
}

async function withImap<T>(
  acct: MailAccount,
  fn: (c: ImapFlow) => Promise<T>,
): Promise<T> {
  const c = client(acct);
  await c.connect();
  try {
    return await fn(c);
  } finally {
    try {
      await c.logout();
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Normalise one imapflow fetch result.
 *
 * The parameter accepts the library's own shape rather than a narrowed
 * hand-rolled one: imapflow types `envelope.date` as
 * `string | Date | undefined` because servers disagree on whether they
 * send an INTERNALDATE or an RFC 822 date string. Narrowing here just
 * moves that incompatibility into every caller.
 */
function toSummary(
  msg: {
    uid: number;
    seq: number;
    size?: number;
    flags?: Set<string>;
    envelope?: {
      subject?: string;
      date?: string | Date;
      from?: Array<{ address?: string; name?: string }>;
      to?: Array<{ address?: string; name?: string }>;
    };
  },
  folder: string,
): MailSummary {
  const fmt = (list?: Array<{ address?: string; name?: string }>) =>
    (list ?? [])
      .map((a) => a.name || a.address || "")
      .filter(Boolean)
      .join(", ");

  let date: string | null = null;
  const raw = msg.envelope?.date;
  if (raw instanceof Date) {
    date = raw.toISOString();
  } else if (typeof raw === "string") {
    const d = new Date(raw);
    date = Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  return {
    uid: String(msg.uid),
    seq: msg.seq,
    folder,
    subject: msg.envelope?.subject ?? "(no subject)",
    from: fmt(msg.envelope?.from),
    to: fmt(msg.envelope?.to),
    date,
    size: msg.size ?? 0,
    seen: msg.flags?.has("\\Seen") ?? false,
  };
}

export async function listFolders(acct: MailAccount): Promise<FolderInfo[]> {
  return withImap(acct, async (c) => {
    const boxes = await c.list();
    return boxes.map((b) => ({
      path: b.path,
      name: b.name,
      specialUse: b.specialUse ?? undefined,
    }));
  });
}

export async function listMessages(
  acct: MailAccount,
  opts: { folder?: string; limit?: number; unreadOnly?: boolean } = {},
): Promise<MailSummary[]> {
  const folder = opts.folder ?? "INBOX";
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);

  return withImap(acct, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      if (c.mailbox === false || c.mailbox.exists === 0) return [];

      const criteria = opts.unreadOnly ? { seen: false } : { all: true };
      const uids = await c.search(criteria, { uid: true });
      if (!uids || uids.length === 0) return [];

      // Newest first: UIDs ascend within a folder, so the tail holds
      // the most recent messages.
      const want = uids.slice(-limit).reverse();
      const out: MailSummary[] = [];
      for await (const msg of c.fetch(
        want,
        { envelope: true, flags: true, size: true },
        { uid: true },
      )) {
        out.push(toSummary(msg, folder));
      }
      return out;
    } finally {
      lock.release();
    }
  });
}

export async function readMessage(
  acct: MailAccount,
  uid: string,
  folder = "INBOX",
): Promise<MailBody> {
  return withImap(acct, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      let summary: MailSummary | null = null;
      for await (const msg of c.fetch(
        uid,
        { envelope: true, flags: true, size: true },
        { uid: true },
      )) {
        summary = toSummary(msg, folder);
      }
      if (!summary) throw new Error(`message ${uid} not found in ${folder}`);

      const dl = await c.download(uid, undefined, { uid: true });
      if (!dl?.content) {
        throw new Error(`message ${uid} has no downloadable content`);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of dl.content) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const parsed = await simpleParser(Buffer.concat(chunks));

      const rawText = parsed.text ?? "";
      const truncated = rawText.length > MAX_BODY_CHARS;
      const text = truncated
        ? `${rawText.slice(0, MAX_BODY_CHARS)}\n\n[truncated: ${rawText.length} chars total]`
        : rawText;

      return {
        ...summary,
        text,
        html: typeof parsed.html === "string" ? parsed.html : undefined,
        attachments: (parsed.attachments ?? []).map(
          (a: {
            filename?: string;
            size: number;
            contentType: string;
            cid?: string;
            content?: Buffer;
          }) => ({
            filename: a.filename ?? "(unnamed)",
            size: a.size,
            contentType: a.contentType,
            ...(a.cid ? { cid: a.cid } : {}),
            content: a.content ?? Buffer.alloc(0),
          }),
        ),
        truncated,
      };
    } finally {
      lock.release();
    }
  });
}

/**
 * Delete a message.
 *
 * Two-step on purpose: flag it \Deleted, then expunge. `expunge`
 * removes *every* \Deleted message in the folder, not just this one,
 * so a stale flag from an interrupted run elsewhere would also go.
 * `uidExpunge` limits the removal to the uid we flagged — imapflow
 * falls back to plain expunge when the server lacks UIDPLUS, which is
 * the only case where other flagged messages could go with it.
 */
export async function deleteMessage(
  acct: MailAccount,
  uid: string,
  folder = "INBOX",
): Promise<void> {
  await withImap(acct, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      // imapflow's messageDelete does EXPUNGE over a resolved uid
      // range, which needs the mailbox open — the lock provides that.
      await c.messageDelete(String(uid), { uid: true });
    } finally {
      lock.release();
    }
  });
}

/**
 * Move a message to another folder.
 *
 * Preferred over `deleteMessage` when the account has a Trash folder:
 * an expunged message is gone from the server, and "delete" in a mail
 * client normally means "move to Trash" where the user can still
 * recover it.
 */
export async function moveMessage(
  acct: MailAccount,
  uid: string,
  destination: string,
  folder = "INBOX",
): Promise<void> {
  await withImap(acct, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      await c.messageMove(String(uid), destination, { uid: true });
    } finally {
      lock.release();
    }
  });
}

/** Resolve a folder by special-use role (\Trash, \Junk, …). */
export async function findFolderByRole(
  acct: MailAccount,
  role: string,
): Promise<string | null> {
  const folders = await listFolders(acct);
  const want = role.toLowerCase();
  const hit = folders.find(
    (f) => (f.specialUse ?? "").replace(/^\\/, "").toLowerCase() === want,
  );
  return hit?.path ?? null;
}

/** Mark a message read/unread. Optional — the panel uses it so opening
 *  a message does not leave the inbox permanently "unread". */
export async function setSeen(
  acct: MailAccount,
  uid: string,
  seen: boolean,
  folder = "INBOX",
): Promise<void> {
  await withImap(acct, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      if (seen) await c.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
      else await c.messageFlagsRemove(uid, ["\\Seen"], { uid: true });
    } finally {
      lock.release();
    }
  });
}