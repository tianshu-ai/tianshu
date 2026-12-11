// @ts-expect-error react-file-icon has no types
import { FileIcon as ReactFileIcon, defaultStyles as fileIconStyles } from "react-file-icon";

import { fileIconLabelFix } from "../lib/file-icon-utils";
import type { WireAttachment } from "../types/chat";

// Single message bubble.
//
// Visual model lifted from the closed-source predecessor:
//
//   - role=user      → right-aligned brand-tinted card, no chrome below
//   - role=assistant → left-aligned dark card; below it, one collapsible
//                      row PER tool call, default-collapsed, click to
//                      expand the tool result
//   - role=tool      → never reaches this component (mergeToolTurns
//                      attaches the result to its owning assistant turn)
//
// The collapsible row mirrors the closed-source `ToolCallBubble`:
// status icon (running / ok / error) → tool name → arg summary →
// chevron. Expanded body shows the tool's result text inside a
// monospace pre block.

import React, { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { useUiPrimitives, useDateLocale } from "@tianshu-ai/plugin-sdk/client";
import { useThemeStore } from "../stores/theme-store";
import {
  Bell,
  Bot,
  Calendar,
  MessageCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  Pause,
  Play,
  Repeat,
  User,
  PencilLine,
  Wrench,
  Send,
  Volume2,
  Paperclip,
  XCircle,
  FileText,
  Folder,
  ListTodo,
  MessageSquare,
  Globe,
  Cylinder,
  Maximize2,
  X,
  Compass,
  Filter,
  Split,
} from "lucide-react";
import { useVoiceStore } from "../stores/voice-store";
import { spokenTextFor } from "../hooks/useAutoSpeakReplies";
import { ClickableImage } from "./ui/ImageLightbox";
import { rewriteWorkspaceUri, rewriteWorkspaceUriScoped, useWorkspaceScope } from "../lib/workspace-uri";
import { rewriteMarkdownFileLinks } from "../lib/markdown-components";
import type {
  MergedAssistantBlock,
  MergedMessage,
  MergedToolCall,
} from "../lib/merge-tool-turns";
import MessageAttachments from "./MessageAttachments";
import { createPortal } from "react-dom";
import McpUiFrame from "./McpUiFrame";
import { getMcpUiHtml } from "../lib/mcp-ui-cache";
import { humanizeArgs, humanizeToolCall, humanizeToolGroup, inferRender, normalizeBridgeName, shortToolName, extractFileContent, extractFileResultContent, extToLang, type T } from "../lib/humanize-tool";
import { translate, type TranslationKey } from "../lib/i18n";
import { getToolDisplay, type ResolvedToolDisplay } from "../lib/tool-display";
import { useT } from "../hooks/useT";



// Memoised: with ChatArea's `useMemo(mergeToolTurns)` the merged
// message objects keep a stable identity across renders unless their
// underlying row actually changed. So during streaming only the ONE
// message whose text is growing re-renders; the other N-1 completed
// bubbles (each of which re-parses markdown + may highlight code) are
// skipped. Default shallow prop compare on `{ m }` is exactly right
// here because `m` is the only prop and its identity is meaningful.
/** Derive event card type from structured inbox event data. */
interface SystemEvent {
  type: "cron" | "recovery" | "system_upgrade" | "system_note" | "a2a_message";
  title: string;
  body: string;
  firedAt?: string;
  scheduleType?: string;
  sender?: string;
  files?: string[];
}

function deriveEventType(e: { kind: string; source?: string }): SystemEvent["type"] {
  if (e.source === "cron") return "cron";
  if (e.kind === "inbox_recovery_note") return "recovery";
  if (e.kind === "a2a_message") return "a2a_message";
  return "system_note";
}

/** A2A inbound message card — mirrors send_message card but teal-accented. */
function A2aMessageCard({
  sender,
  text,
  topic,
  topicClosed,
}: {
  sender: string;
  text: string;
  topic?: string;
  topicClosed?: boolean;
}) {
  const { MarkdownBlock } = useUiPrimitives();
  return (
    <div className="my-1 w-fit max-w-[90%] rounded-lg border border-border-subtle overflow-hidden border-l-[3px] border-l-accent">
      {/* Header */}
      <div className="flex items-center gap-1.5 px-3 py-1.5 bg-accent/10 border-b border-accent/20">
        <Bot size={11} className="text-accent shrink-0" />
        <span className="text-[11px] font-medium text-accent">
          {sender}
        </span>
        {topic && (
          <span
            className="ml-auto min-w-0 max-w-[55%] truncate text-[10px] text-fg-fainter"
            title={topic}
          >
            {topicClosed ? `· 已结束 · ${topic}` : `主题：${topic}`}
          </span>
        )}
      </div>
      {/* Body */}
      <div className="px-3 py-2 text-[13px] leading-[1.5] text-fg-default bg-accent-faint prose prose-sm max-w-none dark:prose-invert prose-p:my-1 prose-li:my-0.5 prose-ol:my-1 prose-ul:my-1">
        <MarkdownBlock>{text}</MarkdownBlock>
      </div>
    </div>
  );
}

function MessageBubbleImpl({ m, activeSessionId }: { m: MergedMessage; activeSessionId?: string | null }) {
  const isUser = m.role === "user";
  const readOnly = useContext(MessageReadOnlyContext);
  const attachmentScope = useWorkspaceScope();
  /**
   * URL for an attachment path.
   *
   * An attachment path is a bare workspace path ("/uploads/x.png"), not a
   * workspace:// URI — passing it to the URI rewrite returned it unchanged
   * and broke every attachment, including for the user who uploaded it.
   * The normal case keeps the route the files plugin understands; only the
   * admin viewer redirects it at the author's home.
   */
  const attachmentUrl = (p: string, scope?: { tenantId?: string; userId?: string }): string => {
    if (p.startsWith("/api/") || p.startsWith("http") || p.startsWith("data:")) return p;
    if (scope?.userId) {
      const tenant = scope.tenantId ? `&tenantId=${encodeURIComponent(scope.tenantId)}` : "";
      return `/api/admin/usage/file?userId=${encodeURIComponent(scope.userId)}&path=${encodeURIComponent(p)}${tenant}`;
    }
    return `/api/p/files/raw?path=${encodeURIComponent(p)}`;
  };

  const t = useT();
  const { MarkdownBlock: RawMarkdownBlock } = useUiPrimitives();
  // Historical rows sometimes paste a finished /api/p/files/raw?path=… URL into
  // their own text; urlTransform cannot recognise that as a workspace path, so
  // the whole body is rewritten first. Harmless when there is nothing to change.
  const MarkdownBlock = useMemo(
    () =>
      function ScopedMarkdown({ children, noProse }: { children: string; noProse?: boolean }) {
        return <RawMarkdownBlock noProse={noProse}>{rewriteMarkdownFileLinks(children)}</RawMarkdownBlock>;
      },
    [RawMarkdownBlock],
  );
  const isDark = useThemeStore((s) => s.resolved === "dark");  // classical resolves as light-family
  const proseInvert = isDark ? " prose-invert" : "";

  // Prefer ordered `resolvedBlocks` (new wire shape, see
  // ws-protocol.ts). Fall back to flattened `text + resolvedToolCalls`
  // for tool/user/system rows and for legacy assistant rows that
  // don't carry blocks.
  const blocks = !isUser && m.resolvedBlocks && m.resolvedBlocks.length > 0
    ? m.resolvedBlocks
    : null;

  const hasText = m.text.length > 0;
  const toolDisplayMode = useChatStore((s) => s.toolDisplayMode);
  const isStreaming = useChatStore((s) => s.isStreaming);
  // Is this message part of the current turn? = after the last user message.
  const isCurrentTurn = useChatStore((s) => {
    if (!s.isStreaming) return false;
    const msgs = s.messages;
    let lastUserIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "user") { lastUserIdx = i; break; }
    }
    if (lastUserIdx < 0) return false;
    return msgs.indexOf(m as any) > lastUserIdx || msgs.findIndex(x => x.id === m.id) > lastUserIdx;
  });
  const allCalls = m.resolvedToolCalls ?? [];
  // Compact mode: successful tool calls dissolve away after the turn
  // ends. During streaming, all messages in the current turn (after
  // the last user message) keep their tool calls visible.
  const shouldCompact = toolDisplayMode === "compact" && !isCurrentTurn;
  const calls = allCalls;
  // An empty assistant row here is always a persisted/stale message
  // (the live streaming bubble is a separate element appended after
  // the message list in ChatArea, never one of the mapped rows). So
  // render nothing instead of fake typing-dots. Catches fork-seeded
  // empty ack messages and any other empty assistant rows.
  const isEmptyPersistedAssistant = !isUser && !hasText && calls.length === 0 && !blocks;

  // During current streaming turn in compact mode, hide messages that are
  // purely tool calls (no text content). AgentWorkStatus bar shows what's
  // happening instead. In other display modes, keep them visible.
  if (isCurrentTurn && !isUser && !hasText && calls.length > 0 && toolDisplayMode === "compact") return null;

  // Detect structured inbox events (backend-tagged)
  const inboxEventsRaw = (m as unknown as Record<string, unknown>).inboxEvents as
    | Array<{ kind: string; source?: string; title?: string; firedAt?: string; scheduleType?: string; text: string; meta?: Record<string, unknown> }>
    | undefined;
  // Fallback: if no structured inboxEvents, try extracting from text
  const inboxEvents = (inboxEventsRaw && inboxEventsRaw.length > 0)
    ? inboxEventsRaw
    : (() => {
        const { events } = extractInboxEvents(m.text);
        return events.length > 0 ? events as typeof inboxEventsRaw : undefined;
      })();
  // Split A2A messages from system events — A2A renders as assistant bubbles
  const a2aEvents = inboxEvents?.filter((e) => e.kind === "a2a_message") ?? [];
  const systemEvents = inboxEvents?.filter((e) => e.kind !== "a2a_message" && !(e.meta as any)?.internal) ?? [];
  const hasEvents = systemEvents.length > 0;
  // If ALL inbox events are internal (e.g. recovery notes), skip
  // rendering this message entirely — the user shouldn't see it.
  const allEventsInternal = inboxEvents && inboxEvents.length > 0 &&
    inboxEvents.every((e) => (e.meta as any)?.internal) &&
    a2aEvents.length === 0;
  // Detect messenger source (wechat, a2a, etc.) for queue-path messages
  const messengerSource = (m as unknown as Record<string, unknown>).messengerSource as
    | {
        type: string;
        contactName?: string;
        contactId?: string;
        topic?: string;
        topicId?: string;
        topicClosed?: boolean;
      }
    | undefined;
  // Also detect [system note] prefix for upgrade messages (no inbox events)
  const isSystemUpgrade = isUser && m.text.startsWith("[system note]");

  // Event messages render centered with event icon, not as "YOU"
  const isEvent = hasEvents || isSystemUpgrade;
  const hasA2a = a2aEvents.length > 0;
  // When the user message only carries A2A events (no real user text),
  // skip the user bubble entirely and only render the A2A bubbles.
  const userTextAfterStrip = hasA2a ? m.text.replace(/<!--inbox-events:.*?-->/s, "").trim() : m.text;
  const isA2aOnly = hasA2a && isUser && userTextAfterStrip.length === 0;

  // Empty persisted assistant row (fork-seeded ack, etc.) — render
  // nothing at all, not even the avatar/header chrome.
  if (isEmptyPersistedAssistant) return null;
  // Hide messages where all inbox events are internal (e.g. recovery notes)
  if (allEventsInternal) return null;

  // A2A messages render as left-aligned assistant-style bubbles with
  // a distinctive teal/cyan accent so they're visually distinct from
  // the local agent's replies.
  if (isA2aOnly) {
    return (
      <>
        {a2aEvents.map((e, i) => (
          <A2aMessageCard
            key={`a2a-${i}`}
            sender={String(e.meta?.sender || "Remote Agent")}
            text={stripSystemPrefix(e.text)}
            topic={typeof e.meta?.topic === "string" ? e.meta.topic : undefined}
            topicClosed={e.meta?.topicClosed === true}
          />
        ))}
      </>
    );
  }

  return (
    <div className={isEvent ? "flex justify-end" : isUser ? "flex justify-end" : "flex justify-start"}>
      <div className={`flex min-w-0 flex-col ${isEvent ? "items-end" : isUser ? "items-end" : "items-start"}`}>
        {!isEvent && (
          <div className="mb-1 flex items-center gap-1.5 text-xs uppercase tracking-wider text-fg-faint">
            {isUser ? <User size={11} /> : <img src="/classical/tianshu-avatar.png" alt="" className="h-5 w-5 rounded-full object-cover" />}
            <span>{isUser ? "you" : "tianshu"}</span>
          </div>
        )}

        {hasA2a && (
          <div className="flex flex-col gap-2">
            {a2aEvents.map((e, i) => (
              <A2aMessageCard
            key={`a2a-${i}`}
            sender={String(e.meta?.sender || "Remote Agent")}
            text={stripSystemPrefix(e.text)}
            topic={typeof e.meta?.topic === "string" ? e.meta.topic : undefined}
            topicClosed={e.meta?.topicClosed === true}
          />
            ))}
          </div>
        )}

        {messengerSource && messengerSource.type === "a2a" ? (
          <A2aInboundCard
            name={messengerSource.contactName || "Agent"}
            text={stripSystemPrefix(m.text)}
            attachments={m.attachments}
            topic={messengerSource.topic}
            topicClosed={messengerSource.topicClosed}
          />
        ) : messengerSource && messengerSource.type === "wechat" ? (
          <WeChatMessageCard name={messengerSource.contactName || ""} text={stripSystemPrefix(m.text)} />
        ) : hasEvents ? (
          <div className="flex flex-col gap-1.5">
            {systemEvents.map((e, i) => {
              // WeChat inbound message — custom green card
              if (e.meta?.source === "wechat") {
                return <WeChatMessageCard key={i} name={String(e.meta.contactName || "")} text={stripSystemPrefix(e.text)} />;
              }
              return (
                <EventCard
                  key={i}
                  event={{
                    type: deriveEventType(e),
                    title: e.title || (e.source === "cron" ? "Scheduled Event" : "Notification"),
                    body: stripSystemPrefix(e.text),
                    firedAt: e.firedAt,
                    scheduleType: e.scheduleType,
                    files: Array.isArray((e as any).meta?.files) ? (e as any).meta.files : undefined,
                  }}
                />
              );
            })}
          </div>
        ) : isSystemUpgrade ? (
          <EventCard
            event={{
              type: "system_upgrade",
              title: "System Update",
              body: m.text.replace(/^\[system note\]\s*/, ""),
            }}
          />
        ) : blocks ? (
          blocks.some(
            (b) => b.kind === "toolCall" && (b.result?.ui?.length ?? 0) > 0,
          ) ? (
            // Unified card: when the turn contains an interactive UI,
            // wrap ALL of its blocks (the UI, the narration text, the
            // tool detail) in ONE bordered container with hairline
            // separators, so the iframe and the agent's message read as
            // a single block instead of stacked, separately-bordered
            // bubbles.
            <div className="w-full overflow-visible rounded-xl bg-bg-elevated/40 divide-y divide-border-subtle/40 ai-bubble">
              {blocks.map((b, i) =>
                renderAssistantBlock(b, i, isUser, MarkdownBlock, proseInvert, true),
              )}
            </div>
          ) : (
            <GroupedBlocks
              blocks={blocks}
              isUser={isUser}
              MarkdownBlock={MarkdownBlock}
              proseInvert={proseInvert}
              isCurrentTurn={isCurrentTurn}
            />
          )
        ) : (
          <>
            {(() => {
              const { pins, text: cleanText } = extractPinnedContext(isUser ? m.text : "");
              const displayText = isUser ? cleanText : m.text;
              const imageAtts = isUser && m.attachments
                ? m.attachments.filter((a) => a.mimeType.startsWith("image/"))
                : [];
              const fileAtts = isUser && m.attachments
                ? m.attachments.filter((a) => !a.mimeType.startsWith("image/"))
                : [];
              const hasImages = imageAtts.length > 0;
              const hasFiles = fileAtts.length > 0;
              const hasPins = pins.length > 0;
              return (
                <>
                  {/* Attachments — above text, like images */}
                  {(hasImages || hasFiles) && (
                    <div className="mb-3 flex flex-wrap justify-end gap-1.5">
                      {imageAtts.map((a) => {
                        const url = attachmentUrl(a.path, attachmentScope);
                        return (
                          <a key={a.path} href={url} target="_blank" rel="noreferrer"
                            className="block overflow-hidden rounded-lg border border-border-subtle hover:bg-bg-hover transition-colors"
                          >
                            <img src={url} alt={a.name ?? "image"} className="block max-h-56 max-w-[20rem] rounded-lg object-contain" loading="lazy" />
                          </a>
                        );
                      })}
                      {fileAtts.map((a) => {
                        const url = attachmentUrl(a.path, attachmentScope);
                        const fileName = a.name ?? a.path.split("/").pop() ?? "file";
                        const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() ?? "" : "";
                        const styles = (fileIconStyles as Record<string, Record<string, unknown>>)[ext] ?? {};
                        return (
                          <a key={a.path} href={url} target="_blank" rel="noreferrer"
                            className="flex items-center gap-3 rounded-lg border border-border-subtle file-att-card px-3 py-2.5 min-w-[200px] max-w-[280px] hover:brightness-105 transition-all"
                          >
                            <div className="w-6 h-7 shrink-0 file-icon-wrap">
                              <ReactFileIcon extension={ext} {...styles} {...fileIconLabelFix(styles)} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-medium text-fg-default">{fileName}</div>
                              <div className="text-xs text-fg-faint mt-0.5">
                                {a.size != null ? (a.size < 1024 ? `${a.size} B` : a.size < 1048576 ? `${(a.size/1024).toFixed(1)} KB` : `${(a.size/1048576).toFixed(1)} MB`) : ext.toUpperCase()}
                              </div>
                            </div>
                          </a>
                        );
                      })}
                    </div>
                  )}
                  {(hasText || hasPins) && (
                    <div className={`group/msg relative ${isUser ? 'user-bubble' : 'ai-bubble'}`}>
                      {hasPins && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-t-xl border-b border-border-subtle/50 px-4 py-1.5">
                          {pins.map((p, i) =>
                            p.kind === "contact" ? (
                              /* Recipient, not reference. A line like
                                 "发送给 Alex 的技术参谋" is the same
                                 information a mail header gives — it
                                 belongs above the message, in normal
                                 reading order, not boxed like an
                                 attachment. */
                              <span
                                key={i}
                                className="inline-flex min-w-0 items-baseline gap-1.5"
                                title={p.label}
                              >
                                <span className="flex-shrink-0 text-[10px] uppercase tracking-wider text-fg-fainter">
                                  {t("mention.to")}
                                </span>
                                <span className="min-w-0 truncate text-[12px] font-medium text-fg-default">
                                  {p.label.replace(/^@/, "")}
                                </span>
                              </span>
                            ) : (
                              <PinnedChip key={i} pin={p} t={t} />
                            ),
                          )}
                        </div>
                      )}
                      {!isUser && m.thinking && (
                        <details className="px-4 pt-2 pb-1 text-xs text-fg-muted bg-bg-elevated/20 rounded-t-xl">
                          <summary className="cursor-pointer select-none opacity-70 hover:opacity-100">💭 Thinking…</summary>
                          <pre className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-relaxed max-h-60 overflow-y-auto">{m.thinking}</pre>
                        </details>
                      )}
                      {hasText && (
                        <div
                          className={
                            `prose${proseInvert} prose-sm w-full overflow-x-auto ${hasPins ? "rounded-b-xl" : "rounded-xl"} px-4 py-3 text-[14px] leading-relaxed ` +
                            (isUser
                              ? "bg-brand-500/10 text-fg-default"
                              : "bg-bg-elevated/40 text-fg-default")
                          }
                        >
                          <MarkdownBlock noProse>{displayText}</MarkdownBlock>
                        </div>
                      )}
                      {isUser && !readOnly && m.id && (!activeSessionId || m.sessionId === activeSessionId) && (
                        <EditResendButton messageId={m.id} originalText={m.text} />
                      )}
                    </div>
                  )}
                </>
              );
            })()}

            {isUser && m.decisionTools && toolDisplayMode !== "compact" && <DecisionToolsCard data={m.decisionTools} />}
            {isUser && m.decisionRoute && toolDisplayMode !== "compact" && <DecisionCard data={m.decisionRoute} />}

            {calls.length > 0 && (
              <div className={`mt-1.5 flex w-full min-w-0 flex-col ${isUser ? "items-end" : "items-start"}`}>
                <AnimatePresence initial={false}>
                  {calls.map((c) => {
                    const keepVisible = c.name === "send_message";
                    const show = !shouldCompact || keepVisible;
                    if (!show) return null;
                    return (
                      <motion.div
                        key={c.id}
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto", marginBottom: 4 }}
                        exit={{ opacity: 0, height: 0, marginBottom: 0, filter: "blur(5px)", scale: 0.94, transition: { duration: 0.5 } }}
                        transition={{ duration: 0.3, ease: [0.4, 0, 0.2, 1] }}
                        style={{ overflow: "hidden", transformOrigin: "top center" }}
                      >
                        <ToolCallRow call={c} />
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              </div>
            )}
          </>
        )}

        {/* Non-image attachments now rendered above text, same as images */}

        {(() => {
          if (isUser) return null;
          // speechSource comes from mergeToolTurns and preserves the
          // ORIGINAL text INCLUDING any <voice_summary> tag — the
          // visible fields (m.text, blocks[].text) have the tag
          // stripped for clean rendering, but the audio pipeline
          // needs the tag to extract the spoken-friendly summary.
          // Falls back to m.text for legacy rows without speechSource
          // set (e.g. history that predates the speechSource field).
          const speechText = m.speechSource ?? m.text ?? "";
          const hasFooterContent = m.meta || m.createdAt || speechText;
          if (!hasFooterContent) return null;
          return (
            <div className="mt-1 flex items-center gap-2">
              {speechText && (
                <SpeakButton messageId={m.id} text={speechText} />
              )}
              <CopyMessageButton text={m.text} />
              {(m.meta || m.createdAt) && (
                <MessageMeta
                  meta={m.meta}
                  createdAt={m.createdAt}
                  align="start"
                />
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
}

/**
 * Per-message speak/pause control for assistant bubbles.
 *
 * Yu, 2026-09-19 21:40: "在每个 tianshu 消息里放个播放按钮，可以
 * 主动播放，但是同时只能播一个". Global voice store
 * enforces the single-active rule — pressing play on message B
 * while A is playing simply supersedes A. UI reflects that by
 * showing Pause on the message currently playing (playingId ===
 * m.id) and Play on all others.
 *
 * Text-to-speech pipeline: spokenTextFor() from useAutoSpeakReplies
 * prefers the <voice_summary>...</voice_summary> content when tianshu
 * generated one under voice mode, falling back to markdown-stripped
 * whole reply otherwise. Shared with the auto-speak hook so manual
 * and auto playback read the same slice of the message.
 */
function SpeakButton({ messageId, text }: { messageId: string; text: string }) {
  const playing = useVoiceStore((s) => s.playingId === messageId);
  const play = useVoiceStore((s) => s.play);
  const stop = useVoiceStore((s) => s.stop);

  const handleClick = () => {
    if (playing) {
      stop();
      return;
    }
    const spoken = spokenTextFor(text);
    if (!spoken) return;
    // play() reads TTS provider/voice from the voice store's
    // cached preferences — no need to pass them here.
    play({ id: messageId, text: spoken }).catch(() => {});
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      className={
        "inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors " +
        (playing
          ? "bg-accent-fill text-accent-fg"
          : "text-fg-faint hover:bg-bg-raised hover:text-fg-muted")
      }
      title={playing ? "停止播放" : "播放语音"}
      aria-label={playing ? "Stop playback" : "Play voice"}
      aria-pressed={playing}
    >
      {playing ? <Pause size={12} /> : <Play size={12} />}
    </button>
  );
}

/** Copy entire assistant message text to clipboard. */
function CopyMessageButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          })
          .catch(() => {});
      }}
      className={
        "inline-flex h-6 w-6 items-center justify-center rounded-full transition-colors " +
        (copied
          ? "text-green-500"
          : "text-fg-faint hover:bg-bg-raised hover:text-fg-muted")
      }
      title={copied ? "已复制" : "复制消息"}
      aria-label={copied ? "Copied" : "Copy message"}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

/**
 * True while a transcript is being viewed rather than participated in.
 *
 * The admin session viewer renders the same bubbles as the chat, and the
 * chat's bubbles carry affordances — edit-and-resend, speak, retry — that
 * assume the reader is a participant. One flag turns those off in one place,
 * instead of threading a prop through every leaf that renders a button.
 */
export const MessageReadOnlyContext = createContext(false);

const MessageBubble = memo(MessageBubbleImpl);
export default MessageBubble;

function renderAssistantBlock(
  block: MergedAssistantBlock,
  i: number,
  isUser: boolean,
  MarkdownBlock: React.ComponentType<{ children: string; noProse?: boolean }>,
  proseInvert: string,
  inCard = false,
): React.ReactNode {
  if (block.kind === "text") {
    if (block.text.length === 0) return null;
    // inCard: the surrounding unified card provides the border/bg, so
    // this text block is just a padded prose segment (no own frame).
    if (inCard) {
      return (
        <div
          key={`t${i}`}
          className={`prose${proseInvert} prose-sm w-full overflow-x-auto px-3.5 py-2.5 text-[14px] leading-relaxed text-fg-default`}
        >
          <MarkdownBlock noProse>{block.text}</MarkdownBlock>
        </div>
      );
    }
    return (
      <div key={`t${i}`} className={`relative ${isUser ? 'user-bubble' : 'ai-bubble'}`}>
        <div
          className={
            `prose${proseInvert} prose-sm w-full overflow-x-auto rounded-xl px-4 py-3 text-[14px] leading-relaxed ` +
            (isUser
              ? "bg-brand-500/10 text-fg-default"
              : "bg-bg-elevated/40 text-fg-default")
          }
        >
          <MarkdownBlock noProse>{block.text}</MarkdownBlock>
        </div>
      </div>
    );
  }
  // turnBoundary: invisible marker, skip rendering
  if (block.kind === "turnBoundary") return null;
  // toolCall block: reuse the same chip the legacy path renders.
  return <ToolCallRow key={`c${i}-${block.id}`} call={block} inCard={inCard} />;
}

function MessageMeta({
  meta,
  createdAt,
  align,
}: {
  meta?: MergedMessage["meta"];
  createdAt: number;
  align: "start" | "end";
}) {
  const toolDisplayMode = useChatStore((s) => s.toolDisplayMode);
  const parts: React.ReactNode[] = [];

  if (createdAt) parts.push(formatTime(createdAt));
  if (meta?.model) parts.push(meta.model);
  if (meta?.usage) {
    const { input, output, cacheRead, cacheWrite, totalTokens } = meta.usage;
    // Show cache-aware token breakdown when caching is active
    const cacheTotal = (cacheRead ?? 0) + (cacheWrite ?? 0);
    if (cacheTotal > 0) {
      parts.push(`↓${formatTokens(input)}+${formatTokens(cacheTotal)}cache ↑${formatTokens(output)}`);
    } else {
      parts.push(`↓${formatTokens(input)} ↑${formatTokens(output)}`);
    }
    if (meta.contextWindow && meta.contextWindow > 0 && toolDisplayMode !== "compact") {
      const pct = Math.round((totalTokens / meta.contextWindow) * 100);
      parts.push(`${pct}% ctx`);
    }
  }
  if (parts.length === 0) return null;

  const justify = align === "end" ? "justify-end" : "justify-start";
  return (
    <div
      className={`mt-1 flex flex-wrap items-center gap-1.5 text-xs text-fg-fainter ${justify}`}
    >
      {parts.map((p, i) => (
        <span key={i} className="flex items-center gap-1.5">
          {i > 0 && <span className="text-fg-fainter">·</span>}
          {p}
        </span>
      ))}
    </div>
  );
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const h = d.getHours().toString().padStart(2, "0");
  const m = d.getMinutes().toString().padStart(2, "0");
  const time = `${h}:${m}`;

  // Same calendar day → time only
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return time;
  }

  // Same year → MM-DD HH:mm
  const mo = (d.getMonth() + 1).toString().padStart(2, "0");
  const dd = d.getDate().toString().padStart(2, "0");
  if (d.getFullYear() === now.getFullYear()) {
    return `${mo}-${dd} ${time}`;
  }

  // Different year → YYYY-MM-DD HH:mm
  return `${d.getFullYear()}-${mo}-${dd} ${time}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "m";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "k";
  return String(n);
}

/** Fullscreen overlay for MCP-UI cards. Sizes dynamically to content. */
function McpUiOverlay({
  uiResources,
  callId,
  onClose,
}: {
  uiResources: Array<{ html?: string; uri?: string }>;
  callId: string;
  onClose: () => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  const firstUi = uiResources[0];
  const rawHtml = firstUi?.html ?? (firstUi?.uri ? getMcpUiHtml(firstUi.uri) : null) ?? null;

  // Inject a script that measures content and posts size back
  const sizeScript = `<script>
    (function() {
      var measured = false;
      function report() {
        var b = document.body;
        if (!measured) {
          // Measure natural width: temporarily remove width constraints
          var prev = b.style.cssText;
          b.style.display = 'inline-block';
          b.style.whiteSpace = 'nowrap';
          b.style.width = 'max-content';
          var natW = b.scrollWidth;
          b.style.cssText = prev;
          // Also check tables
          var tables = document.querySelectorAll('table');
          tables.forEach(function(t) { natW = Math.max(natW, t.scrollWidth + 48); });
          measured = true;
          var h = b.scrollHeight;
          window.parent.postMessage({ type: 'mcpui-overlay-size', w: Math.max(natW, 480), h: Math.max(h, 200) }, '*');
        } else {
          window.parent.postMessage({ type: 'mcpui-overlay-size', w: null, h: b.scrollHeight }, '*');
        }
      }
      window.addEventListener('load', function() { setTimeout(report, 80); });
    })();
  <\/script>`;

  const html = rawHtml
    ? rawHtml.replace('</body>', sizeScript + '</body>')
    : null;

  useEffect(() => {
    function onMsg(e: MessageEvent) {
      if (e.data?.type === 'mcpui-overlay-size') {
        setSize((prev) => ({
          w: e.data.w ?? prev?.w ?? 600,
          h: e.data.h ?? prev?.h ?? 400,
        }));
      }
    }
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  // Escape key closes
  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!html) return null;

  // Clamp to viewport with padding
  const maxW = Math.min(size?.w ?? 600, window.innerWidth * 0.92);
  const maxH = Math.min((size?.h ?? 400) + 8, window.innerHeight * 0.88);

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center"
      style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
      onClick={onClose}
    >
      <div
        className="relative flex flex-col rounded-xl shadow-2xl overflow-hidden transition-all duration-200"
        style={{
          backgroundColor: 'var(--color-bg-surface, #111)',
          border: '1px solid var(--color-border-subtle, rgba(255,255,255,0.1))',
          width: maxW,
          height: maxH,
          maxWidth: '92vw',
          maxHeight: '88vh',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div
          className="flex items-center justify-end px-3 shrink-0"
          style={{
            height: 36,
            backgroundColor: 'var(--color-bg-elevated, rgba(0,0,0,0.3))',
            borderBottom: '1px solid var(--color-border-subtle, rgba(255,255,255,0.08))',
          }}
        >
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-fg-muted hover:text-fg-default transition-colors"
          >
            <X size={14} />
          </button>
        </div>
        <iframe
          ref={iframeRef}
          title="Expanded card"
          srcDoc={html}
          sandbox="allow-scripts allow-forms allow-popups allow-same-origin"
          className="w-full flex-1 border-0"
        />
      </div>
    </div>,
    document.body
  );
}

function ToolCallRow({ call, inCard = false }: { call: MergedToolCall; inCard?: boolean }) {
  const t = useT();
  const { MarkdownBlock } = useUiPrimitives();
  const [expanded, setExpanded] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const pending = !!(call as any)._pending;  // arguments still streaming
  const running = !call.result && !pending;
  const isError = !!call.result && !call.result.ok;
  const streamingOutput = (call as any)._streamingOutput as string | undefined;
  const hasStreaming = !!streamingOutput;

  // Auto-scroll streaming output to bottom
  const streamRef = React.useRef<HTMLPreElement>(null);
  React.useEffect(() => {
    if (streamRef.current && running && hasStreaming) {
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
    }
  }, [streamingOutput, running, hasStreaming]);

  // ── Special renderer: send_message → outbound message card ──
  if (call.name === "send_message") {
    const target = typeof call.arguments.to === "string" ? call.arguments.to : (typeof call.arguments.target === "string" ? call.arguments.target : "");
    const hasVoice = typeof call.arguments.voice === "string";
    const hasFile = typeof call.arguments.file === "string" || Array.isArray(call.arguments.file);
    const msg = typeof call.arguments.message === "string"
      ? call.arguments.message
      : hasVoice
        ? String(call.arguments.voice)
        : hasFile
          ? String(call.arguments.file)
          : "";
    const delivered = !running && !isError;
    // Extract audio file URL from tool result for playback
    let audioUrl: string | undefined;
    if (hasVoice && call.result?.text) {
      try {
        // Result may contain voiceFile as JSON or in text
        const resultText = call.result.text;
        const voiceFileMatch = resultText.match(/voiceFile["']?\s*[:=]\s*["']?(workspace:\/\/\/[^"'\s,}]+)/);
        if (voiceFileMatch) {
          audioUrl = rewriteWorkspaceUriScoped(voiceFileMatch[1]);
        }
      } catch { /* ignore */ }
      // Also check structured result
      if (!audioUrl && typeof (call.result as unknown as Record<string, unknown>).voiceFile === "string") {
        audioUrl = rewriteWorkspaceUriScoped((call.result as unknown as Record<string, unknown>).voiceFile as string);
      }
    }
    // Extract file info from tool result
    let sentFiles: Array<{ path: string; name: string; size?: number }> = [];
    if (hasFile && call.result?.text) {
      try {
        const resultText = call.result.text;
        // New structured format: sentFiles:[{...}]
        const jsonMatch = resultText.match(/sentFiles:(\[.*\])/);
        if (jsonMatch) {
          sentFiles = JSON.parse(jsonMatch[1]);
        } else {
          // Legacy: sentFile:workspace:///path
          const fileMatch = resultText.match(/sentFile:(workspace:\/\/\/[^\s,}]+|[^\s,}]+)/);
          if (fileMatch) {
            const raw = fileMatch[1];
            sentFiles = [{ path: raw, name: raw.split("/").pop() || "file" }];
          }
        }
      } catch { /* ignore */ }
    }
    const fileUrl = sentFiles[0] ? (sentFiles[0].path.startsWith("workspace://") ? rewriteWorkspaceUriScoped(sentFiles[0].path) : rewriteWorkspaceUriScoped(`workspace:///${sentFiles[0].path}`)) : undefined;
    const fileName = sentFiles[0]?.name;
    return (
      <SendMessageCard
        target={target}
        msg={msg}
        hasVoice={hasVoice}
        hasFile={hasFile}
        audioUrl={audioUrl}
        fileUrl={fileUrl}
        fileName={fileName}
        sentFiles={sentFiles}
        running={running}
        delivered={delivered}
        isError={isError}
        errorText={isError ? call.result?.text : undefined}
        topic={
          typeof call.arguments.topic === "string"
            ? call.arguments.topic
            : call.arguments.topic &&
                typeof (call.arguments.topic as { text?: unknown }).text === "string"
              ? String((call.arguments.topic as { text: string }).text)
              : undefined
        }
      />
    );
  }
  const result = call.result;
  const uiResources = result?.ui ?? [];
  const hasUi = uiResources.length > 0;
  // Screenshot paths in result — only render for tools that actually produce screenshots.
  // Many tools (solution, sync_up, tenant_config_read, etc.) mention screenshot paths
  // as data references in their JSON output, not as actual displayable images.
  const normalized = normalizeBridgeName(call.name);
  const isScreenshotProducer = /exec$|shell_exec|browser_screenshot|browser_health_check|bridge_view_image/i.test(normalized);
  const screenshots = isScreenshotProducer ? ((result?.text ?? "").match(SCREENSHOT_RE) ?? []) : [];
  const hasScreenshots = screenshots.length > 0;
  // Extract only the filename group so URL construction stays simple.
  const generatedImageFilenames: string[] = [];
  {
    const txt = result?.text ?? "";
    let m: RegExpExecArray | null;
    const re = new RegExp(GENERATED_IMAGE_RE.source, "g");
    while ((m = re.exec(txt)) !== null) {
      if (m[1]) generatedImageFilenames.push(m[1]);
    }
  }
  const hasGeneratedImages = generatedImageFilenames.length > 0;

  // Generated images render like screenshots: auto-visible, thin header + images.
  if (hasGeneratedImages && !hasUi) {
    const body = (
      <>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full select-none items-center gap-1.5 px-3 py-1.5 text-xs text-fg-faint hover:text-fg-muted transition-colors"
        >
          {isError ? (
            <XCircle size={11} className="text-rose-400/70" />
          ) : (
            <CheckCircle2 size={11} className="text-emerald-500/60" />
          )}
          <code className="font-mono text-xs text-link">{call.name}</code>
          <span className="ml-auto text-xs text-fg-fainter">
            {expanded ? "hide details" : "details"}
          </span>
        </button>
        <div className="px-3 pb-2 flex flex-wrap gap-2">
          {generatedImageFilenames.map((fname, i) => (
            <ClickableImage
              key={i}
              src={`/api/generated-images/${encodeURIComponent(fname)}`}
              alt={fname}
              imgClassName="max-h-96 max-w-md rounded-md border border-border-subtle shadow-sm hover:shadow-md transition-shadow"
            />
          ))}
        </div>
        {expanded && result && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-xs text-fg-muted">
            {formatResultText(result.text, undefined, t)}
          </pre>
        )}
      </>
    );
    if (inCard) {
      return <div className="flex flex-col divide-y divide-border-subtle/60">{body}</div>;
    }
    return (
      <div className="flex flex-col overflow-visible rounded-xl bg-bg-elevated/40 max-w-2xl divide-y divide-border-subtle/40 ai-bubble">
        {body}
      </div>
    );
  }

  // Screenshots render like MCP-UI: auto-visible, thin header + images.
  if (hasScreenshots && !hasUi) {
    const body = (
      <>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full select-none items-center gap-1.5 px-3 py-1.5 text-xs text-fg-faint hover:text-fg-muted transition-colors"
        >
          {isError ? (
            <XCircle size={11} className="text-rose-400/70" />
          ) : (
            <CheckCircle2 size={11} className="text-emerald-500/60" />
          )}
          <code className="font-mono text-xs text-link">{call.name}</code>
          <span className="ml-auto text-xs text-fg-fainter">
            {expanded ? "hide details" : "details"}
          </span>
        </button>
        <div className="px-3 pb-2 flex flex-wrap gap-2">
          {screenshots.map((p, i) => (
            <ClickableImage
              key={i}
              src={`/api/p/reverse-mcp/screenshot?path=${encodeURIComponent(p)}`}
              alt={p}
            />
          ))}
        </div>
        {expanded && result && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-xs text-fg-muted">
            {formatResultText(result.text, undefined, t)}
          </pre>
        )}
      </>
    );
    if (inCard) {
      return <div className="flex flex-col divide-y divide-border-subtle/60">{body}</div>;
    }
    return (
      <div className="flex flex-col overflow-visible rounded-xl bg-bg-elevated/40 max-w-2xl divide-y divide-border-subtle/40 ai-bubble">
        {body}
      </div>
    );
  }

  // A tool that returned MCP-UI renders as a self-contained card: a
  // thin header row (status + tool name, click to reveal the raw text
  // result) with the interactive iframe(s) directly below, all inside
  // one bordered container. This reads as a single unit and sits
  // naturally next to the agent's narration block in the same turn,
  // instead of a bare chip detached from a separate iframe.
  if (hasUi) {
    // Header + optional raw-text detail + iframe(s). When inCard, the
    // surrounding unified turn card provides the outer border/bg + the
    // hairline separators (divide-y), so we render as bare sections.
    const body = (
      <>
        <div className="flex w-full select-none items-center gap-1.5 px-3 py-1.5 text-xs text-fg-faint">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1.5 hover:text-fg-muted transition-colors"
          >
            {isError ? (
              <XCircle size={11} className="text-rose-400/70" />
            ) : (
              <CheckCircle2 size={11} className="text-emerald-500/60" />
            )}
            <code className="font-mono text-xs text-link">{call.name}</code>
            <span className="text-xs text-fg-fainter">
              {expanded ? "hide details" : "details"}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setMaximized(true)}
            className="ml-auto p-0.5 rounded hover:bg-bg-hover hover:text-fg-muted transition-colors"
            title="Expand"
          >
            <Maximize2 size={12} />
          </button>
        </div>
        {expanded && result && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-xs text-fg-muted">
            {formatResultText(result.text, undefined, t)}
          </pre>
        )}
        {uiResources.map((u, i) => (
          <McpUiFrame key={`${call.id}-ui-${i}`} ui={u} />
        ))}
        {/* Fullscreen overlay via portal */}
        {maximized && <McpUiOverlay
          uiResources={uiResources}
          callId={call.id}
          onClose={() => setMaximized(false)}
        />}
      </>
    );
    if (inCard) {
      // Bare: outer card + divide-y draw the frame/separators.
      return <div className="flex flex-col divide-y divide-border-subtle/60">{body}</div>;
    }
    return (
      <div className="flex flex-col overflow-visible rounded-xl bg-bg-elevated/40 max-w-2xl divide-y divide-border-subtle/40 ai-bubble">
        {body}
      </div>
    );
  }

  // ── Default tool call: card style ──
  const statusIcon = pending ? (
    <Loader2 size={13} className="shrink-0 animate-spin text-fg-faint" />
  ) : running ? (
    <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
  ) : isError ? (
    <XCircle size={13} className="shrink-0 text-rose-400" />
  ) : (
    <CheckCircle2 size={13} className="shrink-0 text-emerald-500/80" />
  );

  const statusLabel = pending
    ? "preparing…"
    : running
      ? "running…"
      : isError
        ? "failed"
        : undefined;

  return (
    <div className={`flex flex-col w-full min-w-0 ${
      inCard ? "" : "my-0.5"
    }`}>
      <button
        type="button"
        onClick={() => !pending && setExpanded((v) => !v)}
        className={
          "group flex w-full min-w-0 select-none items-center gap-2 px-3 py-2 text-xs transition-all " +
          (hasStreaming || expanded ? "rounded-t-xl " : "rounded-xl ") +
          (pending
            ? "cursor-default bg-bg-surface"
            : isError
              ? "cursor-pointer bg-rose-950/60 hover:bg-rose-950/80"
              : "cursor-pointer bg-bg-surface hover:bg-bg-hover")
        }
      >
        {statusIcon}
        <span className="shrink-0 text-xs font-medium text-fg-default">
          {humanizeToolCall(call.name, call.arguments, t) || call.name}
        </span>
        <span className="min-w-0 flex-1 truncate text-left font-mono text-[10px] text-fg-fainter" title={call.name}>
          {call.name}
        </span>
        {statusLabel && (
          <span className={`shrink-0 text-xs ${
            isError ? "text-rose-400" : "text-accent"
          }`}>{statusLabel}</span>
        )}
        {!pending && (
          expanded ? (
            <ChevronDown size={12} className="shrink-0 text-fg-fainter group-hover:text-fg-muted transition-colors" />
          ) : (
            <ChevronRight size={12} className="shrink-0 text-fg-fainter group-hover:text-fg-muted transition-colors" />
          )
        )}
      </button>

      {/* Streaming output — same terminal chrome as ToolCallDetail */}
      {hasStreaming && (
        <div className="ml-5 mt-0.5 mb-1 rounded-lg overflow-hidden border border-[#333] shadow-sm">
          <div className="flex items-center gap-1.5 px-3 py-1 bg-[#1a1a1a]">
            <span className="w-2.5 h-2.5 rounded-full bg-[#ff5f57]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#ffbd2e]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#28c840]" />
            <span className="ml-2 text-[10px] text-[#888] font-mono">terminal</span>
          </div>
          <pre
            ref={streamRef}
            className="max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono leading-relaxed bg-[#0d0d0d] text-[#abb2bf]"
          >
            {typeof call.arguments.command === "string" && (
              <><span className="text-[#98c379]">$ </span><span className="text-[#e5c07b]">{call.arguments.command}</span>{"\n"}</>
            )}
            {streamingOutput}
            {running && (
              <span className="inline-block w-1.5 h-3.5 ml-0.5 bg-[#528bff] animate-pulse rounded-sm align-text-bottom" />
            )}
          </pre>
        </div>
      )}

      {expanded && (
        <ToolCallDetail call={call} failed={isError} />
      )}
    </div>
  );
}

function summariseArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "()";
  return keys
    .slice(0, 3)
    .map((k) => `${k}=${shortValue(args[k])}`)
    .join(" ");
}

function shortValue(v: unknown): string {
  if (typeof v === "string") return v.length > 40 ? `"${v.slice(0, 37)}…"` : `"${v}"`;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v == null) return String(v);
  return JSON.stringify(v).slice(0, 40);
}

/**
 * Hard ceiling on the characters of a tool result the chat UI will
 * render. Stored results can hold hundreds of thousands of
 * characters (a large file read, or a result written before the
 * reader capped its output); rendering one whole blocks the main
 * thread. Every tool-result render path must funnel through this.
 */
const TOOL_RESULT_DISPLAY_CHARS = 20_000;

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "\n…(truncated)";
}

/**
 * Format tool call arguments for display. Extracts the meaningful
 * fields and skips internal metadata like _title.
 */
/** Format a single argument value — arrays expanded as bulleted lists of objects. */
function formatArgValue(key: string, v: unknown): string {
  if (typeof v === "string") {
    return v.length > 400 ? `${key}: ${v.slice(0, 397)}…` : `${key}: ${v}`;
  }
  // Array of objects — expand each as a sub-block
  if (Array.isArray(v) && v.length > 0 && typeof v[0] === "object" && v[0] !== null) {
    const header = `${key}: (${v.length} ×)`;
    const blocks = v.map((item, i) => {
      const obj = item as Record<string, unknown>;
      const fields = Object.entries(obj)
        .filter(([k]) => !k.startsWith("_"))
        .map(([k, val]) => {
          if (typeof val === "string") {
            return val.length > 300 ? `    ${k}: ${val.slice(0, 297)}…` : `    ${k}: ${val}`;
          }
          if (val === null || val === undefined) return `    ${k}: —`;
          const s = JSON.stringify(val);
          return s.length > 200 ? `    ${k}: ${s.slice(0, 197)}…` : `    ${k}: ${s}`;
        })
        .join("\n");
      return `  [${i + 1}]\n${fields}`;
    });
    return [header, ...blocks].join("\n");
  }
  // Array of primitives
  if (Array.isArray(v)) {
    if (v.length <= 5) return `${key}: ${JSON.stringify(v)}`;
    return `${key}: (${v.length} items)\n` + v.slice(0, 5).map((x) => `  • ${JSON.stringify(x)}`).join("\n") + `\n  …`;
  }
  const s = JSON.stringify(v);
  return s.length > 400 ? `${key}: ${s.slice(0, 397)}…` : `${key}: ${s}`;
}

