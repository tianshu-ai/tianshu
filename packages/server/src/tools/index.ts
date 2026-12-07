// Agent toolset assembler.
//
// All agent tools live in plugins now (ADR-0004 N+3): file ops in
// the `files` plugin, sandbox ops in the `microsandbox` plugin,
// future plugins (web search, knowledge base, …) in their own
// plugins. The host's role here is to:
//
//   - collect every active plugin's tools from the registry
//   - run each tool's `available()` gate (tools may be hidden when
//     a backing capability is unhealthy)
//   - assemble pi-ai schemas + name → executor map for the chat
//     handler
//
// If no plugin contributes tools (e.g. fresh install with the
// `files` plugin disabled and no microsandbox), the agent simply
// gets an empty toolset \u2014 it can still answer questions, just
// can't touch files or run commands.

import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentTool, AgentToolContext, PluginLogger } from "@tianshu-ai/plugin-sdk";
import type { HostCapabilityHandle } from "../core/plugins/registry.js";
import type { LoadedSkill } from "../core/plugins/skills.js";

export type ToolResult = unknown;
export type ToolExecutor = (args: Record<string, unknown>, signal?: AbortSignal, onProgress?: (partial: unknown) => void) => Promise<ToolResult> | ToolResult;

/**
 * Inject an optional `_title` property into a tool's parameters schema.
 * The agent can fill this with a one-line human-readable description of
 * what the call is doing (e.g. "查看系统信息"). The frontend shows it
 * as the tool call summary; when absent, a regex classifier kicks in.
 *
 * Returns a new schema object; the original is not mutated.
 */
const TITLE_PROP = {
  type: "string",
  description:
    "One-line human-readable summary of what this call does, " +
    "shown to the user instead of the raw tool name. " +
    "Write in the conversation language. Keep under 40 chars.",
} as const;

/**
 * Add an optional `_title` string to a tool's parameters schema.
 *
 * Strategy: JSON round-trip the parameters to get a clean plain
 * object (strips typebox Symbols / prototypes that caused breakage
 * in earlier attempts), then add _title to properties.
 *
 * pi-ai serializes parameters to JSON before sending to providers,
 * so the round-trip produces the exact same wire format.
 */
function injectTitleParam(schema: Tool): Tool {
  try {
    const plain = JSON.parse(JSON.stringify(schema.parameters)) as Record<string, unknown>;
    if (typeof plain !== "object" || plain === null) return schema;
    // Ensure properties exists
    if (!plain.properties || typeof plain.properties !== "object") {
      plain.properties = {};
    }
    const props = plain.properties as Record<string, unknown>;
    if (props._title) return schema; // already defined
    props._title = TITLE_PROP;
    return {
      name: schema.name,
      description: schema.description,
      parameters: plain as Tool["parameters"],
    };
  } catch {
    // If anything goes wrong, return original — never break tools
    return schema;
  }
}

/**
 * Wrap a raw tool executor with a safety net that:
 *   1. Honors an aborted signal before invoking the tool.
 *   2. Catches any throw / promise rejection from the tool body
 *      — including from inner async code paths the caller might
 *      have overlooked — and rethrows a normalized error message
 *      that reads as "tool X failed: <cause>. You may retry with
 *      different arguments or take an alternative approach."
 *
 * Why not just let pi handle it? pi-agent-core's executePreparedToolCall
 * already catches sync/async throws and turns them into a
 * `{ result: ErrorToolResult, isError: true }` for the agent — but
 * the resulting `tool_result` content is just the bare Error.message,
 * which for cases like bridge exec / network SSH failures reads as
 * something opaque like "ECONNRESET" or "aborted" and the agent
 * doesn't always realize the sensible next move is "try again" or
 * "tell the user what failed".
 *
 * This wrapper does NOT swallow the error — it re-throws. pi still
 * takes the standard path (isError=true tool_result gets sent back
 * to the model). We only enrich the message so the model has
 * enough context to decide what to do next instead of stalling.
 */
/** Default per-tool-call timeout in ms (5 minutes). Agent can override
 *  by passing `_timeout` in the tool arguments (clamped to 1s..30min). */
const DEFAULT_TOOL_TIMEOUT_MS = 5 * 60_000;
const MIN_TOOL_TIMEOUT_MS = 1_000;
const MAX_TOOL_TIMEOUT_MS = 30 * 60_000;

