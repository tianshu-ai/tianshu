// Build a read-only snapshot of one tenant's agent configuration
// for the Workforce Studio plugin.
//
// We compose the same pieces the runtime composes when it actually
// runs a turn (system prompt builder, tool registry, skill loader,
// worker fs loader) so the studio shows what the model actually
// sees — not an idealised contract document.
//
// As of `feat/workforce-studio-views`, the main-agent's system
// prompt is reported in two forms:
//
//   - `blocks: WorkforcePromptBlock[]` — block-by-block, tagged
//     with `source` + `origin` + `editable` so the studio's
//     Develop view can render an editor / read-only structure.
//   - `systemPrompt: string` — exactly the text the model sees
//     on its next turn, produced by `defaultSystemPrompt` and
//     surfaced verbatim in the Rendered view.
//
// We could approximate `systemPrompt` by concatenating the
// blocks here, but we explicitly call the host's renderer so the
// Rendered view stays the source of truth — any future change to
// `defaultSystemPrompt` (separator, ordering, trimming) carries
// over without us having to keep this file in sync.

import fs from "node:fs";
import path from "node:path";

import type {
  WorkforceOrigin,
  WorkforcePluginInfo,
  WorkforcePromptBlock,
  WorkforceSkillEntry,
  WorkforceSnapshot,
  WorkforceToolEntry,
  WorkforceWorkerAgent,
} from "@tianshu-ai/plugin-sdk";

import type { TenantContext } from "../core/index.js";
import { loadMainAgentConfig } from "../core/main-agent-config.js";
import {
  type WorkerAgentFsRecord,
  loadWorkerAgents,
  loadWorkerExecutionBiasOverride,
} from "../core/worker-agents-fs.js";
import {
  defaultSystemPrompt,
  formatAvailableSkillsBlock,
  formatExecutionBiasBlock,
  formatMainAgentContextBlock,
  formatPluginPromptFragments,
  formatRuntimeContextBlock,
  formatUserOnboardingBlock,
  formatWorkerAgentContextBlock,
  userMdExists,
} from "../chat/system-prompt.js";
import type { PluginRegistry } from "../core/plugins/registry.js";
import type { LoadedSkill } from "../core/plugins/skills.js";
import { loadTenantSkills } from "../core/tenant-skills.js";
import { matchesAny } from "../core/glob-match.js";

import { createLogger } from "../setup/logger.js";

const log = createLogger("workforce/snapshot");


interface BuildSnapshotArgs {
  ctx: TenantContext;
  userId: string;
  pluginRegistry: PluginRegistry;
  tianshuVersion: string;
}

/**
 * Build a {@link WorkforceSnapshot} for the calling user.
 */