function formatArgsText(args: Record<string, unknown>, toolName?: string, t: T = translate, options?: { skipHumanize?: boolean }): string {
  // Try semantic humanization first — unless caller wants full expansion
  if (toolName && !options?.skipHumanize) {
    const h = humanizeArgs(toolName, args, t);
    if (h) return h;
  }
  const filtered = Object.entries(args).filter(([k]) => !k.startsWith("_"));
  if (filtered.length === 0) return "(no arguments)";
  // Single string arg (command, query, path, etc.) — show directly
  if (filtered.length === 1 && typeof filtered[0][1] === "string") {
    return `${filtered[0][0]}: ${filtered[0][1]}`;
  }
  return filtered.map(([k, v]) => formatArgValue(k, v)).join("\n");
}

/**
 * Format tool result text for display. Parses structured JSON results
 * (exec/bridge_exec) and extracts the meaningful content (stdout/stderr)
 * instead of showing raw JSON with ok/exit_code/truncated/etc metadata.
 */
function formatResultText(
  text: string,
  maxLen = TOOL_RESULT_DISPLAY_CHARS,
  t: T = translate,
): string {
  const trimmed = text.trim();
  // Strip common "ok:true, message:" / "ok:false, message:" prefix
  const msgMatch = trimmed.match(/^ok:\s*(?:true|false)\s*,\s*message:\s*"?(.*?)"?\s*$/s);
  if (msgMatch) return truncate(msgMatch[1], maxLen);
  if (!trimmed.startsWith("{")) return formatToon(text, maxLen, t);
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return truncate(text, maxLen);
    // Exec-style result: { ok, exit_code, stdout, stderr, ... }
    if ("stdout" in parsed || "stderr" in parsed) {
      const parts: string[] = [];
      const stdout = typeof parsed.stdout === "string" ? parsed.stdout.trim() : "";
      const stderr = typeof parsed.stderr === "string" ? parsed.stderr.trim() : "";
      if (stdout) parts.push(stdout);
      if (stderr) parts.push("stderr:\n" + stderr);
      if (parsed.exit_code !== undefined && parsed.exit_code !== 0) {
        parts.push(`exit code: ${parsed.exit_code}`);
      }
      if (parts.length > 0) return truncate(parts.join("\n\n"), maxLen);
      // All empty — show exit code only
      return `exit code: ${parsed.exit_code ?? 0}`;
    }
    // File operation result: { ok, path, bytes, base64? }
    if ("path" in parsed && "bytes" in parsed) {
      const p = typeof parsed.path === "string" ? parsed.path : "";
      const b = typeof parsed.bytes === "number" ? parsed.bytes : 0;
      const fname = p.split("/").pop() || p;
      // Try to decode base64 text content for display
      if (typeof parsed.base64 === "string" && parsed.base64.length > 0 && b < 50000) {
        try {
          const raw = atob(parsed.base64);
          const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
          // Check if it looks like text (no control chars except newline/tab/cr)
          const hasBinary = bytes.some((b) => b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b));
          if (!hasBinary) {
            const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            return truncate(`${fname} (${b} bytes)\n\n${decoded}`, maxLen);
          }
        } catch { /* not valid base64 or not valid utf-8 */ }
      }
      // No decodable content — just show path + size
      return parsed.ok === false
        ? `Failed: ${fname}`
        : `${fname} (${b} bytes)`;
    }
    // Generic { ok, text } or { ok, message } result
    if ("text" in parsed && typeof parsed.text === "string") {
      return formatToon(parsed.text, maxLen, t);
    }
    if ("message" in parsed && typeof parsed.message === "string") {
      return formatToon(parsed.message, maxLen, t);
    }
    // { ok, data } — stringify data
    if ("data" in parsed && parsed.data != null) {
      const d = typeof parsed.data === "string" ? parsed.data : JSON.stringify(parsed.data, null, 2);
      return truncate(d, maxLen);
    }
    // Fallback: raw JSON
    return truncate(text, maxLen);
  } catch {
    // Not JSON — try TOON format: "key:value, key:value, ..." or multi-line TOON
    return formatToon(text, maxLen, t);
  }
}

