// SMTP transport: send one message.
//
// Separate from the IMAP driver because the two have nothing in common
// below the account: different protocol, different lifecycle, and a
// mailbox can legitimately have one without the other (read-only
// accounts exist; send-only is unusual but the fields allow it).

import nodemailer from "nodemailer";
import type { MailAccount } from "../account.js";

export interface SendAttachment {
  filename: string;
  /** Absolute path on the host. The tool layer resolves workspace
   *  paths and validates containment; the driver only reads. */
  path: string;
  contentType?: string;
  /** Content-Id for inline images referenced by `cid:` in the HTML
   *  body. Omit for ordinary attachments. */
  cid?: string;
}

export interface SendOptions {
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  cc?: string | string[];
  bcc?: string | string[];
  /** Reply-To override. */
  replyTo?: string;
  attachments?: SendAttachment[];
}

export interface SendResult {
  ok: boolean;
  messageId?: string;
  accepted?: string[];
  rejected?: string[];
  error?: string;
}

function transport(acct: MailAccount) {
  if (!acct.smtpHost) {
    throw new Error(
      `account "${acct.name}" has no SMTP server configured — it is read-only`,
    );
  }
  return nodemailer.createTransport({
    host: acct.smtpHost,
    port: acct.smtpPort ?? 465,
    secure: true,
    auth: { user: acct.email, pass: acct.authCode },
  });
}

/** Verify credentials without sending anything. */
export async function verifySmtp(acct: MailAccount): Promise<{
  ok: boolean;
  error?: string;
}> {
  try {
    const t = transport(acct);
    try {
      await t.verify();
    } finally {
      t.close();
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendMail(
  acct: MailAccount,
  opts: SendOptions,
): Promise<SendResult> {
  const recipients = ([] as string[])
    .concat(opts.to ?? [])
    .flat()
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (recipients.length === 0) {
    return { ok: false, error: "no recipient given" };
  }
  if (!opts.subject && !opts.text && !opts.html) {
    return { ok: false, error: "nothing to send: subject, text and html are all empty" };
  }

  try {
    const t = transport(acct);
    try {
      const info = await t.sendMail({
        from: acct.displayName
          ? `${acct.displayName} <${acct.email}>`
          : acct.email,
        to: recipients.join(", "),
        cc: opts.cc
          ? ([] as string[]).concat(opts.cc).flat().join(", ")
          : undefined,
        bcc: opts.bcc
          ? ([] as string[]).concat(opts.bcc).flat().join(", ")
          : undefined,
        replyTo: opts.replyTo,
        subject: opts.subject || "(no subject)",
        text: opts.text,
        html: opts.html,
        attachments: (opts.attachments ?? []).map((a) => ({
          filename: a.filename,
          path: a.path,
          ...(a.contentType ? { contentType: a.contentType } : {}),
          ...(a.cid ? { cid: a.cid } : {}),
        })),
      });
      return {
        ok: true,
        messageId: info.messageId,
        accepted: (info.accepted ?? []).map(String),
        rejected: (info.rejected ?? []).map(String),
      };
    } finally {
      t.close();
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}