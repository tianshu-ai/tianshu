// Plugin manifest types (ADR-0003 §5).
//
// We deliberately keep these as plain TS interfaces — no schema lib in
// v0. Validation in `core/plugins/manifest.ts` checks the same shape at
// runtime.

export interface PluginManifest {
  /** ^[a-z0-9][a-z0-9-]{1,30}$ */
  id: string;
  /** semver */
  version: string;
  displayName: string;
  description?: string;
  /**
   * Optional grouping key for the Plugin Manager UI. Free-form
   * string; plugins with the same value are shown under one section.
   * Unset → grouped under "Other". Recommended values (host uses
   * these for section ordering + i18n): "runtime", "agents",
   * "knowledge", "automation", "channels".
   */
  category?: string;
  /**
   * When true, this plugin is only visible and auto-enabled in the
   * maintenance tenant (`SETUP_TENANT_ID`). Normal tenants never
   * see it in the Plugin Manager and cannot enable it. Used for
   * host-level diagnostic surfaces (e.g. the System Doctor panel)
   * that only make sense during setup / maintenance.
   */
  maintenanceOnly?: boolean;
  /**
   * Optional mutual-exclusion group. At most one plugin per group may
   * be enabled in a tenant at a time — enabling one auto-disables the
   * others in the same group (radio-button behaviour). Use this for
   * interchangeable backends whose overlap isn't captured by an
   * exclusive `provides[]` capability. Example: the shell backends
   * (microsandbox, openshell, reverse-mcp/Local Bridge) all share
   * `exclusiveGroup: "shell"` — only one may serve shell at a time,
   * even though Local Bridge provides its shell via reverse-MCP
   * rather than a `sandbox.shell` capability.
   */
  exclusiveGroup?: string;
  /**
   * Restrict this plugin to specific platforms. When set, the plugin
   * is only loaded on matching `process.platform` values — on other
   * OSes, discovery marks it as `state: "unsupported"` with a reason
   * that the Plugin Manager UI can display.
   *
   * Values match Node's `process.platform`: `"darwin"`, `"linux"`,
   * `"win32"`. Omitted or empty = available everywhere.
   *
   * Example: `["darwin", "linux"]` — available on macOS and Linux,
   * skipped on Windows.
   */
  platforms?: string[];
  author?: string;
  license?: string;
  /**
   * Declarative permission strings.
   *
   * ⚠️ **NOT enforced in v0.** Plugins run with full host privileges:
   * they share the tenant DB, the workspace filesystem, and the
   * tenant config write surface with each other. The host does not
   * sandbox plugins from each other and does not check this list
   * before granting access to anything. Authoring plugins as if
   * these were enforced is fine — it documents intent for the user
   * — but **never trust this list as a security boundary**.
   *
   * Real enforcement (capability gating, route ACLs, plugin-vs-plugin
   * isolation) lands when the catalog ships third-party plugins;
   * see `docs/architecture/plugins.md` §"Trust model".
   */
  permissions?: string[];
  /**
   * Capabilities (ADR-0004 §3) this plugin claims to provide. Each
   * entry must be a member of `KNOWN_CAPABILITIES` and must be
   * backed by an actual `contributes.*` entry. Validated at
   * activation time.
   */
  provides?: string[];
  /**
   * Capabilities (ADR-0004 §5) this plugin needs from some other
   * active plugin in the same tenant (or from itself, if it both
   * provides and requires). Each entry must be a member of
   * `KNOWN_CAPABILITIES`.
   */
  requires?: string[];
  client?: PluginEntryRef;
  server?: PluginEntryRef;
  contributes?: ContributesV1;
  /**
   * UI Shell override (ADR-0005). When present, this plugin replaces
   * the **entire frontend** for any tenant that enables it. The
   * server serves the plugin's built SPA instead of the default
   * `@tianshu/web` bundle.
   *
   * Constraints:
   * - At most ONE uiShell plugin may be active per tenant. Enabling
   *   a second one fails activation with a conflict error.
   * - The shell SPA talks to the same `/api/*` and `/ws` endpoints;
   *   backend behaviour is unchanged.
   * - `contributes` (API routes, tools, etc.) still works — a shell
   *   plugin can contribute server-side logic alongside its UI.
   * - In dev mode, set `devServer.target` to proxy to an external
   *   vite/webpack dev server for HMR.
   */
  uiShell?: PluginUiShell;
  /**
   * Optional declarative schema for the plugin's own config
   * (`tenant config.plugins.<id>.config`). When present the host
   * exposes a config form in the Plugin Manager UI; users edit
   * fields, host writes back via `PATCH /api/plugins/:id`.
   *
   * Field kinds we currently support:
   *   - boolean : checkbox
   *   - number  : number input (with optional `min`, `max`, `step`)
   *   - string  : single-line text input
   *
   * The schema is intentionally tiny — anything richer should land
   * in a dedicated admin page contribution. The values are passed
   * verbatim to the plugin via `PluginContext.pluginConfig`.
   */
  configSchema?: PluginConfigSchema;
  /**
   * Optional declarative setup spec. When present, the setup
   * agent (`tianshu setup`) and the `run_doctor` tool surface a
   * dedicated section for this plugin: which prerequisites it
   * needs on the host, how to install them, and how to verify
   * they are present.
   *
   * Plugins SHOULD ship a setup spec for any host-side
   * dependency that is not bundled in the npm tarball — native
   * binaries on $PATH, system services, container runtimes,
   * cached images, etc. Plugins that need nothing beyond npm
   * (`@tianshu-builtin/plugin-files`, `web-search`) can omit
   * this entirely.
   */
  setup?: PluginSetupSpec;
}

