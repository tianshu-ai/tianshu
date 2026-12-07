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

/** A recurring subject seen in journal entries.
 *
 * Counted in *days*, not mentions: a topic named ten times on Tuesday is
 * still one day. Frequency of days is what separates a standing concern
 * from a busy afternoon, which is the only distinction that matters when
 * deciding whether something deserves a class. */
export interface TagTally {
  tag: string;
  /** Distinct dates carrying this tag. */
  days: number;
  /** Distinct ISO weeks. */
  weeks: number;
  /** Distinct months. */
  months: number;
  /** Most recent date seen, so a tag that stopped can be spotted. */
  lastSeen: string;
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
  /** Recurring subjects, keyed by tag. The index fills this as it writes
   *  daily journals; weekly/monthly/yearly roll-ups carry the same tags up
   *  so a tag's breadth is visible at every level. */
  tags: Record<string, TagTally>;
  updatedAt: string;
}

const EMPTY: OntologyLedger = {
  throughMs: 0,
  kinds: {},
  relations: {},
  onceOnly: {},
  domains: {},
  tags: {},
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
      tags: parsed.tags ?? {},
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return { ...EMPTY, kinds: {}, relations: {}, onceOnly: {}, domains: {}, tags: {} };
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
    tags: ledger.tags,
    updatedAt: new Date().toISOString(),
  };
}

/** ISO week + month keys for a YYYY-MM-DD date, in UTC. */
function periodKeys(day: string): { week: string; month: string } {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return { week: "", month: "" };
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dow);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return {
    week: `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`,
    month: day.slice(0, 7),
  };
}

/**
 * Record one journal entry's tags.
 *
 * Idempotent per (tag, day): rewriting the same day must not inflate the
 * count, because the index rewrites days freely as it refines them.
 */
export function applyTags(
  ledger: OntologyLedger,
  day: string,
  tags: string[],
): OntologyLedger {
  if (!day || tags.length === 0) return ledger;
  const { week, month } = periodKeys(day);
  const next: Record<string, TagTally> = { ...ledger.tags };

  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) continue;
    const prev = next[tag];
    // Days are tracked as a set in `_days`; the exported shape keeps
    // counts, so the set lives only in memory between calls.
    const days = new Set<string>(
      (prev as unknown as { _days?: string[] })?._days ?? (prev ? [day] : []),
    );
    const before = days.size;
    days.add(day);
    const weeks = new Set<string>(
      (prev as unknown as { _weeks?: string[] })?._weeks ?? (week ? [week] : []),
    );
    weeks.add(week);
    const months = new Set<string>(
      (prev as unknown as { _months?: string[] })?._months ?? (month ? [month] : []),
    );
    months.add(month);

    next[tag] = {
      tag,
      days: days.size,
      weeks: weeks.size,
      months: months.size,
      lastSeen: day > (prev?.lastSeen ?? "") ? day : (prev?.lastSeen ?? day),
      // Internal sets, persisted so a later call can union rather than
      // guess whether this day was already counted.
      ...({ _days: [...days], _weeks: [...weeks], _months: [...months] } as object),
    } as TagTally;
    void before;
  }

  return { ...ledger, tags: next, updatedAt: new Date().toISOString() };
}

/**
 * Build the tag tally from the journal itself.
 *
 * The journal is the index's output, and its tag list is the only claim
 * this system makes about "what keeps coming up". Re-reading the raw
 * conversation to rediscover that is both slower and less accurate: the
 * index already decided what the day was about, and a second pass over the
 * transcript would just reach different conclusions.
 *
 * Daily entries only. Weekly and monthly carry the same tags upward for
 * reading, and counting them too would multiply every day three times.
 */
export function tallyFromJournals(
  entries: Array<{ period: string; tags: string[] }>,
): OntologyLedger {
  let ledger: OntologyLedger = { ...EMPTY, kinds: {}, relations: {}, onceOnly: {}, domains: {}, tags: {} };
  for (const e of entries) {
    ledger = applyTags(ledger, e.period, e.tags);
  }
  return ledger;
}

/**
 * Which subjects a materialise run has already handled.
 *
 * Separate from the ledger on purpose: the ledger counts what the
 * conversation kept returning to, this records what the worker has already
 * looked at. A subject judged to be a theme is "handled" even though it
 * produced no page, so a resumed run does not reconsider it — otherwise
 * every interruption would re-litigate the same handful of theme tags.
 */
export interface MaterializeProgress {
  /** Subjects processed, with the source's mtime at the time of processing.
   *
   * Legacy files hold a bare string array. Both shapes are read; new writes
   * always use the record form. */
  done: Record<string, { at: string; mtime?: number }>;
  updatedAt: string;
}

function progressFile(home: string): string {
  return path.join(home, "wiki", ".wiki", "materialize-progress.json");
}

