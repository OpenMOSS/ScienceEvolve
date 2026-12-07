import { zodToJsonSchema } from "zod-to-json-schema";
import { gateRequestSchema } from "./workflow-gate.js";
import type { RuntimeMcpToolDefinition } from "./harness-runtime/contracts.js";

export function workflowGateTools(): RuntimeMcpToolDefinition[] {
  return [{ name: "workflow_gate", description: "List Gates with list and inspect their state with read. For a code Gate, prepare the Gate and run the supplied code with its bound input in your native Shell. You may use the example command or run a script. Report its actual JSON or text output, then choose an eligible path. For an Agent Gate, the assigned checker reports its judgment. Read retained outcomes before repeating a check.",
    inputSchema: zodToJsonSchema(gateRequestSchema, { $refStrategy: "none" }) as Record<string, unknown> }];
}