/**
 * Format TOON (Token-Optimised Object Notation) text into readable key-value lines.
 * TOON: "key:value, key:value" or multi-line "key:value, key:value\nkey:value, ..."
 * Splits on ", " that look like field separators (not inside quoted strings).
 */
// Keys to hide from toon output — purely technical identifiers.
// Matches both exact names and any key ending with ".<name>" (nested paths).
const TOON_HIDDEN_KEYS = new Set([
  "slug", "id", "isCurrent", "kind", "type", "_id", "userId", "tenantId",
  "sessionId", "parentId", "leafId", "projectSlug",
  "schema", "tianshuVersion", "extractedAt", "extractedFrom",
  // Duplicate / low-value fields
  "origin", "editable",
]);

/** True if this toon path should be hidden (exact match or any segment is hidden). */
function isHiddenToonPath(key: string): boolean {
  const segments = key.split(".");
  // Hidden if last segment or any middle segment is hidden
  for (const seg of segments) {
    if (TOON_HIDDEN_KEYS.has(seg)) return true;
  }
  return false;
}

// Keys that have i18n labels (toonKey.* keys in i18n.ts)
const TOON_HUMANIZED_KEYS = new Set([
  "name", "description", "workerCount", "pluginCount",
  "isActive", "enabled", "status",
  "updatedAt", "createdAt", "endedAt",
  "title", "priority", "assignee", "column",
  "modelId", "source", "path", "bytes",
  "ok", "error", "message", "count",
]);

/** Humanize a toon key path. Takes the leaf name, humanizes if known. */
function humanizeToonKey(key: string, t: T): string {
  const leaf = key.split(".").pop() || key;
  if (TOON_HUMANIZED_KEYS.has(leaf)) return t((`toonKey.${leaf}`) as TranslationKey);
  return leaf;
}

/** Format a toon value for display. */
function humanizeToonValue(key: string, val: string, t: T): string {
  // Boolean
  if (val === "true") return t("toonVal.yes");
  if (val === "false") return t("toonVal.no");
  // Timestamps (unix ms > 1600000000000)
  if (/^\d{13}$/.test(val)) {
    try { return new Date(Number(val)).toLocaleString(); } catch { /* */ }
  }
  // Byte sizes
  if (key.toLowerCase().includes("byte") && /^\d+$/.test(val)) {
    const n = Number(val);
    if (n > 1048576) return `${(n / 1048576).toFixed(1)} MB`;
    if (n > 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }
  return val;
}

/** Format a comma-list value. If it has 3+ items, render as bulleted list. */
function formatToonList(key: string, val: string, t: T): string {
  const parts = val.split(/,\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) return humanizeToonValue(key, val, t);
  return "\n  • " + parts.join("\n  • ");
}

// Structured toon rendering types
type ToonNode =
  | { kind: "group"; label: string }
  | { kind: "field"; label: string; value: string; longText: boolean; indent: boolean }
  | { kind: "list"; label: string; items: string[]; indent: boolean }
  | { kind: "spacer" };

/** Parse toon text into structured nodes for React rendering. */
function parseToon(text: string, t: T): ToonNode[] | null {
  const trimmed = text.trim();
  const toonFieldCount = (trimmed.match(/(?:^|, )\w[\w.]*:/g) || []).length;
  if (toonFieldCount < 2) return null;

  const nodes: ToonNode[] = [];
  const lines = trimmed.split("\n").filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fields = line.split(/,\s+(?=\w[\w.]*:)/);
    let lastGroup = "";
    for (const f of fields) {
      const colonIdx = f.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = f.slice(0, colonIdx).trim();
      const val = f.slice(colonIdx + 1).trim();
      if (isHiddenToonPath(key)) continue;
      const segments = key.split(".");
      const effective = segments[0] === "spec" ? segments.slice(1) : segments;
      if (effective.length === 0) continue;
      const label = humanizeToonKey(effective.join("."), t);
      const groupKey = effective.length > 1 ? effective[0] : "";
      if (groupKey && groupKey !== lastGroup) {
        if (lastGroup || nodes.length > 0) nodes.push({ kind: "spacer" });
        nodes.push({ kind: "group", label: humanizeToonKey(groupKey, t) });
        lastGroup = groupKey;
      } else if (!groupKey && lastGroup) {
        nodes.push({ kind: "spacer" });
        lastGroup = "";
      }
      // List value
      if (val.includes(",")) {
        const parts = val.split(/,\s+/).map((s) => s.trim()).filter(Boolean);
        if (parts.length >= 3) {
          nodes.push({ kind: "list", label, items: parts, indent: !!groupKey });
          continue;
        }
      }
      const humanVal = humanizeToonValue(key, val, t);
      // Long text if > 100 chars — will use ExpandableSnippet
      const longText = humanVal.length > 100;
      nodes.push({ kind: "field", label, value: humanVal, longText, indent: !!groupKey });
    }
    if (i < lines.length - 1) nodes.push({ kind: "spacer" });
  }
  return nodes;
}

/** React component to render structured toon nodes with ExpandableSnippet for long text. */
function ToonView({ nodes }: { nodes: ToonNode[] }) {
  return (
    <div className="text-[11px] font-mono text-fg-muted leading-relaxed">
      {nodes.map((n, i) => {
        if (n.kind === "spacer") return <div key={i} className="h-2" />;
        if (n.kind === "group") return <div key={i} className="text-fg-strong font-semibold mt-0.5">[{n.label}]</div>;
        if (n.kind === "field") {
          return (
            <div key={i} className={n.indent ? "pl-4" : ""}>
              <span className="text-fg-fainter">{n.label}: </span>
              {n.longText ? <ExpandableSnippet text={n.value} /> : <span className="whitespace-pre-wrap break-words">{n.value}</span>}
            </div>
          );
        }
        // list
        return (
          <div key={i} className={n.indent ? "pl-4" : ""}>
            <span className="text-fg-fainter">{n.label}:</span>
            <ExpandableList items={n.items} />
          </div>
        );
      })}
    </div>
  );
}

// ── File list rendering (list_dir, sync_up, sync_down) ─────────────────

type FileEntry = { name: string; bytes?: number; isDir?: boolean };

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

/** File type icon by extension. */
function fileIcon(name: string, isDir?: boolean): string {
  if (isDir || name.endsWith("/")) return "📁";
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const iconMap: Record<string, string> = {
    js: "📜", jsx: "⚛️", ts: "📜", tsx: "⚛️",
    py: "🐍", rb: "💎", rs: "🦀", go: "🐹",
    json: "📄", yaml: "📄", yml: "📄", toml: "📄",
    md: "📝", txt: "📃", csv: "📊", tsv: "📊",
    html: "🌐", xml: "📄", css: "🎨", scss: "🎨",
    png: "🖼️", jpg: "🖼️", jpeg: "🖼️", gif: "🖼️", webp: "🖼️", svg: "🖼️",
    mp4: "🎬", mp3: "🎵", wav: "🎵",
    pdf: "📕", zip: "📦", tar: "📦", gz: "📦",
    sh: "⚡", bash: "⚡", zsh: "⚡",
  };
  return iconMap[ext] || "📄";
}

/** Clean a file path for display: strip workspace:/// prefix, keep readable name. */
function cleanFilePath(p: string): string {
  return p
    .replace(/^workspace:\/+/, "")
    .replace(/^file:\/+/, "")
    .replace(/^[/\\]+/, "");
}

/** Parse file list text (list_dir format or sync_up JSON). */
function parseFiles(text: string): FileEntry[] | null {
  const trimmed = text.trim();

  // Try JSON first (sync_up / bridge result)
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && Array.isArray(parsed.files)) {
        return parsed.files.map((f: unknown): FileEntry => {
          const obj = f as Record<string, unknown>;
          return {
            name: cleanFilePath(String(obj.path ?? obj.name ?? "")),
            bytes: typeof obj.bytes === "number" ? obj.bytes : (typeof obj.size === "number" ? obj.size : undefined),
          };
        }).filter((f: FileEntry) => f.name);
      }
    } catch { /* fall through */ }
  }

  // Try line-oriented format: "workspace:///xxx.yaml  (247 bytes)" or "filename.ext  128 bytes"
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  const entries: FileEntry[] = [];
  for (const line of lines) {
    // Pattern: <path> (<N> bytes)   or   <path>  <N> bytes
    const m = line.match(/^(.+?)\s+\(?(\d+)\s+bytes\)?$/i);
    if (m) {
      entries.push({ name: cleanFilePath(m[1].trim()), bytes: Number(m[2]) });
      continue;
    }
    // Pattern: directory marker like "<path>/"
    const dirMatch = line.match(/^(.+?)\/\s*$/);
    if (dirMatch) {
      entries.push({ name: cleanFilePath(dirMatch[1]), isDir: true });
      continue;
    }
    // Just a path?
    if (/^[\w./\\:-]+$/.test(line)) {
      entries.push({ name: cleanFilePath(line) });
    }
  }
  return entries.length > 0 ? entries : null;
}