/**
 * Per-plugin setup declaration. Read by `tianshu doctor` and the
 * `tianshu setup` agent to assemble guided installation/verification
 * workflows without each plugin having to hand-write CLI code.
 *
 * Design notes:
 *   - Spec is intentionally OS-flat: every check just gets a shell
 *     command. The agent / doctor render the same spec on macOS,
 *     Linux, and (eventually) Windows; the plugin author tags
 *     OS-specific commands via `os` when needed and the runner
 *     filters by `process.platform`.
 *   - All commands run on the host (NOT inside any sandbox — the
 *     point is to check whether the host is ready to run a
 *     sandbox at all).
 *   - The setup agent NEVER auto-executes mutating install steps;
 *     it shows them to the user and waits for confirmation. The
 *     read-only `verify` commands can run silently.
 */
export interface PluginUiShell {
  /**
   * Directory containing the built SPA (index.html + assets),
   * relative to the plugin directory. The server serves these
   * files for the tenant instead of the default web dist.
   */
  dist: string;
  /**
   * When true (default), any non-API GET request that doesn't
   * match a static file returns index.html (standard SPA
   * fallback). Set to false for multi-page or SSR setups where
   * only exact file matches should be served.
   */
  fallbackSpa?: boolean;
  /**
   * Dev-mode proxy target. When set AND the plugin directory
   * does not contain a built `dist/index.html`, the server
   * proxies non-API requests to this URL instead of serving
   * static files. Enables HMR with an external dev server.
   *
   * Only used when `process.env.NODE_ENV !== "production"`.
   */
  devServer?: {
    target: string;
  };
}

export interface PluginSetupSpec {
  /**
   * One-paragraph summary the setup agent shows before listing
   * prerequisites. Keep under 280 chars; longer prose belongs in
   * the plugin README.
   */
  summary?: string;
  /** Link to the plugin README / docs for the long version. */
  docs?: string;
  /** Ordered list of host requirements. Order matters for the
   *  agent's rendered checklist. */
  requirements: PluginSetupRequirement[];
}