export function buildWorkforceSnapshot(
  args: BuildSnapshotArgs,
): WorkforceSnapshot {
  const { ctx, userId, pluginRegistry, tianshuVersion } = args;

  // --- Applied-solution main-agent config (ADR-0008 Phase 3) ---
  // The live chat path (handler.ts) reads this every turn and
  // layers it over the host default: prompt/host-block overrides,
  // custom fragments, and skill/tool deny lists. The snapshot MUST
  // read the same file or the Reality view (and the `current` live
  // mirror that feeds diffs) drifts from what the model actually
  // sees after an Apply. Empty + harmless when no solution applied.
  const mainConfig = loadMainAgentConfig(ctx.tenantId, ctx.home);
  const entries = pluginRegistry.listForTenant(ctx.tenantId);
  const originByPlugin = new Map<string, WorkforceOrigin>();
  originByPlugin.set("core", "core");
  for (const e of entries) {
    originByPlugin.set(
      e.manifest.id,
      e.source === "builtin" ? "builtin-plugin" : "tenant-plugin",
    );
  }
  const resolveOrigin = (pluginId: string): WorkforceOrigin => {
    const known = originByPlugin.get(pluginId);
    if (known) return known;
    // Tenant-authored skills carry synthetic source ids like
    // "tenant-shared" / "tenant-main" / "tenant-worker-<slug>"
    // (see core/tenant-skills.ts). They're tenant-owned, not a
    // plugin or host contribution — bucket them as tenant so the
    // studio shows them as editable / excludable.
    if (pluginId.startsWith("tenant-")) return "tenant-plugin";
    return "core";
  };

  // --- Tool catalog (with since metadata) ---
  const catalog = pluginRegistry.toolCatalogForTenant(ctx.tenantId);
  const sinceByName = new Map<string, string | null>();
  for (const c of catalog) sinceByName.set(c.toolName, c.since ?? null);

  const toolsAll: WorkforceToolEntry[] = pluginRegistry
    .toolsForTenant(ctx.tenantId)
    .map(({ pluginId, tool }) => ({
      name: tool.schema.name,
      description:
        typeof tool.schema.description === "string"
          ? tool.schema.description
          : "",
      parameters: (tool.schema as { parameters?: unknown }).parameters ?? null,
      pluginId,
      since: sinceByName.get(tool.schema.name) ?? null,
      origin: resolveOrigin(pluginId),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // --- Skills (with body) ---
  // Mirror what the agent loop actually composes: plugin / host
  // skills (mirrored, with tenant-config paths) PLUS the tenant's
  // own skills under _tenant/config/skills + main/skills. Earlier
  // this only pulled `skillsForTenant` (plugin-only), which is why
  // tenant skills like the seeded `skill-creator` never showed up
  // in the studio even though the agent sees them every turn.
  const pluginSkills = pluginRegistry.mirroredSkillsForTenant(ctx.tenantId);
  const tenantMainSkills = loadTenantSkills({
    tenantId: ctx.tenantId,
    scope: { kind: "main" },
    onFailure: (f) =>
      log.warn(
        `[workforce-snapshot tenant-skills:${f.scope}] ${f.filePath}: ${f.reason}`,
      ),
  });
  // De-dupe by skill name; tenant skills win on collision (same
  // precedence as the agent loop's merge order).
  const skillByName = new Map<string, LoadedSkill>();
  for (const s of pluginSkills) skillByName.set(s.name, s);
  for (const s of tenantMainSkills) skillByName.set(s.name, s);
  const allSkills = [...skillByName.values()];
  const skillsAll: WorkforceSkillEntry[] = allSkills.map((s) =>
    toSkillEntry(s, resolveOrigin),
  );

  // --- Main agent ---
  // Apply the main-agent skill deny list before reporting, mirroring
  // handler.ts:`effectiveSkills`. A solution that excludes a skill
  // drops it from the agent's real surface, so the snapshot must
  // drop it too.
  const mainSkills = filterScope(allSkills, "main").filter(
    (s) => !mainConfig.skillsDeny.has(s.name),
  );
  // Apply the main-agent tool deny list, mirroring handler.ts
  // `effectiveToolset`. Workers keep their own per-worker allow
  // lists (handled in toWorkerEntry); the deny list is main-only.
  const mainTools =
    mainConfig.toolsDeny.size > 0
      ? toolsAll.filter((t) => !mainConfig.toolsDeny.has(t.name))
      : toolsAll;
  const fragments = pluginRegistry.systemPromptFragmentsForTenant(ctx.tenantId);
  const fragmentsByPlugin = new Map<
    string,
    { pluginDisplayName: string; texts: string[] }
  >();
  for (const f of fragments) {
    const cur = fragmentsByPlugin.get(f.pluginId);
    if (cur) {
      cur.texts.push(f.text);
    } else {
      fragmentsByPlugin.set(f.pluginId, {
        pluginDisplayName: f.pluginDisplayName,
        texts: [f.text],
      });
    }
  }
  const brandName = ctx.config.branding?.name ?? "Tianshu";
  const defaultModelId = ctx.config.defaultModel ?? null;
  const userHomeDir = ctx.userHomeDir(userId);

  // Rendered prompt — the literal text the model sees. We hand
  // this off to `defaultSystemPrompt` rather than reconstructing
  // it from blocks so the Rendered view doesn't drift if the
  // host's renderer changes spacing / ordering / trimming.
  const renderedSystemPrompt = defaultSystemPrompt(
    ctx,
    userId,
    mainSkills,
    fragments,
    {
      tenantPrompt: mainConfig.tenantPrompt,
      executionBias: mainConfig.overrides.executionBias,
      replyStyle: mainConfig.overrides.replyStyle,
      userOnboarding: mainConfig.overrides.userOnboarding,
      customFragments: mainConfig.customFragments,
    },
  );

  // Block decomposition — same ordering `defaultSystemPrompt`
  // emits, called out into individually-labelled chunks so the
  // Develop view can render them as an accordion with origin /
  // editable badges.
  const blocks: WorkforcePromptBlock[] = [];
  blocks.push({
    kind: "brand",
    title: "Brand intro",
    source: "host",
    origin: "host",
    editable: false,
    text: `You are ${brandName}, an open-source AI assistant.`,
    note: "Generated from the tenant's branding config — change the brand name via tenant config.",
  });
  blocks.push({
    kind: "runtime-context",
    title: "Runtime context",
    source: "host",
    origin: "host",
    editable: false,
    text: formatRuntimeContextBlock({
      tenantId: ctx.tenantId,
      userId,
      includeTime: false,
    }),
    note: "Static timezone, host OS, tenant + user identity (prefix-cacheable). Current wall-clock time is attached transiently to the latest user message each turn.",
  });
  // Execution bias: an applied solution can override the host
  // default (handler.ts passes mainConfig.overrides.executionBias
  // into defaultSystemPrompt). Report the override text when set so
  // the Reality view matches the rendered prompt above.
  const execBiasOverridden = mainConfig.overrides.executionBias != null;
  blocks.push({
    kind: "execution-bias",
    title: "Execution bias",
    source: "host",
    origin: "host",
    editable: false,
    text: execBiasOverridden
      ? mainConfig.overrides.executionBias!
      : formatExecutionBiasBlock(),
    note: execBiasOverridden
      ? "Overridden by the applied solution (_tenant/config/main/execution-bias.md)."
      : "Host-level behaviour rules — same text the workers receive.",
  });
  const ctxBlock = formatMainAgentContextBlock(ctx.workspaceDir, userHomeDir);
  if (ctxBlock) {
    blocks.push({
      kind: "workspace-context",
      title: "Workspace context",
      source: "workspace",
      origin: "workspace",
      editable: true,
      text: ctxBlock,
      note: "Sourced from the tenant's _tenant/AGENTS.md / SOUL.md / MEMORY.md + the user's USER.md. Edit the underlying files to change.",
    });
  }
  // Tenant prompt override (applied solution). The chat path injects
  // this right after workspace context; surface it here so the
  // Reality view shows the same extra block the model receives.
  if (mainConfig.tenantPrompt && mainConfig.tenantPrompt.trim()) {
    blocks.push({
      kind: "tenant-prompt",
      title: "Tenant prompt (applied solution)",
      source: "tenant",
      origin: "tenant",
      editable: false,
      text: mainConfig.tenantPrompt,
      note: "Injected by the applied solution (_tenant/config/main/prompt.md).",
    });
  }
  const replyStyleOverridden = mainConfig.overrides.replyStyle != null;
  blocks.push({
    kind: "reply-style",
    title: "Reply-style rule",
    source: "host",
    origin: "host",
    editable: false,
    text: replyStyleOverridden
      ? mainConfig.overrides.replyStyle!
      : `Reply concisely. When you make changes, briefly say what you changed.`,
    note: replyStyleOverridden
      ? "Overridden by the applied solution (_tenant/config/main/reply-style.md)."
      : undefined,
  });
  // One block per plugin fragment, so the studio shows the
  // tenant exactly which plugin contributed which paragraph.
  for (const [pluginId, info] of fragmentsByPlugin) {
    const text = formatPluginPromptFragments(
      fragments.filter((f) => f.pluginId === pluginId),
    );
    if (!text) continue;
    blocks.push({
      kind: "plugin-fragment",
      title: `${info.pluginDisplayName} guidance`,
      source: `plugin:${pluginId}`,
      origin: resolveOrigin(pluginId),
      editable: false,
      text,
      note: `Managed by plugin \`${pluginId}\` — disable the plugin to drop these rules.`,
    });
  }
  const skillsBlock = formatAvailableSkillsBlock(mainSkills);
  if (skillsBlock) {
    blocks.push({
      kind: "available-skills",
      title: "Available skills catalogue",
      source: "host",
      origin: "host",
      editable: false,
      text: skillsBlock,
      note: "Auto-generated from every enabled skill. Toggle individual skills in the Skills panel.",
    });
  }
  // Custom fragments from the applied solution — appended after the
  // skills block, same position defaultSystemPrompt emits them.
  for (const frag of mainConfig.customFragments) {
    if (!frag.body || !frag.body.trim()) continue;
    blocks.push({
      kind: "custom-fragment",
      title: frag.title || "Custom fragment",
      source: "tenant",
      origin: "tenant",
      editable: false,
      text: frag.body,
      note: `Injected by the applied solution (custom fragment \`${frag.id}\`).`,
    });
  }
  const onboardingOverridden = mainConfig.overrides.userOnboarding != null;
  blocks.push({
    kind: "user-onboarding",
    title: "User onboarding rule",
    source: "host",
    origin: "host",
    editable: false,
    text: onboardingOverridden
      ? mainConfig.overrides.userOnboarding!
      : formatUserOnboardingBlock(userMdExists(userHomeDir)),
    note: onboardingOverridden
      ? "Overridden by the applied solution (_tenant/config/main/user-onboarding.md)."
      : "Curates the per-user USER.md file. Behaviour adapts to whether USER.md is populated.",
  });

  // --- Workers ---
  const fsRecords = loadWorkerAgents(ctx.tenantId, ctx.home);
  const workers: WorkforceWorkerAgent[] = fsRecords.map((r) =>
    toWorkerEntry(r, toolsAll, skillsAll, ctx, userId, fragments, resolveOrigin),
  );

  // --- Plugin inventory rows ---
  const toolCountByPlugin = new Map<string, number>();
  for (const t of toolsAll) {
    toolCountByPlugin.set(
      t.pluginId,
      (toolCountByPlugin.get(t.pluginId) ?? 0) + 1,
    );
  }
  const skillCountByPlugin = new Map<string, number>();
  for (const s of skillsAll) {
    skillCountByPlugin.set(
      s.pluginId,
      (skillCountByPlugin.get(s.pluginId) ?? 0) + 1,
    );
  }
  const plugins: WorkforcePluginInfo[] = entries
    .map((e) => ({
      id: e.manifest.id,
      displayName: e.manifest.displayName ?? e.manifest.id,
      version: e.manifest.version ?? "0.0.0",
      description: e.manifest.description ?? "",
      origin:
        e.source === "builtin"
          ? ("builtin-plugin" as const)
          : ("tenant-plugin" as const),
      state: mapPluginState(e.state),
      failureReason: e.state === "failed" ? e.failedReason ?? null : null,
      toolCount: toolCountByPlugin.get(e.manifest.id) ?? 0,
      skillCount: skillCountByPlugin.get(e.manifest.id) ?? 0,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    tenantId: ctx.tenantId,
    userId,
    generatedAt: Date.now(),
    tianshuVersion,
    plugins,
    main: {
      brandName,
      defaultModelId,
      blocks,
      systemPrompt: renderedSystemPrompt,
      tools: mainTools,
      skills: mainSkills.map((s) => toSkillEntry(s, resolveOrigin)),
    },
    workers,
  };
}

function mapPluginState(
  state: string,
): "active" | "failed" | "disabled" | "loading" {
  if (state === "active" || state === "failed" || state === "disabled") {
    return state;
  }
  return "loading";
}

function filterScope(
  skills: readonly LoadedSkill[],
  audience: "main" | "worker",
): LoadedSkill[] {
  return skills.filter((s) => !s.scope || s.scope === audience);
}

function toSkillEntry(
  s: LoadedSkill,
  resolveOrigin: (pluginId: string) => WorkforceOrigin,
): WorkforceSkillEntry {
  return {
    name: s.name,
    description: s.description,
    pluginId: s.source.pluginId,
    scope: s.scope,
    relativePath: `${s.source.pluginId}/${s.source.contributionId}/SKILL.md`,
    // Always read the raw file (with frontmatter) so the skill
    // can be imported into another Tianshu instance. s.body is the
    // parsed body WITHOUT frontmatter, which breaks skill loader
    // on import ("frontmatter missing `name`").
    body: safeReadFile(s.filePath),
    origin: resolveOrigin(s.source.pluginId),
  };
}

function safeReadFile(p: string): string {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (err) {
    return `<!-- failed to read ${p}: ${
      err instanceof Error ? err.message : String(err)
    } -->`;
  }
}

function toWorkerEntry(
  r: WorkerAgentFsRecord,
  toolsAll: readonly WorkforceToolEntry[],
  skillsAll: readonly WorkforceSkillEntry[],
  ctx: TenantContext,
  userId: string,
  fragments: ReadonlyArray<{
    pluginId: string;
    pluginDisplayName: string;
    fragmentId: string;
    text: string;
  }>,
  resolveOrigin: (pluginId: string) => WorkforceOrigin,
): WorkforceWorkerAgent {
  const spec = r.spec;
  const toolsAllow = spec.toolsAllow ?? null;
  const tools =
    toolsAllow === null
      ? toolsAll.slice()
      : toolsAll.filter((t) => matchesAny(t.name, toolsAllow));
  // Merge global skills with per-worker tenant skills so
  // skillsAllow can find tenant-authored skills that were placed
  // under _tenant/config/workers/<slug>/skills/.
  const workerTenantSkills = loadTenantSkills({
    tenantId: ctx.tenantId,
    scope: { kind: "worker", workerKind: r.spec.kind ?? r.slug, slug: r.slug },
    onFailure: (f) =>
      log.warn(
        `[workforce-snapshot worker-skills:${r.slug}] ${f.filePath}: ${f.reason}`,
      ),
  });
  log.info(`worker ${r.slug}: ${workerTenantSkills.length} tenant skills found, names: [${workerTenantSkills.map(s => s.name).join(", ")}]`);
  const workerSkillByName = new Map<string, WorkforceSkillEntry>();
  for (const s of skillsAll) workerSkillByName.set(s.name, s);
  for (const s of workerTenantSkills) {
    workerSkillByName.set(s.name, toSkillEntry(s, resolveOrigin));
  }
  const mergedSkills = [...workerSkillByName.values()];
  const skillsAllow = spec.skillsAllow ?? null;
  const skills =
    skillsAllow === null
      ? mergedSkills.filter((s) => !s.scope || s.scope === "worker")
      : mergedSkills.filter((s) => skillsAllow.includes(s.name));

  // Worker block decomposition mirrors the worker prompt the
  // agent loop actually composes (see agent-loop.ts, the
  // req.systemPrompt branch). Order + sources kept in sync so
  // the studio shows what the worker really receives:
  //   1. SOUL.md            (editable, workspace)
  //   2. Runtime context    (read-only, host — per-turn dynamic)
  //   3. Execution bias     (overridable host text)
  //   4. Worker context     (editable, workspace files)
  //   5. Plugin fragments   (read-only, one per plugin)
  //   6. Available skills   (read-only, host — worker's skill set)
  const soul = r.systemPrompt ?? "";
  const blocks: WorkforcePromptBlock[] = [];
  blocks.push({
    kind: "worker-soul",
    title: "Worker SOUL.md",
    source: "workspace",
    origin: "workspace",
    editable: true,
    text: soul,
    note: `Sourced from _tenant/config/workers/${r.slug}/SOUL.md.`,
  });
  blocks.push({
    kind: "runtime-context",
    title: "Runtime context",
    source: "host",
    origin: "host",
    editable: false,
    text: formatRuntimeContextBlock({ tenantId: ctx.tenantId, userId }),
    note: "Time, timezone, host OS, identity. Refreshed every turn at runtime.",
  });
  // Per-worker execution-bias override: the agent loop reads the
  // worker's own agent.json pointer → execution-bias.md sidecar
  // (loadWorkerExecutionBiasOverride) and falls back to the host
  // default. Mirror that here so the worker's Reality view matches
  // the prompt it actually runs with after a Solution apply.
  const workerExecBias = loadWorkerExecutionBiasOverride(
    ctx.tenantId,
    r.slug,
    ctx.home,
  );
  const workerExecBiasOverridden = workerExecBias != null;
  blocks.push({
    kind: "execution-bias",
    title: "Execution bias",
    source: "host",
    origin: "host",
    editable: false,
    text: workerExecBiasOverridden
      ? workerExecBias
      : formatExecutionBiasBlock(),
    note: workerExecBiasOverridden
      ? `Overridden by the applied solution (_tenant/config/workers/${r.slug}/execution-bias.md).`
      : "Host-level behaviour rules — same text the main agent receives.",
  });
  const workerCtxBlock = formatWorkerAgentContextBlock(
    ctx.workspaceDir,
    ctx.userHomeDir(userId),
    r.slug,
  );
  if (workerCtxBlock) {
    blocks.push({
      kind: "worker-context",
      title: "Worker workspace context",
      source: "workspace",
      origin: "workspace",
      editable: true,
      text: workerCtxBlock,
      note: "Sourced from the worker's own AGENTS.md / MEMORY.md + the user's USER.md.",
    });
  }
  // Plugin fragments — one block per plugin, same as the main
  // agent. Workers see the same plugin guidance (how-to-use-tools).
  const fragmentsByPlugin = new Map<
    string,
    { displayName: string; texts: string[] }
  >();
  for (const f of fragments) {
    const cur = fragmentsByPlugin.get(f.pluginId);
    if (cur) cur.texts.push(f.text);
    else
      fragmentsByPlugin.set(f.pluginId, {
        displayName: f.pluginDisplayName,
        texts: [f.text],
      });
  }
  for (const [pluginId, info] of fragmentsByPlugin) {
    blocks.push({
      kind: "plugin-fragment",
      title: `${info.displayName} guidance`,
      source: `plugin:${pluginId}`,
      origin: resolveOrigin(pluginId),
      editable: false,
      text: info.texts.join("\n\n"),
      note: `Managed by plugin \`${pluginId}\` — disable the plugin to drop these rules.`,
    });
  }
  // Available skills — the worker's own skill set (already
  // filtered above). We render a lightweight reference list
  // rather than calling formatAvailableSkillsBlock (which needs
  // full LoadedSkill records for the tenant-config URIs); this
  // block is read-only context in the studio, the real
  // <available_skills> the worker receives is assembled by the
  // agent loop at run time.
  if (skills.length > 0) {
    const skillLines = [
      "<available_skills>",
      ...skills.map(
        (s) =>
          `  <skill><name>${s.name}</name><description>${s.description}</description></skill>`,
      ),
      "</available_skills>",
    ];
    blocks.push({
      kind: "available-skills",
      title: "Available skills catalogue",
      source: "host",
      origin: "host",
      editable: false,
      text: skillLines.join("\n"),
      note: "The worker's skill set. Toggle individual skills in the Skills picker below.",
    });
  }

  return {
    slug: r.slug,
    name: spec.displayName ?? r.slug,
    description: spec.description ?? null,
    kind: spec.kind ?? "unknown",
    source: spec.source ?? "user",
    enabled: spec.enabled !== false,
    modelId: spec.modelId ?? null,
    blocks,
    systemPrompt: soul,
    tools,
    skills,
  };
}
