// Headless agent loop for the workboard worker pool, built on
// pi-agent-core's `AgentHarness`.
//
// Why AgentHarness instead of the lower-level runAgentLoop?
//   * harness drives auto-compact, tool gating, session-tree
//     persistence, and steer/follow-up queues for free;
//   * we already implement `SessionStorage` against SQLite so the
//     transcript lives in the same `messages` table as user chat;
//   * sharing harness with the chat handler means tianshu only has
//     one agent runtime.
//
// The headless wrapper here adds:
//   * a worker session created on entry, archived on exit;
//   * three-layer timeouts (first-response / idle / max-run) on
//     top of harness's per-turn semantics;
//   * a `task_complete` capture path so the LLM's terminal call
//     resolves the loop with status='done' + summary + files.
//
// Plugin authors don't see any of this; their tools come from the
// regular plugin registry, run through `agent-tool-adapter`, and
// land in the harness as the same AgentTool[] the chat handler
// uses.

import {
  AgentHarness,
  type HarnessEvent,
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from "./pi-compat/index.js";
import type { TenantContext } from "../core/index.js";
import {
  buildModel,
  buildModels,
  findModel,
  getDefaultModel,
  resolveApiKey,
} from "../core/index.js";
import { buildToolset } from "../tools/index.js";
import { dumpSystemPrompt } from "./dump-system-prompt.js";
import { requireHomeDir } from "./require-home-dir.js";
import {
  filterSkillsForTenant,
  type LoadedSkill,
} from "../core/plugins/skills.js";
import {
  defaultSystemPrompt,
  formatOutputLanguageLine,
  formatAvailableSkillsBlock,
  formatAvailableToolGroupsBlock,
  formatExecutionBiasBlock,
  formatPluginPromptFragments,
  formatRuntimeContextBlock,
  formatWorkerAgentContextBlock,
  substituteUserIdPlaceholders,
  tryAutoCompact,
  buildMidTurnCompactor,
} from "./handler.js";
import { loadTenantSkills } from "../core/tenant-skills.js";
import { loadWorkerExecutionBiasOverride } from "../core/worker-agents-fs.js";
import type { PluginRegistry } from "../core/plugins/registry.js";
import { adaptToolset } from "./agent-tool-adapter.js";
import { ToolLoopDetector } from "./tool-loop-detector.js";
import { repairStaleLaneOperations } from "./repair-lane-state.js";
import { buildHostTools, getCompactRef, getActivateRef } from "./host-tools.js";
import { SqliteSessionRepo } from "./sqlite-session-repo.js";
import { matchesAny } from "../core/glob-match.js";

import { createLogger } from "../setup/logger.js";

const log = createLogger("agent-loop");


export interface AgentLoopRequest {
  ctx: TenantContext;
  /** Owner of the worker session. */
  userId: string;
  /** Initial user message. */
  initialUserMessage: string;
  /** Optional system-prompt override. */
  systemPrompt?: string;
  /** Optional model override. */
  modelId?: string;
  /** Allow-list of tool names. `null` / undefined = all available. */
  toolsAllow?: string[] | null;
  /**
   * How the tool list is decided.
   *
   *   "auto" (default) — the decision model may narrow plugin tools by
   *       task objective. Good for the main chat, where the toolset is
   *       large and mostly irrelevant per turn.
   *   "explicit" — `toolsAllow` is the whole truth; the decision model is
   *       not consulted. Use for dedicated background workers whose job is
   *       fixed: a wiki pass that reads and writes wiki pages should not
   *       lose its tools because a classifier returned an empty group.
   *
   * Declared at the call site rather than inferred from the role name, so
   * the intent is visible where it matters and no string prefix carries
   * hidden meaning.
   */
  toolScope?: "auto" | "explicit";
  /** Deny-list applied AFTER `toolsAllow`; see `AgentLoopRunnerRequest`. */
  toolsDeny?: string[] | null;
  /** Allow-list of skill names. */
  skillsAllow?: string[] | null;
  /** Friendly title for the worker session row. */
  sessionTitle?: string | null;
  /** Worker role to stamp on the session row. */
  workerRole?: string | null;
  /** Worker filesystem slug (matches `_tenant/config/workers/<slug>/`).
   *  Forwarded to `agentScope.slug` so `tenant_config_write` can
   *  scope writes to this worker's own bundle. */
  workerSlug?: string | null;
  /** Parent (user) session id. */
  parentSessionId?: string | null;
  /** Workboard task id when this run is driven by a task. Plumbed
   *  through to `AgentToolContext.taskId` so per-task tools (most
   *  importantly the microsandbox `exec` route) can scope their
   *  resources to the task lifecycle. */
  taskId?: string | null;
  /** Project slug the task belongs to. Plumbed through to
   *  `AgentToolContext.projectSlug` so tools that stage result
   *  files on disk (e.g. openshell `sync_down`) can default to
   *  the project tree without the agent passing it. */
  projectSlug?: string | null;
  /** Task title at run start. Plumbed through to
   *  `AgentToolContext.taskTitle`. User-supplied text — plugins
   *  MUST slugify before routing it into a filesystem path. */
  taskTitle?: string | null;
  /** Plugin registry for tool/skill discovery. */
  pluginRegistry?: PluginRegistry;
  /** Tenant root dir on the host. */
  homeDir?: string;
  /** Soft per-call timeout caps. 0 disables a layer. */
  timeouts?: {
    firstResponseMs?: number;
    idleMs?: number;
    maxRunMs?: number;
  };
  /** External abort signal. */
  signal?: AbortSignal;
  /** Fires once after the worker session row has been inserted. */
  onSessionStart?: (sessionId: string) => void;
  /** Fires on each transient LLM-call retry (before backoff). Lets a
   *  caller surface retries in a worker/task UI. Always also logged. */
  onModelRetry?: (notice: import("../core/model-retry.js").RetryNotice) => void;
  /**
   * Resume an existing worker session instead of creating a fresh
   * one. When set, `initialUserMessage` is treated as a follow-up
   * prompt within the existing transcript.
   */
  resumeSessionId?: string;
  /**
   * Optional callback to drain pending followup messages for this
   * worker session. Called after each `waitForIdle` cycle. If it
   * returns a non-empty string, the agent loop injects it as a new
   * user prompt and runs another cycle. Used by the supervision
   * system to let the parent agent send followup messages to
   * running workers via `task_send_followup`.
   */

}

export interface AgentLoopResult {
  status: "done" | "stalled" | "aborted" | "error";
  summary: string;
  files: string[];
  sessionId: string;
  turns: number;
  reason:
    | "task_complete"
    | "no_completion"
    | "first_response_timeout"
    | "idle_timeout"
    | "max_run_timeout"
    | "aborted"
    | "stream_error"
    | "exception";
}

const TASK_COMPLETE_TOOL = "task_complete";
const DEFAULT_FIRST_RESPONSE_MS = 300_000;
const DEFAULT_IDLE_MS = 600_000;
const DEFAULT_MAX_RUN_MS = 1_800_000;
// Note: no turn cap. The harness has three time-based watchdogs
// (first-response / idle / max-run) which are sufficient for runaway
// detection. A turn cap was inherited from the pre-N+6.4 worker and
// caused legitimate multi-step browser tasks to stall mid-flight.
// If we ever observe a model burning turns without burning time
// (tool-call thrashing without latency), revisit — but that's
// hypothetical, and the chat handler doesn't impose one either, so
// the worker shouldn't either.

export async function runAgentLoop(
  req: AgentLoopRequest,
): Promise<AgentLoopResult> {
  const {
    ctx,
    userId,
    initialUserMessage,
    pluginRegistry,
    homeDir,
    signal: externalSignal,
  } = req;

  // pi 0.85: every harness/lane/session/repo method requires a
  // `Context`. We build it early so the session repo can consume
  // it in open/create below. Cancellation follows the caller's
  // externalSignal; a stricter innerCtl-scoped context is derived
  // downstream once the loop's abort controller exists.
  let piContext: Context = externalSignal
    ? withAbortSignal(externalSignal, BACKGROUND_CONTEXT)
    : BACKGROUND_CONTEXT;

  const repo = new SqliteSessionRepo(ctx);
  // Resume vs. fresh:
  //   - When the caller (e.g. workboard's retry path) passes
  //     `resumeSessionId` AND that session still exists in this
  //     tenant's DB, we open it. The LLM sees the prior turns
  //     as context and `initialUserMessage` is appended as a
  //     follow-up prompt — think "continue from where we left
  //     off".
  //   - Otherwise (fresh task, or stale id) we create a brand
  //     new session row.
  // We catch errors from `open` rather than letting them throw,
  // so a stale id doesn't kill the run — we silently fall back
  // to fresh and log a warning.
  let session: Awaited<ReturnType<typeof repo.create>> | null = null;
  let resumed = false;
  if (req.resumeSessionId) {
    try {
      // `repo.open` only consumes metadata.id internally (see
      // SqliteSessionRepo.open). The other fields are required by
      // the type but ignored at runtime; we pass plausible values
      // sourced from the request so we don't accidentally load a
      // session belonging to another tenant.
      session = await repo.open(
        {
          id: req.resumeSessionId,
          createdAt: 0,
          storageVersion: 1,
          tenantId: ctx.tenantId,
          userId,
          kind: "worker",
          workerRole: req.workerRole ?? null,
          parentSessionId: req.parentSessionId ?? undefined,
          title: req.sessionTitle ?? null,
        },
        piContext,
      );
      resumed = true;
    } catch (err) {
      // eslint-disable-next-line no-console
      log.warn(
        `[agent-loop] resumeSessionId=${req.resumeSessionId} not found; creating fresh session`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  if (!session) {
    session = await repo.create(
      {
        userId,
        kind: "worker",
        workerRole: req.workerRole ?? null,
        parentSessionId: req.parentSessionId ?? undefined,
        title: req.sessionTitle ?? null,
      },
      piContext,
    );
  }
  const sessionMeta = session.metadata;
  // Notify caller of the freshly-created session row so callers
  // (e.g. the workboard plugin) can link long-running tasks to
  // their session id before the LLM loop runs. We swallow errors
  // because a misbehaving callback shouldn't abort the run.
  if (req.onSessionStart) {
    try {
      req.onSessionStart(sessionMeta.id);
    } catch (err) {
      // eslint-disable-next-line no-console
      log.warn("onSessionStart callback threw", err);
    }
  }

  // Resolve model.
  const modelInfo =
    (req.modelId ? findModel(ctx.config, req.modelId) : undefined) ??
    getDefaultModel(ctx.config);
  if (!modelInfo) {
    return {
      status: "error",
      summary: "no model configured",
      files: [],
      sessionId: sessionMeta.id,
      turns: 0,
      reason: "exception",
    };
  }
  const piModel = buildModel(modelInfo);
  const apiKey = resolveApiKey(modelInfo);

  // Tools + skills, narrowed by per-agent allow-lists then by an
  // optional deny-list. The deny-list is for cases where the host
  // wants to forbid certain tools regardless of what the agent's
  // allow-list says — worker pools use it to scrub e.g. task_create
  // out of an LLM worker so it can't accidentally manage other
  // tasks while running its own.
  //
  // Refresh stale dynamic toolsets (Playwright MCP, user MCP
  // servers) before snapshotting them. Without this, a worker
  // session that starts before the plugin's initial refresh
  // succeeds (sidecar still booting, or sandbox just reset)
  // sees an empty MCP tool list for the entire run — the chat
  // handler refreshes per turn but workers don't, so they were
  // simply never seeing browser_* tools.
  if (pluginRegistry) {
    try {
      await pluginRegistry.refreshStaleToolsets(ctx.tenantId, 1500);
    } catch (err) {
      // refreshStaleToolsets swallows per-toolset errors itself;
      // an outer throw is unexpected but shouldn't block the run.
      log.warn(
        `[agent-loop] refreshStaleToolsets failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  const allPluginTools = pluginRegistry?.toolsForTenant(ctx.tenantId, { userId, db: ctx.db }) ?? [];
  // Measure, do not infer. A worker that reports an empty toolset is
  // indistinguishable from a plugin that contributed nothing, and the two
  // need different fixes.
  console.error(
    `[worker-tools] tenant=${ctx.tenantId} role=${req.workerRole ?? "-"} registry=${pluginRegistry ? "yes" : "no"} available=${allPluginTools.length} [${[...new Set(allPluginTools.map((t) => t.pluginId))].join(",")}]`,
  );
  const allowList = req.toolsAllow ?? null;
  const denyList = req.toolsDeny ?? null;
  let pluginTools = allPluginTools.filter(({ pluginId, tool }) => {
    const name = tool.schema.name;
    // Allow/deny supports both individual tool names AND plugin group
    // ids (e.g. "web-search" matches all tools from that plugin).
    if (allowList && !matchesAny(name, allowList) && !allowList.includes(pluginId)) return false;
    if (denyList && (matchesAny(name, denyList) || denyList.includes(pluginId))) return false;
    return true;
  });

  console.error(
    `[worker-tools] tenant=${ctx.tenantId} role=${req.workerRole ?? "-"} after-allow=${pluginTools.length} [${pluginTools.map((t) => t.tool.schema.name).join(",")}]`,
  );

  // A worker that declared its tools explicitly keeps them, whatever the
  // classifier decided afterwards. The classifier runs on the task text and
  // answers "which groups does this look like it needs" — a question that has
  // no bearing on a worker whose caller already named the tools. It answered
  // "0 groups" for the wiki entity pass and stripped wiki_read and
  // wiki_write_page from a run whose entire purpose was to call them.
  // ── Clef tool group pre-filtering for workers ──────────────
  // Same two-phase approach as handler.ts but simpler: no history
  // depth (workers run a single task), use task objective as state.
  // Workers don't need the full workboard (they don't create/manage
  // tasks). But they MUST keep task_complete to report completion.
  const ALWAYS_ON_PLUGINS = new Set(["core", "_host", "maintenance", "files", "reverse-mcp"]);
  const ALWAYS_ON_TOOLS = new Set(["task_complete"]);
  {
    const decisionBlock = (ctx.config as any)?.plugins?.decision as Record<string, unknown> | undefined;
    const dCfg = (decisionBlock?.config as Record<string, unknown>) ?? decisionBlock;
    if (dCfg && decisionBlock?.enabled !== false && req.toolScope !== "explicit") {
      const endpoint = (dCfg.endpoint as string) || "http://127.0.0.1:8710/v1/systemone";
      const modelName = (dCfg.model as string) || "clef-flash";
      const callDecision = async (state: string, questions: Record<string, unknown>) => {
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const r = await fetch(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ model: modelName, state, questions }),
              signal: AbortSignal.timeout(15000),
            });
            if (r.ok) return await r.json() as Record<string, any>;
          } catch { /* retry */ }
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000));
        }
        return null;
      };

      const PLUGIN_DESCRIPTIONS: Record<string, string> = {
        board: "看板 — 交互式可视化面板，图表渲染，数据展示",
        datasource: "数据库 — SQL/Cypher 查询，数据源连接，Schema 检查",
        "web-search": "网页搜索 — 搜索互联网获取实时信息，抓取网页内容",
        messenger: "消息通讯 — 发消息给联系人，管理通讯录，agent 间通讯",
        openshell: "Shell 终端 — 在连接的桌面/服务器执行命令行，文件同步",
        microsandbox: "安全沙箱 — 隔离环境执行代码，浏览器自动化",
        cron: "定时任务 — 创建/管理定时和一次性自动化任务",
        wiki: "知识库 — 读写搜索 wiki 页面，日记条目，知识库扫描",
        projecthub: "项目管理 — 列出/创建/更新项目和 Issue",
        decision: "决策模型 — 调用快速分类、路由、结构化判断工具",
      };
      const filterable = [...new Set(
        pluginTools.map(t => t.pluginId).filter(id => !ALWAYS_ON_PLUGINS.has(id))
      )];
      if (filterable.length > 0) {
        try {
          const stateText = req.initialUserMessage.slice(0, 2000);
          const maxGroups = Math.min(filterable.length, 5);
          const countCriteria: Record<string, string> = {
            "0": "不需要插件工具（简单问答、基于上下文回答）",
          };
          for (let i = 1; i <= maxGroups; i++) countCriteria[String(i)] = `需要 ${i} 组工具`;

          const phase1 = await callDecision(stateText, {
            tool_count: {
              type: "choice",
              instructions: `判断处理这个任务需要几组插件工具。可用的工具组：${filterable.join("、")}。`,
              criteria: countCriteria,
            },
          });
          const countAnswer = phase1?.answers?.tool_count as { choice: string; confidence: number } | undefined;
          const neededCount = parseInt(countAnswer?.choice ?? "0", 10);
          log.info(`[decision:worker] phase1: tools=${neededCount}(${countAnswer?.confidence?.toFixed(3) ?? "?"}) ms=${phase1?._latencyMs ?? "?"}`);

          if (neededCount > 0) {
            const groupCriteria: Record<string, string> = { none: "不需要插件工具" };
            for (const id of filterable) groupCriteria[id] = PLUGIN_DESCRIPTIONS[id] ?? id;
            const phase2 = await callDecision(stateText, {
              tool_group: { type: "choice", instructions: "根据任务内容，选择最相关的工具组。", criteria: groupCriteria },
            });
            const groupAnswer = phase2?.answers?.tool_group as { choice: string; confidence: number; probabilities?: Record<string, number> } | undefined;
            if (groupAnswer) {
              const ranked = Object.entries(groupAnswer.probabilities ?? {})
                .filter(([k]) => k !== "none")
                .sort(([, a], [, b]) => b - a)
                .slice(0, neededCount)
                .map(([id, prob]) => ({ id, confidence: prob }));
              if (ranked.length === 0 && groupAnswer.choice !== "none") {
                ranked.push({ id: groupAnswer.choice, confidence: groupAnswer.confidence });
              }
              if (ranked.length > 0) {
                const selected = new Set(ranked.map(r => r.id));
                pluginTools = pluginTools.filter(t => ALWAYS_ON_PLUGINS.has(t.pluginId) || ALWAYS_ON_TOOLS.has(t.tool.schema.name) || selected.has(t.pluginId));
                log.info(`[decision:worker] phase2: groups=[${ranked.map(g => `${g.id}:${g.confidence.toFixed(3)}`).join(",")}] total_tools=${pluginTools.length} ms=${phase2?._latencyMs ?? "?"}`);
              }
            }
          } else if (countAnswer && neededCount === 0) {
            const known = new Set(filterable);
            pluginTools = pluginTools.filter(t => ALWAYS_ON_PLUGINS.has(t.pluginId) || ALWAYS_ON_TOOLS.has(t.tool.schema.name) || !known.has(t.pluginId));
            log.info(`[decision:worker] no tool groups needed, filtered to ${pluginTools.length} tools`);
          }
        } catch (err) {
          log.info(`[decision:worker] filtering failed, keeping all tools: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // Restore after classification, not before: the classifier's own filter
  // runs inside the block above and strips every non-always-on plugin, so a
  // restore placed earlier is undone a few lines later. A concrete allow-list
  // is a declaration — the worker's caller decided what it may use, and a
  // classifier answering "no tool groups needed" is not a reason to take them
  // away. toolScope was the intended signal but does not survive workboard's
  // request rebuild; the allow-list does.
  if (allowList && allowList.length > 0 && !allowList.some((n) => n.includes("*"))) {
    const wanted = new Set(allowList);
    const present = new Set(pluginTools.map((t) => t.tool.schema.name));
    const restored = allPluginTools.filter(
      (t) => wanted.has(t.tool.schema.name) && !present.has(t.tool.schema.name),
    );
    if (restored.length > 0) {
      pluginTools = [...pluginTools, ...restored];
      console.error(
        `[worker-tools] restored ${restored.length} tool(s) after classifier: ${restored
          .map((t) => t.tool.schema.name)
          .join(",")}`,
      );
    }
  }

  // Worker-scoped tenant skills: shared `_tenant/config/skills/`
  // plus the per-worker layer at
  // `_tenant/config/workers/<slug>/skills/`. We prefer `req.workerSlug`
  // when present (matches the on-disk directory exactly); the
  // workerKind fallback is for legacy callers that don't yet
  // forward the slug.
  const tenantWorkerScope = req.workerRole
    ? {
        kind: "worker" as const,
        workerKind: req.workerRole,
        slug: req.workerSlug ?? undefined,
      }
    : { kind: "worker" as const, workerKind: "" };
  const allSkills: LoadedSkill[] = [
    // mirrored = host + plugin skills, all carrying
    // tenant-config:/// paths the worker's tenant_config_read can
    // open. See registry.mirroredSkillsForTenant.
    ...(pluginRegistry?.mirroredSkillsForTenant(ctx.tenantId) ?? []),
    ...loadTenantSkills({
      tenantId: ctx.tenantId,
      scope: tenantWorkerScope,
      onFailure: (f) =>
        log.warn(
          `[tenant-skills:${f.scope}] ${f.filePath}: ${f.reason}`,
        ),
    }),
  ];
  const declaredToolNames = new Set(
    pluginTools.map(({ tool }) => tool.schema.name),
  );
  const hostCaps = pluginRegistry?.hostCapabilities(ctx.tenantId) ?? {
    get: () => undefined,
    has: () => false,
  };
  // skillsAllow scopes only host + plugin skills (the kind that
  // appear in `host.skillCatalog`, which is what the worker-agent
  // ChipPicker is built from). Tenant skills don't participate in
  // that catalog — they're discovered live from
  // `_tenant/config/.../skills/` every turn. Letting allowlist
  // filtering see them would silently hide every newly-dropped
  // tenant skill until the user re-saves the worker_agent row,
  // which is exactly the bug Yu hit (test-shared / test-llm gone
  // from the worker's <available_skills>). So: tenant skills pass
  // through unconditionally; if a user wants to hide one from a
  // worker, they remove the skill directory.
  const skillsAllowed = req.skillsAllow ? new Set(req.skillsAllow) : null;
  const skills = filterSkillsForTenant(allSkills, {
    hasTool: (n) => declaredToolNames.has(n),
    hasCapability: (n) => hostCaps.has(n as never),
    agentScope: "worker",
  }).filter((s) => {
    if (!skillsAllowed) return true;
    if (s.source.pluginId.startsWith("tenant-")) return true;
    return skillsAllowed.has(s.name);
  });
  // Create the inner abort controller before the toolset so we
  // can pipe its signal into AgentToolContext. The signal lets
  // long-running tools (microsandbox `exec`, MCP fetches) bail
  // out the moment a watchdog timeout / external `task_abort`
  // fires, instead of waiting for their own internal timeout.
  // Without this, an aborted run still has to wait for the
  // current tool call to drain, and the worker session shows
  // 'busy' for up to that tool's timeout budget.
  const innerCtl = new AbortController();
  const onExternalAbort = () => innerCtl.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  // Tighten the context to the loop's inner abort controller now
  // that it exists. innerCtl fires on both externalSignal aborts
  // (via the listener above) and on internal timeouts/turn caps.
  piContext = withAbortSignal(innerCtl.signal, BACKGROUND_CONTEXT);
  const workerCompactionSettings = {
    enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, triggerPercent: 80,
    ...(ctx.config.models?.compaction ?? {}),
  };
  const workerHostTools = buildHostTools({
    contextWindow: modelInfo.contextWindow,
    compactionSettings: workerCompactionSettings,
    config: ctx.config,
    userHomeDir: ctx.userHomeDir(userId),
    signal: externalSignal,
  });
  const toolset = await buildToolset({
    pluginTools,
    hostTools: workerHostTools,
    // A worker that declared its tool list should not have to unlock those
    // tools through activate_tools: the on-demand groups are built from the
    // filtered list, so the group it needs does not exist until it has
    // already been loaded.
    ...(req.toolScope === "explicit" && req.toolsAllow
      ? { eagerLoad: { allowNames: new Set(req.toolsAllow) } }
      : {}),
    toolContext: {
      tenantId: ctx.tenantId,
      userId,
      capabilities: hostCaps,
      userHomeDir: ctx.userHomeDir(userId),
      tenantHomeDir: requireHomeDir(homeDir, ctx, "runAgentLoop"),
      // Worker scope. `workerRole` is the worker_agent kind id
      // (e.g. "llm"); `workerSlug` is the fs directory name. Drives
      // `tenant_config_write` boundary so a worker can write under
      // its own `workers/<slug>/skills/` (and read everything).
      agentScope: req.workerRole
        ? {
            kind: "worker",
            workerKind: req.workerRole,
            slug: req.workerSlug ?? undefined,
          }
        : { kind: "main" },
      log: {
        info: (msg, meta) => log.info(`${msg}`, meta ?? ""),
        warn: (msg, meta) => log.warn(`${msg}`, meta ?? ""),
        error: (msg, meta) =>
          log.error(`${msg}`, meta ?? ""),
      },
      // Worker session id — currently no worker tool needs this,
      // but future plugins (e.g. a sub-task spawner) will, and
      // it costs nothing to plumb through.
      sessionId: sessionMeta.id,
      // Optional task binding: lets per-task tools (microsandbox
      // `exec`) scope resources to the task lifecycle.
      taskId: req.taskId ?? undefined,
      // Workboard plumbing: project + title travel alongside
      // taskId so plugins that stage files on disk can default
      // their destinations to the project tree. Null/empty
      // strings normalised to undefined so consumers can use
      // simple truthy checks.
      projectSlug: req.projectSlug || undefined,
      taskTitle: req.taskTitle || undefined,
      // Cancellation signal piped from the agent loop's inner
      // abort controller. Tools that do long-running work
      // (microsandbox `exec`, MCP) read this and bail when the
      // run is aborted from the outside (`task_abort`, watchdog
      // timeout, idle timeout).
      signal: innerCtl.signal,
    },
  });
  const adapted = adaptToolset(toolset);

  // Bind compact_context deferred ref after harness creation (below).
  // Workers get the same fundamental compaction ability as the main chat.

  // Plugin-contributed system prompt fragments (ADR-0006). Workers
  // need these for the same reason main does: when a plugin ships a
  // tool, the rules for using that tool live in the plugin manifest.
  // Without this block, every worker re-derives "don't run a foreground
  // server in exec", "call read_file before edit_file", etc., from its
  // SOUL prompt — versions drift, and any plugin-update prompt fix
  // misses workers entirely.
  //
  // ADR-0006 originally only wired the chat handler; the worker path
  // here was deferred to a follow-up. ADR-0007 PR-B closes that gap.
  // Filtering by `scope` (`main` | `worker` | `all`) is owned by the
  // registry; this site asks for fragments and renders whatever it
  // gets back. Workers can request a subset ("worker" only) once
  // ADR-0006's `scope` field ships in PR-C; until then we render
  // every contributed fragment, which matches main's behaviour.
  const pluginFragments =
    pluginRegistry?.systemPromptFragmentsForTenant(ctx.tenantId) ?? [];
  const fragmentBlock = formatPluginPromptFragments(pluginFragments);

  // Two paths into the worker system prompt:
  //   * `req.systemPrompt` set — the worker_agent table provided a
  //     kind-specific SOUL-style prompt. Stitch:
  //         <SOUL>
  //         <plugin guidance fragments>
  //         <available skills>
  //     The order matters: SOUL is who-the-worker-is (highest
  //     priority), fragments are how-to-use-tools (lower than
  //     identity, higher than discoverable skills), skills are
  //     situational reference. Same ordering as `defaultSystemPrompt`
  //     for the main agent.
  //   * Otherwise fall back to the host default, which already
  //     includes both the fragment and skill blocks via
  //     `defaultSystemPrompt`.
  // Lazy tool loading: compute <available_tool_groups> block once
  // for both the custom-SOUL and default-prompt paths.
  const lazyToolGroupDescriptions =
    pluginRegistry?.toolGroupsForTenant(ctx.tenantId) ?? [];
  const lazyToolGroupsForPrompt = lazyToolGroupDescriptions
    .filter((g) => toolset.ondemandGroups.has(g.groupId))
    .map((g) => ({
      groupId: g.groupId,
      description: g.description,
      toolCount: toolset.ondemandGroups.get(g.groupId)!.length,
    }));
  const lazyToolGroupsBlock = formatAvailableToolGroupsBlock(
    lazyToolGroupsForPrompt,
  );

  let systemPrompt: string;
  if (req.systemPrompt) {
    // Worker SOUL path. Order:
    //   <SOUL>                  identity / who-the-worker-is
    //   <Execution Bias>         host-level behaviour rules — same
    //                            text the main agent gets, so a
    //                            stalled-on-no-completion failure
    //                            mode hits both paths uniformly.
    //   <Workspace Context>      AGENTS.md / USER.md from the
    //                            worker's user home (SOUL.md is
    //                            already covered by req.systemPrompt;
    //                            inject the rest so user prefs reach
    //                            workers too).
    //   <plugin fragments>       how-to-use-tools (lower than
    //                            identity, higher than discoverable
    //                            skills).
    //   <available skills>       situational reference.
    const skillBlock = formatAvailableSkillsBlock(skills);
    // Worker prompts get the same runtime-context injection the
    // main agent gets — time / timezone / host / identity. A
    // long-running worker that needs "what's today's date?" or
    // "am I on Linux for these shell flags?" should not have to
    // call a tool to find out.
    // Execution bias: a worker may carry its own host-block
    // override (Solution apply writes workers/<slug>/agent.json +
    // execution-bias.md). Independent of the main agent's override
    // — we resolve the worker's own sidecar here, falling back to
    // the host default when absent. Read fresh each run so an
    // applied solution takes effect without a restart.
    const workerExecutionBias = req.workerSlug
      ? loadWorkerExecutionBiasOverride(ctx.tenantId, req.workerSlug, ctx.home)
      : null;
    const parts = [
      req.systemPrompt,
      formatRuntimeContextBlock({ tenantId: ctx.tenantId, userId }),
      workerExecutionBias ?? formatExecutionBiasBlock(),
    ];
    // Default output language (same directive as the main agent).
    const langLine = formatOutputLanguageLine(ctx.config.outputLanguage);
    if (langLine) parts.splice(1, 0, langLine);
    // Worker context: only the worker's own AGENTS.md / MEMORY.md
    // bundle plus the caller's USER.md. SOUL.md is already in
    // req.systemPrompt above; tenant-shared AGENTS/SOUL/MEMORY are
    // explicitly NOT injected for workers — each worker has its
    // own scoped working notes.
    if (req.workerSlug) {
      const ctxBlock = formatWorkerAgentContextBlock(
        ctx.workspaceDir,
        ctx.userHomeDir(userId),
        req.workerSlug,
      );
      if (ctxBlock) parts.push(ctxBlock);
    }
    if (fragmentBlock) parts.push(fragmentBlock);
    if (skillBlock) parts.push(skillBlock);
    if (lazyToolGroupsBlock) parts.push(lazyToolGroupsBlock);
    systemPrompt = parts.join("\n\n");
  } else {
    systemPrompt = defaultSystemPrompt(
      ctx,
      userId,
      skills,
      pluginFragments,
      { toolGroupsBlock: lazyToolGroupsBlock || undefined },
      { includeTime: true },
    );
  }
  // Bind `<self>` / `<userId>` placeholders in the assembled
  // prompt to the worker's concrete userId. `defaultSystemPrompt`
  // applies the same pass internally; we repeat it here for the
  // worker-SOUL path because that branch builds the prompt
  // manually rather than going through defaultSystemPrompt.
  // Idempotent and cheap, so double-application is harmless.
  systemPrompt = substituteUserIdPlaceholders(systemPrompt, userId);
  // Off-by-default debug dump (see `dump-system-prompt.ts`). Slug
  // tag uses workerSlug when present, falling back to the role kind
  // ("llm", etc.) and finally to a generic "worker" so callers
  // without a slug still produce a stable filename.
  dumpSystemPrompt({
    ctx,
    role: `worker:${req.workerSlug ?? req.workerRole ?? "unknown"}`,
    userId,
    systemPrompt,
  });
  const firstResponseMs =
    req.timeouts?.firstResponseMs ?? DEFAULT_FIRST_RESPONSE_MS;
  const idleMs = req.timeouts?.idleMs ?? DEFAULT_IDLE_MS;
  const maxRunMs = req.timeouts?.maxRunMs ?? DEFAULT_MAX_RUN_MS;

  const startedAt = Date.now();
  let lastEventAt = startedAt;
  let sawAnyEvent = false;
  let assistantTurns = 0;
  let timedOutReason: AgentLoopResult["reason"] | null = null;
  const completionSink: { summary?: string; files?: string[] } = {};

  // (innerCtl created earlier so AgentToolContext.signal can
  //  reference it; the watchdog below still drives it.)

  const TICK_MS = 100;
  const watchdog = setInterval(() => {
    const now = Date.now();
    if (
      !sawAnyEvent &&
      firstResponseMs > 0 &&
      now - startedAt >= firstResponseMs
    ) {
      timedOutReason = "first_response_timeout";
      innerCtl.abort();
      return;
    }
    if (sawAnyEvent && idleMs > 0 && now - lastEventAt >= idleMs) {
      timedOutReason = "idle_timeout";
      innerCtl.abort();
      return;
    }
    if (maxRunMs > 0 && now - startedAt >= maxRunMs) {
      timedOutReason = "max_run_timeout";
      innerCtl.abort();
      return;
    }
  }, TICK_MS);

  // Repair stale lane operation refs before harness restore.
  repairStaleLaneOperations(ctx.db, sessionMeta.id);

  // pi 0.85: `AgentHarness` is no longer a class — use the static
  // `AgentHarness.create(options, context)` factory. It returns
  // `{ harness, open }`; we ignore the `open` operations list
  // because we start fresh on each call.
  // Mid-turn compaction: deferred ref filled after lane creation.
  const midTurnCompactRef: { fn?: (signal?: AbortSignal) => Promise<undefined> } = {};

  // Loop detection for worker sessions (same as main chat handler).
  // Worker runs honour the same models.loopGuard settings so an operator
  // can relax the guard for a bulk job without touching both paths.
  const loopDetector = new ToolLoopDetector(ctx.config.models?.loopGuard);
  loopDetector.registerTools(adapted.tools as Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>);

  const { harness } = await AgentHarness.create(
    {
      session,
      // pi 0.85 typed AgentHarnessTool[] more strictly than our
      // adapter yields; a runtime cast is safe here because our
      // AgentTool shape matches AgentHarnessTool structurally.
      tools: adapted.tools as unknown as Parameters<
        typeof AgentHarness.create
      >[0]["tools"],
      // Lazy tool loading: workers also get tier-aware tool gating.
      ...(toolset.ondemandGroups.size > 0
        ? { activeToolNames: toolset.coreToolNames }
        : {}),
      systemPrompt,
      model: piModel,
      ...(modelInfo.thinkingLevel ? { thinkingLevel: modelInfo.thinkingLevel } : {}),
      prepareRequest: async (_request: any, signal?: AbortSignal) => {
        // Mid-turn compaction DISABLED (2026-11-04) — same as main
        // handler. May cause LLM repeat loops by erasing recent
        // tool results mid-turn.
        // if (midTurnCompactRef.fn) await midTurnCompactRef.fn(signal);
        return undefined;
      },
      models: buildModels(piModel, apiKey, {
        resilience: ctx.config.models?.resilience,
        reResolveApiKey: () => resolveApiKey(modelInfo),
        onRetry: req.onModelRetry,
      }),
      // Loop detection for worker sessions
      afterToolCall: loopDetector.makeAfterToolCall({ logPrefix: "[worker-loop-detect]" }),
      finishTurn: loopDetector.makeFinishTurn({
        onEnd: (reason) => {
          log.warn(`[worker-loop-detect] ending run: ${reason}`);
        },
      }),
    },
    piContext,
  );

  // pi 0.85: all lane-scoped operations (prompt/abort/waitForIdle)
  // are on the AgentLane, not the harness. We use one default lane
  // named "main" for the whole worker session; tianshu doesn't need
  // multiple lanes yet.
  const lane = await harness.lane("main", piContext);

  // Bind compact_context deferred ref.
  const workerCompactRef = getCompactRef(workerHostTools);
  workerCompactRef.piSession = session;
  workerCompactRef.harness = harness;
  workerCompactRef.lane = lane;
  workerCompactRef.context = piContext;

  // Fill mid-turn compaction ref now that lane + context exist.
  midTurnCompactRef.fn = buildMidTurnCompactor({
    piSession: session,
    harness,
    lane,
    context: piContext,
    contextWindow: modelInfo.contextWindow,
    settings: workerCompactionSettings,
    onCompacted: (decision) => {
      log.info(`[agent-loop] mid-turn compact: tokensBefore=${decision.tokensBefore} summarised=${decision.summarisedCount} kept=${decision.keptCount}`);
    },
  });

  // Bind activate_tools deferred ref for workers.
  const workerActivateRef = getActivateRef(workerHostTools);
  workerActivateRef.lane = lane;
  workerActivateRef.context = piContext;
  workerActivateRef.ondemandGroups = toolset.ondemandGroups;

  // Watch harness events for two purposes:
  //   1. Reset the watchdog whenever something happens (timestamps
  //      drive first-response / idle timeouts below).
  //   2. Detect task_complete tool calls and copy their args into
  //      completionSink so the post-run code can resolve `done`.
  // We also count assistant turns so the result row reports a
  // useful number, but no turn-based abort happens — see the note
  // on the constants block.
  // Heartbeat + turn counter on the broadcast channel. `subscribe`
  // delivers anything the harness `emitAny`/`emitOwn`s; we use it
  // for watchdog-resetting and counting assistant turns. The
  // `tool_result` hook below is on a SEPARATE channel — see comment.
  // Reentrancy guard for the auto-compact path. compact() runs
  // its own LLM call (= more turn_end events emitted while we're
  // mid-compaction). Without the guard those nested events would
  // re-trigger compact() forever; see also handler.ts where the
  // chat path is naturally serial because the turn loop drains
  // before the next turn_end fires.
  let compactInFlight = false;
  // pi 0.85: `harness.events.on(type, listener)` replaces
  // `harness.subscribe(fn)`. Since we only care about turn_end for
  // auto-compact and watchdog activity, subscribe only to that
  // event type. The general "any activity" watchdog reset now hooks
  // more specific events (message_update, tool_start, tool_end).
  const unsubscribeTurnEnd = harness.events.on("turn_end", () => {
    lastEventAt = Date.now();
    sawAnyEvent = true;
    assistantTurns += 1;
    // Auto-compact for workers: fire-and-forget after every
    // assistant turn. Same threshold as the chat path.
    if (!compactInFlight && modelInfo.contextWindow) {
      compactInFlight = true;
      void (async () => {
        try {
          const r = await tryAutoCompact({
            piSession: session!,
            harness,
            lane,
            context: piContext,
            contextWindow: modelInfo.contextWindow,
            settings: workerCompactionSettings,
          });
          if (r.compacted) {
            log.info(
              `[agent-loop] worker auto-compact ran (tokensBefore=${r.tokensBefore})`,
            );
          } else if (r.error) {
            log.warn(
              `[agent-loop] worker auto-compact failed: ${r.error}`,
            );
          }
        } finally {
          compactInFlight = false;
        }
      })();
    }
  });
  // Also watch for general activity to reset the idle watchdog.
  const unsubscribeActivity1 = harness.events.on("message_update", () => {
    lastEventAt = Date.now();
    sawAnyEvent = true;
  });
  // Track task_complete args as they come in on tool_start. pi 0.85
  // dropped `args` from the tool_end event (see harness/agent-
  // harness.d.ts::HarnessEventPayload — tool_end only carries
  // toolCallId/toolName/result/isError/terminate). We used to read
  // e.args on tool_end; that field never existed in 0.85 and made
  // task_complete look like it was never called, so orchestrator
  // would report [no_completion] and re-queue the task.
  const pendingTaskCompleteArgs = new Map<
    string,
    { summary?: unknown; files?: unknown }
  >();
  const unsubscribeActivity2 = harness.events.on("tool_start", (e) => {
    lastEventAt = Date.now();
    sawAnyEvent = true;
    if (e.toolName === TASK_COMPLETE_TOOL) {
      pendingTaskCompleteArgs.set(
        e.toolCallId,
        (e.args ?? {}) as { summary?: unknown; files?: unknown },
      );
    }
  });
  const unsubscribe = () => {
    unsubscribeTurnEnd();
    unsubscribeActivity1();
    unsubscribeActivity2();
  };

  // Detect task_complete tool calls and capture the agent's args
  // into completionSink so the post-run code can resolve `done`.
  //
  // IMPORTANT: tool_result is dispatched via `emitHook` (the
  // hook channel) and NOT via `emitAny` (the subscribe channel).
  // pi-agent-core's `harness.subscribe(...)` listener never sees
  // tool_result events — only `harness.on("tool_result", ...)`
  // does. We learned this the hard way: a successful task_complete
  // call would land in the DB but `completionSink.summary` stayed
  // undefined, the run terminated as `no_completion`, and the
  // pool re-queued the task forever.
  // pi 0.85 renamed "tool_result" → "tool_end" and put it on the
  // main event bus (no separate hook channel).
  const unhookToolResult = harness.events.on("tool_end", (e) => {
    if (e.toolName !== TASK_COMPLETE_TOOL) return;
    // task_complete is TERMINAL and captured ONCE. The tool result
    // text promises "the worker will exit", and the prompt tells the
    // agent so — but nothing actually stopped the turn, so an agent
    // that mis-fired task_complete kept generating and called it
    // AGAIN, overwriting the first (correct) verdict with a later
    // (often "oops I called it early") one. Observed with the judge:
    // first call = real intent, second = a panicked correction.
    // Fix: honour only the FIRST call, then abort the harness so the
    // turn genuinely ends — making the tool actually terminal.
    if (completionSink.summary !== undefined) {
      // Already captured the terminal call; ignore any stragglers.
      return undefined;
    }
    // pi 0.85 tool_end carries no args — read the args we cached on
    // the matching tool_start above.
    const input = pendingTaskCompleteArgs.get(e.toolCallId) ?? {};
    pendingTaskCompleteArgs.delete(e.toolCallId);
    if (typeof input.summary === "string") {
      completionSink.summary = input.summary;
    }
    if (Array.isArray(input.files)) {
      completionSink.files = input.files.filter(
        (x): x is string => typeof x === "string",
      );
    }
    // Also bump the watchdog — a tool_result counts as activity.
    lastEventAt = Date.now();
    sawAnyEvent = true;
    // Genuinely end the turn now. Without this the harness keeps
    // looping until it happens to go idle; abort() stops generation
    // right after the terminal call, so exactly one task_complete
    // decides the outcome.
    void (async () => {
      try {
        await lane.abort(piContext);
      } catch {
        // best-effort; waitForIdle() below still resolves the run.
      }
    })();
    return undefined;
  });

  let result: AgentLoopResult;
  let nudgedForCompletion = false;
  try {
    // Wire the abort signal: when innerCtl aborts (timeout / turn
    // cap / external), tell the harness.
    const onAbort = () => void lane.abort(piContext);
    innerCtl.signal.addEventListener("abort", onAbort, { once: true });

    // Main prompt loop. After each waitForIdle, check for pending
    // followup messages (injected by task_send_followup). If there
    // are any, feed them as new user prompts and keep going. This
    // lets the supervision system steer a running worker without
    // killing and restarting it.
    let currentPrompt = initialUserMessage;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      await lane.prompt(currentPrompt, undefined, piContext);
      // If aborted, give waitForIdle a grace period then force-resolve.
      if (innerCtl.signal.aborted) {
        await Promise.race([
          lane.waitForIdle(piContext),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
        break;
      } else {
        const abortRace = new Promise<void>((resolve) => {
          innerCtl.signal.addEventListener("abort", () => {
            setTimeout(resolve, 3000);
          }, { once: true });
        });
        await Promise.race([lane.waitForIdle(piContext), abortRace]);
      }

      // task_complete was called — stop immediately
      if (completionSink.summary !== undefined) break;
      // Aborted mid-wait
      if (innerCtl.signal.aborted) break;
      // Timed out
      if (timedOutReason) break;

      // If loop detection ended the run, inject a system notice
      // and let the worker try again with a different approach.
      if (loopDetector.wasTriggered) {
        loopDetector.reset();
        const notice = `[System] Your previous tool calls were repetitive and the run was stopped. Do not repeat the same tool calls. Continue the task with a different approach, or report what you have so far via task_complete.`;
        log.warn(`[worker-loop-detect] injecting system notice and continuing`);
        currentPrompt = notice;
        continue;
      }

      // Normal exit — the turn finished and no followup mechanism
      // is active. The supervision system uses abort+re-run for
      // nudges, so the agent loop simply exits here.
      break;
    }

    if (timedOutReason) {
      result = {
        status: "error",
        summary: timeoutMessage(timedOutReason, {
          firstResponseMs,
          idleMs,
          maxRunMs,
        }),
        files: [],
        sessionId: sessionMeta.id,
        turns: assistantTurns,
        reason: timedOutReason,
      };
    } else if (externalSignal?.aborted) {
      result = {
        status: "aborted",
        summary: "aborted by caller",
        files: [],
        sessionId: sessionMeta.id,
        turns: assistantTurns,
        reason: "aborted",
      };
    } else if (completionSink.summary !== undefined) {
      result = {
        status: "done",
        summary: completionSink.summary,
        files: completionSink.files ?? [],
        sessionId: sessionMeta.id,
        turns: assistantTurns,
        reason: "task_complete",
      };
    } else if (assistantTurns > 0 && !nudgedForCompletion) {
      // Agent ran but stopped without calling task_complete. This
      // can happen when the model gets confused, hits an error mid-
      // flow and gives up, or simply forgets. Before declaring
      // no_completion, nudge it once: if the work isn't done,
      // continue; if it is, call task_complete.
      nudgedForCompletion = true;
      log.info("agent loop: nudging for task_complete", {
        sessionId: sessionMeta.id,
        assistantTurns,
      });
      await lane.prompt(
        "You stopped without calling task_complete. " +
        "If the task is not finished, continue working on it. " +
        "If it is finished, call task_complete now with your summary.",
        undefined,
        piContext,
      );
      const nudgeAbortRace = new Promise<void>((resolve) => {
        innerCtl.signal.addEventListener("abort", () => {
          setTimeout(resolve, 3000);
        }, { once: true });
      });
      await Promise.race([lane.waitForIdle(piContext), nudgeAbortRace]);

      // Re-evaluate after the nudge turn
      if (completionSink.summary !== undefined) {
        result = {
          status: "done",
          summary: completionSink.summary,
          files: completionSink.files ?? [],
          sessionId: sessionMeta.id,
          turns: assistantTurns,
          reason: "task_complete",
        };
      } else {
        const finalText = await lastAssistantText(session, piContext);
        result = {
          status: "stalled",
          summary: finalText || "agent stopped without calling task_complete",
          files: [],
          sessionId: sessionMeta.id,
          turns: assistantTurns,
          reason: "no_completion",
        };
      }
    } else {
      // Either agent never ran (assistantTurns === 0) or already
      // nudged once and still didn't call task_complete.
      const finalText = await lastAssistantText(session, piContext);
      result = {
        status: "stalled",
        summary: finalText || "agent stopped without calling task_complete",
        files: [],
        sessionId: sessionMeta.id,
        turns: assistantTurns,
        reason: "no_completion",
      };
    }
  } catch (err) {
    if (timedOutReason) {
      result = {
        status: "error",
        summary: timeoutMessage(timedOutReason, {
          firstResponseMs,
          idleMs,
          maxRunMs,
        }),
        files: [],
        sessionId: sessionMeta.id,
        turns: assistantTurns,
        reason: timedOutReason,
      };
    } else {
      result = {
        status: "error",
        summary: err instanceof Error ? err.message : String(err),
        files: [],
        sessionId: sessionMeta.id,
        turns: assistantTurns,
        reason: "exception",
      };
    }
  } finally {
    clearInterval(watchdog);
    unsubscribe();
    unhookToolResult();
    externalSignal?.removeEventListener("abort", onExternalAbort);
    // Mark the worker session archived so admin tooling stops
    // showing it as active.
    ctx.db
      .prepare<[number, string], unknown>(
        `UPDATE sessions SET status = 'archived', ended_at = ? WHERE id = ?`,
      )
      .run(Date.now(), sessionMeta.id);
  }

  return result;
}

async function lastAssistantText(
  session: import("./pi-compat/index.js").Session,
  context: import("./pi-compat/index.js").Context,
): Promise<string> {
  const entries = await session.findEntries(undefined, context);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role !== "assistant") continue;
    for (const block of m.content as Array<{ type: string; text?: string }>) {
      if (block.type === "text" && typeof block.text === "string") {
        return block.text.trim();
      }
    }
  }
  return "";
}

function timeoutMessage(
  reason: AgentLoopResult["reason"],
  budgets: { firstResponseMs: number; idleMs: number; maxRunMs: number },
): string {
  if (reason === "first_response_timeout") {
    return `LLM did not respond within ${Math.round(budgets.firstResponseMs / 1000)}s`;
  }
  if (reason === "idle_timeout") {
    return `no stream events for ${Math.round(budgets.idleMs / 1000)}s`;
  }
  if (reason === "max_run_timeout") {
    return `worker exceeded max-run budget (${Math.round(budgets.maxRunMs / 1000)}s)`;
  }
  return "timeout";
}
