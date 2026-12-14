import { describe, expect, it } from 'vitest';
import { journalReviewDue, JOURNAL_REVIEW_BYTES as size, JOURNAL_REVIEW_COOLDOWN_MS as hour } from './journal-review.js';

describe('journal review scheduling', () => {
  it('does not review small incremental writes', () => {
    expect(journalReviewDue(size - 1, 0, hour)).toBe(false);
  });
  it('requests review when the daily journal reaches the size limit', () => {
    expect(journalReviewDue(size, 0, hour)).toBe(true);
  });
  it('does not request another review every turn', () => {
    expect(journalReviewDue(size * 2, hour, hour + 1)).toBe(false);
  });
  it('permits a later review if the journal remains large', () => {
    expect(journalReviewDue(size, hour, hour * 2)).toBe(true);
  });
  it('does not review a compacted journal merely because time elapsed', () => {
    expect(journalReviewDue(size - 1, hour, hour * 3)).toBe(false);
  });
  it('honours custom configured threshold and cooldown overrides', () => {
    expect(journalReviewDue(5000, 0, 1000, 4000, 500)).toBe(true);
    expect(journalReviewDue(3000, 0, 1000, 4000, 500)).toBe(false);
    expect(journalReviewDue(5000, 1000, 1200, 4000, 500)).toBe(false);
    expect(journalReviewDue(5000, 1000, 1600, 4000, 500)).toBe(true);
  });
});

import fsExtra from "node:fs";
import os from "node:os";
import path from "node:path";
import { readRollingConfig, writeRollingConfig, resetRollingConfig, DEFAULT_ROLLING_CONFIG } from "./journal-review.js";

describe("rolling config multi-tier scope and reset", () => {
  it("falls back to system config.json defaults when user scope is empty", () => {
    const tmpDir = fsExtra.mkdtempSync(path.join(os.tmpdir(), "wiki-cfg-test-"));
    try {
      const cfg = readRollingConfig(tmpDir, {
        rollingWikiHistory: {
          enabled: false,
          recentTurnsToKeep: 8,
          journalReviewBytes: 20480,
          journalReviewCooldownMs: 7200000,
        },
      });
      expect(cfg.enabled).toBe(false);
      expect(cfg.recentTurnsToKeep).toBe(8);
      expect(cfg.journalReviewBytes).toBe(20480);
      expect(cfg.journalReviewCooldownMs).toBe(7200000);
      expect(cfg.isUserCustom).toBe(false);
    } finally {
      fsExtra.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("user scope overrides system config and can be reset back to system default", () => {
    const tmpDir = fsExtra.mkdtempSync(path.join(os.tmpdir(), "wiki-cfg-test-"));
    try {
      const systemDefault = {
        rollingWikiHistory: {
          enabled: true,
          recentTurnsToKeep: 5,
          journalReviewBytes: 16384,
          journalReviewCooldownMs: 3600000,
        },
      };

      // 1. Initial read: should be system default
      const initial = readRollingConfig(tmpDir, systemDefault);
      expect(initial.recentTurnsToKeep).toBe(5);
      expect(initial.isUserCustom).toBe(false);

      // 2. User modifies in Wiki panel -> saves to user scope
      const written = writeRollingConfig(tmpDir, {
        recentTurnsToKeep: 10,
        journalReviewBytes: 12288,
      });
      expect(written.recentTurnsToKeep).toBe(10);
      expect(written.journalReviewBytes).toBe(12288);
      expect(written.isUserCustom).toBe(true);

      // 3. Subsequent read respects user scope
      const readBack = readRollingConfig(tmpDir, systemDefault);
      expect(readBack.recentTurnsToKeep).toBe(10);
      expect(readBack.journalReviewBytes).toBe(12288);
      expect(readBack.isUserCustom).toBe(true);

      // 4. Reset to system default -> deletes user scope file
      resetRollingConfig(tmpDir);
      const afterReset = readRollingConfig(tmpDir, systemDefault);
      expect(afterReset.recentTurnsToKeep).toBe(5);
      expect(afterReset.journalReviewBytes).toBe(16384);
      expect(afterReset.isUserCustom).toBe(false);
    } finally {
      fsExtra.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
