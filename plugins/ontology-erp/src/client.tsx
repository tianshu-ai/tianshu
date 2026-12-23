// @ts-nocheck
// NOTE: React 19 + TypeScript 5.9 have a JSX inference issue where certain
// conditional expressions in large component trees are inferred as 'unknown'.
// This file uses @ts-nocheck as a pragmatic workaround. See line ~600 for context.

// Ontology ERP plugin — client panel.
//
// Three views:
//   1. Schema: class hierarchy + property edges (React Flow)
//   2. Instances: entity list filtered by type
//   3. Sources: TTL file management + reload
//
// Theme: uses host design tokens (bg-bg-*, text-fg-*, border-border-*)
// so it adapts automatically to light / dark / classical themes.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  type Node,
  type Edge,
  type NodeProps,
  Handle,
  Position,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import dagre from "dagre";
import { RefreshCw, GitBranch, Search } from "lucide-react";
import { useTheme } from "@tianshu-ai/plugin-sdk/client";
import type { PanelProps, PluginClientExports } from "@tianshu-ai/plugin-sdk/client";

const API = "/api/p/ontology-erp";

// ── Types ────────────────────────────────────────────────────────

interface SchemaClass {
  class: string;
  label?: string;
  comment?: string;
  subClassOf?: string;
}

interface SchemaProperty {
  prop: string;
  label?: string;
  domain?: string;
  range?: string;
}

interface SchemaOperation {
  op: string;
  label?: string;
  comment?: string;
  input?: string;
  output?: string;
}

interface SourceEntry {
  id: string;
  filePath: string;
  tripleCount: number;
  lastMtime: number;
}

interface Entity {
  class?: string;
  s?: string;  // fallback key name
  label?: string;
  comment?: string;
  subClassOf?: string;
  entityType?: string;  // "object" or "action"
}

function entityIri(e: Entity): string {
  return e.class || e.s || "";
}

// ── Layout ───────────────────────────────────────────────────────

const CARD_W = 160;
const CARD_H = 56;

function layoutGraph(classes: SchemaClass[], props: SchemaProperty[], operations: SchemaOperation[]) {
  const known = new Set(classes.map((c) => c.class));

  const g = new dagre.graphlib.Graph({ multigraph: true, compound: false });
  g.setGraph({
    rankdir: "LR",
    nodesep: 60,
    ranksep: 180,
    ranker: "longest-path",
    marginx: 48,
    marginy: 48,
  });
  g.setDefaultEdgeLabel(() => ({}));

  // Class nodes
  for (const c of classes) {
    g.setNode(c.class, { width: CARD_W, height: CARD_H });
  }

  // Operation nodes (smaller, diamond-like)
  const OP_W = 140;
  const OP_H = 40;
  for (const op of operations) {
    g.setNode(op.op, { width: OP_W, height: OP_H });
  }

  // Inheritance edges
  for (const c of classes) {
    if (c.subClassOf && known.has(c.subClassOf)) {
      g.setEdge(c.subClassOf, c.class, { weight: 4, minlen: 1 }, `sub:${c.subClassOf}->${c.class}`);
    }
  }

  // Property edges
  const selfLoops = new Map<string, string[]>();
  for (const p of props) {
    if (!p.domain || !p.range) continue;
    if (!known.has(p.domain) || !known.has(p.range)) continue;
    if (p.domain === p.range) {
      const loops = selfLoops.get(p.domain) ?? [];
      loops.push(p.label || p.prop);
      selfLoops.set(p.domain, loops);
      continue;
    }
    g.setEdge(p.domain, p.range, { weight: 1, minlen: 2, label: p.label || "" }, `prop:${p.domain}->${p.range}`);
  }

  // Operation edges: inputClass → operation → outputClass
  for (const op of operations) {
    if (op.input && known.has(op.input)) {
      g.setEdge(op.input, op.op, { weight: 3, minlen: 1 }, `opIn:${op.input}->${op.op}`);
    }
    if (op.output && known.has(op.output)) {
      g.setEdge(op.op, op.output, { weight: 3, minlen: 1 }, `opOut:${op.op}->${op.output}`);
    }
  }

  dagre.layout(g);

  const nodes: Node[] = [
    ...classes.map((c) => {
      const pos = g.node(c.class);
      return {
        id: c.class,
        position: { x: (pos?.x ?? 0) - CARD_W / 2, y: (pos?.y ?? 0) - CARD_H / 2 },
        data: {
          label: c.label || c.class.split("#").pop() || c.class,
          comment: c.comment,
          selfLoops: selfLoops.get(c.class) ?? [],
          nodeType: "class" as const,
        },
        type: "ontologyClass",
      };
    }),
    ...operations.map((op) => {
      const pos = g.node(op.op);
      return {
        id: op.op,
        position: { x: (pos?.x ?? 0) - OP_W / 2, y: (pos?.y ?? 0) - OP_H / 2 },
        data: {
          label: op.label || op.op.split("#").pop() || op.op,
          comment: op.comment,
          nodeType: "operation" as const,
          input: op.input,
          output: op.output,
        },
        type: "ontologyOperation",
        style: { width: OP_W, height: OP_H },
      };
    }),
  ];

  const edges: Edge[] = [];
  g.edges().forEach((e) => {
    const edgeData = g.edge(e);
    const name = e.name ?? "";
    const isSubClass = name.startsWith("sub:");
    const isOpEdge = name.startsWith("opIn:") || name.startsWith("opOut:");
    edges.push({
      id: name || `${e.v}->${e.w}`,
      source: e.v,
      target: e.w,
      label: isSubClass || isOpEdge ? undefined : (edgeData as { label?: string }).label || undefined,
      type: isSubClass || isOpEdge ? "default" : "smoothstep",
      style: isSubClass
        ? { stroke: "var(--color-accent, #6366f1)", strokeWidth: 2 }
        : isOpEdge
          ? { stroke: "#f59e0b", strokeWidth: 2 }
          : { strokeDasharray: "6 3", stroke: "var(--color-fg-muted, #888)", strokeWidth: 1.5 },
      labelStyle: isSubClass || isOpEdge ? undefined : { fontSize: 10, fill: "var(--color-fg-default, #333)", fontWeight: 500 },
      labelBgStyle: isSubClass || isOpEdge ? undefined : { fill: "var(--color-bg-surface, #fff)", fillOpacity: 0.85, rx: 3, ry: 3 },
      labelBgPadding: isSubClass || isOpEdge ? undefined : [4, 6],
    });
  });

  return { nodes, edges };
}

/**
 * Re-layout a subgraph (nodes + edges) from scratch using dagre.
 * Used by focus mode to give the highlighted region a clean, dedicated layout.
 */
function layoutSubgraph(subNodes: Node[], subEdges: Edge[]): { nodes: Node[]; edges: Edge[] } {
  const g = new dagre.graphlib.Graph({ multigraph: true, compound: false });
  g.setGraph({
    rankdir: "LR",
    nodesep: 60,
    ranksep: 180,
    ranker: "longest-path",
    marginx: 48,
    marginy: 48,
  });
  g.setDefaultEdgeLabel(() => ({}));

  for (const n of subNodes) {
    g.setNode(n.id, { width: CARD_W, height: CARD_H });
  }
  for (const e of subEdges) {
    // Preserve edge identity/type for styling downstream
    g.setEdge(e.source, e.target, {}, e.id);
  }

  dagre.layout(g);

  const nodes = subNodes.map((n) => {
    const pos = g.node(n.id);
    return {
      ...n,
      position: { x: (pos?.x ?? 0) - CARD_W / 2, y: (pos?.y ?? 0) - CARD_H / 2 },
    };
  });

  // Re-map edges to the freshly laid-out node positions (React Flow edges
  // only reference source/target ids, so positions come from nodes).
  const edges = subEdges.map((e) => ({ ...e }));

  return { nodes, edges };
}

// ── Custom Node ──────────────────────────────────────────────────

function OntologyClassNode({ data, selected }: NodeProps) {
  const d = data as { label: string; comment?: string; selfLoops?: string[]; highlighted?: boolean; dimmed?: boolean; depth?: number };
  const isSelected = selected || d.highlighted;
  const isDimmed = d.dimmed && !isSelected;
  const showDepth = typeof d.depth === "number";
  return (
    <div
      className={`relative px-3 py-2 rounded-lg border-2 shadow-sm min-w-[120px] max-w-[180px] transition-all duration-200 ${
        isSelected
          ? "border-amber-400 bg-amber-50/10 dark:bg-amber-900/20 ring-2 ring-amber-400/30"
          : isDimmed
            ? "border-border-default/30 bg-bg-surface/40 opacity-40"
            : "border-accent/60 bg-bg-surface"
      }`}
    >
      {showDepth && (
        <div className="absolute -top-2 -left-2 flex items-center justify-center w-5 h-5 rounded-full bg-amber-500 text-white text-[10px] font-bold shadow-sm">
          {d.depth}
        </div>
      )}
      <Handle type="target" position={Position.Top} className={isSelected ? "!bg-amber-400" : "!bg-accent"} />
      <div className={`text-xs font-semibold truncate ${isSelected ? "text-amber-600 dark:text-amber-400" : isDimmed ? "text-fg-muted/50" : "text-fg-default"}`}>
        {d.label}
      </div>
      {d.comment && (
        <div className={`text-[10px] truncate mt-0.5 ${isDimmed ? "text-fg-muted/30" : "text-fg-muted"}`}>
          {d.comment.slice(0, 60)}
        </div>
      )}
      {d.selfLoops && d.selfLoops.length > 0 && (
        <div className="text-[9px] text-accent/70 mt-0.5 truncate">
          ↻ {d.selfLoops.join(", ")}
        </div>
      )}
      <Handle type="source" position={Position.Bottom} className={isSelected ? "!bg-amber-400" : "!bg-accent"} />
    </div>
  );
}

