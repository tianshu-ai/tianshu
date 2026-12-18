/**
 * Live binding evaluation.
 *
 * A binding's data source is either:
 *   - bind:apiSource "<url>"            -> plugin fetches it directly (HTTP GET)
 *   - bind:toolSource [bind:tool ...]  -> agent performs the tool call and
 *                                         reports rows back (two-phase loop)
 *
 * Tool-sourced bindings make `ontology_check_bindings` return a `pendingToolCalls`
 * entry; the agent executes the named tool with the given JSON input, then calls
 * the tool again with `report: [{binding, rows}]`. Matching logic is shared:
 * the condition predicate's local name (or bind:jsonField) selects the row field.
 */

const BINDING_NS = "http://tianshu.local/binding#";

export interface ToolSourceSpec {
  tool: string;
  input?: string;
  resultPath?: string;
}

export type BindingSource =
  | { kind: "api"; url: string }
  | { kind: "tool"; spec: ToolSourceSpec }
  | { kind: "none" };

export interface LiveBinding {
  iri: string;
  source: BindingSource;
  conditionClass: string;
  conditionPredicate: string;
  jsonField?: string;
  operator: string;
  threshold: string;
  workflow?: string;
}

export interface PendingToolCall {
  binding: string;
  tool: string;
  input?: string;
  resultPath?: string;
  conditionClass: string;
  conditionPredicate: string;
  field: string;
  operator: string;
  threshold: string;
  workflow?: string;
}

export interface BindingMatchResult {
  binding: string;
  sourceKind: "api" | "tool" | "reported";
  conditionClass: string;
  field: string;
  operator: string;
  threshold: string;
  workflow?: string;
  scanned: number;
  skipped: number;
  matches: Array<{ row: Record<string, unknown>; evaluated: string }>;
  error?: string;
}

export interface CheckOutcome {
  evaluated: BindingMatchResult[];
  pending: PendingToolCall[];
  /** New vocabulary (step:DataBinding -> step:ApiStep): live-fetched rows. */
  dataBindings?: DataBindingResult[];
}

export interface DataBindingResult {
  binding: string;
  apiStep: string;
  targetClass: string;
  endpoint: string;
  method: string;
  instanceCount: number;
  /** First few rows as a sample; full data lives behind the endpoint. */
  sample: Array<Record<string, unknown>>;
  error?: string;
}

const STEP_NS = "http://tianshu.local/step#";
const WF_NS = "http://tianshu.local/wf#";

/** Collect class -> ApiStep mappings from the graph.
 *  Supports both models:
 *    1. method-on-class: erp:hasMethod (preferred)
 *    2. legacy binding node: step:DataBinding + step:bindsClass/providedBy
 */
export function collectDataBindings(store: { query(q: string): unknown }): Array<{
  binding: string; targetClass: string; apiStep: string; endpoint: string; method: string;
}> {
  const out: Array<{ binding: string; targetClass: string; apiStep: string; endpoint: string; method: string }> = [];
  const seen = new Set<string>();

  const readRows = function (q: string): Array<Record<string, string>> {
    const rows: Array<Record<string, string>> = [];
    for (const item of store.query(q) as Iterable<unknown>) {
      if (!item || typeof item !== "object") continue;
      const rec: Record<string, string> = {};
      for (const pair of item as Iterable<[unknown, TermLike]>) {
        const k = pair[0];
        const v = pair[1];
        if (typeof k === "string" && v && typeof v === "object" && "value" in v) {
          rec[k] = v.value ?? "";
        }
      }
      rows.push(rec);
    }
    return rows;
  };

  // 1. Method-on-class: erp:Class erp:hasMethod step:ApiStep
  for (const rec of readRows([
    "PREFIX erp: <http://tianshu.local/erp#>",
    "PREFIX step: <http://tianshu.local/step#>",
    "SELECT ?cls ?method ?ep ?m WHERE {",
    "  ?cls erp:hasMethod ?method .",
    "  ?method step:apiEndpoint ?ep .",
    "  OPTIONAL { ?method step:httpMethod ?m }",
    "}",
  ].join("\n"))) {
    if (!rec.cls || !rec.method || !rec.ep) continue;
    const key = rec.cls + "|" + rec.method;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ binding: rec.method, targetClass: rec.cls, apiStep: rec.method, endpoint: rec.ep, method: rec.m || "GET" });
  }

  // 2. Legacy: step:DataBinding
  for (const rec of readRows([
    "PREFIX step: <http://tianshu.local/step#>",
    "SELECT ?b ?cls ?step ?ep ?m WHERE {",
    "  ?b a step:DataBinding ;",
    "     step:bindsClass ?cls ;",
    "     step:providedBy ?step .",
    "  ?step step:apiEndpoint ?ep .",
    "  OPTIONAL { ?step step:httpMethod ?m }",
    "}",
  ].join("\n"))) {
    if (!rec.b || !rec.cls || !rec.ep) continue;
    const key = rec.cls + "|" + rec.step;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ binding: rec.b, targetClass: rec.cls, apiStep: rec.step, endpoint: rec.ep, method: rec.m || "GET" });
  }

  return out;
}

