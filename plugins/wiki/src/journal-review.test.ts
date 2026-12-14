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