export interface PluginSetupRequirement {
  /** Stable id (e.g. "docker-daemon", "openshell-cli"). Used in
   *  diagnostic output and as a stable key when the doctor caches
   *  state. */
  id: string;
  /** Human-friendly label ("Docker daemon", "openshell CLI"). */
  label: string;
  /** One-line description shown next to the label. */
  description?: string;
  /** Whether the plugin will refuse to activate without this.
   *  `recommended` means the plugin works but with reduced
   *  functionality; `optional` is purely informational. */
  severity: "required" | "recommended" | "optional";
  /** Read-only shell command(s) that probe whether the
   *  requirement is satisfied. Each entry is run in order; the
   *  first to exit 0 marks the requirement satisfied. The
   *  agent / doctor MUST treat these as side-effect-free —
   *  authors should write them with that in mind (`--version`,
   *  `command -v`, `docker info`, etc.). */
  verify: PluginSetupCommand[];
  /** Install instructions for when verify fails. Multiple entries
   *  describe alternative install paths (homebrew, package
   *  manager, manual tarball); the agent shows them all and lets
   *  the user pick. These commands are NEVER auto-executed — the
   *  agent renders them and waits for the user. */
  install?: PluginSetupInstall[];
}

export interface PluginSetupCommand {
  /** Shell command, run via `/bin/sh -c` (POSIX) or `cmd /c`
   *  (Windows). The runner expands `${HOME}` and `${PATH}` but
   *  does not run a full shell init — keep commands self-
   *  contained. */
  cmd: string;
  /** Restrict this command to specific platforms. Matches
   *  Node's `process.platform`: "darwin", "linux", "win32".
   *  Omit for cross-platform commands. */
  os?: Array<"darwin" | "linux" | "win32">;
  /** Optional explanatory text rendered alongside the command.
   *  E.g. "This expects Docker Desktop 4.x or newer". */
  note?: string;
}

export interface PluginSetupInstall {
  /** Short label for this install path ("Homebrew", "GitHub
   *  release", "cargo install", "apt"). */
  label: string;
  /** Commands to run, shown to the user one per line. */
  steps: PluginSetupCommand[];
  /** Optional longer description shown above the steps. */
  description?: string;
}

export interface PluginConfigSchema {
  /** Top-level fields. Order is preserved in the UI. */
  fields: PluginConfigField[];
  /** When set, the Settings UI renders a named custom component instead of the default field form. */
  customUI?: string;
}

export type PluginConfigField =
  | PluginConfigBoolField
  | PluginConfigNumberField
  | PluginConfigStringField
  | PluginConfigSecretField
  | PluginConfigSelectField;

interface PluginConfigFieldBase {
  /** Dotted path under the plugin's config object, e.g. "echo.enabled". */
  key: string;
  /** Short label shown next to the input. */
  label: string;
  /** Optional one-line help, rendered under the input. */
  description?: string;
  /**
   * Optional grouping. Fields sharing the same `group.id` render
   * inside a bordered card with `group.label` as the section
   * header; `group.badge` (when set) renders as a coloured pill
   * next to the label so domain concepts (e.g. "worker type") get
   * visual emphasis. Fields without `group` keep the flat layout.
   */
  group?: PluginConfigFieldGroup;
}

export interface PluginConfigFieldGroup {
  /** Stable id; fields sharing this id are rendered together. */
  id: string;
  /** Section header text. */
  label: string;
  /** Optional small uppercase pill rendered next to the header.
   *  Used today to highlight worker type names. */
  badge?: string;
  /** Optional one-line description under the header. */
  description?: string;
}

export interface PluginConfigBoolField extends PluginConfigFieldBase {
  kind: "boolean";
  default?: boolean;
}

export interface PluginConfigNumberField extends PluginConfigFieldBase {
  kind: "number";
  default?: number;
  min?: number;
  max?: number;
  step?: number;
  /** Optional unit suffix shown to the right of the input ("ms", "s", etc). */
  unit?: string;
}

export interface PluginConfigStringField extends PluginConfigFieldBase {
  kind: "string";
  default?: string;
  placeholder?: string;
  /** When set, render as a textarea instead of an <input>. */
  multiline?: boolean;
}

