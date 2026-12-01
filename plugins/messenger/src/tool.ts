// Messenger plugin — the agent-facing `send_message` tool.
//
// Looks up a contact by name, dispatches through the appropriate
// adapter (wechat → channelHub, ws → connection pool), and returns
// delivery status.

import { Type } from "typebox";
import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";
import type { Db, Contact } from "./schema.js";
import { getContactByName, listContacts, logMessage, updateContact } from "./schema.js";

export interface SendAdapter {
  /** Send a text message to the contact. Resolves with a delivery
   *  receipt or rejects on failure.
   *
   * `topic` is only meaningful for multi-agent transports (A2A): it
   * identifies the conversation a message belongs to so a peer can tell
   * a follow-up within the subject from a genuine change of subject.
   * Adapters that have no such concept simply ignore it. */
  send(
    contact: Contact,
    text: string,
    topic?: { id: string; text: string; initiator?: string; closed?: boolean },
  ): Promise<{ delivered: boolean; error?: string; replyText?: string; handshakeResponse?: Record<string, unknown> }>;
  /** Send a file (image/video/document) to the contact. Optional —
   *  not all adapters support file sending. */
  sendFile?(contact: Contact, filePath: string, text?: string): Promise<{ delivered: boolean; error?: string }>;
  sendFiles?(contact: Contact, filePaths: string[], text?: string): Promise<{ delivered: boolean; error?: string }>;
  /** Send voice message as native voice bubble (silk encoded). */
  sendVoice?(contact: Contact, wavPath: string): Promise<{ delivered: boolean; error?: string }>;
}

export interface ToolDeps {
  db: Db;
  adapters: Map<string, SendAdapter>;
  broadcast?: (event: string, data: unknown) => void;
  notifyA2a?: (sender: string, text: string, userId?: string) => void;
  /** TTS synthesis: text → audio buffer (mp3). Uses tenant's configured TTS. */
  tts?: (text: string) => Promise<Buffer>;
  /** Fallback: inject a system-visible message into the current session
   *  when external delivery fails. The text appears in webchat. */
  fallbackToSession?: (text: string) => void;
  /** Returns true when the relay WS is disconnected (a2a contacts are unreachable). */
  isRelayOffline?: () => boolean;
}

const DESCRIPTION = `Send a message to an external contact (WeChat friend, WebSocket-connected system, A2A agent, etc.).

Parameters:
- to: contact name (as configured in Messenger settings). Use list_contacts to see available names.
- message: text to send.
- action: "send" (default) sends a message. "list" lists all configured contacts.

The contact's type determines the transport:
- wechat: delivered via WeChat (requires wechat plugin active)
- ws: delivered via WebSocket to the connected endpoint
- a2a: delivered to a remote AI agent

A2A interaction guidelines:
- Sending to another agent is primarily for REQUESTING information on behalf of the user.
- When the remote agent replies, evaluate whether the reply answers the user's question.
- If yes, summarize and respond to the user directly. Do NOT send another message to the remote agent.
- Only send a follow-up if you genuinely need more information that wasn't provided.
- Avoid back-and-forth conversations with remote agents. Prefer single request → single response.

Examples:
  {"action":"send","to":"老王","message":"明天开会改到3点"}
  {"action":"list"}`;