function wrapExecutorWithErrorGuard(
  toolName: string,
  origin: string,
  toolContext: { signal?: AbortSignal; log: PluginLogger },
  raw: (args: Record<string, unknown>, signal?: AbortSignal, onProgress?: (partial: unknown) => void) => Promise<ToolResult> | ToolResult,
): ToolExecutor {
  return async (args, callSignal, onProgress) => {
    // Use the per-call signal from PI SDK if available, fall back to toolContext.signal.
    const signal = callSignal ?? toolContext.signal;
    if (signal?.aborted) {
      throw new Error("aborted by user");
    }
    // Per-tool-call timeout: agent can pass _timeout (seconds) in args,
    // otherwise DEFAULT_TOOL_TIMEOUT_MS applies.
    const agentTimeoutSec = typeof args._timeout === "number" ? args._timeout : undefined;
    const timeoutMs = agentTimeoutSec !== undefined
      ? Math.min(MAX_TOOL_TIMEOUT_MS, Math.max(MIN_TOOL_TIMEOUT_MS, agentTimeoutSec * 1000))
      : DEFAULT_TOOL_TIMEOUT_MS;
    // Strip _timeout from args before passing to the tool.
    const { _timeout: _, ...cleanArgs } = args;
    try {
      // Race the tool execution against timeout AND abort signal.
      const result = await Promise.race([
        (async () => raw(cleanArgs, signal, onProgress))(),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`tool call timed out after ${Math.round(timeoutMs / 1000)}s`)),
            timeoutMs,
          );
          // If signal aborts, reject immediately instead of waiting for timeout.
          if (signal) {
            const onAbort = () => {
              clearTimeout(timer);
              reject(new Error("aborted by user"));
            };
            if (signal.aborted) { clearTimeout(timer); reject(new Error("aborted by user")); }
            else signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
      return result;
    } catch (err) {
      const causeMessage = err instanceof Error ? err.message : String(err);
      const causeStack = err instanceof Error && err.stack ? err.stack : undefined;
      // Detailed context in the server log — the agent doesn't need
      // stack traces, but a human debugging bridge/tool crashes does.
      toolContext.log.warn(
        `[tool-guard] ${origin}:${toolName} threw: ${causeMessage}${
          causeStack ? `\n${causeStack.split("\n").slice(0, 6).join("\n")}` : ""
        }`,
      );
      // Rethrow with an agent-actionable message. pi's tool-loop
      // catches this and returns it as isError=true tool_result,
      // so the model sees this text as its next input.
      const guidance = deriveRecoveryHint(toolName, causeMessage);
      throw new Error(
        `${toolName} failed: ${causeMessage}. ${guidance}`,
      );
    }
  };
}

/**
 * Best-effort tool-specific guidance strings that tell the agent
 * what a plausible recovery move looks like. Keeps the message
 * short (<200 chars) so it doesn't dominate the tool_result.
 */
function deriveRecoveryHint(toolName: string, causeMessage: string): string {
  const lower = causeMessage.toLowerCase();
  // Bridge exec / SSH / remote tools — usually transient network
  // or process-crash failures.
  if (/^bridge_.*_exec$|bridge_.*_shell$/i.test(toolName)) {
    if (/econnrefused|econnreset|etimedout|network|socket|hang up|closed/i.test(lower)) {
      return "The bridge connection may have dropped. You may retry the command once; if it still fails, tell the user the bridge is unreachable and stop retrying.";
    }
    if (/exit(ed)? .*(1|127|130|137)|non-zero exit|failed with code/i.test(lower)) {
      return "The command completed but exited non-zero. Read the output above (if any) to decide whether to fix the arguments, run a different command, or report the failure to the user.";
    }
    return "Retry once with the same or corrected arguments; if it fails a second time, describe the failure to the user rather than looping.";
  }
  if (/aborted by user/i.test(lower)) {
    return "The user cancelled this turn. Stop working and wait for the next user message.";
  }
  // Generic default — don't over-promise a fix.
  return "You may retry with different arguments or take an alternative approach; do not repeat the exact same call more than twice in a row.";
}

