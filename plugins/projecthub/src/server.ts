import type { PluginServerModule, PluginContext } from "@tianshu-ai/plugin-sdk";
import type { DriverConfig, TrackerDriver } from "./types.js";
import { createDriver } from "./drivers/index.js";
import { makeListIssuesTool } from "./tools/list-issues.js";
import { makeGetIssueTool } from "./tools/get-issue.js";
import { makeCreateIssueTool } from "./tools/create-issue.js";
import { makeUpdateIssueTool } from "./tools/update-issue.js";
import { makeUpdateMetaTool } from "./tools/update-meta.js";
import { makeListProjectsTool } from "./tools/list-projects.js";
import { makeGetProjectTool } from "./tools/get-project.js";
import { makeCreateProjectTool } from "./tools/create-project.js";
import { makeUpdateProjectTool } from "./tools/update-project.js";

const PREF_KEY = "projecthub.connection";

/** Read per-user connection config from user_preferences, fallback to tenant pluginConfig. */
function readConfig(ctx: PluginContext, userId?: string): TrackerDriver | null {
  // Tenant level: server info only (driver + baseUrl)
  const raw = (ctx.pluginConfig ?? {}) as Record<string, unknown>;
  const driver = (raw.driver as string) || "redmine";
  const baseUrl = raw.baseUrl as string | undefined;

  if (!baseUrl) return null;

  // User level: apiKey + defaultProject (required, no tenant fallback)
  let apiKey: string | undefined;
  let defaultProject: string | undefined;
  if (userId) {
    try {
      const row = ctx.db.prepare(
        "SELECT value FROM user_preferences WHERE user_id = ? AND key = ?"
      ).get(userId, PREF_KEY) as { value: string } | undefined;
      if (row?.value) {
        const u = JSON.parse(row.value) as Record<string, string>;
        apiKey = u.apiKey;
        defaultProject = u.defaultProject;
      }
    } catch { /* no user config */ }
  }

  if (!apiKey) return null;
  return createDriver({ driver, baseUrl, apiKey, defaultProject });
}

/** Get userId from express request (set by host auth middleware). */
function userIdFromReq(req: any): string | undefined {
  return req.ctx?.userId ?? req.rctx?.userId;
}