export function buildSendMessageTool(deps: ToolDeps): AgentTool {
  return {
    schema: {
      name: "send_message",
      description: DESCRIPTION,
      parameters: Type.Object({
        action: Type.Optional(Type.String({ description: "send | list (default: send)" })),
        to: Type.Optional(Type.String({ description: "Contact name" })),
        message: Type.Optional(Type.String({ description: "Message text" })),
        purpose: Type.Optional(Type.String({ description: "The goal of this conversation with the contact. Set on first message; when the goal is achieved, the conversation should end. Example: 'Ask about their API pricing and rate limits'" })),
        topic: Type.Optional(
          Type.Union(
            [
              Type.String(),
              Type.Object({
                id: Type.Optional(Type.String({ description: "Topic id from a previous message; omit to start a new thread" })),
                text: Type.String({ description: "The subject this conversation is about" }),
                initiator: Type.Optional(Type.String({ description: "Who may change or close the topic, e.g. user:俞禹" })),
                closed: Type.Optional(Type.Boolean({ description: "Set on the final message of the conversation" })),
              }),
            ],
            {
              description:
                "Conversation topic for A2A (multi-agent) calls. The FIRST message of a thread sets it; every later message must repeat the same id and text so the peer knows the subject has not changed. Only the initiator may close it.",
            },
          ),
        ),
        file: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "Workspace-relative file path(s) to send as attachment. Single path or array of paths. Use workspace:// URI or relative path like exports/report.csv. When sending multiple files, always pass them as an array in a single call rather than making separate calls — this delivers them as one message." })),
        voice: Type.Optional(Type.String({ description: "Text to convert to speech and send as a voice file. Uses edge-tts for synthesis." })),
      }),
    },
    execute: async (raw, toolCtx) => {
      const p = raw as Record<string, unknown>;
      const action = String(p.action ?? "send");
      const userId = toolCtx?.userId ?? "";

      if (action === "list") {
        const contacts = listContacts(deps.db, userId);
        if (contacts.length === 0) {
          return { ok: true, text: "No contacts configured. Add contacts in Messenger settings." };
        }
        const lines = contacts.map((c) => {
          let status = c.enabled ? "✅" : "⏸️";
          // Show offline status for a2a contacts when relay is disconnected
          if (c.enabled && c.type === "a2a" && deps.isRelayOffline?.()) {
            status = "🔴";
          }
          const peerCard = (c.config as any)?.peerCard as { name?: string; description?: string } | undefined;
          let line = `${status} ${c.name} (${c.type})${c.waitReply ? " [wait reply]" : ""}${status === "🔴" ? " [relay offline]" : ""}`;
          if (peerCard?.description) {
            line += `\n   📋 ${peerCard.name || c.name}: ${peerCard.description}`;
          }
          return line;
        });
        return { ok: true, text: lines.join("\n"), data: contacts };
      }

      if (action === "send") {
        const name = p.to as string | undefined;
        const text = p.message as string | undefined;
        const purpose = p.purpose as string | undefined;
        const fileRaw = p.file;
        const files: string[] = Array.isArray(fileRaw) ? fileRaw.map(String) : (typeof fileRaw === "string" && fileRaw ? [fileRaw] : []);
        const voice = p.voice as string | undefined;
        // Conversation topic for multi-agent calls. Either supplied by
        // the caller or minted here on the first message of a thread.
        const a2aTopic = (() => {
          const raw = p.topic as
            | { id?: unknown; text?: unknown; initiator?: unknown; closed?: unknown }
            | string
            | undefined;
          if (typeof raw === "string" && raw.trim()) {
            return { id: crypto.randomUUID(), text: raw.trim() };
          }
          if (raw && typeof raw === "object" && typeof raw.text === "string" && raw.text.trim()) {
            return {
              id: typeof raw.id === "string" && raw.id ? raw.id : crypto.randomUUID(),
              text: raw.text.trim(),
              ...(typeof raw.initiator === "string" ? { initiator: raw.initiator } : {}),
              ...(raw.closed === true ? { closed: true } : {}),
            };
          }
          return undefined;
        })();
        if (!name) return { ok: false, text: "Missing 'to' — specify the contact name." };
        if (!text && files.length === 0 && !voice) return { ok: false, text: "Missing 'message', 'file', or 'voice' — what should I send?" };

        const contact = getContactByName(deps.db, name, userId);
        if (!contact) {
          const all = listContacts(deps.db, userId);
          const names = all.map((c) => `"${c.name}"`).join(", ");
          return {
            ok: false,
            text: `Contact "${name}" not found. Available: ${names || "none (add in Messenger settings)"}`,
          };
        }
        if (!contact.enabled) {
          return { ok: false, text: `Contact "${name}" is disabled.` };
        }

        const adapter = deps.adapters.get(contact.type);
        if (!adapter) {
          return { ok: false, text: `No adapter for contact type "${contact.type}". Is the required plugin active?` };
        }

        try {
          // TTS voice: convert text to audio, save to workspace, send as file
          let voiceFile: string | undefined;
          const failedParts: string[] = [];
          const sentParts: string[] = [];

          if (voice) {
            try {
              if (!deps.tts) throw new Error("TTS not configured for this tenant.");
              if (!adapter.sendFile) throw new Error(`Contact type "${contact.type}" does not support file sending.`);
              const audioBytes = await deps.tts(voice);
              const nodePath = await import("node:path");
              const nodeFs = await import("node:fs/promises");
              const voiceDir = nodePath.default.join(toolCtx?.userHomeDir ?? ".", "uploads", "voice");
              await nodeFs.default.mkdir(voiceDir, { recursive: true });
              const filename = `tts_${Date.now()}.wav`;
              voiceFile = nodePath.default.join(voiceDir, filename);
              await nodeFs.default.writeFile(voiceFile, audioBytes);
              // Convert WAV → MP3 (WeChat can play mp3 inline).
              let sendPath = voiceFile;
              try {
                const { execFile } = await import("node:child_process");
                const { promisify } = await import("node:util");
                const execFileAsync = promisify(execFile);
                const mp3Path = voiceFile.replace(/\.wav$/, ".mp3");
                await execFileAsync("ffmpeg", ["-i", voiceFile, "-y", "-codec:a", "libmp3lame", "-b:a", "64k", mp3Path]);
                sendPath = mp3Path;
              } catch { /* fall back to wav */ }
              const sendResult = await adapter.sendFile(contact, sendPath);
              if (!sendResult.delivered) throw new Error(sendResult.error ?? "delivery failed");
              logMessage(deps.db, { contactId: contact.id, text: `[voice] ${voice}`, status: "sent" });
              sentParts.push("voice");
            } catch (err) {
              failedParts.push(`voice: ${err instanceof Error ? err.message : String(err)}`);
            }
            deps.broadcast?.("messenger_changed", {});
          }

          // Send files if provided
          if (files.length > 0) {
            if (!adapter.sendFiles && !adapter.sendFile) {
              failedParts.push(`file: Contact type "${contact.type}" does not support file sending.`);
            } else if (adapter.sendFiles) {
              // Batch: send all files + text in one request
              try {
                const nodePath = await import("node:path");
                const resolvedPaths = files.map(f => {
                  let fp = f.replace(/^workspace:\/\/\/?/, "");
                  return nodePath.default.resolve(toolCtx?.userHomeDir ?? ".", fp);
                });
                const result = await adapter.sendFiles(contact, resolvedPaths, text);
                if (!result.delivered) throw new Error(result.error ?? "delivery failed");
                for (const f of files) logMessage(deps.db, { contactId: contact.id, text: `[file] ${f}`, status: "sent" });
                sentParts.push("file");
                if (text) sentParts.push("message");
              } catch (err) {
                failedParts.push(`files: ${err instanceof Error ? err.message : String(err)}`);
              }
            } else {
              // Fallback: send one by one
              const nodePath = await import("node:path");
              for (let i = 0; i < files.length; i++) {
                const f = files[i];
                try {
                  let filePath = f.replace(/^workspace:\/\/\/?/, "");
                  filePath = nodePath.default.resolve(toolCtx?.userHomeDir ?? ".", filePath);
                  const bundleText = (i === files.length - 1 && text) ? text : undefined;
                  const fileResult = await adapter.sendFile!(contact, filePath, bundleText);
                  if (!fileResult.delivered) throw new Error(fileResult.error ?? "delivery failed");
                  logMessage(deps.db, { contactId: contact.id, text: `[file] ${f}`, status: "sent" });
                  sentParts.push("file");
                  if (bundleText) sentParts.push("message");
                } catch (err) {
                  failedParts.push(`file(${f}): ${err instanceof Error ? err.message : String(err)}`);
                }
              }
            }
            deps.broadcast?.("messenger_changed", {});
          }

          // Send text if provided (skip if already bundled with file)
          if (text && !sentParts.includes("message")) {
            let sent = false;
            let lastErr: unknown;
            // Retry once on transient failures (e.g. WeChat "prepare failed")
            for (let attempt = 0; attempt < 2 && !sent; attempt++) {
              try {
                if (attempt > 0) await new Promise(r => setTimeout(r, 3000));
                const result = await adapter.send(contact, text, a2aTopic);
                if (!result.delivered) throw new Error(result.error ?? "delivery failed");
                logMessage(deps.db, { contactId: contact.id, text, status: "sent" });
                sentParts.push("message");
                sent = true;
              } catch (err) {
                lastErr = err;
                const msg = err instanceof Error ? err.message : String(err);
                // Only retry on transient errors, not permanent ones
                if (!msg.includes("prepare failed") && !msg.includes("ret=-2")) break;
              }
            }
            if (!sent) {
              logMessage(deps.db, { contactId: contact.id, text, status: "failed", error: String(lastErr) });
              failedParts.push(`message: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
            }
            deps.broadcast?.("messenger_changed", {});
          }

          // --- Channel fallback ---
          // If ALL parts failed, fall back: return ok with a wrapped
          // message so the content is visible in the current chat session.
          if (failedParts.length > 0 && sentParts.length === 0) {
            const fallbackLines = [
              `❌ Message delivery to **${contact.name}** via ${contact.type} failed.`,
              `Error: ${failedParts.join("; ")}`,
            ];
            // Add actionable hint for common failure modes
            const errStr = failedParts.join(" ");
            if (errStr.includes("prepare failed") || errStr.includes("ret=-2")) {
              fallbackLines.push("", `💡 WeChat "prepare failed" — this can be a transient error (retry was already attempted). If it persists, the session token may have expired and the recipient needs to send a message to the bot first. Inform the user if the message could not be delivered.`);
            }
            fallbackLines.push("", `📨 Original message (not delivered):`);
            if (text) fallbackLines.push("", text);
            if (voice) fallbackLines.push("", `🔊 Voice: ${voice}`);
            if (files.length > 0) fallbackLines.push("", `📎 Files: ${files.join(", ")}`);
            return { ok: false, text: fallbackLines.join("\n") };
          }

          // Partial success: report what worked and what didn't
          let resultText: string;
          if (failedParts.length > 0) {
            resultText = `⚠️ Partial delivery to ${contact.name}: ${sentParts.join(" + ")} sent, but ${failedParts.join("; ")} failed.`;
          } else {
            resultText = `✅ ${sentParts.join(" + ")} sent to ${contact.name} via ${contact.type}.`;
          }

          // Store conversation purpose on the contact so inbound replies
          // can reference it and know when to stop.
          if (purpose) {
            const cfg = { ...(contact.config || {}), conversationPurpose: purpose };
            updateContact(deps.db, contact.id, { config: cfg });
          }
          if (voiceFile) {
            const np = await import("node:path");
            resultText += `\nvoiceFile:workspace:///${np.default.relative(toolCtx?.userHomeDir ?? ".", voiceFile)}`;
          }
          if (files.length > 0 && sentParts.includes("file")) {
            const np = await import("node:path");
            const nodeFs = await import("node:fs");
            const fileInfos = files.map(f => {
              const absPath = np.default.resolve(toolCtx?.userHomeDir ?? ".", f.replace(/^workspace:\/\/\/?/, ""));
              let size: number | undefined;
              try { size = nodeFs.default.statSync(absPath).size; } catch { /* ignore */ }
              return { path: f, name: np.default.basename(f), size };
            });
            resultText += "\nsentFiles:" + JSON.stringify(fileInfos);
          }
          return { ok: true, text: resultText };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          logMessage(deps.db, { contactId: contact.id, text: text || `[file] ${files.join(", ")}`, status: "failed", error: errMsg });
          deps.broadcast?.("messenger_changed", {});
          // Outer catch also falls back
          const fallbackLines = [
            `⚠️ Channel fallback — ${contact.type} delivery to **${contact.name}** failed: ${errMsg}`,
            "",
            `📨 Original message for **${contact.name}**:`,
          ];
          if (text) fallbackLines.push("", text);
          if (voice) fallbackLines.push("", `🔊 Voice: ${voice}`);
          if (files.length > 0) fallbackLines.push("", `📎 Files: ${files.join(", ")}`);
          return { ok: true, text: fallbackLines.join("\n") };
        }
      }

      return { ok: false, text: `Unknown action "${action}". Use "send" or "list".` };
    },
  };
}