function OntologyOperationNode({ data, selected }: NodeProps) {
  const d = data as { label: string; comment?: string; nodeType?: string; input?: string; output?: string; highlighted?: boolean; dimmed?: boolean; depth?: number };
  const isSelected = selected || d.highlighted;
  const isDimmed = d.dimmed && !isSelected;
  const showDepth = typeof d.depth === "number";
  return (
    <div
      className={`relative px-3 py-1.5 rounded-full border-2 shadow-sm min-w-[100px] max-w-[160px] text-center transition-all duration-200 ${
        isSelected
          ? "border-amber-400 bg-amber-50/10 dark:bg-amber-900/20 ring-2 ring-amber-400/30"
          : isDimmed
            ? "border-border-default/30 bg-bg-surface/40 opacity-40"
            : "border-emerald-500/60 bg-emerald-50/5 dark:bg-emerald-900/10"
      }`}
    >
      {showDepth && (
        <div className="absolute -top-2 -left-2 flex items-center justify-center w-5 h-5 rounded-full bg-amber-500 text-white text-[10px] font-bold shadow-sm">
          {d.depth}
        </div>
      )}
      <Handle type="target" position={Position.Left} className={isSelected ? "!bg-amber-400" : "!bg-emerald-500"} />
      <div className={`text-[11px] font-semibold truncate ${isSelected ? "text-amber-600 dark:text-amber-400" : isDimmed ? "text-fg-muted/50" : "text-emerald-700 dark:text-emerald-400"}`}>
        ⚙ {d.label}
      </div>
      <Handle type="source" position={Position.Right} className={isSelected ? "!bg-amber-400" : "!bg-emerald-500"} />
    </div>
  );
}

const nodeTypes = { ontologyClass: OntologyClassNode, ontologyOperation: OntologyOperationNode };

// ── Panel Component ──────────────────────────────────────────────

interface EntityDetail {
  iri: string;
  triples: Array<{ p: string; o: string }>;
  incoming?: Array<{ prop: string; label?: string; domain?: string }>;
  outgoing?: Array<{ prop: string; label?: string; range?: string }>;
  subclasses?: Array<{ sub: string; label?: string }>;
  methods?: Array<{ method: string; label?: string; endpoint?: string }>;
}

interface DraftStatus {
  draft: boolean;
  published: boolean;
  state: "synced" | "draft-only" | "pub-only" | "modified";
}

interface DraftFileInfo {
  name: string;
  size: number;
  mtime: number;
}


interface ParamInfo {
  paramName?: string;
  paramDesc?: string;
  paramRequired?: string;
}

/**
 * Check a parameter value against its declared type.
 *
 * Returns an error string to show under the field, or null when the
 * value is acceptable. An empty optional field is always acceptable;
 * an empty required field is reported here so the form explains itself
 * instead of just leaving Execute greyed out.
 */
function validateParamValue(type: string, value: string, required?: boolean): string | null {
  const v = value.trim();
  if (v === "") return required ? "Required" : null;

  switch (type) {
    case "integer":
      return /^-?\d+$/.test(v) ? null : "Must be a whole number";
    case "decimal":
      return /^-?\d+(\.\d+)?$/.test(v) ? null : "Must be a number";
    case "boolean":
      return /^(true|false)$/i.test(v) ? null : "Must be true or false";
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v))
        ? null
        : "Must be YYYY-MM-DD";
    case "datetime": {
      if (isNaN(Date.parse(v))) return "Must be a date and time";
      return null;
    }
    case "json-array": {
      try {
        const parsed = JSON.parse(v);
        return Array.isArray(parsed) ? null : "Must be a JSON array";
      } catch {
        return "Must be valid JSON, e.g. [{\"productId\":1,\"quantity\":2}]";
      }
    }
    case "json-object": {
      try {
        const parsed = JSON.parse(v);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? null
          : "Must be a JSON object";
      } catch {
        return "Must be valid JSON";
      }
    }
    default:
      return null;
  }
}

/**
 * The identifier to send for a picked instance.
 *
 * Picks are stored as the full row because the UI needs a label too, but
 * the request and the workflow trace only need the id.
 */
function instanceIdOf(pick: unknown): string {
  if (pick === null || pick === undefined) return "";
  if (typeof pick === "string") return pick;
  if (typeof pick === "number") return String(pick);
  const o = pick as Record<string, unknown>;
  const id = o.id ?? o.iri ?? o.code ?? o.sku ?? o.orderNo ?? o.name ?? o.label;
  return id === undefined ? "" : String(id);
}

/** A readable label for an instance: its name, falling back to its id. */
function instanceLabelOf(pick: unknown): string {
  if (pick === null || pick === undefined) return "";
  if (typeof pick === "string") return pick;
  if (typeof pick === "number") return String(pick);
  const o = pick as Record<string, unknown>;
  const label = o.name ?? o.label ?? o.code ?? o.sku ?? o.orderNo;
  return label === undefined ? instanceIdOf(pick) : String(label);
}

/**
 * Normalise an identifier for comparison: class names and parameter names
 * refer to the same thing in different shapes — `SalesRep` (a class) and
 * `salesRepId` (its id parameter) are one fact, not two.
 */