type TermLike = { value?: string };

function shortOp(op: string): string {
  return op.startsWith(BINDING_NS) ? op.slice(BINDING_NS.length) : op;
}

function localName(iri: string): string {
  const h = iri.lastIndexOf("#");
  const s = iri.lastIndexOf("/");
  const i = Math.max(h, s);
  return i >= 0 ? iri.slice(i + 1) : iri;
}

function isNum(s: string): boolean {
  return /^-?\d+(\.\d+)?$/.test(s.trim());
}

function compare(op: string, actual: unknown, threshold: string): boolean {
  const numeric = isNum(threshold) && (typeof actual === "number" || (typeof actual === "string" && isNum(actual)));
  if (numeric) {
    const a = Number(actual);
    const t = Number(threshold);
    if (op === "lt") return a < t;
    if (op === "gt") return a > t;
    if (op === "eq") return a === t;
    if (op === "neq") return a !== t;
    return false;
  }
  const a = String(actual);
  if (op === "eq") return a === threshold;
  if (op === "neq") return a !== threshold;
  if (op === "lt") return a < threshold;
  if (op === "gt") return a > threshold;
  return false;
}

function pickRows(json: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(json)) return json as Array<Record<string, unknown>>;
  if (json && typeof json === "object") {
    for (const v of Object.values(json as Record<string, unknown>)) {
      if (Array.isArray(v)) return v as Array<Record<string, unknown>>;
    }
    return [json as Record<string, unknown>];
  }
  return [];
}

/** Table shape ({columns:[...], rows:[[...]]}) -> array of keyed objects. */
function normalizeRows(json: unknown): Array<Record<string, unknown>> {
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const o = json as Record<string, unknown>;
    if (Array.isArray(o.columns) && Array.isArray(o.rows) && o.rows.length > 0 && Array.isArray(o.rows[0])) {
      const cols = o.columns as unknown[];
      return (o.rows as unknown[][]).map((r) => {
        const rec: Record<string, unknown> = {};
        cols.forEach((c, i) => { rec[String(c)] = r[i]; });
        return rec;
      });
    }
  }
  return pickRows(json);
}

function applyResultPath(json: unknown, path?: string): unknown {
  if (!path) return json;
  const cleaned = path.replace(/^\$\.?/, "").replace(/^\$/, "");
  if (!cleaned) return json;
  let cur: unknown = json;
  for (const seg of cleaned.split(".")) {
    if (cur && typeof cur === "object" && !Array.isArray(cur)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      throw new Error("resultPath does not resolve at segment: " + seg);
    }
  }
  return cur;
}

export function collectLiveBindings(store: { query(q: string): unknown }): LiveBinding[] {
  const q = [
    "PREFIX bind: <" + BINDING_NS + ">",
    "SELECT ?b ?src ?cls ?pred ?op ?thr ?wf ?jf ?tool ?input ?rpath WHERE {",
    "  ?b a bind:Binding ;",
    "     bind:conditionClass ?cls ;",
    "     bind:conditionPredicate ?pred ;",
    "     bind:operator ?op ;",
    "     bind:threshold ?thr .",
    "  OPTIONAL { ?b bind:apiSource ?src }",
    "  OPTIONAL { ?b bind:boundWorkflow ?wf }",
    "  OPTIONAL { ?b bind:jsonField ?jf }",
    "  OPTIONAL {",
    "    ?b bind:toolSource ?ts .",
    "    ?ts bind:tool ?tool .",
    "    OPTIONAL { ?ts bind:input ?input }",
    "    OPTIONAL { ?ts bind:resultPath ?rpath }",
    "  }",
    "}",
  ].join("\n");
  const out: LiveBinding[] = [];
  for (const item of store.query(q) as Iterable<unknown>) {
    if (!item || typeof item !== "object") continue;
    const rec: Record<string, string> = {};
    for (const pair of item as Iterable<[unknown, TermLike]>) {
      const k = pair[0];
      const v = pair[1];
      if (typeof k === "string" && v && typeof v === "object" && "value" in v) {
        rec[k] = v.value ?? "";
      }
    }
    if (!rec.b) continue;
    let source: BindingSource;
    if (rec.src) {
      source = { kind: "api", url: rec.src };
    } else if (rec.tool) {
      source = { kind: "tool", spec: { tool: rec.tool, input: rec.input || undefined, resultPath: rec.rpath || undefined } };
    } else {
      source = { kind: "none" };
    }
    out.push({
      iri: rec.b,
      source,
      conditionClass: rec.cls,
      conditionPredicate: rec.pred,
      jsonField: rec.jf || undefined,
      operator: rec.op,
      threshold: rec.thr,
      workflow: rec.wf || undefined,
    });
  }
  return out;
}

