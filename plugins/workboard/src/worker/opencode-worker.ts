// OpenCoderWorker - LLM worker with OpenCode CLI automation skill injection.
//
// Same as LLMWorker but automatically prepends OpenCode CLI execution & supervision
// context to the system prompt. The agent uses bridge_exec to drive the opencode CLI,
// monitors execution, verifies generated files, and writes a comprehensive summary.

import fs from "node:fs";
import path from "node:path";
import { LLMWorker, type LLMWorkerConfig } from "./pool.js";

const SKILL_FILE = "skills/opencode-agent.md";

function loadOpenCodeSkill(): string {
  const dir = (import.meta as any).dirname ?? __dirname;
  const candidates = [
    path.join(dir, "..", "..", SKILL_FILE),
    path.join(dir, "..", SKILL_FILE),
  ];
  for (const p of candidates) {
    try { return fs.readFileSync(p, "utf8"); } catch { /* next */ }
  }
  return "";
}

const opencodeSkillContent = loadOpenCodeSkill();

export function createOpenCoderWorker(cfg: LLMWorkerConfig): LLMWorker {
  const basePrompt = cfg.systemPrompt || "";
  const enhancedPrompt = opencodeSkillContent
    ? `${opencodeSkillContent}\n\n---\n\n${basePrompt}`
    : basePrompt;

  const worker = new LLMWorker({
    ...cfg,
    systemPrompt: enhancedPrompt,
  });
  // Override kind so sidebar and task board show "opencode" instead of "llm"
  (worker as any).kind = "opencode";
  return worker;
}
