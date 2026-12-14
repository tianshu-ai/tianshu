// The turn-navigation rail shown to the left of a transcript.
//
// One tick per turn start (its user message) and one for the turn's final
// assistant reply; the gap shows how long the turn ran. Hovering widens the
// tick and its neighbours, clicking jumps to that message.
//
// Lifted out of ChatArea so the admin session viewer renders the same rail:
// two implementations would drift, and the rail belongs to the transcript,
// not to the chat page.

import { useEffect, useMemo, useRef, useState } from "react";
import { User } from "lucide-react";
import { useT } from "../hooks/useT";
import type { MergedMessage, MergedAssistantBlock } from "../lib/merge-tool-turns";

const MARKER_HEIGHT = 12; // px per marker row

export default function ChatPositionRail({
  messages,
  scrollRef,
  turnsBefore,
}: {
  messages: MergedMessage[];
  scrollRef: React.RefObject<HTMLDivElement | null>;
  turnsBefore: number;
}) {
  const t = useT();
  const marksRef = useRef<HTMLDivElement>(null);
  const [visibleIds, setVisibleIds] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [overflows, setOverflows] = useState(false);
  const [previewPos, setPreviewPos] = useState<{ top: number; text: string; role: string; turn: number } | null>(null);
  const railContainerRef = useRef<HTMLDivElement>(null);

  // Build markers: two ticks per turn — one for the turn start (user
  // message) and one for the turn end (last assistant reply). The gap
  // between them conveys how long the turn is.
  interface TurnMarker {
    id: string;         // message id to scroll to
    role: "user" | "assistant";
    text: string;       // raw text for preview extraction
    turn: number;       // 1-based turn number
  }
  const markers = useMemo(() => {
    /** Extract preview text from an assistant message.
     *  Prefers .text; falls back to text in resolvedBlocks; then tool call names. */
    const assistantPreview = (m: MergedMessage): string => {
      if (m.text && m.text.trim()) return m.text;
      // Try text blocks inside resolvedBlocks
      const blockTexts = m.resolvedBlocks
        ?.filter((b): b is { kind: "text"; text: string } => b.kind === "text" && !!b.text?.trim())
        .map(b => b.text) ?? [];
      if (blockTexts.length > 0) return blockTexts.join(" ");
      // Fall back to tool call names
      const tcNames = m.resolvedToolCalls?.map(c => c.name) ?? [];
      if (tcNames.length === 0) {
        // Also check resolvedBlocks for toolCall blocks
        const blockTcNames = m.resolvedBlocks
          ?.filter((b): b is Extract<MergedAssistantBlock, { kind: "toolCall" }> => b.kind === "toolCall")
          .map(b => b.name) ?? [];
        if (blockTcNames.length > 0) return `[${blockTcNames.join(", ")}]`;
      } else {
        return `[${tcNames.join(", ")}]`;
      }
      return "";
    };

    const result: TurnMarker[] = [];
    let lastAssistant: MergedMessage | null = null;
    let turnNum = turnsBefore; // start from the offset

    for (const m of messages) {
      const isCompactSummary = m.role === "assistant" && m.text?.startsWith("[Conversation summary");
      if (isCompactSummary || m.role === "system" || m.role === "tool") continue;

      // Skip system-injected notices from creating turn ticks
      const rawText = m.text || "";
      const isInternalNotice = m.role === "user" && (
        rawText.startsWith("[plugin-system]") ||
        rawText.startsWith("[system note]") ||
        rawText.startsWith("[Conversation summary") ||
        rawText.startsWith("<!--inbox-events:")
      );
      if (isInternalNotice && !m.turnNumber) continue;

      const currentTurn = typeof m.turnNumber === "number" && m.turnNumber > 0
        ? m.turnNumber
        : (m.role === "user" ? ++turnNum : turnNum);
      if (typeof m.turnNumber === "number" && m.turnNumber > 0) {
        turnNum = m.turnNumber;
      }

      if (m.role === "user") {
        if (lastAssistant) {
          const assistantTurn = typeof lastAssistant.turnNumber === "number" && lastAssistant.turnNumber > 0
            ? lastAssistant.turnNumber
            : Math.max(1, currentTurn - 1);
          result.push({ id: lastAssistant.id, role: "assistant", text: assistantPreview(lastAssistant), turn: assistantTurn });
        }
        result.push({ id: m.id, role: "user", text: m.text || "", turn: currentTurn });
        lastAssistant = null;
      } else if (m.role === "assistant") {
        lastAssistant = m;
      }
    }
    if (lastAssistant) {
      const assistantTurn = typeof lastAssistant.turnNumber === "number" && lastAssistant.turnNumber > 0
        ? lastAssistant.turnNumber
        : turnNum;
      result.push({ id: lastAssistant.id, role: "assistant", text: assistantPreview(lastAssistant), turn: assistantTurn });
    }
    return result;
  }, [messages, turnsBefore]);

  // Track which messages are visible in the scroll container.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container || markers.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        setVisibleIds((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).id?.replace(/^msg-/, "");
            if (!id) continue;
            if (entry.isIntersecting) next.add(id);
            else next.delete(id);
          }
          return next;
        });
      },
      { root: container, threshold: [0, 0.01, 1] },
    );

    for (const m of markers) {
      const el = container.querySelector(`#msg-${CSS.escape(m.id)}`);
      if (el) observer.observe(el);
    }

    return () => observer.disconnect();
  }, [scrollRef, markers]);

  // Determine the active (topmost visible) message.
  useEffect(() => {
    const first = markers.find((m) => visibleIds.has(m.id));
    setActiveId(first?.id ?? null);
  }, [visibleIds, markers]);

  // Check if transcript overflows (rail should only appear when scrollable).
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const check = () => setOverflows(container.scrollHeight > container.clientHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(container);
    return () => ro.disconnect();
  }, [scrollRef, markers.length]);

  // Sync rail scroll to keep the active marker visible.
  useEffect(() => {
    const marks = marksRef.current;
    if (!marks || !activeId) return;
    const idx = markers.findIndex((m) => m.id === activeId);
    if (idx < 0) return;
    const top = idx * MARKER_HEIGHT;
    const bottom = top + MARKER_HEIGHT;
    const { scrollTop, clientHeight } = marks;
    if (top < scrollTop || bottom > scrollTop + clientHeight) {
      marks.scrollTop = Math.max(0, (top + bottom - clientHeight) / 2);
    }
  }, [activeId, markers]);

  if (markers.length < 4 || !overflows) return null;

  // Rail never scrolls independently. If markers exceed the available
  // height we compress the spacing so everything fits in one view.
  const maxHeight = Math.min(window.innerHeight * 0.45, 480);
  const naturalHeight = markers.length * MARKER_HEIGHT;
  const spacing = naturalHeight <= maxHeight ? MARKER_HEIGHT : maxHeight / markers.length;
  const railHeight = markers.length * spacing;

  const handleClick = (m: TurnMarker) => {
    const el = scrollRef.current?.querySelector(`#msg-${CSS.escape(m.id)}`);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  // Ripple: ticks near the hovered index get wider.
  const tickWidth = (idx: number, role: string): number => {
    const base = role === "user" ? 6 : 10;
    if (hoveredIdx === null) return base;
    const dist = Math.abs(idx - hoveredIdx);
    if (dist === 0) return 20;
    if (dist <= 1) return 16;
    if (dist <= 2) return 14;
    if (dist <= 3) return 12;
    return base;
  };

  return (
    <div
      ref={railContainerRef}
      className="sticky z-10 w-0 h-0"
      style={{ top: `max(0px, calc(50% - ${railHeight / 2}px))` }}
    >
      <div
        ref={marksRef}
        className="absolute"
        style={{
          left: -28,
          width: 36,
          height: railHeight,
        }}
        onMouseLeave={() => { setHoveredIdx(null); setPreviewPos(null); }}
      >
        <div style={{ height: railHeight, position: "relative" }}>
          {markers.map((m, idx) => {
            const isVisible = visibleIds.has(m.id);
            const isActive = m.id === activeId;
            const isHovered = hoveredIdx === idx;
            return (
              <button
                key={m.id}
                type="button"
                className="absolute left-0 flex items-center gap-1 border-0 bg-transparent p-0 cursor-pointer"
                style={{
                  top: idx * spacing,
                  width: 48,
                  height: Math.max(spacing, 4),
                }}
                onClick={() => handleClick(m)}
                onMouseEnter={(e) => {
                  setHoveredIdx(idx);
                  const rect = e.currentTarget.getBoundingClientRect();
                  const containerRect = railContainerRef.current?.getBoundingClientRect();
                  const rawText = m.text || "";
                  const cleanText = rawText
                    .replace(/<!--.*?-->/gs, "")
                    .replace(/<[^>]+>/g, "")
                    .replace(/^\[system note\]\s*/i, "")
                    .replace(/\n/g, " ")
                    .trim();
                  const snippet = cleanText.slice(0, 120) + (cleanText.length > 120 ? "…" : "");
                  setPreviewPos({
                    top: rect.top - (containerRect?.top ?? 0) + rect.height / 2,
                    text: snippet,
                    role: m.role,
                    turn: m.turn,
                  });
                }}
              >
                <span
                  className="block rounded-full transition-all duration-150"
                  style={{
                    width: tickWidth(idx, m.role),
                    height: 2,
                    marginLeft: 4,
                    backgroundColor: isHovered
                      ? "var(--color-fg-default, #e5e7eb)"
                      : isActive
                        ? "var(--color-accent, #60a5fa)"
                        : isVisible
                          ? "var(--color-fg-muted, #9ca3af)"
                          : "color-mix(in srgb, var(--color-fg-muted, #6b7280) 40%, transparent)",
                  }}
                />
              </button>
            );
          })}
        </div>
        {/* Hover preview */}
        {previewPos && previewPos.text && (
          <div
            className="absolute z-20 pointer-events-none"
            style={{
              top: previewPos.top,
              left: 40,
              transform: "translateY(-50%)",
            }}
          >
            <div
              className="rounded-lg border border-border-subtle bg-bg-surface shadow-lg"
              style={{
                width: 200,
                padding: "6px 8px",
                fontSize: 12,
                lineHeight: 1.35,
              }}
            >
              <div className="flex items-center gap-1.5 mb-1">
                {previewPos.role === "user" ? (
                  <User size={10} className="text-fg-fainter flex-shrink-0" />
                ) : (
                  <img src="/classical/tianshu-avatar.png" alt="" className="h-3 w-3 rounded-full object-cover flex-shrink-0" />
                )}
                <span className="text-[11px] font-semibold text-fg-faint">
                  {previewPos.role === "user" ? (t("chat.roleYou") || "You") : "Tianshu"}
                </span>
                <span className="text-[10px] text-fg-fainter ml-auto">
                  #{previewPos.turn}
                </span>
              </div>
              <div className="text-xs text-fg-muted line-clamp-3 break-all" style={{ overflowWrap: "anywhere" }}>
                {previewPos.text}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
