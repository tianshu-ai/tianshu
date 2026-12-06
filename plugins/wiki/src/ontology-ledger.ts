// Running tally of what the ontology pass sees.
//
// The schema pass reads a long conversation in slices. Each slice sees only
// its own days, so a concept that appears in four different slices looks
// like four unrelated one-off mentions — which is why four proposals came
// back, each adding Agent and Model but naming a different relation.
//
// The fix is not a better prompt. It is a file: every slice records the
// kinds and relations it observed, the counts accumulate, and the final
// pass decides from the tallies rather than from whatever the last slice
// happened to mention. Counts are evidence; a summary is a recollection.

import fs from "node:fs";
import path from "node:path";

/** Below this, a kind is an anecdote.
 *
 * Three is the threshold the refinement rules already state, and it is the
 * same number here so the ledger and the prompt cannot disagree: a page, a
 * journal entry and a transcript mention are three sightings of one kind. */
export const MIN_INSTANCES = 3;

export interface KindTally {
  /** Proposed class id, e.g. "Agent". */
  kind: string;
  /** How many distinct instances were observed, across all slices. */
  instances: number;
  /** Short examples, capped — enough to judge, not to dump. */
  samples: string[];
  /** How many slices saw it. A kind in one slice is local; in five, it is
   *  structural. */
  slices: number;
}

export interface RelationTally {
  relation: string;
  from: string;
  to: string;
  count: number;
}

/** One knowledge-base document, as evidence about a domain rather than
 *  about an event.
 *
 * A document does not prove the user did anything; it proves they read and
 * kept something in a field. That is a weaker claim than a conversation,
 * which is why domain coverage adds weight to a kind but never creates one
 * on its own. */
export interface KnowledgeEvidence {
  /** Domain label the document belongs to, e.g. "SAP", "Ontology". */
  domain: string;
  /** Document shape: architecture | spec | research | guide | reference. */
  docType: string;
  /** Entities the document names (systems, standards, products). */
  entities: string[];
}

export interface DomainTally {
  domain: string;
  files: number;
  docTypes: Record<string, number>;
  entities: string[];
}

export interface OntologyLedger {
  /** Cursor position this ledger has been fed up to. */
  throughMs: number;
  kinds: Record<string, KindTally>;
  relations: Record<string, RelationTally>;
  /** Everything seen exactly once. Kept so a later slice can promote it
   *  without the user wondering where it went. */
  onceOnly: Record<string, number>;
  /** Knowledge-base coverage, keyed by domain. Kept apart from `kinds`
   *  because it answers a different question: not "what keeps happening"
   *  but "where does this user's reading pile up". */
  domains: Record<string, DomainTally>;
  updatedAt: string;
}

const EMPTY: OntologyLedger = {
  throughMs: 0,
  kinds: {},
  relations: {},
  onceOnly: {},
  domains: {},
  updatedAt: "",
};

function ledgerFile(home: string): string {
  return path.join(home, "wiki", ".wiki", "ontology-ledger.json");
}

