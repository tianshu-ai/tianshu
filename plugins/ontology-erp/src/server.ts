/**
 * Ontology Graph — tenant-level RDF store backed by Oxigraph.
 *
 * Lifecycle:
 *   1. Read ttlSources from plugin config (comma-separated paths)
 *   2. Load each file into an in-memory Oxigraph Store
 *   3. Expose SPARQL query / schema / entity APIs
 *   4. Support hot-reload when config changes
 *
 * Multi-tenant: each tenant gets its own Store instance.
 */

import { Store } from "oxigraph";
import fs from "node:fs";
import path from "node:path";
import type {
  PluginContext,
  PluginServerExports,
  PluginServerModule,
  PluginRouteHandler,
} from "@tianshu-ai/plugin-sdk";
import { UPPER_TTL } from "./upper.js";
import { createOntologyQueryTool } from "./tools/query.js";
import { createOntologyLintTool } from "./tools/lint.js";
import { createOntologyInvokeActionTool } from "./tools/invoke-action.js";
import { createOntologyRunHistoryTool } from "./tools/run-history.js";
import {
  ensureRunTable,
  recordRun,
  listRuns,
  countRuns,
  getRun,
  type StepRecord,
} from "./run-store.js";
import { createOntologySyncTools } from "./tools/sync.js";
import { createOntologyFetchInstancesTool } from "./tools/fetch-instances.js";
import { checkLiveBindings, matchReported } from "./live.js";
import { validate, type ValidationResult } from "./validators.js";

// ── Upper Ontology (shared meta-model, auto-injected into every graph) ──


// ── Types ────────────────────────────────────────────────────────

interface SourceEntry {
  id: string;
  filePath: string;
  lastMtime: number;
  tripleCount: number;
}

/** A tool-invocation function provided by the host.toolInvoke capability. */
export type ToolInvokeFn = (
  pluginId: string,
  toolName: string,
  args: Record<string, unknown>,
) => Promise<{ ok: boolean; result?: unknown; error?: string }>;

/**
 * Fetch instances for a class by looking up its bound API method and calling it.
 * Resolution order:
 *   1. erp:hasMethod on the class -> step:ApiStep (method-on-class model)
 *   2. legacy step:DataBinding / step:bindsClass (backward compat)
 * Shared logic used by both REST endpoint and agent tool.
 *
 * When a step declares step:dsSource, the query is routed through the
 * datasource plugin's ds_query tool via host.toolInvoke (toolInvokeFn)
 * instead of a direct HTTP fetch.
 */
/**
 * Run a business action and report what each workflow step did.
 *
 * Shared by the panel's Execute button and the agent tool so both report
 * the same trace. Nothing here decides whether the caller may run it —
 * authorisation belongs to the surface that asked.
 */
async function runAction(opts: {
  selectAll: (sparql: string) => Array<Record<string, string>>;
  invokeTool?: ToolInvokeFn;
  actionIri: string;
  inputs: Record<string, string>;
  inputIri: string;
  params: Record<string, string>;
}): Promise<Record<string, unknown>> {
  const { selectAll, invokeTool, actionIri, inputs, inputIri, params } = opts;
  const short = (v: string) => v.split("#").pop() || v;

  const bindingRows = selectAll(`
    PREFIX erp: <http://tianshu.local/erp#>
    SELECT ?binding ?workflow WHERE {
      ?binding a erp:OperationBinding ;
               erp:bindsOperation <${actionIri}> ;
               erp:executedByWorkflow ?workflow .
    }
  `);
  if (bindingRows.length === 0) {
    return { ok: false, error: "No operation binding found for this action" };
  }
  const workflow = bindingRows[0]!.workflow!;
  const steps = readWorkflowSteps(selectAll, workflow);

  const bag: Record<string, string> = {};
  const inputByClass = new Map<string, string>();
  for (const [cls, inst] of Object.entries(inputs)) {
    inputByClass.set(short(cls).toLowerCase(), inst);
    bag[short(cls)] = inst;
  }
  if (inputIri) {
    const firstClass = Object.keys(inputs)[0];
    if (firstClass) inputByClass.set(short(firstClass).toLowerCase(), inputIri);
  }
  for (const [, pvalue] of Object.entries(params)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(pvalue);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) continue;
    const first = parsed[0];
    if (!first || typeof first !== "object") continue;
    for (const [field, value] of Object.entries(first as Record<string, unknown>)) {
      if (!/id$/i.test(field)) continue;
      const refName = field.toLowerCase().replace(/_/g, "").replace(/id$/, "");
      if (!refName || inputByClass.has(refName)) continue;
      if (value === null || value === undefined || value === "") continue;
      inputByClass.set(refName, String(value));
    }
  }
  for (const [k, v] of Object.entries(params)) {
    if (v.trim().startsWith("[") || v.trim().startsWith("{")) continue;
    bag[k] = v;
  }
  bag["items"] = params.items ?? "";

  const trace: Array<{
    step: string;
    label?: string;
    consumes: string[];
    produces: string[];
    status: "ok" | "missing-input" | "failed" | "skipped";
    detail?: string;
    output?: string;
    durationMs?: number;
  }> = [];
  let ran = 0;
  let failed = 0;

  for (const st of steps) {
    const needed = st.consumes.map((c) => short(c));
    const missing = needed.filter(
      (cls) => !inputByClass.has(cls.toLowerCase()) && !bag[cls],
    );

    if (!st.tool) {
      trace.push({
        step: short(st.iri),
        label: st.label,
        consumes: needed,
        produces: st.produces.map(short),
        status: missing.length === 0 ? "ok" : "skipped",
        detail:
          missing.length === 0
            ? `inputs satisfied (${needed.join(", ") || "none"})`
            : `declarative only; no instance for ${missing.join(", ")}`,
      });
      continue;
    }
    if (missing.length > 0) {
      trace.push({
        step: short(st.iri),
        label: st.label,
        consumes: needed,
        produces: st.produces.map(short),
        status: "missing-input",
        detail: `no instance bound for ${missing.join(", ")}`,
      });
      failed++;
      continue;
    }

    const filled = (st.args ?? "").replace(
      /\{\{\s*([\w.]+)\s*\}\}/g,
      (_m, name: string) => String(bag[name] ?? bag[name.toLowerCase()] ?? ""),
    );
    let args: Record<string, unknown>;
    try {
      args = filled.trim() ? JSON.parse(filled) : {};
    } catch (err) {
      trace.push({
        step: short(st.iri),
        label: st.label,
        consumes: needed,
        produces: st.produces.map(short),
        status: "failed",
        detail: `invokeArgs is not valid JSON after substitution: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
      failed++;
      break;
    }
    if (!invokeTool) {
      trace.push({
        step: short(st.iri),
        label: st.label,
        consumes: needed,
        produces: st.produces.map(short),
        status: "failed",
        detail: "host.toolInvoke is unavailable in this runtime",
      });
      failed++;
      break;
    }

    const started = Date.now();
    try {
      const res = await invokeTool(
        st.tool.split(":")[0]!,
        st.tool.split(":")[1] ?? "",
        args,
      );
      const durationMs = Date.now() - started;
      if (!res.ok) {
        trace.push({
          step: short(st.iri),
          label: st.label,
          consumes: needed,
          produces: st.produces.map(short),
          status: "failed",
          detail: `${st.tool} failed: ${res.error ?? "unknown error"}`,
          durationMs,
        });
        failed++;
        break;
      }
      // A tool can report failure inside a successful call. ds_execute
      // does exactly that: host.toolInvoke resolves ok:true while the
      // result carries { isError: true, content: [{ text: "Execute
      // error: ..." }] }. Reading only res.ok marked a failed INSERT as
      // "ok" and the workflow carried on.
      const resultObj = res.result as
        | {
            rows?: unknown[];
            affected?: number;
            isError?: boolean;
            content?: Array<{ type?: string; text?: string }>;
          }
        | undefined;

      // Two ways a result can say "everything is fine" and mean the
      // opposite:
      //   1. isError: true on the payload (ds_execute does this)
      //   2. a tool that swallows the exception and returns text like
      //      "Execute error: ..." with no flag at all
      // The second is the dangerous one: the panel paints the step green
      // and the operator believes the order was created. Treat the
      // error-shaped text as a failure too; a false alarm costs a retry,
      // a missed one costs data.
      const textOf = (o: typeof resultObj): string =>
        (o?.content ?? [])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text as string)
          .join(" ")
          .trim();

      const payloadText = textOf(resultObj);
      const looksLikeError =
        /^(error|execute error|failed|failure|exception)\b/i.test(payloadText) ||
        /\b(error|exception|denied|violation|invalid|truncated)\b/i.test(
          payloadText.slice(0, 200),
        );

      if (resultObj?.isError || (payloadText && looksLikeError)) {
        const detail =
          payloadText || "tool reported isError without a message";
        trace.push({
          step: short(st.iri),
          label: st.label,
          consumes: needed,
          produces: st.produces.map(short),
          status: "failed",
          detail: `${st.tool}: ${detail}`,
          durationMs: Date.now() - started,
        });
        failed++;
        break;
      }
      const rows = resultObj?.rows ?? [];
      const affected = resultObj?.affected;
      const summary =
        affected !== undefined
          ? `${affected} row(s) affected`
          : Array.isArray(rows) && rows.length > 0
            ? `${rows.length} row(s)`
            : "ok";
      for (const produced of st.produces) {
        bag[short(produced)] = summary;
        bag[short(produced).toLowerCase()] = summary;
      }
      bag[short(st.iri)] = summary;
      trace.push({
        step: short(st.iri),
        label: st.label,
        consumes: needed,
        produces: st.produces.map(short),
        status: "ok",
        detail: `${st.tool} → ${summary}`,
        output: JSON.stringify(res.result).slice(0, 400),
        durationMs,
      });
      ran++;
    } catch (err) {
      trace.push({
        step: short(st.iri),
        label: st.label,
        consumes: needed,
        produces: st.produces.map(short),
        status: "failed",
        detail: `${st.tool} threw: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - started,
      });
      failed++;
      break;
    }
  }

  return {
    ok: failed === 0,
    action: actionIri,
    input: inputIri,
    inputs,
    params,
    workflow,
    workflowLabel: readWorkflowLabel(selectAll, workflow),
    steps: trace,
    executed: ran,
    failed,
    executedAt: new Date().toISOString(),
    status: failed === 0 ? "completed" : "failed",
  };
}