/**
 * Secret string — API key, OAuth client secret, anything the user
 * shouldn't see in plaintext after entering. Storage rules differ
 * from `string`:
 *   - persisted to `<tenant>/secrets/plugin-<id>.json` (mode 0700,
 *     already a sibling-only directory) instead of `config.json`,
 *     so a leak of `config.json` doesn't leak credentials.
 *   - the GET /api/plugins response REDACTS the value: clients see
 *     `{ "<key>": { "__secret": true, "set": true|false } }` and
 *     never the cleartext.
 *   - PATCH semantics: passing a string sets it; passing
 *     `{ "__secret": true, "clear": true }` removes it; omitting
 *     the field leaves the existing value untouched. ("submit-the-
 *     redacted-shape-back" stays a no-op, which is what the form
 *     does on save when the user didn't touch the field.)
 *
 * The plugin sees the cleartext at activation time (merged into
 * `pluginConfig` from `secrets/`) — same shape as a regular string
 * field, no extra plumbing in the plugin code.
 */
export interface PluginConfigSecretField extends PluginConfigFieldBase {
  kind: "secret";
  /** Optional placeholder, e.g. "tvly-...". No `default`: secrets
   *  must come from the user, not the manifest. */
  placeholder?: string;
}

/**
 * Single-choice picker. Used when the field has a small fixed set
 * of valid values (e.g. "tavily" | "brave") — lets the form
 * surface a labelled dropdown instead of a free-text input the
 * user might typo into.
 *
 *   - `default` is the option's `value` (not its label) — same
 *     contract as the persisted config.
 *   - `options[].label` is the human-readable text shown in the
 *     dropdown; `options[].value` is what's persisted.
 */
export interface PluginConfigSelectField extends PluginConfigFieldBase {
  kind: "select";
  default?: string;
  /** Static option list. Optional when `optionsSource` is set — the
   *  host then populates the options dynamically before serving the
   *  schema to the browser. */
  options?: Array<{ label: string; value: string }>;
  /** Dynamic option source resolved host-side. Currently supported:
   *  `"embedding-models"` — the configured embedding models catalog
   *  (Settings → Models). When set, the host fills `options` from live
   *  config and the plugin only stores the chosen model id. */
  optionsSource?: "embedding-models" | `api:${string}`;
}

export interface PluginEntryRef {
  /**
   * Module specifier resolved by the host bundle / require chain.
   * For builtin v0 plugins this is a known package name in the server
   * or web bundle's module graph.
   */
  entry: string;
}

// ─── Tool Display (ADR-0003 §14) ──────────────────────────────────

/**
 * Declarative display hint for a plugin-contributed tool's input/output
 * in the chat UI's expanded tool-call detail view. Plugins declare these
 * in `contributes.toolDisplay[]`; the host collects them and ships them
 * to the frontend so `ToolCallDetail` can pick a renderer without
 * hard-coding tool-name checks.
 *
 * `tool` supports trailing wildcards: `"ds_*"` matches `ds_query`,
 * `ds_execute`, etc. Exact names take priority over wildcards.
 */
export interface ToolDisplayContribution {
  /** Tool name. Supports trailing wildcard: `"ds_*"` matches any
   *  tool whose name starts with `ds_`. */
  tool: string;
  /** Input (arguments) display configuration. */
  input?: {
    /** Rendering format for the tool's arguments.
     *  - `"terminal"` — faux-terminal (`$ command` + stdout).
     *  - `"key-value"` — labelled key: value pairs.
     *  - `"sql"` — SQL-highlighted code block.
     *  - `"code"` — generic code block (use `language` on output).
     *  - `"hidden"` — don't show input at all.
     */
    format: "terminal" | "key-value" | "sql" | "code" | "hidden";
    /** Parameter label overrides: `{ panel: "Panel", action: "Action" }`. */
    labels?: Record<string, string>;
    /** Only show these parameters (whitelist). */
    pick?: string[];
    /** Hide these parameters (blacklist, e.g. `["_title"]`). */
    omit?: string[];
  };
  /** Output (result) display configuration. */
  output?: {
    /** Rendering format for the tool's result.
     *  - `"terminal"` — faux-terminal output.
     *  - `"markdown"` — render as Markdown.
     *  - `"table"` — tabular display.
     *  - `"json"` — syntax-highlighted JSON.
     *  - `"code"` — code block with optional language.
     *  - `"files"` — structured file list with icons and sizes.
     *  - `"plain"` — monospace pre block.
     */
    format: "terminal" | "markdown" | "table" | "json" | "code" | "files" | "plain";
    /** Extract this field from a JSON result object for display
     *  (e.g. `"message"`, `"stdout"`). */
    extract?: string;
    /** Language hint for `"code"` format (e.g. `"sql"`, `"json"`). */
    language?: string;
  };
}

