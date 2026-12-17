// Tests for the pure parts of compact.ts. The full compactSession()
// runs an LLM and writes to DB; we exercise it via an integration
// test in handler land. Here we lock down planCompact() and
// buildTranscript() since regressions there silently lose user
// context.

import { describe, expect, it } from "vitest";
import type {
  AssistantMessage,
  Message,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  buildTranscript,
  chunkMessages,
  estimateTranscriptChars,
  planCompact,
  transcriptBudgetChars,
} from "./compact.js";
import type { ChatMessage } from "./messages.js";

function user(text: string): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text } as TextContent],
    timestamp: 1,
  };
}

function assistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text } as TextContent],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
  };
}

function row(content: string): ChatMessage {
  return {
    id: `m-${content.slice(0, 8)}`,
    sessionId: "s",
    role: "user",
    content,
    createdAt: 1,
  };
}

describe("planCompact", () => {
  it("returns nothing-to-summarise when there are too few messages", () => {
    const pi: Message[] = [user("hi"), assistant("hello")];
    const rows = pi.map((_, i) => row(`r${i}`));
    const plan = planCompact(pi, rows);
    expect(plan.toSummarise).toHaveLength(0);
    expect(plan.keep).toHaveLength(2);
  });

  it("keeps from the last user message to the end", () => {
    // Need >= MIN_MESSAGES_TO_COMPACT (10) messages for planCompact
    // to actually compact. Build a 12-message history.
    const pi: Message[] = [
      user("u1"), assistant("a1"),
      user("u2"), assistant("a2"),
      user("u3"), assistant("a3"),
      user("u4"), assistant("a4"),
      user("u5"), assistant("a5"),
      user("u6"), assistant("a6"),
    ];
    const rows = pi.map((_, i) => row(`r${i}`));
    const plan = planCompact(pi, rows);
    // Last user message is at index 10 → keep indices 10..11
    expect(plan.toSummarise).toHaveLength(10);
    expect(plan.keep).toHaveLength(2);
    expect((plan.keep[0] as UserMessage).content).toEqual(
      [{ type: "text", text: "u6" }],
    );
  });

  it("keepRows mirrors the kept messages by index", () => {
    // Need >= 10 messages for compaction to kick in
    const pi: Message[] = [
      user("u1"), assistant("a1"),
      user("u2"), assistant("a2"),
      user("u3"), assistant("a3"),
      user("u4"), assistant("a4"),
      user("u5"), assistant("a5"),
    ];
    const rows = pi.map((_, i) => row(`r${i}`));
    const plan = planCompact(pi, rows);
    // Last user is index 8 → keep 8..9
    expect(plan.keepRows).toHaveLength(2);
    expect(plan.keepRows[0]!.content).toBe("r8");
    expect(plan.keepRows[1]!.content).toBe("r9");
  });

  it("falls back to a 2-message tail when the log has no user message in range", () => {
    // (Pathological case — assistant-only history, >= 10 messages.)
    const pi: Message[] = Array.from({ length: 12 }, (_, i) =>
      assistant(`a${i + 1}`),
    );
    const rows = pi.map((_, i) => row(`r${i}`));
    const plan = planCompact(pi, rows);
    expect(plan.keep).toHaveLength(2);
    expect(plan.toSummarise).toHaveLength(10);
  });
});

describe("buildTranscript", () => {
  it("renders user / assistant / tool_result blocks", () => {
    const tr: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "list_dir",
      content: [{ type: "text", text: "two files" } as TextContent],
      isError: false,
      timestamp: 1,
    };
    const t = buildTranscript([user("hi"), assistant("yo"), tr]);
    expect(t).toContain("### USER\nhi");
    expect(t).toContain("### ASSISTANT\nyo");
    expect(t).toContain("### TOOL_RESULT (list_dir)\ntwo files");
  });

  it("clamps long tool-result bodies to 3000 chars + a notice", () => {
    const tr: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read_file",
      content: [
        { type: "text", text: "x".repeat(5000) } as TextContent,
      ],
      isError: false,
      timestamp: 1,
    };
    const t = buildTranscript([tr]);
    expect(t).toContain("(+2000 chars)");
    expect(t.length).toBeLessThan(5000);
  });

  it("represents image attachments with a short [image: …] marker", () => {
    const u: UserMessage = {
      role: "user",
      content: [
        { type: "text", text: "look" } as TextContent,
        {
          type: "image",
          data: "BASE64",
          mimeType: "image/png",
          // path/name aren't standard ImageContent fields, but our
          // chat handler stamps them on so we can render the marker.
          ...({ path: "/uploads/x.png", name: "x.png" } as Record<
            string,
            unknown
          >),
        },
      ],
      timestamp: 1,
    };
    const t = buildTranscript([u]);
    expect(t).toContain("[image: x.png]");
    // Critically, the base64 doesn't sneak into the summariser's
    // input or this defeats the whole compaction value.
    expect(t).not.toContain("BASE64");
  });
});

