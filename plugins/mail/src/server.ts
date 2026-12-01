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

/** Turn transport errors into something a user can act on. */
function friendlyError(raw: string): string {
  if (/REQCODE/i.test(raw)) {
    return "该邮箱要求使用「客户端授权码」登录，不是邮箱登录密码。请在邮箱网页端设置中生成授权码后重试。";
  }
  if (/AUTHENTICATIONFAILED|Login failed|Invalid credentials|535/i.test(raw)) {
    return "账号或授权码不正确。若是 163 / QQ 等邮箱，请确认填的是客户端授权码而不是登录密码。";
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(raw)) {
    return "无法解析服务器地址，请检查 IMAP / SMTP 主机名。";
  }
  if (/ETIMEDOUT|timeout/i.test(raw)) {
    return "连接超时，请检查端口（IMAP 通常 993，SMTP 465）。";
  }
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
        res.json({ ok: false, stage: "imap", error: friendlyError(raw), raw });
        return;
      }
      if (account.smtpHost) {
        const smtp = await verifySmtp(account);
        if (!smtp.ok) {
          const raw = smtp.error ?? "unknown";
          res.json({ ok: false, stage: "smtp", error: friendlyError(raw), raw });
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
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
        const rows = await imapList(account, {
          folder: typeof req.query.folder === "string" ? req.query.folder : undefined,
          limit: Number(req.query.limit) || undefined,
          unreadOnly: req.query.unread === "1",
        });
        res.json({ messages: rows });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
        res.status(502).json({ error: "imap_failed", message: friendlyError(raw) });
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
          message: friendlyError(result.error ?? "unknown"),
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
        moveMessage: moveMessageRoute,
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