export interface ContributesV1 {
  topBarButtons?: TopBarButtonContribution[];
  rightPanels?: RightPanelContribution[];
  sidebarSections?: SidebarSectionContribution[];
  /**
   * Admin pages the plugin contributes to the chat shell's `/admin`
   * surface (sidebar + nested route). Each entry shows up as a left-nav
   * item under `/admin/<plugin-id>/<id>` and renders the named
   * client component. Use this for management UIs that don't fit
   * the right-panel form factor: full-width forms, multi-section
   * settings pages, log viewers, etc. See ADR-0004 §12.
   */
  adminPages?: AdminPageContribution[];
  /**
   * Sandbox runtime providers (ADR-0004 §1). Each entry registers a
   * `SandboxRunner` whose `kind` selects which agent tools the
   * core wires up (e.g. `kind: "shell"` → `exec` / `reset_sandbox`).
   */
  sandboxes?: SandboxContribution[];
  /**
   * Metadata for on-demand tool groups contributed by this plugin.
   * Each entry describes a group that the agent can load at runtime
   * via `activate_tools({ groups: ["..."] })`. Tools reference
   * these groups through their `group` field.
   */
  toolGroups?: ToolGroupContribution[];
  /**
   * Agent tools the plugin contributes. The host collects every
   * active plugin's tools each turn and registers them with the
   * chat agent. `module` is the key in the plugin's
   * `exports.tools` map.
   */
  tools?: ToolContribution[];
  /**
   * Dynamic *toolsets* the plugin contributes — most commonly an
   * MCP server reflected through the SDK's `McpToolset`. Each entry
   * names a `ToolsetProvider` exported from
   * `exports.toolsetProviders`. The host calls
   * `provider.listTools()` every turn so the visible tool surface
   * can grow / shrink as upstream MCP servers come online or
   * disappear, without re-activating the plugin.
   */
  toolsets?: ToolsetContribution[];
  /**
   * Skills (markdown how-to files) the plugin ships. Each skill is
   * advertised to the agent by name + description; the agent calls
   * the host's `load_skill` meta-tool to pull the body into context
   * on demand. See ADR-0004 §11.
   */
  skills?: SkillContribution[];
  /**
   * Worker-agent seed bundles the plugin ships. On first activation
   * for a tenant, the host copies each entry's `path` into
   * `<tenant>/_tenant/config/workers/<id>/`. Already-existing
   * directories are left alone, so a user edit survives plugin
   * upgrades and a deleted seed stays deleted (mirrors the
   * `ensureTenantConfigDefaults` semantics for skill bundles).
   *
   * The seed directory layout matches the runtime layout the loader
   * expects:
   *
   *   <id>/
   *     agent.json           (required: kind, modelId?, enabled, ...)
   *     SOUL.md              (optional: system prompt)
   *     skills/<name>/...    (optional: pre-installed skills)
   *
   * `<id>` becomes the worker's slug — stable, kebab-case,
   * unique within the plugin.
   */
  agentSeeds?: AgentSeedContribution[];
  /**
   * Chat-platform channel adapters the plugin contributes.
   * Each entry registers a `ChannelAdapter` factory (keyed in
   * the plugin's server-exports `channels` map). The host's
   * channel hub picks adapters up by `id`, instantiates one per
   * configured account binding, fans inbound messages into the
   * router, and routes outbound replies back.
   *
   * Examples: feishu / telegram / discord / wechat / slack. The
   * built-in `webchat` channel is not contributed via this
   * mechanism — it sits inside the host directly because it
   * shares the agent's WebSocket transport.
   */
  channels?: ChannelContribution[];
  /**
   * Stylesheets the plugin's client bundle needs, as paths relative to
   * `dist/`. The build collects every CSS file the client entry imports
   * into `dist/client.css`; listing it here tells the host to inject a
   * <link> for tenants where this plugin is active.
   *
   * Needed because plugin client code is transpiled, not bundled: a bare
   * `import "some-lib/style.css"` vanishes, and third-party components
   * that position themselves through CSS (React Flow, for one) render as
   * an unstyled stack. Declaring the file keeps the plugin self-contained
   * instead of pushing every such library's CSS into the host stylesheet.
   */
  styles?: string[];
  /**
   * Static system-prompt fragments injected into the main chat
   * agent's prompt when this plugin is active for the current
   * tenant. Use sparingly — each fragment costs context budget
   * on every turn for every user. The right shape is a short
   * imperative sentence or two that changes the agent's default
   * disposition; long instructions belong in skills (which are
   * read on demand) instead.
   *
   * Worker-side prompts are not affected. Only the main chat
   * agent loads these.
   *
   * Example: workboard ships a fragment that nudges the main
   * agent toward delegating non-trivial requests to the worker
   * pool rather than doing the work in-line.
   */
  systemPromptFragments?: SystemPromptFragmentContribution[];
  /**
   * Buttons in the chat composer (left of Send). The contributed
   * component renders inside the input row and gets a `composer`
   * prop with `useComposer()`-equivalent capabilities (manage
   * attachments, register draft transforms). See ADR-0003 §7.
   */
  composerActions?: ComposerActionContribution[];
  /**
   * Components that render the attachment chips/thumbnails attached
   * to a user message. The host walks contributions in order and
   * picks the first whose `mimePattern` matches the attachment's
   * mime type. This is how the host stays decoupled from any
   * particular file plugin's URL scheme. See ADR-0003 §12.
   */
  attachmentRenderers?: AttachmentRendererContribution[];
  apiRoutes?: ApiRouteContribution[];
  wsMessages?: WsMessageContribution[];
  /**
   * Declarative display hints for this plugin's tools in the chat
   * UI's expanded tool-call detail view. Each entry maps a tool name
   * (or wildcard pattern) to input/output rendering preferences.
   * The host collects all active plugins' entries and ships the
   * merged config to the frontend on WS connect.
   */
  toolDisplay?: ToolDisplayContribution[];
}

