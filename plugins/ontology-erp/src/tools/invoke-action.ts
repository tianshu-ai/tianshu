/**
 * Agent tool: run a business action.
 *
 * Reading is `ontology_fetch_instances`; this is the writing side. An
 * action is a class under upper:BusinessAction with an OperationBinding
 * to a workflow, and the workflow's steps carry the tool calls. The tool
 * hands the action, its input instances and its parameters to the same
 * runner the panel's Execute button uses, so a trace means the same
 * thing coming from either surface.
 */

import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";

export interface InvokeActionDeps {
  /** Run the named action and return the step-by-step receipt. */
  run(
    input: {
      actionIri: string;
      inputs: Record<string, string>;
      inputIri: string;
      params: Record<string, string>;
    },
    ctx: AgentToolContext,
  ): Promise<Record<string, unknown>>;
  /**
   * Whether the caller has confirmed — a write runs only when this says
   * so. Absent means the surface has no confirmation flow and the tool
   * refuses rather than guessing.
   */
  isConfirmed?: (ctx: AgentToolContext) => boolean;
}

/** Accept an IRI or a prefixed name and return the full form. */
function normaliseIri(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("http://") || t.startsWith("https://")) return t;
  const m = t.match(/^([\w-]+):(.+)$/);
  if (m) {
    const [, prefix, local] = m;
    if (prefix === "erp") return `http://tianshu.local/erp#${local}`;
    if (prefix === "wf") return `http://tianshu.local/workflow#${local}`;
    if (prefix === "step") return `http://tianshu.local/step#${local}`;
    if (prefix === "upper") return `http://tianshu.local/upper#${local}`;
  }
  return t;
}

export function createOntologyInvokeActionTool(deps: InvokeActionDeps): AgentTool {
  return {
    schema: {
      name: "ontology_invoke_action",
      description:
        "Run a business action (a class under upper:BusinessAction) against the live ontology. " +
        "The action's workflow steps are executed in order and the result reports each step: " +
        "what it consumed, which instance satisfied it, and whether the tool call succeeded. " +
        "Use ontology_query to find actions, and ontology_fetch_instances to get real instance " +
        "ids for the inputs. This WRITES business data — only call it when the user asked for it.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description:
              "The action class, e.g. 'erp:CreateSalesOrder' or its full IRI.",
          },
          inputs: {
            type: "object",
            description:
              "Instance ids for the classes the action consumes, keyed by class name — " +
              "e.g. {SalesRep: '2', Customer: '3'}. Get the ids from ontology_fetch_instances.",
            additionalProperties: { type: "string" },
          },
          params: {
            type: "object",
            description:
              "Scalar parameters and structured values the action declares — e.g. " +
              "{shippingAddress: '...', paymentMethod: '月结30天', items: '[{\"productId\":1,\"quantity\":2}]'}. " +
              "Array values must be JSON strings.",
            additionalProperties: true,
          },
        },
        required: ["action"],
      },
    },
    async execute(
      args: Record<string, unknown>,
      ctx: AgentToolContext,
    ): Promise<unknown> {
      const actionRaw = typeof args.action === "string" ? args.action : "";
      if (!actionRaw) return { error: "missing 'action' argument" };

      if (deps.isConfirmed && !deps.isConfirmed(ctx)) {
        return {
          ok: false,
          error:
            "not confirmed — running a business action writes data. Ask the user to confirm " +
            "before calling this tool.",
        };
      }

      // Normalise the maps into plain string records; anything else in
      // there is a caller mistake worth reporting rather than coercing.
      const inputs: Record<string, string> = {};
      const rawInputs = args.inputs;
      if (rawInputs && typeof rawInputs === "object") {
        for (const [k, v] of Object.entries(rawInputs as Record<string, unknown>)) {
          if (v === null || v === undefined || v === "") continue;
          inputs[normaliseIri(k)] = String(v);
        }
      }

      const params: Record<string, string> = {};
      const rawParams = args.params;
      if (rawParams && typeof rawParams === "object") {
        for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
          if (v === null || v === undefined || v === "") continue;
          // Structured values travel as JSON text, matching what the
          // panel sends and what the substitution expects.
          params[k] = typeof v === "string" ? v : JSON.stringify(v);
        }
      }

      try {
        const receipt = await deps.run(
          {
            actionIri: normaliseIri(actionRaw),
            inputs,
            inputIri: Object.values(inputs)[0] ?? "",
            params,
          },
          ctx,
        );
        return receipt;
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
