// Ontology schema graph rendered with React Flow + dagre.
//
// Why not the canvas force graph used elsewhere in this plugin: schema
// nodes are cards with two lines of text, and canvas-drawn cards kept
// overlapping each other because the physics layout does not know how
// wide a node is. React Flow nodes are real DOM — the browser does the
// layout of their contents — and dagre computes a deterministic layered
// position once, so the graph settles immediately and stays put.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  Handle,
  Position,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import dagre from "dagre";

export interface ClassShape {
  id: string;
  label?: string;
  comment?: string;
  subClassOf?: string[];
}
export interface PropertyShape {
  id: string;
  kind: "object" | "data";
  label?: string;
  domain?: string[];
  range?: string[];
  characteristics?: string[];
}

export interface SchemaFlowProps {
  classes: ClassShape[];
  properties: PropertyShape[];
  addedClasses: string[];
  addedProperties: string[];
  /** Selection is lifted so the panel outside the canvas can show details. */
  onSelect?: (classId: string | null) => void;
  selected?: string | null;
  /** Resolved host theme; drives card and edge colours so the graph stays
   *  legible on light and classical panels too, not just dark. */
  theme?: "light" | "dark" | "classical";
  /**
   * "graph" (default) draws properties as labelled edges alongside
   * inheritance. "tree" draws inheritance only — the same cards and
   * chrome, laid out as a strict hierarchy, which is what the Hierarchy
   * tab is for.
   */
  mode?: "graph" | "tree";
}

interface CardData extends Record<string, unknown> {
  id: string;
  label: string;
  isNew: boolean;
  incoming: number;
  outgoing: number;
  /** Property labels that point from this class back to itself. */
  selfLoops: string[];
  /** Theme-resolved colours, injected per render. */
  palette: ReturnType<typeof palette>;
}

const CARD_W = 150;
const CARD_H = 52;

/** Per-theme colours for cards, edges and labels. */
function palette(theme: "light" | "dark" | "classical") {
  if (theme === "dark") {
    return {
      cardBg: "rgba(30,41,59,0.92)",
      cardBorder: "rgba(100,116,139,0.75)",
      cardText: "#f1f5f9",
      cardId: "#94a3b8",
      edge: "rgba(148,163,184,0.7)",
      edgeLabel: "#cbd5e1",
      edgeLabelBg: "rgba(15,23,42,0.9)",
      inherit: "rgba(148,163,184,0.5)",
      newCardBg: "rgba(16,185,129,0.16)",
      newCardBorder: "rgba(52,211,153,0.8)",
      newText: "#a7f3d0",
      newEdge: "rgba(52,211,153,0.9)",
    };
  }
  // light + classical share a light surface
  return {
    cardBg: "rgba(255,255,255,0.95)",
    cardBorder: "rgba(148,163,184,0.8)",
    cardText: "#0f172a",
    cardId: "#64748b",
    edge: "rgba(71,85,105,0.75)",
    edgeLabel: "#334155",
    edgeLabelBg: "rgba(255,255,255,0.92)",
    inherit: "rgba(100,116,139,0.55)",
    newCardBg: "rgba(16,185,129,0.14)",
    newCardBorder: "rgba(5,150,105,0.8)",
    newText: "#047857",
    newEdge: "rgba(5,150,105,0.85)",
  };
}

function ClassCard({ data, selected }: NodeProps<Node<CardData>>) {
  const d = data as CardData;
  // Colours arrive through the node payload so this component can stay a
  // plain function outside the theme hook (React Flow renders node types
  // outside the component that registered them).
  const p = d.palette;
  return (
    <div
      className={"rounded-md border px-2.5 py-1.5 text-center shadow-sm transition-colors" + (selected ? " ring-1 ring-brand-400/60" : "")}
      style={{
        width: CARD_W,
        minHeight: CARD_H,
        background: d.isNew ? p.newCardBg : p.cardBg,
        borderColor: d.isNew ? p.newCardBorder : p.cardBorder,
      }}
    >
      <Handle type="target" position={Position.Top} className="!bg-slate-500 !w-1.5 !h-1.5 !border-0" />
      <div
        className="truncate text-[12px] font-semibold leading-tight"
        style={{ color: d.isNew ? p.newText : p.cardText }}
      >
        {d.label}
      </div>
      <div className="truncate font-mono text-[9px] leading-tight" style={{ color: p.cardId }}>{d.id}</div>
      {(d.incoming > 0 || d.outgoing > 0) && (
        <div className="mt-0.5 text-[9px]" style={{ color: p.cardId }}>
          {d.outgoing > 0 && `→${d.outgoing}`}
          {d.outgoing > 0 && d.incoming > 0 && " "}
          {d.incoming > 0 && `←${d.incoming}`}
        </div>
      )}
      {d.selfLoops.length > 0 && (
        <div
          className="mt-0.5 truncate text-[8.5px]"
          style={{ color: p.cardId }}
          title={d.selfLoops.join(", ")}
        >
          ↻ {d.selfLoops.join(", ")}
        </div>
      )}
      <Handle type="source" position={Position.Bottom} className="!bg-slate-500 !w-1.5 !h-1.5 !border-0" />
    </div>
  );
}

