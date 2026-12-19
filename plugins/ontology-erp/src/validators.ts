/**
 * Ontology ERP validation rules.
 *
 * Runs after TTL parsing, before graph commit.
 * Errors block loading; warnings/infos are reported but don't block.
 */

import type { Store } from "oxigraph";

export interface ValidationIssue {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  iri?: string;
}

export interface ValidationResult {
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  infos: ValidationIssue[];
}

const BINDING_NS = "http://tianshu.local/wf#";
const ERP_NS = "http://tianshu.local/erp#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";

const VALID_OPERATORS = new Set([
  `${BINDING_NS}lt`,
  `${BINDING_NS}gt`,
  `${BINDING_NS}eq`,
  `${BINDING_NS}neq`,
]);

/** Run all validation passes against the combined graph. */
export function validate(store: Store): ValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const infos: ValidationIssue[] = [];

  // Collect bindings and their references
  const bindings = collectBindings(store);
  const schemaClasses = collectClasses(store);
  const schemaProperties = collectProperties(store);

  // ── Pass 1: Binding integrity ──
  for (const b of bindings) {
    // Check conditionClass exists in schema
    if (b.conditionClass && !schemaClasses.has(b.conditionClass)) {
      errors.push({
        severity: "error",
        code: "UNDEFINED_CLASS",
        message: `Binding ${b.iri} references undefined class ${shortIri(b.conditionClass)}`,
        iri: b.iri,
      });
    }

    // Check conditionPredicate exists in schema
    if (b.conditionPredicate && !schemaProperties.has(b.conditionPredicate)) {
      errors.push({
        severity: "error",
        code: "UNDEFINED_PROPERTY",
        message: `Binding ${b.iri} references undefined property ${shortIri(b.conditionPredicate)}`,
        iri: b.iri,
      });
    }

    // Check operator is valid
    if (b.operator && !VALID_OPERATORS.has(b.operator)) {
      errors.push({
        severity: "error",
        code: "INVALID_OPERATOR",
        message: `Binding ${b.iri} has invalid operator ${shortIri(b.operator)}`,
        iri: b.iri,
      });
    }

    // Check threshold type matches predicate range
    if (b.threshold !== undefined && b.thresholdType !== undefined) {
      const rangeMismatch = checkTypeMatch(b.predicateRange, b.thresholdType);
      if (rangeMismatch) {
        warnings.push({
          severity: "warning",
          code: "TYPE_MISMATCH",
          message: `Binding ${b.iri}: threshold '${b.threshold}' may not match property range`,
          iri: b.iri,
        });
      }
    }

    // Check required fields
    if (!b.conditionClass) {
      errors.push({
        severity: "error",
        code: "MISSING_CLASS",
        message: `Binding ${b.iri} missing wf:conditionClass`,
        iri: b.iri,
      });
    }
    if (!b.triggerWorkflow) {
      errors.push({
        severity: "error",
        code: "MISSING_WORKFLOW",
        message: `Binding ${b.iri} missing wf:triggerWorkflow`,
        iri: b.iri,
      });
    }
  }

  // ── Pass 2: Duplicate detection ──
  const seen = new Map<string, string>();
  for (const b of bindings) {
    const key = `${b.conditionClass}|${b.conditionPredicate}|${b.operator}`;
    if (seen.has(key)) {
      warnings.push({
        severity: "warning",
        code: "DUPLICATE_BINDING",
        message: `Binding ${b.iri} duplicates condition of ${seen.get(key)} (same class+predicate+operator)`,
        iri: b.iri,
      });
    } else {
      seen.set(key, b.iri);
    }
  }

  // ── Pass 3: Method-on-class integrity (erp:hasMethod -> step:ApiStep) ──
  const methodChecks = collectMethodBindings(store);
  for (const m of methodChecks) {
    // The method IRI must be typed step:ApiStep
    if (!m.isApiStep) {
      errors.push({
        severity: "error",
        code: "METHOD_NOT_APISTEP",
        message: `Class ${shortIri(m.classIri)} erp:hasMethod points to ${shortIri(m.methodIri)} which is not a step:ApiStep`,
        iri: m.classIri,
      });
      continue;
    }
    // A dsSource step must have either dsQuery or apiEndpoint to be callable
    if (m.dsSource && !m.dsQuery && !m.apiEndpoint) {
      errors.push({
        severity: "error",
        code: "DS_STEP_UNCALLABLE",
        message: `Step ${shortIri(m.methodIri)} declares step:dsSource "${m.dsSource}" but has neither step:dsQuery nor step:apiEndpoint`,
        iri: m.methodIri,
      });
    }
    // dsQuery must look like an HTTP method+path for REST sources
    if (m.dsQuery && !/^(GET|POST|PUT|PATCH|DELETE)\s+\//i.test(m.dsQuery.trim())) {
      warnings.push({
        severity: "warning",
        code: "DS_QUERY_FORMAT",
        message: `Step ${shortIri(m.methodIri)} dsQuery "${m.dsQuery}" does not look like "METHOD /path" — REST driver may reject it`,
        iri: m.methodIri,
      });
    }
  }

  // ── Pass 3b: Operation binding integrity ──
  // erp:bindsOperation must target an instance of erp:Operation
  const opBindings = collectOperationBindings(store);
  const operationInstances = collectOperationInstances(store);
  for (const ob of opBindings) {
    if (ob.targetOp && !operationInstances.has(ob.targetOp)) {
      errors.push({
        severity: "error",
        code: "BIND_non_OPERATION",
        message: `Binding ${shortIri(ob.iri)} binds to ${shortIri(ob.targetOp)} which is not an erp:Operation`,
        iri: ob.iri,
      });
    }
    if (!ob.targetOp) {
      errors.push({
        severity: "error",
        code: "BIND_missing_operation",
        message: `Binding ${shortIri(ob.iri)} has no erp:bindsOperation target`,
        iri: ob.iri,
      });
    }
  }

  // ── Pass 4: Coverage report (info only) ──
  const boundClasses = new Set(bindings.map((b) => b.conditionClass).filter(Boolean));
  const boundPredicates = new Set(bindings.map((b) => b.conditionPredicate).filter(Boolean));

  for (const cls of schemaClasses) {
    if (!boundClasses.has(cls)) {
      infos.push({
        severity: "info",
        code: "UNCOVERED_CLASS",
        message: `Class ${shortIri(cls)} has no workflow bindings`,
      });
    }
  }

  for (const prop of schemaProperties) {
    if (!boundPredicates.has(prop)) {
      infos.push({
        severity: "info",
        code: "UNCOVERED_PROPERTY",
        message: `Property ${shortIri(prop)} is not used in any binding condition`,
      });
    }
  }

  return { errors, warnings, infos };
}