function FilesView({ text }: { text: string }) {
  const entries = parseFiles(text);
  if (!entries || entries.length === 0) {
    // Not a directory listing — show the raw text, but capped. A
    // stored tool result can be hundreds of thousands of characters;
    // rendering it whole freezes the tab long before it is readable.
    return (
      <pre className="whitespace-pre-wrap break-all text-[11px] text-fg-muted font-mono">
        {truncate(text, TOOL_RESULT_DISPLAY_CHARS)}
      </pre>
    );
  }
  // Sort: directories first, then by name
  const sorted = [...entries].sort((a, b) => {
    if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const totalBytes = sorted.reduce((s, f) => s + (f.bytes || 0), 0);
  return (
    <div className="text-[11px] font-mono">
      <div className="text-fg-fainter text-[10px] mb-1">
        {sorted.length} {sorted.length === 1 ? "item" : "items"}{totalBytes > 0 ? ` · ${fmtBytes(totalBytes)}` : ""}
      </div>
      <div className="divide-y divide-border-subtle/40">
        {sorted.map((f, i) => (
          <div key={i} className="flex items-baseline gap-2 py-0.5">
            <span className="text-[12px] leading-none">{fileIcon(f.name, f.isDir)}</span>
            <span className="flex-1 text-fg-muted break-all">{f.name}</span>
            {f.bytes !== undefined && (
              <span className="text-fg-fainter text-[10px] tabular-nums shrink-0">{fmtBytes(f.bytes)}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Recall tool rendering ─────────────────────────────────────────

type RecallEntry =
  | { kind: "turn"; n: number; role: "USER" | "ASSISTANT" | "TOOL" }
  | { kind: "text"; content: string }
  | { kind: "toolCall"; name: string; id: string; args: string }
  | { kind: "toolResult"; name: string; id: string; content: string };

/** Split a comma-separated args string into one line per key. */
function splitRecallArgs(args: string): string {
  const fields = args.split(/,\s+(?=\w[\w.-]*:)/);
  return fields.map((f) => f.trim()).filter(Boolean).join("\n");
}

function parseRecall(text: string): RecallEntry[] {
  const entries: RecallEntry[] = [];
  const lines = text.split("\n");
  let bufText: string[] = [];
  const flushText = () => {
    if (bufText.length === 0) return;
    const content = bufText.join("\n").trim();
    bufText = [];
    if (content) entries.push({ kind: "text", content });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Turn marker: ─── turn N: ROLE ───
    const turnMatch = line.match(/^─{3}\s*turn\s+(\d+):\s*(USER|ASSISTANT|TOOL)\s*─{3}/i);
    if (turnMatch) {
      flushText();
      entries.push({
        kind: "turn",
        n: Number(turnMatch[1]),
        role: turnMatch[2].toUpperCase() as "USER" | "ASSISTANT" | "TOOL",
      });
      i++;
      continue;
    }
    // Tool call: [toolCall name(id=xxx)] args-on-next-line-or-same
    const callMatch = line.match(/^\[toolCall\s+([\w.-]+)\(id=([^)]+)\)\]\s*(.*)$/);
    if (callMatch) {
      flushText();
      const name = callMatch[1];
      const id = callMatch[2];
      const argLines: string[] = [];
      if (callMatch[3].trim()) argLines.push(callMatch[3].trim());
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (/^─{3}/.test(next) || /^\[tool(Call|Result)\s/.test(next)) break;
        if (next.trim()) argLines.push(next);
        i++;
      }
      entries.push({ kind: "toolCall", name, id, args: argLines.join("\n") });
      continue;
    }
    // Tool result: [toolResult name(id=xxx)] result-content
    const resultMatch = line.match(/^\[toolResult\s+([\w.-]+)\(id=([^)]+)\)\]\s*(.*)$/);
    if (resultMatch) {
      flushText();
      const name = resultMatch[1];
      const id = resultMatch[2];
      const bodyLines: string[] = [];
      if (resultMatch[3].trim()) bodyLines.push(resultMatch[3].trim());
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (/^─{3}/.test(next) || /^\[tool(Call|Result)\s/.test(next)) break;
        bodyLines.push(next);
        i++;
      }
      entries.push({ kind: "toolResult", name, id, content: bodyLines.join("\n").trim() });
      continue;
    }
    bufText.push(line);
    i++;
  }
  flushText();
  return entries;
}

/** Pair up toolResult entries with their matching toolCall by id. */
function mergeRecallEntries(entries: RecallEntry[]): RecallEntry[] {
  const resultById = new Map<string, string>();
  for (const e of entries) {
    if (e.kind === "toolResult") resultById.set(e.id, e.content);
  }
  // Return turns + text + toolCalls (with results attached); drop standalone toolResults
  // and drop empty TOOL turn markers that only wrapped a toolResult (now attached above).
  return entries.filter((e) => e.kind !== "toolResult");
}

/** Compact ToolCallRow for recall — shares styling with main-chat ToolCallRow */
function RecallToolCallRow({ name, args, result }: { name: string; args: string; result?: string }) {
  const [expanded, setExpanded] = useState(false);
  const argsLines = splitRecallArgs(args);
  const argPreview = argsLines.split("\n")[0] || "";
  const hasMore = argsLines.includes("\n") || !!result;

  return (
    <div className="rounded-lg bg-bg-surface/60 border border-border-subtle/40 text-[12px] max-w-full overflow-hidden">
      <button
        type="button"
        onClick={() => hasMore && setExpanded((v) => !v)}
        className={"w-full flex items-center gap-2 px-3 py-1.5 text-left " +
          (hasMore ? "hover:bg-bg-surface/80 cursor-pointer" : "cursor-default")}
      >
        <span className="text-fg-fainter text-[11px]">→</span>
        <span className="font-mono text-fg-strong">{name}</span>
        {!expanded && argPreview && (
          <span className="text-fg-fainter font-mono text-[11px] truncate flex-1">
            {argPreview}{argsLines.includes("\n") ? "…" : ""}
          </span>
        )}
        {hasMore && (
          <span className="text-fg-fainter text-[10px] ml-auto">
            {expanded ? "▲" : "▼"}
          </span>
        )}
      </button>
      {expanded && (
        <>
          {argsLines && (
            <div className="px-3 pb-1.5 pl-7 text-fg-muted font-mono text-[11px] whitespace-pre-wrap break-words">
              {argsLines}
            </div>
          )}
          {result && (
            <div className="border-t border-border-subtle/40 px-3 py-1.5 pl-7 text-fg-muted font-mono text-[11px]">
              {result.length > 300
                ? <ExpandableSnippet text={result} />
                : <div className="whitespace-pre-wrap break-words">{result}</div>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Parse <!--inbox-events:[...]--> from a text blob. Returns parsed events + remaining text.
 *  Also strips any trailing <system-note>...</system-note> wrapper that only exists to
 *  tell the agent how to acknowledge the inbox event — user-irrelevant noise. */
/** Extract `[pinned task: Title]...[\/pinned]` blocks from user message text. */
/**
 * Split a user message into the pinned references the user selected and
 * the text they actually typed.
 *
 * Two shapes reach here:
 *   [pinned task: …]        background the model should know about
 *   <send-to contact="…">   an instruction to deliver the message
 *
 * Both are scaffolding the composer adds. Rendering them raw put
 * "<send-to contact=\"张三\"> The user's message below is addressed
 * to…" in the middle of a bubble where the user had only typed
 * "@张三 今天天气怎么样". The chip that replaces them carries the same
 * information in the same visual language as the other pins.
 */
/**
 * One reference chip in a message bubble's pin row.
 *
 * Each kind gets its own glyph so the row is scannable without reading
 * labels — a file, a folder, a worker, a board and a datasource are
 * different things to a reader even though they all end up in the same
 * "context the user attached" list.
 *
 * Contacts are NOT rendered here: an addressee is a different idea from
 * a reference, and the caller gives it its own inline treatment.
 */
const PIN_ICONS: Record<string, React.ReactNode> = {
  file: <FileText size={11} />,
  folder: <Folder size={11} />,
  task: <ListTodo size={11} />,
  message: <MessageSquare size={11} />,
  worker: <Bot size={11} />,
  board: <Globe size={11} />,
  datasource: <Cylinder size={11} />,
};

function PinnedChip({
  pin,
  t,
}: {
  pin: { kind: string; label: string };
  t: (k: string) => string;
}) {
  const icon = PIN_ICONS[pin.kind];
  return (
    <span
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-accent/20 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent"
      title={pin.label}
    >
      {icon && <span className="flex-shrink-0">{icon}</span>}
      <span className="min-w-0 truncate">{pin.label}</span>
    </span>
  );
}

function extractPinnedContext(text: string): { pins: { kind: string; label: string }[]; text: string } {
  const pins: { kind: string; label: string }[] = [];

  // <send-to contact="张三">…</send-to> → a contact pin labelled "@张三"
  const sendToRe = /<send-to contact="([^"]+)">[\s\S]*?<\/send-to>/g;
  let match: RegExpExecArray | null;
  while ((match = sendToRe.exec(text)) !== null) {
    pins.push({ kind: "contact", label: `@${match[1]!}` });
  }
  let cleaned = text.replace(/<send-to contact="[^"]+">[\s\S]*?<\/send-to>\s*/g, "");

  const re = /\[pinned (\w+): ([^\]]+)\][\s\S]*?\[\/pinned\]/g;
  while ((match = re.exec(cleaned)) !== null) {
    pins.push({ kind: match[1]!, label: match[2]! });
  }
  cleaned = cleaned.replace(/\[pinned \w+: [^\]]+\][\s\S]*?\[\/pinned\]\s*/g, "");

  return { pins, text: cleaned.trim() };
}

function extractInboxEvents(text: string): { events: Array<{ kind: string; text: string; source?: string; firedAt?: string; scheduleType?: string; title?: string }>; rest: string } {
  const match = text.match(/<!--\s*inbox-events:(\[.*?\])\s*-->/s);
  if (!match) return { events: [], rest: text };
  try {
    const parsed = JSON.parse(match[1]);
    if (Array.isArray(parsed)) {
      let rest = (text.slice(0, match.index!) + text.slice(match.index! + match[0].length)).trim();
      // Strip <system-note>...</system-note> blocks — these are agent-only instructions
      rest = rest.replace(/<system-note>[\s\S]*?<\/system-note>/g, "").trim();
      // Also handle unclosed <system-note> ... (e.g. truncated / malformed)
      rest = rest.replace(/<system-note>[\s\S]*$/g, "").trim();
      return { events: parsed, rest };
    }
  } catch { /* fall through */ }
  return { events: [], rest: text };
}

function RecallView({ text }: { text: string }) {
  const rawEntries = parseRecall(text);
  if (rawEntries.length === 0) {
    return (
      <pre className="whitespace-pre-wrap text-[11px] text-fg-muted">
        {truncate(text, TOOL_RESULT_DISPLAY_CHARS)}
      </pre>
    );
  }

  // Map toolResult content by id so we can attach to the matching toolCall
  const resultById = new Map<string, string>();
  for (const e of rawEntries) {
    if (e.kind === "toolResult") resultById.set(e.id, e.content);
  }

  // Group entries by turn, filtering out standalone toolResults (merged into calls)
  const entries = mergeRecallEntries(rawEntries);
  const turns: Array<{ n: number; role: "USER" | "ASSISTANT" | "TOOL"; body: RecallEntry[] }> = [];
  let current: typeof turns[0] | null = null;
  for (const e of entries) {
    if (e.kind === "turn") {
      current = { n: e.n, role: e.role, body: [] };
      turns.push(current);
    } else if (current) {
      current.body.push(e);
    }
  }
  // Drop empty TOOL turns — their results now live under the ASSISTANT turn's toolCall
  const nonEmptyTurns = turns.filter((t) => !(t.role === "TOOL" && t.body.length === 0));

  return (
    <div className="flex flex-col gap-4">
      {nonEmptyTurns.map((turn, i) => {
        const isUser = turn.role === "USER";
        const isAssistant = turn.role === "ASSISTANT";
        const textParts = turn.body.filter((e) => e.kind === "text");
        const toolCalls = turn.body.filter((e): e is Extract<RecallEntry, { kind: "toolCall" }> => e.kind === "toolCall");
        const combinedText = textParts.map((e) => e.kind === "text" ? e.content : "").join("\n\n").trim();

        return (
          <div key={i} className={isUser ? "flex justify-end" : "flex justify-start"}>
            <div className={`flex min-w-0 flex-col ${isUser ? "items-end" : "items-start"}`}>
              {/* Turn label — same visual language as main chat */}
              <div className="mb-1 flex items-center gap-1.5 text-xs uppercase tracking-wider text-fg-faint">
                {isUser
                  ? <User size={11} />
                  : <img src="/classical/tianshu-avatar.png" alt="" className="h-5 w-5 rounded-full object-cover" />}
                <span>{isUser ? "you" : "tianshu"}</span>
                <span className="text-fg-fainter normal-case">· turn {turn.n}</span>
              </div>

              {/* Message bubble — uses main-chat .user-bubble / .ai-bubble classes */}
              {combinedText && (() => {
                // Extract any inbox-events marker from the text
                const { events: inboxEvents, rest: cleanText } = isUser
                  ? extractInboxEvents(combinedText)
                  : { events: [], rest: combinedText };
                return (
                  <>
                    {inboxEvents.length > 0 && (
                      <div className="flex flex-col gap-1.5 w-full">
                        {inboxEvents.map((e, j) => (
                          <EventCard
                            key={j}
                            event={{
                              type: deriveEventType(e),
                              title: e.title || (e.kind === "a2a_message" ? `From ${(e as any).meta?.sender || "Remote Agent"}` : e.source === "cron" ? "Scheduled Event" : "Notification"),
                              body: stripSystemPrefix(e.text),
                              firedAt: e.firedAt,
                              scheduleType: e.scheduleType,
                              files: Array.isArray((e as any).meta?.files) ? (e as any).meta.files : undefined,
                            }}
                          />
                        ))}
                      </div>
                    )}
                    {cleanText && (
                      <div className={`relative ${isUser ? "user-bubble" : "ai-bubble"}`}>
                        <div
                          className={
                            "prose prose-sm w-full overflow-x-auto rounded-xl px-4 py-3 text-[14px] leading-relaxed max-w-none " +
                            (isUser
                              ? "bg-brand-500/10 text-fg-default"
                              : "bg-bg-elevated/40 text-fg-default")
                          }
                        >
                          {cleanText.length > 500
                            ? <ExpandableSnippet text={cleanText} />
                            : <div className="whitespace-pre-wrap break-words">{cleanText}</div>}
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}

              {/* Tool calls — same layout as main-chat ToolCallRow placement */}
              {toolCalls.length > 0 && (
                <div className={`mt-1.5 flex w-full min-w-0 flex-col gap-1 ${isUser ? "items-end" : "items-start"}`}>
                  {toolCalls.map((e, j) => (
                    <RecallToolCallRow
                      key={j}
                      name={e.name}
                      args={e.args}
                      result={resultById.get(e.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function formatToon(text: string, maxLen: number, t: T = translate): string {
  // Kept as string for backward compat with non-React callers.
  // React callers should use parseToon + ToonView.
  void maxLen;
  const nodes = parseToon(text, t);
  if (!nodes) return text;
  return nodes.map((n) => {
    if (n.kind === "spacer") return "";
    if (n.kind === "group") return `[${n.label}]`;
    if (n.kind === "field") return (n.indent ? "  " : "") + `${n.label}: ${n.value}`;
    return (n.indent ? "  " : "") + `${n.label}:\n` + n.items.map((it) => `  • ${it}`).join("\n");
  }).join("\n");
}

// ── Search result parser ────────────────────────────────────────

interface SearchResultItem {
  title: string;
  url: string;
  domain: string;
  date?: string;
  snippet?: string;
}

/**
 * Parse web_search structured text output:
 *   "N results from brave for \"query\":\n\n1. Title\n   url (date)\n   snippet"
 * Also tries JSON with data.results array.
 */
function parseSearchResults(text: string): SearchResultItem[] {
  const trimmed = text.trim();

  // Try JSON first — result may have { data: { results: [...] } }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed?.data?.results && Array.isArray(parsed.data.results)) {
      return parsed.data.results.map((r: Record<string, unknown>) => ({
        title: String(r.title ?? ""),
        url: String(r.url ?? ""),
        domain: extractDomain(String(r.url ?? "")),
        date: r.publishedDate ? String(r.publishedDate).split("T")[0] : undefined,
        snippet: r.content ? stripSnippetNoise(String(r.content)) : undefined,
      }));
    }
  } catch { /* not JSON */ }

  // Parse the numbered text format:
  // 1. Title
  //    https://url (2026-10-06T...)
  //    Snippet text...
  const items: SearchResultItem[] = [];
  // Split on numbered entries: "1. ", "2. ", etc.
  const blocks = trimmed.split(/(?:^|\n)\d+\.\s+/).filter(Boolean);
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    const title = lines[0];
    // Second line should be URL (possibly with date in parens)
    let url = "";
    let date: string | undefined;
    let snippetStart = 1;
    if (lines.length > 1) {
      const urlLine = lines[1];
      const urlMatch = urlLine.match(/^(https?:\/\/\S+)/);
      if (urlMatch) {
        url = urlMatch[1];
        const dateMatch = urlLine.match(/\((\d{4}-\d{2}-\d{2})/); 
        if (dateMatch) date = dateMatch[1];
        snippetStart = 2;
      }
    }
    const snippet = stripSnippetNoise(lines.slice(snippetStart).join(" ")) || undefined;
    if (title && !title.match(/^\d+ results? from/)) {
      items.push({ title, url, domain: extractDomain(url), date, snippet });
    }
  }
  return items;
}

/** Strip markdown/HTML noise from search snippets. */
function stripSnippetNoise(s: string): string {
  return s
    // Remove markdown headings: # Title
    .replace(/^#+\s+/gm, "")
    // Remove markdown links: [text](url) → text
    .replace(/\[([^\]]*?)\]\(https?:\/\/[^)]+\)/g, "$1")
    // Remove bare ](url) fragments
    .replace(/\]\(https?:\/\/[^)]*\)/g, "")
    // Remove standalone URLs
    .replace(/https?:\/\/\S+/g, "")
    // Remove metadata prefixes: Author: ... Published: ... Source: ... Language: ..
    .replace(/\b(?:Author|Published|Source|Language):\s*\S+/g, "")
    // Collapse whitespace
    .replace(/\s{2,}/g, " ")
    .trim();
}

function extractDomain(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

/** List with click-to-expand. Shows first 3 items by default when total > 5. */
function ExpandableList({ items, threshold = 5, preview = 3 }: { items: string[]; threshold?: number; preview?: number }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const needsCollapse = items.length > threshold;
  const shown = needsCollapse && !expanded ? items.slice(0, preview) : items;
  const hidden = items.length - shown.length;
  return (
    <div className="pl-4">
      {shown.map((item, j) => (
        <div key={j}>• {item}</div>
      ))}
      {needsCollapse && (
        <div
          className="text-link text-[10px] cursor-pointer mt-0.5"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t("chat.expandLess" as TranslationKey) : `${t("chat.expandMore" as TranslationKey)} (${hidden})`}
        </div>
      )}
    </div>
  );
}

/** Snippet with click-to-expand. Shows 2 lines by default, full text on click. */
function ExpandableSnippet({ text }: { text: string }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const isLong = text.length > 120;
  return (
    <div
      className={"text-[11px] text-fg-fainter mt-0.5" + (isLong && !expanded ? " cursor-pointer" : "")}
      onClick={isLong ? () => setExpanded((v) => !v) : undefined}
    >
      <span className={!expanded && isLong ? "line-clamp-2" : ""}>{text}</span>
      {isLong && !expanded && <span className="text-link text-[10px] ml-1">{t("chat.expandMore" as TranslationKey)}</span>}
      {isLong && expanded && <span className="text-link text-[10px] ml-1 cursor-pointer">{t("chat.expandLess" as TranslationKey)}</span>}
    </div>
  );
}

/** Regex matching bridge-screenshots paths in tool result text. */
const SCREENSHOT_RE = /bridge-screenshots\/[\w.-]+\.(?:png|jpg|jpeg|webp|gif)/g;

/** Regex matching generated-images paths (from generate_image host tool). */
const GENERATED_IMAGE_RE = /generated-images\/([\w.-]+\.(?:png|jpg|jpeg|webp|gif))/g;

// ── Vertical ticker for collapsed tool-call summaries ──────────────



// ── Render-type-aware tool call detail view ─────────────────

// ── Config-driven input renderers ───────────────────────────────

/** Filter + relabel args according to the display config. */
function filterArgs(
  args: Record<string, unknown>,
  cfg?: ResolvedToolDisplay["input"],
): Record<string, unknown> {
  let entries = Object.entries(args).filter(([k]) => !k.startsWith("_"));
  if (cfg?.pick) {
    const pickSet = new Set(cfg.pick);
    entries = entries.filter(([k]) => pickSet.has(k));
  }
  if (cfg?.omit) {
    const omitSet = new Set(cfg.omit);
    entries = entries.filter(([k]) => !omitSet.has(k));
  }
  return Object.fromEntries(entries);
}

function formatKeyValueArgs(
  args: Record<string, unknown>,
  labels?: Record<string, string>,
): string {
  const entries = Object.entries(args).filter(([k]) => !k.startsWith("_"));
  if (entries.length === 0) return "(no arguments)";
  return entries
    .map(([k, v]) => {
      const label = labels?.[k] ?? k;
      const val = typeof v === "string" ? v : JSON.stringify(v);
      return `${label}: ${val.length > 200 ? val.slice(0, 197) + "…" : val}`;
    })
    .join("\n");
}

/** Extract a specific field from a JSON result string. */
function extractResultField(text: string, field: string): string {
  try {
    const parsed = JSON.parse(text.trim());
    if (parsed && typeof parsed === "object" && field in parsed) {
      const val = parsed[field];
      return typeof val === "string" ? val : JSON.stringify(val, null, 2);
    }
  } catch { /* fall through */ }
  return text;
}

/** Render input block according to display config. */
function ConfiguredInputRenderer({
  args,
  cfg,
  toolName,
}: {
  args: Record<string, unknown>;
  cfg: NonNullable<ResolvedToolDisplay["input"]>;
  toolName?: string;
}) {
  const t = useT();
  if (cfg.format === "hidden") return null;

  const filteredArgs = filterArgs(args, cfg);

  if (cfg.format === "terminal") {
    const cmd = typeof filteredArgs.command === "string" ? filteredArgs.command : formatArgsText(filteredArgs, toolName, t);
    return (
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[#0d0d0d] px-3 py-2 text-[11px] font-mono">
        <span className="text-[#98c379]">$ </span>
        <span className="text-[#e5c07b]">{cmd}</span>
      </pre>
    );
  }

  if (cfg.format === "sql") {
    // Show the SQL query prominently — extract from query/sql/cypher param
    const sqlParam = filteredArgs.query ?? filteredArgs.sql ?? filteredArgs.cypher ?? "";
    const sqlText = typeof sqlParam === "string" ? sqlParam : JSON.stringify(sqlParam);
    const otherArgs = Object.fromEntries(
      Object.entries(filteredArgs).filter(([k]) => k !== "query" && k !== "sql" && k !== "cypher"),
    );
    const hasOther = Object.keys(otherArgs).length > 0;
    return (
      <div className="flex flex-col gap-0.5">
        {hasOther && (
          <pre className="max-h-16 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
            {formatKeyValueArgs(otherArgs, cfg.labels)}
          </pre>
        )}
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[#0d0d0d] px-3 py-1.5 text-[11px] font-mono text-[#e5c07b]">
          {sqlText}
        </pre>
      </div>
    );
  }

  if (cfg.format === "code") {
    return (
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[#0d0d0d] px-3 py-1.5 text-[11px] font-mono text-[#abb2bf]">
        {formatArgsText(filteredArgs, toolName, t)}
      </pre>
    );
  }

  // "key-value" (default for config-driven)
  return (
    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
      {formatKeyValueArgs(filteredArgs, cfg.labels)}
    </pre>
  );
}

/** Render output block according to display config. */
function ConfiguredOutputRenderer({
  text,
  failed,
  cfg,
}: {
  text: string;
  failed: boolean;
  cfg: NonNullable<ResolvedToolDisplay["output"]>;
}) {
  const t = useT();
  const displayText = cfg.extract ? extractResultField(text, cfg.extract) : formatResultText(text, undefined, t);

  if (cfg.format === "terminal") {
    return (
      <pre
        className={"max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg px-3 py-2 text-[11px] font-mono leading-relaxed " +
          (failed ? "bg-[#0d0d0d] text-[#e06c75]" : "bg-[#0d0d0d] text-[#abb2bf]")}
      >
        {displayText}
      </pre>
    );
  }

  if (cfg.format === "files") {
    return (
      <div className={"max-h-80 overflow-auto rounded-lg px-3 py-2 " +
        (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}
      >
        <FilesView text={text} />
      </div>
    );
  }

  if (cfg.format === "markdown") {
    return (
      <div
        className={"max-h-64 overflow-auto rounded-lg px-3 py-2 text-xs prose prose-sm prose-invert max-w-none " +
          (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}
        dangerouslySetInnerHTML={{ __html: displayText }}
      />
    );
  }

  if (cfg.format === "table") {
    // Try to parse as JSON with columns/rows structure
    try {
      const data = JSON.parse(text.trim());
      const rows: Record<string, unknown>[] = Array.isArray(data)
        ? data
        : Array.isArray(data?.rows)
          ? data.rows
          : null;
      if (rows && rows.length > 0) {
        const columns = Array.isArray(data?.columns)
          ? (data.columns as string[])
          : Object.keys(rows[0] as object);
        return (
          <div className={"max-h-64 overflow-auto rounded-lg text-[11px] font-mono " +
            (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}
          >
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b border-border-subtle">
                  {columns.map((col) => (
                    <th key={col} className="px-2 py-1 text-left text-fg-muted font-medium">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 50).map((row, i) => (
                  <tr key={i} className="border-b border-border-subtle/50">
                    {columns.map((col) => {
                      const val = (row as Record<string, unknown>)[col];
                      const cellText = val == null ? "" : typeof val === "string" ? val : JSON.stringify(val);
                      return (
                        <td key={col} className="px-2 py-0.5 text-fg-fainter max-w-[200px] truncate" title={cellText}>
                          {cellText}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length > 50 && (
              <div className="px-2 py-1 text-fg-fainter text-[10px]">…{rows.length - 50} more rows</div>
            )}
          </div>
        );
      }
    } catch { /* fall through to plain */ }
    // Fallback to plain for unparseable results
    return (
      <pre className={"max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg px-2 py-1 text-[11px] font-mono " +
        (failed ? "bg-rose-950/40 text-danger" : "bg-bg-surface/60 text-fg-muted")}
      >
        {displayText}
      </pre>
    );
  }

  if (cfg.format === "json") {
    // Pretty-print JSON
    let pretty = displayText;
    try {
      pretty = JSON.stringify(JSON.parse(displayText.trim()), null, 2);
    } catch { /* keep raw */ }
    return (
      <pre className={"max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg px-2 py-1 text-[11px] font-mono " +
        (failed ? "bg-rose-950/40 text-danger" : "bg-[#0d0d0d] text-[#abb2bf]")}
      >
        {pretty}
      </pre>
    );
  }

  if (cfg.format === "code") {
    return (
      <pre className={"max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg px-3 py-1.5 text-[11px] font-mono " +
        (failed ? "bg-rose-950/40 text-danger" : "bg-[#0d0d0d] text-[#abb2bf]")}
      >
        {displayText}
      </pre>
    );
  }

  // "plain" (default)
  return (
    <pre className={"max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg px-2 py-1 text-[11px] font-mono " +
      (failed ? "bg-rose-950/40 text-danger" : "bg-bg-surface/60 text-fg-muted")}
    >
      {displayText}
    </pre>
  );
}

/** Renders a tool call's input + output based on plugin display config or inferRender(). */
function ToolCallDetail({ call, failed }: { call: MergedToolCall; failed: boolean }) {
  const t = useT();
  // Try plugin-declared display config first.
  const displayConfig = getToolDisplay(call.name);

  if (displayConfig) {
    const resultText = call.result ? call.result.text : "";
    // Full terminal mode: both input and output are terminal-style
    if (displayConfig.input?.format === "terminal" && displayConfig.output?.format === "terminal") {
      const cmd = typeof call.arguments.command === "string" ? call.arguments.command : undefined;
      const output = call.result ? formatResultText(call.result.text, undefined, t) : "";
      return (
        <div className="ml-5 mt-0.5 mb-1 rounded-lg overflow-hidden border border-[#333] shadow-sm">
          <div className="flex items-center gap-1.5 px-3 py-1 bg-[#1a1a1a]">
            <span className="w-2.5 h-2.5 rounded-full bg-[#ff5f57]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#ffbd2e]" />
            <span className="w-2.5 h-2.5 rounded-full bg-[#28c840]" />
            <span className="ml-2 text-[10px] text-[#888] font-mono">terminal</span>
          </div>
          <pre className={"max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono leading-relaxed " +
            (failed ? "bg-[#0d0d0d] text-[#e06c75]" : "bg-[#0d0d0d] text-[#abb2bf]")}
          >
            {cmd && <><span className="text-[#98c379]">$ </span><span className="text-[#e5c07b]">{cmd}</span>{"\n"}</>}
            {output}
            {failed && call.result && "\n"}
            {failed && <span className="text-[#e06c75]">exit {(() => { try { const p = JSON.parse(call.result?.text ?? ""); return p.exit_code ?? 1; } catch { return 1; } })()}</span>}
          </pre>
        </div>
      );
    }
    // Mixed config: render input and output independently
    return (
      <div className="ml-5 mt-0.5 mb-1 flex flex-col gap-1">
        {displayConfig.input && (
          <ConfiguredInputRenderer args={call.arguments} cfg={displayConfig.input} toolName={call.name} />
        )}
        {!displayConfig.input && (
          <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
            {formatArgsText(call.arguments, call.name, t, { skipHumanize: true })}
          </pre>
        )}
        {call.result && displayConfig.output && (
          <ConfiguredOutputRenderer text={resultText} failed={failed} cfg={displayConfig.output} />
        )}
        {call.result && !displayConfig.output && (
          <pre className={"max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg px-2 py-1 text-[11px] font-mono " +
            (failed ? "bg-rose-950/40 text-danger" : "bg-bg-surface/60 text-fg-muted")}
          >
            {formatResultText(call.result.text, undefined, t)}
          </pre>
        )}
      </div>
    );
  }

  // ── Fallback: inferRender() for tools without a display config ──
  const renderType = inferRender(call.name);

  if (renderType === "terminal") {
    const cmd = typeof call.arguments.command === "string" ? call.arguments.command : undefined;
    const output = call.result ? formatResultText(call.result.text, undefined, t) : "";
    return (
      <div className="ml-5 mt-0.5 mb-1 rounded-lg overflow-hidden border border-[#333] shadow-sm">
        <div className="flex items-center gap-1.5 px-3 py-1 bg-[#1a1a1a]">
          <span className="w-2.5 h-2.5 rounded-full bg-[#ff5f57]" />
          <span className="w-2.5 h-2.5 rounded-full bg-[#ffbd2e]" />
          <span className="w-2.5 h-2.5 rounded-full bg-[#28c840]" />
          <span className="ml-2 text-[10px] text-[#888] font-mono">terminal</span>
        </div>
        <pre className={"max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono leading-relaxed " +
          (failed ? "bg-[#0d0d0d] text-[#e06c75]" : "bg-[#0d0d0d] text-[#abb2bf]")}
        >
          {cmd && <><span className="text-[#98c379]">$ </span><span className="text-[#e5c07b]">{cmd}</span>{"\n"}</>}
          {output}
          {failed && call.result && "\n"}
          {failed && <span className="text-[#e06c75]">exit {(() => { try { const p = JSON.parse(call.result?.text ?? ""); return p.exit_code ?? 1; } catch { return 1; } })()}</span>}
        </pre>
      </div>
    );
  }

  if (renderType === "markdown") {
    const rawResult = call.result?.text ?? "";
    // Try to parse structured search results: "N results from ... for ...:\n\n1. Title\n   url (date)\n   snippet"
    const searchResults = parseSearchResults(rawResult);
    return (
      <div className="ml-5 mt-0.5 mb-1 flex flex-col gap-1">
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
          {formatArgsText(call.arguments, call.name, t, { skipHumanize: true })}
        </pre>
        {searchResults.length > 0 ? (
          <div className={"max-h-80 overflow-auto rounded-lg px-3 py-2 text-xs " + (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}>
            {searchResults.map((r, i) => (
              <div key={i} className={i > 0 ? "mt-2 pt-2 border-t border-border-subtle/30" : ""}>
                <div className="font-medium text-fg-muted">{r.title}</div>
                <a href={r.url} target="_blank" rel="noopener noreferrer" className="text-[10px] text-link hover:underline truncate block">{r.domain}{r.date ? ` · ${r.date}` : ""}</a>
                {r.snippet && <ExpandableSnippet text={r.snippet} />}
              </div>
            ))}
          </div>
        ) : (
          rawResult && (
            <pre className={"max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg px-3 py-2 text-[11px] font-mono " +
              (failed ? "bg-rose-950/40 text-danger" : "bg-bg-surface/60 text-fg-muted")}
            >
              {formatResultText(rawResult, undefined, t)}
            </pre>
          )
        )}
      </div>
    );
  }

  // File viewer: read_file / write_file / edit_file
  if (renderType === "file") {
    const normalized = normalizeBridgeName(call.name);
    const fname = typeof call.arguments.path === "string"
      ? (call.arguments.path as string).split("/").pop() || (call.arguments.path as string)
      : "file";
    const lang = extToLang(fname);
    const isWrite = /write/i.test(normalized);
    const isEdit = /edit/i.test(normalized);
    const isDelete = /delete/i.test(normalized);

    // Input content (for write_file)
    const inputContent = isWrite ? extractFileContent(call.arguments) : undefined;
    // Edit file: show edits summary
    const edits = isEdit && Array.isArray(call.arguments.edits) ? call.arguments.edits as Array<{oldText?: string; newText?: string}> : undefined;

    // Output content (for read_file)
    const fileResult = call.result ? extractFileResultContent(call.result.text) : undefined;
    // Fallback result text for non-file-shaped results
    const fallbackResult = call.result && !fileResult ? formatResultText(call.result.text, undefined, t) : undefined;

    return (
      <div className="ml-5 mt-0.5 mb-1 rounded-lg overflow-hidden border border-[#333] shadow-sm">
        {/* File header bar */}
        <div className="flex items-center gap-2 px-3 py-1.5 bg-[#1a1a1a]">
          {(() => {
            const fExt = fname.includes(".") ? fname.split(".").pop()?.toLowerCase() ?? "" : "";
            const fSt = (fileIconStyles as Record<string, Record<string, unknown>>)[fExt] ?? {};
            return (
              <div className="w-5 h-6 shrink-0 file-icon-wrap">
                <ReactFileIcon extension={fExt} {...fSt} {...fileIconLabelFix(fSt)} />
              </div>
            );
          })()}
          <span className="text-[11px] text-[#ccc] font-mono font-medium">{fname}</span>
          {isDelete && <span className="text-[10px] text-rose-400">deleted</span>}
          {isEdit && <span className="text-[10px] text-amber-400">edited</span>}
          {fileResult && (
            <span className="text-[10px] text-[#666] font-mono ml-auto">{fileResult.bytes} bytes</span>
          )}
        </div>

        {/* Write: show content being written */}
        {isWrite && inputContent && (
          <pre className={"max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono leading-relaxed bg-[#0d0d0d] " +
            (lang === "json" ? "text-[#e5c07b]" : "text-[#abb2bf]")}
          >
            {inputContent.length > 2000 ? inputContent.slice(0, 2000) + "\n\n…(truncated)" : inputContent}
          </pre>
        )}

        {/* Write with no decodable content (binary) */}
        {isWrite && !inputContent && (
          <div className="px-3 py-1.5 text-[11px] text-[#666] font-mono bg-[#0d0d0d]">
            (binary content)
          </div>
        )}

        {/* Edit: show edits */}
        {isEdit && edits && edits.length > 0 && (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono leading-relaxed bg-[#0d0d0d] text-[#abb2bf]">
            {edits.map((e, i) => (
              <span key={i}>
                {i > 0 && "\n"}
                <span className="text-[#e06c75]">- {typeof e.oldText === "string" ? (e.oldText.length > 200 ? e.oldText.slice(0, 200) + "…" : e.oldText) : ""}</span>
                {"\n"}
                <span className="text-[#98c379]">+ {typeof e.newText === "string" ? (e.newText.length > 200 ? e.newText.slice(0, 200) + "…" : e.newText) : ""}</span>
              </span>
            ))}
          </pre>
        )}

        {/* Read: show file content */}
        {fileResult?.content && (
          <pre className={"max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono leading-relaxed bg-[#0d0d0d] " +
            (lang === "json" ? "text-[#e5c07b]" : "text-[#abb2bf]")}
          >
            {fileResult.content.length > 2000 ? fileResult.content.slice(0, 2000) + "\n\n…(truncated)" : fileResult.content}
          </pre>
        )}

        {/* Read: binary or no content */}
        {fileResult && !fileResult.content && (
          <div className="px-3 py-1.5 text-[11px] text-[#666] font-mono bg-[#0d0d0d]">
            {fileResult.bytes} bytes (binary)
          </div>
        )}

        {/* Delete: just show the header is enough */}

        {/* Non-file result fallback */}
        {fallbackResult && (
          <pre className={"max-h-48 overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[11px] font-mono bg-[#0d0d0d] " +
            (failed ? "text-[#e06c75]" : "text-[#abb2bf]")}
          >
            {fallbackResult}
          </pre>
        )}

        {/* Success/fail indicator for write/edit/delete */}
        {(isWrite || isEdit || isDelete) && call.result && (
          <div className={"px-3 py-1 text-[10px] font-mono border-t border-[#333] " +
            (failed ? "text-[#e06c75] bg-[#1a0a0a]" : "text-[#98c379] bg-[#0a1a0a]")}
          >
            {failed ? "✘ failed" : "✔ ok"}
          </div>
        )}
      </div>
    );
  }

  // "files" — structured file list (list_dir, sync_up, sync_down)
  if (renderType === "files") {
    return (
      <div className="ml-5 mt-0.5 mb-1 flex flex-col gap-1">
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
          {formatArgsText(call.arguments, call.name, t, { skipHumanize: true })}
        </pre>
        {call.result && (
          <div className={"max-h-80 overflow-auto rounded-lg px-3 py-2 " +
            (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}
          >
            <FilesView text={call.result.text} />
          </div>
        )}
      </div>
    );
  }

  // "recall" — structured turn-by-turn view
  if (renderType === "recall") {
    return (
      <div className="ml-5 mt-0.5 mb-1 flex flex-col gap-1">
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
          {formatArgsText(call.arguments, call.name, t, { skipHumanize: true })}
        </pre>
        {call.result && (
          <div className={"max-h-[32rem] overflow-auto rounded-lg px-3 py-2 " +
            (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}
          >
            <RecallView text={call.result.text} />
          </div>
        )}
      </div>
    );
  }

  // "plain" / "json" / fallback
  return (
    <div className="ml-5 mt-0.5 mb-1 flex flex-col gap-1">
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-surface/60 px-2 py-1 text-[11px] text-fg-fainter font-mono">
        {formatArgsText(call.arguments, call.name, t, { skipHumanize: true })}
      </pre>
      {call.result && (() => {
        // Try structured toon rendering first — supports collapsible long text
        const rawText = call.result.text.trim();
        let toonNodes: ToonNode[] | null = null;
        if (!rawText.startsWith("{")) {
          toonNodes = parseToon(rawText, t);
        } else {
          try {
            const parsed = JSON.parse(rawText);
            if (typeof parsed === "object" && parsed !== null && "text" in parsed && typeof parsed.text === "string") {
              toonNodes = parseToon(parsed.text, t);
            }
          } catch { /* fall through */ }
        }
        if (toonNodes && toonNodes.length > 0) {
          return (
            <div className={"max-h-80 overflow-auto rounded-lg px-3 py-2 " +
              (failed ? "bg-rose-950/40" : "bg-bg-surface/60")}
            >
              <ToonView nodes={toonNodes} />
            </div>
          );
        }
        return (
          <pre
            className={"max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg px-2 py-1 text-[11px] font-mono " +
              (failed ? "bg-rose-950/40 text-danger" : "bg-bg-surface/60 text-fg-muted")}
          >
            {formatResultText(call.result.text, undefined, t)}
          </pre>
        );
      })()}
    </div>
  );
}

// ── Per-step expandable row inside a tool group ─────────────

function ToolCallStepRow({ call }: { call: MergedToolCall }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const running = !call.result;
  const failed = !!call.result && !call.result.ok;
  const label = humanizeToolCall(call.name, call.arguments, t) || shortToolName(call.name);

  return (
    <div className="flex flex-col min-w-0">
      <button
        type="button"
        onClick={() => !running && setOpen((v) => !v)}
        className={"group flex w-full min-w-0 items-center gap-1.5 px-2 py-1 text-xs rounded-lg transition-colors " +
          (running ? "cursor-default" : "cursor-pointer hover:bg-bg-hover")}
      >
        {running && <Loader2 size={10} className="shrink-0 animate-spin text-accent" />}
        {failed && <XCircle size={10} className="shrink-0 text-rose-400" />}
        {!running && !failed && <CheckCircle2 size={10} className="shrink-0 text-emerald-500/60" />}
        <span className={running ? "text-accent font-medium" : failed ? "text-rose-400" : "text-fg-muted"}>
          {label}
        </span>
        <span className="text-fg-fainter font-mono text-[10px] ml-auto truncate max-w-[40%]" title={call.name}>
          {call.name}
        </span>
        {!running && (
          open
            ? <ChevronDown size={10} className="shrink-0 text-fg-fainter" />
            : <ChevronRight size={10} className="shrink-0 text-fg-fainter" />
        )}
      </button>
      {open && <ToolCallDetail call={call} failed={failed} />}
    </div>
  );
}

// ── Tool-call grouping for collapsed runs ──────────────────────────

/** True when a tool call has special visual rendering (screenshots,
 *  generated images, MCP-UI frames) and should NOT be folded into a
 *  collapsed group — it needs its own full-height row. */
function isRichToolCall(call: MergedToolCall): boolean {
  if (call.name === "send_message") return true;
  const txt = call.result?.text ?? "";
  if ((call.result?.ui?.length ?? 0) > 0) return true;
  if (SCREENSHOT_RE.test(txt)) { SCREENSHOT_RE.lastIndex = 0; return true; }
  const imgRe = new RegExp(GENERATED_IMAGE_RE.source);
  if (imgRe.test(txt)) return true;
  return false;
}

/** A batch of tool calls that were issued in the same LLM turn
 *  (parallel), or a single sequential call in its own turn. */
interface ToolBatch { calls: MergedToolCall[] }

/** A run of consecutive blocks that are either tool-call batches
 *  (groupable) or a single non-tool / rich-tool block. */
type BlockRun =
  | { kind: "tools"; batches: ToolBatch[] }
  | { kind: "single"; block: MergedAssistantBlock; index: number };

/** Group consecutive plain (non-rich) toolCall blocks into runs.
 *  Uses turnBoundary markers to separate parallel batches.
 *  Text blocks, rich tool calls, and lone tool calls stay as singles. */
function groupBlocks(blocks: MergedAssistantBlock[]): BlockRun[] {
  const runs: BlockRun[] = [];
  let batchBuf: MergedToolCall[] = [];   // current parallel batch
  let batchesBuf: ToolBatch[] = [];      // accumulated batches for current run

  const flushBatch = () => {
    if (batchBuf.length > 0) {
      batchesBuf.push({ calls: [...batchBuf] });
      batchBuf = [];
    }
  };
  const flushRun = () => {
    flushBatch();
    if (batchesBuf.length > 0) {
      runs.push({ kind: "tools", batches: [...batchesBuf] });
      batchesBuf = [];
    }
  };

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === "turnBoundary") {
      // Boundary between LLM turns — start a new batch within the
      // same run (sequential boundary between parallel groups).
      flushBatch();
      continue;
    }
    if (b.kind === "toolCall") {
      const tc = b as unknown as MergedToolCall;
      if (!isRichToolCall(tc)) {
        batchBuf.push(tc);
        continue;
      }
    }
    // Non-tool or rich-tool block — flush accumulated tools and
    // emit the block as a single.
    flushRun();
    runs.push({ kind: "single", block: b, index: i });
  }
  flushRun();
  return runs;
}

/** Collapsed group header for 2+ consecutive tool calls. */
// shortToolName imported from ../lib/humanize-tool

function ToolCallGroup({ batches }: { batches: ToolBatch[] }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const groupRef = useRef<HTMLDivElement>(null);
  const prevHeightRef = useRef(0);

  const allCalls = batches.flatMap((b) => b.calls);
  const errorCount = allCalls.filter((c) => c.result && !c.result.ok).length;
  const allDone = allCalls.every((c) => !!c.result);
  const runningIdx = allCalls.findIndex((c) => !c.result);

  // After every render: compare current height with the height stored
  // from the PREVIOUS render. If it shrank (tool group collapsed),
  // adjust scrollTop so the viewport doesn't jump up. Runs before
  // paint (useLayoutEffect), so the user never sees the jump.
  useLayoutEffect(() => {
    const el = groupRef.current;
    if (!el) return;
    const cur = el.offsetHeight;
    const prev = prevHeightRef.current;
    if (prev > 0 && cur < prev) {
      const sc = el.closest('[data-scroll-container]') as HTMLElement | null;
      if (sc) sc.scrollTop -= (prev - cur);
    }
    prevHeightRef.current = cur;
  });

  const summary = humanizeToolGroup(allCalls, t);

  // Progress: "2/5" style
  const doneCount = allCalls.filter((c) => !!c.result).length;
  const progressText = !allDone ? `${doneCount}/${allCalls.length}` : undefined;

  // Currently running step description
  const runningHint = runningIdx >= 0
    ? humanizeToolCall(allCalls[runningIdx].name, allCalls[runningIdx].arguments, t)
      || shortToolName(allCalls[runningIdx].name)
    : undefined;

  const headerIcon = !allDone ? (
    <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
  ) : errorCount > 0 ? (
    <XCircle size={13} className="shrink-0 text-rose-400" />
  ) : (
    <CheckCircle2 size={13} className="shrink-0 text-emerald-500/80" />
  );

  return (
    <div ref={groupRef} className="flex flex-col w-full min-w-0 my-0.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="group flex w-full min-w-0 select-none items-center gap-2 rounded-xl px-3 py-2 text-xs transition-all cursor-pointer bg-bg-surface hover:bg-bg-hover"
      >
        {headerIcon}
        <span className="min-w-0 flex-1 text-left truncate">
          {!allDone && runningHint ? (
            /* While running: show current step */
            <span className="text-accent font-medium">{runningHint}</span>
          ) : (
            /* Done: ticker cycles through all step labels */
            <span className="text-fg-muted">{summary}</span>
          )}
        </span>
        {progressText && (
          <span className="shrink-0 tabular-nums text-fg-fainter">{progressText}</span>
        )}
        {errorCount > 0 && (
          <span className="shrink-0 text-rose-400">
            {t("tool.nFailed", { n: errorCount })}
          </span>
        )}
        {expanded ? (
          <ChevronDown size={12} className="shrink-0 text-fg-fainter group-hover:text-fg-muted transition-colors" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-fg-fainter group-hover:text-fg-muted transition-colors" />
        )}
      </button>
      {expanded && (
        <div className="mt-1 flex flex-col gap-0.5 pl-2">
          {allCalls.map((c) => <ToolCallStepRow key={c.id} call={c} />)}
        </div>
      )}
    </div>
  );
}
/** Renders blocks with consecutive plain tool calls grouped into
 *  collapsible runs. Rich tool calls (screenshots/UI/images) and text
 *  blocks render individually as before. */
function GroupedBlocks({
  blocks,
  isUser,
  MarkdownBlock,
  proseInvert,
  isCurrentTurn,
}: {
  blocks: MergedAssistantBlock[];
  isUser: boolean;
  MarkdownBlock: React.ComponentType<{ children: string; noProse?: boolean }>;
  proseInvert: string;
  isCurrentTurn?: boolean;
}) {
  const toolDisplayMode = useChatStore((s) => s.toolDisplayMode);
  const shouldCompact = toolDisplayMode === "compact" && !isCurrentTurn;
  const runs = useMemo(() => groupBlocks(blocks), [blocks]);
  return (
    <div className={`flex w-full min-w-0 flex-col gap-1.5 ${isUser ? "items-end" : "items-start"}`}>
      {runs.map((run, ri) => {
        if (run.kind === "tools") {
          const allCalls = run.batches.flatMap((b) => b.calls);
          return (
            <AnimatePresence key={`tools-${ri}`} initial={false}>
              {allCalls.map((c) => {
                const keep = c.name === "send_message";
                const show = !shouldCompact || keep;
                if (!show) return null;
                return (
                  <motion.div
                    key={c.id}
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto", marginBottom: 4 }}
                    exit={{ opacity: 0, height: 0, marginBottom: 0, filter: "blur(5px)", scale: 0.94, transition: { duration: 0.5 } }}
                    transition={{ duration: 0.3, ease: [0.4, 0, 0.2, 1] }}
                    style={{ overflow: "hidden", transformOrigin: "top center" }}
                  >
                    <ToolCallRow call={c} />
                  </motion.div>
                );
              })}
            </AnimatePresence>
          );
        }
        if (run.block.kind === "toolCall") {
          const blockName = (run.block as { name?: string }).name;
          const show = blockName === "send_message" || !shouldCompact;
          if (!show) return (
            <AnimatePresence key={`b${run.index}`} initial={false}>
              {null}
            </AnimatePresence>
          );
          return (
            <AnimatePresence key={`b${run.index}`} initial={false}>
              <motion.div
                key={`b${run.index}-inner`}
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto", marginBottom: 6 }}
                exit={{ opacity: 0, height: 0, marginBottom: 0, filter: "blur(5px)", scale: 0.94, transition: { duration: 0.5 } }}
                transition={{ duration: 0.3, ease: [0.4, 0, 0.2, 1] }}
                style={{ overflow: "hidden", transformOrigin: "top center" }}
              >
                {renderAssistantBlock(run.block, run.index, isUser, MarkdownBlock, proseInvert)}
              </motion.div>
            </AnimatePresence>
          );
        }
        return <React.Fragment key={`r${ri}`}>{renderAssistantBlock(run.block, run.index, isUser, MarkdownBlock, proseInvert)}</React.Fragment>;
      })}
    </div>
  );
}

/** Strip the [System] Triggered at: ... prefix from cron text, keep only user message. */
function stripSystemPrefix(text: string): string {
  // Format: [System] Triggered at: <ts> | Job: "<title>" (<type>)\n\n<body>
  const m = text.match(/^\[System\] Triggered at:[^\n]*\n\n(.*)$/s);
  return m ? m[1].trim() : text;
}

/** Format UTC timestamp to friendly relative/absolute time. */
function formatEventTime(firedAt: string, dateLoc: string): string {
  try {
    const d = new Date(firedAt.replace(" ", "T").replace(" (UTC)", "Z"));
    if (isNaN(d.getTime())) return firedAt;
    const now = Date.now();
    const diff = now - d.getTime();
    if (diff < 60_000) return "Just now";
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
    return d.toLocaleDateString(dateLoc, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return firedAt;
  }
}

/** WeChat inbound message card — same style as user bubble but with
 *  a green WeChat icon + sender name label instead of "YOU". */
function SendMessageCard({ target, msg, hasVoice, hasFile, audioUrl, fileUrl, fileName, sentFiles, running, delivered, isError, errorText, topic }: {
  target: string; msg: string; hasVoice: boolean; hasFile: boolean;
  audioUrl?: string; fileUrl?: string; fileName?: string;
  sentFiles?: Array<{ path: string; name: string; size?: number }>;
  running: boolean; delivered: boolean; isError: boolean; errorText?: string;
  /** Conversation topic (A2A) — shown so an outbound message carries the
   *  same label the reply will carry. */
  topic?: string;
}) {
  const { MarkdownBlock } = useUiPrimitives();
  const t = useT();
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const togglePlay = useCallback(() => {
    if (!audioUrl) return;
    if (playing && audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      setPlaying(false);
      return;
    }
    audioRef.current = new Audio(audioUrl);
    audioRef.current.onended = () => setPlaying(false);
    audioRef.current.onerror = () => setPlaying(false);
    audioRef.current.play().catch(() => setPlaying(false));
    setPlaying(true);
  }, [audioUrl, playing]);

  return (
    <div className="my-1 max-w-[90%] rounded-lg border border-border-subtle overflow-hidden border-l-[3px] border-l-accent">
      {/* Header */}
      <div className="flex items-center gap-1.5 px-3 py-1.5 bg-accent/10 border-b border-accent/20">
        {hasVoice ? <Volume2 size={11} className="text-accent shrink-0" /> : hasFile ? <Paperclip size={11} className="text-accent shrink-0" /> : <Send size={11} className="text-accent shrink-0" />}
        <span className="text-[11px] font-medium text-accent">
          {hasVoice ? (target ? `\u8BED\u97F3\u53D1\u9001\u7ED9 ${target}` : "\u8BED\u97F3\u6D88\u606F") : hasFile ? (target ? `\u6587\u4EF6\u53D1\u9001\u7ED9 ${target}` : "\u53D1\u9001\u6587\u4EF6") : target ? `\u53D1\u9001\u7ED9 ${target}` : "Sent"}
        </span>
        {topic && (
          <span
            className="min-w-0 max-w-[50%] truncate text-[10px] text-fg-fainter"
            title={topic}
          >
            {t("topic.label")}{topic}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1">
          {running && <Loader2 size={10} className="animate-spin text-accent" />}
          {delivered && <CheckCircle2 size={10} className="text-accent" />}
          {isError && <XCircle size={10} className="text-danger" />}
        </span>
      </div>
      {/* Body */}
      <div className="px-3 py-2 text-[13px] leading-[1.5] text-fg-default bg-accent-faint">
        {hasVoice && audioUrl && (
          <button
            type="button"
            onClick={togglePlay}
            className="flex items-center gap-2 mb-1.5 px-2 py-1 rounded-md bg-accent/10 hover:bg-accent/20 transition-colors w-full text-left"
          >
            {playing
              ? <Pause size={14} className="text-accent shrink-0" />
              : <Play size={14} className="text-accent shrink-0" />}
            <span className="text-[11px] text-fg-muted">{playing ? "\u64AD\u653E\u4E2D\u2026 \u70B9\u51FB\u505C\u6B62" : "\u70B9\u51FB\u64AD\u653E\u8BED\u97F3"}</span>
          </button>
        )}
        {hasFile && (sentFiles && sentFiles.length > 0 ? sentFiles : fileUrl ? [{ path: fileUrl, name: fileName || "file" }] : []).map((sf, i) => {
            const url = sf.path.startsWith("/api/") || sf.path.startsWith("http") ? sf.path : `/api/p/files/raw?path=${encodeURIComponent(sf.path)}`;
            const fn = sf.name || "file";
            const ext = fn.includes(".") ? fn.split(".").pop()?.toLowerCase() ?? "" : "";
            const fStyles = (fileIconStyles as Record<string, Record<string, unknown>>)[ext] ?? {};
            const KB = 1024; const MB = KB * 1024;
            const sizeStr = sf.size != null ? (sf.size < KB ? `${sf.size} B` : sf.size < MB ? `${(sf.size / KB).toFixed(1)} KB` : `${(sf.size / MB).toFixed(1)} MB`) : ext.toUpperCase() || "FILE";
            return (
              <a
                key={sf.path || i}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                download={fn}
                className="flex items-center gap-3 mb-1.5 rounded-lg border border-border-subtle file-att-card px-3 py-2.5 min-w-[200px] max-w-[280px] hover:brightness-105 transition-all no-underline"
              >
                <div className="w-6 h-7 shrink-0 file-icon-wrap">
                  <ReactFileIcon extension={ext} {...fStyles} {...fileIconLabelFix(fStyles)} />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-fg-default">{fn}</div>
                  <div className="text-xs text-fg-faint mt-0.5">{sizeStr}</div>
                </div>
              </a>
            );
          })}
        <div className="prose prose-sm max-w-none dark:prose-invert prose-p:my-1 prose-li:my-0.5 prose-ol:my-1 prose-ul:my-1">
          <MarkdownBlock>{msg}</MarkdownBlock>
        </div>
      </div>
      {/* Error footer */}
      {isError && errorText && (
        <div className="px-3 py-1 text-[10px] text-danger/70 bg-red-950/20 border-t border-border-subtle">
          {errorText.slice(0, 120)}
        </div>
      )}
    </div>
  );
}

/** Agent (A2A) inbound message card — matches messenger contact card style */
function A2aInboundCard({
  name,
  text,
  attachments,
  topic,
  topicClosed,
}: {
  name: string;
  text: string;
  attachments?: WireAttachment[];
  topic?: string;
  topicClosed?: boolean;
}) {
  const { MarkdownBlock } = useUiPrimitives();
  let cleanText = text.replace(/^\[Agent\]\s*[^:]+:\s*/, "");
  const initial = (name || "A")[0].toUpperCase();

  // Build file list: prefer structured attachments, fallback to parsing 📎 refs from text
  let fileAtts: WireAttachment[] = [];
  let imageAtts: WireAttachment[] = [];
  if (attachments && attachments.length > 0) {
    fileAtts = attachments.filter(a => !a.mimeType.startsWith("image/"));
    imageAtts = attachments.filter(a => a.mimeType.startsWith("image/"));
    // Strip 📎 refs since we have real cards
    cleanText = cleanText.replace(/📎\s*\S+/g, "").trim();
  } else {
    // Parse 📎 inbox/filename from text, deduplicate by basename
    const rawRefs = [...cleanText.matchAll(/📎\s*(\S+)/g)].map(m => m[1]);
    // Prefer paths with / (e.g. inbox/file.csv) over bare names (file.csv)
    const seen = new Map<string, string>();
    for (const r of rawRefs) {
      const base = r.split("/").pop() || r;
      if (!seen.has(base) || r.includes("/")) seen.set(base, r);
    }
    const fileRefs = [...seen.values()];
    if (fileRefs.length > 0) {
      fileAtts = fileRefs.map(f => {
        const fn = f.split("/").pop() || f;
        const ext = fn.includes(".") ? fn.split(".").pop()?.toLowerCase() ?? "" : "";
        const mimeMap: Record<string, string> = { pdf: "application/pdf", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", csv: "text/csv", doc: "application/msword", docx: "application/msword", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", txt: "text/plain", md: "text/markdown", json: "application/json" };
        return { path: f, mimeType: mimeMap[ext] || "application/octet-stream", name: fn };
      });
      cleanText = cleanText.replace(/📎\s*\S+/g, "").trim();
    }
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5 text-fg-fainter">
        <div className="relative">
          <div className="w-5 h-5 rounded-full bg-[#3b4f7a] flex items-center justify-center">
            <span className="text-[10px] text-white font-medium">{initial}</span>
          </div>
          <svg viewBox="0 0 16 16" className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 text-accent" fill="currentColor">
            <path d="M8 1a.5.5 0 0 1 .5.5v1.527a4.5 4.5 0 0 1 3.473 3.473H13.5a.5.5 0 0 1 0 1h-1.527a4.5 4.5 0 0 1-3.473 3.473V12.5a.5.5 0 0 1-1 0v-1.527A4.5 4.5 0 0 1 4.027 7.5H2.5a.5.5 0 0 1 0-1h1.527A4.5 4.5 0 0 1 7.5 3.027V1.5A.5.5 0 0 1 8 1zM8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"/>
          </svg>
        </div>
        <span className="text-xs uppercase tracking-wide">{name}</span>
        {topic && (
          <span
            className="ml-1 min-w-0 max-w-[18rem] truncate text-[10px] normal-case tracking-normal text-fg-fainter"
            title={topic}
          >
            {topicClosed ? `· 已结束 · ${topic}` : `主题：${topic}`}
          </span>
        )}
      </div>
      <div className="max-w-[85%] flex flex-col gap-1.5">
        {imageAtts.map(a => {
          const url = `/api/p/files/raw?path=${encodeURIComponent(a.path)}`;
          return (
            <a key={a.path} href={url} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg border border-accent/20">
              <img src={url} alt={a.name ?? "image"} className="block max-h-56 max-w-[20rem] rounded-lg object-contain" loading="lazy" />
            </a>
          );
        })}
        {fileAtts.map(a => {
          const url = `/api/p/files/raw?path=${encodeURIComponent(a.path)}`;
          const fn = a.name ?? a.path.split("/").pop() ?? "file";
          const ext = fn.includes(".") ? fn.split(".").pop()?.toLowerCase() ?? "" : "";
          const fStyles = (fileIconStyles as Record<string, Record<string, unknown>>)[ext] ?? {};
          const KB = 1024; const MB = KB * 1024;
          const sizeStr = a.size != null ? (a.size < KB ? `${a.size} B` : a.size < MB ? `${(a.size / KB).toFixed(1)} KB` : `${(a.size / MB).toFixed(1)} MB`) : ext.toUpperCase() || "FILE";
          return (
            <a key={a.path} href={url} target="_blank" rel="noreferrer" download={fn}
              className="flex items-center gap-3 rounded-lg border border-border-subtle file-att-card px-3 py-2.5 min-w-[200px] max-w-[280px] hover:brightness-105 transition-all no-underline">
              <div className="w-6 h-7 shrink-0 file-icon-wrap">
                <ReactFileIcon extension={ext} {...fStyles} {...fileIconLabelFix(fStyles)} />
              </div>
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-fg-default">{fn}</div>
                <div className="text-xs text-fg-faint mt-0.5">{sizeStr}</div>
              </div>
            </a>
          );
        })}
        {cleanText && (
          <div className="rounded-2xl bg-accent/10 border border-accent/20 px-4 py-3 text-sm text-fg-default leading-relaxed prose prose-sm max-w-none dark:prose-invert prose-p:my-1 prose-li:my-0.5 prose-ol:my-1 prose-ul:my-1 prose-headings:mt-2 prose-headings:mb-1 prose-table:my-1">
            <MarkdownBlock>{cleanText}</MarkdownBlock>
          </div>
        )}
      </div>
    </div>
  );
}

function WeChatMessageCard({ name, text }: { name: string; text: string }) {
  const cleanText = text.replace(/^\[微信\]\s*[^:]+:\s*/, "");
  // Extract inline markdown images: ![alt](url)
  const imgRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;
  const images: { alt: string; url: string }[] = [];
  let remaining = cleanText;
  let match;
  while ((match = imgRegex.exec(cleanText)) !== null) {
    images.push({ alt: match[1], url: match[2] });
  }
  if (images.length > 0) {
    remaining = cleanText.replace(imgRegex, "").trim();
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1 text-fg-fainter">
        <MessageCircle size={12} className="text-green-500" />
        <span className="text-xs uppercase tracking-wide">{name}</span>
      </div>
      {images.map((img, i) => (
        <ClickableImage
          key={i}
          src={rewriteWorkspaceUriScoped(img.url)}
          alt={img.alt || "图片"}
          imgClassName="max-h-64 max-w-xs rounded-xl border border-border-subtle shadow-sm"
        />
      ))}
      {remaining && (
        <div className="max-w-[85%] rounded-2xl bg-bg-surface px-4 py-3 text-sm text-fg-default leading-relaxed">
          {remaining}
        </div>
      )}
    </div>
  );
}

/** Event card for system events (cron fires, recovery, upgrades, etc.) */
function EventCard({ event }: { event: SystemEvent }) {
  const dateLoc = useDateLocale();
  const { MarkdownBlock } = useUiPrimitives();
  const styles = {
    cron: {
      border: "border-amber-500/30",
      bg: "bg-amber-500/5",
      headerBg: "bg-amber-500/10",
      headerBorder: "border-amber-500/20",
      iconBg: "bg-amber-500/20",
      iconColor: "text-amber-500",
      titleColor: "text-amber-600 dark:text-amber-400",
      badgeBg: "bg-amber-500/15",
      badgeColor: "text-amber-600 dark:text-amber-400",
    },
    recovery: {
      border: "border-rose-500/30",
      bg: "bg-rose-500/5",
      headerBg: "bg-rose-500/10",
      headerBorder: "border-rose-500/20",
      iconBg: "bg-rose-500/20",
      iconColor: "text-rose-500",
      titleColor: "text-rose-600 dark:text-rose-400",
      badgeBg: "bg-rose-500/15",
      badgeColor: "text-rose-600 dark:text-rose-400",
    },
    system_upgrade: {
      border: "border-sky-500/30",
      bg: "bg-sky-500/5",
      headerBg: "bg-sky-500/10",
      headerBorder: "border-sky-500/20",
      iconBg: "bg-sky-500/20",
      iconColor: "text-sky-500",
      titleColor: "text-sky-600 dark:text-sky-400",
      badgeBg: "bg-sky-500/15",
      badgeColor: "text-sky-600 dark:text-sky-400",
    },
    system_note: {
      border: "border-violet-500/30",
      bg: "bg-violet-500/5",
      headerBg: "bg-violet-500/10",
      headerBorder: "border-violet-500/20",
      iconBg: "bg-violet-500/20",
      iconColor: "text-violet-500",
      titleColor: "text-violet-600 dark:text-violet-400",
      badgeBg: "bg-violet-500/15",
      badgeColor: "text-violet-600 dark:text-violet-400",
    },
    a2a_message: {
      border: "border-accent/30",
      bg: "bg-accent-faint",
      headerBg: "bg-accent/10",
      headerBorder: "border-accent/20",
      iconBg: "bg-accent/20",
      iconColor: "text-accent",
      titleColor: "text-accent",
      badgeBg: "bg-accent/15",
      badgeColor: "text-accent",
    },
  };
  const s = styles[event.type];
  const isCron = event.type === "cron";

  const Icon = {
    cron: event.scheduleType?.startsWith("cron") ? Repeat : Bell,
    recovery: XCircle,
    system_upgrade: Bot,
    system_note: Bell,
    a2a_message: Bot,
  }[event.type];

  const badge = {
    cron: event.scheduleType?.startsWith("cron") ? "recurring" : "one-time",
    recovery: "recovery",
    system_upgrade: "upgrade",
    system_note: "notification",
    a2a_message: "agent",
  }[event.type];

  return (
    <div className={`max-w-lg overflow-hidden rounded-lg border ${s.border} ${s.bg}`}>
      <div className={`flex items-center gap-2 border-b ${s.headerBorder} ${s.headerBg} px-3.5 py-2`}>
        <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${s.iconBg}`}>
          <Icon size={13} className={s.iconColor} />
        </div>
        <span className={`text-[13px] font-semibold ${s.titleColor} truncate`}>
          {event.title}
        </span>
        <span className={`ml-auto shrink-0 rounded-full ${s.badgeBg} px-2 py-0.5 text-xs font-medium uppercase tracking-wider ${s.badgeColor}`}>
          {badge}
        </span>
      </div>
      <div className="px-3.5 py-2.5">
        {event.body && (() => {
          // Strip workspace:// file links from body when we render them as cards below
          const cleanBody = event.files && event.files.length > 0
            ? event.body.replace(/\[([^\]]+)\]\(workspace:\/\/[^)]+\)(  \n)?/g, "").trim()
            : event.body;
          return cleanBody ? (
            <div className="mb-2 text-[13px] leading-relaxed text-fg-default prose prose-sm max-w-none dark:prose-invert prose-p:my-1 prose-li:my-0.5 prose-ol:my-1 prose-ul:my-1">
              <MarkdownBlock>{cleanBody}</MarkdownBlock>
            </div>
          ) : null;
        })()}
        {event.files && event.files.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-2">
            {event.files.map((f) => {
              const fileName = f.split("/").pop() ?? f;
              const ext = fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() ?? "" : "";
              const fStyles = (fileIconStyles as Record<string, Record<string, unknown>>)[ext] ?? {};
              const url = `/api/p/files/raw?path=${encodeURIComponent(f)}`;
              return (
                <a key={f} href={url} target="_blank" rel="noreferrer"
                  className="flex items-center gap-3 rounded-lg border border-border-subtle file-att-card px-3 py-2.5 min-w-[200px] max-w-[280px] hover:brightness-105 transition-all no-underline"
                >
                  <div className="w-6 h-7 shrink-0 file-icon-wrap">
                    <ReactFileIcon extension={ext} {...fStyles} {...fileIconLabelFix(fStyles)} />
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-fg-default">{fileName}</div>
                    <div className="text-xs text-fg-faint mt-0.5">{ext.toUpperCase() || "FILE"}</div>
                  </div>
                </a>
              );
            })}
          </div>
        )}
        {event.firedAt && (
          <div className="flex items-center gap-1.5 text-xs text-fg-faint">
            <Calendar size={11} />
            <span>{formatEventTime(event.firedAt, dateLoc)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** Three-dot typing indicator. Each dot phases the same animation
 *  by 150ms so it reads as "wave" rather than "blink". CSS sits
 *  inline so we don't need to touch tailwind.config or pull in a
 *  one-off keyframe just for this. */
function TypingDots() {
  const t = useT();
  return (
    <span
      className="inline-flex items-center gap-1"
      aria-label={t("chat.assistantTyping")}
    >
      <Dot delay="0ms" />
      <Dot delay="150ms" />
      <Dot delay="300ms" />
    </span>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="inline-block h-1.5 w-1.5 rounded-full bg-fg-fainter"
      style={{
        animation: "tianshuTypingDot 1.2s ease-in-out infinite",
        animationDelay: delay,
      }}
    />
  );
}

// ─── Edit & Resend ────────────────────────────────────────────────

import { useChatStore } from "../stores/chat-store";

function EditResendButton({ messageId, originalText }: { messageId: string; originalText: string }) {
  const { pins: pinnedChips, text: cleanOriginal } = extractPinnedContext(originalText);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(cleanOriginal);
  const editResend = useChatStore((s) => s.editResend);

  // Re-attach pinned prefix when sending so agent still gets context
  const sendEdit = () => {
    // Rebuild the pinned prefix from the original (immutable)
    const prefixMatch = originalText.match(/^([\s\S]*\[\/pinned\]\s*)/)
    const prefix = prefixMatch ? prefixMatch[1]! : "";
    editResend(messageId, prefix + draft);
    setEditing(false);
  };

  if (editing) {
    return (
      <div className="mt-2 flex flex-col gap-2 w-full">
        {pinnedChips.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-1">
            {pinnedChips.map((p, i) => (
              <span key={i} className="inline-flex items-center gap-1 rounded-md border border-accent/20 bg-accent/10 px-2 py-0.5 text-[11px] font-medium text-accent">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>
                {p.label}
              </span>
            ))}
          </div>
        )}
        <textarea
          className="w-full rounded-lg border border-border-default bg-bg-surface px-3 py-2 text-sm text-fg-default resize-y min-h-[60px] focus:outline-none focus:ring-1 focus:ring-accent"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          autoFocus
          onKeyDown={(e) => {
            if (e.key === "Escape") { setEditing(false); setDraft(cleanOriginal); }
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendEdit();
          }}
        />
        <div className="flex justify-end gap-2">
          <button
            className="rounded px-3 py-1 text-xs text-fg-muted hover:bg-bg-hover"
            onClick={() => { setEditing(false); setDraft(cleanOriginal); }}
          >
            Cancel
          </button>
          <button
            className="rounded bg-accent px-3 py-1 text-xs text-white hover:opacity-90"
            onClick={sendEdit}
          >
            Send
          </button>
        </div>
      </div>
    );
  }

  return (
    <button
      className="absolute -left-8 top-1/2 -translate-y-1/2 rounded-full p-1 text-fg-fainter opacity-0 transition-opacity hover:bg-bg-hover hover:text-fg-muted group-hover/msg:opacity-100"
      title="Edit & resend from here"
      onClick={() => setEditing(true)}
    >
      <PencilLine size={14} />
    </button>
  );
}

/** Extract ⟦tianshu:decision⟧ JSON block from user message text. */
function extractDecisionBlock(text: string): { decisionData: any | null; text: string } {
  const marker = "\u27e6tianshu:decision\u27e7";
  const idx = text.indexOf(marker);
  if (idx === -1) return { decisionData: null, text };
  // Extract everything after the marker (JSON block + readable text)
  const before = text.slice(0, idx).trimEnd();
  const after = text.slice(idx);
  // Try to parse JSON from ```json ... ``` block
  const jsonMatch = after.match(/```json\s*\n([\s\S]*?)\n```/);
  let decisionData = null;
  if (jsonMatch) {
    try { decisionData = JSON.parse(jsonMatch[1]); } catch {}
  }
  return { decisionData, text: before };
}

/** Decision routing card — rendered in user bubble when decision data is present. */
function DecisionToolsCard({ data }: { data: any }) {
  if (!data) return null;
  const groups: { id: string; confidence: number }[] = data.groups ?? [];
  const totalMs = (data.phase1Ms ?? 0) + (data.phase2Ms ?? 0);
  const needsWiki: boolean = data.needsWiki === true;
  const historyDepth: number | undefined = data.historyDepth;
  // Nothing interesting to show — skip the pill entirely
  if (groups.length === 0 && !needsWiki && (historyDepth == null || historyDepth >= 50)) return null;
  return (
    <div className="mt-1.5 ml-auto inline-flex items-center gap-2 rounded-full border border-accent-faint bg-accent-faint/40 px-3 py-1 text-[11px] text-fg-muted backdrop-blur-sm">
      <Filter size={12} className="shrink-0 text-accent" />
      {groups.length > 0 && (
        <span className="flex items-center gap-1">
          {groups.map((g, i) => (
            <span key={i} className="inline-flex items-center gap-0.5">
              {i > 0 && <span className="text-fg-fainter">+</span>}
              <span className="font-medium text-accent">{g.id}</span>
              <span className="text-fg-fainter">{g.confidence}%</span>
            </span>
          ))}
        </span>
      )}
      {needsWiki && <span className="font-medium text-accent">📖wiki</span>}
      {historyDepth != null && historyDepth < 50 && (
        <span className="text-fg-fainter">h={historyDepth}</span>
      )}
      {totalMs > 0 && <span className="text-fg-fainter">{totalMs}ms</span>}
    </div>
  );
}

function DecisionCard({ data }: { data: any }) {
  if (!data) return null;
  const workers: { slug: string; confidence: number }[] = data.workers ?? [];
  const totalMs = (data.phase1Ms ?? 0) + (data.phase2Ms ?? 0);
  return (
    <div className="mt-1.5 ml-auto inline-flex items-center gap-2 rounded-full border border-accent-faint bg-accent-faint/40 px-3 py-1 text-[11px] text-fg-muted backdrop-blur-sm">
      <Split size={12} className="shrink-0 text-accent" />
      {workers.length === 0 ? (
        <span>self-handle</span>
      ) : (
        <span className="flex items-center gap-1">
          {workers.map((w, i) => (
            <span key={i} className="inline-flex items-center gap-0.5">
              {i > 0 && <span className="text-fg-fainter">+</span>}
              <span className="font-medium text-accent">{w.slug}</span>
              <span className="text-fg-fainter">{w.confidence}%</span>
            </span>
          ))}
        </span>
      )}
      {totalMs > 0 && <span className="text-fg-fainter">{totalMs}ms</span>}
    </div>
  );
}

/** Decision route badge — shown in the assistant bubble when tool calls are visible. */
function DecisionRouteBadge({ isCurrentTurn, toolDisplayMode }: { isCurrentTurn: boolean; toolDisplayMode: string }) {
  const decisionRoute = useChatStore((s) => s.decisionRoute);
  if (!decisionRoute || decisionRoute.length === 0) return null;
  const hide = toolDisplayMode === "compact" && !isCurrentTurn;
  if (hide) return null;
  const phase1 = decisionRoute.find((d: any) => d.phase === 1);
  const phase2 = decisionRoute.find((d: any) => d.phase === 2);
  if (!phase1) return null;
  const count = phase1.count ?? 0;
  const workers = phase2?.workers ?? [];
  const totalMs = (phase1.latencyMs ?? 0) + (phase2?.latencyMs ?? 0);
  return (
    <div className="mb-1 flex items-center gap-1.5 text-[11px] text-fg-fainter">
      <span className="inline-flex items-center gap-1 rounded-full bg-bg-hover px-2 py-0.5">
        <span className="opacity-60">🧭</span>
        {count === 0 ? (
          <span>Decision: self-handle</span>
        ) : (
          <span>Decision → {workers.map((w: any) => w.slug).join(", ") || `${count} worker(s)`}</span>
        )}
        <span className="opacity-40">{totalMs > 0 ? `${Math.round(totalMs)}ms` : ""}</span>
      </span>
    </div>
  );
}
