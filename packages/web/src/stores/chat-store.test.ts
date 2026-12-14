import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent } from "../lib/ws";
import type { WireMessage } from "../types/chat";

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: ServerEvent) => void>(),
}));

vi.mock("../lib/ws", () => ({
  tianshuWs: {
    connect: vi.fn(),
    send: vi.fn(),
    onStatus: vi.fn(),
    on: vi.fn((type: string, handler: (event: ServerEvent) => void) => handlers.set(type, handler)),
  },
}));
vi.mock("../lib/api", () => ({
  api: { me: vi.fn(async () => ({})), models: vi.fn(async () => ({ models: [] })) },
}));

import { useChatStore } from "./chat-store";

function emit(event: ServerEvent) {
  const handler = handlers.get(event.type);
  expect(handler).toBeDefined();
  handler!(event);
}

function user(id: string, sessionId: string): WireMessage {
  return { id, sessionId, role: "user", text: id, createdAt: 1 };
}

beforeAll(() => useChatStore.getState().init());
beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.setState({
    messages: [], activeSessionId: null, viewingSessionId: null,
    isStreaming: false, _awaitingResponse: false, compactNotice: null,
  });
});
afterEach(() => vi.useRealTimers());

describe("authoritative edit session", () => {
  it("uses the server session even when an older session is last in the list", () => {
    emit({ type: "history", activeSessionId: "new", hasMore: false,
      messages: [user("latest", "new"), user("previous", "old")] });
    const state = useChatStore.getState();
    expect(state.activeSessionId).toBe("new");
    expect(state.messages[0].sessionId === state.activeSessionId).toBe(true);
    expect(state.messages[1].sessionId === state.activeSessionId).toBe(false);
  });

  it("keeps the session when a streaming placeholder has no session ID", () => {
    useChatStore.setState({ isStreaming: true });
    emit({ type: "history", activeSessionId: "new", hasMore: false, messages: [user("latest", "new")] });
    const state = useChatStore.getState();
    expect(state.messages.at(-1)?.sessionId).toBe("");
    expect(state.activeSessionId).toBe("new");
  });

  it("switches to the compacted child on history refresh, including an empty child", () => {
    useChatStore.setState({ activeSessionId: "old" });
    emit({ type: "history_compacted", reason: "manual", oldSessionId: "old", newSessionId: "new",
      summarisedCount: 10, keptCount: 0, durationMs: 5 });
    emit({ type: "history", activeSessionId: "new", hasMore: false, messages: [] });
    expect(useChatStore.getState().activeSessionId).toBe("new");
  });

  it("does not replace the active session with search results or earlier pages", () => {
    useChatStore.setState({ activeSessionId: "new" });
    emit({ type: "history_around", messageId: "previous", messages: [user("previous", "old")],
      hasMoreBefore: false, hasMoreAfter: true });
    emit({ type: "history_page", before: "previous", hasMore: false, messages: [user("earlier", "older")] });
    expect(useChatStore.getState().activeSessionId).toBe("new");
  });

  it("clears the previous session when changing the viewed conversation", () => {
    useChatStore.setState({ activeSessionId: "old" });
    useChatStore.getState().selectSession("channel");
    expect(useChatStore.getState().activeSessionId).toBeNull();
    emit({ type: "history", activeSessionId: "channel", hasMore: false, messages: [] });
    expect(useChatStore.getState().activeSessionId).toBe("channel");
  });
});