export function readLedger(home: string): OntologyLedger {
  try {
    const raw = fs.readFileSync(ledgerFile(home), "utf8");
    const parsed = JSON.parse(raw) as Partial<OntologyLedger>;
    return {
      throughMs: typeof parsed.throughMs === "number" ? parsed.throughMs : 0,
      kinds: parsed.kinds ?? {},
      relations: parsed.relations ?? {},
      onceOnly: parsed.onceOnly ?? {},
      domains: parsed.domains ?? {},
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return { ...EMPTY, kinds: {}, relations: {}, onceOnly: {}, domains: {} };
  }
}

export function writeLedger(home: string, ledger: OntologyLedger): void {
  const file = ledgerFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function resetLedger(home: string): void {
  fs.rmSync(ledgerFile(home), { force: true });
}

/** What one slice of the timeline reported. */
export interface Observation {
  kind: string;
  /** Concrete things of this kind seen in the slice (people, projects,
   *  models — not the class name repeated). */
  instances: string[];
}

export interface SliceObservation {
  kinds: Observation[];
  relations: Array<{ relation: string; from: string; to: string }>;
  throughMs: number;
}

/**
 * Fold one slice into the ledger.
 *
 * Counts are the union of instance names, never a sum: the same project
 * named in six slices is one instance seen six times, and adding six would
 * let a chatty month manufacture a class on its own. `slices` records the
 * breadth instead, which is the signal that separates structure from noise.
 */
export function applyObservation(
  ledger: OntologyLedger,
  slice: SliceObservation,
): OntologyLedger {
  const kinds: Record<string, KindTally> = { ...ledger.kinds };
  const onceOnly: Record<string, number> = { ...ledger.onceOnly };

  for (const obs of slice.kinds) {
    const id = obs.kind.trim();
    if (!id) continue;
    const names = [...new Set(obs.instances.map((s) => s.trim()).filter(Boolean))];

    // Names seen exactly once are still worth storing: a later slice may
    // name the same thing again and promote it.
    if (names.length < MIN_INSTANCES) {
      for (const n of names) onceOnly[n] = (onceOnly[n] ?? 0) + 1;
    }

    const prev = kinds[id];
    if (!prev) {
      kinds[id] = {
        kind: id,
        instances: names.length,
        samples: names.slice(0, 5),
        slices: 1,
      };
      continue;
    }
    // Union, not sum.
    const merged = [...new Set([...prev.samples, ...names])];
    kinds[id] = {
      kind: id,
      instances: Math.max(prev.instances, merged.length),
      samples: merged.slice(0, 5),
      slices: prev.slices + 1,
    };
  }

  const relations: Record<string, RelationTally> = { ...ledger.relations };
  for (const r of slice.relations) {
    const key = `${r.relation}|${r.from}|${r.to}`;
    const prev = relations[key];
    relations[key] = {
      relation: r.relation,
      from: r.from,
      to: r.to,
      count: (prev?.count ?? 0) + 1,
    };
  }

  return {
    throughMs: Math.max(ledger.throughMs, slice.throughMs),
    kinds,
    relations,
    onceOnly,
    domains: ledger.domains,
    updatedAt: new Date().toISOString(),
  };
}

/** Kinds that cleared the threshold, strongest first. */
export function eligibleKinds(ledger: OntologyLedger): KindTally[] {
  return Object.values(ledger.kinds)
    .filter((k) => k.instances >= MIN_INSTANCES)
    .sort((a, b) => b.instances - a.instances || b.slices - a.slices);
}

/** The ledger as the message the final pass reads.
 *
 * Presented as a table of counts so the decision is arithmetic the reader
 * can check, not a paragraph it has to interpret. */
export function renderLedger(ledger: OntologyLedger): string {
  const eligible = eligibleKinds(ledger);
  const below = Object.values(ledger.kinds).filter((k) => k.instances < MIN_INSTANCES);
  const lines: string[] = [];

  lines.push(
    `OBSERVED ACROSS THE WHOLE TIMELINE (threshold: ${MIN_INSTANCES} distinct instances)`,
  );

  if (eligible.length === 0) {
    lines.push("  (nothing reached the threshold)");
  } else {
    lines.push("  Eligible — at or above the threshold:");
    for (const k of eligible) {
      const samples = k.samples.length ? ` — e.g. ${k.samples.join(", ")}` : "";
      lines.push(
        `    ${k.kind}: ${k.instances} instance(s) in ${k.slices} slice(s)${samples}`,
      );
    }
  }

  if (below.length > 0) {
    lines.push("  Below the threshold — do NOT add a class for these:");
    for (const k of below) {
      lines.push(`    ${k.kind}: ${k.instances} instance(s) in ${k.slices} slice(s)`);
    }
  }

  const rels = Object.values(ledger.relations).sort((a, b) => b.count - a.count);
  if (rels.length > 0) {
    lines.push("", "RELATIONS OBSERVED:");
    for (const r of rels.slice(0, 25)) {
      lines.push(`    ${r.relation}: ${r.from} → ${r.to} (${r.count}×)`);
    }
    if (rels.length > 25) lines.push(`    … and ${rels.length - 25} more`);
  }

  lines.push(
    "",
    "A kind on the eligible list has earned consideration, not automatically a class —",
    "it may still be an instance of an existing class, or a value of a property.",
    "A kind below the threshold has not earned anything: it is from the conversation, not the schema.",
  );
  return lines.join("\n");
}