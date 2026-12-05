// Plugin manifest validation. Hand-written validator over plain JSON
// to keep dependencies small. Mirrors the types declared in
// `@tianshu-ai/plugin-sdk/manifest.ts`.
//
// Throws PluginManifestError with a `pluginId` (when discoverable)
// and a list of accumulated issues so the discovery step can mark
// the manifest as failed instead of crashing the whole boot.

import type {
  AdminPageContribution,
  AgentSeedContribution,
  ApiRouteContribution,
  AttachmentRendererContribution,
  ComposerActionContribution,
  ContributesV1,
  PluginConfigField,
  PluginConfigFieldGroup,
  PluginConfigSchema,
  PluginManifest,
  RightPanelContribution,
  SandboxContribution,
  SkillContribution,
  SystemPromptFragmentContribution,
  ToolContribution,
  ToolDisplayContribution,
  ToolGroupContribution,
  SidebarSectionContribution,
  TopBarButtonContribution,
  WsMessageContribution,
} from "@tianshu-ai/plugin-sdk";
import { isCapabilityName } from "@tianshu-ai/plugin-sdk";

export class PluginManifestError extends Error {
  readonly code = "PLUGIN_MANIFEST_INVALID" as const;
  constructor(
    public readonly pluginId: string | null,
    public readonly issues: string[],
  ) {
    super(
      `manifest invalid${pluginId ? ` for ${pluginId}` : ""}: ${issues.join("; ")}`,
    );
    this.name = "PluginManifestError";
  }
}

const ID_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

interface Acc {
  issues: string[];
}

export function parseManifest(raw: unknown): PluginManifest {
  const acc: Acc = { issues: [] };
  if (!isPlainObject(raw)) {
    throw new PluginManifestError(null, ["manifest must be a JSON object"]);
  }

  const id = expectString(raw, "id", acc);
  if (id != null && !ID_RE.test(id)) {
    acc.issues.push(`id "${id}" must match ${ID_RE}`);
  }

  const version = expectString(raw, "version", acc);
  if (version != null && !SEMVER_RE.test(version)) {
    acc.issues.push(`version "${version}" must be semver`);
  }
  const displayName = expectString(raw, "displayName", acc);

  const description = optionalString(raw, "description", acc);
  const category = optionalString(raw, "category", acc);
  const exclusiveGroup = optionalString(raw, "exclusiveGroup", acc);
  const author = optionalString(raw, "author", acc);
  const license = optionalString(raw, "license", acc);
  const permissions = optionalStringArray(raw, "permissions", acc);
  const provides = optionalCapabilityArray(raw, "provides", acc);
  const requires = optionalCapabilityArray(raw, "requires", acc);
  const client = optionalEntryRef(raw, "client", acc);
  const server = optionalEntryRef(raw, "server", acc);
  const contributes = optionalContributes(raw.contributes, acc);
  const configSchema = optionalConfigSchema(raw.configSchema, acc);
  const setup = optionalSetupSpec(raw.setup, acc);
  const uiShell = optionalUiShell(raw.uiShell, acc);
  const maintenanceOnly = raw.maintenanceOnly === true ? true : undefined;

  // ADR-0004 §3: every capability listed in `provides[]` must be
  // backed by a real contribution. Today the only derivation rule
  // is sandbox.<kind> ← contributes.sandboxes[].kind. browser.cdp is
  // also accepted as it ships piggy-backed on a sandbox contribution
  // (the BrowserSidecar getter on SandboxRunner). We don't enforce
  // browser.cdp here — the registry sees the runner at activation
  // time and decides; missing the actual sidecar surfaces as a
  // failed activation, not a manifest error.
  if (provides && provides.length > 0) {
    const sandboxKinds = new Set(
      (contributes?.sandboxes ?? []).map((s) => s.kind),
    );
    for (const cap of provides) {
      // sandbox.taskPool is satisfied by exports.taskSandboxPool,
      // not by a contributes.sandboxes[].kind entry. The registry
      // checks the export at activation time; here we only need
      // to skip the contributes-based validation.
      if (cap === "sandbox.taskPool") continue;
      if (cap.startsWith("sandbox.")) {
        const kind = cap.slice("sandbox.".length);
        if (!sandboxKinds.has(kind as SandboxContribution["kind"])) {
          acc.issues.push(
            `declared provides["${cap}"] without a backing sandboxes[] contribution of kind=${kind}`,
          );
        }
      }
    }
  }

  if (acc.issues.length > 0) {
    throw new PluginManifestError(id ?? null, acc.issues);
  }

  return {
    id: id!,
    version: version!,
    displayName: displayName!,
    description,
    category,
    exclusiveGroup,
    author,
    license,
    permissions,
    provides,
    requires,
    client,
    server,
    contributes,
    configSchema,
    setup,
    uiShell,
    ...(maintenanceOnly ? { maintenanceOnly } : {}),
  };
}