export interface Toolset {
  /** pi-ai Tool schemas for ALL tools (core + ondemand). */
  schemas: Tool[];
  /** Map of tool name → executor for ALL tools. */
  executors: Record<string, ToolExecutor>;
  /**
   * Names of tools that should be active by default (core tier +
   * host tools). When `activeToolNames` is passed to
   * `AgentHarness.create()`, only these tools are sent to the LLM
   * initially. On-demand tools become active when the agent calls
   * `activate_tools`.
   */
  coreToolNames: string[];
  /**
   * On-demand tool groups: group id → tool names in that group.
   * Used by `activate_tools` to look up which tools to activate
   * and by the system-prompt builder to render
   * `<available_tool_groups>`.
   */
  ondemandGroups: Map<string, string[]>;
}

export interface BuildToolsetOpts {
  /** Plugin tools collected from `pluginRegistry.toolsForTenant`. */
  pluginTools: Array<{ pluginId: string; tool: AgentTool; access?: "member" | "admin"; tier?: "core" | "ondemand"; group?: string }>;
  /** Context passed to each plugin tool's `available()` and
   *  `execute()`. Required iff `pluginTools` is non-empty. */
  toolContext: BuildToolContext;
  /**
   * Host-level tools injected by the caller (handler / agent-loop).
   * Always available regardless of plugins. Used for fundamental
   * capabilities like context compaction.
   */
  hostTools?: Array<{ schema: Tool; executor: ToolExecutor }>;
  /**
   * When set, on-demand tools named here load immediately instead of being
   * parked in `ondemandGroups`.
   *
   * A dedicated worker declares its tool list up front. Making it call
   * activate_tools to unlock tools it was already told to use is ceremony
   * that failed in practice: on-demand groups are themselves built from the
   * filtered tool list, so a group could only be activated after being
   * loaded — a closed loop the worker could not break.
   */
  eagerLoad?: { allowNames: ReadonlySet<string> };
  /**
   * Deprecated. Used to feed a `read_skill` meta-tool; the
   * registry now mirrors host / plugin SKILL.md into the tenant
   * config tree so `tenant_config_read` reaches every skill
   * source via its <available_skills> URI. Kept on the type one
   * release for back-compat with old callers.
   *
   * @deprecated
   */
  skills?: readonly LoadedSkill[];
}

/** Subset of `AgentToolContext` the host always knows. The handler
 *  fills in `pluginId` per tool when it invokes one. */
export interface BuildToolContext {
  tenantId: string;
  userId: string;
  capabilities: HostCapabilityHandle;
  userHomeDir: string;
  tenantHomeDir: string;
  /** See `AgentToolContext.agentScope`. Defaults to `{kind:"main"}`
   *  inside `buildToolset` if the caller doesn't pass it. */
  agentScope?:
    | { kind: "main" }
    | { kind: "worker"; workerKind: string; slug?: string };
  log: PluginLogger;
  /** Role of the user in the current tenant. Used to enforce
   *  tool-level access control (manifest tools[].access). */
  userRole?: "admin" | "member";
  /**
   * Session this toolset belongs to. Plumbed through to every
   * tool's `AgentToolContext.sessionId` so plugins can attribute
   * side-effects (e.g. workboard's task_create stamping
   * `tasks.parent_session_id`) back to the asking session.
   *
   * Optional: tools instantiated outside any chat / worker
   * context (e.g. unit tests) may skip it.
   */
  sessionId?: string;
  /**
   * Channel-session tagging (wechat / telegram / ...) when this
   * toolset is built for a session bound to a chat platform. Used
   * by channel-aware tools' `available()` to hide themselves on
   * webchat sessions. Absent for plain webchat / no-session
   * invocations — see `AgentToolContext.channelSession` for the
   * full doc.
   */
  channelSession?: AgentToolContext["channelSession"];
  /**
   * Workboard task id this toolset is bound to. Forwarded into
   * every tool's `AgentToolContext.taskId` so per-task tools
   * (microsandbox `exec`) can scope resources to the task
   * lifecycle. Absent for chat sessions.
   */
  taskId?: string;
  /**
   * Project slug the task belongs to. Forwarded to
   * `AgentToolContext.projectSlug` so plugins that stage files
   * on disk (openshell `sync_down`) default to the project's
   * result subtree.
   */
  projectSlug?: string;
  /**
   * Task title at run start. Forwarded to
   * `AgentToolContext.taskTitle`. User-supplied text — plugins
   * must slugify before using it in filesystem paths.
   */
  taskTitle?: string;
  /**
   * Cancellation signal piped from the agent loop's inner abort
   * controller. Forwarded into every tool's
   * `AgentToolContext.signal` so long-running tools can bail
   * early on watchdog timeout / external `task_abort`. Optional
   * because unit tests instantiating a toolset don't need it.
   */
  signal?: AbortSignal;
}