const nodeTypes = { classCard: ClassCard };

/**
 * Lay out the schema with dagre.
 *
 * Two details matter for the shape to come out right:
 *
 *  - Inheritance edges must run parent → child, not child → parent, or
 *    dagre ranks the subclasses above their superclasses and the tree
 *    appears inverted. The renderer flips the arrow back afterwards so it
 *    still reads "is a".
 *  - Inheritance is ranked separately from properties (`minlen`/`weight`)
 *    so a property edge crossing two levels does not stretch the tree.
 */
function layout(nodes: Node<CardData>[], edges: Edge[], isTree = false): Node<CardData>[] {
  const g = new dagre.graphlib.Graph({ multigraph: true, compound: false });
  g.setGraph({
    rankdir: "TB",
    nodesep: isTree ? 34 : 26,
    ranksep: isTree ? 78 : 64,
    ranker: "network-simplex",
    marginx: 16,
    marginy: 16,
  });
  g.setDefaultEdgeLabel(() => ({}));

  for (const n of nodes) {
    // dagre needs a size before layout; without it every node is a point
    // and the ranks collapse into one row.
    g.setNode(n.id, { width: CARD_W, height: CARD_H });
  }
  for (const e of edges) {
    const isInheritance = e.id?.startsWith("subClassOf:");
    g.setEdge(
      e.source,
      e.target,
      isInheritance ? { weight: 3, minlen: 1 } : { weight: 1, minlen: 1 },
      e.id ?? `${e.source}->${e.target}`,
    );
  }
  dagre.layout(g);
  return nodes.map((n) => {
    const p = g.node(n.id);
    return {
      ...n,
      position: { x: (p?.x ?? 0) - CARD_W / 2, y: (p?.y ?? 0) - CARD_H / 2 },
    };
  });
}