describe("chunkMessages", () => {
  it("returns empty array for empty input", () => {
    expect(chunkMessages([], 1000)).toEqual([]);
  });

  it("puts everything in one chunk when it fits the budget", () => {
    const msgs: Message[] = [user("hello"), assistant("hi")];
    const chunks = chunkMessages(msgs, 10_000);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toHaveLength(2);
  });

  it("never splits a message across chunks", () => {
    // 6 messages, budget so small that only ~2 fit per chunk.
    const msgs: Message[] = [
      user("u1"), assistant("a1"),
      user("u2"), assistant("a2"),
      user("u3"), assistant("a3"),
    ];
    const chunks = chunkMessages(msgs, 60);
    expect(chunks.length).toBeGreaterThan(1);
    // Every original message appears exactly once across chunks.
    const flat = chunks.flat();
    expect(flat).toHaveLength(msgs.length);
    for (let i = 0; i < msgs.length; i++) {
      expect(flat[i]).toBe(msgs[i]);
    }
  });

  it("prefers breaking at user-message boundaries", () => {
    // Build alternating user/assistant messages with meaty bodies so
    // the budget forces a split. The chunk boundary should land on a
    // user message, not mid-assistant.
    const big = "x".repeat(200);
    const msgs: Message[] = [
      user(big), assistant(big),
      user(big), assistant(big),
      user(big), assistant(big),
    ];
    const chunks = chunkMessages(msgs, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      // Each chunk should start with a user message (the chunker
      // breaks before user messages when the chunk is substantial).
      expect(chunk[0]!.role).toBe("user");
    }
  });

  it("gives an oversized single message its own chunk", () => {
    const huge = user("y".repeat(10_000));
    const small = user("short");
    const chunks = chunkMessages([huge, small], 1000);
    // The huge message can't be split, so it becomes its own chunk;
    // the small one either joins it or gets its own chunk — either
    // way no message is dropped.
    const flat = chunks.flat();
    expect(flat).toHaveLength(2);
    expect(flat[0]).toBe(huge);
  });

  it("preserves order across chunks", () => {
    const msgs: Message[] = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? user(`u${i}`) : assistant(`a${i}`),
    );
    const chunks = chunkMessages(msgs, 100);
    const flat = chunks.flat();
    expect(flat).toEqual(msgs);
  });
});

describe("transcriptBudgetChars", () => {
  it("subtracts system prompt and output reserve from the window", () => {
    // 128K window, 4000-token prompt (~1000 tokens), 4000 reserve.
    // (128000 - 1000 - 4000) * 4 = 492000
    const chars = transcriptBudgetChars(128_000, 4000, 4000);
    expect(chars).toBe((128_000 - 1000 - 4000) * 4);
  });

  it("never returns a non-positive budget even for tiny windows", () => {
    // A pathologically small window would go negative; clamp to a
    // floor so callers never get a zero/negative slice length.
    const chars = transcriptBudgetChars(100, 100_000, 100_000);
    expect(chars).toBeGreaterThan(0);
  });

  it("larger window ⇒ larger budget", () => {
    const small = transcriptBudgetChars(32_000, 2000, 2000);
    const large = transcriptBudgetChars(1_000_000, 2000, 2000);
    expect(large).toBeGreaterThan(small);
  });
});

describe("estimateTranscriptChars", () => {
  it("returns 0 for an empty message list", () => {
    expect(estimateTranscriptChars([])).toBe(0);
  });

  it("is a close upper-bound proxy for the built transcript length", () => {
    // The estimate uses the same per-message clamps as buildTranscript,
    // so for messages under the clamp thresholds it should track the
    // real transcript size closely (within the framing overhead).
    const msgs: Message[] = [
      user("hello there"),
      assistant("hi again"),
      user("another message"),
    ];
    const est = estimateTranscriptChars(msgs);
    const real = buildTranscript(msgs).length;
    // Allow generous slack for the \n\n separators and ### headers,
    // but the estimate must not wildly over- or under-count.
    expect(est).toBeGreaterThan(real * 0.5);
    expect(est).toBeLessThan(real * 2);
  });

  it("clamps tool-result bodies like buildTranscript does", () => {
    // A 10K-char tool result should be counted as ~3000 (the clamp),
    // not 10K — otherwise the estimate would over-state and trigger
    // map-reduce prematurely.
    const tr: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "x".repeat(10_000) } as TextContent],
      isError: false,
      timestamp: 1,
    };
    const est = estimateTranscriptChars([tr]);
    expect(est).toBeLessThan(4000);
  });

  it("grows monotonically with content", () => {
    const small = estimateTranscriptChars([user("a")]);
    const big = estimateTranscriptChars([user("a".repeat(1000))]);
    expect(big).toBeGreaterThan(small);
  });
});

describe("routing: uncapped size decides single-pass vs map-reduce", () => {
  it("a small history fits under a large window's budget", () => {
    const msgs: Message[] = [user("hi"), assistant("hello")];
    const uncapped = estimateTranscriptChars(msgs);
    const budget = transcriptBudgetChars(1_000_000, 2400, 4000);
    expect(uncapped).toBeLessThanOrEqual(budget);
  });

  it("the OLD capped-transcript routing would miss oversized histories", () => {
    // This is the bug we fixed: buildTranscript() caps at 80K, so a
    // huge history looks tiny and never triggers map-reduce. Verify
    // that the capped length is drastically smaller than the uncapped
    // estimate for a large input — i.e. routing on the capped value
    // is unsafe.
    const bigText = "word ".repeat(50_000); // ~250K chars
    const msgs: Message[] = [user(bigText)];
    const uncapped = estimateTranscriptChars(msgs);
    const capped = buildTranscript(msgs).length; // default 80K cap
    expect(uncapped).toBeGreaterThan(200_000);
    expect(capped).toBeLessThanOrEqual(80_000);
    // The cap loses the vast majority of content.
    expect(capped).toBeLessThan(uncapped / 2);
  });
});