/**
 * Read a workflow's steps in chain order.
 *
 * The graph stores steps as `wf:hasFirstStep` plus a chain of
 * `wf:nextStep` links — not as an ordered list — so following the chain
 * is the only way to know the real sequence. A cycle or a dangling link
 * stops the walk instead of looping; the caller sees the steps that
 * resolved.
 */
function readWorkflowSteps(
  selectAll: (sparql: string) => Array<Record<string, string>>,
  workflowIri: string,
): Array<{
  iri: string;
  label?: string;
  consumes: string[];
  produces: string[];
  tool?: string;
  args?: string;
}> {
  const WF = "http://tianshu.local/workflow#";
  const rows = selectAll(`
    PREFIX wf: <${WF}>
    PREFIX step: <http://tianshu.local/step#>
    PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
    SELECT ?step ?next ?label ?consumes ?produces ?tool ?args WHERE {
      {
        <${workflowIri}> wf:hasFirstStep ?step .
      } UNION {
        ?prev wf:nextStep ?step .
      }
      OPTIONAL { ?step wf:nextStep ?next }
      OPTIONAL { ?step rdfs:label ?label }
      OPTIONAL { ?step wf:consumesClass ?consumes }
      OPTIONAL { ?step wf:producesClass ?produces }
      OPTIONAL { ?step step:invokeTool ?tool }
      OPTIONAL { ?step step:invokeArgs ?args }
    }
  `);

  // Collapse the (step × consumes × produces) fan-out into one entry per
  // step, remembering the next link.
  const byStep = new Map<
    string,
    {
      label?: string;
      next?: string;
      consumes: string[];
      produces: string[];
      tool?: string;
      args?: string;
    }
  >();
  for (const r of rows) {
    if (!r.step) continue;
    const cur = byStep.get(r.step) ?? { consumes: [], produces: [] };
    if (r.next) cur.next = r.next;
    if (r.label) cur.label = r.label;
    if (r.tool) cur.tool = r.tool;
    if (r.args) cur.args = r.args;
    if (r.consumes && !cur.consumes.includes(r.consumes)) cur.consumes.push(r.consumes);
    if (r.produces && !cur.produces.includes(r.produces)) cur.produces.push(r.produces);
    byStep.set(r.step, cur);
  }

  // Walk from the first step. A step reachable only by a link that no
  // row produced (a dangling nextStep) simply never appears.
  const first = selectAll(`
    PREFIX wf: <${WF}>
    SELECT ?s WHERE { <${workflowIri}> wf:hasFirstStep ?s }
  `)[0]?.s;

  const out: Array<{
    iri: string;
    label?: string;
    consumes: string[];
    produces: string[];
    tool?: string;
    args?: string;
  }> = [];
  const seen = new Set<string>();
  let cursor: string | undefined = first;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const entry = byStep.get(cursor);
    if (!entry) break;
    out.push({
      iri: cursor,
      label: entry.label,
      consumes: entry.consumes,
      produces: entry.produces,
      tool: entry.tool,
      args: entry.args,
    });
    cursor = entry.next;
  }

  // No declared first step: fall back to graph order so an action bound
  // to a loosely defined workflow still reports something.
  if (out.length === 0) {
    for (const [iri, entry] of byStep) {
      out.push({
        iri,
        label: entry.label,
        consumes: entry.consumes,
        produces: entry.produces,
        tool: entry.tool,
        args: entry.args,
      });
    }
  }
  return out;
}

/** A workflow's human label, for the receipt header. */
function readWorkflowLabel(
  selectAll: (sparql: string) => Array<Record<string, string>>,
  workflowIri: string,
): string | undefined {
  return selectAll(`
    PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
    SELECT ?label WHERE { <${workflowIri}> rdfs:label ?label }
  `)[0]?.label;
}

/**
 * Lint a draft directory and return a report.
 *
 * Shared by the API route and the agent tool so both report the same
 * thing: every error at once, not the first one a publish would hit.
 */
function lintDraftDir(draftDir: string): {
  ok: boolean;
  files: Array<{ name: string; triples: number }>;
  totalTriples: number;
  errors: Array<{ code: string; message: string; iri?: string }>;
  warnings: Array<{ code: string; message: string; iri?: string }>;
  summary: string;
} {
  const store = new Store();
  store.load(UPPER_TTL, { format: "text/turtle" });

  const files: Array<{ name: string; triples: number }> = [];
  const parseErrors: Array<{ code: string; message: string; iri?: string }> = [];

  if (!fs.existsSync(draftDir)) {
    return {
      ok: false,
      files: [],
      totalTriples: 0,
      errors: [
        {
          code: "NO_DRAFT_FILES",
          message: `No draft directory at ${draftDir}`,
        },
      ],
      warnings: [],
      summary: "Nothing to lint — the draft directory does not exist.",
    };
  }

  for (const name of fs.readdirSync(draftDir).filter((f) => f.endsWith(".ttl")).sort()) {
    const before = store.size;
    try {
      store.load(fs.readFileSync(path.join(draftDir, name), "utf-8"), {
        format: "text/turtle",
      });
      files.push({ name, triples: store.size - before });
    } catch (err) {
      parseErrors.push({
        code: "TTL_SYNTAX",
        message: `${name}: ${err instanceof Error ? err.message : String(err)}`,
      });
      files.push({ name, triples: 0 });
    }
  }

  const v = validate(store);
  const errors = parseErrors.concat(
    v.errors.map((e) => ({ code: e.code, message: e.message, iri: e.iri })),
  );
  const warnings = v.warnings.map((w) => ({
    code: w.code,
    message: w.message,
    iri: w.iri,
  }));

  return {
    ok: errors.length === 0,
    files,
    totalTriples: store.size,
    errors,
    warnings,
    summary:
      errors.length > 0
        ? `${errors.length} error(s): ` +
          errors.map((e) => `[${e.code}] ${e.message}`).join(" ")
        : warnings.length > 0
          ? `Clean, ${warnings.length} warning(s).`
          : "Clean.",
  };
}

/**
 * Work out a parameter's value type.
 *
 * `step:paramType` wins when present (an IRI like
 * http://www.w3.org/2001/XMLSchema#date, or a bare name like "date").
 * Otherwise the name and description are inspected: an ontology author
 * who writes `requestedDeliveryDate` and describes it as YYYY-MM-DD
 * means a date even if they never said so. Inference is a convenience,
 * never a contract — the panel flags inferred types so they can be made
 * explicit.
 */