// ── Helpers ──

interface BindingData {
  iri: string;
  conditionClass?: string;
  conditionPredicate?: string;
  operator?: string;
  threshold?: string | number;
  thresholdType?: string;
  predicateRange?: string;
  triggerWorkflow?: string;
}

function collectBindings(store: Store): BindingData[] {
  const results: BindingData[] = [];
  const query = `
    PREFIX wf: <${BINDING_NS}>
    SELECT ?binding ?condClass ?condProp ?op ?thresh ?pipeline WHERE {
      ?binding a wf:Binding .
      OPTIONAL { ?binding wf:conditionClass ?condClass }
      OPTIONAL { ?binding wf:conditionPredicate ?condProp }
      OPTIONAL { ?binding wf:operator ?op }
      OPTIONAL { ?binding wf:threshold ?thresh }
      OPTIONAL { ?binding wf:triggerWorkflow ?pipeline }
    }
  `;
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || Symbol.iterator in row === false) continue;
    const rowObj: Record<string, { value: string }> = {};
    for (const [k, v] of row as Iterable<[ unknown, { value: string } ]>) {
      // oxigraph returns Map rows: keys are variable-name strings, values are terms
      const name = typeof k === "string"
        ? k
        : (k && typeof k === "object" && "value" in k ? (k as { value?: string }).value : null);
      if (name) rowObj[name] = v;
    }
    results.push({
      iri: rowObj.binding?.value || "",
      conditionClass: rowObj.condClass?.value,
      conditionPredicate: rowObj.condProp?.value,
      operator: rowObj.op?.value,
      threshold: rowObj.thresh?.value,
      triggerWorkflow: rowObj.pipeline?.value,
    });
  }
  return results;
}

function collectClasses(store: Store): Set<string> {
  const classes = new Set<string>();
  const query = `
    PREFIX owl: <http://www.w3.org/2002/07/owl#>
    SELECT ?s WHERE { ?s a owl:Class }
  `;
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || Symbol.iterator in row === false) continue;
    for (const [, v] of row as Iterable<[unknown, { value: string }]>) classes.add(v.value);
  }
  return classes;
}

