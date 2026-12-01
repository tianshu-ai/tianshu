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
  /** Attachment count derived from BODYSTRUCTURE. Mail clients show a
   *  paperclip in the row rather than making the user open the message
   *  to find out. */
  attachments?: number;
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

/** `MailBody` deliberately does not extend `MailSummary`:
 *  `MailSummary.attachments` is a COUNT for the list row, while a body
 *  carries the attachments themselves. One name cannot be both. */
export interface MailBody extends Omit<MailSummary, "attachments"> {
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
/**
 * Count attachments in a BODYSTRUCTURE tree.
 *
 * A message is a tree of parts; anything with a filename or an
 * `attachment` disposition is one. Inline parts referenced by cid:
 * (signature logos, embedded images) are NOT counted — they are part of
 * the body, and counting them would show a paperclip on mail that has
 * nothing to open.
 *
 * Recursion is required: an attachment inside multipart/mixed inside
 * multipart/alternative is still an attachment, and a flat scan of the
 * top level misses it.
 */
function countAttachments(node: unknown): number {
  if (!node || typeof node !== "object") return 0;
  const n = node as {
    disposition?: string;
    dispositionParameters?: { filename?: string };
    parameters?: { name?: string };
    childNodes?: unknown[];
  };

  let count = 0;
  const filename = n.dispositionParameters?.filename ?? n.parameters?.name;
  const disposition = (n.disposition ?? "").toLowerCase();
  if (filename || disposition === "attachment") {
    // Inline parts are body content, not attachments.
    if (disposition !== "inline") count++;
  }

  if (Array.isArray(n.childNodes)) {
    for (const child of n.childNodes) count += countAttachments(child);
  }
  return count;
}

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
    bodyStructure?: unknown;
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
    ...(msg.bodyStructure !== undefined
      ? { attachments: countAttachments(msg.bodyStructure) }
      : {}),
  };
}

export async function listFolders(acct: MailAccount): Promise<FolderInfo[]> {
  return withImap(acct, async (c) => {
    const boxes = await c.list();
    // `status` needs the mailbox opened; listing counts every folder
    // would cost one round trip each. Only fetch the count for INBOX,
    // which is the number a user actually glances at.
    let inboxCount: number | undefined;
    try {
      const lock = await c.getMailboxLock("INBOX");
      try {
        if (c.mailbox !== false) inboxCount = c.mailbox.exists;
      } finally {
        lock.release();
      }
    } catch {
      /* count is cosmetic */
    }
    return boxes.map((b) => ({
      path: b.path,
      name: b.name,
      specialUse: b.specialUse ?? undefined,
      ...(b.path === "INBOX" && inboxCount !== undefined
        ? { messages: inboxCount }
        : {}),
    }));
  });
}

/**
 * Create a folder. `parent` is optional; imapflow joins it with the
 * server's own delimiter, which is why callers pass components rather
 * than a pre-joined path — Maildir uses '.', most others '/'.
 */
export async function createFolder(
  acct: MailAccount,
  name: string,
  parent?: string,
): Promise<string> {
  const clean = name.trim();
  if (!clean) throw new Error("folder name is empty");
  return withImap(acct, async (c) => {
    const path = parent
      ? await c.mailboxCreate([parent, clean])
      : await c.mailboxCreate(clean);
    return typeof path === "string" ? path : clean;
  });
}

/**
 * Rename a folder. Refuses the folders the server declared a special
 * role for (\Inbox, \Sent, \Trash, …): renaming those breaks every
 * client that looks them up by role, including this one.
 */
export async function renameFolder(
  acct: MailAccount,
  from: string,
  to: string,
): Promise<void> {
  const folders = await listFolders(acct);
  const src = folders.find((f) => f.path === from);
  if (!src) throw new Error(`folder not found: ${from}`);
  if (src.specialUse) {
    throw new Error(
      `${from} is a system folder (${src.specialUse.replace(/^\\/, "")}) and cannot be renamed`,
    );
  }
  const clean = to.trim();
  if (!clean) throw new Error("new folder name is empty");
  await withImap(acct, async (c) => {
    await c.mailboxRename(from, clean);
  });
}

/**
 * Delete a folder.
 *
 * IMAP refuses to delete a folder that still holds messages unless the
 * server supports DELETE on non-empty mailboxes, and servers differ.
 * Rather than guess, count first and surface the conflict: silently
 * emptying someone's folder is not a reasonable default for a delete.
 */
