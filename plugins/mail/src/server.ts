// Mail plugin — server side.
//
// Accounts live in `user_preferences` keyed by user_id: a mailbox
// belongs to a person, not to a tenant. Every route therefore scopes to
// `req.ctx.userId` and never accepts a user id from the request.
//
// The agent gets three tools (mail_list / mail_read / mail_send); the
// panel gets the same operations over HTTP. Both go through the drivers
// so credential handling exists in exactly one place.

import type { Request, Response } from "express";
import type {
  PluginContext,
  PluginServerExports,
  PluginServerModule,
  PluginRouteHandler,
} from "@tianshu-ai/plugin-sdk";
import {
  deleteAccount as removeAccount,
  findAccount,
  maskAccounts,
  mergeAccounts,
  readAccounts,
  upsertAccount,
  validateAccount,
  type MailAccount,
} from "./account.js";
import type { MailDb } from "./db.js";
import {
  readAttachment as imapReadAttachment,
  createFolder as imapCreateFolder,
  deleteFolder as imapDeleteFolder,
  deleteMessage as imapDelete,
  findFolderByRole,
  listFolders as imapFolders,
  listMessages as imapList,
  moveMessage,
  readMessage as imapRead,
  renameFolder as imapRenameFolder,
  setSeen,
} from "./driver/imap.js";
import { sendMail, verifySmtp } from "./driver/smtp.js";
import {
  buildMailDeleteTool,
  buildMailFolderCreateTool,
  buildMailFolderDeleteTool,
  buildMailFolderRenameTool,
  buildMailFoldersTool,
  buildMailListTool,
  buildMailMoveTool,
  buildMailReadTool,
  buildMailSendTool,
} from "./tools/index.js";

/** The host attaches `ctx` to every request at the tenant middleware;
 *  the SDK's `Request` type does not model it, so read it structurally
 *  (same approach as the datasource plugin). */
function userIdOf(req: Request): string | null {
  return (req as unknown as { ctx?: { userId?: string } }).ctx?.userId ?? null;
}

/**
 * Classify a transport error into a stable code.
 *
 * The server returns the CODE, not a sentence. The panel already knows
 * the user's locale and can render the matching message; the server
 * would have to guess from `Accept-Language`, which the host does not
 * set and which would mislead any non-browser caller. Codes also let a
 * caller branch on the failure without string-matching prose.
 */
type MailErrorCode =
  | "needs_app_code"
  | "bad_credentials"
  | "dns_failure"
  | "timeout"
  | "tls_failure"
  | "build_error"
  | "account_missing_fields"
  | "unknown_error";

function classifyError(raw: string): MailErrorCode {
  if (/REQCODE/i.test(raw)) return "needs_app_code";
  if (/AUTHENTICATIONFAILED|Login failed|Invalid credentials|535/i.test(raw)) {
    return "bad_credentials";
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) return "dns_failure";
  if (/ETIMEDOUT|timeout|Timeout/i.test(raw)) return "timeout";
  if (/self.signed|CERT|SSL|TLS|certificate/i.test(raw)) return "tls_failure";
  if (/is missing email|missing email|missing.*password/i.test(raw)) {
    return "account_missing_fields";
  }
  return "unknown_error";
}

/** Legacy helper kept so no call site silently loses the raw message:
 *  it returns the ORIGINAL text, which the panel falls back to when
 *  the code is `unknown_error`. */
function friendlyError(raw: string): string {
  return raw;
}