export type SandboxKind = "shell" | "bridge";

export interface SandboxContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` to the world. */
  id: string;
  kind: SandboxKind;
  displayName: string;
  /** Key in the plugin's server-exports `sandboxes` map. */
  module: string;
}

export interface ToolContribution {
  /** Local id, mostly for debugging / Plugin Manager UI. */
  id: string;
  /** Key in the plugin's server-exports `tools` map. The tool's
   *  user-facing name (what the model sees) lives in the tool's
   *  pi-ai schema, not here — we don't enforce a 1:1 between this
   *  contribution id and the schema name. */
  module: string;
  /**
   * Semver string marking the release this tool first appeared in.
   *
   * Currently interpreted as a **tianshu app version** (the host's
   * `package.json/version`). The boot-time tool-delta detector
   * uses this to push a synthetic system message into any session
   * whose `created_under_app_version` predates a tool's `since`,
   * so the agent learns about newly-available tools across
   * server restarts.
   *
   * v1 marketplace target: re-interpret as the plugin's own
   * `manifest.version` (per-plugin granularity). The field name
   * stays; only the comparison reference changes.
   *
   * Required for builtin plugins (manifest-hygiene tests pin
   * this). Optional for third-party plugins during the v0
   * transition — absent means "assume it has existed forever".
   */
  since?: string;
  /** Access level. "admin" = only tenant admins can invoke this tool
   *  via the agent. Default "member" (any user). */
  access?: "member" | "admin";
  /**
   * Loading tier. `"core"` tools are always sent to the LLM;
   * `"ondemand"` tools are registered with the harness but hidden
   * from the model until the agent calls `activate_tools` with the
   * tool's `group`. Default `"core"` (backward-compatible: every
   * existing tool stays always-active).
   */
  tier?: "core" | "ondemand";
  /**
   * On-demand group id. Required when `tier` is `"ondemand"`;
   * ignored otherwise. The agent activates an entire group at once
   * via `activate_tools({ groups: ["wiki"] })`. Group ids are
   * scoped to the plugin but must be unique across the tenant.
   */
  group?: string;
}

/**
 * Metadata for a tool group declared by a plugin. Groups gather
 * related on-demand tools so the agent can activate them in one call.
 */
export interface ToolGroupContribution {
  /** Group id matching the `group` field on individual ToolContributions. */
  id: string;
  /** One-line description shown to the LLM in `<available_tool_groups>`. */
  description: string;
}

export interface ToolsetContribution {
  /** Local id, surfaced in the admin MCP servers view + plugin
   *  manager. */
  id: string;
  /** Key in the plugin's server-exports `toolsetProviders` map. */
  module: string;
  /** Optional human label shown in the admin MCP servers view.
   *  Defaults to `id`. */
  displayName?: string;
}

export interface SkillContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` for logging. */
  id: string;
  /**
   * Path (relative to the plugin's manifest dir) to the markdown
   * skill file. Frontmatter declares `name`, `description`, and an
   * optional `when` predicate. Body is whatever the agent should
   * read after `load_skill(name)`.
   */
  path: string;
  /**
   * Optional template variables. Each `{{KEY}}` placeholder in the
   * skill body (and description frontmatter) is replaced with the
   * corresponding value at load time. Keys are case-sensitive and
   * must match `[A-Z_][A-Z0-9_]*`.
   *
   * Example: `{ WORKER_KINDS: '"llm", "opencode", "claude-code"' }`
   * replaces every `{{WORKER_KINDS}}` in the markdown.
   */
  vars?: Record<string, string>;
}