const plugin: PluginServerModule = {
  activate(ctx) {
    // getDrv now accepts optional userId for per-user config
    const getDrv = (userId?: string) => readConfig(ctx, userId);

    const notify = () => ctx.broadcast("projecthub:changed", {});

    // Human-facing notification for the bell menu. Best-effort: the
    // plugin must still work when the capability is absent (older hosts).
    const notifyUser = (
      userId: string | undefined,
      title: string,
      body?: string,
      refId?: string,
    ) => {
      if (!userId) return;
      try {
        ctx.capabilities
          .get<import("@tianshu-ai/plugin-sdk").NotificationsCapability>(
            "host.notifications",
          )
          ?.notify({
            userId,
            kind: "issue_changed",
            title,
            body,
            targetTab: "projects",
            source: "projecthub",
            refId,
          });
      } catch {
        /* advisory */
      }
    };

    return {
      tools: {
        ListIssuesTool: makeListIssuesTool(getDrv),
        GetIssueTool: makeGetIssueTool(getDrv),
        CreateIssueTool: makeCreateIssueTool(getDrv, notify, notifyUser),
        UpdateIssueTool: makeUpdateIssueTool(getDrv, notify, notifyUser),
        UpdateMetaTool: makeUpdateMetaTool(getDrv),
        ListProjectsTool: makeListProjectsTool(getDrv),
        GetProjectTool: makeGetProjectTool(getDrv),
        CreateProjectTool: makeCreateProjectTool(getDrv, notify),
        UpdateProjectTool: makeUpdateProjectTool(getDrv, notify),
      },
      routes: {
        // ── User connection config ──────────────────────────────
        getConnection: async (req: any, res: any) => {
          const userId = userIdFromReq(req);
          if (!userId) return res.status(401).json({ error: "auth required" });
          try {
            const row = ctx.db.prepare<[string, string], { value: string }>(
              "SELECT value FROM user_preferences WHERE user_id = ? AND key = ?"
            ).get(userId, PREF_KEY);
            if (!row?.value) return res.json({ configured: false });
            const conn = JSON.parse(row.value) as Record<string, string>;
            // Never return the full apiKey to the client
            res.json({
              configured: true,
              driver: conn.driver || "redmine",
              baseUrl: conn.baseUrl || "",
              apiKeySet: !!conn.apiKey,
              defaultProject: conn.defaultProject || "",
            });
          } catch (err: any) {
            res.status(500).json({ error: err.message });
          }
        },

        saveConnection: async (req: any, res: any) => {
          const userId = userIdFromReq(req);
          if (!userId) return res.status(401).json({ error: "auth required" });
          const body = req.body ?? {};
          // Start from what is already stored. Building the object from the
          // request alone meant that saving "just the key" from the panel
          // wiped driver and baseUrl, because the panel only sends apiKey —
          // the connection then failed as if nothing had been configured.
          let conn: Record<string, string> = {};
          try {
            const prev = ctx.db
              .prepare<[string, string], { value: string }>(
                "SELECT value FROM user_preferences WHERE user_id = ? AND key = ?",
              )
              .get(userId, PREF_KEY);
            if (prev?.value) conn = JSON.parse(prev.value) as Record<string, string>;
          } catch {
            /* corrupt row: fall back to the request payload alone */
          }
          if (body.driver) conn.driver = String(body.driver);
          if (body.baseUrl) conn.baseUrl = String(body.baseUrl);
          if (body.apiKey) conn.apiKey = String(body.apiKey);
          if (body.defaultProject) conn.defaultProject = String(body.defaultProject);

          try {
            ctx.db.prepare(
              "INSERT OR REPLACE INTO user_preferences (user_id, key, value) VALUES (?, ?, ?)"
            ).run(userId, PREF_KEY, JSON.stringify(conn));

            // Test the connection
            const drv = readConfig(ctx, userId);
            if (!drv) return res.json({ ok: false, error: "Invalid config — could not create driver" });
            try {
              await drv.listProjects({ limit: 1 });
              res.json({ ok: true });
            } catch (err: any) {
              res.json({ ok: false, error: `Connection test failed: ${err.message}` });
            }
          } catch (err: any) {
            res.status(500).json({ error: err.message });
          }
        },

        deleteConnection: async (req: any, res: any) => {
          const userId = userIdFromReq(req);
          if (!userId) return res.status(401).json({ error: "auth required" });
          try {
            ctx.db.prepare(
              "DELETE FROM user_preferences WHERE user_id = ? AND key = ?"
            ).run(userId, PREF_KEY);
            res.json({ ok: true });
          } catch (err: any) {
            res.status(500).json({ error: err.message });
          }
        },

        // ── Existing routes (now user-aware) ────────────────────
        listProjects: async (req: any, res: any) => {
          const drv = getDrv(userIdFromReq(req));
          if (!drv) return res.json({ error: "projecthub not configured" });
          try {
            const { projects, total } = await drv.listProjects({ limit: 100 });
            res.json({ projects, total });
          } catch (err: any) {
            res.json({ error: err.message ?? String(err) });
          }
        },
        getProject: async (req: any, res: any) => {
          const drv = getDrv(userIdFromReq(req));
          if (!drv) return res.json({ error: "projecthub not configured" });
          const id = req.params?.id ?? req.path.split("/").pop();
          if (!id) return res.status(400).json({ error: "project id required" });
          try {
            const project = await drv.getProject(id);
            res.json({ project });
          } catch (err: any) {
            res.json({ error: err.message ?? String(err) });
          }
        },
        listIssues: async (req: any, res: any) => {
          const drv = getDrv(userIdFromReq(req));
          if (!drv) return res.json({ error: "projecthub not configured" });
          const q = req.query ?? {};
          try {
            const { issues, total } = await drv.listIssues({
              projectId: q.projectId || undefined,
              status: q.status || "open",
              // "me" resolves to the calling user's id inside the driver.
              assignee: q.assignee || undefined,
              limit: q.limit ? Number(q.limit) : 100,
            });
            res.json({ issues, total });
          } catch (err: any) {
            res.json({ error: err.message ?? String(err) });
          }
        },
        getIssue: async (req: any, res: any) => {
          const drv = getDrv(userIdFromReq(req));
          if (!drv) return res.json({ error: "projecthub not configured" });
          const id = req.params?.id ?? req.path.split("/").pop();
          if (!id) return res.status(400).json({ error: "issue id required" });
          try {
            const issue = await drv.getIssue(id, ["journals", "children"]);
            res.json({ issue });
          } catch (err: any) {
            res.json({ error: err.message ?? String(err) });
          }
        },
      },
    };
  },
};

export default plugin;
