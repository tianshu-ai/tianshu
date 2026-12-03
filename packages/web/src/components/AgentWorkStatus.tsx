/**
 * Shows what the agent is currently doing, right above the composer.
 * "天枢正在思考..." / "正在调用 web_search..." / "正在整理上下文..."
 * + a prominent stop button.
 */
import { Loader2 } from "lucide-react";
import { useChatStore } from "../stores/chat-store";
import { useT } from "../hooks/useT";
import { humanizeToolCall } from "../lib/humanize-tool";

export default function AgentWorkStatus() {
  const t = useT();
  const isStreaming = useChatStore((s) => s.isStreaming);
  const awaiting = useChatStore((s) => s._awaitingResponse);
  const isCompacting = useChatStore((s) => s.isCompacting);
  const activeInteraction = useChatStore((s) => s.activeInteraction);
  const messages = useChatStore((s) => s.messages);
  const abort = useChatStore((s) => s.abort);

  // Don't show when ask_user interaction is active (user needs to respond)
  if (activeInteraction) return null;

  const effectiveActive = isStreaming || awaiting || isCompacting;
  if (!effectiveActive) return null;

  // Determine what the agent is doing by looking at the last message
  let statusText = t("agent.status.thinking");
  let statusDetail = "";

  if (isCompacting) {
    statusText = t("agent.status.compacting");
  } else if (awaiting && !isStreaming) {
    statusText = t("agent.status.connecting");
  } else {
    // Walk backwards to find the latest tool call context
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role === "assistant" && msg.toolCalls?.length) {
        const lastTool = msg.toolCalls[msg.toolCalls.length - 1];
        const humanized = humanizeToolCall(lastTool.name, lastTool.arguments ?? {}, t);
        if (lastTool._pending) {
          statusText = t("agent.status.calling");
          statusDetail = humanized || lastTool.name;
        } else {
          // Tool finished, agent is processing result
          statusText = t("agent.status.analyzing");
          statusDetail = humanized || lastTool.name;
        }
        break;
      }
      if (msg.role === "tool") {
        statusText = t("agent.status.analyzingLong");
        break;
      }
      if (msg.role === "user") break; // don't look past user messages
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-1 py-1.5">
      <div className="relative flex items-center gap-2.5 overflow-hidden rounded-xl border border-border-default/30 bg-bg-surface/50 px-4 py-2.5">
        {/* Animated shimmer bar at bottom */}
        <div className="absolute inset-x-0 bottom-0 h-[2px] overflow-hidden">
          <div className="streaming-bar-gradient h-full w-full" />
        </div>
        <Loader2 size={16} className="animate-spin text-accent" />
        <span className="text-sm text-fg-muted">{statusText}</span>
        {statusDetail && (
          <code className="rounded-md bg-bg-raised/60 px-2 py-0.5 text-xs font-mono text-fg-faint">
            {statusDetail}
          </code>
        )}
      </div>
    </div>
  );
}
