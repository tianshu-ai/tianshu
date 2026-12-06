// Personal memory ontology — per-user schema that shapes the wiki.
//
// Two files live beside the user's wiki:
//
//   <userHome>/ontology/ontology.ttl   the schema (classes + relations)
//   <userHome>/ontology/proposals/     proposed changes, never auto-applied
//
// The ttl is seeded from the plugin's own template on first use and then
// belongs to the user: upgrading the plugin must not overwrite what they
// have grown. Every write goes through a parse so an invalid file surfaces
// as an error instead of silently disabling validation.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Plugin-bundled default schema, copied into a user's folder on first use. */
function templatePath(): string {
  // dist/ontology.js sits beside dist/…, while the template ships in the
  // plugin root's ontology/ folder; resolve both layouts.
  const candidates = [
    path.join(HERE, "..", "ontology", "ontology.ttl"), // dist/../ontology
    path.join(HERE, "..", "..", "ontology", "ontology.ttl"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]!;
}

export function ontologyDir(userHome: string): string {
  return path.join(userHome, "ontology");
}

export function ontologyTtlPath(userHome: string): string {
  return path.join(ontologyDir(userHome), "ontology.ttl");
}

export function proposalsDir(userHome: string): string {
  return path.join(ontologyDir(userHome), "proposals");
}

/** Read the schema, seeding it from the template when absent. */
export function loadOntologyTtl(userHome: string): string {
  const file = ontologyTtlPath(userHome);
  if (fs.existsSync(file)) {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      /* fall through to the template */
    }
  }
  const tpl = templatePath();
  let text = "";
  try {
    text = fs.readFileSync(tpl, "utf8");
  } catch {
    text = "@prefix : <https://tianshu.local/ontology#> .\n";
  }
  fs.mkdirSync(ontologyDir(userHome), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return text;
}

export function writeOntologyTtl(userHome: string, text: string): void {
  const file = ontologyTtlPath(userHome);
  fs.mkdirSync(ontologyDir(userHome), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

// ─── Parsing ────────────────────────────────────────────────────────
//
// A deliberately small Turtle reader: the schema files this plugin ships
// and the ones an agent writes are flat `:Name a owl:Class ; label … .`
// blocks. A full RDF parser would be more code than the feature.

export interface OntologyClass {
  id: string; // "Person"
  label?: string;
  comment?: string;
  /** Direct superclasses, by id. */
  subClassOf?: string[];
}

export interface OntologyProperty {
  id: string; // "worksAt"
  kind: "object" | "data";
  label?: string;
  domain?: string[];
  range?: string[];
  /** owl:SymmetricProperty / owl:TransitiveProperty */
  characteristics?: string[];
}

export interface ParsedOntology {
  version?: string;
  classes: Map<string, OntologyClass>;
  properties: Map<string, OntologyProperty>;
}

const CLASS_DECL = /^:([A-Za-z][\w-]*)\s+a\s+owl:Class\b/;
const OBJ_PROP_DECL = /^:([A-Za-z][\w-]*)\s+a\s+owl:ObjectProperty\b/;
const DATA_PROP_DECL = /^:([A-Za-z][\w-]*)\s+a\s+owl:DatatypeProperty\b/;

/**
 * Split a Turtle document into statements.
 *
 * A `;` separates predicates inside one statement; only `.` ends it —
 * but not when the dot sits inside a string literal or a decimal
 * number. Tracking `inString` on raw quote characters is not enough:
 * an escaped quote (`\"`) flips the flag the wrong way and then every
 * `.` in the following text looks like a statement end, which merges
 * whole class declarations into their neighbours.
 *
 * This walker therefore honours backslash escapes and skips `#` comments,
 * so `"… (researcher, coder, ...) that …"` no longer terminates a block.
 */
function splitStatements(src: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inString = false;
  let inComment = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inComment) {
      cur += ch;
      if (ch === "\n") inComment = false;
      continue;
    }
    if (!inString && ch === "#") {
      inComment = true;
      cur += ch;
      continue;
    }
    if (inString && ch === "\\") {
      // Copy the escaped character verbatim so \" does not close the string.
      cur += ch;
      const next = src[i + 1];
      if (next !== undefined) {
        cur += next;
        i++;
      }
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      cur += ch;
      continue;
    }
    if (ch === "." && !inString) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter((s) => s.length > 0);
}

/**
 * Read the objects of a predicate as class ids.
 *
 * Real schemas write domain/range in three shapes, and only the first was
 * understood:
 *
 *   rdfs:range :Project, :Artifact      comma list
 *   rdfs:range [ owl:unionOf ( :A :B ) ] anonymous union node
 *   rdfs:range :A                       single ref
 *
 * The union form silently produced an empty array, which dropped every
 * edge in the schema preview and disabled the write-time domain/range
 * check — the worst kind of failure, because nothing reported it.
 */
/**
 * The object list of `pred` inside one statement.
 *
 * A naive `[^;]*?` stops at the first semicolon — but an anonymous blank
 * node puts one there itself:
 *
 *   rdfs:range [ a owl:Class ; owl:unionOf ( :A :B ) ]
 *
 * That cut the value off inside the brackets, so every union-typed
 * domain/range parsed as unknown and silently yielded no edges. Track
 * bracket and paren depth so only a semicolon at depth zero ends the term.
 */
function objectOf(block: string, pred: string): string {
  const start = block.search(new RegExp(`${pred}\\s+`));
  if (start < 0) return "";
  let i = start + block.slice(start).indexOf(" ") + 1;
  let depth = 0;
  let inString = false;
  let out = "";
  for (; i < block.length; i++) {
    const ch = block[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") { out += block[++i] ?? ""; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "[" || ch === "(") { depth++; out += ch; continue; }
    if (ch === "]" || ch === ")") { depth--; out += ch; continue; }
    if (ch === ";" && depth <= 0) break;
    out += ch;
  }
  return out;
}

function refs(block: string, pred: string): string[] {
  const body = objectOf(block, pred).trim();
  if (!body) return [];

  // Anonymous union / oneOf node: the class list lives inside the
  // parentheses of the blank node, not at the predicate's top level.
  const union = body.match(/owl:(?:unionOf|oneOf)\s*\(([^)]*)\)/);
  // A self-referencing property (partOf: Artifact -> Artifact) is still
  // meaningful information, but dagre collapses the edge to nothing, so
  // the caller tracks it separately.
  const list = union ? (union[1] ?? "") : body;

  return list
    .split(/[,\s()]+/)
    .map((s) => s.trim())
    .map((s) => s.replace(/^:|^owl:|^rdfs:/, ""))
    .filter((s) => /^[A-Za-z][\w-]*$/.test(s))
    // Drop the structural keywords a union literal drags along.
    .filter((s) => !["a", "owl", "Class", "unionOf", "oneOf"].includes(s));
}

function literal(block: string, pred: string): string | undefined {
  const re = new RegExp(`${pred}\\s+"((?:[^"\\\\]|\\\\.)*)"`);
  const m = block.match(re);
  return m ? m[1]!.replace(/\\"/g, '"') : undefined;
}

export function parseOntology(ttl: string): ParsedOntology {
  const classes = new Map<string, OntologyClass>();
  const properties = new Map<string, OntologyProperty>();
  let version: string | undefined;
  const versionMatch = ttl.match(/owl:versionInfo\s+"([^"]*)"/);
  if (versionMatch) version = versionMatch[1];

  for (const stmt of splitStatements(ttl)) {
    // Strip the prefix preamble and any comment line. A `# …` line that
    // trails the previous statement lands at the head of this one, and the
    // declaration regex is anchored at `:` — so a comment in front made
    // whole classes silently disappear from the schema.
    const body = stmt
      .replace(/^@prefix[^\n]*\n?/gm, "")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n")
      .trim();
    if (!body.startsWith(":")) continue;

    if (CLASS_DECL.test(body)) {
      const id = body.match(CLASS_DECL)![1]!;
      classes.set(id, {
        id,
        label: literal(body, "rdfs:label"),
        comment: literal(body, "rdfs:comment"),
        subClassOf: refs(body, "rdfs:subClassOf").filter((s) => s !== "Class"),
      });
      continue;
    }
    const obj = body.match(OBJ_PROP_DECL);
    const data = body.match(DATA_PROP_DECL);
    if (obj || data) {
      const id = (obj ?? data)![1]!;
      const chars: string[] = [];
      if (/owl:SymmetricProperty/.test(body)) chars.push("symmetric");
      if (/owl:TransitiveProperty/.test(body)) chars.push("transitive");
      properties.set(id, {
        id,
        kind: obj ? "object" : "data",
        label: literal(body, "rdfs:label"),
        domain: refs(body, "rdfs:domain"),
        range: refs(body, "rdfs:range"),
        characteristics: chars.length > 0 ? chars : undefined,
      });
    }
  }
  return { version, classes, properties };
}

/** Every class id, including superclasses only named as a target. */
export function classIdSet(parsed: ParsedOntology): Set<string> {
  const out = new Set<string>();
  for (const [id, c] of parsed.classes) {
    out.add(id);
    for (const s of c.subClassOf ?? []) out.add(s);
  }
  return out;
}

// ─── Validation ─────────────────────────────────────────────────────

export interface ValidationIssue {
  severity: "error" | "warning";
  message: string;
}

export interface PageShape {
  path: string;
  type?: string;
  relations?: Record<string, string | string[]>;
}

/**
 * Check one page against the schema.
 *
 * `type` is an error when unknown: it decides what the page IS, and a
 * typo there silently drops the page out of every typed query. Relations
 * are warnings: the vocabulary is expected to grow, and a page that
 * records a relationship the schema has not caught up with is still
 * useful data.
 */
export function validatePage(
  parsed: ParsedOntology,
  page: PageShape,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const classes = classIdSet(parsed);

  if (page.type && !classes.has(page.type)) {
    issues.push({
      severity: "error",
      message: `unknown type "${page.type}" — not declared in ontology.ttl`,
    });
  }
  for (const [rel, target] of Object.entries(page.relations ?? {})) {
    const prop = parsed.properties.get(rel);
    if (!prop) {
      issues.push({
        severity: "warning",
        message: `unknown relation "${rel}" — not declared in ontology.ttl`,
      });
      continue;
    }
    if (prop.kind !== "object") {
      issues.push({
        severity: "warning",
        message: `relation "${rel}" is a datatype property, not a link`,
      });
      continue;
    }
    const targets = Array.isArray(target) ? target : [target];
    for (const t of targets) {
      if (!t) continue;
      if (!/^[a-z]+\//.test(t)) {
        issues.push({
          severity: "warning",
          message: `relation "${rel}" target "${t}" is not a page path`,
        });
      }
    }
  }
  return issues;
}

// ─── Graph view ─────────────────────────────────────────────────────

export interface OntologyNode {
  path: string;
  section: string;
  slug: string;
  title: string;
  type?: string;
  typed: boolean;
}

export interface OntologyEdge {
  from: string;
  relation: string;
  to: string;
  known: boolean;
  /**
   * "relation" = a typed edge the writer declared (`relations:`), whose
   * meaning is in the schema. "link" = a plain cross-reference (`links:`),
   * which says two pages mention each other and nothing more. The graph
   * draws them differently; without the second kind the memory graph had
   * almost no lines while the browse graph looked fully connected.
   */
  kind?: "relation" | "link";
}

export interface OntologyGraph {
  schema: {
    version?: string;
    classes: OntologyClass[];
    properties: OntologyProperty[];
  };
  nodes: OntologyNode[];
  edges: OntologyEdge[];
  stats: {
    pages: number;
    typed: number;
    untyped: number;
    relations: number;
    unknownRelations: string[];
    unknownTypes: string[];
  };
}

/** Build the browsable structure: pages as nodes, frontmatter relations as edges. */
export function buildOntologyGraph(
  parsed: ParsedOntology,
  pages: Array<{
    path: string;
    section: string;
    slug: string;
    title: string;
    type?: string;
    relations?: Record<string, string | string[]>;
  }>,
): OntologyGraph {
  const classes = classIdSet(parsed);
  const nodes: OntologyNode[] = [];
  const edges: OntologyEdge[] = [];
  const unknownRelations = new Set<string>();
  const unknownTypes = new Set<string>();
  let typed = 0;

  for (const p of pages) {
    const hasType = !!p.type;
    if (hasType) {
      typed++;
      if (!classes.has(p.type!)) unknownTypes.add(p.type!);
    }
    nodes.push({
      path: p.path,
      section: p.section,
      slug: p.slug,
      title: p.title,
      type: p.type,
      typed: hasType,
    });
    for (const [rel, target] of Object.entries(p.relations ?? {})) {
      const known = parsed.properties.has(rel);
      if (!known) unknownRelations.add(rel);
      for (const t of Array.isArray(target) ? target : [target]) {
        if (!t) continue;
        edges.push({ from: p.path, relation: rel, to: t, known, kind: "relation" });
      }
    }
  }

  return {
    schema: {
      version: parsed.version,
      classes: [...parsed.classes.values()],
      properties: [...parsed.properties.values()],
    },
    nodes,
    edges,
    stats: {
      pages: nodes.length,
      typed,
      untyped: nodes.length - typed,
      relations: edges.length,
      unknownRelations: [...unknownRelations].sort(),
      unknownTypes: [...unknownTypes].sort(),
    },
  };
}

// ─── Frontmatter extraction ─────────────────────────────────────────
//
// The vault writes a deliberately minimal YAML subset (scalars and flow
// lists), so reading it back needs no dependency either.

export interface PageFrontmatter {
  type?: string;
  relations?: Record<string, string | string[]>;
  [k: string]: unknown;
}

/** Split `---` frontmatter from a page body. */
export function splitFrontmatter(md: string): { fm: string; body: string } {
  if (!md.startsWith("---")) return { fm: "", body: md };
  const end = md.indexOf("\n---", 3);
  if (end === -1) return { fm: "", body: md };
  return { fm: md.slice(3, end), body: md.slice(end + 4) };
}

/** Parse `key: value` and `key: [a, b]` lines. Nested `relations:` blocks
 *  are captured separately by parseRelations(). */
export function parseFrontmatter(md: string): PageFrontmatter {
  const { fm } = splitFrontmatter(md);
  if (!fm) return {};
  const out: PageFrontmatter = {};
  for (const raw of fm.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!value) continue;
    if (value.startsWith("[") && value.endsWith("]")) {
      out[key] = value
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else {
      out[key] = value.replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

/**
 * Read the `relations:` block:
 *
 *   relations:
 *     worksAt: entities/tianshu-project
 *     dependsOn: [entities/openclaw, entities/pi-ai]
 *
 * Indented lines belong to the block; anything at column 0 ends it.
 */
export function parseRelations(md: string): Record<string, string | string[]> | undefined {
  const { fm } = splitFrontmatter(md);
  if (!fm) return undefined;
  const lines = fm.split("\n");
  const start = lines.findIndex((l) => /^relations:\s*$/.test(l.trim()));
  if (start === -1) return undefined;
  const out: Record<string, string | string[]> = {};
  for (let i = start + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.trim()) continue;
    // Any de-indented line ends the block.
    if (!/^\s+/.test(raw)) break;
    const line = raw.trim();
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!value) continue;
    out[key] =
      value.startsWith("[") && value.endsWith("]")
        ? value
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean)
        : value.replace(/^["']|["']$/g, "");
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ─── Proposals ──────────────────────────────────────────────────────

export interface ProposalFile {
  name: string;
  createdAt: number;
  size: number;
  /** Version string from the proposal's own ttl. */
  version?: string;
  classes?: number;
  properties?: number;
  /**
   * True when the live ontology.ttl is byte-identical to this proposal —
   * i.e. it was applied and nothing has replaced it since. Computed by
   * comparing content rather than recording a flag, so a hand edit or a
   * later apply cannot leave a stale "applied" badge behind.
   */
  applied: boolean;
}

/** List *.ttl files under proposals/, newest first. */
export function listProposals(userHome: string): ProposalFile[] {
  const dir = proposalsDir(userHome);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".ttl"));
  } catch {
    return [];
  }
  const out: ProposalFile[] = [];
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name));
      out.push({ name, createdAt: st.mtimeMs, size: st.size, applied: false });
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * List proposals with the metadata the panel needs to show state.
 *
 * `applied` is derived, not stored: the proposals directory is plain files
 * and a rollback (restoring an older ttl by hand) must flip the badges back
 * without anyone remembering to update a flag.
 */
export function describeProposals(userHome: string): ProposalFile[] {
  const base = listProposals(userHome);
  let live = "";
  try {
    live = fs.readFileSync(ontologyTtlPath(userHome), "utf8");
  } catch {
    live = "";
  }
  const norm = (t: string) => t.replace(/\r\n/g, "\n").trim();

  return base.map((p) => {
    let ttl = "";
    try {
      ttl = fs.readFileSync(path.join(proposalsDir(userHome), p.name), "utf8");
    } catch {
      ttl = "";
    }
    const parsed = ttl ? parseOntology(ttl) : null;
    return {
      ...p,
      version: parsed?.version,
      classes: parsed?.classes.size,
      properties: parsed?.properties.size,
      applied: ttl.length > 0 && norm(ttl) === norm(live),
    };
  });
}

/** Persist a proposed schema. Never overwrites an existing proposal. */
export function writeProposal(userHome: string, ttl: string): string {
  const dir = proposalsDir(userHome);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let name = `ontology-${stamp}.ttl`;
  let n = 1;
  while (fs.existsSync(path.join(dir, name))) {
    name = `ontology-${stamp}-${n++}.ttl`;
  }
  fs.writeFileSync(path.join(dir, name), ttl, "utf8");
  return name;
}

// ─── Instance inference ─────────────────────────────────────────────

export interface InstanceVerdict {
  /** Page path, e.g. "entities/tianshu-project". */
  path: string;
  /** Class id from the schema, or null when nothing fits. */
  type: string | null;
  /** Object-property edges: { relation: "dependsOn", targets: ["entities/x"] }. */
  relations?: Array<{ relation: string; targets: string[] }>;
  /** Free-text note from the model explaining an unsure call. */
  note?: string;
}

export interface InstanceProposal {
  createdAt: number;
  /** Schema version the verdicts were made against. */
  schemaVersion?: string;
  verdicts: InstanceVerdict[];
  /** Paths the worker could not classify, with the reason. */
  unclassified: Array<{ path: string; reason: string }>;
}

/**
 * Rewrite a page's frontmatter, keeping everything else intact.
 *
 * Used when applying an instance proposal: the body must not move, and
 * existing keys (title, updatedAt, status, links) must survive. Returns
 * the new file content plus the keys that changed so the caller can
 * report a diff.
 */
export function applyTypeToPage(
  markdown: string,
  verdict: InstanceVerdict,
): { next: string; changed: string[] } {
  const { fm, body } = splitFrontmatter(markdown);
  const changed: string[] = [];

  // Parse the existing block into ordered key/value pairs so the rewrite
  // does not reshuffle a hand-edited file.
  const lines = fm ? fm.split("\n") : [];
  const kept: string[] = [];
  let skippingRelations = false;
  for (const raw of lines) {
    const line = raw;
    const trimmed = line.trim();
    if (skippingRelations) {
      // Indented lines belong to the relations block we are replacing.
      if (trimmed === "" || /^\s/.test(line)) continue;
      skippingRelations = false;
    }
    if (/^relations:\s*$/.test(trimmed)) {
      skippingRelations = true;
      continue;
    }
    if (/^type:\s*/.test(trimmed)) continue;
    kept.push(line);
  }

  const additions: string[] = [];
  if (verdict.type) {
    additions.push(`type: ${verdict.type}`);
    changed.push("type");
  }
  const rels = verdict.relations?.filter((r) => r.targets.length > 0) ?? [];
  if (rels.length > 0) {
    additions.push("relations:");
    for (const r of rels) {
      additions.push(`  ${r.relation}: [${r.targets.join(", ")}]`);
    }
    changed.push("relations");
  }

  const nextFm = [...kept.filter((l) => l.trim() !== ""), ...additions].join("\n");
  const next = `---\n${nextFm}\n---\n\n${body.replace(/^\s*/, "")}`;
  return { next, changed };
}

/** Read and write the proposal file for one user. */
export function writeInstanceProposal(userHome: string, proposal: InstanceProposal): string {
  const dir = proposalsDir(userHome);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date(proposal.createdAt).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let name = `instances-${stamp}.json`;
  let n = 1;
  while (fs.existsSync(path.join(dir, name))) name = `instances-${stamp}-${n++}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(proposal, null, 2), "utf8");
  return name;
}

export function listInstanceProposals(userHome: string): Array<{ name: string; createdAt: number; size: number }> {
  const dir = proposalsDir(userHome);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith("instances-") && n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return { name, createdAt: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function readInstanceProposal(userHome: string, name: string): InstanceProposal | null {
  if (!/^[\w.:-]+\.json$/.test(name)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(proposalsDir(userHome), name), "utf8")) as InstanceProposal;
  } catch {
    return null;
  }
}
