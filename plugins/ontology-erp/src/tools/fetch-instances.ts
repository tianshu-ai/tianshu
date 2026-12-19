/**
 * Agent tool: fetch live instances for an ontology class via its DataBinding.
 */
import type { AgentTool, AgentToolContext } from "@tianshu-ai/plugin-sdk";

export interface FetchInstancesDeps {
  /** Look up DataBinding for a class, call the API, return instances */
  fetch(classIri: string, params?: Record<string, unknown>): Promise<{
    instances: unknown[];
    endpoint?: string;
    message?: string;
  }>;
}

export function createOntologyFetchInstancesTool(deps: FetchInstancesDeps): AgentTool {
  return {
    schema: {
      name: "ontology_fetch_instances",
      description:
        "Fetch live instances for an ontology class by calling the API method bound to that class. " +
        "Each class declares its data-access method via erp:hasMethod -> step:ApiStep (endpoint + params). " +
        "Use this to get actual business data (orders, customers, products, etc.) for any class in the ontology.",
      parameters: {
        type: "object",
        properties: {
          classIri: {
            type: "string",
            description:
              "Full IRI of the class, e.g. 'http://tianshu.local/erp#SalesOrder' or shorthand like 'erp:SalesOrder'.",
          },
          params: {
            type: "object",
            description:
              "Optional filter parameters for the query. Keys match ParamBinding names declared on the ApiStep (e.g. {customer: '鼎宁', status: '已发货'}).",
            additionalProperties: true,
          },
        },
        required: ["classIri"],
      },
    },
    async execute(args: Record<string, unknown>, _ctx: AgentToolContext): Promise<unknown> {
      const classIri = args.classIri as string;
      if (!classIri) {
        return { error: "classIri is required" };
      }

      // Expand shorthand IRIs (e.g., "erp:SalesOrder" -> full IRI)
      let fullIri = classIri;
      if (classIri.includes(":") && !classIri.startsWith("http")) {
        const [prefix, local] = classIri.split(":");
        const prefixMap: Record<string, string> = {
          erp: "http://tianshu.local/erp#",
          step: "http://tianshu.local/step#",
          wf: "http://tianshu.local/wf#",
        };
        if (prefixMap[prefix]) {
          fullIri = prefixMap[prefix] + local;
        }
      }

      try {
        const params = args.params as Record<string, unknown> | undefined;
        const result = await deps.fetch(fullIri, params);
        return {
          ok: true,
          classIri: fullIri,
          count: result.instances.length,
          instances: result.instances,
          ...(result.endpoint && { endpoint: result.endpoint }),
          ...(result.message && { message: result.message }),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}