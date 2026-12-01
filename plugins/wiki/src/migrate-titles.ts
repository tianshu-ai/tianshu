// Journal title migration.
//
// Journal titles used to be whatever the agent passed, so a daily page
// could be titled "项目重构讨论" with no hint which day it covered —
// unreadable in a list sorted by date. New writes always lead with the
// period; this brings the existing pages in line.
//
// Restraint matters here. The body is untouched: everything after the
// closing frontmatter delimiter is copied byte-for-byte, so a page with
// unusual hand edits survives. Only the `title:` line changes, and only
// when it does not already start with the period. That makes the
// migration idempotent — running it twice is a no-op, which matters
// because a maintenance agent may run it on a schedule.

import fs from "node:fs";
import {
  JOURNAL_LEVELS,
  SECTIONS,
  listPages,
  resolvePage,
  type JournalLevel,
} from "./vault.js";

export interface MigrateTitlesOptions {
  /** Report what would change without writing anything. */
  dryRun?: boolean;
  /** Restrict to a single level (daily / weekly / monthly / yearly). */
  level?: JournalLevel | "all";
}

export interface MigrateTitlesResult {
  scanned: number;
  changed: number;
  skipped: number;
  /** One line per page that was (or would be) rewritten. */
  changes: Array<{
    path: string;
    from: string;
    to: string;
    skippedReason?: string;
  }>;
}

/** Period label as the write tool renders it (weekly carries its range). */
function labelFor(level: JournalLevel, slug: string): string {
  return slug;
}

/**
 * Rewrite the `title:` line of a page's frontmatter.
 *
 * Deliberately does not re-serialise the frontmatter through a YAML
 * library: round-tripping would reorder keys and re-quote values across
 * every page, producing a diff far larger than the one-line change the
 * operator asked for.
 */
function rewriteTitle(content: string, nextTitle: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return null;
  const block = match[1]!;
  const titleLine = /^title:\s*(.*)$/m;
  if (!titleLine.test(block)) return null;

  const escaped = nextTitle.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  // Keep the quoted form: a title with " · " or ":" is not a safe bare
  // YAML scalar, and quoting every title is consistent with what
  // yamlScalar() already does for anything non-trivial.
  const nextBlock = block.replace(titleLine, `title: "${escaped}"`);
  const rest = content.slice(match[0].length);
  return `---\n${nextBlock}\n---${rest}`;
}

function currentTitle(content: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return null;
  const t = /^title:\s*(.*)$/m.exec(match[1]!);
  if (!t) return null;
  return t[1]!.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
}

/**
 * Prefix every journal page's title with its period.
 *
 * A page whose title already starts with the period is left alone, so
 * the operation is idempotent and safe to run on every maintenance pass.
 */
export function migrateJournalTitles(
  userHome: string,
  opts: MigrateTitlesOptions = {},
): MigrateTitlesResult {
  const levelFilter = opts.level && opts.level !== "all" ? opts.level : null;
  const result: MigrateTitlesResult = {
    scanned: 0,
    changed: 0,
    skipped: 0,
    changes: [],
  };

  for (const page of listPages(userHome)) {
    const section = page.section;
    if (!section.startsWith("journal/")) continue;
    const level = section.slice("journal/".length) as JournalLevel;
    if (!JOURNAL_LEVELS.includes(level)) continue;
    if (levelFilter && level !== levelFilter) continue;

    result.scanned++;

    const file = resolvePage(userHome, section, page.slug);
    if (!file) {
      result.skipped++;
      result.changes.push({
        path: page.path,
        from: page.title,
        to: page.title,
        skippedReason: "unsafe path",
      });
      continue;
    }

    let content: string;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      result.skipped++;
      result.changes.push({
        path: page.path,
        from: page.title,
        to: page.title,
        skippedReason: "unreadable",
      });
      continue;
    }

    const label = labelFor(level, page.slug);
    const title = currentTitle(content);
    if (!title) {
      result.skipped++;
      result.changes.push({
        path: page.path,
        from: "(none)",
        to: "(none)",
        skippedReason: "no title line",
      });
      continue;
    }
    if (title.startsWith(label)) {
      result.skipped++;
      continue;
    }

    const nextTitle = `${label} · ${title}`;
    const rewritten = rewriteTitle(content, nextTitle);
    if (!rewritten) {
      result.skipped++;
      result.changes.push({
        path: page.path,
        from: title,
        to: nextTitle,
        skippedReason: "no frontmatter",
      });
      continue;
    }

    if (!opts.dryRun) {
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      try {
        fs.writeFileSync(tmp, rewritten, "utf8");
        fs.renameSync(tmp, file);
      } catch (err) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* best-effort */
        }
        result.skipped++;
        result.changes.push({
          path: page.path,
          from: title,
          to: nextTitle,
          skippedReason: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    result.changed++;
    result.changes.push({ path: page.path, from: title, to: nextTitle });
  }

  return result;
}

/** Expose the section list so a tool can bound its parameters. */
export const JOURNAL_SECTIONS = SECTIONS.filter((s) => s.startsWith("journal/"));