export interface SystemPromptFragmentContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` for log lines. */
  id: string;
  /**
   * The literal markdown / plain text injected into the system
   * prompt. Wrapped automatically in a section header derived
   * from the plugin's displayName so the agent can tell where
   * the rule came from. Keep it tight — one or two sentences
   * unless you really need more.
   *
   * Ignored when `dynamic` is set.
   */
  text?: string;
  /**
   * Name of a renderer the plugin registered on its server entry
   * (`exports.systemPromptRenderers`). Use this when the fragment must
   * reflect current data — a wiki index, a live service list — rather
   * than a sentence fixed at build time. The renderer runs per turn,
   * so it must be fast and must never throw (an error degrades to an
   * empty fragment, it does not break the turn).
   */
  dynamic?: string;
}

export interface AgentSeedContribution {
  /**
   * Local slug. Becomes the directory name under
   * `_tenant/config/workers/<id>/`. Kebab-case, must be unique
   * within this plugin (and ideally across plugins; collisions are
   * resolved last-writer-wins with a console warning).
   */
  id: string;
  /**
   * Path to the seed directory, relative to the plugin's manifest.
   * The host copies the *contents* of this directory into the
   * tenant slot — not the directory itself — so an `agent.json`
   * sitting at `<path>/agent.json` lands at
   * `_tenant/config/workers/<id>/agent.json`.
   */
  path: string;
}

export interface TopBarButtonContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` to the world. */
  id: string;
  /** lucide-react export name. */
  icon: string;
  tooltip?: string;
  /** Right-panel id (also `<plugin-id>.<id>`) that this button toggles. */
  opensPanel?: string;
  /** Smaller order = further left. Default 100. */
  order?: number;
}

export interface RightPanelContribution {
  id: string;
  displayName: string;
  /** Key in the plugin's client-exports `components` map. */
  component: string;
}

export interface SidebarSectionContribution {
  id: string;
  displayName: string;
  component: string;
  /** Anchor section id (`workers`, `channels`, …). Plugin sections
   *  render after the named anchor. */
  after?: string;
  /** Smaller order = higher up among plugins sharing the same anchor. */
  order?: number;
}