/**
 * Parse the optional `uiShell` block (ADR-0005). A plugin with this
 * field replaces the entire frontend for any tenant that enables it.
 */
function optionalUiShell(
  value: unknown,
  acc: Acc,
): import("@tianshu-ai/plugin-sdk").PluginUiShell | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    acc.issues.push("uiShell must be an object");
    return undefined;
  }
  const dist = expectString(value, "dist", acc, "uiShell");
  if (dist == null) return undefined;
  const fallbackSpa = value.fallbackSpa !== false; // default true
  let devServer: { target: string } | undefined;
  if (value.devServer !== undefined && value.devServer !== null) {
    if (!isPlainObject(value.devServer)) {
      acc.issues.push("uiShell.devServer must be an object");
    } else {
      const target = expectString(value.devServer, "target", acc, "uiShell.devServer");
      if (target) devServer = { target };
    }
  }
  return { dist, fallbackSpa, devServer };
}

/**
 * Parse the optional `setup` block. Light-touch validation:
 * required structural fields are checked, but we let unknown
 * fields through so a newer plugin can ship extra metadata without
 * breaking older Tianshu hosts.
 */
function optionalSetupSpec(value: unknown, acc: Acc) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    acc.issues.push("setup must be an object");
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.requirements)) {
    acc.issues.push("setup.requirements must be an array");
    return undefined;
  }
  const requirements: import("@tianshu-ai/plugin-sdk").PluginSetupRequirement[] = [];
  for (let i = 0; i < obj.requirements.length; i++) {
    const r = obj.requirements[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      acc.issues.push(`setup.requirements[${i}] must be an object`);
      continue;
    }
    const rec = r as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) {
      acc.issues.push(`setup.requirements[${i}].id must be a non-empty string`);
      continue;
    }
    if (typeof rec.label !== "string" || !rec.label) {
      acc.issues.push(`setup.requirements[${i}].label must be a non-empty string`);
      continue;
    }
    if (
      rec.severity !== "required" &&
      rec.severity !== "recommended" &&
      rec.severity !== "optional"
    ) {
      acc.issues.push(
        `setup.requirements[${i}].severity must be "required" | "recommended" | "optional"`,
      );
      continue;
    }
    if (!Array.isArray(rec.verify) || rec.verify.length === 0) {
      acc.issues.push(
        `setup.requirements[${i}].verify must be a non-empty array of commands`,
      );
      continue;
    }
    const verify = parseCommands(rec.verify, `setup.requirements[${i}].verify`, acc);
    const install = Array.isArray(rec.install)
      ? rec.install
          .map((inst, j) => {
            if (!inst || typeof inst !== "object" || Array.isArray(inst)) {
              acc.issues.push(
                `setup.requirements[${i}].install[${j}] must be an object`,
              );
              return null;
            }
            const ir = inst as Record<string, unknown>;
            if (typeof ir.label !== "string" || !ir.label) {
              acc.issues.push(
                `setup.requirements[${i}].install[${j}].label must be a non-empty string`,
              );
              return null;
            }
            if (!Array.isArray(ir.steps) || ir.steps.length === 0) {
              acc.issues.push(
                `setup.requirements[${i}].install[${j}].steps must be a non-empty array`,
              );
              return null;
            }
            const steps = parseCommands(
              ir.steps,
              `setup.requirements[${i}].install[${j}].steps`,
              acc,
            );
            return {
              label: ir.label,
              description: typeof ir.description === "string" ? ir.description : undefined,
              steps,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
      : undefined;
    requirements.push({
      id: rec.id,
      label: rec.label,
      description: typeof rec.description === "string" ? rec.description : undefined,
      severity: rec.severity,
      verify,
      install,
    });
  }
  return {
    summary: typeof obj.summary === "string" ? obj.summary : undefined,
    docs: typeof obj.docs === "string" ? obj.docs : undefined,
    requirements,
  };
}

function parseCommands(
  raw: unknown[],
  path: string,
  acc: Acc,
): import("@tianshu-ai/plugin-sdk").PluginSetupCommand[] {
  const out: import("@tianshu-ai/plugin-sdk").PluginSetupCommand[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      acc.issues.push(`${path}[${i}] must be an object`);
      continue;
    }
    const cr = c as Record<string, unknown>;
    if (typeof cr.cmd !== "string" || !cr.cmd) {
      acc.issues.push(`${path}[${i}].cmd must be a non-empty string`);
      continue;
    }
    let os:
      | Array<"darwin" | "linux" | "win32">
      | undefined;
    if (cr.os !== undefined) {
      if (!Array.isArray(cr.os)) {
        acc.issues.push(`${path}[${i}].os must be an array if present`);
      } else {
        os = [];
        for (const p of cr.os) {
          if (p === "darwin" || p === "linux" || p === "win32") {
            os.push(p);
          } else {
            acc.issues.push(
              `${path}[${i}].os entries must be one of "darwin" | "linux" | "win32" (got ${JSON.stringify(p)})`,
            );
          }
        }
      }
    }
    out.push({
      cmd: cr.cmd,
      os,
      note: typeof cr.note === "string" ? cr.note : undefined,
    });
  }
  return out;
}

