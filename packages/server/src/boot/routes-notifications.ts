// Notification routes — the bell in the web/desktop/mobile client.
//
// Mounted behind the tenant middleware, so req.ctx always carries the
// tenant and user; every query is scoped by both.

import type { Express, Request, Response } from "express";
import {
  listNotifications,
  markRead,
} from "../core/notifications-store.js";
import { pollerStatus } from "../core/projecthub-poller.js";

export function mountNotificationsRoutes(app: Express): void {
  // GET /api/notifications?limit=&before=&unreadOnly=
  app.get("/api/notifications", (req: Request, res: Response) => {
    const ctx = req.ctx;
    if (!ctx) {
      res.status(401).json({ error: "no_tenant_context" });
      return;
    }
    const q = req.query ?? {};
    const limit = q.limit ? Number(q.limit) : undefined;
    const before = q.before ? Number(q.before) : undefined;
    const unreadOnly = q.unreadOnly === "1" || q.unreadOnly === "true";

    try {
      const { items, unread } = listNotifications(ctx.tenant.tenantId, ctx.userId, {
        limit,
        before,
        unreadOnly,
      });
      res.json({ notifications: items, unread });
    } catch (err) {
      res.status(500).json({
        error: "list_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // GET /api/notifications/poller — has the first baseline sweep run?
  // `cursors` counts (tenant,user) pairs already baselined; once it
  // matches the number of configured users, later sweeps can notify.
  app.get("/api/notifications/poller", (req: Request, res: Response) => {
    if (!req.ctx) {
      res.status(401).json({ error: "no_tenant_context" });
      return;
    }
    try {
      const s = pollerStatus();
      res.json({
        ...s,
        // Only this tenant's users, so the answer stays meaningful when
        // several tenants run pollers at once.
        users: s.users.filter((u) => u.startsWith(`${req.ctx!.tenant.tenantId}/`)),
      });
    } catch (err) {
      res.status(500).json({
        error: "status_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // POST /api/notifications/read  { ids?: string[] }  (no ids = all)
  app.post("/api/notifications/read", (req: Request, res: Response) => {
    const ctx = req.ctx;
    if (!ctx) {
      res.status(401).json({ error: "no_tenant_context" });
      return;
    }
    const raw = (req.body as { ids?: unknown }).ids;
    const ids = Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string")
      : undefined;
    try {
      const changed = markRead(ctx.tenant.tenantId, ctx.userId, ids);
      res.json({ ok: true, changed });
    } catch (err) {
      res.status(500).json({
        error: "mark_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