export interface ComposerActionContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` to the world. */
  id: string;
  /** lucide-react export name. Rendered next to the icon-only button. */
  icon?: string;
  tooltip?: string;
  /** Key in the plugin's client-exports `components` map. The
   *  component takes `ComposerActionProps`. If omitted, a built-in
   *  icon-only button is rendered (clicking it triggers a
   *  client-side default action via the manifest — reserved for v1). */
  component: string;
  /** Smaller order = further left among composer actions. Default 100. */
  order?: number;
}

export interface AttachmentRendererContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` to the world. */
  id: string;
  /**
   * Mime pattern this renderer handles. Three forms supported:
   *   - exact:        `application/pdf`
   *   - type wildcard: `image/*`
   *   - catchall:      `*\/*`
   * Patterns are matched in plugin/contrib order; the first match
   * wins. Plugins should give wildcards a higher (numerically
   * larger) `order` so exact-match contributions get a chance first.
   */
  mimePattern: string;
  /** Key in the plugin's client-exports `components` map. The
   *  component receives `AttachmentRendererProps`. */
  component: string;
  /** Smaller order = checked first. Default 100. */
  order?: number;
}

export interface AdminPageContribution {
  /** Local id; surfaced as `<plugin-id>.<id>` for routing/logging. */
  id: string;
  /** Sidebar label. */
  displayName: string;
  /** lucide-react export name; rendered next to the label. */
  icon?: string;
  /** Key in the plugin's client-exports `components` map. The
   *  component receives `AdminPageProps`. */
  component: string;
  /** Smaller order = higher in the sidebar. Default 100. */
  order?: number;
  /** Optional sub-section title in the sidebar (e.g. "Sandbox",
   *  "Models"). Pages with the same group render under one heading
   *  in declaration order. */
  group?: string;
}

export interface ApiRouteContribution {
  /** HTTP verb. */
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path mounted at `/api/p/<plugin-id><path>`. Must start with `/`. */
  path: string;
  /** Key in the plugin's server-exports `routes` map. */
  handler: string;
  /**
   * Who may call this route.
   *   "member" (default) — any authenticated user of the tenant. Use for
   *     normal usage + reads (e.g. create/list/abort your own tasks).
   *   "admin"  — tenant-admin or super-admin only. Use for configuration
   *     that affects the whole tenant (e.g. create/modify a worker,
   *     enable/disable an agent, edit project/provider config).
   * When auth is disabled (dev mode) everyone is treated as admin.
   */
  access?: "member" | "admin";
}

export interface WsMessageContribution {
  /** Wire-format `type` value. Globally unique across active plugins. */
  type: string;
  /** Key in the plugin's server-exports `wsHandlers` map. */
  handler: string;
}

/**
 * Channel contribution — register a chat-platform adapter
 * (Feishu / Telegram / WeChat / Discord / Slack / ...) the host's
 * channel hub can instantiate per-binding.
 *
 * The plugin's `server.ts` exports a `channels` map keyed by
 * `module`; each entry is a `ChannelAdapterFactory` (see
 * `server.ts: ChannelAdapterFactory`). The host calls the factory
 * once per binding (an account configured for this tenant), wires
 * the resulting `ChannelAdapter` into the hub, then drives it via
 * `start()` / `stop()` / `send()` / `onMessage()`.
 */
export interface ChannelContribution {
  /**
   * Stable channel id. MUST be globally unique across plugins
   * because the router uses it as the dispatch key (the
   * "feishu" / "telegram" / "wechat" prefix on session titles
   * and binding rows). Lowercase, no spaces, no version suffix.
   */
  id: string;
  /** Human-readable name for admin / log UIs. */
  displayName: string;
  /** Key in the plugin's server-exports `channels` map. */
  module: string;
  /**
   * Semver string marking the release this channel first
   * appeared in. Same role as ToolContribution.since — the
   * boot-time tool-delta detector treats new channels as a
   * new capability surface worth telling the agent about.
   */
  since?: string;
}


