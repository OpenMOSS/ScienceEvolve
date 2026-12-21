import { zodToJsonSchema } from "zod-to-json-schema";
import { newSearchNodeSchema, searchTreeProgressSchema } from "./internal/shared/search-tree.js";
import { SearchTreeStore, type SearchTreeSnapshot } from "./search-tree.js";
import { SearchTreeParticipation, treeInvocationActor } from "./search-tree-participation.js";
export { treeInvocationActor } from "./search-tree-participation.js";
import type { AgentRunRequest } from "./types.js";
import type { RuntimeMcpToolDefinition } from "./harness-runtime/contracts.js";

// Keep the model-facing contract compact. The store parses a strict discriminated
// union and checks the authenticated identity again for every write.
function fields(schema: typeof newSearchNodeSchema | typeof searchTreeProgressSchema) {
  const { $schema, ...object } = zodToJsonSchema(schema, { $refStrategy: "none" });
  return object;
}
const node = fields(newSearchNodeSchema);
const progress = fields(searchTreeProgressSchema);
export function searchTreeTools(main = false): RuntimeMcpToolDefinition[] {
  const operations = ["overview", "node", "subtree", "history", "input", "put", "claim", "record", "annotate", "release"];
  if (main) operations.push("prune", "restore", "move", "reassign");
  return [{ name: "search_tree", description: [
    "Shared project search. Use the latest tree revision (40 hex) as expectedRevision and a new requestId per write. Reuse the ID only for identical replay. Read overview after conflict.",
    "Before exploring claim an existing nodeId OR atomically claim a new node {id,parentId,name,...}. Root ID is root. put adds an unclaimed plan only.",
    "record your nodeId with progress {execution:{status:'running'|'succeeded'|'failed',details},result,evidence:[paths]}. Success needs evidence, failure needs details. Terminal record releases ownership. For separate verification set reviewOf on a new node.",
    "annotate needs nodeId, action and reason. release returns your claim with reason.",
    ...(main ? ["Only Main can prune/restore, move with parentId or reassign to agentId. Supply nodeId and reason. Confirm prior execution stopped."] : []),
    "Queries: node(nodeId,revision?), subtree(nodeId), history(limit,before=nextBefore), input(path). This tool never runs experiments or routes tasks."
  ].join(" "), inputSchema: { type: "object", required: ["operation"], additionalProperties: false, properties: {
    operation: { type: "string", enum: operations }, node, progress,
    nodeId: { type: "string" }, path: { type: "string" }, requestId: { type: "string" },
    expectedRevision: { type: "string" }, revision: { type: "string" }, before: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 100 }, reason: { type: "string" },
    action: { enum: ["note", "evaluation", "suggest_prune"], type: "string" },
    ...(main ? { agentId: { type: "string" }, parentId: { type: "string" } } : {})
  } } }];
}

export async function requestInvocationSearchTree(request: AgentRunRequest, input: unknown): Promise<unknown> {
  if (!request.project.searchTree) throw new Error("Search tree is not enabled for this project");
  if (!request.onProjectStateRequest) throw new Error("Search tree invocation authority is unavailable");
  const currentRole = async () => {
    const identity = await request.onProjectStateRequest!({ operation: "list", kind: "project" });
    const role = identity && typeof identity === "object" && "role" in identity ? identity.role : undefined;
    if (role !== "worker" && role !== "leader" && role !== "main") throw new Error("Search tree invocation authority is unavailable");
    return role;
  };
  const role = await currentRole();
  const actor = treeInvocationActor(request, role);
  let value = input;
  // Some adapters serialize structured tool arguments once.
  if (input && typeof input === "object" && "operation" in input) {
    if (input.operation === "history" && "limit" in input && typeof input.limit === "string" && /^(?:[1-9]\d?|100)$/.test(input.limit)) {
      value = { ...input, limit: Number(input.limit) };
    }
    const field = input.operation === "record" ? "progress" : "node";
    const raw = (input as Record<string, unknown>)[field];
    if (["put", "claim", "record"].includes(String(input.operation)) && typeof raw === "string") {
      let object: unknown;
      try { object = JSON.parse(raw); } catch { throw new Error("Invalid search tree JSON " + field); }
      if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error("Expected object for " + field);
      value = { ...input, [field]: object };
    }
  }
  const result = await new SearchTreeStore(request.project.id, request.projectPath, request.project.git?.enabled === true)
    .request(actor, value, {
      agents: Object.keys(request.project.agents ?? {}), stopped: request.searchClaimStopped,
      beforeCommit: async () => {
        if (await currentRole() !== role) throw new Error("Search tree invocation authority changed");
      }
    });
  if (!result || typeof result !== "object" || !("tree" in result)) return result;
  // Returning an entire tree on every successful write would duplicate the prompt.
  const { revision, tree } = result as SearchTreeSnapshot;
  if (tree.schemaVersion === 1) return { revision, requestId: tree.update.requestId, replay: true };
  await new SearchTreeParticipation(request).afterWrite({ revision, tree });
  return { revision, operation: tree.update.operation, nodeId: tree.update.nodeId, requestId: tree.update.requestId };
}
