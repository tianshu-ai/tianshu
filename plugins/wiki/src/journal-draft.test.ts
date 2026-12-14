import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listPages, normalizeJournalTitle, renderPage, writePage } from "./vault.js";

describe("Wiki Journal Draft State Machine & Naming Convention (Option B)", () => {
  describe("normalizeJournalTitle", () => {
    it("strips trailing (Draft) before normalization", () => {
      const title = normalizeJournalTitle("daily", "2026-12-14", "Daily · 2026-12-14 (Draft)");
      expect(title).toBe("Daily · 2026-12-14");
    });

    it("preserves custom topics while stripping draft flag", () => {
      const title = normalizeJournalTitle("daily", "2026-12-14", "Daily · 2026-12-14 · Context Optimization (Draft)");
      expect(title).toBe("Daily · 2026-12-14 · Context Optimization");
    });

    it("generates deterministic base title when empty or draft-only", () => {
      expect(normalizeJournalTitle("daily", "2026-12-14", "(Draft)")).toBe("Daily · 2026-12-14");
      expect(normalizeJournalTitle("weekly", "2026-W50", "")).toBe("Weekly · 2026-W50 (2026-12-07 ~ 2026-12-13)");
    });
  });

  describe("listPages metadata extraction", () => {
    it("extracts status from frontmatter when present", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-vault-test-"));
      try {
        const dailyDir = path.join(tmpDir, "wiki", "journal", "daily");
        fs.mkdirSync(dailyDir, { recursive: true });

        // Draft page
        const draftContent = renderPage(
          {
            pageType: "journal",
            level: "daily",
            period: "2026-12-13",
            title: "Daily · 2026-12-13 (Draft)",
            status: "draft",
          },
          "## Outline\n- Draft content (turns 1-10 -> recall_range(1, 10))",
        );
        writePage(path.join(dailyDir, "2026-12-13.md"), draftContent);

        // Active page
        const activeContent = renderPage(
          {
            pageType: "journal",
            level: "daily",
            period: "2026-12-12",
            title: "Daily · 2026-12-12",
            status: "active",
          },
          "## Outline\n- Active content (turns 1-10 -> recall_range(1, 10))",
        );
        writePage(path.join(dailyDir, "2026-12-12.md"), activeContent);

        const pages = listPages(tmpDir);
        const p13 = pages.find((p) => p.slug === "2026-12-13");
        const p12 = pages.find((p) => p.slug === "2026-12-12");

        expect(p13).toBeDefined();
        expect(p13?.status).toBe("draft");
        expect(p13?.title).toBe("Daily · 2026-12-13 (Draft)");

        expect(p12).toBeDefined();
        expect(p12?.status).toBe("active");
        expect(p12?.title).toBe("Daily · 2026-12-12");
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("Day-Close Reconciliation Gate logic", () => {
    it("identifies unfinalized draft on day transitions", () => {
      const isDraftJournal = (content: string): boolean => /^status:\s*["']?draft["']?/m.test(content);

      const draftJournal = `---
pageType: journal
level: daily
period: 2026-12-13
title: "Daily · 2026-12-13 (Draft)"
status: draft
---
## Outline
- turn 1-10
`;

      const finalizedJournal = `---
pageType: journal
level: daily
period: 2026-12-13
title: "Daily · 2026-12-13"
status: active
---
## Outline
- turn 1-10
`;

      expect(isDraftJournal(draftJournal)).toBe(true);
      expect(isDraftJournal(finalizedJournal)).toBe(false);

      // Gate check
      const prevDay = "2026-12-13";
      const firstDay = "2026-12-14";

      const checkGate = (prevContent: string) => {
        if (prevDay !== firstDay && isDraftJournal(prevContent)) {
          return {
            reconciliationRequired: true,
            pendingDay: prevDay,
            nextDay: firstDay,
          };
        }
        return { reconciliationRequired: false };
      };

      expect(checkGate(draftJournal)).toEqual({
        reconciliationRequired: true,
        pendingDay: "2026-12-13",
        nextDay: "2026-12-14",
      });

      expect(checkGate(finalizedJournal)).toEqual({
        reconciliationRequired: false,
      });
    });
  });
});