function optionalConfigSchema(
  raw: unknown,
  acc: Acc,
): PluginConfigSchema | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    acc.issues.push("configSchema must be an object");
    return undefined;
  }
  const obj = raw as { fields?: unknown; customUI?: unknown };
  const customUI = typeof obj.customUI === "string" ? obj.customUI : undefined;
  if (!Array.isArray(obj.fields)) {
    acc.issues.push("configSchema.fields must be an array");
    return { fields: [], ...(customUI ? { customUI } : {}) };
  }
  const fields: PluginConfigField[] = [];
  for (let i = 0; i < obj.fields.length; i++) {
    const f = obj.fields[i] as Record<string, unknown>;
    if (!f || typeof f !== "object") {
      acc.issues.push(`configSchema.fields[${i}] must be an object`);
      continue;
    }
    if (typeof f.key !== "string" || !f.key) {
      acc.issues.push(`configSchema.fields[${i}].key must be a non-empty string`);
      continue;
    }
    if (typeof f.label !== "string" || !f.label) {
      acc.issues.push(`configSchema.fields[${i}].label must be a non-empty string`);
      continue;
    }
    const group = parseConfigFieldGroup(f.group, `configSchema.fields[${i}].group`, acc);
    if (f.kind === "boolean") {
      fields.push({
        kind: "boolean",
        key: f.key,
        label: f.label,
        description: typeof f.description === "string" ? f.description : undefined,
        default: typeof f.default === "boolean" ? f.default : undefined,
        group,
      });
    } else if (f.kind === "number") {
      fields.push({
        kind: "number",
        key: f.key,
        label: f.label,
        description: typeof f.description === "string" ? f.description : undefined,
        default: typeof f.default === "number" ? f.default : undefined,
        min: typeof f.min === "number" ? f.min : undefined,
        max: typeof f.max === "number" ? f.max : undefined,
        step: typeof f.step === "number" ? f.step : undefined,
        unit: typeof f.unit === "string" ? f.unit : undefined,
        group,
      });
    } else if (f.kind === "string") {
      fields.push({
        kind: "string",
        key: f.key,
        label: f.label,
        description: typeof f.description === "string" ? f.description : undefined,
        default: typeof f.default === "string" ? f.default : undefined,
        placeholder: typeof f.placeholder === "string" ? f.placeholder : undefined,
        multiline: f.multiline === true,
        group,
      });
    } else if (f.kind === "secret") {
      fields.push({
        kind: "secret",
        key: f.key,
        label: f.label,
        description: typeof f.description === "string" ? f.description : undefined,
        placeholder: typeof f.placeholder === "string" ? f.placeholder : undefined,
        group,
      });
    } else if (f.kind === "select") {
      const rawOptions = Array.isArray(f.options) ? f.options : [];
      const options: Array<{ label: string; value: string }> = [];
      for (let j = 0; j < rawOptions.length; j++) {
        const o = rawOptions[j] as Record<string, unknown>;
        if (
          o &&
          typeof o === "object" &&
          typeof o.value === "string" &&
          typeof o.label === "string"
        ) {
          options.push({ label: o.label, value: o.value });
        } else {
          acc.issues.push(
            `configSchema.fields[${i}].options[${j}] must be { label: string, value: string }`,
          );
        }
      }
      const optionsSource =
        f.optionsSource === "embedding-models"
          ? "embedding-models"
          : typeof f.optionsSource === "string" && f.optionsSource.startsWith("api:")
            ? f.optionsSource
            : undefined;
      // Static options are required UNLESS the field declares a dynamic
      // optionsSource (the host fills options in before serving).
      if (options.length === 0 && !optionsSource) {
        acc.issues.push(
          `configSchema.fields[${i}].options must contain at least one option`,
        );
        continue;
      }
      fields.push({
        kind: "select",
        key: f.key,
        label: f.label,
        description: typeof f.description === "string" ? f.description : undefined,
        default: typeof f.default === "string" ? f.default : undefined,
        options,
        ...(optionsSource ? { optionsSource: optionsSource as "embedding-models" | `api:${string}` } : {}),
        group,
      });
    } else {
      acc.issues.push(
        `configSchema.fields[${i}].kind must be "boolean" | "number" | "string" | "secret" | "select"`,
      );
    }
  }
  return { fields, ...(customUI ? { customUI } : {}) };
}