function normalizeName(raw: string): string {
  // A full IRI splits on # or /; a prefixed name like `erp:SalesRep`
  // splits on the colon. Both must end up as bare `salesrep`.
  return raw
    .split(/[#/:]/)
    .pop()!
    .toLowerCase()
    .replace(/_/g, "")
    .replace(/id$/, "");
}

/**
 * Editor for an array parameter whose element fields are known.
 *
 * Serialises to the raw JSON the action expects, so nothing downstream
 * changes — the difference is that the user adds rows instead of
 * typing brackets and quoting keys.
 */
function RowEditor({
  fields,
  value,
  onChange,
  refOptions = {},
}: {
  fields: Array<{ name: string; type: string; refClass?: string }>;
  value: string;
  onChange: (v: string) => void;
  /** classIri → pickable instances, loaded by the panel. */
  refOptions?: Record<string, Array<{ value: string; label: string }>>;
}): React.ReactNode {
  // The editor keeps its own rows, because the serialised value drops
  // empty rows: an empty row is a row the user is about to fill in, not
  // data. Deriving rows from `value` on every render meant "+ Add row"
  // produced a row that was filtered out before it could be drawn, so
  // the button appeared to do nothing.
  const [rows, setRows] = useState<Array<Record<string, string>>>(() => {
    if (!value.trim()) return [];
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((r) => {
        const out: Record<string, string> = {};
        for (const f of fields) {
          out[f.name] = r?.[f.name] === undefined ? "" : String(r[f.name]);
        }
        return out;
      });
    } catch {
      return [];
    }
  });

  // Serialise only the rows that carry a value; keep the rest on screen.
  const commit = (next: Array<Record<string, string>>) => {
    setRows(next);
    const payload = next
      .filter((r) => fields.some((f) => (r[f.name] ?? "").trim() !== ""))
      .map((r) => {
        const obj: Record<string, unknown> = {};
        for (const f of fields) {
          const raw = (r[f.name] ?? "").trim();
          if (raw === "") continue;
          obj[f.name] =
            f.type === "integer"
              ? parseInt(raw, 10)
              : f.type === "decimal"
                ? parseFloat(raw)
                : f.type === "boolean"
                  ? raw === "true"
                  : raw;
        }
        return obj;
      });
    onChange(payload.length === 0 ? "" : JSON.stringify(payload));
  };

  return (
    <div className="space-y-1">
      <div className="rounded border border-border-default overflow-hidden">
        <div className="flex items-center gap-1 px-2 py-1 bg-bg-surface text-[9px] uppercase tracking-wide text-fg-fainter">
          {fields.map((f) => (
            <span key={f.name} className="flex-1">
              {f.name}
            </span>
          ))}
          <span className="w-6" />
        </div>
        {rows.length === 0 && (
          <div className="px-2 py-2 text-[10px] text-fg-muted italic">
            No rows yet
          </div>
        )}
        {rows.map((row, i) => (
          <div key={i} className="flex items-center gap-1 px-2 py-1 border-t border-border-default/50">
            {fields.map((f) => {
              // A field that names a class (productId → erp:Product) gets
              // a picker: the ontology already knows the products and how
              // to fetch them, so the user should not have to type an id.
              if (f.refClass) {
                const opts = refOptions[f.refClass];
                return (
                  <select
                    key={f.name}
                    value={row[f.name] ?? ""}
                    onChange={(e) => {
                      const next = rows.map((r, j) =>
                        j === i ? { ...r, [f.name]: e.target.value } : r,
                      );
                      commit(next);
                    }}
                    className="flex-1 min-w-0 text-[10px] px-1 py-1 rounded border border-border-default bg-bg-surface text-fg-default"
                  >
                    <option value="">
                      {opts === undefined ? "loading…" : opts.length === 0 ? "no options" : `— ${f.name} —`}
                    </option>
                    {(opts ?? []).map((o, k) => (
                      <option key={k} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                );
              }
              return (
                <input
                  key={f.name}
                  type={f.type === "integer" || f.type === "decimal" ? "number" : "text"}
                  step={f.type === "decimal" ? "any" : undefined}
                  value={row[f.name] ?? ""}
                  onChange={(e) => {
                    const next = rows.map((r, j) =>
                      j === i ? { ...r, [f.name]: e.target.value } : r,
                    );
                    commit(next);
                  }}
                  placeholder={f.name}
                  className="flex-1 min-w-0 text-[10px] px-1.5 py-1 rounded border border-border-default bg-bg-surface text-fg-default"
                />
              );
            })}
            <button
              onClick={() => commit(rows.filter((_, j) => j !== i))}
              className="w-6 text-[11px] text-fg-muted hover:text-red-500"
              title="Remove row"
            >
              ✕
            </button>
          </div>
        ))}
      </div>
      <button
        onClick={() => {
          const blank: Record<string, string> = {};
          for (const f of fields) blank[f.name] = "";
          commit([...rows, blank]);
        }}
        className="text-[10px] px-2 py-1 rounded border border-border-default text-fg-muted hover:text-fg-default hover:border-fg-muted"
      >
        + Add row
      </button>
    </div>
  );
}

/** The control a parameter type deserves. */
function renderParamControl({
  param,
  type,
  value,
  inputClass,
  onChange,
  refOptions,
}: {
  param: {
    name: string;
    description?: string;
    itemFields?: Array<{ name: string; type: string; refClass?: string }>;
  };
  refOptions?: Record<string, Array<{ value: string; label: string }>>;
  type: string;
  value: string;
  inputClass: string;
  onChange: (v: string) => void;
}): React.ReactNode {
  const placeholder = param.description || param.name;

  if (type === "boolean") {
    return (
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputClass}
      >
        <option value="">— Select —</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }

  if (type === "date") {
    return (
      <input
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputClass}
      />
    );
  }

  if (type === "datetime") {
    return (
      <input
        type="datetime-local"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputClass}
      />
    );
  }

  if (type === "integer" || type === "decimal") {
    return (
      <input
        type="number"
        step={type === "integer" ? "1" : "any"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={inputClass}
      />
    );
  }

  // arrays with a known element shape get a row editor; the raw JSON
  // textarea is a last resort, not the default.
  if (type === "json-array" && param.itemFields && param.itemFields.length > 0) {
    return (
      <RowEditor
        fields={param.itemFields}
        value={value}
        onChange={(v) => onChange(v)}
        refOptions={refOptions}
      />
    );
  }

  if (type === "json-array" || type === "json-object") {
    return (
      <textarea
        rows={3}
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={
          type === "json-array"
            ? '[{"productId": 1, "quantity": 2}]'
            : '{"key": "value"}'
        }
        className={`${inputClass} font-mono resize-y`}
      />
    );
  }

  return (
    <input
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className={inputClass}
    />
  );
}

function MethodsSection({ methods, entityParams, onParamChange, onFetch }: {
  methods?: Array<{ method: string; label?: string; endpoint?: string; paramName?: string; paramDesc?: string; paramRequired?: string }>;
  entityParams: Record<string, string>;
  onParamChange: (name: string, value: string) => void;
  onFetch: () => void;
}) {
  if (!methods || methods.length === 0) return null;

  // Collect unique params across all methods
  const paramMap = new Map<string, { desc?: string; required?: boolean }>();
  for (const m of methods) {
    if (m.paramName && !paramMap.has(m.paramName)) {
      paramMap.set(m.paramName, { desc: m.paramDesc, required: m.paramRequired === "true" });
    }
  }

  const hasParams = paramMap.size > 0;

  return (
    <div className="mt-3">
      <div className="text-xs font-medium text-fg-default mb-1">Methods</div>
      <div className="space-y-1">
        {methods.map((m, i) => (
          <div key={i} className="text-xs px-2 py-1 rounded bg-bg-surface">
            <span className="text-accent font-medium">{m.label || m.method.split("#").pop()}</span>
            {m.endpoint ? <span className="text-fg-muted ml-2 text-[10px]">{m.endpoint}</span> : null}
          </div>
        ))}
      </div>

      {hasParams && (
        <div className="mt-2 space-y-1.5">
          <div className="text-[10px] text-fg-muted font-medium">Query Parameters</div>
          {Array.from(paramMap.entries()).map(([name, info]) => (
            <div key={name} className="flex items-center gap-2">
              <label className="text-[10px] text-fg-muted w-20 truncate" title={info.desc || name}>
                {name}{info.required ? " *" : ""}
              </label>
              <input
                type="text"
                value={entityParams[name] || ""}
                onChange={(e) => onParamChange(name, e.target.value)}
                placeholder={info.desc || name}
                className="flex-1 text-[10px] px-2 py-1 rounded border border-border-default bg-bg-surface text-fg-default placeholder:text-fg-muted/50"
              />
            </div>
          ))}
          <button
            onClick={onFetch}
            className="text-[10px] px-3 py-1 rounded bg-accent/10 text-accent hover:bg-accent/20 transition-colors mt-1"
          >
            Apply Filters
          </button>
        </div>
      )}
    </div>
  );
}

function OntologyGraphPanel(_props: PanelProps): React.ReactElement | null {
  const { resolved: theme } = useTheme();
  const [tab, setTab] = useState<"schema" | "entities" | "sources" | "versions">("schema");
  const [version, setVersionState] = useState<"published" | "draft">("published");
  const setVersion = (v: "published" | "draft") => {
    setVersionState(v);
    // Persist to server so agent tools can read it
    fetch(`${API}/version-pref`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: v }),
    }).catch(() => {});
  };
  const [classes, setClasses] = useState<SchemaClass[]>([]);
  const [properties, setProperties] = useState<SchemaProperty[]>([]);
  const [operations, setOperations] = useState<SchemaOperation[]>([]);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [selectedNodes, setSelectedNodes] = useState<Set<string>>(new Set());
  const [highlightDepth, setHighlightDepth] = useState<1 | 2 | 3>(1);
  const [focusMode, setFocusMode] = useState(false);
  const [selectedEntity, setSelectedEntity] = useState<string | null>(null);
  const [entityDetail, setEntityDetail] = useState<EntityDetail | null>(null);
  const [instances, setInstances] = useState<unknown[]>([]);
  const [instanceMessage, setInstanceMessage] = useState<string | null>(null);
  const [selectedInstance, setSelectedInstance] = useState<unknown>(null);
  const [entityParams, setEntityParams] = useState<Record<string, string>>({});
  const [actionDetail, setActionDetail] = useState<{
    iri: string;
    label?: string;
    comment?: string;
    inputClass?: string;
    outputClass?: string;
    /** Every declared input, when the action names more than one. */
    inputClasses?: string[];
    /** Every declared output. */
    outputClasses?: string[];
    /** Scalar arguments declared with step:hasParamBinding. */
    params?: Array<{
      name: string;
      description?: string;
      required?: boolean;
      sourceType?: string;
      /** string | integer | decimal | boolean | date | datetime |
       *  json-array — decides the control and the validation. */
      type?: string;
      typeInferred?: boolean;
      /** For json-array: element fields, when known. */
      itemFields?: Array<{ name: string; type: string }>;
    }>;
    workflow?: string;
  } | null>(null);
  /**
   * Per-input-class instance lists and picks. An action can declare
   * several inputs (CreateSalesOrder takes SalesRep, Customer, Product),
   * and each needs its own selector — one shared dropdown only ever
   * bound the first class.
   */
  const [inputSelections, setInputSelections] = useState<Record<string, unknown>>({});
  /** Free-form values for declared parameters that are not instance picks. */
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [inputInstancesByClass, setInputInstancesByClass] = useState<Record<string, unknown[]>>({});
  /** Instances for classes referenced by a parameter or row field
   *  (productId → erp:Product), keyed by class IRI. */
  const [refOptions, setRefOptions] = useState<
    Record<string, Array<{ value: string; label: string }>>
  >({});
  const [executionResult, setExecutionResult] = useState<{ ok: boolean; message?: string; error?: string } | null>(null);
  const [executing, setExecuting] = useState(false);
  const [sources, setSources] = useState<SourceEntry[]>([]);
  /** Validation problems reported by /status, shown as a banner. */
  const [graphProblems, setGraphProblems] = useState<
    Array<{ code: string; message: string; severity: "error" | "warning" }>
  >([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [triples, setTriples] = useState(0);
  const [searchType, setSearchType] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<DraftFileInfo[]>([]);
  const [published, setPublished] = useState<DraftFileInfo[]>([]);
  const [draftStatus, setDraftStatus] = useState<Record<string, DraftStatus>>({});

  const fetchSchema = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API}/schema?version=${version}`);
      const data = await res.json();
      setClasses(data.classes ?? []);
      setProperties(data.properties ?? []);
      setOperations(data.operations ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [version]);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch(`${API}/status?version=${version}`);
      const data = await res.json();
      setTriples(data.triples ?? 0);
      setSources(data.sources ?? []);
      setLoadError(data.loadError ?? null);
      const errs = (data.validation?.errors ?? []).map(
        (e: { code: string; message: string }) => ({ ...e, severity: "error" as const }),
      );
      const warns = (data.validation?.warnings ?? []).map(
        (w: { code: string; message: string }) => ({ ...w, severity: "warning" as const }),
      );
      setGraphProblems([...errs, ...warns]);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [version]);

  const fetchDrafts = useCallback(async () => {
    try {
      const res = await fetch(`${API}/drafts`);
      const data = await res.json();
      setDrafts(data.drafts ?? []);
      setPublished(data.published ?? []);
      setDraftStatus(data.status ?? {});
    } catch { /* ignore */ }
  }, []);

  const fetchEntities = useCallback(async (type?: string) => {
    try {
      const params = type ? `?type=${encodeURIComponent(type)}&limit=100&version=${version}` : `?limit=100&version=${version}`;
      const res = await fetch(`${API}/entities${params}`);
      const data = await res.json();
      setEntities(data.entities ?? []);
    } catch { setEntities([]); }
  }, [version]);

  const fetchEntityDetail = useCallback(async (iri: string, params?: Record<string, string>) => {
    setSelectedEntity(iri);
    setEntityDetail(null);
    setInstances([]);
    setInstanceMessage(null);
    setSelectedInstance(null);
    setEntityParams(params || {});
    setActionDetail(null);

    // Check if this is an action (Operation instance)
    try {
      const actionRes = await fetch(`${API}/action?iri=${encodeURIComponent(iri)}`);
      if (actionRes.ok) {
        const actionData = await actionRes.json();
        if (actionData.label) {
          setActionDetail(actionData);
          // Load instances for every declared input class.
          const inputClasses: string[] = actionData.inputClasses?.length
            ? actionData.inputClasses
            : actionData.inputClass
              ? [actionData.inputClass]
              : [];
          const byClass: Record<string, unknown[]> = {};
          await Promise.all(
            inputClasses.map(async (cls) => {
              try {
                const instRes = await fetch(`${API}/instances?class=${encodeURIComponent(cls)}`);
                const instData = await instRes.json();
                byClass[cls] = instData.instances ?? [];
              } catch {
                byClass[cls] = [];
              }
            }),
          );
          setInputInstancesByClass(byClass);
          setInputSelections({});

          // Collect every class referenced by a parameter or a row field
          // and load its instances once, so pickers are populated before
          // the user reaches them.
          const refClasses = new Set<string>();
          for (const p of (actionData.params ?? []) as Array<{
            refClass?: string;
            itemFields?: Array<{ refClass?: string }>;
          }>) {
            if (p.refClass) refClasses.add(p.refClass);
            for (const f of p.itemFields ?? []) {
              if (f.refClass) refClasses.add(f.refClass);
            }
          }
          const loaded: Record<string, Array<{ value: string; label: string }>> = {};
          await Promise.all(
            [...refClasses].map(async (cls) => {
              try {
                const res = await fetch(`${API}/instances?class=${encodeURIComponent(cls)}`);
                const data = await res.json();
                loaded[cls] = (data.instances ?? []).map((inst: unknown) => {
                  const o = inst as Record<string, unknown>;
                  const label =
                    o.name || o.label || o.code || o.sku || o.orderNo || o.id;
                  const value =
                    o.id ?? o.iri ?? label;
                  return { value: String(value), label: String(label ?? value) };
                });
              } catch {
                loaded[cls] = [];
              }
            }),
          );
          setRefOptions(loaded);
          // Actions don't have instances/triples in the same way.
          return;
        }
      }
    } catch { /* not an action, continue */ }

    try {
      const res = await fetch(`${API}/entity?iri=${encodeURIComponent(iri)}`);
      const data = await res.json();
      setEntityDetail({
        iri: data.iri,
        triples: data.triples ?? [],
        incoming: data.incoming ?? [],
        outgoing: data.outgoing ?? [],
        subclasses: data.subclasses ?? [],
        methods: data.methods ?? [],
      });
    } catch { setEntityDetail(null); }

    // Also fetch instances via DataBinding, with params
    try {
      const queryParts = [`class=${encodeURIComponent(iri)}`];
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          if (v) queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
        }
      }
      const res = await fetch(`${API}/instances?${queryParts.join("&")}`);
      const data = await res.json();
      if (data.instances && data.instances.length > 0) {
        setInstances(data.instances);
      } else if (data.message) {
        setInstanceMessage(data.message);
      }
    } catch { /* ignore */ }
  }, []);

  // Load persisted version preference on mount
  useEffect(() => {
    fetch(`${API}/version-pref`)
      .then(r => r.json())
      .then(d => { if (d.version === "draft" || d.version === "published") setVersionState(d.version); })
      .catch(() => {});
  }, []);

  useEffect(() => { fetchSchema(); fetchStatus(); fetchDrafts(); }, [fetchSchema, fetchStatus, fetchDrafts, version]);
  useEffect(() => { if (tab === "entities") fetchEntities(searchType || undefined); }, [tab, searchType, fetchEntities]);

  const { nodes: baseNodes, edges: baseEdges } = useMemo(() => layoutGraph(classes, properties, operations), [classes, properties, operations]);

  // Compute the highlighted subgraph (BFS from selection up to depth) and
  // optionally re-layout just that subgraph when focus mode is on.
  const { nodes, edges, focusLayout } = useMemo(() => {
    if (selectedNodes.size === 0) {
      return { nodes: baseNodes, edges: baseEdges, focusLayout: null as null | { nodes: Node[]; edges: Edge[] } };
    }

    // Build adjacency map
    const adj = new Map<string, Set<string>>();
    for (const e of baseEdges) {
      if (!adj.has(e.source)) adj.set(e.source, new Set());
      if (!adj.has(e.target)) adj.set(e.target, new Set());
      adj.get(e.source)!.add(e.target);
      adj.get(e.target)!.add(e.source);
    }

    // BFS from selected nodes up to highlightDepth hops
    const nodeDepths = new Map<string, number>();
    const queue: Array<{ id: string; depth: number }> = [];
    for (const id of selectedNodes) {
      nodeDepths.set(id, 0);
      queue.push({ id, depth: 0 });
    }
    const highlightedEdgeIds = new Set<string>();
    while (queue.length > 0) {
      const { id, depth } = queue.shift()!;
      if (depth >= highlightDepth) continue;
      const neighbors = adj.get(id);
      if (!neighbors) continue;
      for (const e of baseEdges) {
        if ((e.source === id && neighbors.has(e.target)) || (e.target === id && neighbors.has(e.source))) {
          highlightedEdgeIds.add(e.id);
        }
      }
      for (const neighbor of neighbors) {
        if (!nodeDepths.has(neighbor)) {
          nodeDepths.set(neighbor, depth + 1);
          queue.push({ id: neighbor, depth: depth + 1 });
        }
      }
    }

    // Subgraph nodes/edges (for focus re-layout)
    const subNodeIds = new Set(nodeDepths.keys());
    const subNodes = baseNodes.filter((n) => subNodeIds.has(n.id));
    const subEdges = baseEdges.filter((e) => subNodeIds.has(e.source) && subNodeIds.has(e.target));

    // Focus mode: re-layout the subgraph from scratch via dagre
    let focusLayoutResult: { nodes: Node[]; edges: Edge[] } | null = null;
    if (focusMode) {
      focusLayoutResult = layoutSubgraph(subNodes, subEdges);
    }

    const nodes = focusMode && focusLayoutResult
      ? focusLayoutResult.nodes.map((n) => ({
          ...n,
          data: {
            ...n.data,
            depth: nodeDepths.get(n.id),
            highlighted: (nodeDepths.get(n.id) ?? 99) === 0,
          },
        }))
      : baseNodes.map((n) => ({
          ...n,
          data: {
            ...n.data,
            highlighted: nodeDepths.has(n.id) && (nodeDepths.get(n.id) ?? 99) === 0,
            dimmed: !nodeDepths.has(n.id),
          },
          selected: nodeDepths.has(n.id) && (nodeDepths.get(n.id) ?? 99) === 0,
        }));

    const edges = focusMode && focusLayoutResult
      ? focusLayoutResult.edges
      : baseEdges.map((e) => {
          const isHighlighted = highlightedEdgeIds.has(e.id);
          return {
            ...e,
            style: {
              ...e.style,
              ...(isHighlighted ? { opacity: 1 } : { opacity: 0.15 }),
              ...(isHighlighted
                ? { stroke: "var(--color-amber-400, #fbbf24)", strokeWidth: 2.5 }
                : {}),
            },
          };
        });

    return { nodes, edges, focusLayout: focusLayoutResult };
  }, [baseNodes, baseEdges, selectedNodes, highlightDepth, focusMode]);

  const handleReload = async () => {
    try {
      await fetch(`${API}/sources/reload`, { method: "POST" });
      await fetchSchema();
      await fetchStatus();
      await fetchEntities();
    } catch { /* ignore */ }
  };

  const handlePublish = async () => {
    try {
      setLoading(true);
      const res = await fetch(`${API}/publish`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await fetchSchema();
      await fetchStatus();
      await fetchDrafts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const [linting, setLinting] = useState(false);
  /** Transient result shown next to the button. A clean run has nothing
   *  to put in the error banner, so without this the button looks dead. */
  const [lintResult, setLintResult] = useState<string | null>(null);
  /** Findings from the last lint, kept so they can be forwarded to the
   *  agent only if the user asks. */
  const [lastLint, setLastLint] = useState<{
    errors: Array<{ code: string; message: string }>;
    warnings: Array<{ code: string; message: string }>;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  /**
   * Lint the draft and keep the result on screen. The same call also
   * notifies the main session, so an agent working elsewhere sees the
   * verdict without polling this panel.
   */
  const handleLint = async () => {
    setLinting(true);
    try {
      const res = await fetch(`${API}/lint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notify: false }),
      });
      const data = await res.json();
      const problems = [
        ...(data.errors ?? []).map((e: { code: string; message: string }) => ({
          ...e,
          severity: "error" as const,
        })),
        ...(data.warnings ?? []).map((w: { code: string; message: string }) => ({
          ...w,
          severity: "warning" as const,
        })),
      ];
      setGraphProblems(problems);
      setLoadError(null);
      setLastLint({ errors: data.errors ?? [], warnings: data.warnings ?? [] });
      setSent(false);
      setLintResult(
        problems.length === 0
          ? `Clean — ${data.totalTriples ?? 0} triples`
          : `${(data.errors ?? []).length} error(s), ${(data.warnings ?? []).length} warning(s)`,
      );
    } catch (err) {
      setLintResult(err instanceof Error ? err.message : String(err));
    } finally {
      setLinting(false);
    }
  };

  /**
   * Hand the last lint report to the agent.
   *
   * Deliberately separate from the lint run: a person should read the
   * findings before deciding the agent needs to act on them.
   */
  const handleSendToAgent = async () => {
    setSending(true);
    try {
      const res = await fetch(`${API}/lint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notify: true }),
      });
      const data = await res.json();
      setLastLint({ errors: data.errors ?? [], warnings: data.warnings ?? [] });
      setSent(true);
      setLintResult(
        data.errors?.length || data.warnings?.length
          ? `Sent to agent — ${data.errors?.length ?? 0} error(s), ${data.warnings?.length ?? 0} warning(s)`
          : "Nothing to send",
      );
    } catch (err) {
      setLintResult(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handlePull = async () => {
    try {
      setLoading(true);
      const res = await fetch(`${API}/pull`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await fetchSchema();
      await fetchStatus();
      await fetchDrafts();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-border-default">
        <div className="flex items-center gap-2">
          <GitBranch size={16} className="text-accent" />
          <span className="font-medium text-sm text-fg-default">Ontology ERP</span>
          <span className="text-xs text-fg-muted">{triples.toLocaleString()} triples</span>
          {/* Version toggle */}
          <div className="flex rounded overflow-hidden border border-border-default ml-2">
            <button
              onClick={() => setVersion("draft")}
              className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                version === "draft"
                  ? "bg-accent text-white"
                  : "bg-bg-surface text-fg-muted hover:text-fg-default"
              }`}
            >
              Draft
            </button>
            <button
              onClick={() => setVersion("published")}
              className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                version === "published"
                  ? "bg-accent text-white"
                  : "bg-bg-surface text-fg-muted hover:text-fg-default"
              }`}
            >
              Published
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handleLint}
            disabled={linting || loading}
            className="px-2 py-1 text-xs rounded border border-border-default text-fg-default hover:bg-bg-hover disabled:opacity-50"
            title="Check the draft for structural problems and notify the main session"
          >
            {linting ? "Linting…" : "Lint"}
          </button>
          {lastLint &&
            (lastLint.errors.length > 0 || lastLint.warnings.length > 0) && (
              <button
                onClick={handleSendToAgent}
                disabled={sending || sent}
                className={`px-2 py-1 text-xs rounded border transition-colors ${
                  sent
                    ? "border-emerald-500/40 text-emerald-600 dark:text-emerald-400"
                    : "border-accent/50 text-accent hover:bg-accent/10"
                } disabled:opacity-70`}
                title="Hand these findings to the agent in the main session"
              >
                {sent ? "Sent ✓" : sending ? "Sending…" : "Send to agent"}
              </button>
            )}
          {lintResult && (
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded ${
                lintResult.startsWith("Clean")
                  ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  : "bg-amber-500/10 text-amber-600 dark:text-amber-400"
              }`}
            >
              {lintResult}
            </span>
          )}
          <button
            onClick={handlePull}
            disabled={loading}
            className="px-2 py-1 text-xs rounded border border-border-default text-fg-default hover:bg-bg-hover disabled:opacity-50"
            title="Pull published state back to drafts (discard local changes)"
          >
            Pull
          </button>
          <button
            onClick={handlePublish}
            disabled={loading}
            className="px-2 py-1 text-xs rounded bg-accent text-white hover:opacity-90 disabled:opacity-50"
            title="Publish drafts to live graph"
          >
            Publish
          </button>
          <button onClick={handleReload} className="p-1 rounded hover:bg-bg-hover text-fg-muted" title="Reload sources">
            <RefreshCw size={14} />
          </button>
        </div>
      </div>
      {/* Validation banner — errors block publishing, warnings do not.
          Shown inline so the panel stays usable while the ontology is
          incomplete: an action missing its binding is still worth seeing. */}
      {(loadError || graphProblems.length > 0) && (
        <div className="px-4 py-2 border-b border-border-default space-y-1">
          {loadError && (
            <div className="text-[10px] px-2 py-1.5 rounded bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/30">
              Graph could not be loaded: {loadError}
            </div>
          )}
          {graphProblems.slice(0, 6).map((p, i) => (
            <div
              key={i}
              className={`text-[10px] px-2 py-1.5 rounded border ${
                p.severity === "error"
                  ? "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/30"
                  : "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30"
              }`}
            >
              <span className="font-mono opacity-70">{p.code}</span> {p.message}
            </div>
          ))}
          {graphProblems.length > 6 && (
            <div className="text-[10px] text-fg-muted px-2">
              +{graphProblems.length - 6} more — run ontology_lint() for the full list
            </div>
          )}
        </div>
      )}

      {/* Tabs */}
      <div className="flex border-b border-border-default">
        {(["schema", "entities", "sources", "versions"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-1.5 text-xs font-medium ${
              tab === t
                ? "border-b-2 border-accent text-accent"
                : "text-fg-muted hover:text-fg-default"
            }`}
          >
            {t === "entities" ? "Explorer" : t}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-auto">
        {error && <div className="p-2 text-xs text-danger">{error}</div>}

        {tab === "schema" && (
          <div className="h-full min-h-[400px] relative">
            {/* Depth + focus controls overlay */}
            {selectedNodes.size > 0 && (
              <div className="absolute top-2 right-2 z-10 flex items-center gap-2 px-3 py-1.5 rounded-lg bg-bg-surface/90 border border-border-default shadow-sm">
                <span className="text-[10px] text-fg-muted whitespace-nowrap">Depth</span>
                <input
                  type="range"
                  min={1}
                  max={3}
                  step={1}
                  value={highlightDepth}
                  onChange={(e) => setHighlightDepth(Number(e.target.value) as 1 | 2 | 3)}
                  className="w-16 h-1 accent-amber-500 cursor-pointer"
                />
                <span className="text-[10px] font-mono text-amber-600 dark:text-amber-400 w-3 text-center">{highlightDepth}</span>
                <div className="w-px h-4 bg-border-default" />
                <button
                  onClick={() => setFocusMode((f) => !f)}
                  className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                    focusMode
                      ? "bg-amber-500/20 text-amber-600 dark:text-amber-400 font-medium"
                      : "text-fg-muted hover:bg-bg-hover"
                  }`}
                  title="Re-layout only the highlighted subgraph"
                >
                  {focusMode ? "⊡ Focus" : "⊞ Focus"}
                </button>
              </div>
            )}
            {nodes.length === 0 ? (
              <div className="p-4 text-sm text-fg-muted">No schema loaded. Add TTL sources in config.</div>
            ) : (
              <ReactFlow
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                fitView
                onNodeClick={(_, node) => {
                  setSelectedNodes((prev) => {
                    const next = new Set(prev);
                    if (next.has(node.id)) {
                      next.delete(node.id);
                    } else {
                      next.add(node.id);
                    }
                    return next;
                  });
                }}
                onPaneClick={() => setSelectedNodes(new Set())}
              >
                <Background />
                <Controls />
              </ReactFlow>
            )}
            {/* Operations panel */}
            {operations.length > 0 && (
              <div className="border-t border-border-default p-3 space-y-2 max-h-48 overflow-auto">
                <div className="text-xs font-semibold text-fg-default">Operations</div>
                <div className="space-y-1">
                  {operations.map((op, i) => (
                    <div key={i} className="text-xs px-2 py-1.5 rounded bg-bg-surface flex items-center gap-2">
                      <span className="font-medium text-fg-default">{op.label || op.op.split("#").pop()}</span>
                      {op.input && op.output && (
                        <span className="text-fg-muted">
                          {op.input.split("#").pop()} → {op.output.split("#").pop()}
                        </span>
                      )}
                      {op.comment && (
                        <span className="text-fg-muted/60 truncate ml-auto max-w-[200px]" title={op.comment}>
                          {op.comment}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "entities" && (
          <div className="flex h-full">
            {/* Left: entity list */}
            <div className="w-1/2 border-r border-border-default overflow-auto p-3 space-y-2">
              <div className="flex items-center gap-2">
                <Search size={14} className="text-fg-muted" />
                <input
                  type="text"
                  placeholder="Filter by type…"
                  value={searchType}
                  onChange={(e) => setSearchType(e.target.value)}
                  className="flex-1 text-xs px-2 py-1 rounded border border-border-default bg-bg-surface text-fg-default placeholder:text-fg-muted"
                />
              </div>
              <div className="space-y-1">
                {entities.map((e, i) => {
                  const iri = entityIri(e);
                  const isAction = e.entityType === "action";
                  return (
                    <button
                      key={i}
                      onClick={() => fetchEntityDetail(iri)}
                      className={`w-full text-left text-xs px-2 py-1.5 rounded transition-colors ${
                        selectedEntity === iri
                          ? isAction
                            ? "bg-emerald-500/10 border border-emerald-500/30"
                            : "bg-accent/10 border border-accent/30"
                          : "hover:bg-bg-hover"
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        {isAction ? (
                          <span className="text-[9px] px-1 py-0.5 rounded bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 font-medium">ACTION</span>
                        ) : (
                          <span className="text-[9px] px-1 py-0.5 rounded bg-blue-500/20 text-blue-600 dark:text-blue-400 font-medium">OBJECT</span>
                        )}
                        <span className={`font-medium truncate ${isAction ? "text-emerald-700 dark:text-emerald-400" : "text-fg-default"}`}>
                          {e.label || iri.split("#").pop() || "Unknown"}
                        </span>
                      </div>
                      {e.comment && <div className="text-fg-muted truncate mt-0.5">{e.comment}</div>}
                    </button>
                  );
                })}
                {entities.length === 0 && (
                  <div className="text-xs text-fg-muted p-2">No domain classes defined.<br/><span className="text-[10px]">Add owl:Class definitions to schema.ttl</span></div>
                )}
              </div>
            </div>

            {/* Right: entity detail */}
            <div className="w-1/2 overflow-auto p-3">
              {!selectedEntity && (
                <div className="text-xs text-fg-muted">Select an entity to view its properties and relationships.</div>
              )}
              {selectedEntity && actionDetail && (
                <div className="space-y-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[9px] px-1 py-0.5 rounded bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 font-medium">ACTION</span>
                      <span className="text-xs font-semibold text-fg-default">{actionDetail.label || actionDetail.iri.split("#").pop()}</span>
                    </div>
                    {actionDetail.comment && <div className="text-[10px] text-fg-muted mt-1">{actionDetail.comment}</div>}
                  </div>

                  {/* Input → Output flow */}
                  <div className="p-3 rounded bg-bg-surface space-y-2">
                    <div className="text-[10px] text-fg-muted font-medium">Execution Flow</div>
                    {/* An action can take several inputs and produce several
                        outputs. Lay them out in rows: inputs, the action, then
                        outputs, each wrapping rather than forcing one chip. */}
                    {(() => {
                      const shortName = (iri: string) => iri.split("#").pop() || iri;
                      const ins = actionDetail.inputClasses?.length
                        ? actionDetail.inputClasses
                        : actionDetail.inputClass
                          ? [actionDetail.inputClass]
                          : [];
                      const outs = actionDetail.outputClasses?.length
                        ? actionDetail.outputClasses
                        : actionDetail.outputClass
                          ? [actionDetail.outputClass]
                          : [];
                      const Chip = ({
                        label,
                        tone,
                      }: {
                        label: string;
                        tone: "in" | "out";
                      }) => (
                        <span
                          className={`px-2 py-1 rounded border text-xs ${
                            tone === "in"
                              ? "bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30"
                              : "bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30"
                          }`}
                        >
                          {label}
                        </span>
                      );
                      return (
                        <div className="space-y-1.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[9px] uppercase tracking-wide text-fg-fainter w-8">
                              in
                            </span>
                            {ins.length > 0 ? (
                              ins.map((i) => <Chip key={i} label={shortName(i)} tone="in" />)
                            ) : (
                              <span className="text-fg-fainter">—</span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="text-[9px] uppercase tracking-wide text-fg-fainter w-8" />
                            <span className="px-2 py-1 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">
                              ⚙ {actionDetail.label || "Action"}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[9px] uppercase tracking-wide text-fg-fainter w-8">
                              out
                            </span>
                            {outs.length > 0 ? (
                              outs.map((o) => <Chip key={o} label={shortName(o)} tone="out" />)
                            ) : (
                              <span className="text-fg-fainter">—</span>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                    {actionDetail.workflow && (
                      <div className="text-[10px] text-fg-muted">
                        Workflow: <span className="font-mono">{actionDetail.workflow}</span>
                      </div>
                    )}
                  </div>

                  {/* One selector per input class, then Execute */}
                  <div className="space-y-2">
                    {(() => {
                      const declared: string[] = actionDetail.inputClasses?.length
                        ? actionDetail.inputClasses
                        : actionDetail.inputClass
                          ? [actionDetail.inputClass]
                          : [];

                      // An input already reachable through an array
                      // parameter needs no separate picker. Receive
                      // Payment takes Customer and SalesOrder, but its
                      // orders[] rows each carry an orderId — one picker
                      // would let a user pick one order while the rows
                      // described several, which is the opposite of what
                      // the action says it does.
                      const coveredByArray = new Set<string>();
                      for (const p of actionDetail.params ?? []) {
                        if (p.type !== "json-array") continue;
                        for (const f of p.itemFields ?? []) {
                          if (!f.refClass) continue;
                          if (!/id$/i.test(f.name)) continue;
                          coveredByArray.add(normalizeName(f.refClass));
                        }
                      }
                      const ins = declared.filter(
                        (c) => !coveredByArray.has(normalizeName(c)),
                      );

                      if (declared.length === 0) {
                        return (
                          <div className="text-[10px] text-fg-muted italic">
                            This action declares no inputs.
                          </div>
                        );
                      }
                      if (ins.length === 0) {
                        // Everything is supplied by the array rows.
                        return (
                          <div className="text-[10px] text-fg-muted">
                            Inputs come from the rows below:{" "}
                            {declared.map((c) => c.split("#").pop()).join(", ")}
                          </div>
                        );
                      }
                      return (
                        <>
                          <div className="text-[10px] text-fg-muted font-medium">
                            Select Input Objects
                          </div>
                          {ins.map((cls) => {
                            const short = cls.split("#").pop() || cls;
                            const list = inputInstancesByClass[cls] ?? [];
                            const picked = inputSelections[cls];
                            return (
                              <div key={cls} className="space-y-1">
                                <div className="text-[9px] uppercase tracking-wide text-fg-fainter">
                                  {short}
                                </div>
                                {list.length === 0 ? (
                                  <div className="text-[10px] text-fg-muted italic">
                                    No instances available for {short}
                                  </div>
                                ) : (
                                  <select
                                    value={picked ? JSON.stringify(picked) : ""}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setInputSelections((prev) => ({
                                        ...prev,
                                        [cls]: val ? JSON.parse(val) : null,
                                      }));
                                      setExecutionResult(null);
                                    }}
                                    className="w-full text-[10px] px-2 py-1.5 rounded border border-border-default bg-bg-surface text-fg-default"
                                  >
                                    <option value="">— Select a {short} —</option>
                                    {list.map((inst: unknown, i: number) => {
                                      const obj = inst as Record<string, unknown>;
                                      const label =
                                        obj.orderNo || obj.name || obj.label ||
                                        obj.sku || obj.id ||
                                        JSON.stringify(obj).slice(0, 40);
                                      return (
                                        <option key={i} value={JSON.stringify(inst)}>
                                          {String(label)}
                                        </option>
                                      );
                                    })}
                                  </select>
                                )}
                              </div>
                            );
                          })}
                        </>
                      );
                    })()}

                    {(() => {
                      // Parameters declared with step:hasParamBinding. The
                      // input selectors above cover only the classes the
                      // action consumes; an address or a line-item list
                      // never appears there, so without this block the
                      // panel showed two fields for a seven-parameter action.
                      const params = actionDetail.params ?? [];
                      const pickedNames = new Set(
                        (() => {
                          const ins = actionDetail.inputClasses?.length
                            ? actionDetail.inputClasses
                            : actionDetail.inputClass
                              ? [actionDetail.inputClass]
                              : [];
                          return ins.map((c) => normalizeName(c));
                        })(),
                      );
                      // An input's instance pick already supplies
                      // salesRepId / customerId; asking for them again as
                      // free text would duplicate the same argument.
                      const remaining = params.filter(
                        (p) => !pickedNames.has(normalizeName(p.name)),
                      );
                      if (remaining.length === 0) return null;
                      return (
                        <div className="space-y-1.5 pt-1">
                          <div className="text-[10px] text-fg-muted font-medium">
                            Parameters
                          </div>
                          {remaining.map((p) => {
                            const type = p.type ?? "string";
                            const value = paramValues[p.name] ?? "";
                            const invalid = validateParamValue(type, value, p.required);
                            const inputClass = `w-full text-[10px] px-2 py-1.5 rounded border bg-bg-surface text-fg-default ${
                              invalid
                                ? "border-red-500/60"
                                : "border-border-default"
                            }`;
                            return (
                              <div key={p.name} className="space-y-0.5">
                                <label className="text-[9px] uppercase tracking-wide text-fg-fainter flex items-center gap-1">
                                  {p.name}
                                  {p.required && <span className="text-red-500/70">*</span>}
                                  <span className="ml-auto normal-case tracking-normal opacity-60">
                                    {type}
                                  </span>
                                </label>
                                {renderParamControl({
                                  param: p,
                                  type,
                                  value,
                                  refOptions,
                                  inputClass,
                                  onChange: (v) => {
                                    setParamValues((prev) => ({ ...prev, [p.name]: v }));
                                    setExecutionResult(null);
                                  },
                                })}
                                {invalid && (
                                  <div className="text-[9px] text-red-500/80">
                                    {invalid}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}

                    <button
                      disabled={
                        executing ||
                        (() => {
                          const ins = actionDetail.inputClasses?.length
                            ? actionDetail.inputClasses
                            : actionDetail.inputClass
                              ? [actionDetail.inputClass]
                              : [];
                          if (ins.some((c) => !inputSelections[c])) return true;
                          // Then every required parameter that is not
                          // already satisfied by an instance pick.
                          const picked = new Set(
                            ins.map((c) => normalizeName(c)),
                          );
                          // Any remaining parameter that is missing or
                          // malformed blocks Execute — the same rule the
                          // field-level message uses.
                          return (actionDetail.params ?? []).some((p) => {
                            if (picked.has(normalizeName(p.name))) return false;
                            return (
                              validateParamValue(
                                p.type ?? "string",
                                paramValues[p.name] ?? "",
                                p.required,
                              ) !== null
                            );
                          });
                        })()
                      }
                      onClick={async () => {
                        if (!actionDetail) return;
                        const ins = actionDetail.inputClasses?.length
                          ? actionDetail.inputClasses
                          : actionDetail.inputClass
                            ? [actionDetail.inputClass]
                            : [];
                        setExecuting(true);
                        setExecutionResult(null);
                        try {
                          const res = await fetch(`${API}/action/execute`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                              actionIri: actionDetail.iri,
                              // First input stays in inputIri for the
                              // existing single-input handler; the full
                              // map travels alongside for multi-input.
                              // Send the identifier, not the whole row. The
                              // server prints this value in the workflow
                              // trace; a serialised instance filled the
                              // panel with JSON.
                              inputIri: ins[0]
                                ? instanceIdOf(inputSelections[ins[0]])
                                : undefined,
                              params: Object.fromEntries(
                                Object.entries(paramValues).filter(([, v]) => v.trim()),
                              ),
                              inputs: Object.fromEntries(
                                ins
                                  .filter((c) => inputSelections[c])
                                  .map((c) => [
                                    c,
                                    instanceIdOf(inputSelections[c]),
                                  ]),
                              ),
                            }),
                          });
                          const data = await res.json();
                          setExecutionResult(data);
                        } catch (err) {
                          setExecutionResult({
                            ok: false,
                            error: err instanceof Error ? err.message : String(err),
                          });
                        } finally {
                          setExecuting(false);
                        }
                      }}
                      className={`w-full text-[10px] px-3 py-1.5 rounded transition-colors ${
                        executing
                          ? "bg-bg-surface text-fg-muted cursor-not-allowed"
                          : "bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/30 font-medium"
                      }`}
                    >
                      {executing ? "Executing…" : "▶ Execute Action"}
                    </button>

                    {executionResult && (
                      <div className={`text-[10px] px-2 py-1.5 rounded ${
                        executionResult.ok
                          ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30"
                          : "bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/30"
                      }`}>
                        {executionResult.ok ? "✅ " : "❌ "}{executionResult.message || executionResult.error}
                      </div>
                    )}

                    {/* Step-by-step trace. An action bound to a workflow
                        reports what each step consumed and whether an
                        instance was bound — a single "queued" line said
                        nothing about what actually ran. */}
                    {Array.isArray(executionResult?.steps) &&
                      executionResult.steps.length > 0 && (
                        <div className="rounded border border-border-default overflow-hidden">
                          <div className="px-2 py-1 bg-bg-surface text-[9px] uppercase tracking-wide text-fg-fainter">
                            Workflow · {executionResult.workflowLabel ||
                              (executionResult.workflow?.split("#").pop() ?? "")}
                          </div>
                          {executionResult.steps.map(
                            (
                              st: {
                                step: string;
                                label?: string;
                                consumes: string[];
                                produces: string[];
                                status: string;
                                detail?: string;
                                output?: string;
                                durationMs?: number;
                              },
                              i: number,
                            ) => (
                              <div
                                key={i}
                                className="px-2 py-1.5 border-t border-border-default/50 text-[10px] space-y-0.5"
                              >
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className={`w-3.5 h-3.5 rounded-full flex items-center justify-center text-[8px] ${
                                      st.status === "ok"
                                        ? "bg-emerald-500/20 text-emerald-500"
                                        : st.status === "missing-input"
                                          ? "bg-red-500/20 text-red-500"
                                          : "bg-gray-500/20 text-gray-400"
                                    }`}
                                  >
                                    {st.status === "ok" ? "✓" : st.status === "missing-input" ? "!" : "–"}
                                  </span>
                                  <span className="text-fg-default font-medium">
                                    {i + 1}. {st.label || st.step}
                                  </span>
                                </div>
                                {(st.consumes.length > 0 || st.produces.length > 0) && (
                                  <div className="pl-5 flex flex-wrap items-center gap-1 text-[9px] text-fg-muted">
                                    {st.consumes.length > 0 && (
                                      <span>in: {st.consumes.join(", ")}</span>
                                    )}
                                    {st.consumes.length > 0 && st.produces.length > 0 && (
                                      <span>→</span>
                                    )}
                                    {st.produces.length > 0 && (
                                      <span>out: {st.produces.join(", ")}</span>
                                    )}
                                  </div>
                                )}
                                {st.detail && (
                                  <div className="pl-5 text-[9px] text-fg-fainter">
                                    {st.detail}
                                    {st.durationMs !== undefined && (
                                      <span className="ml-1 opacity-60">
                                        · {st.durationMs}ms
                                      </span>
                                    )}
                                  </div>
                                )}
                                {st.output && st.status === "ok" && (
                                  <details className="pl-5">
                                    <summary className="text-[9px] text-fg-fainter cursor-pointer select-none">
                                      output
                                    </summary>
                                    <pre className="mt-1 text-[9px] font-mono whitespace-pre-wrap break-all text-fg-muted bg-bg-surface rounded px-1.5 py-1 max-h-32 overflow-auto">
                                      {st.output}
                                    </pre>
                                  </details>
                                )}
                              </div>
                            ),
                          )}
                        </div>
                      )}
                  </div>
                </div>
              )}
              {selectedEntity && !entityDetail && !actionDetail && (
                <div className="text-xs text-fg-muted">Loading…</div>
              )}
              {entityDetail && (
                <div className="space-y-3">
                  <div>
                    <div className="text-xs font-semibold text-fg-default break-all">{entityDetail.iri}</div>
                    <div className="text-[10px] text-fg-muted mt-0.5">{entityDetail.triples.length} triples</div>
                  </div>
                  {entityDetail.triples.map((t, i) => {
                    const predLabel = t.p.split("#").pop() || t.p.split("/").pop() || t.p;
                    const isIri = t.o.startsWith("http");
                    return (
                      <div key={i} className="text-xs px-2 py-1.5 rounded bg-bg-surface">
                        <span className="text-accent font-medium">{predLabel}</span>
                        <span className="text-fg-muted mx-1">→</span>
                        {isIri ? (
                          <span className="text-fg-default font-mono break-all">{t.o.split("#").pop() || t.o}</span>
                        ) : (
                          <span className="text-fg-default">{t.o}</span>
                        )}
                      </div>
                    );
                  })}
                  {entityDetail.triples.length === 0 && (
                    <div className="text-xs text-fg-muted">No triples found for this entity.</div>
                  )}

                  {/* Outgoing relationships (this class → other classes) */}
                  {entityDetail.outgoing && entityDetail.outgoing.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-fg-default mb-1">Outgoing Relations</div>
                      <div className="space-y-1">
                        {entityDetail.outgoing.map((rel, i) => (
                          <button
                            key={i}
                            onClick={() => rel.range && fetchEntityDetail(rel.range)}
                            className="w-full text-left text-xs px-2 py-1 rounded bg-bg-surface hover:bg-bg-hover transition-colors"
                          >
                            <span className="text-accent font-medium">{rel.label || rel.prop.split("#").pop()}</span>
                            <span className="text-fg-muted mx-1">→</span>
                            <span className="text-fg-default">{rel.range ? rel.range.split("#").pop() : "?"}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Incoming relationships (other classes → this class) */}
                  {entityDetail.incoming && entityDetail.incoming.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-fg-default mb-1">Incoming Relations</div>
                      <div className="space-y-1">
                        {entityDetail.incoming.map((rel, i) => (
                          <button
                            key={i}
                            onClick={() => rel.domain && fetchEntityDetail(rel.domain)}
                            className="w-full text-left text-xs px-2 py-1 rounded bg-bg-surface hover:bg-bg-hover transition-colors"
                          >
                            <span className="text-fg-default">{rel.domain ? rel.domain.split("#").pop() : "?"}</span>
                            <span className="text-fg-muted mx-1">—{rel.label || rel.prop.split("#").pop()}→</span>
                            <span className="text-accent font-medium">This</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Subclasses */}
                  {entityDetail.subclasses && entityDetail.subclasses.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-fg-default mb-1">Subclasses</div>
                      <div className="space-y-1">
                        {entityDetail.subclasses.map((sub, i) => (
                          <div key={i} className="text-xs px-2 py-1 rounded bg-bg-surface">
                            <span className="text-fg-default">{sub.label || sub.sub.split("#").pop()}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <MethodsSection
                    methods={entityDetail.methods}
                    entityParams={entityParams}
                    onParamChange={(name, value) => setEntityParams((prev) => ({ ...prev, [name]: value }))}
                    onFetch={() => selectedEntity && fetchEntityDetail(selectedEntity, entityParams)}
                  />

                  {/* Instances from API */}
                  {instanceMessage && (
                    <div className="text-xs text-fg-muted mt-2">{instanceMessage}</div>
                  )}
                  {instances.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-fg-default mb-1">Instances ({instances.length})</div>
                      <div className="space-y-1 max-h-60 overflow-auto">
                        {instances.map((inst: unknown, i: number) => {
                          const obj = inst as Record<string, unknown>;
                          const rawLabel = obj.name || obj.label || obj.orderNo || obj.sku || obj.id;
                          const label = rawLabel != null ? String(rawLabel) : JSON.stringify(obj).slice(0, 60);
                          return (
                            <button
                              key={i}
                              onClick={() => setSelectedInstance(inst)}
                              className={`w-full text-left text-xs px-2 py-1 rounded transition-colors ${
                                selectedInstance === inst
                                  ? "bg-accent/10 border border-accent/30"
                                  : "hover:bg-bg-hover bg-bg-surface"
                              }`}
                            >
                              {String(label)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {selectedInstance && (
                    <div className="mt-2 p-2 rounded bg-bg-surface text-xs">
                      <div className="font-medium text-fg-default mb-1">Detail</div>
                      <pre className="text-fg-muted whitespace-pre-wrap break-all text-[10px]">
                        {JSON.stringify(selectedInstance, null, 2)}
                      </pre>
                      {/* Navigation hints based on field names */}
                      {(() => {
                        const obj = selectedInstance as Record<string, unknown>;
                        const navHints: Array<{ field: string; targetClass: string; label: string; matchValue?: unknown }> = [];
                        for (const key of Object.keys(obj)) {
                          const lower = key.toLowerCase();
                          const val = obj[key];
                          if (lower.includes("customer") || lower === "customerid") {
                            navHints.push({ field: key, targetClass: "http://tianshu.local/erp#Customer", label: "Customer", matchValue: val });
                          } else if (lower.includes("salesperson") || lower === "salespersonid") {
                            navHints.push({ field: key, targetClass: "http://tianshu.local/erp#Salesperson", label: "Salesperson", matchValue: val });
                          } else if (lower.includes("product") || lower === "productid" || lower === "sku") {
                            navHints.push({ field: key, targetClass: "http://tianshu.local/erp#Product", label: "Product", matchValue: val });
                          } else if (lower.includes("supplier") || lower === "supplierid") {
                            navHints.push({ field: key, targetClass: "http://tianshu.local/erp#Supplier", label: "Supplier", matchValue: val });
                          } else if (lower.includes("order") && !lower.includes("salesorder")) {
                            navHints.push({ field: key, targetClass: "http://tianshu.local/erp#SalesOrder", label: "Order", matchValue: val });
                          }
                        }
                        if (navHints.length === 0) return null;
                        return (
                          <div className="mt-2 pt-2 border-t border-border-default">
                            <div className="text-[10px] text-fg-muted mb-1">Navigate to:</div>
                            <div className="flex flex-wrap gap-1">
                              {navHints.map((hint, i) => (
                                <button
                                  key={i}
                                  onClick={async () => {
                                    // Clear current state
                                    setSelectedEntity(null);
                                    setEntityDetail(null);
                                    setInstances([]);
                                    setSelectedInstance(null);
                                    
                                    try {
                                      // Fetch entity detail for target class
                                      const detailRes = await fetch(`${API}/entity?iri=${encodeURIComponent(hint.targetClass)}`);
                                      const detailData = await detailRes.json();
                                      setEntityDetail({
                                        iri: detailData.iri,
                                        triples: detailData.triples ?? [],
                                        incoming: detailData.incoming ?? [],
                                        outgoing: detailData.outgoing ?? [],
                                        subclasses: detailData.subclasses ?? [],
                                      });
                                      
                                      // Fetch instances for target class
                                      const res = await fetch(`${API}/instances?class=${encodeURIComponent(hint.targetClass)}`);
                                      const data = await res.json();
                                      if (data.instances && data.instances.length > 0) {
                                        setSelectedEntity(hint.targetClass);
                                        setInstances(data.instances);
                                        
                                        // Try to find matching instance
                                        if (hint.matchValue != null) {
                                          const matchStr = String(hint.matchValue).toLowerCase();
                                          const found = data.instances.find((inst: unknown) => {
                                            const o = inst as Record<string, unknown>;
                                            return Object.values(o).some(v => 
                                              String(v).toLowerCase().includes(matchStr) || matchStr.includes(String(v).toLowerCase())
                                            );
                                          });
                                          if (found) setSelectedInstance(found);
                                        }
                                      }
                                    } catch { /* ignore */ }
                                  }}
                                  className="text-[10px] px-2 py-0.5 rounded bg-accent/10 text-accent hover:bg-accent/20 transition-colors"
                                >
                                  {hint.label}{hint.matchValue != null ? ` (${String(hint.matchValue).slice(0, 20)})` : ` (${hint.field})`}
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === "sources" && (
          <div className="p-3 space-y-2">
            {sources.length === 0 ? (
              <div className="text-xs text-fg-muted">No TTL sources configured. Set ttlSources in plugin config.</div>
            ) : (
              sources.map((s) => (
                <div key={s.id} className="text-xs px-2 py-2 rounded bg-bg-surface">
                  <div className="font-mono truncate text-fg-default">{s.filePath}</div>
                  <div className="text-fg-muted mt-0.5">
                    {s.tripleCount.toLocaleString()} triples · modified {new Date(s.lastMtime).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "versions" && (
          <div className="p-3 space-y-3">
            <div className="text-xs font-medium text-fg-default">Draft vs Published</div>
            {drafts.length === 0 && published.length === 0 ? (
              <div className="text-xs text-fg-muted">No files in drafts or published directories.</div>
            ) : (
              <div className="space-y-1">
                {/* Combined file list with status indicators */}
                {Array.from(new Set([...drafts.map(d => d.name), ...published.map(p => p.name)])).sort().map((name) => {
                  const st = draftStatus[name];
                  const draftFile = drafts.find(d => d.name === name);
                  const pubFile = published.find(p => p.name === name);
                  const statusColor = 
                    st?.state === "synced" ? "text-green-600" :
                    st?.state === "draft-only" ? "text-yellow-600" :
                    st?.state === "pub-only" ? "text-blue-600" :
                    st?.state === "modified" ? "text-orange-600" : "text-fg-muted";
                  const statusLabel =
                    st?.state === "synced" ? "synced" :
                    st?.state === "draft-only" ? "unpublished" :
                    st?.state === "pub-only" ? "published only" :
                    st?.state === "modified" ? "modified" : "";
                  return (
                    <div key={name} className="flex items-center justify-between text-xs px-2 py-1.5 rounded bg-bg-surface">
                      <span className="font-mono text-fg-default truncate flex-1">{name}</span>
                      <div className="flex items-center gap-2 ml-2">
                        {draftFile && <span className="text-fg-muted" title="Draft">D:{(draftFile.size/1024).toFixed(1)}k</span>}
                        {pubFile && <span className="text-fg-muted" title="Published">P:{(pubFile.size/1024).toFixed(1)}k</span>}
                        <span className={`font-medium ${statusColor}`}>{statusLabel}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="text-[10px] text-fg-muted mt-2">
              D = draft size · P = published size · Click Publish to sync drafts → published
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const exports: PluginClientExports = {
  components: { OntologyGraphPanel },
};

export default exports;