function baseResult(b: LiveBinding): BindingMatchResult {
  return {
    binding: b.iri,
    sourceKind: b.source.kind === "api" ? "api" : b.source.kind === "tool" ? "reported" : "reported",
    conditionClass: b.conditionClass,
    field: b.jsonField ?? localName(b.conditionPredicate),
    operator: shortOp(b.operator),
    threshold: b.threshold,
    workflow: b.workflow,
    scanned: 0,
    skipped: 0,
    matches: [],
  };
}

function evaluateInto(res: BindingMatchResult, op: string, threshold: string, rows: Array<Record<string, unknown>>): void {
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    res.scanned += 1;
    const actual = row[res.field];
    if (actual === undefined) {
      res.skipped += 1;
      continue;
    }
    if (compare(op, actual, threshold)) {
      res.matches.push({ row, evaluated: res.field + " = " + JSON.stringify(actual) });
    }
  }
}

export interface CheckOptions {
  timeoutMs?: number;
}

const HTTP_TIMEOUT_FALLBACK = 5000;

export async function checkLiveBindings(
  store: { query(q: string): unknown },
  opts: CheckOptions = {},
): Promise<CheckOutcome> {
  const bindings = collectLiveBindings(store);
  const outcome: CheckOutcome = { evaluated: [], pending: [], dataBindings: [] };
  for (const b of bindings) {
    if (b.source.kind === "tool") {
      const spec = b.source.spec;
      outcome.pending.push({
        binding: b.iri,
        tool: spec.tool,
        input: spec.input,
        resultPath: spec.resultPath,
        conditionClass: b.conditionClass,
        conditionPredicate: b.conditionPredicate,
        field: b.jsonField ?? localName(b.conditionPredicate),
        operator: shortOp(b.operator),
        threshold: b.threshold,
        workflow: b.workflow,
      });
      continue;
    }
    if (b.source.kind === "none") {
      outcome.evaluated.push({ ...baseResult(b), error: "no source declared (bind:apiSource or bind:toolSource)" });
      continue;
    }
    const res = baseResult(b);
    try {
      const resp = await fetch(b.source.url, { signal: AbortSignal.timeout(opts.timeoutMs ?? HTTP_TIMEOUT_FALLBACK) });
      if (!resp.ok) {
        res.error = "HTTP " + resp.status;
        outcome.evaluated.push(res);
        continue;
      }
      const json = await resp.json();
      evaluateInto(res, shortOp(b.operator), b.threshold, normalizeRows(json));
    } catch (err) {
      res.error = err instanceof Error ? err.message : String(err);
    }
    outcome.evaluated.push(res);
  }

  // New vocabulary: step:DataBinding -> step:ApiStep. Fetch rows for each.
  const dataResults: DataBindingResult[] = [];
  outcome.dataBindings = dataResults;
  try {
    const dataBindings = collectDataBindings(store);
    for (const db of dataBindings) {
      const result: DataBindingResult = {
        binding: db.binding,
        apiStep: db.apiStep,
        targetClass: db.targetClass,
        endpoint: db.endpoint,
        method: db.method,
        instanceCount: 0,
        sample: [],
      };
      try {
        const resp = await fetch(db.endpoint, { method: db.method, signal: AbortSignal.timeout(opts.timeoutMs ?? HTTP_TIMEOUT_FALLBACK) });
        if (!resp.ok) {
          result.error = "HTTP " + resp.status;
        } else {
          const json = await resp.json();
          const rows = normalizeRows(json);
          result.instanceCount = rows.length;
          result.sample = rows.slice(0, 3);
        }
      } catch (err) {
        result.error = err instanceof Error ? err.message : String(err);
      }
      dataResults.push(result);
    }
  } catch { /* collectDataBindings failed - not fatal */ }

  return outcome;
}

/** Phase 2 of the tool loop: match agent-reported rows against one binding. */
export function matchReported(
  store: { query(q: string): unknown },
  bindingIri: string,
  rows: unknown,
): BindingMatchResult {
  const b = collectLiveBindings(store).find((x) => x.iri === bindingIri);
  if (!b) {
    return {
      binding: bindingIri, sourceKind: "reported", conditionClass: "", field: "", operator: "", threshold: "",
      scanned: 0, skipped: 0, matches: [], error: "binding not found in graph",
    };
  }
  const res = baseResult(b);
  try {
    const targeted = b.source.kind === "tool" ? applyResultPath(rows, b.source.spec.resultPath) : rows;
    evaluateInto(res, shortOp(b.operator), b.threshold, normalizeRows(targeted));
  } catch (err) {
    res.error = err instanceof Error ? err.message : String(err);
  }
  return res;
}