function parseConfigFieldGroup(
  raw: unknown,
  ctx: string,
  acc: Acc,
): PluginConfigFieldGroup | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} must be an object`);
    return undefined;
  }
  const id = typeof raw.id === "string" ? raw.id : null;
  const label = typeof raw.label === "string" ? raw.label : null;
  if (!id || !label) {
    acc.issues.push(`${ctx} must include string id and label`);
    return undefined;
  }
  const out: PluginConfigFieldGroup = { id, label };
  if (typeof raw.badge === "string" && raw.badge.length > 0) {
    out.badge = raw.badge;
  }
  if (typeof raw.description === "string" && raw.description.length > 0) {
    out.description = raw.description;
  }
  return out;
}

function optionalCapabilityArray(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
): string[] | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    acc.issues.push(`${key} must be an array of capability strings`);
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (typeof item !== "string") {
      acc.issues.push(`${key}[${i}] must be a string`);
      continue;
    }
    if (!isCapabilityName(item)) {
      acc.issues.push(
        `${key}[${i}] "${item}" is not a known capability (see KNOWN_CAPABILITIES in @tianshu-ai/plugin-sdk)`,
      );
      continue;
    }
    if (seen.has(item)) {
      acc.issues.push(`${key}[${i}] "${item}" listed more than once`);
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function optionalContributes(raw: unknown, acc: Acc): ContributesV1 | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    acc.issues.push("contributes must be an object");
    return undefined;
  }

  const out: ContributesV1 = {};

  if ("topBarButtons" in raw) {
    out.topBarButtons = parseArray(raw.topBarButtons, "topBarButtons", acc, parseTopBarButton);
  }
  if ("rightPanels" in raw) {
    out.rightPanels = parseArray(raw.rightPanels, "rightPanels", acc, parseRightPanel);
  }
  if ("sidebarSections" in raw) {
    out.sidebarSections = parseArray(
      raw.sidebarSections,
      "sidebarSections",
      acc,
      parseSidebarSection,
    );
  }
  if ("adminPages" in raw) {
    out.adminPages = parseArray(raw.adminPages, "adminPages", acc, parseAdminPage);
  }
  if ("sandboxes" in raw) {
    out.sandboxes = parseArray(raw.sandboxes, "sandboxes", acc, parseSandbox);
  }
  if ("toolGroups" in raw) {
    out.toolGroups = parseArray(raw.toolGroups, "toolGroups", acc, parseToolGroup);
  }
  if ("tools" in raw) {
    out.tools = parseArray(raw.tools, "tools", acc, parseTool);
  }
  if ("toolsets" in raw) {
    out.toolsets = parseArray(raw.toolsets, "toolsets", acc, parseToolset);
  }
  if ("skills" in raw) {
    out.skills = parseArray(raw.skills, "skills", acc, parseSkill);
  }
  if ("agentSeeds" in raw) {
    out.agentSeeds = parseArray(
      raw.agentSeeds,
      "agentSeeds",
      acc,
      parseAgentSeed,
    );
  }
  if ("systemPromptFragments" in raw) {
    out.systemPromptFragments = parseArray(
      raw.systemPromptFragments,
      "systemPromptFragments",
      acc,
      parseSystemPromptFragment,
    );
  }
  if ("composerActions" in raw) {
    out.composerActions = parseArray(
      raw.composerActions,
      "composerActions",
      acc,
      parseComposerAction,
    );
  }
  if ("attachmentRenderers" in raw) {
    out.attachmentRenderers = parseArray(
      raw.attachmentRenderers,
      "attachmentRenderers",
      acc,
      parseAttachmentRenderer,
    );
  }
  if ("apiRoutes" in raw) {
    out.apiRoutes = parseArray(raw.apiRoutes, "apiRoutes", acc, parseApiRoute);
  }
  if ("channels" in raw) {
    out.channels = parseArray(raw.channels, "channels", acc, parseChannel);
  }
  if ("styles" in raw) {
    // Paths relative to the plugin's dist/. Kept as plain strings: they are
    // served as static files, not interpreted.
    // Each entry is a bare relative path like "client.css". expectString
    // reads a property off an object, so wrap the value under a sentinel
    // key rather than passing the name of a key that does not exist.
    out.styles = parseArray(raw.styles, "styles", acc, (v, ctx2, acc2) => {
      const str = expectString({ value: v }, "value", acc2, ctx2);
      return str == null ? null : str;
    });
  }
  if ("wsMessages" in raw) {
    out.wsMessages = parseArray(raw.wsMessages, "wsMessages", acc, parseWsMessage);
  }
  if ("toolDisplay" in raw) {
    out.toolDisplay = parseArray(raw.toolDisplay, "toolDisplay", acc, parseToolDisplay);
  }
  // `commands` slot was declared in ADR-0003 §5 but never wired
  // through to a UI; chore-ai/plugin-sdk-cleanup removed it. If a
  // manifest still carries `commands`, ignore it silently — we
  // don't want to fail-load existing plugins for an obsolete slot.

  return out;
}

function parseTopBarButton(raw: unknown, ctx: string, acc: Acc): TopBarButtonContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const icon = expectString(raw, "icon", acc, ctx);
  const tooltip = optionalString(raw, "tooltip", acc, ctx);
  const opensPanel = optionalString(raw, "opensPanel", acc, ctx);
  const order = optionalNumber(raw, "order", acc, ctx);
  if (id == null || icon == null) return null;
  return { id, icon, tooltip, opensPanel, order };
}

function parseRightPanel(raw: unknown, ctx: string, acc: Acc): RightPanelContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const displayName = expectString(raw, "displayName", acc, ctx);
  const component = expectString(raw, "component", acc, ctx);
  if (id == null || displayName == null || component == null) return null;
  return { id, displayName, component };
}

function parseAdminPage(raw: unknown, ctx: string, acc: Acc): AdminPageContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const displayName = expectString(raw, "displayName", acc, ctx);
  const component = expectString(raw, "component", acc, ctx);
  const icon = optionalString(raw, "icon", acc, ctx);
  const order = optionalNumber(raw, "order", acc, ctx);
  const group = optionalString(raw, "group", acc, ctx);
  if (id == null || displayName == null || component == null) return null;
  return { id, displayName, component, icon, order, group };
}

const SANDBOX_KINDS = new Set<SandboxContribution["kind"]>(["shell"]);

function parseTool(raw: unknown, ctx: string, acc: Acc): ToolContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const moduleKey = expectString(raw, "module", acc, ctx);
  if (id == null || moduleKey == null) return null;
  const rawAccess = isPlainObject(raw) ? (raw as { access?: unknown }).access : undefined;
  const access: "member" | "admin" = rawAccess === "admin" ? "admin" : "member";
  // Lazy tool loading: optional tier + group fields.
  const rawTier = (raw as { tier?: unknown }).tier;
  const tier: "core" | "ondemand" | undefined =
    rawTier === "ondemand" ? "ondemand" : rawTier === "core" ? "core" : undefined;
  const group = optionalString(raw, "group", acc, ctx);
  if (tier === "ondemand" && !group) {
    acc.issues.push(`${ctx} tier="ondemand" requires a group field`);
  }
  return {
    id,
    module: moduleKey,
    access,
    ...(tier ? { tier } : {}),
    ...(group ? { group } : {}),
  };
}

function parseToolGroup(
  raw: unknown,
  ctx: string,
  acc: Acc,
): ToolGroupContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const description = expectString(raw, "description", acc, ctx);
  if (id == null || description == null) return null;
  return { id, description };
}

function parseChannel(
  raw: unknown,
  ctx: string,
  acc: Acc,
): import("@tianshu-ai/plugin-sdk").ChannelContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const displayName = expectString(raw, "displayName", acc, ctx);
  const moduleKey = expectString(raw, "module", acc, ctx);
  if (id == null || displayName == null || moduleKey == null) return null;
  const since = optionalString(raw, "since", acc, ctx);
  return { id, displayName, module: moduleKey, since: since ?? undefined };
}

function parseToolset(
  raw: unknown,
  ctx: string,
  acc: Acc,
): import("@tianshu-ai/plugin-sdk").ToolsetContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const moduleKey = expectString(raw, "module", acc, ctx);
  if (id == null || moduleKey == null) return null;
  const displayName =
    "displayName" in raw ? expectString(raw, "displayName", acc, ctx) ?? undefined : undefined;
  return { id, module: moduleKey, displayName };
}

function parseSkill(raw: unknown, ctx: string, acc: Acc): SkillContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const skillPath = expectString(raw, "path", acc, ctx);
  if (id == null || skillPath == null) return null;
  const vars = isPlainObject((raw as Record<string, unknown>).vars)
    ? (raw as Record<string, unknown>).vars as Record<string, string>
    : undefined;
  return { id, path: skillPath, ...(vars ? { vars } : {}) };
}

function parseAgentSeed(
  raw: unknown,
  ctx: string,
  acc: Acc,
): AgentSeedContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const seedPath = expectString(raw, "path", acc, ctx);
  if (id == null || seedPath == null) return null;
  return { id, path: seedPath };
}

function parseSystemPromptFragment(
  raw: unknown,
  ctx: string,
  acc: Acc,
): SystemPromptFragmentContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  if (id == null) return null;
  // A fragment is either fixed text or the name of a renderer the plugin
  // registers on its server entry. Dynamic fragments run per turn so the
  // prompt can reflect current data (a wiki index, live services) instead
  // of whatever was true at build time.
  const dynamic =
    typeof raw.dynamic === "string" && raw.dynamic.trim() ? raw.dynamic.trim() : undefined;
  if (dynamic) return { id, dynamic };
  const text = expectString(raw, "text", acc, ctx);
  if (text == null) return null;
  return { id, text };
}

function parseSandbox(raw: unknown, ctx: string, acc: Acc): SandboxContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const kind = expectString(raw, "kind", acc, ctx);
  const displayName = expectString(raw, "displayName", acc, ctx);
  const moduleKey = expectString(raw, "module", acc, ctx);
  if (kind != null && !SANDBOX_KINDS.has(kind as SandboxContribution["kind"])) {
    acc.issues.push(
      `${ctx}.kind "${kind}" must be one of ${[...SANDBOX_KINDS].join(", ")}`,
    );
    return null;
  }
  if (id == null || kind == null || displayName == null || moduleKey == null) return null;
  return {
    id,
    kind: kind as SandboxContribution["kind"],
    displayName,
    module: moduleKey,
  };
}

function parseComposerAction(
  raw: unknown,
  ctx: string,
  acc: Acc,
): ComposerActionContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const component = expectString(raw, "component", acc, ctx);
  const icon = optionalString(raw, "icon", acc, ctx);
  const tooltip = optionalString(raw, "tooltip", acc, ctx);
  const order = optionalNumber(raw, "order", acc, ctx);
  if (id == null || component == null) return null;
  return { id, component, icon, tooltip, order };
}

function parseAttachmentRenderer(
  raw: unknown,
  ctx: string,
  acc: Acc,
): AttachmentRendererContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const component = expectString(raw, "component", acc, ctx);
  const mimePattern = expectString(raw, "mimePattern", acc, ctx);
  const order = optionalNumber(raw, "order", acc, ctx);
  if (id == null || component == null || mimePattern == null) return null;
  // Reject anything that's not one of the three supported forms.
  // We validate eagerly so a bad pattern fails fast at boot rather
  // than silently never matching.
  if (!isValidMimePattern(mimePattern)) {
    acc.issues.push(
      `${ctx}.mimePattern "${mimePattern}" must be "<type>/<subtype>", "<type>/*", or "*\u2009/ *"`,
    );
    return null;
  }
  return { id, component, mimePattern, order };
}

function isValidMimePattern(p: string): boolean {
  if (p === "*/*") return true;
  // type/* or type/subtype — simple grammar, no parameters.
  return /^[A-Za-z0-9!#$&^_.+-]+\/(\*|[A-Za-z0-9!#$&^_.+-]+)$/.test(p);
}

function parseSidebarSection(
  raw: unknown,
  ctx: string,
  acc: Acc,
): SidebarSectionContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const id = expectString(raw, "id", acc, ctx);
  const displayName = expectString(raw, "displayName", acc, ctx);
  const component = expectString(raw, "component", acc, ctx);
  const after = optionalString(raw, "after", acc, ctx);
  const order = optionalNumber(raw, "order", acc, ctx);
  if (id == null || displayName == null || component == null) return null;
  return { id, displayName, component, after, order };
}

function parseApiRoute(raw: unknown, ctx: string, acc: Acc): ApiRouteContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const method = expectString(raw, "method", acc, ctx);
  const pathStr = expectString(raw, "path", acc, ctx);
  const handler = expectString(raw, "handler", acc, ctx);
  if (method != null && !HTTP_METHODS.has(method)) {
    acc.issues.push(`${ctx}.method "${method}" must be one of ${[...HTTP_METHODS].join(",")}`);
    return null;
  }
  if (pathStr != null && !pathStr.startsWith("/")) {
    acc.issues.push(`${ctx}.path "${pathStr}" must start with "/"`);
    return null;
  }
  if (method == null || pathStr == null || handler == null) return null;
  // Optional access level. Anything other than "admin" (incl. absent /
  // invalid) falls back to "member" — the safe-for-usage default that
  // preserves existing member behaviour; config routes opt into "admin".
  const rawAccess = isPlainObject(raw) ? (raw as { access?: unknown }).access : undefined;
  const access: "member" | "admin" = rawAccess === "admin" ? "admin" : "member";
  return {
    method: method as ApiRouteContribution["method"],
    path: pathStr,
    handler,
    access,
  };
}

const TOOL_DISPLAY_INPUT_FORMATS = new Set(["terminal", "key-value", "sql", "code", "hidden"]);
const TOOL_DISPLAY_OUTPUT_FORMATS = new Set(["terminal", "markdown", "table", "json", "code", "files", "plain"]);

function parseToolDisplay(
  raw: unknown,
  ctx: string,
  acc: Acc,
): ToolDisplayContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const tool = expectString(raw, "tool", acc, ctx);
  if (tool == null) return null;

  let input: ToolDisplayContribution["input"];
  if (raw.input !== undefined && raw.input !== null) {
    if (!isPlainObject(raw.input)) {
      acc.issues.push(`${ctx}.input must be an object`);
    } else {
      const fmt = expectString(raw.input, "format", acc, `${ctx}.input`);
      if (fmt != null && !TOOL_DISPLAY_INPUT_FORMATS.has(fmt)) {
        acc.issues.push(
          `${ctx}.input.format "${fmt}" must be one of ${[...TOOL_DISPLAY_INPUT_FORMATS].join(", ")}`,
        );
      } else if (fmt != null) {
        input = {
          format: fmt as NonNullable<ToolDisplayContribution["input"]>["format"],
          labels: optionalStringRecord(raw.input, "labels", acc, `${ctx}.input`),
          pick: optionalStringArray(raw.input as Record<string, unknown>, "pick", acc),
          omit: optionalStringArray(raw.input as Record<string, unknown>, "omit", acc),
        };
      }
    }
  }

  let output: ToolDisplayContribution["output"];
  if (raw.output !== undefined && raw.output !== null) {
    if (!isPlainObject(raw.output)) {
      acc.issues.push(`${ctx}.output must be an object`);
    } else {
      const fmt = expectString(raw.output, "format", acc, `${ctx}.output`);
      if (fmt != null && !TOOL_DISPLAY_OUTPUT_FORMATS.has(fmt)) {
        acc.issues.push(
          `${ctx}.output.format "${fmt}" must be one of ${[...TOOL_DISPLAY_OUTPUT_FORMATS].join(", ")}`,
        );
      } else if (fmt != null) {
        output = {
          format: fmt as NonNullable<ToolDisplayContribution["output"]>["format"],
          extract: optionalString(raw.output, "extract", acc, `${ctx}.output`),
          language: optionalString(raw.output, "language", acc, `${ctx}.output`),
        };
      }
    }
  }

  return { tool, input, output };
}

function optionalStringRecord(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
  ctx?: string,
): Record<string, string> | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!isPlainObject(v)) {
    acc.issues.push(`${ctx ? `${ctx}.` : ""}${key} must be an object`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string") {
      acc.issues.push(`${ctx ? `${ctx}.` : ""}${key}.${k} must be a string`);
      continue;
    }
    out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseWsMessage(raw: unknown, ctx: string, acc: Acc): WsMessageContribution | null {
  if (!isPlainObject(raw)) {
    acc.issues.push(`${ctx} entry must be an object`);
    return null;
  }
  const type = expectString(raw, "type", acc, ctx);
  const handler = expectString(raw, "handler", acc, ctx);
  if (type == null || handler == null) return null;
  return { type, handler };
}

// ─── tiny helpers ──────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function expectString(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
  ctx?: string,
): string | undefined {
  const v = raw[key];
  if (typeof v !== "string" || v.length === 0) {
    acc.issues.push(`${ctx ? `${ctx}.` : ""}${key} must be a non-empty string`);
    return undefined;
  }
  return v;
}

function optionalString(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
  ctx?: string,
): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    acc.issues.push(`${ctx ? `${ctx}.` : ""}${key} must be a string`);
    return undefined;
  }
  return v;
}

function optionalNumber(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
  ctx?: string,
): number | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    acc.issues.push(`${ctx ? `${ctx}.` : ""}${key} must be a finite number`);
    return undefined;
  }
  return v;
}

function optionalStringArray(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
): string[] | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    acc.issues.push(`${key} must be an array of strings`);
    return undefined;
  }
  return v as string[];
}

function optionalEntryRef(
  raw: Record<string, unknown>,
  key: string,
  acc: Acc,
): { entry: string } | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!isPlainObject(v)) {
    acc.issues.push(`${key} must be an object`);
    return undefined;
  }
  const entry = expectString(v, "entry", acc, key);
  if (entry == null) return undefined;
  return { entry };
}

function parseArray<T>(
  raw: unknown,
  ctx: string,
  acc: Acc,
  fn: (item: unknown, ctx: string, acc: Acc) => T | null,
): T[] {
  if (!Array.isArray(raw)) {
    acc.issues.push(`${ctx} must be an array`);
    return [];
  }
  const out: T[] = [];
  raw.forEach((item, i) => {
    const parsed = fn(item, `${ctx}[${i}]`, acc);
    if (parsed) out.push(parsed);
  });
  return out;
}