export async function deleteFolder(
  acct: MailAccount,
  path: string,
): Promise<void> {
  const folders = await listFolders(acct);
  const target = folders.find((f) => f.path === path);
  if (!target) throw new Error(`folder not found: ${path}`);
  if (target.specialUse) {
    throw new Error(
      `${path} is a system folder (${target.specialUse.replace(/^\\/, "")}) and cannot be deleted`,
    );
  }
  await withImap(acct, async (c) => {
    let count = 0;
    try {
      const lock = await c.getMailboxLock(path);
      try {
        if (c.mailbox !== false) count = c.mailbox.exists;
      } finally {
        lock.release();
      }
    } catch {
      /* if it cannot be opened, let the delete report the real error */
    }
    if (count > 0) {
      throw new Error(
        `folder ${path} still holds ${count} message(s). Move or delete them first.`,
      );
    }
    await c.mailboxDelete(path);
  });
}

/**
 * List messages, newest first, with cursor paging.
 *
 * Paging exists because the panel used to fetch a fixed 50 and the
 * whole list was built in one shot: on a mailbox with thousands of
 * messages that is a large FETCH plus a large render, and the UI stalls
 * before the first row appears.
 *
 * The cursor is `beforeUid` rather than an offset. Changes in a mailbox
 * almost always happen at the head (new mail arrives, the user deletes
 * something above), so an offset would shift under the reader and
 * silently repeat or skip rows. A UID boundary stays put.
 *
 * `total` is returned so the caller can say "50 of 1,234" without a
 * second query.
 */
export interface ListPage {
  messages: MailSummary[];
  /** True when older messages exist beyond this page. */
  hasMore: boolean;
  /** Total messages in the folder matching the filter. */
  total: number;
}

export async function listMessages(
  acct: MailAccount,
  opts: {
    folder?: string;
    limit?: number;
    unreadOnly?: boolean;
    /** Return messages with a UID strictly below this — the cursor
     *  from the previous page's last row. */
    beforeUid?: number;
  } = {},
): Promise<ListPage> {
  const folder = opts.folder ?? "INBOX";
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 200);

  return withImap(acct, async (c) => {
    const lock = await c.getMailboxLock(folder);
    try {
      if (c.mailbox === false || c.mailbox.exists === 0) {
        return { messages: [], hasMore: false, total: 0 };
      }

      const criteria = opts.unreadOnly ? { seen: false } : { all: true };
      const uids = await c.search(criteria, { uid: true });
      if (!uids || uids.length === 0) {
        return { messages: [], hasMore: false, total: 0 };
      }

      // UIDs ascend within a folder, so "older" means smaller.
      const pageable = opts.beforeUid !== undefined
        ? uids.filter((u) => u < opts.beforeUid!)
        : uids;
      const hasMore = pageable.length > limit;
      const want = pageable.slice(-limit).reverse();
      const out: MailSummary[] = [];
      for await (const msg of c.fetch(
        want,
        // bodyStructure rides along in the same FETCH; asking for it
        // separately would double the round trips for a number the
        // list row shows next to each subject.
        { envelope: true, flags: true, size: true, bodyStructure: true },
        { uid: true },
      )) {
        out.push(toSummary(msg, folder));
      }
      // Sort by the message Date header, not by UID. UIDs follow
      // arrival order, and a message backfilled or delivered late by a
      // server can have a newer UID with an older Date — Outlook and
      // every other client order by the header, so a UID-ordered list
      // looks shuffled to anyone comparing the two.
      out.sort((a, b) => {
        const ta = a.date ? Date.parse(a.date) : NaN;
        const tb = b.date ? Date.parse(b.date) : NaN;
        if (Number.isNaN(ta) && Number.isNaN(tb)) return Number(b.uid) - Number(a.uid);
        if (Number.isNaN(ta)) return 1;
        if (Number.isNaN(tb)) return -1;
        return tb - ta;
      });
      return { messages: out, hasMore, total: uids.length };
    } finally {
      lock.release();
    }
  });
}

/**
 * Fetch one attachment's bytes by its index in the parsed message.
 *
 * Re-downloads the message and re-parses it: attachments are not cached
 * server-side, because a mailbox is on someone else's disk and keeping
 * a copy of every attachment "just in case" is a privacy and storage
 * decision nobody asked for. Opening an attachment is a deliberate act;
 * paying one IMAP round trip for it is the honest cost.
 *
 * The index is positional, matching the order `readMessage` returns —
 * Message-IDs are not stable enough to address a part across two
 * parses, and part numbers vary by server.
 */
export async function readAttachment(
  acct: MailAccount,
  uid: string,
  index: number,
  folder = "INBOX",
): Promise<{ filename: string; contentType: string; content: Buffer }> {
  const body = await readMessage(acct, uid, folder);
  const att = body.attachments[index];
  if (!att) {
    throw new Error(
      `message ${uid} has no attachment at index ${index} (${body.attachments.length} present)`,
    );
  }
  return {
    filename: att.filename,
    contentType: att.contentType,
    content: att.content,
  };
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