export function readMaterializeProgress(home: string): MaterializeProgress {
  try {
    const raw = fs.readFileSync(progressFile(home), "utf8");
    const parsed = JSON.parse(raw) as { done?: unknown; updatedAt?: unknown };
    const done: Record<string, { at: string; mtime?: number }> = {};
    if (Array.isArray(parsed.done)) {
      // Old shape: a list of names, no timings. Treat as processed long ago
      // so a source that changed since then is recognised as stale.
      for (const v of parsed.done) {
        if (typeof v === "string") done[v] = { at: "" };
      }
    } else if (parsed.done && typeof parsed.done === "object") {
      for (const [k, v] of Object.entries(parsed.done as Record<string, unknown>)) {
        const rec = (v ?? {}) as { at?: unknown; mtime?: unknown };
        done[k] = {
          at: typeof rec.at === "string" ? rec.at : "",
          ...(typeof rec.mtime === "number" ? { mtime: rec.mtime } : {}),
        };
      }
    }
    return {
      done,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return { done: {}, updatedAt: "" };
  }
}

/**
 * Record subjects as processed, with the mtime of the source each one came
 * from.
 *
 * The mtime is what makes the next run correct: a month whose summary is
 * regenerated has a newer file than the record, so it is treated as stale and
 * processed again. Without it "processed" meant "forever", and a vault that
 * kept growing stayed frozen at the day of its first pass.
 */
export function markMaterialized(
  home: string,
  tags: string[],
  sourceMtime?: number,
): void {
  if (tags.length === 0) return;
  const prev = readMaterializeProgress(home);
  const at = new Date().toISOString();
  const done = { ...prev.done };
  for (const t of tags) {
    done[t] = { at, ...(typeof sourceMtime === "number" ? { mtime: sourceMtime } : {}) };
  }
  const file = progressFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ done, updatedAt: at }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

/** Whether a subject needs (re)processing given the current source mtime. */
/** Why a month would be processed again. */
export type ReprocessReason = "new" | "summary-updated" | "summary-behind" | null;

/**
 * Decide whether a month needs another pass.
 *
 * Three independent reasons, any one sufficient:
 *
 *   new             — never processed.
 *   summary-updated — the monthly summary's own `updatedAt` is newer than the
 *                     record, so the index rewrote it.
 *   summary-behind  — the month has daily entries newer than the summary
 *                     covers. The summary is stale even though nobody rewrote
 *                     it, and running now would feed the worker a picture of
 *                     the month that is missing its last days.
 *
 * The third case is reported rather than run: the caller should ask the index
 * to refresh the summary first, otherwise the pass silently works from
 * outdated material.
 */
export function reprocessReason(
  progress: MaterializeProgress,
  key: string,
  summaryUpdatedAt: string | undefined,
  latestDayInMonth: string | undefined,
): ReprocessReason {
  const rec = progress.done[key];
  if (!rec) return "new";
  // A record from before timings were stored says "processed" and nothing
  // more. There is no basis for judging it fresh, and treating it as fresh
  // is what froze entire vaults: six months marked done by the old code
  // stayed done forever, and the pass reported "all months up to date" while
  // the pages it should have written did not exist.
  if (!rec.at) return "new";

  const doneAt = rec.at ? Date.parse(rec.at) : 0;
  const updatedAt = summaryUpdatedAt ? Date.parse(summaryUpdatedAt) : 0;
  if (updatedAt > 0 && doneAt > 0 && updatedAt > doneAt + 1000) {
    return "summary-updated";
  }

  // The summary's coverage is its period start; if a daily entry exists past
  // the summary's own update day, the summary has not caught up. Comparing
  // against `updatedAt`'s date rather than a parsed coverage field keeps this
  // working for summaries that do not record one.
  if (latestDayInMonth && updatedAt > 0) {
    const coveredThrough = new Date(updatedAt).toISOString().slice(0, 10);
    if (latestDayInMonth > coveredThrough) return "summary-behind";
  }

  // Legacy record without a timestamp: leave it alone unless a reason above
  // applies.
  return null;
}

export function resetMaterializeProgress(home: string): void {
  fs.rmSync(progressFile(home), { force: true });
}

/** Tags that recurred on enough distinct days to be structural. */
export function eligibleTags(ledger: OntologyLedger, minDays = MIN_INSTANCES): TagTally[] {
  return Object.values(ledger.tags)
    .filter((t) => t.days >= minDays)
    .sort((a, b) => b.days - a.days || b.weeks - a.weeks);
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

  const tags = Object.values(ledger.tags).sort((a, b) => b.days - a.days);
  if (tags.length > 0) {
    lines.push("", `RECURRING SUBJECTS (tags, threshold: ${MIN_INSTANCES} days)`);
    const hot = tags.filter((t) => t.days >= MIN_INSTANCES);
    const cold = tags.filter((t) => t.days < MIN_INSTANCES);
    if (hot.length) {
      lines.push("  Structural — recurred on at least " + MIN_INSTANCES + " days:");
      for (const t of hot.slice(0, 30)) {
        lines.push(`    ${t.tag}: ${t.days} day(s), ${t.weeks} week(s), ${t.months} month(s) — last ${t.lastSeen}`);
      }
    }
    if (cold.length) {
      lines.push("  Below the threshold — do NOT create a class for these:");
      for (const t of cold.slice(0, 20)) lines.push(`    ${t.tag}: ${t.days} day(s)`);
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