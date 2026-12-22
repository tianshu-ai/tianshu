// Tests for the configurable loop guard.
//
// The guard used to have fixed thresholds. Operators now choose the
// aggressiveness (profile), whether it may end the run (stopOnLoop), and
// whether it runs at all (enabled) — this file pins those three.

import { describe, expect, it } from "vitest";
import { ToolLoopDetector } from "./tool-loop-detector.js";

/**
 * Call one tool `n` times with distinct args and distinct results, on one
 * detector. That isolates the per-tool frequency ladder: no exact
 * duplicate, and differing args mean no repeating cycle.
 */
function hammer(detector: ToolLoopDetector, n: number, tool = "exec"): string[] {
  const actions: string[] = [];
  for (let i = 0; i < n; i++) {
    // check() drives toolFreq; checkResult() adds the duplicate checks.
    detector.check(tool, { cmd: `step-${i}` });
    actions.push(
      detector.checkResult(tool, { cmd: `step-${i}` }, { out: `result-${i}` }).action,
    );
  }
  return actions;
}

/** Index of the first action that is not "ok", or -1. */
function firstSignal(actions: string[]): number {
  return actions.findIndex((a) => a !== "ok");
}

describe("ToolLoopDetector configuration", () => {
  it("is off unless explicitly enabled", () => {
    const actions = hammer(new ToolLoopDetector(), 200);
    expect(actions.every((a) => a === "ok")).toBe(true);
  });

  it("default profile hints at the 30th call", () => {
    const actions = hammer(new ToolLoopDetector({ enabled: true }), 30);
    // TOOL_FREQ_HINT = 30 → the 30th call returns "hint".
    expect(firstSignal(actions)).toBe(29);
  });

  it("does nothing at all when disabled", () => {
    const actions = hammer(new ToolLoopDetector({ enabled: false }), 200);
    expect(actions.every((a) => a === "ok")).toBe(true);
  });

  it("never stops the run when stopOnLoop is false", () => {
    const actions = hammer(
      new ToolLoopDetector({ enabled: true, stopOnLoop: false }),
      200,
    );
    expect(actions).not.toContain("stop");
    expect(actions).toContain("hint");
  });

  it("strict fires earlier (30 × 0.6 = 18)", () => {
    const actions = hammer(
      new ToolLoopDetector({ enabled: true, profile: "strict" }),
      20,
    );
    expect(firstSignal(actions)).toBe(17);
  });

  it("lenient fires later (30 × 2 = 60)", () => {
    const actions = hammer(
      new ToolLoopDetector({ enabled: true, profile: "lenient" }),
      65,
    );
    expect(firstSignal(actions)).toBe(59);
  });

  it("still catches exact repeats", () => {
    const d = new ToolLoopDetector({ enabled: true });
    const args = { cmd: "same" };
    const result = { ok: true };
    const actions: string[] = [];
    for (let i = 0; i < 6; i++) actions.push(d.checkResult("exec", args, result).action);
    // DUP_HINT = 5 → the 5th identical result warns the model.
    expect(firstSignal(actions)).toBe(4);
  });
});
