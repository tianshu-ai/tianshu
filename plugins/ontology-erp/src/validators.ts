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
/** Workflow vocabulary. Note this is `workflow#`, not `wf#` — the `wf:`
 *  prefix in a user's TTL binds here, while condition bindings use
 *  BINDING_NS above. Both exist and both are load-bearing. */
const WORKFLOW_NS = "http://tianshu.local/workflow#";

/**
 * Classes that stand for "any class" rather than naming one.
 *
 * A property may declare `rdfs:range owl:Class` — erp:operatesOn and
 * erp:produces both do, meaning "this points at some class". Treating
 * that as an undefined reference failed the whole graph load.
 */
/**
 * Match a name to a class the way the panel does: namespace, underscores
 * and a trailing `id` are noise, so erp:Product and productId meet at
 * "product".
 */
function normalizeRefName(raw: string): string {
  return raw
    .split(/[#/:]/)
    .pop()!
    .toLowerCase()
    .replace(/_/g, "")
    .replace(/id$/, "");
}

/** Field names declared for an array parameter's rows. */
function itemFieldNames(schema?: string, description?: string): string[] {
  if (schema) {
    try {
      const parsed = JSON.parse(schema);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0] && typeof parsed[0] === "object") {
        return Object.keys(parsed[0] as Record<string, unknown>);
      }
    } catch {
      // fall through to the description
    }
  }
  if (!description) return [];
  const m = description.match(/\{[^{}]*\}/);
  if (!m) return [];
  try {
    const sample = JSON.parse(m[0].replace(/\\"/g, '"'));
    return Object.keys(sample);
  } catch {
    return [];
  }
}

/**
 * The type a parameter will carry at substitution time.
 *
 * Only the distinction lint needs is made: a structured value (array or
 * object) breaks quoted placeholders, a scalar does not. Mirrors the
 * panel's inference so the two never disagree.
 */
function inferParamType(name: string, declared?: string): string {
  if (declared) {
    const tail = declared.includes("#") || declared.includes("/")
      ? declared.split(/[#/]/).pop() || declared
      : declared;
    const t = tail.toLowerCase();
    if (t === "array" || t === "json") return "json-array";
    if (t === "object") return "json-object";
    if (["string", "integer", "int", "number", "decimal", "float", "double", "boolean", "bool", "date", "datetime"].includes(t)) {
      return "scalar";
    }
  }
  const n = name.toLowerCase();
  if (n === "items" || n.endsWith("items")) return "json-array";
  return "scalar";
}

const META_CLASSES = new Set([
  "http://www.w3.org/2002/07/owl#Class",
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#Class",
  "http://www.w3.org/2000/01/rdf-schema#Class",
  "http://www.w3.org/2002/07/owl#Thing",
  "http://www.w3.org/2000/01/rdf-schema#Resource",
  "http://www.w3.org/2000/01/rdf-schema#Literal",
]);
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

  // ── Pass 3b-ii: every action must be executable ──
  //
  // Pass 3b validates the bindings that exist. It says nothing about an
  // action that has none, and that is the more common failure: the model
  // declares CreateSalesOrder with inputs, outputs and a step, publishes
  // cleanly, and the panel only discovers the gap when Execute reports
  // "No operation binding found for this action".
  //
  // An action needs an erp:OperationBinding with erp:bindsOperation
  // <action> and erp:executedByWorkflow <workflow>. Anything less is not
  // executable.
  const declaredActions = rowsOf(
    store,
    `PREFIX erp: <${ERP_NS}>
     PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
     PREFIX owl: <http://www.w3.org/2002/07/owl#>
     PREFIX upper: <http://tianshu.local/upper#>
     SELECT ?a WHERE {
       ?a a owl:Class ;
          rdfs:subClassOf* upper:BusinessAction .
       # Only an action that declares an implementation is expected to
       # run. An abstract grouping — erp:Operation in older models — has
       # no hasMethod and is never executed directly.
       ?a erp:hasMethod ?m .
       FILTER(!STRSTARTS(STR(?a), "http://tianshu.local/upper#"))
     }`,
  );
  // A class that other actions inherit from is a grouping, not an action
  // in its own right — erp:Operation is the abstract root and is never
  // meant to be executed directly.
  const abstractActions = new Set(
    rowsOf(
      store,
      `PREFIX owl: <http://www.w3.org/2002/07/owl#>
       PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
       SELECT DISTINCT ?parent WHERE {
         ?child rdfs:subClassOf ?parent .
         ?parent a owl:Class .
         FILTER(?child != ?parent)
       }`,
    ).map((r) => r.parent),
  );

  const executableActions = new Set(
    rowsOf(
      store,
      `PREFIX erp: <${ERP_NS}>
       SELECT ?a ?wf WHERE {
         ?b a erp:OperationBinding ;
            erp:bindsOperation ?a ;
            erp:executedByWorkflow ?wf .
       }`,
    )
      .filter((r) => r.a && r.wf)
      .map((r) => r.a),
  );
  for (const row of declaredActions) {
    if (!row.a) continue;
    if (abstractActions.has(row.a)) continue;
    if (!executableActions.has(row.a)) {
      errors.push({
        severity: "error",
        code: "ACTION_NOT_EXECUTABLE",
        message:
          `${shortIri(row.a)} is a business action with no executable binding. ` +
          `Add an erp:OperationBinding with erp:bindsOperation <${shortIri(row.a)}> ` +
          `and erp:executedByWorkflow <a wf:Workflow>; without it Execute fails ` +
          `with "No operation binding found".`,
        iri: row.a,
      });
    }
  }

  // ── Pass 3c: Action parameters must not leak into datatype domains ──
  //
  // An action takes parameters; the record it produces carries fields.
  // When a property lists both (rdfs:domain erp:SomeAction AND
  // rdfs:domain erp:TheRecord), the model is saying the action has a
  // quantity, which it does not — the line item does. Parameters belong
  // in step:hasParamBinding, not in a second rdfs:domain.
  const actionClasses = new Set(
    rowsOf(
      store,
      `PREFIX erp: <${ERP_NS}>
       PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
       PREFIX upper: <http://tianshu.local/upper#>
       SELECT ?c WHERE {
         ?c rdfs:subClassOf* upper:BusinessAction .
         FILTER(!STRSTARTS(STR(?c), "http://tianshu.local/upper#"))
       }`,
    ).map((r) => r.c),
  );

  const propertyDomains = rowsOf(
    store,
    `PREFIX erp: <${ERP_NS}>
     PREFIX owl: <http://www.w3.org/2002/07/owl#>
     PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
     SELECT ?p ?d ?isData WHERE {
       { ?p a owl:DatatypeProperty . BIND(true AS ?isData) }
       UNION { ?p a owl:ObjectProperty . BIND(false AS ?isData) }
       ?p rdfs:domain ?d
     }`,
  );
  const domainsByProperty = new Map<string, string[]>();
  const isDataProperty = new Map<string, boolean>();
  for (const row of propertyDomains) {
    if (!row.p || !row.d) continue;
    // Only datatype properties are "parameters". An object property on an
    // action is a relation, which pass 3e reports separately.
    if (row.isData !== "true") continue;
    const list = domainsByProperty.get(row.p) ?? [];
    list.push(row.d);
    domainsByProperty.set(row.p, list);
    isDataProperty.set(row.p, true);
  }
  for (const [propIri, domains] of domainsByProperty) {
    const actionDomains = domains.filter((d) => actionClasses.has(d));
    if (actionDomains.length === 0) continue;
    errors.push({
      severity: "error",
      code: "ACTION_PARAM_AS_PROPERTY",
      message:
        `${shortIri(propIri)} declares ${actionDomains.map(shortIri).join(", ")} as a domain. ` +
        `An action's parameters belong in step:hasParamBinding, not on a datatype property — ` +
        `remove the action domain and keep the record class.`,
      iri: propIri,
    });
  }

  // ── Pass 3d: An action step that writes must say what it writes ──
  //
  // ds_execute / ds_query with no invokeArgs (and no dsQuery) is
  // unimplementable: the runtime has a tool name and nothing to run.
  const stepRows = rowsOf(
    store,
    `PREFIX erp: <${ERP_NS}>
     PREFIX step: <http://tianshu.local/step#>
     PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
     SELECT ?s ?tool ?args ?query ?endpoint WHERE {
       ?s a step:ApiStep .
       OPTIONAL { ?s step:invokeTool ?tool }
       OPTIONAL { ?s step:invokeArgs ?args }
       OPTIONAL { ?s step:dsQuery ?query }
       OPTIONAL { ?s step:apiEndpoint ?endpoint }
     }`,
  );
  for (const row of stepRows) {
    if (!row.s) continue;
    const hasBody =
      (row.args && row.args.trim().length > 0) ||
      (row.query && row.query.trim().length > 0) ||
      (row.endpoint && row.endpoint.trim().length > 0);
    if (!hasBody) {
      errors.push({
        severity: "error",
        code: "STEP_NO_BODY",
        message:
          `Step ${shortIri(row.s)}${row.tool ? ` (${row.tool})` : ""} has no step:invokeArgs, ` +
          `step:dsQuery or step:apiEndpoint — nothing to execute.`,
        iri: row.s,
      });
    }
  }

  // ── Pass 3d-ii: Workflow steps can actually run ──
  //
  // A wf:WorkflowStep that names no implementation is a description, not
  // work: Execute walks the chain, finds nothing to call, and reports
  // "declarative only". That is a legitimate intermediate state, but a
  // warning is the only thing that surfaces it before someone clicks
  // Execute expecting an order to be created.
  const wfSteps = rowsOf(
    store,
    `PREFIX wf: <${WORKFLOW_NS}>
     PREFIX step: <http://tianshu.local/step#>
     PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
     SELECT ?s ?tool ?args WHERE {
       ?s a wf:WorkflowStep .
       OPTIONAL { ?s step:invokeTool ?tool }
       OPTIONAL { ?s step:invokeArgs ?args }
     }`,
  );
  for (const row of wfSteps) {
    if (!row.s) continue;
    if (!row.tool) {
      warnings.push({
        severity: "warning",
        code: "STEP_NOT_EXECUTABLE",
        message:
          `${shortIri(row.s)} has no step:invokeTool — Execute will report it as ` +
          `declarative only. Add step:invokeTool + step:invokeArgs to run it.`,
        iri: row.s,
      });
      continue;
    }
    if (!row.args || row.args.trim() === "") {
      errors.push({
        severity: "error",
        code: "STEP_NO_ARGS",
        message:
          `${shortIri(row.s)} declares step:invokeTool "${row.tool}" but no ` +
          `step:invokeArgs — the tool would be called with nothing.`,
        iri: row.s,
      });
      continue;
    }
    // The template must survive {{substitution}} and still be JSON, or
    // the run fails before the tool is ever called.
    const stripped = row.args.replace(/\{\{[^}]*\}\}/g, "0");
    try {
      JSON.parse(stripped);
    } catch (err) {
      errors.push({
        severity: "error",
        code: "STEP_ARGS_NOT_JSON",
        message:
          `${shortIri(row.s)} step:invokeArgs is not JSON once placeholders are ` +
          `filled: ${err instanceof Error ? err.message : String(err)}`,
        iri: row.s,
      });
    }
  }

  // ── Pass 3d-iii: Structured values must not be quoted placeholders ──
  //
  // {{items}} inside "...'{{items}}'..." is substituted as raw text. A
  // string or number survives that; an array or object does not, because
  // its own quotes close the surrounding JSON string early:
  //   {"query":"CALL sp('[{"productId": 1}]')"}   → parse error
  // STEP_ARGS_NOT_JSON cannot see this: it substitutes a plain token, so
  // the template parses fine and only the real run fails.
  //
  // The type is known when the parameter is declared with step:paramType,
  // or by the name heuristics the panel uses. Only flag a placeholder
  // that sits inside quotes — outside them it is a legitimate value.
  const paramTypes = new Map<string, string>();
  for (const row of rowsOf(
    store,
    `PREFIX step: <http://tianshu.local/step#>
     SELECT ?name ?type WHERE {
       ?pb step:paramName ?name .
       OPTIONAL { ?pb step:paramType ?type }
     }`,
  )) {
    if (!row.name) continue;
    const t = inferParamType(row.name, row.type);
    paramTypes.set(row.name.toLowerCase(), t);
  }

  for (const row of wfSteps) {
    if (!row.args) continue;
    // A placeholder sitting inside a quoted literal. The brackets in
    // '[{{items}}]' are common too, so anything short and non-quote may
    // sit between the quotes and the placeholder.
    const quoted = /["'][^"']{0,4}\{\{\s*([\w.]+)\s*\}\}[^"']{0,4}["']/g;
    let hit: RegExpExecArray | null;
    while ((hit = quoted.exec(row.args)) !== null) {
      const name = hit[1]!.toLowerCase();
      const type = paramTypes.get(name);
      if (type !== "json-array" && type !== "json-object") continue;
      warnings.push({
        severity: "warning",
        code: "STEP_STRUCTURED_IN_STRING",
        message:
          `${shortIri(row.s!)} step:invokeArgs wraps {{${hit[1]}}} in quotes, and ` +
          `${hit[1]} is ${type}. Substitution is plain text, so its quotes will ` +
          `close the surrounding JSON early. Put it in a "params" field outside ` +
          `the string: {"params":{"${hit[1]}":{{${hit[1]}}}}}`,
        iri: row.s!,
      });
      break; // one report per step is enough
    }
  }

  // ── Pass 3d-iv: An item's reference fields name a real business object ──
  //
  // A row editor is built from the shape declared on an array parameter,
  // and a field ending in `Id` is offered as a picker of whichever class
  // matches its name — productId → Product. If no such class exists the
  // picker has nothing to offer and the workflow inserts a bare number
  // into a foreign key. That is worth catching at lint time, where the
  // fix is cheap.
  const businessObjects = new Set(
    rowsOf(
      store,
      `PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
       PREFIX owl: <http://www.w3.org/2002/07/owl#>
       PREFIX upper: <http://tianshu.local/upper#>
       SELECT ?c WHERE {
         ?c a owl:Class ;
            rdfs:subClassOf* upper:BusinessObject .
         FILTER(!STRSTARTS(STR(?c), "http://tianshu.local/upper#"))
       }`,
    )
      .map((r) => r.c)
      .filter((c): c is string => typeof c === "string"),
  );
  const objectByRefName = new Map<string, string>();
  for (const c of businessObjects) {
    objectByRefName.set(normalizeRefName(c), c);
  }

  // Shapes come from step:paramItemSchema, or from the example object
  // embedded in the description — the same two sources the panel uses, so
  // lint and the picker cannot disagree about which fields exist.
  const itemShapes = rowsOf(
    store,
    `PREFIX step: <http://tianshu.local/step#>
     SELECT ?name ?schema ?desc ?refClass WHERE {
       ?pb step:paramName ?name .
       OPTIONAL { ?pb step:paramItemSchema ?schema }
       OPTIONAL { ?pb step:paramDescription ?desc }
       OPTIONAL { ?pb step:paramItemRefClass ?refClass }
     }`,
  );
  const reportedRefs = new Set<string>();
  for (const row of itemShapes) {
    if (!row.name) continue;
    // A declared reference class makes the target explicit; check it is a
    // real business object, then stop inferring from field names.
    if (row.refClass) {
      if (!businessObjects.has(row.refClass) && !META_CLASSES.has(row.refClass)) {
        errors.push({
          severity: "error",
          code: "ITEM_REF_CLASS_UNDEFINED",
          message:
            `${row.name} step:paramItemRefClass ${shortIri(row.refClass)} is not a ` +
            `business object in this graph. Define it under upper:BusinessObject.`,
          iri: row.refClass,
        });
      }
      continue;
    }

    const fields = itemFieldNames(row.schema, row.desc);
    for (const field of fields) {
      // Only id-shaped fields point at another object; `quantity` does not.
      if (!/id$/i.test(field)) continue;
      const refName = normalizeRefName(field);
      if (!refName) continue;
      if (objectByRefName.has(refName)) continue;
      const key = `${row.name}.${field}`;
      if (reportedRefs.has(key)) continue;
      reportedRefs.add(key);
      warnings.push({
        severity: "warning",
        code: "ITEM_ID_WITHOUT_OBJECT",
        message:
          `${row.name}[] has a field "${field}", but no business object matches ` +
          `"${refName}". Line items would carry a bare id with nothing behind it. ` +
          `Add a class such as erp:${refName.charAt(0).toUpperCase() + refName.slice(1)} ` +
          `under upper:BusinessObject, or rename the field.`,
      });
    }
  }

  // ── Pass 3d-v: One class, two ways to supply it ──
  //
  // Receive Payment takes Customer and SalesOrder as inputs, and its
  // orders[] rows each carry an orderId pointing at SalesOrder. The panel
  // then offers a SalesOrder picker AND a row editor for the same class:
  // pick one order above, describe several below, and nothing says which
  // wins. The array is the richer statement, so the single input is the
  // one to drop.
  const actionInputs = rowsOf(
    store,
    `PREFIX erp: <${ERP_NS}>
     PREFIX step: <http://tianshu.local/step#>
     PREFIX upper: <http://tianshu.local/upper#>
     SELECT ?action ?inputClass ?paramName ?refClass WHERE {
       ?action erp:hasMethod ?method .
       ?method step:hasParamBinding ?pb .
       ?pb step:paramName ?paramName .
       ?action upper:hasInput ?inputClass .
       OPTIONAL { ?pb step:paramItemRefClass ?refClass }
     }`,
  );
  const duplicateInput = new Set<string>();
  for (const row of actionInputs) {
    if (!row.action || !row.inputClass || !row.paramName) continue;
    // Either the parameter declares the class outright, or its rows name
    // id fields the class would match.
    const candidates = new Set<string>();
    if (row.refClass) candidates.add(row.refClass);
    const shape = itemShapes.filter((r) => r.name === row.paramName);
    for (const sh of shape) {
      if (sh.refClass) candidates.add(sh.refClass);
      for (const field of itemFieldNames(sh.schema, sh.desc)) {
        if (!/id$/i.test(field)) continue;
        const hit = objectByRefName.get(normalizeRefName(field));
        if (hit) candidates.add(hit);
      }
    }
    if (!candidates.has(row.inputClass)) continue;
    const key = `${row.action}|${row.inputClass}`;
    if (duplicateInput.has(key)) continue;
    duplicateInput.add(key);
    warnings.push({
      severity: "warning",
      code: "INPUT_AND_ARRAY_BOTH_SUPPLY",
      message:
        `${shortIri(row.action)} declares ${shortIri(row.inputClass)} as upper:hasInput, ` +
        `and its "${row.paramName}" array already references the same class. ` +
        `The panel shows both a picker and rows for one thing — drop the ` +
        `upper:hasInput entry and let the rows carry it.`,
      iri: row.action,
    });
  }

  // ── Pass 3e: An action's relations use the upper vocabulary ──
  //
  // erp:actionCreatesOrder duplicates upper:hasOutput. The panel only
  // reads the upper terms, so a model that invents its own relations
  // sees them silently ignored.
  const duplicateActionRelations = rowsOf(
    store,
    `PREFIX erp: <${ERP_NS}>
     PREFIX owl: <http://www.w3.org/2002/07/owl#>
     PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
     PREFIX upper: <http://tianshu.local/upper#>
     SELECT ?p WHERE {
       { ?p a owl:ObjectProperty } UNION { ?p a owl:DatatypeProperty }
       ?p rdfs:domain ?d .
       ?d rdfs:subClassOf* upper:BusinessAction .
       FILTER(?p != upper:hasInput && ?p != upper:hasOutput)
       FILTER(!STRSTARTS(STR(?p), "http://tianshu.local/upper#"))
     }`,
  );
  const seenRel = new Set<string>();
  for (const row of duplicateActionRelations) {
    if (!row.p || seenRel.has(row.p)) continue;
    seenRel.add(row.p);
    warnings.push({
      severity: "warning",
      code: "ACTION_RELATION_DUPLICATE",
      message:
        `${shortIri(row.p)} is a relation on a business action. ` +
        `Actions use upper:hasInput / upper:hasOutput; the schema panel ignores other relations.`,
      iri: row.p,
    });
  }

  // ── Pass 3f: Cross-file integrity ──
  //
  // The draft is several files that only make sense together: schema
  // declares classes and properties, capabilities declares the steps,
  // workflows chains them. A reference that points at something no file
  // defines parses fine and then renders as a hole in the panel.
  const definedClasses = new Set<string>();
  for (const row of rowsOf(
    store,
    `PREFIX owl: <http://www.w3.org/2002/07/owl#>
     SELECT ?c WHERE { ?c a owl:Class }`,
  )) {
    if (row.c) definedClasses.add(row.c);
  }

  // Dangling domain / range
  for (const row of rowsOf(
    store,
    `PREFIX owl: <http://www.w3.org/2002/07/owl#>
     PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
     SELECT ?p ?d ?r WHERE {
       { ?p a owl:ObjectProperty } UNION { ?p a owl:DatatypeProperty }
       OPTIONAL { ?p rdfs:domain ?d }
       OPTIONAL { ?p rdfs:range ?r }
     }`,
  )) {
    if (!row.p) continue;
    for (const [slot, iri] of [["domain", row.d], ["range", row.r]] as const) {
      // Datatype ranges (xsd:*) are not classes.
      if (!iri || iri.startsWith("http://www.w3.org/2001/XMLSchema#")) continue;
      // owl:Class / rdfs:Class used as a range is a deliberate
      // meta-statement: "any class". erp:operatesOn rdfs:range owl:Class
      // says the property points at some class, not at a specific one.
      if (META_CLASSES.has(iri)) continue;
      if (!definedClasses.has(iri)) {
        errors.push({
          severity: "error",
          code: "DANGLING_" + slot.toUpperCase(),
          message:
            `${shortIri(row.p)} declares ${slot} ${shortIri(iri)}, ` +
            `which no file defines as an owl:Class.`,
          iri: row.p,
        });
      }
    }
  }

  // Dangling upper:hasInput / upper:hasOutput targets
  for (const row of rowsOf(
    store,
    `PREFIX upper: <http://tianshu.local/upper#>
     SELECT ?a ?rel ?target WHERE {
       { ?a upper:hasInput ?target . BIND("hasInput" AS ?rel) }
       UNION { ?a upper:hasOutput ?target . BIND("hasOutput" AS ?rel) }
     }`,
  )) {
    if (!row.target || !row.a) continue;
    if (META_CLASSES.has(row.target)) continue;
    if (!definedClasses.has(row.target)) {
      errors.push({
        severity: "error",
        code: "DANGLING_ACTION_IO",
        message:
          `${shortIri(row.a)} names ${shortIri(row.target)} as ${row.rel}, ` +
          `but that class is not defined.`,
        iri: row.a,
      });
    }
  }

  // Workflow chain integrity: every nextStep / hasFirstStep must resolve,
  // and a step reachable from the first step should not be orphaned.
  // Each relation is queried on its own. A shared pattern with ?step in
  // both union branches would be fine, but keeping them separate makes
  // the BIND produce the label the message needs without a join that
  // could drop rows.
  type StepTarget = { owner?: string; step?: string; rel: string };
  const stepTargets: StepTarget[] = [
    ...rowsOf(
      store,
      `PREFIX wf: <${WORKFLOW_NS}>
       SELECT ?owner ?step WHERE { ?owner wf:hasFirstStep ?step }`,
    ).map((r): StepTarget => ({ owner: r.owner, step: r.step, rel: "hasFirstStep" })),
    ...rowsOf(
      store,
      `PREFIX wf: <${WORKFLOW_NS}>
       SELECT ?owner ?step WHERE { ?owner wf:nextStep ?step }`,
    ).map((r): StepTarget => ({ owner: r.owner, step: r.step, rel: "nextStep" })),
  ];
  const definedSteps = new Set<string>();
  for (const row of rowsOf(
    store,
    `PREFIX wf: <${WORKFLOW_NS}>
     SELECT ?s WHERE { ?s a wf:WorkflowStep }`,
  )) {
    if (row.s) definedSteps.add(row.s);
  }
  const definedWorkflows = new Set<string>();
  for (const row of rowsOf(
    store,
    `PREFIX wf: <${WORKFLOW_NS}>
     SELECT ?w WHERE { ?w a wf:Workflow }`,
  )) {
    if (row.w) definedWorkflows.add(row.w);
  }
  for (const row of stepTargets) {
    if (!row.step || !row.owner) continue;
    if (!definedSteps.has(row.step)) {
      errors.push({
        severity: "error",
        code: "DANGLING_STEP",
        message:
          `${shortIri(row.owner)} ${row.rel} ${shortIri(row.step)}, ` +
          `which is not declared a wf:WorkflowStep.`,
        iri: row.owner,
      });
    }
    // hasFirstStep must hang off a declared workflow.
    if (row.rel === "hasFirstStep" && row.owner && !definedWorkflows.has(row.owner)) {
      errors.push({
        severity: "error",
        code: "STEP_OWNER_NOT_WORKFLOW",
        message:
          `${shortIri(row.owner)} declares wf:hasFirstStep but is not a wf:Workflow.`,
        iri: row.owner,
      });
    }
  }

  // A workflow step that consumes or produces an undefined class.
  for (const row of rowsOf(
    store,
    `PREFIX wf: <${WORKFLOW_NS}>
     SELECT ?s ?rel ?c WHERE {
       { ?s wf:consumesClass ?c . BIND("consumesClass" AS ?rel) }
       UNION { ?s wf:producesClass ?c . BIND("producesClass" AS ?rel) }
     }`,
  )) {
    if (!row.c || !row.s) continue;
    if (META_CLASSES.has(row.c)) continue;
    if (!definedClasses.has(row.c)) {
      errors.push({
        severity: "error",
        code: "DANGLING_STEP_CLASS",
        message:
          `${shortIri(row.s)} ${row.rel} ${shortIri(row.c)}, ` +
          `which no file defines as an owl:Class.`,
        iri: row.s,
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

/**
 * Run a SELECT and return rows as plain { name: value } maps.
 *
 * Every query below needs the same unwrapping dance (oxigraph rows are
 * iterables of [term, term] pairs), and repeating it inline made the
 * collectors hard to read.
 */
function rowsOf(store: Store, query: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  for (const row of store.query(query) as Iterable<unknown>) {
    if (!row || typeof row !== "object" || !(Symbol.iterator in row)) continue;
    const rowObj: Record<string, string> = {};
    for (const [k, v] of row as Iterable<[unknown, { value?: string }]>) {
      const name =
        typeof k === "string"
          ? k
          : k && typeof k === "object" && "value" in k
            ? (k as { value?: string }).value
            : null;
      if (name && v && typeof v === "object" && typeof v.value === "string") {
        rowObj[name] = v.value;
      }
    }
    out.push(rowObj);
  }
  return out;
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