function collectProperties(store: Store): Set<string> {
  const props = new Set<string>();
  const query = `
    PREFIX owl: <http://www.w3.org/2002/07/owl#>
    SELECT ?s WHERE { { ?s a owl:ObjectProperty } UNION { ?s a owl:DatatypeProperty } }
  `;
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || Symbol.iterator in row === false) continue;
    for (const [, v] of row as Iterable<[unknown, { value: string }]>) props.add(v.value);
  }
  return props;
}

interface MethodBinding {
  classIri: string;
  methodIri: string;
  isApiStep: boolean;
  dsSource?: string;
  dsQuery?: string;
  apiEndpoint?: string;
}

function collectMethodBindings(store: Store): MethodBinding[] {
  const results: MethodBinding[] = [];
  const query = `
    PREFIX erp: <${ERP_NS}>
    PREFIX step: <http://tianshu.local/step#>
    PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
    SELECT ?cls ?method ?isApiStep ?dsSource ?dsQuery ?apiEndpoint WHERE {
      ?cls erp:hasMethod ?method .
      OPTIONAL { ?method rdf:type step:ApiStep . BIND(true AS ?isApiStep) }
      OPTIONAL { ?method step:dsSource ?dsSource }
      OPTIONAL { ?method step:dsQuery ?dsQuery }
      OPTIONAL { ?method step:apiEndpoint ?apiEndpoint }
    }
  `;
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || Symbol.iterator in row === false) continue;
    const rowObj: Record<string, { value: string }> = {};
    for (const [k, v] of row as Iterable<[unknown, { value: string }]>) {
      const name = typeof k === "string"
        ? k
        : (k && typeof k === "object" && "value" in k ? (k as { value?: string }).value : null);
      if (name) rowObj[name] = v;
    }
    results.push({
      classIri: rowObj.cls?.value || "",
      methodIri: rowObj.method?.value || "",
      isApiStep: rowObj.isApiStep?.value === "true",
      dsSource: rowObj.dsSource?.value,
      dsQuery: rowObj.dsQuery?.value,
      apiEndpoint: rowObj.apiEndpoint?.value,
    });
  }
  return results;
}

function checkTypeMatch(range: string | undefined, thresholdVal: string): boolean | null {
  if (!range) return null;
  const isNumeric = /^-?\d+(\.\d+)?$/.test(thresholdVal);
  if (range.includes("decimal") || range.includes("integer") || range.includes("float")) {
    return !isNumeric; // numeric range but non-numeric threshold → mismatch
  }
  if (range.includes("string")) {
    return isNumeric && thresholdVal.length > 20; // unlikely but possible
  }
  return null;
}

function shortIri(iri: string): string {
  return iri.split("#").pop() || iri.split("/").pop() || iri;
}

interface OperationBindingData {
  iri: string;
  targetOp?: string;
}

function collectOperationBindings(store: Store): OperationBindingData[] {
  const results: OperationBindingData[] = [];
  const query = `
    PREFIX erp: <http://tianshu.local/erp#>
    SELECT ?binding ?targetOp WHERE {
      ?binding a erp:OperationBinding .
      OPTIONAL { ?binding erp:bindsOperation ?targetOp }
    }
  `;
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || Symbol.iterator in row === false) continue;
    const rowObj: Record<string, { value: string }> = {};
    for (const [k, v] of row as Iterable<[unknown, { value: string }]>) {
      const name = typeof k === "string"
        ? k
        : (k && typeof k === "object" && "value" in k ? (k as { value?: string }).value : null);
      if (name) rowObj[name] = v;
    }
    results.push({
      iri: rowObj.binding?.value || "",
      targetOp: rowObj.targetOp?.value,
    });
  }
  return results;
}

function collectOperationInstances(store: Store): Set<string> {
  const ops = new Set<string>();
  const query = `
    PREFIX erp: <http://tianshu.local/erp#>
    SELECT ?s WHERE { ?s a erp:Operation }
  `;
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || Symbol.iterator in row === false) continue;
    for (const [, v] of row as Iterable<[unknown, { value: string }]>) {
      ops.add(v.value);
    }
  }
  return ops;
}