function Inner({ classes, properties, addedClasses, addedProperties, onSelect, selected, theme, mode = "graph" }: SchemaFlowProps) {
  const { fitView } = useReactFlow();
  const isTree = mode === "tree";
  const colors = palette(theme ?? "dark");
  const isDark = (theme ?? "dark") === "dark";
  const [ready, setReady] = useState(false);

  const { nodes, edges } = useMemo(() => {
    const known = new Set(classes.map((c) => c.id));
    const label = (id: string) => classes.find((c) => c.id === id)?.label || id;

    const edgeList: Edge[] = [];
    const selfLoops = new Map<string, string[]>();
    const outCount = new Map<string, number>();
    const inCount = new Map<string, number>();

    for (const pr of isTree ? [] : properties) {
      if (pr.kind !== "object") continue;
      const isNew = addedProperties.includes(pr.id);
      for (const d of pr.domain ?? []) {
        if (!known.has(d)) continue;
        for (const r of pr.range ?? []) {
          if (!known.has(r)) continue;
          // A self-referencing property (partOf: Artifact → Artifact) is
          // still meaningful information, but dagre collapses the edge to
          // nothing. Track it so the card can list it.
          if (d === r) {
            const loops = selfLoops.get(d) ?? [];
            loops.push(pr.label || pr.id);
            selfLoops.set(d, loops);
            continue;
          }
          outCount.set(d, (outCount.get(d) ?? 0) + 1);
          inCount.set(r, (inCount.get(r) ?? 0) + 1);
          edgeList.push({
            id: `${pr.id}:${d}->${r}`,
            source: d,
            target: r,
            label: pr.label || pr.id,
            type: "smoothstep",
            animated: false,
            style: {
              stroke: isNew ? colors.newEdge : colors.edge,
              strokeWidth: 1.4,
            },
            labelStyle: { fill: isNew ? colors.newEdge : colors.edgeLabel, fontSize: 9 },
            labelBgStyle: { fill: colors.edgeLabelBg },
            labelBgPadding: [3, 1] as [number, number],
            labelBgBorderRadius: 2,
            markerEnd: { type: "arrowclosed" as never, color: isNew ? colors.newEdge : colors.edge, width: 12, height: 12 },
          });
        }
      }
    }

    // Inheritance is a real structure in the schema and is what makes the
    // graph legible: with only 15 property definitions spread over 16
    // classes most nodes were isolated. Dashed edges distinguish is-a from
    // has-a at a glance, and dagre already lays out hierarchies well.
    for (const c of classes) {
      for (const parent of c.subClassOf ?? []) {
        if (!known.has(parent)) continue;
        // dagre ranks edge direction top→bottom, so the layout edge runs
        // parent → child. The arrow is drawn child → parent (is-a), which
        // is what `markerStart` gives us.
        edgeList.push({
          id: `subClassOf:${c.id}->${parent}`,
          source: parent,
          target: c.id,
          label: "",
          type: "smoothstep",
          animated: false,
          style: {
            stroke: colors.inherit,
            strokeWidth: 1.2,
            strokeDasharray: "4 3",
          },
          markerStart: { type: "arrowclosed" as never, color: colors.inherit, width: 10, height: 10 },
        });
      }
    }

    const nodeList: Node<CardData>[] = classes.map((c) => ({
      id: c.id,
      type: "classCard",
      position: { x: 0, y: 0 },
      data: {
        // Card colours travel with the node: React Flow renders node types
        // outside this component's tree, so a hook call would not reach it.
        palette: colors,
        id: c.id,
        label: c.label && c.label !== c.id ? c.label : c.id,
        isNew: addedClasses.includes(c.id),
        outgoing: outCount.get(c.id) ?? 0,
        incoming: inCount.get(c.id) ?? 0,
        // Self-referencing properties cannot be drawn as an edge (dagre
        // collapses them), so the card names them instead of losing them.
        selfLoops: selfLoops.get(c.id) ?? [],
      },
      selected: selected === c.id,
    }));

    // TEMP: surface what actually reached the renderer. If the ttl has 15
    // properties but this logs fewer edges, the filter is eating them.
    if (typeof console !== "undefined") {
      console.info(
        "[schema-flow] classes=%d properties=%d edges=%d selfLoops=%d",
        classes.length,
        properties.length,
        edgeList.length,
        [...selfLoops.values()].reduce((n, a) => n + a.length, 0),
      );
    }

    return { nodes: layout(nodeList, edgeList, isTree), edges: edgeList };
  }, [classes, properties, addedClasses, addedProperties, selected, theme]);

  // React Flow captures its initial edge set at mount. Mounting before
  // dagre has produced coordinates means it stores a state computed from
  // nodes still sitting at {0,0} — which is how 26 edges collapsed to the
  // three that happened to be ranked first. Gate the mount on a
  // post-layout tick, and re-fit once it exists.
  // One fit after the first paint. React Flow owns the graph state from
  // mount (defaultNodes/defaultEdges), so this only affects the viewport.
  useEffect(() => {
    const id = setTimeout(() => {
      try { fitView({ padding: 0.15, duration: 250 }); } catch { /* ignore */ }
      setReady(true);
    }, 120);
    return () => clearTimeout(id);
  }, [fitView]);

  const handleNodeClick = useCallback(
    (_: unknown, node: Node<CardData>) => {
      onSelect?.(selected === node.id ? null : node.id);
    },
    [onSelect, selected],
  );

  return (
    <div className="h-[320px] w-full rounded border border-border-subtle bg-bg-base/40">
      {/* Non-controlled on purpose. Passing `nodes`/`edges` without the
          matching onChange handlers puts React Flow in a half-controlled
          state where it keeps its own copy from mount and silently drops
          later updates — which is exactly what happened: 26 edges were
          computed, 3 reached the DOM. `defaultNodes`/`defaultEdges` hand
          ownership to the library, and the key below remounts it when the
          schema changes. */}
      <ReactFlow
        key={`schema-${classes.length}-${properties.length}`}
        defaultNodes={nodes}
        defaultEdges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={handleNodeClick}
        onPaneClick={() => onSelect?.(null)}
        fitView
        minZoom={0.2}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        nodesDraggable
        nodesConnectable={false}
        elementsSelectable
      >
        <Background color={colors.inherit} gap={18} />
        {ready && (
          <>
            <Controls
              showInteractive={false}
              className={isDark ? "!bg-slate-800/80 !border-slate-700" : "!bg-white/85 !border-slate-300"}
            />
            <MiniMap
              pannable
              zoomable
              className={isDark ? "!bg-slate-900/80" : "!bg-white/85"}
              nodeColor={(n) => ((n.data as CardData)?.isNew ? colors.newEdge : colors.cardBorder)}
            />
          </>
        )}
      </ReactFlow>
    </div>
  );
}

export default function SchemaFlow(props: SchemaFlowProps) {
  return (
    <ReactFlowProvider>
      <Inner {...props} />
    </ReactFlowProvider>
  );
}