/**
 * Build a per-request toolset. Plugin tools are registered iff
 * their `available()` hook (default: true) returns truthy.
 */
export async function buildToolset(opts: BuildToolsetOpts): Promise<Toolset> {
  const { pluginTools, toolContext } = opts;

  const schemas: Tool[] = [];
  const executors: Record<string, ToolExecutor> = {};
  const coreToolNames: string[] = [];
  const ondemandGroups = new Map<string, string[]>();

  // No skill meta-tool. The registry mirrors host / plugin
  // SKILL.md into `<tenant>/_tenant/config/skills/_host/<pid>/
  // <id>/SKILL.md` at activation time, so the agent reads any
  // skill (tenant-authored, plugin-shipped, or host-shipped)
  // via `tenant_config_read` against the URI advertised in
  // `<available_skills>`. One tool, one path shape, no
  // special case. `opts.skills` is kept on the type one
  // release for back-compat but is intentionally ignored here.
  void opts.skills;

  const agentScope = toolContext.agentScope ?? { kind: "main" as const };

  for (const { pluginId, tool, access: toolAccess, tier: toolTier, group: toolGroup } of pluginTools) {
    const ctx: AgentToolContext = {
      pluginId,
      tenantId: toolContext.tenantId,
      userId: toolContext.userId,
      capabilities: toolContext.capabilities,
      userHomeDir: toolContext.userHomeDir,
      tenantHomeDir: toolContext.tenantHomeDir,
      agentScope,
      log: toolContext.log,
      sessionId: toolContext.sessionId,
      channelSession: toolContext.channelSession,
      taskId: toolContext.taskId,
      projectSlug: toolContext.projectSlug,
      taskTitle: toolContext.taskTitle,
      signal: toolContext.signal,
    };
    let available = true;
    if (tool.available) {
      try {
        available = (await tool.available(ctx)) === true;
      } catch (err) {
        toolContext.log.warn(
          `[plugin:${pluginId}] tool "${tool.schema.name}" available() threw \u2014 hiding tool: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        available = false;
      }
    }
    if (!available) continue;

    const name = tool.schema.name;
    if (executors[name]) {
      toolContext.log.warn(
        `[plugin:${pluginId}] tool "${name}" collides with an existing tool name; skipping`,
      );
      continue;
    }
    schemas.push(injectTitleParam(tool.schema));
    // Skip admin-only tools for member users — don't even expose to LLM
    const effectiveAccess = toolAccess ?? "member";
    if (effectiveAccess === "admin" && toolContext.userRole === "member") continue;

    // Track tier/group for lazy loading.
    const eager = opts.eagerLoad?.allowNames.has(name) ?? false;
    if (!eager && toolTier === "ondemand" && toolGroup) {
      const arr = ondemandGroups.get(toolGroup) ?? [];
      arr.push(name);
      ondemandGroups.set(toolGroup, arr);
    } else {
      coreToolNames.push(name);
    }

    executors[name] = wrapExecutorWithErrorGuard(
      name,
      pluginId,
      toolContext,
      (args, signal, onProgress) => tool.execute(args, signal ? { ...ctx, signal } : ctx, signal, onProgress),
    );
  }

  // Host-level tools (always available, not from plugins).
  for (const { schema, executor } of opts.hostTools ?? []) {
    if (!executors[schema.name]) {
      schemas.push(injectTitleParam(schema));
      coreToolNames.push(schema.name);
      executors[schema.name] = wrapExecutorWithErrorGuard(
        schema.name,
        "host",
        toolContext,
        (args, signal, onProgress) => executor(args, signal, onProgress),
      );
    }
  }

  return { schemas, executors, coreToolNames, ondemandGroups };
}