function resolveParamType(name: string, declared?: string): string {
  const KEYWORDS: Record<string, string> = {
    string: "string",
    integer: "integer",
    int: "integer",
    number: "decimal",
    decimal: "decimal",
    float: "decimal",
    double: "decimal",
    boolean: "boolean",
    bool: "boolean",
    date: "date",
    datetime: "datetime",
    "date-time": "datetime",
    array: "json-array",
    json: "json-array",
    object: "json-object",
  };

  if (declared) {
    const tail = declared.includes("#") || declared.includes("/")
      ? declared.split(/[#/]/).pop() || declared
      : declared;
    // xsd:dateTime normalises the same way.
    const hit = KEYWORDS[tail.toLowerCase()];
    if (hit) return hit;
  }

  const n = name.toLowerCase();
  const d = (declared ?? "").toLowerCase();
  if (n.endsWith("items") || n === "items" || d.includes("[{") || d.includes("集合")) {
    return "json-array";
  }
  if (n.endsWith("date") || n.includes("deliverydate")) return "date";
  if (n.endsWith("at") || n.includes("timestamp") || n.includes("datetime")) {
    return "datetime";
  }
  if (n.endsWith("id") || n.endsWith("count") || n.endsWith("qty")) return "integer";
  if (
    n.includes("price") ||
    n.includes("amount") ||
    n.includes("total") ||
    n.includes("rate") ||
    n.startsWith("is") ||
    n.startsWith("has")
  ) {
    return n.startsWith("is") || n.startsWith("has") ? "boolean" : "decimal";
  }
  return "string";
}

/** Lowercase, drop the namespace and a trailing `_id` / `Id`. */
function normalizeRefName(raw: string): string {
  // `http://...#SalesRep`, `erp:SalesRep` and `salesRepId` must all
  // collapse to `salesrep` — otherwise a parameter never matches the
  // class it refers to.
  return raw
    .split(/[#/:]/)
    .pop()!
    .toLowerCase()
    .replace(/_/g, "")
    .replace(/id$/, "");
}

/**
 * Which ontology class a scalar parameter points at.
 *
 * `productId` in an items array, or `customerId` on a step, both name an
 * entity the ontology already defines. Matching the parameter name
 * against known classes (Product, Customer) means the panel can offer a
 * picker and send a real id, instead of trusting the user to type one.
 */
function resolveRefClass(
  name: string,
  classIndex: Map<string, string>,
): string | undefined {
  return classIndex.get(normalizeRefName(name));
}

/**
 * Let an explicit step:paramItemRefClass override the inferred target.
 *
 * Name inference maps productId → Product, which fails whenever the id
 * field and the class disagree (orderId → SalesOrder). Declaring the
 * class once on the parameter removes the guess for every row field that
 * ends in `id`.
 */
function applyItemRefClass(
  fields: Array<{ name: string; type: string; refClass?: string }> | null,
  itemRefClass?: string,
): Array<{ name: string; type: string; refClass?: string }> | null {
  if (!fields || !itemRefClass) return fields;
  return fields.map((f) =>
    /id$/i.test(f.name) ? { ...f, refClass: itemRefClass } : f,
  );
}

/**
 * Work out the shape of a json-array parameter's elements.
 *
 * The description usually carries an example —
 * `[{"productId": 1, "quantity": 2}, ...]` — which is enough to build a
 * row editor. Fields are typed from their example values; anything
 * unknown falls back to string. An explicit `step:paramItemSchema`
 * (JSON) overrides the guess.
 */
function resolveItemFields(
  description?: string,
  declaredSchema?: string,
  classIndex?: Map<string, string>,
): Array<{ name: string; type: string; refClass?: string }> | null {
  if (declaredSchema) {
    try {
      const parsed = JSON.parse(declaredSchema);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return Object.entries(parsed[0] as Record<string, unknown>).map(
          ([name, v]) => ({
            name,
            type: Number.isInteger(v) ? "integer" : typeof v === "number" ? "decimal" : typeof v === "boolean" ? "boolean" : "string",
            refClass: classIndex?.get(normalizeRefName(name)),
          }),
        );
      }
    } catch { /* fall through to the description */ }
  }

  if (!description) return null;
  // First {...} in the description, tolerant of escaped quotes.
  const m = description.match(/\{[^{}]*\}/);
  if (!m) return null;
  try {
    const sample = JSON.parse(m[0].replace(/\\"/g, '"'));
    const entries = Object.entries(sample);
    if (entries.length === 0) return null;
    return entries.map(([name, v]) => ({
      name,
      type: Number.isInteger(v) ? "integer" : typeof v === "number" ? "decimal" : typeof v === "boolean" ? "boolean" : "string",
      refClass: classIndex?.get(normalizeRefName(name)),
    }));
  } catch {
    return null;
  }
}

async function fetchInstancesForClass(
  selectAll: (sparql: string) => Array<Record<string, string>>,
  classIri: string,
  toolInvokeFn?: ToolInvokeFn,
  params?: Record<string, unknown>,
): Promise<{
  class?: string;
  apiStep?: string;
  endpoint?: string;
  count?: number;
  instances?: unknown[];
  message?: string;
}> {
  // 1. Method-on-class model: erp:hasMethod step:fetchOrders
  let apiStepIri: string | undefined;
  const methodRows = selectAll(`
    PREFIX erp: <http://tianshu.local/erp#>
    SELECT ?method WHERE {
      <${classIri}> erp:hasMethod ?method .
    }
  `);
  if (methodRows.length > 0) {
    apiStepIri = methodRows[0].method;
  }

  // 2. Fallback: legacy DataBinding
  if (!apiStepIri) {
    const bindingRows = selectAll(`
      PREFIX step: <http://tianshu.local/step#>
      SELECT ?binding ?apiStep WHERE {
        ?binding a step:DataBinding ;
                 step:bindsClass <${classIri}> ;
                 step:providedBy ?apiStep .
      }
    `);
    if (bindingRows.length === 0) {
      return { instances: [], message: "No bound method found for this class (erp:hasMethod or step:DataBinding)" };
    }
    apiStepIri = bindingRows[0].apiStep;
  }
  // Query the step's invocation config: new invokeTool/invokeArgs model
  // takes priority; legacy apiEndpoint + dsSource/dsQuery as fallback.
  const stepRows = selectAll(`
    PREFIX step: <http://tianshu.local/step#>
    SELECT ?invokeTool ?invokeArgs ?endpoint ?method ?template ?dsSource ?dsQuery WHERE {
      <${apiStepIri}> step:invokeTool ?invokeTool .
      OPTIONAL { <${apiStepIri}> step:invokeArgs ?invokeArgs }
      OPTIONAL { <${apiStepIri}> step:apiEndpoint ?endpoint }
      OPTIONAL { <${apiStepIri}> step:httpMethod ?method }
      OPTIONAL { <${apiStepIri}> step:queryParamTemplate ?template }
      OPTIONAL { <${apiStepIri}> step:dsSource ?dsSource }
      OPTIONAL { <${apiStepIri}> step:dsQuery ?dsQuery }
    }
  `);

  // Fallback: no invokeTool, try legacy apiEndpoint
  let fallbackRows: Array<Record<string, string>> = [];
  if (stepRows.length === 0) {
    fallbackRows = selectAll(`
      PREFIX step: <http://tianshu.local/step#>
      SELECT ?endpoint ?method ?template ?dsSource ?dsQuery WHERE {
        <${apiStepIri}> step:apiEndpoint ?endpoint .
        OPTIONAL { <${apiStepIri}> step:httpMethod ?method }
        OPTIONAL { <${apiStepIri}> step:queryParamTemplate ?template }
        OPTIONAL { <${apiStepIri}> step:dsSource ?dsSource }
        OPTIONAL { <${apiStepIri}> step:dsQuery ?dsQuery }
      }
    `);
  }

  const row = stepRows[0] ?? fallbackRows[0];
  if (!row) {
    return { instances: [], message: "ApiStep has no invocation config (invokeTool or apiEndpoint required)" };
  }

  const { invokeTool, invokeArgs, endpoint, method = "GET", template = "", dsSource, dsQuery } = row;

  // 3i. New model: step:invokeTool "pluginId:toolName" + step:invokeArgs JSON
  if (invokeTool) {
    if (!toolInvokeFn) {
      return { instances: [], message: "Step declares step:invokeTool but host.toolInvoke is not available" };
    }
    const [plugId, toolName] = invokeTool.includes(":")
      ? invokeTool.split(":", 2)
      : [invokeTool, invokeTool];
    let args: Record<string, unknown> = {};
    if (invokeArgs) {
      try { args = JSON.parse(invokeArgs); } catch { /* ignore bad JSON */ }
    }

    // Resolve {{paramName}} templates in args using provided params + paramBindings
    const paramBindings = selectAll(`
      PREFIX step: <http://tianshu.local/step#>
      SELECT ?pbName ?pbRequired WHERE {
        <${apiStepIri}> step:hasParamBinding ?pb .
        ?pb step:paramName ?pbName .
        OPTIONAL { ?pb step:paramRequired ?pbRequired }
      }
    `);

    // Check required params are provided
    for (const pb of paramBindings) {
      const isRequired = pb.pbRequired === "true";
      if (isRequired && !(pb.pbName in (params || {}))) {
        return { instances: [], message: `Missing required parameter '${pb.pbName}' for ${apiStepIri.split("#").pop()}` };
      }
    }

    // Template substitution: replace {{name}} with actual values
    const templateStr = JSON.stringify(args);
    let resolvedStr = templateStr;
    for (const [key, value] of Object.entries(params || {})) {
      resolvedStr = resolvedStr.replaceAll(`{{${key}}}`, String(value));
    }
    // Remove unresolved templates (replace with empty string)
    resolvedStr = resolvedStr.replace(/\{\{\w+\}\}/g, "");
    try { args = JSON.parse(resolvedStr); } catch { /* keep original args */ }
    try {
      const inv = await toolInvokeFn(plugId, toolName, args);
      if (!inv.ok) {
        return { instances: [], message: `Tool ${invokeTool} failed: ` + (inv.error ?? "unknown") };
      }
      // Parse result: ds_query returns { content: [{type,text}] } with JSON text
      const content = inv.result as { content?: Array<{ type: string; text?: string }> } | undefined;
      const textBlock = content?.content?.find((c) => c.type === "text");
      if (!textBlock?.text) {
        return { instances: [], message: `Tool ${invokeTool} returned no content` };
      }
      let parsed: { columns?: string[]; rows?: Array<Record<string, unknown>>; rowCount?: number; error?: string };
      try { parsed = JSON.parse(textBlock.text); } catch {
        return { instances: [], message: `Tool ${invokeTool} returned non-JSON: ` + textBlock.text.slice(0, 200) };
      }
      if (parsed.error) {
        return { instances: [], message: "Tool query failed: " + parsed.error };
      }
      let instances: unknown[] = parsed.rows ?? [];
      if (instances.length === 1 && instances[0] && typeof instances[0] === "object") {
        const vals = Object.values(instances[0] as Record<string, unknown>);
        if (vals.length === 1 && Array.isArray(vals[0])) {
          instances = vals[0];
        }
      }
      return {
        class: classIri,
        apiStep: apiStepIri,
        endpoint: "invoke://" + invokeTool,
        count: instances.length,
        instances,
      };
    } catch (err) {
      return { instances: [], message: "Tool invoke error: " + (err instanceof Error ? err.message : String(err)) };
    }
  }

  // 3ii. Legacy dsSource mode
  if (!endpoint) {
    return { instances: [], message: "ApiStep has no apiEndpoint and no invokeTool" };
  }

  // 3a. DataSource mode: route through host.toolInvoke -> datasource ds_query.
  //     dsQuery overrides the endpoint path; dsSource names the connection.
  if (dsSource) {
    if (!toolInvokeFn) {
      return { instances: [], message: "Step declares step:dsSource but host.toolInvoke is not available" };
    }
    const queryPath = dsQuery || endpoint;
    try {
      const inv = await toolInvokeFn("datasource", "ds_query", {
        source: dsSource,
        query: queryPath,
        raw: true,
      });
      if (!inv.ok) {
        return { instances: [], message: "DataSource query failed: " + (inv.error ?? "unknown error") };
      }
      // ds_query returns MCP-style content: [{ type: "text", text: "..." }].
      // The text is JSON with { columns, rows, rowCount } or an error.
      const content = inv.result as { content?: Array<{ type: string; text?: string }> } | undefined;
      const textBlock = content?.content?.find((c) => c.type === "text");
      if (!textBlock?.text) {
        return { instances: [], message: "DataSource returned no content" };
      }
      let parsed: { columns?: string[]; rows?: Array<Record<string, unknown>>; rowCount?: number; error?: string };
      try {
        parsed = JSON.parse(textBlock.text);
      } catch {
        return { instances: [], message: "DataSource returned non-JSON: " + textBlock.text.slice(0, 200) };
      }
      if (parsed.error) {
        return { instances: [], message: "DataSource query failed: " + parsed.error };
      }
      // Rows are keyed objects. The REST driver flattens the JSON response
      // into rows; when the payload is {someKey: [...]}, the driver returns
      // a single row whose only field is that nested array. Unwrap it so
      // callers get the actual list of instances.
      let instances: unknown[] = parsed.rows ?? [];
      if (instances.length === 1 && instances[0] && typeof instances[0] === "object") {
        const vals = Object.values(instances[0] as Record<string, unknown>);
        if (vals.length === 1 && Array.isArray(vals[0])) {
          instances = vals[0];
        }
      }
      return {
        class: classIri,
        apiStep: apiStepIri,
        endpoint: "ds://" + dsSource + queryPath,
        count: instances.length,
        instances,
      };
    } catch (err) {
      return { instances: [], message: "DataSource call error: " + (err instanceof Error ? err.message : String(err)) };
    }
  }

  // 3b. Legacy mode: direct HTTP fetch to the API endpoint
  const urlStr = `${endpoint}${template}`;
  const response = await fetch(urlStr, { method });
  const data = await response.json();

  // 4. Extract instances (assume {className: [...]} or array)
  let instances: unknown[] = [];
  if (Array.isArray(data)) {
    instances = data;
  } else {
    for (const val of Object.values(data)) {
      if (Array.isArray(val)) { instances = val; break; }
    }
  }

  return {
    class: classIri,
    apiStep: apiStepIri,
    endpoint: urlStr,
    count: instances.length,
    instances,
  };
}

interface GraphState {
  store: Store;
  sources: Map<string, SourceEntry>;
  loadedAt: number;
  validation?: ValidationResult;
}

// ── Plugin ───────────────────────────────────────────────────────

const plugin: PluginServerModule = {
  activate(ctx: PluginContext): PluginServerExports {
    const tenantId = ctx.tenantId;

    // host.toolInvoke capability — generic plugin-to-plugin tool invocation.
    // Resolved lazily at query time so activation order doesn't matter.
    const getToolInvoke = (): ToolInvokeFn | undefined => {
      const cap = ctx.capabilities.get<{
        invoke: (pluginId: string, toolName: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
      }>("host.toolInvoke");
      return cap?.invoke;
    };

    // Per-tenant graph state (module-level cache across activations
    // within the same process; re-created on tenant switch).
    let state: GraphState | null = null;

    // Per-user draft graph cache (keyed by userId)
    const draftStates = new Map<string, { store: Store; sources: Map<string, SourceEntry>; loadedAt: number; mtimes: Map<string, number> }>();

    /** Check if any draft file has changed since last load. */
    function draftFilesChanged(draftDir: string, mtimes: Map<string, number>): boolean {
      if (!fs.existsSync(draftDir)) return mtimes.size > 0; // dir deleted = changed
      const current = new Set<string>();
      for (const file of fs.readdirSync(draftDir)) {
        if (!file.endsWith(".ttl")) continue;
        current.add(file);
        const stat = fs.statSync(path.join(draftDir, file));
        if (mtimes.get(file) !== stat.mtimeMs) return true;
      }
      // Check for deleted files
      for (const f of mtimes.keys()) {
        if (!current.has(f)) return true;
      }
      return false;
    }

    /** Resolve which graph state to use based on version param + userId. */
    function resolveGraph(version: string | undefined, userId: string | undefined): GraphState {
      if (version === "draft" && userId) {
        const draftDir = path.join(ctx.workspaceDir, "users", userId, "ontology-erp");
        let ds = draftStates.get(userId);

        // Reload if not cached OR if files changed since last load
        if (ds && draftFilesChanged(draftDir, ds.mtimes)) {
          ctx.log.info(`resolveGraph: draft files changed, reloading`);
          ds = undefined;
        }

        if (!ds) {
          // Load draft from user's ontology-erp dir
          ctx.log.info(`resolveGraph: loading draft from ${draftDir}`);
          const store = new Store();
          store.load(UPPER_TTL, { format: "text/turtle" }); // inject upper ontology
          const sources = new Map<string, SourceEntry>();
          const mtimes = new Map<string, number>();
          if (fs.existsSync(draftDir)) {
            for (const file of fs.readdirSync(draftDir)) {
              if (!file.endsWith(".ttl")) continue;
              const filePath = path.join(draftDir, file);
              try {
                const content = fs.readFileSync(filePath, "utf-8");
                const stat = fs.statSync(filePath);
                const before = store.size;
                store.load(content, { format: "text/turtle" });
                sources.set(filePath, {
                  id: Buffer.from(filePath).toString("base64url").slice(0, 16),
                  filePath,
                  lastMtime: stat.mtimeMs,
                  tripleCount: store.size - before,
                });
                mtimes.set(file, stat.mtimeMs);
                ctx.log.info(`resolveGraph: loaded ${file} (+${store.size - before} triples)`);
              } catch (e) {
                ctx.log.warn(`resolveGraph: failed to load ${file}: ${e instanceof Error ? e.message : e}`);
              }
            }
          } else {
            ctx.log.warn(`resolveGraph: draft dir not found: ${draftDir}`);
          }
          ds = { store, sources, loadedAt: Date.now(), mtimes };
          draftStates.set(userId, ds);
          ctx.log.info(`resolveGraph: draft store ready, ${store.size} triples, ${sources.size} files`);
        } else {
          ctx.log.info(`resolveGraph: using cached draft store (${ds.store.size} triples)`);
        }
        return ds;
      }
      return ensureGraph();
    }

    // ── TTL source loading ──────────────────────────────────────
    //
    // Two-tier layout:
    //   Published (plugin-owned, read by the graph):
    //     <tenant>/workspace/_tenant/plugins/ontology-erp/*.ttl
    //   Drafts (agent-editable workspace area):
    //     <tenant>/workspace/ontology-drafts/**/*.ttl
    //
    // The agent edits drafts and runs ontology_publish to promote
    // them into the published dir. The graph only ever reads the
    // published dir, so in-progress edits never affect the live graph.

    const PUBLISH_DIR_REL = path.join("_tenant", "plugins", "ontology-erp");
    const DRAFT_DIR_REL = "ontology-drafts";

    function publishedDir(): string {
      return path.join(ctx.workspaceDir, PUBLISH_DIR_REL);
    }

    /** Recursively collect .ttl file paths under `dir`. */
    function collectTtlFiles(dir: string): string[] {
      if (!fs.existsSync(dir)) return [];
      const files: string[] = [];
      const walk = (d: string) => {
        const entries = fs.readdirSync(d, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.endsWith(".ttl")) files.push(full);
        }
      };
      walk(dir);
      return files.sort();
    }

    /** The graph reads from the published dir only. */
    function scanTtlFiles(): string[] {
      return collectTtlFiles(publishedDir());
    }

    function resolveFilePath(p: string): string {
      if (!path.isAbsolute(p)) {
        return path.join(publishedDir(), p);
      }
      return p;
    }

    function loadGraph(): GraphState {
      const paths = scanTtlFiles();

      // ── Phase 1: validate all files before touching the store ──
      // A single parse failure rejects the ENTIRE update so the graph
      // never enters a partially-loaded inconsistent state.
      const entries: Array<{ filePath: string; content: string; mtimeMs: number }> = [];
      for (const rawPath of paths) {
        const filePath = rawPath; // already absolute from scanTtlFiles
        try {
          if (!fs.existsSync(filePath)) {
            throw new Error(`file not found: ${filePath}`);
          }
          const content = fs.readFileSync(filePath, "utf-8");
          const stat = fs.statSync(filePath);

          // Validate by parsing into a throwaway store
          const tmp = new Store();
          tmp.load(content, { format: "text/turtle" });

          entries.push({ filePath, content, mtimeMs: stat.mtimeMs });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.log.error(`ontology-erp: validation failed for ${filePath}: ${msg}`);
          throw newValidationError(filePath, msg);
        }
      }

      // ── Phase 2: all valid — build the real store ──
      const store = new Store();
      const sources = new Map<string, SourceEntry>();

      // Inject upper ontology first
      store.load(UPPER_TTL, { format: "text/turtle" });

      for (const { filePath, content, mtimeMs } of entries) {
        const before = store.size;
        store.load(content, { format: "text/turtle" });
        const added = store.size - before;
        sources.set(filePath, {
          id: Buffer.from(filePath).toString("base64url").slice(0, 16),
          filePath,
          lastMtime: mtimeMs,
          tripleCount: added,
        });
        ctx.log.info(
          `ontology-erp: loaded ${added} triples from ${path.basename(filePath)}`,
        );
      }

      // ── Phase 3: validate ──
      //
      // Two kinds of failure, two responses. A file that will not parse
      // means there is no graph to show, so that throws (Phase 1 already
      // handles it). A semantic error means the graph is real but
      // incomplete: an action without a binding is still an action, and
      // the user needs to see it in the panel to understand what is
      // missing. Throwing here turned every such report into a 500 on
      // /status and a blank panel, so the errors are kept on the state
      // and surfaced to the client instead.
      const validation = validate(store);
      for (const e of validation.errors) {
        ctx.log.error(`ontology-erp: ${e.code}: ${e.message}`);
      }
      if (validation.warnings.length > 0) {
        ctx.log.warn(`ontology-erp: ${validation.warnings.length} validation warning(s)`);
      }

      // Publishing is what should refuse an invalid draft — that path
      // still checks errors and will not copy it to the published dir.
      return { store, sources, loadedAt: Date.now(), validation };
    }

    class ValidationError extends Error {
      readonly filePath: string;
      constructor(filePath: string, detail: string) {
        super(`TTL validation failed for ${filePath}: ${detail}`);
        this.name = "ValidationError";
        this.filePath = filePath;
      }
    }

    function newValidationError(filePath: string, detail: string): ValidationError {
      return new ValidationError(filePath, detail);
    }

    function ensureGraph(): GraphState {
      if (!state) {
        state = loadGraph();
      }
      return state;
    }

    /** Check if any source file changed and reload if so. */
    function checkAndReload(): GraphState {
      if (!state) return loadGraph();

      const paths = scanTtlFiles().map(resolveFilePath);
      let needsReload = false;

      // Check for removed sources
      for (const [key, entry] of state.sources) {
        if (!paths.includes(key)) { needsReload = true; break; }
      }
      // Check for added sources
      if (!needsReload) {
        for (const p of paths) {
          if (!state.sources.has(p)) { needsReload = true; break; }
        }
      }
      // Check for modified sources
      if (!needsReload) {
        for (const [key, entry] of state.sources) {
          try {
            const stat = fs.statSync(key);
            if (stat.mtimeMs > entry.lastMtime) { needsReload = true; break; }
          } catch { needsReload = true; break; }
        }
      }

      if (needsReload) {
        ctx.log.info("ontology-erp: sources changed, reloading");
        try {
          state = loadGraph();
        } catch (err) {
          // Validation failed — keep previous good state, surface error
          ctx.log.error(
            `ontology-erp: reload rejected, keeping previous graph`,
            { error: err instanceof Error ? err.message : String(err) },
          );
        }
      }
      return state;
    }

    // ── SPARQL helpers ────────────────────────────────────────

    function selectAll(sparql: string, version?: string, userId?: string): Array<Record<string, string>> {
      const g = version === "draft" && userId ? resolveGraph("draft", userId) : checkAndReload();
      const rows: Array<Record<string, string>> = [];
      const results = g.store.query(sparql) as Iterable<unknown>;
      for (const item of results) {
        if (item && typeof item === "object" && Symbol.iterator in item) {
          const row: Record<string, string> = {};
          for (const [key, val] of item as Iterable<[ { value?: string }, { value: string } ]>) {
            row[key.value || String(key)] = val.value;
          }
          rows.push(row);
        }
      }
      return rows;
    }

    // ── API handlers ──────────────────────────────────────────

    const routes: Record<string, PluginRouteHandler> = {
      checkBindings: async (_req, res) => {
        try {
          const g = checkAndReload();
          const outcome = await checkLiveBindings(g.store);
          res.json({ ok: true, evaluatedAt: new Date().toISOString(), matched: outcome.evaluated, pendingToolCalls: outcome.pending });
        } catch (err) {
          res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
      // Execution history. Newest first, because "what just happened" is
      // the question people actually ask.
      listRuns: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const actionIri = url.searchParams.get("action") || undefined;
        const statusParam = url.searchParams.get("status");
        const status =
          statusParam === "completed" || statusParam === "failed"
            ? statusParam
            : undefined;
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const mine = url.searchParams.get("scope") === "mine";
        const userId = (req as any).ctx?.userId as string | undefined;

        try {
          const runs = listRuns(ctx.db, {
            tenantId,
            actionIri,
            userId: mine ? userId : undefined,
            status,
            limit: Number.isFinite(limit) ? limit : 20,
            offset: Number.isFinite(offset) ? offset : 0,
          });
          res.json({
            runs,
            total: countRuns(ctx.db, {
              tenantId,
              actionIri,
              userId: mine ? userId : undefined,
              status,
            }),
          });
        } catch (err) {
          res.status(500).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },

      getRun: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const id = url.searchParams.get("id");
        if (!id) {
          res.status(400).json({ error: "missing 'id' query parameter" });
          return;
        }
        const run = getRun(ctx.db, tenantId, id);
        if (!run) {
          res.status(404).json({ error: "run not found" });
          return;
        }
        res.json(run);
      },

      // Lint the draft and, when asked, push the outcome to the user's
      // notification feed so the agent in the main session sees it.
      runLint: async (req, res) => {
        if (req.method !== "POST") {
          res.status(405).json({ error: "method not allowed" });
          return;
        }
        const body = (req as unknown as { body?: Record<string, unknown> }).body ?? {};
        const userId = (req as any).ctx?.userId;
        const draftDir = userId
          ? path.join(ctx.workspaceDir, "users", userId, "ontology-erp")
          : path.join(ctx.workspaceDir, "ontology-drafts");

        const report = lintDraftDir(draftDir);
        // Off by default. The panel shows the findings first and offers a
        // separate button to hand them to the agent — the decision to
        // interrupt a conversation belongs to the person who read them.
        const notify = body.notify === true;

        // Deliver the result to the agent, not to the bell. The user
        // pressed Lint to have the ontology checked *and* to have the
        // agent know what came back — a badge in a corner is the wrong
        // channel for that.
        // Only a run with findings is worth interrupting the agent for.
        // A clean draft needs no action, and a message that says "all
        // good" trains the agent to ignore the channel.
        const hasFindings = report.errors.length > 0 || report.warnings.length > 0;
        if (notify && userId && hasFindings) {
          const cap = ctx.capabilities.get<{
            enqueue: (
              userId: string,
              message: {
                content: string;
                source?: { type: string; contactName?: string; instruction?: string };
              },
            ) => Promise<string>;
          }>("host.messageQueue");
          if (cap) {
            try {
              const lines: string[] = [];
              lines.push(
                report.errors.length > 0 || report.warnings.length > 0
                  ? "Ontology lint finished with findings."
                  : "Ontology lint finished clean.",
              );
              lines.push("");
              lines.push(`Draft: ${draftDir}`);
              lines.push(
                `Files: ${report.files.map((f) => `${f.name} (${f.triples})`).join(", ")}`,
              );
              lines.push(`Triples: ${report.totalTriples}`);
              if (report.errors.length > 0) {
                lines.push("");
                lines.push(`Errors (${report.errors.length}):`);
                for (const e of report.errors) {
                  lines.push(`- [${e.code}] ${e.message}`);
                }
              }
              if (report.warnings.length > 0) {
                lines.push("");
                lines.push(`Warnings (${report.warnings.length}):`);
                for (const w of report.warnings.slice(0, 20)) {
                  lines.push(`- [${w.code}] ${w.message}`);
                }
              }
              lines.push("");
              lines.push(
                "Fix what is reported above, then run ontology_lint() to confirm before publishing.",
              );

              await cap.enqueue(userId, {
                content: lines.join("\n"),
                source: {
                  type: "system",
                  contactName: "Ontology ERP",
                  instruction:
                    "The user ran lint from the Ontology ERP panel. Review these findings and act on them.",
                },
              });
            } catch (err) {
              ctx.log.warn(
                `ontology-erp: lint enqueue failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }

        res.json(report);
      },

      getStatus: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const version = url.searchParams.get("version") || undefined;
        const userId = (req as any).ctx?.userId;
        // /status is the first request the panel makes. A load failure
        // here used to return 500 and leave a blank screen; the panel
        // could not even say why. Report the failure in the body instead
        // so it can render an explanation next to the rest of the UI.
        try {
          const g = resolveGraph(version, userId);
          res.json({
            tenantId,
            version: version || "published",
            triples: g.store.size,
            sources: [...g.sources.values()],
            loadedAt: g.loadedAt,
            validation: {
              errors: g.validation?.errors.map((e) => ({
                code: e.code,
                message: e.message,
              })) ?? [],
              warnings:
                g.validation?.warnings.map((w) => ({
                  code: w.code,
                  message: w.message,
                })) ?? [],
            },
          });
        } catch (err) {
          ctx.log.error(
            `ontology-erp: /status could not load graph: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          res.json({
            tenantId,
            version: version || "published",
            triples: 0,
            sources: [],
            loadedAt: 0,
            loadError: err instanceof Error ? err.message : String(err),
          });
        }
      },

      listSources: async (req, res) => {
        if (req.method === "GET") {
          const g = ensureGraph();
          res.json({ sources: [...g.sources.values()] });
          return;
        }
        res.status(405).json({ error: "method not allowed" });
      },

      reloadSource: async (req, res) => {
        if (req.method !== "POST") {
          res.status(405).json({ error: "method not allowed" });
          return;
        }
        // Reload published graph
        state = loadGraph();
        // Also clear all draft caches so the next draft request re-reads files
        const reqCtx = (req as any).ctx;
        const userId = reqCtx?.userId;
        if (userId) {
          draftStates.delete(userId);
          ctx.log.info(`reloadSource: cleared draft cache for ${userId}`);
        } else {
          // Clear all user drafts if no userId available
          draftStates.clear();
          ctx.log.info(`reloadSource: cleared all draft caches`);
        }
        res.json({
          ok: true,
          triples: state.store.size,
          sources: [...state.sources.values()],
        });
      },

      listDrafts: async (req, res) => {
        // Per-user drafts: each user gets their own draft space
        const reqCtx = (req as any).ctx;
        const userId = reqCtx?.userId;
        ctx.log.info(`listDrafts: userId=${userId}, workspaceDir=${ctx.workspaceDir}`);
        const userDraftDir = userId
          ? path.join(ctx.workspaceDir, "users", userId, "ontology-erp")
          : path.join(ctx.workspaceDir, "ontology-drafts"); // fallback if no userId
        ctx.log.info(`listDrafts: userDraftDir=${userDraftDir}, exists=${fs.existsSync(userDraftDir)}`);
        const pubDir = publishedDir();

        const listTtl = (dir: string): Array<{ name: string; size: number; mtime: number }> => {
          if (!fs.existsSync(dir)) return [];
          const out: Array<{ name: string; size: number; mtime: number }> = [];
          const walk = (d: string, prefix: string) => {
            for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
              const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
              if (entry.isDirectory()) walk(path.join(d, entry.name), rel);
              else if (entry.name.endsWith(".ttl")) {
                const stat = fs.statSync(path.join(d, entry.name));
                out.push({ name: rel, size: stat.size, mtime: stat.mtimeMs });
              }
            }
          };
          walk(dir, "");
          return out.sort((a, b) => a.name.localeCompare(b.name));
        };

        const drafts = listTtl(userDraftDir);
        const published = listTtl(pubDir);

        // Compute diff status
        const draftNames = new Set(drafts.map((d) => d.name));
        const pubNames = new Set(published.map((p) => p.name));
        const status: Record<string, { draft: boolean; published: boolean; state: "synced" | "draft-only" | "pub-only" | "modified" }> = {};

        for (const d of drafts) {
          if (pubNames.has(d.name)) {
            const pubEntry = published.find((p) => p.name === d.name);
            status[d.name] = {
              draft: true,
              published: true,
              state: pubEntry && pubEntry.mtime >= d.mtime ? "synced" : "modified",
            };
          } else {
            status[d.name] = { draft: true, published: false, state: "draft-only" };
          }
        }
        for (const p of published) {
          if (!draftNames.has(p.name)) {
            status[p.name] = { draft: false, published: true, state: "pub-only" };
          }
        }

        res.json({ drafts, published, status });
      },

      getVersionPref: async (req, res) => {
        const userId = (req as any).ctx?.userId;
        if (!userId) { res.json({ version: "published" }); return; }
        const configPath = path.join(ctx.workspaceDir, "users", userId, "ontology-erp", ".version");
        try {
          const content = fs.readFileSync(configPath, "utf-8").trim();
          const version = content === "draft" ? "draft" : "published";
          res.json({ version });
        } catch {
          res.json({ version: "published" }); // default
        }
      },

      setVersionPref: async (req, res) => {
        if (req.method !== "POST") { res.status(405).json({ error: "method not allowed" }); return; }
        const userId = (req as any).ctx?.userId;
        if (!userId) { res.status(400).json({ error: "no user context" }); return; }
        const body = (req.body ?? {}) as { version?: string };
        const version = body.version === "draft" ? "draft" : "published";
        const configPath = path.join(ctx.workspaceDir, "users", userId, "ontology-erp", ".version");
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, version, "utf-8");
        res.json({ ok: true, version });
      },

      publishDrafts: async (req, res) => {
        if (req.method !== "POST") {
          res.status(405).json({ error: "method not allowed" });
          return;
        }
        try {
          // Per-user drafts for publish too
          const userId = (req as any).ctx?.userId;
          const draftDir = userId
            ? path.join(ctx.workspaceDir, "users", userId, "ontology-erp")
            : path.join(ctx.workspaceDir, "ontology-drafts");
          const pubDir = publishedDir();
          if (!fs.existsSync(draftDir)) {
            res.status(400).json({ error: "drafts directory does not exist" });
            return;
          }
          fs.mkdirSync(pubDir, { recursive: true });

          // Inline TTL sync: copy drafts → published, remove stale
          const listTtl = (dir: string): string[] => {
            if (!fs.existsSync(dir)) return [];
            const out: string[] = [];
            const walk = (d: string, prefix: string) => {
              for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) walk(path.join(d, entry.name), rel);
                else if (entry.name.endsWith(".ttl")) out.push(rel);
              }
            };
            walk(dir, "");
            return out.sort();
          };

          const srcFiles = new Set(listTtl(draftDir));
          const destFiles = new Set(listTtl(pubDir));
          const copied: string[] = [];
          const removed: string[] = [];

          for (const rel of srcFiles) {
            const sp = path.join(draftDir, rel);
            const dp = path.join(pubDir, rel);
            fs.mkdirSync(path.dirname(dp), { recursive: true });
            fs.copyFileSync(sp, dp);
            copied.push(rel);
          }
          for (const rel of destFiles) {
            if (!srcFiles.has(rel)) {
              try { fs.unlinkSync(path.join(pubDir, rel)); removed.push(rel); } catch {}
            }
          }

          state = loadGraph();
          res.json({
            ok: true,
            triples: state.store.size,
            published: copied,
            removed,
            sources: [...state.sources.values()],
          });
        } catch (err) {
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
      },

      pullDrafts: async (req, res) => {
        if (req.method !== "POST") { res.status(405).json({ error: "method not allowed" }); return; }
        try {
          const userId = (req as any).ctx?.userId;
          const draftDir = userId
            ? path.join(ctx.workspaceDir, "users", userId, "ontology-erp")
            : path.join(ctx.workspaceDir, "ontology-drafts");
          const pubDir = publishedDir();

          const listTtl = (dir: string): string[] => {
            if (!fs.existsSync(dir)) return [];
            const out: string[] = [];
            const walk = (d: string, prefix: string) => {
              for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) walk(path.join(d, entry.name), rel);
                else if (entry.name.endsWith(".ttl")) out.push(rel);
              }
            };
            walk(dir, "");
            return out.sort();
          };

          // Published → Drafts (reverse of publish)
          const srcFiles = new Set(listTtl(pubDir));
          const destFiles = new Set(listTtl(draftDir));
          const copied: string[] = [];
          const removed: string[] = [];

          // Ensure draft dir exists
          fs.mkdirSync(draftDir, { recursive: true });

          for (const rel of srcFiles) {
            const sp = path.join(pubDir, rel);
            const dp = path.join(draftDir, rel);
            fs.mkdirSync(path.dirname(dp), { recursive: true });
            fs.copyFileSync(sp, dp);
            copied.push(rel);
          }
          // Remove draft files not in published
          for (const rel of destFiles) {
            if (!srcFiles.has(rel)) {
              try { fs.unlinkSync(path.join(draftDir, rel)); removed.push(rel); } catch {}
            }
          }

          // Clear cached draft store so next read picks up new files
          if (userId) draftStates.delete(userId);

          res.json({
            ok: true,
            pulled: copied,
            removed,
            message: `Pulled ${copied.length} file(s) from published to drafts`,
          });
        } catch (err) {
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
      },

      sparqlQuery: async (req, res) => {
        if (req.method !== "POST") {
          res.status(405).json({ error: "method not allowed" });
          return;
        }
        const body = (req.body ?? {}) as { query?: string };
        if (!body.query) {
          res.status(400).json({ error: "missing 'query' field" });
          return;
        }
        try {
          const rows = selectAll(body.query);
          res.json({ bindings: rows, count: rows.length });
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },

      getSchema: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const version = url.searchParams.get("version") || undefined;
        const userId = (req as any).ctx?.userId;
        // Extract classes and properties from the graph.
        //
        // Only domain classes under upper:BusinessObject /
        // upper:BusinessAction, found through the *transitive* subclass
        // closure. The previous version compared the class's direct
        // parent to upper:*, which dropped every level below an
        // intermediate class — erp:Person, erp:Order and friends all
        // hang off erp:Party / erp:Document, so the schema panel
        // rendered empty even though the graph was loaded.
        const classes = selectAll(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          PREFIX upper: <http://tianshu.local/upper#>
          SELECT DISTINCT ?class ?subClassOf ?label ?comment WHERE {
            ?class a owl:Class ;
                   rdfs:subClassOf ?subClassOf .
            # The upper ontology itself is loaded into every tenant graph,
            # and upper:BusinessObject / upper:BusinessAction match the
            # closure below (zero-length path). Without this guard they
            # appear as regular nodes in the schema diagram.
            FILTER(!STRSTARTS(STR(?class), "http://tianshu.local/upper#"))
            FILTER(?subClassOf = upper:BusinessObject || ?subClassOf = upper:BusinessAction
                   || EXISTS {
                     ?class rdfs:subClassOf* ?root .
                     FILTER(?root = upper:BusinessObject || ?root = upper:BusinessAction)
                   })
            OPTIONAL { ?class rdfs:label ?label }
            OPTIONAL { ?class rdfs:comment ?comment }
          }
        `, version, userId);

        const properties = selectAll(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          SELECT ?prop ?label ?comment ?domain ?range WHERE {
            ?prop a owl:ObjectProperty .
            FILTER(!STRSTARTS(STR(?prop), "http://tianshu.local/upper#"))
            OPTIONAL { ?prop rdfs:label ?label }
            OPTIONAL { ?prop rdfs:comment ?comment }
            OPTIONAL { ?prop rdfs:domain ?domain }
            OPTIONAL { ?prop rdfs:range ?range }
          }
        `, version, userId);

        // Operations: business-level state transitions.
        //
        // Matches both spellings of "this is an action" — an instance of
        // erp:Operation, or a class under upper:BusinessAction — because
        // a model may declare either. Inputs and outputs likewise accept
        // erp:operatesOn/produces and upper:hasInput/hasOutput.
        const operations = selectAll(`
          PREFIX erp: <http://tianshu.local/erp#>
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          PREFIX upper: <http://tianshu.local/upper#>
          SELECT DISTINCT ?op ?label ?comment ?input ?output WHERE {
            { ?op a erp:Operation }
            UNION { ?op a owl:Class ; rdfs:subClassOf* upper:BusinessAction }
            ?op rdfs:label ?label .
            # upper:BusinessAction matches its own closure (zero-length
            # path), so it came back as an operation and was drawn as a
            # domain node. Same guard as the classes query.
            FILTER(!STRSTARTS(STR(?op), "http://tianshu.local/upper#"))
            OPTIONAL { ?op rdfs:comment ?comment }
            OPTIONAL {
              { ?op erp:operatesOn ?input } UNION { ?op upper:hasInput ?input }
            }
            OPTIONAL {
              { ?op erp:produces ?output } UNION { ?op upper:hasOutput ?output }
            }
          }
        `, version, userId);

        res.json({ classes, properties, operations, version: version || "published" });
      },

      listEntities: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const version = url.searchParams.get("version") || undefined;
        const userId = (req as any).ctx?.userId;
        const typeFilter = url.searchParams.get("type");

        // Business Objects and Business Actions, classified by where they
        // sit under the upper ontology — not by "is it an owl:Class".
        //
        // The class branch used to label every owl:Class as an object, so
        // erp:Operation (which is itself a class, and a subclass of
        // upper:BusinessAction) came back tagged OBJECT. Anything the
        // model declared as an action therefore read as an object in the
        // explorer.
        let sparql = `
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          PREFIX erp: <http://tianshu.local/erp#>
          PREFIX upper: <http://tianshu.local/upper#>
          SELECT DISTINCT ?class ?label ?comment ?subClassOf ?entityType WHERE {
            {
              # A class under upper:BusinessObject is an object.
              ?class a owl:Class .
              FILTER(STRSTARTS(STR(?class), "http://tianshu.local/erp#"))
              FILTER NOT EXISTS {
                ?class rdfs:subClassOf* upper:BusinessAction .
              }
              BIND("object" AS ?entityType)
            } UNION {
              # A class under upper:BusinessAction is an action.
              ?class a owl:Class .
              FILTER(STRSTARTS(STR(?class), "http://tianshu.local/erp#"))
              ?class rdfs:subClassOf* upper:BusinessAction .
              BIND("action" AS ?entityType)
            } UNION {
              # Operation instances (erp:salesOutbound a erp:Operation) are
              # actions even though they are not classes.
              ?class a erp:Operation .
              FILTER(STRSTARTS(STR(?class), "http://tianshu.local/erp#"))
              BIND("action" AS ?entityType)
            }
            OPTIONAL { ?class rdfs:label ?label }
            OPTIONAL { ?class rdfs:comment ?comment }
            OPTIONAL { ?class rdfs:subClassOf ?subClassOf }
        `;
        if (typeFilter) {
          sparql += `
            FILTER(CONTAINS(LCASE(STR(?class)), LCASE("${typeFilter.replace(/"/g, '')}")) ||
                  CONTAINS(LCASE(COALESCE(?label, "")), LCASE("${typeFilter.replace(/"/g, '')}")))
          `;
        }
        sparql += `\n          }\n          ORDER BY ?entityType ?label`;

        try {
          const rows = selectAll(sparql, version, userId);
          res.json({ entities: rows, count: rows.length });
        } catch (err) {
          res.status(400).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },

      getEntity: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const iri = url.searchParams.get("iri");
        if (!iri) {
          res.status(400).json({ error: "missing 'iri' query parameter" });
          return;
        }

        // Raw triples about this entity
        const triples = selectAll(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?p ?o WHERE { <${iri}> ?p ?o }
        `);

        // Incoming relationships: properties where this class is the RANGE
        // (i.e., "X relatesTo ThisClass")
        const incoming = selectAll(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          SELECT ?prop ?label ?domain WHERE {
            ?prop rdfs:range <${iri}> .
            OPTIONAL { ?prop rdfs:label ?label }
            OPTIONAL { ?prop rdfs:domain ?domain }
          }
        `);

        // Outgoing relationships: properties where this class is the DOMAIN
        // (i.e., "ThisClass relatesTo X")
        const outgoing = selectAll(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?prop ?label ?range WHERE {
            ?prop rdfs:domain <${iri}> .
            OPTIONAL { ?prop rdfs:label ?label }
            OPTIONAL { ?prop rdfs:range ?range }
          }
        `);

        // Subclasses
        const subclasses = selectAll(`
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?sub ?label WHERE {
            ?sub rdfs:subClassOf <${iri}> .
            OPTIONAL { ?sub rdfs:label ?label }
          }
        `);

        // Methods bound to this class (erp:hasMethod -> step:ApiStep)
        const methods = selectAll(`
          PREFIX erp: <http://tianshu.local/erp#>
          PREFIX step: <http://tianshu.local/step#>
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?method ?label ?endpoint ?paramName ?paramDesc ?paramRequired WHERE {
            <${iri}> erp:hasMethod ?method .
            OPTIONAL { ?method rdfs:label ?label }
            OPTIONAL { ?method step:apiEndpoint ?endpoint }
            OPTIONAL {
              ?method step:hasParamBinding ?pb .
              ?pb step:paramName ?paramName .
              OPTIONAL { ?pb step:paramDescription ?paramDesc }
              OPTIONAL { ?pb step:paramRequired ?paramRequired }
            }
          }
        `);

        res.json({ iri, triples, incoming, outgoing, subclasses, methods });
      },

      getAction: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const iri = url.searchParams.get("iri");
        if (!iri) {
          res.status(400).json({ error: "missing 'iri' query parameter" });
          return;
        }

        // Operation metadata.
        //
        // The select used to match on rdfs:label alone, so every class
        // with a label — 公司, 客户, anything — came back as an "action"
        // and the detail pane rendered an execution flow for a business
        // object. An entity is an operation only if it is an instance of
        // erp:Operation, or a class under upper:BusinessAction.
        const opRows = selectAll(`
          PREFIX erp: <http://tianshu.local/erp#>
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          PREFIX upper: <http://tianshu.local/upper#>
          SELECT ?label ?comment ?input ?output WHERE {
            <${iri}> rdfs:label ?label .
            {
              <${iri}> a erp:Operation .
            } UNION {
              <${iri}> a owl:Class ;
                       rdfs:subClassOf* upper:BusinessAction .
            }
            OPTIONAL { <${iri}> rdfs:comment ?comment }
            # Two vocabularies for the same relation: the older
            # erp:operatesOn / erp:produces pair, and the upper-model
            # upper:hasInput / upper:hasOutput. An operation may name
            # several of each, so the callers below collect them into
            # arrays instead of reading one row.
            OPTIONAL {
              { <${iri}> erp:operatesOn ?input } UNION { <${iri}> upper:hasInput ?input }
            }
            OPTIONAL {
              { <${iri}> erp:produces ?output } UNION { <${iri}> upper:hasOutput ?output }
            }
          }
        `);

        // Binding: which workflow executes this operation
        const bindingRows = selectAll(`
          PREFIX erp: <http://tianshu.local/erp#>
          PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
          SELECT ?binding ?workflow WHERE {
            ?binding a erp:OperationBinding ;
                     erp:bindsOperation <${iri}> ;
                     erp:executedByWorkflow ?workflow .
            OPTIONAL { ?binding rdfs:label ?label }
          }
        `);

        const op = opRows[0] || {};
        const binding = bindingRows[0] || {};

        // The action's declared parameters. Inputs only name classes to
        // pick an instance of; they do not cover scalar arguments like
        // an address or a list of line items, so reading inputClasses
        // alone showed two of seven parameters.
        // Class names known to the graph, so a parameter called productId
        // can be recognised as a reference to erp:Product.
        const classIndex = new Map<string, string>();
        for (const row of selectAll(`
          PREFIX owl: <http://www.w3.org/2002/07/owl#>
          SELECT ?c WHERE { ?c a owl:Class }
        `)) {
          if (!row.c) continue;
          classIndex.set(normalizeRefName(row.c), row.c);
        }

        const paramRows = selectAll(`
          PREFIX erp: <http://tianshu.local/erp#>
          PREFIX step: <http://tianshu.local/step#>
          SELECT ?method ?name ?desc ?required ?sourceType ?paramType ?itemSchema ?itemRefClass WHERE {
            <${iri}> erp:hasMethod ?method .
            ?method step:hasParamBinding ?pb .
            ?pb step:paramName ?name .
            OPTIONAL { ?pb step:paramDescription ?desc }
            OPTIONAL { ?pb step:paramRequired ?required }
            OPTIONAL { ?pb step:paramSourceType ?sourceType }
            OPTIONAL { ?pb step:paramType ?paramType }
            OPTIONAL { ?pb step:paramItemSchema ?itemSchema }
            OPTIONAL { ?pb step:paramItemRefClass ?itemRefClass }
          }
        `);
        const params = paramRows
          .filter((r) => r.name)
          .map((r) => {
            const type = resolveParamType(r.name, r.paramType);
            return {
              name: r.name,
              description: r.desc,
              required: r.required === "true",
              sourceType: r.sourceType,
              /** One of: string | integer | decimal | boolean | date |
               *  datetime | json-array. Drives the input control and the
               *  client-side check. */
              type,
              /** True when the type was inferred rather than declared, so
               *  the panel can hint at adding step:paramType. */
              typeInferred: !r.paramType,
              /** For arrays: the element's fields, when the description or
               *  step:paramItemSchema describes them. Lets the panel build
               *  a row editor instead of asking for raw JSON. */
              itemFields:
                type === "json-array"
                  ? applyItemRefClass(
                      resolveItemFields(r.desc, r.itemSchema, classIndex),
                      r.itemRefClass,
                    )
                  : undefined,
              /** For a field whose name matches a class in the ontology
               *  (productId → erp:Product), the class it refers to. The
               *  panel renders a picker instead of free text: the ontology
               *  already knows what a product is and how to fetch one. */
              refClass: resolveRefClass(r.name, classIndex),
            };
          });

        // One row per (input, output) combination, so collapse to
        // distinct lists. An action with three inputs and two outputs
        // otherwise came back as a single input and a single output.
        const inputs = [...new Set(opRows.map((r) => r.input).filter(Boolean))];
        const outputs = [...new Set(opRows.map((r) => r.output).filter(Boolean))];

        res.json({
          iri,
          label: op.label,
          comment: op.comment,
          // Keep the singular fields for older clients.
          inputClass: inputs[0],
          outputClass: outputs[0],
          inputClasses: inputs,
          outputClasses: outputs,
          binding: binding.binding,
          workflow: binding.workflow,
          params,
        });
      },

      executeAction: async (req, res) => {
        const userId = (req as any).ctx?.userId as string | undefined;
        if (req.method !== "POST") {
          res.status(405).json({ error: "method not allowed" });
          return;
        }
        const body = (req as unknown as { body?: Record<string, unknown> }).body ?? {};
        const actionIri = String(body.actionIri ?? "");
        // An action may take several inputs. `inputs` is a map of
        // classIri → instanceIri; `inputIri` remains for single-input
        // callers (and older clients).
        const rawInputs = body.inputs as Record<string, unknown> | undefined;
        const inputs: Record<string, string> = {};
        if (rawInputs && typeof rawInputs === "object") {
          for (const [k, v] of Object.entries(rawInputs)) {
            if (typeof v === "string" && v) inputs[k] = v;
          }
        }
        // Scalar arguments (address, delivery date, line items). They are
        // declared on the step, not on the class, so they travel as their
        // own map rather than being folded into the input instance map.
        const rawParams = body.params as Record<string, unknown> | undefined;
        const params: Record<string, string> = {};
        if (rawParams && typeof rawParams === "object") {
          for (const [k, v] of Object.entries(rawParams)) {
            if (typeof v === "string" && v) params[k] = v;
          }
        }
        const inputIri = String(body.inputIri ?? Object.values(inputs)[0] ?? "");
        const short = (v: string) => v.split("#").pop() || v;
        if (!actionIri || (!inputIri && Object.keys(inputs).length === 0)) {
          res.status(400).json({ error: "actionIri and at least one input are required" });
          return;
        }

        try {
          const receipt = await runAction({
            selectAll,
            invokeTool: getToolInvoke(),
            actionIri,
            inputs,
            inputIri,
            params,
          });

          // Keep the run. A failed trace is the most valuable record —
          // it is what someone asks about an hour later — so both
          // outcomes are stored, never just the successes.
          let runId: string | undefined;
          try {
            // A run belongs to the tenant AND the user who triggered it.
            // Recording it under a placeholder would make "my history"
            // wrong for everyone; the action still runs, it just is not
            // attributed when the caller is anonymous.
            if (!userId) {
              ctx.log.warn(
                `ontology-erp: action ${actionIri} ran without a user id; not recording history`,
              );
              throw new Error("no user id for run attribution");
            }
            const stored = recordRun(ctx.db, {
              tenantId,
              userId,
              actionIri,
              actionLabel: String(receipt.workflowLabel ?? "") || undefined,
              workflowIri: receipt.workflow ? String(receipt.workflow) : undefined,
              workflowLabel: receipt.workflowLabel
                ? String(receipt.workflowLabel)
                : undefined,
              inputs,
              params,
              steps: (receipt.steps ?? []) as StepRecord[],
              status: receipt.status === "completed" ? "completed" : "failed",
              executed: Number(receipt.executed ?? 0),
              failed: Number(receipt.failed ?? 0),
              errorMessage:
                receipt.status === "completed"
                  ? undefined
                  : ((receipt.steps as StepRecord[] | undefined) ?? [])
                      .filter((st) => st.status === "failed" || st.status === "missing-input")
                      .map((st) => st.detail)
                      .filter(Boolean)
                      .join("; ") || "workflow did not complete",
            });
            runId = stored.id;
          } catch (err) {
            // Storing history must never fail the action itself.
            ctx.log.warn(
              `ontology-erp: could not record action run: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }

          ctx.log.info(
            `executeAction: ${actionIri} → ${String(receipt.status)}${runId ? ` run=${runId}` : ""}`,
          );
          res.json({ ...receipt, runId });
        } catch (err) {
          res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },

      listInstances: async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const classIri = url.searchParams.get("class");
        if (!classIri) {
          res.status(400).json({ error: "missing 'class' query parameter" });
          return;
        }

        // Parse optional params from query string (e.g., ?class=...&customer=鼎宁&status=pending)
        const reservedParams = new Set(["class"]);
        const queryParams: Record<string, unknown> = {};
        for (const [key, value] of url.searchParams.entries()) {
          if (!reservedParams.has(key)) queryParams[key] = value;
        }

        try {
          const result = await fetchInstancesForClass(selectAll, classIri, getToolInvoke(), queryParams);
          res.json(result);
        } catch (err) {
          res.status(500).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
    };

    // ── Agent tools ───────────────────────────────────────────

    const queryTool = createOntologyQueryTool({ selectAll });

    const fetchInstancesTool = createOntologyFetchInstancesTool({
      fetch: async (classIri: string, params?: Record<string, unknown>) => {
        const result = await fetchInstancesForClass(selectAll, classIri, getToolInvoke(), params);
        return {
          instances: result.instances ?? [],
          endpoint: result.endpoint,
          message: result.message,
        };
      },
    });

    const syncTools = createOntologySyncTools({
      publishedDir: publishedDir(),
      resolveDraftDir: (userId?: string) =>
        userId
          ? path.join(ctx.workspaceDir, "users", userId, "ontology-erp")
          : path.join(ctx.workspaceDir, "ontology-drafts"),
      validateDraft: (dir: string) => {
        // Build a throwaway graph from the draft and run the same
        // validator the panel's lint tool uses.
        const store = new Store();
        store.load(UPPER_TTL, { format: "text/turtle" });
        const syntaxErrors: Array<{ code: string; message: string }> = [];
        if (fs.existsSync(dir)) {
          for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith(".ttl")) continue;
            try {
              store.load(fs.readFileSync(path.join(dir, file), "utf-8"), {
                format: "text/turtle",
              });
            } catch (err) {
              syntaxErrors.push({
                code: "TTL_SYNTAX",
                message: `${file}: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
        }
        const v = validate(store);
        return {
          errors: syntaxErrors.concat(
            v.errors.map((e) => ({ code: e.code, message: e.message })),
          ),
          warnings: v.warnings.map((w) => ({ code: w.code, message: w.message })),
        };
      },
      reload: () => {
        try {
          state = loadGraph();
        } catch (err) {
          // Re-throw with clear message — the sync tool catches it
          if (err instanceof ValidationError) {
            throw err;
          }
          throw new Error(`Failed to load ontology sources: ${err instanceof Error ? err.message : String(err)}`);
        }
        return {
          triples: state.store.size,
          sources: [...state.sources.values()].map((s) => ({
            filePath: s.filePath,
            tripleCount: s.tripleCount,
          })),
          validation: state.validation ? {
            errors: state.validation.errors.length,
            warnings: state.validation.warnings.map((w) => w.message),
            infos: state.validation.infos.map((i) => i.message),
          } : undefined,
        };
      },
      dumpGraph: () => {
        const g = checkAndReload();
        // Turtle only works for graphs without named graphs; our model
        // uses a single default graph, so turtle is safe. Fall back to
        // n-quads if Oxigraph rejects it.
        try {
          return { content: g.store.dump({ format: "text/turtle" }), format: "turtle" as const };
        } catch {
          return { content: g.store.dump({ format: "application/n-quads" }), format: "nquads" as const };
        }
      },
    });

    // History table. Created on every activation because a tenant
    // database may predate this feature; IF NOT EXISTS keeps it cheap.
    try {
      ensureRunTable(ctx.db);
    } catch (err) {
      ctx.log.warn(
        `ontology-erp: could not create run history table: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    ctx.log.info(
      `ontology-erp activated (tenant=${tenantId})`,
    );

    /**
     * Whether the agent may run business actions in this tenant.
     *
     * Read from the plugin config each call so toggling it in settings
     * takes effect without a restart.
     */
    const isAgentActionsAllowed = (): boolean => {
      try {
        const cfg = (ctx.pluginConfig ?? {}) as {
          allowAgentActions?: boolean;
        };
        return cfg.allowAgentActions === true;
      } catch {
        return false;
      }
    };

    const invokeActionTool = createOntologyInvokeActionTool({
      run: async (input, ctxTool) => {
        const receipt = await runAction({
          selectAll,
          invokeTool: getToolInvoke(),
          actionIri: input.actionIri,
          inputs: input.inputs,
          inputIri: input.inputIri,
          params: input.params,
        });

        // The panel records its own runs; the agent path needs the same.
        // Attribution is the tool caller's user id, so "mine" is honest
        // for runs started from a conversation.
        const toolUserId = ctxTool?.userId;
        if (toolUserId) {
          try {
            const stored = recordRun(ctx.db, {
              tenantId,
              userId: toolUserId,
              actionIri: input.actionIri,
              workflowIri: receipt.workflow ? String(receipt.workflow) : undefined,
              workflowLabel: receipt.workflowLabel
                ? String(receipt.workflowLabel)
                : undefined,
              inputs: input.inputs,
              params: input.params,
              steps: (receipt.steps ?? []) as StepRecord[],
              status: receipt.status === "completed" ? "completed" : "failed",
              executed: Number(receipt.executed ?? 0),
              failed: Number(receipt.failed ?? 0),
              errorMessage:
                receipt.status === "completed"
                  ? undefined
                  : ((receipt.steps as StepRecord[] | undefined) ?? [])
                      .filter((st) => st.status === "failed" || st.status === "missing-input")
                      .map((st) => st.detail)
                      .filter(Boolean)
                      .join("; ") || "workflow did not complete",
            });
            return { ...receipt, runId: stored.id };
          } catch (err) {
            ctx.log.warn(
              `ontology-erp: could not record agent action run: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        return receipt;
      },
      // A business action writes data, so the tool is gated by a
      // per-tenant switch that defaults to closed. The agent surface has
      // no interactive confirmation yet; until it does, enabling
      // `allowAgentActions` is itself the user's consent, expressed once
      // in settings rather than per call.
      isConfirmed: () => isAgentActionsAllowed(),
    });

    const runHistoryTool = createOntologyRunHistoryTool({
      list: (opts) => {
        const actionIri = opts.actionIri;
        const userId = opts.mineOnly ? opts.userId : undefined;
        return {
          runs: listRuns(ctx.db, {
            tenantId,
            actionIri,
            userId,
            status: opts.status,
            limit: opts.limit,
            offset: opts.offset,
          }),
          total: countRuns(ctx.db, {
            tenantId,
            actionIri,
            userId,
            status: opts.status,
          }),
        };
      },
    });

    const lintTool = createOntologyLintTool({
      resolveDraftDir: (userId?: string) =>
        userId
          ? path.join(ctx.workspaceDir, "users", userId, "ontology-erp")
          : undefined,
      lint: (dir: string) => lintDraftDir(dir),
    });

    return {
      routes,
      tools: {
        OntologyQueryTool: queryTool,
        OntologyLintTool: lintTool,
        OntologyInvokeActionTool: invokeActionTool,
        OntologyRunHistoryTool: runHistoryTool,
        OntologyFetchInstancesTool: fetchInstancesTool,
        OntologyUpdateFromWorkspaceTool: syncTools.ontology_update_from_workspace,
        OntologyResetWorkspaceTool: syncTools.ontology_reset_workspace,
        OntologyPublishTool: syncTools.ontology_publish,
      },
    };
  },
};

export default plugin;
