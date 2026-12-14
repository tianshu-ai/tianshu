/** Read-only context projection; storage and recall remain untouched. */
export interface WikiRollingMemory { throughMs: number; text: string }
export interface WikiRollingConfig {
  enabled: boolean;
  recentTurnsToKeep: number;
  journalReviewBytes: number;
  journalReviewCooldownMs: number;
}
export interface WikiRollingCapability {
  readMemory(userId: string, sessionId: string): WikiRollingMemory | null;
  afterTurn(userId: string): void;
  getConfig?(userId: string): WikiRollingConfig;
}

export function parseMessageTimestamp(m: unknown): number | null {
  if (!m || typeof m !== "object") return null;
  const rec = m as Record<string, unknown>;
  const raw = rec.timestamp ?? rec.createdAt ?? rec.created_at;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function projectWikiHistory<T extends { role: string }>(
  messages: T[], memory: WikiRollingMemory | null, recentTurns = 5,
): { messages: T[]; dropped: number } {
  if (!memory?.text.trim() || !Number.isFinite(memory.throughMs)) return { messages, dropped: 0 };
  if (!Number.isFinite(recentTurns) || recentTurns < 1) recentTurns = 5;
  const keep = Math.max(1, Math.floor(recentTurns));
  let boundary = messages.length, turns = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user" && ++turns >= keep) { boundary = i; break; }
  }
  if (turns < keep) return { messages, dropped: 0 };
  let cut = 0;
  // Drop complete user turns only. Unknown timestamps fail closed.
  for (let i = 0; i < boundary; i++) {
    const m = messages[i]!;
    if (m.role === "system") continue;
    const stamp = parseMessageTimestamp(m);
    if (stamp === null || stamp >= memory.throughMs) break;
    if (messages[i + 1]?.role === "user") cut = i + 1;
  }
  if (!cut) return { messages, dropped: 0 };
  const system = messages.slice(0, cut).filter(m => m.role === "system");
  return { messages: [...system, ...messages.slice(cut)], dropped: cut - system.length };
}