const plugin: PluginServerModule = {
  activate(ctx: PluginContext): PluginServerExports {
    const db = ctx.db as unknown as MailDb;
    const log = ctx.log;

    // ── accounts ────────────────────────────────────────────────

    /** GET /accounts — masked list. */
    const listAccounts: PluginRouteHandler = (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      res.json({ accounts: maskAccounts(readAccounts(db, userId)) });
    };

    /** POST /accounts — create or update one account. */
    const saveAccount: PluginRouteHandler = (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const parsed = validateAccount((req.body as { account?: unknown })?.account);
      if (parsed.error || !parsed.account) {
        res.status(400).json({ error: "invalid_account", message: parsed.error });
        return;
      }
      const existing = findAccount(db, userId, parsed.account.name);
      const merged = mergeAccounts(parsed.account, existing);
      if (!merged.authCode) {
        res.status(400).json({
          error: "missing_auth_code",
          message: "authCode is required",
        });
        return;
      }
      const saved = upsertAccount(db, userId, merged);
      ctx.broadcast("mail_changed", {});
      log.info(`mail account saved: ${saved.name} <${saved.email}>`);
      res.json({ ok: true, account: maskAccounts([saved])[0] });
    };

    /** DELETE /accounts/:name */
    const deleteAccount: PluginRouteHandler = (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const name = String(req.params.name ?? "");
      const ok = removeAccount(db, userId, name);
      if (ok) ctx.broadcast("mail_changed", {});
      res.json({ ok });
    };

    /** POST /accounts/:name/test — verify IMAP (+ SMTP when set). */
    const testAccount: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.params.name ?? ""));
      if (!account) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      try {
        await imapFolders(account);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.json({ ok: false, stage: "imap", code: classifyError(raw), error: raw });
        return;
      }
      if (account.smtpHost) {
        const smtp = await verifySmtp(account);
        if (!smtp.ok) {
          const raw = smtp.error ?? "unknown";
          res.json({ ok: false, stage: "smtp", code: classifyError(raw), error: raw });
          return;
        }
      }
      res.json({ ok: true });
    };

    // ── mailbox browsing ────────────────────────────────────────

    /** GET /folders?account= */
    const folders: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      try {
        res.json({ folders: await imapFolders(account) });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    /** GET /messages?account=&folder=&limit=&unread=1 */
    const messages: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      try {
        const beforeRaw = Number(req.query.before);
        const page = await imapList(account, {
          folder: typeof req.query.folder === "string" ? req.query.folder : undefined,
          limit: Number(req.query.limit) || undefined,
          unreadOnly: req.query.unread === "1",
          beforeUid: Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined,
        });
        res.json(page);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    /** GET /messages/:uid?account=&folder= */
    const message: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      const folder = typeof req.query.folder === "string" ? req.query.folder : "INBOX";
      try {
        const body = await imapRead(account, String(req.params.uid ?? ""), folder);
        res.json({ message: body });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    /** POST /messages/:uid/seen — mark read/unread. */
    const markSeen: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      const seen = (req.body as { seen?: boolean })?.seen !== false;
      const folder = typeof req.query.folder === "string" ? req.query.folder : "INBOX";
      try {
        await setSeen(account, String(req.params.uid ?? ""), seen, folder);
        ctx.broadcast("mail_changed", {});
        res.json({ ok: true });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    /** POST /messages/:uid/delete?account=&folder=&permanent=1 */
    const deleteMessage: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      const folder = typeof req.query.folder === "string" ? req.query.folder : "INBOX";
      const permanent = req.query.permanent === "1";
      const uid = String(req.params.uid ?? "");
      try {
        if (permanent) {
          await imapDelete(account, uid, folder);
          ctx.broadcast("mail_changed", {});
          res.json({ ok: true, permanent: true });
          return;
        }
        const trash = await findFolderByRole(account, "Trash");
        if (!trash || trash === folder) {
          res.status(400).json({
            error: "no_trash",
            message: "该账号没有「已删除」文件夹，无法移入回收站。使用永久删除需要显式确认。",
          });
          return;
        }
        await moveMessage(account, uid, trash, folder);
        ctx.broadcast("mail_changed", {});
        res.json({ ok: true, movedTo: trash });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    /**
     * GET /messages/:uid/attachments/:index?account=&folder=&download=1
     *
     * Streams one attachment. Sent as `attachment` by default so the
     * browser saves it rather than rendering untrusted HTML inline;
     * `download=0` switches to `inline` for previews of safe types
     * (images, PDFs) where viewing beats downloading.
     */
    const attachment: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      const folder = typeof req.query.folder === "string" ? req.query.folder : "INBOX";
      const index = Number(req.params.index);
      if (!Number.isInteger(index) || index < 0) {
        res.status(400).json({ error: "bad_index" });
        return;
      }
      try {
        const att = await imapReadAttachment(
          account,
          String(req.params.uid ?? ""),
          index,
          folder,
        );

        // Sender-controlled filename lands in a Content-Disposition
        // header; strip quotes and control characters so it cannot
        // break out of the quoted form or smuggle a second header.
        const safeName = att.filename.replace(/[\r\n"]/g, "_");
        const asciiName = safeName.replace(/[^\x20-\x7e]/g, "_");
        const disposition =
          req.query.download === "0" ? "inline" : "attachment";

        res.setHeader("Content-Type", att.contentType || "application/octet-stream");
        res.setHeader("Content-Length", String(att.content.length));
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader(
          "Content-Disposition",
          `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
        );
        res.end(att.content);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    // ── folder management ───────────────────────────────────────

    /** POST /folders/create?account=&name=&parent= */
    const createFolderRoute: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) { res.status(401).json({ error: "no_user" }); return; }
      const body = req.body as { account?: string; name?: string; parent?: string };
      const account = findAccount(db, userId, String(body.account ?? ""));
      if (!account) { res.status(404).json({ error: "account_not_found" }); return; }
      try {
        const path = await imapCreateFolder(account, String(body.name ?? ""), body.parent);
        ctx.broadcast("mail_changed", {});
        res.json({ ok: true, path });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    /** POST /folders/rename */
    const renameFolderRoute: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) { res.status(401).json({ error: "no_user" }); return; }
      const body = req.body as { account?: string; from?: string; to?: string };
      const account = findAccount(db, userId, String(body.account ?? ""));
      if (!account) { res.status(404).json({ error: "account_not_found" }); return; }
      try {
        await imapRenameFolder(account, String(body.from ?? ""), String(body.to ?? ""));
        ctx.broadcast("mail_changed", {});
        res.json({ ok: true });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        // System folders and non-empty deletes are user errors, not
        // transport failures — 400 so the panel can show the reason.
        res.status(400).json({ error: "rename_failed", message: raw });
      }
    };

    /** POST /folders/delete */
    const deleteFolderRoute: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) { res.status(401).json({ error: "no_user" }); return; }
      const body = req.body as { account?: string; path?: string };
      const account = findAccount(db, userId, String(body.account ?? ""));
      if (!account) { res.status(404).json({ error: "account_not_found" }); return; }
      try {
        await imapDeleteFolder(account, String(body.path ?? ""));
        ctx.broadcast("mail_changed", {});
        res.json({ ok: true });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: "delete_failed", message: raw });
      }
    };

    /** POST /messages/:uid/move?account=&from=  body { to } */
    const moveMessageRoute: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) { res.status(401).json({ error: "no_user" }); return; }
      const account = findAccount(db, userId, String(req.query.account ?? ""));
      if (!account) { res.status(404).json({ error: "account_not_found" }); return; }
      const body = req.body as { to?: string };
      const from = typeof req.query.from === "string" ? req.query.from : "INBOX";
      const to = String(body.to ?? "");
      if (!to) { res.status(400).json({ error: "missing_to" }); return; }
      try {
        const folders = await imapFolders(account);
        if (!folders.some((f) => f.path === to)) {
          res.status(400).json({
            error: "folder_not_found",
            message: `No folder "${to}"`,
            folders: folders.map((f) => f.path),
          });
          return;
        }
        await moveMessage(account, String(req.params.uid ?? ""), to, from);
        ctx.broadcast("mail_changed", {});
        res.json({ ok: true, movedTo: to });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", code: classifyError(raw), message: raw });
      }
    };

    // ── sending ─────────────────────────────────────────────────

    /** POST /send */
    const send: PluginRouteHandler = async (req, res) => {
      const userId = userIdOf(req);
      if (!userId) {
        res.status(401).json({ error: "no_user" });
        return;
      }
      const body = req.body as {
        account?: string;
        to?: string;
        subject?: string;
        text?: string;
        html?: string;
        cc?: string;
        bcc?: string;
      };
      const account = findAccount(db, userId, String(body.account ?? ""));
      if (!account) {
        res.status(404).json({ error: "account_not_found" });
        return;
      }
      if (!account.smtpHost) {
        res.status(400).json({
          error: "no_smtp",
          message: "该账号未配置 SMTP 服务器，只能收信。",
        });
        return;
      }
      const result = await sendMail(account, {
        to: body.to ?? "",
        subject: body.subject ?? "",
        text: body.text,
        html: body.html,
        cc: body.cc,
        bcc: body.bcc,
      });
      if (!result.ok) {
        res.status(502).json({
          error: "send_failed",
          message: result.error ?? "unknown",
          code: classifyError(result.error ?? ""),
          raw: result.error,
        });
        return;
      }
      ctx.broadcast("mail_changed", {});
      res.json({ ok: true, result });
    };

    return {
      routes: {
        listAccounts,
        saveAccount,
        deleteAccount,
        testAccount,
        listFolders: folders,
        listMessages: messages,
        readMessage: message,
        markSeen,
        deleteMessage,
        moveMessageRoute,
        attachment,
        createFolderRoute,
        renameFolderRoute,
        deleteFolderRoute,
        sendMessage: send,
      },
      tools: {
        MailListTool: buildMailListTool({ db }),
        MailReadTool: buildMailReadTool({ db }),
        MailSendTool: buildMailSendTool({ db }),
        MailDeleteTool: buildMailDeleteTool({ db }),
        MailFoldersTool: buildMailFoldersTool({ db }),
        MailMoveTool: buildMailMoveTool({ db }),
        MailFolderCreateTool: buildMailFolderCreateTool({ db }),
        MailFolderRenameTool: buildMailFolderRenameTool({ db }),
        MailFolderDeleteTool: buildMailFolderDeleteTool({ db }),
      },
    };
  },
};

export default plugin;