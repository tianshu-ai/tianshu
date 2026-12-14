import { describe, expect, it } from "vitest";
import { projectWikiHistory } from "./wiki-rolling-history.js";

describe("projectWikiHistory", () => {
  const messages = [
    { role: "user", timestamp: 1 },
    { role: "assistant", timestamp: 2 },
    { role: "user", timestamp: 3 },
    { role: "assistant", timestamp: 4 },
    { role: "user", timestamp: 5 },
  ];

  it("leaves initialized history unchanged when wiki memory is absent", () => {
    expect(projectWikiHistory(messages, null)).toEqual({ messages, dropped: 0 });
  });

  it("projects covered turns while keeping the configured recent turns", () => {
    expect(projectWikiHistory(messages, { throughMs: 3, text: "Earlier discussion" }, 2))
      .toEqual({ messages: messages.slice(2), dropped: 2 });
  });

  it("uses the default recent-turn count when configuration is absent", () => {
    expect(projectWikiHistory(messages, { throughMs: 10, text: "Earlier discussion" }))
      .toEqual({ messages, dropped: 0 });
  });

  it("preserves system instructions while removing covered turns", () => {
    const withSystem = [{ role: "system", timestamp: 0 }, ...messages];
    expect(projectWikiHistory(withSystem, { throughMs: 3, text: "memory" }, 2))
      .toEqual({ messages: [withSystem[0], ...messages.slice(2)], dropped: 2 });
  });

  it.each([NaN, Infinity, 0, -2])("fails safely for invalid recent-turn count %s", (count) => {
    expect(projectWikiHistory(messages, { throughMs: 10, text: "memory" }, count))
      .toEqual({ messages, dropped: 0 });
  });

  it("keeps an entire turn if its assistant reply is not yet covered", () => {
    expect(projectWikiHistory(messages, { throughMs: 2, text: "memory" }, 1))
      .toEqual({ messages, dropped: 0 });
  });

  it.each([NaN, Infinity])("rejects invalid coverage timestamp %s", (throughMs) => {
    expect(projectWikiHistory(messages, { throughMs, text: "memory" }, 1))
      .toEqual({ messages, dropped: 0 });
  });

  it("does not mutate persisted messages", () => {
    const before = JSON.stringify(messages);
    projectWikiHistory(messages, { throughMs: 10, text: "memory" }, 1);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("does not discard history with unknown timestamps", () => {
    const unknown = messages.map(({ role }) => ({ role }));
    expect(projectWikiHistory(unknown, { throughMs: 10, text: "Earlier discussion" }, 1))
      .toEqual({ messages: unknown, dropped: 0 });
  });

  it("parses ISO string timestamps and createdAt/created_at fields", () => {
    const mixed = [
      { role: "user", timestamp: "2026-12-14T00:00:01.000Z" },
      { role: "assistant", createdAt: Date.parse("2026-12-14T00:00:02.000Z") },
      { role: "user", created_at: Date.parse("2026-12-14T00:00:03.000Z") },
      { role: "assistant", timestamp: Date.parse("2026-12-14T00:00:04.000Z") },
      { role: "user", timestamp: Date.parse("2026-12-14T00:00:05.000Z") },
    ];
    const throughMs = Date.parse("2026-12-14T00:00:03.500Z");
    expect(projectWikiHistory(mixed, { throughMs, text: "memory" }, 1))
      .toEqual({ messages: mixed.slice(2), dropped: 2 });
  });
});
