import { z } from "zod";
import {
  blockedBranches, legacyTreeNodeSchema, newSearchNodeSchema, searchTreeId as id,
  searchTreeProgressSchema, type SearchNode, type SearchTreeActor, type SearchTreeClaim,
} from "./internal/shared/search-tree.js";

export class SearchTreeRequestError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413, message: string) {
    super(message);
    this.name = "SearchTreeRequestError";
  }
}

const text = z.string().trim().min(1).max(16_000);
const base = { requestId: text, expectedRevision: z.string().regex(/^[a-f0-9]{40}$/) };
const target = { ...base, nodeId: id };
const decision = { ...target, reason: text };
export const mutation = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("put"), ...base, node: z.union([newSearchNodeSchema, legacyTreeNodeSchema]) }).strict(),
  z.object({ ...base, operation: z.literal("claim"), nodeId: id.optional(), node: newSearchNodeSchema.optional() }).strict(),
  z.object({ ...target, operation: z.literal("record"), progress: searchTreeProgressSchema }).strict(),
  z.object({ ...decision, operation: z.literal("annotate"), action: z.enum(["note", "evaluation", "suggest_prune"]) }).strict(),
  z.object({ ...decision, operation: z.literal("prune") }).strict(),
  z.object({ ...decision, operation: z.literal("restore") }).strict(),
  z.object({ ...decision, operation: z.literal("move"), parentId: id }).strict(),
  z.object({ ...decision, operation: z.literal("release") }).strict(),
  z.object({ ...decision, operation: z.literal("reassign"), agentId: text }).strict(),
  z.object({ ...decision, operation: z.literal("protect"), required: z.boolean() }).strict(),
  z.object({ operation: z.literal("delete"), ...target }).strict()
]);
export type TreeMutation = z.output<typeof mutation>;
export interface SearchTreeAuthority {
  /** Supplied only by the runtime. An unconfirmed stop never transfers a claim. */
  stopped?: (claim: SearchTreeClaim) => Promise<boolean>;
  beforeCommit?: () => Promise<void>;
  agents?: readonly string[];
}

export function ownsClaim(claim: SearchTreeClaim, actor: SearchTreeActor): boolean {
  const owner = claim.actor;
  if (actor.kind !== "agent" || actor.agentId !== owner.agentId) return false;
  // Continuations of the same fenced execution can finish the original claim.
  if (owner.executionId) return actor.executionId === owner.executionId &&
    owner.ownershipEpoch === actor.ownershipEpoch && owner.taskId === actor.taskId;
  return actor.invocationId === owner.invocationId;
}

export function mutationNodeId(request: TreeMutation) {
  if (request.operation === "put") return request.node.id;
  if (request.operation !== "claim") return request.nodeId;
  if (Boolean(request.node) === Boolean(request.nodeId))
    throw new SearchTreeRequestError(400, "Claim requires either nodeId or one new node");
  return request.node?.id ?? request.nodeId!;
}

function protectedScope(nodes: SearchNode[], id: string) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const visited = new Set<string>();
  for (const node of nodes) {
    if (!node.required) continue;
    let p: SearchNode | undefined = node;
    while (p && !visited.has(p.id)) {
      if (p.id === id) return true;
      visited.add(p.id);
      p = byId.get(p.parentId);
    }
  }
  for (let n = byId.get(id); n; n = byId.get(n.parentId)) if (n.required) return true;
  return false;
}

export function conflictDetails(node?: SearchNode) {
  return node?.claim ? "; " + node.id + " claimed by " + node.claim.actor.agentId : "";
}

const conflict = (message: string) => new SearchTreeRequestError(409, message);
const denied = (message: string) => new SearchTreeRequestError(403, message);

/** The store validates the whole graph and commits this result and its receipt together. */
export async function applyTreeMutation(
  nodes: SearchNode[], actor: SearchTreeActor, request: TreeMutation, authority: SearchTreeAuthority, at: string
): Promise<SearchNode[]> {
  const nodeId = mutationNodeId(request);
  if (nodeId === "root") throw new SearchTreeRequestError(400, "The search tree root cannot be replaced or deleted");
  const index = nodes.findIndex(n => n.id === nodeId);
  const prior = nodes[index] as SearchNode | undefined;
  if (!prior && request.operation !== "put" && !(request.operation === "claim" && request.node))
    throw new SearchTreeRequestError(404, "Search tree node does not exist");
  if (!prior && nodes.length >= 10_000) throw new SearchTreeRequestError(413, "Search tree exceeds 10000 nodes");
  const manager = actor.kind === "user" || (actor.role === "main" && actor.agentId === "main");
  const blocked = blockedBranches(nodes);
  const requireOpen = (id: string) => {
    if (blocked.has(id)) throw conflict("Branch is pruned at " + blocked.get(id));
  };
  const stamp = { actor, at };
  const plan = request.operation === "put" || request.operation === "claim" ? request.node : undefined;
  let node: SearchNode = prior ? { ...prior } : { ...plan!, kind: "node", created: stamp };
  const append = (action: NonNullable<SearchNode["notes"]>[number]["action"], reason: string) => {
    const entry = { ...stamp, action, reason };
    node.notes = [...(node.notes ?? []), entry];
    return entry;
  };
  if (!prior) requireOpen(node.parentId);
  switch (request.operation) {
    case "put": {
      if (request.node.kind === "candidate" && (request.node.execution.status !== "not_started" ||
        request.node.result !== undefined || request.node.evaluation !== undefined || request.node.evidence !== undefined))
        throw new SearchTreeRequestError(400, "Claim the node and record execution evidence with record");
      if (prior) {
        // Only a user can edit labels. Never spread a submitted document onto an existing record.
        if (actor.kind !== "user") throw denied("Only the user may edit labels; use claim, record, move or annotate");
        if (request.node.parentId !== prior.parentId) {
          requireOpen(prior.parentId);
          requireOpen(request.node.parentId);
          append("move", "User changed parent from " + prior.parentId + " to " + request.node.parentId);
        }
        node = { ...node, name: request.node.name, description: request.node.description, parentId: request.node.parentId };
      }
      break;
    }
    case "claim": {
      if (actor.kind !== "agent") throw denied("Only an executing Agent can claim a node");
      if (prior && request.node) throw conflict("Node already exists. Use nodeId to claim it" + conflictDetails(prior));
      requireOpen(nodeId);
      if (node.claim) {
        const old = node.claim.actor;
        // Recovered, fenced execution. A previous owner cannot use the newer epoch.
        if (!old.executionId || old.executionId !== actor.executionId || old.agentId !== actor.agentId ||
            old.taskId !== actor.taskId || old.ownershipEpoch === undefined || actor.ownershipEpoch === undefined ||
            actor.ownershipEpoch <= old.ownershipEpoch) throw conflict("Node already occupied" + conflictDetails(node));
        node.claim = { actor, at };
        break;
      }
      if (node.assignedTo && node.assignedTo !== actor.agentId) throw conflict("Reserved for " + node.assignedTo);
      if (node.execution?.status === "succeeded") throw conflict("Completed experiment. Create a child or a review node");
      if (node.recorded && node.recorded.actor.kind === "agent" && node.recorded.actor.agentId !== actor.agentId &&
          node.execution?.status !== "unknown" && !node.assignedTo &&
          (node.result !== undefined || node.evidence?.length || node.evaluation !== undefined))
        throw conflict("Preserve existing evidence. Create a child or a review node");
      if (!node.recorded && (node.result !== undefined || node.evidence?.length || node.evaluation !== undefined))
        throw conflict("Preserve legacy evidence. Create a child or a review node");
      // Results from an interrupted attempt remain in history, never carry over to a new experiment.
      if (node.recorded || node.execution?.status === "unknown") node.previousAttempt = request.expectedRevision;
      delete node.version;
      delete node.result;
      delete node.evidence;
      delete node.evaluation;
      delete node.recorded;
      delete node.assignedTo;
      node.claim = { actor, at };
      node.execution = { status: "running" };
      break;
    }
    case "record": {
      if (!node.claim || !ownsClaim(node.claim, actor)) throw denied("This execution does not own the claim" + conflictDetails(node));
      const { execution } = request.progress;
      if (execution.status !== "running" && execution.status !== "succeeded" && execution.status !== "failed")
        throw new SearchTreeRequestError(400, "Record running, succeeded or failed");
      if (execution.status === "failed" && !execution.details)
        throw new SearchTreeRequestError(400, "A failed experiment requires a reason in execution.details");
      // Keep every measurement in this attempt. A new claim starts with no evidence.
      const evidence = [...new Set([...(node.evidence ?? []), ...(request.progress.evidence ?? [])])];
      if (evidence.length > 100) throw new SearchTreeRequestError(413, "Use a measurement manifest for more than 100 evidence references");
      if (execution.status === "succeeded" && !evidence.length)
        throw new SearchTreeRequestError(400, "Success requires execution evidence");
      node = { ...node, ...request.progress, ...(evidence.length ? { evidence } : {}), recorded: stamp };
      if (execution.status !== "running") delete node.claim;
      break;
    }
    case "annotate":
      append(request.action, request.reason);
      break;
    case "prune":
    case "restore":
    case "move": {
      if (!manager) throw denied("Only Main or the user can change the search space");
      if (request.operation === "restore") {
        if (!node.pruned) throw conflict("Restore the explicitly pruned ancestor");
        delete node.pruned;
        append("restore", request.reason);
      } else {
        if (actor.kind !== "user" && protectedScope(nodes, nodeId)) throw denied("User-required exploration is protected");
        requireOpen(nodeId);
        if (request.operation === "prune") {
          if (protectedScope(nodes, nodeId)) throw conflict("Unprotect required exploration before pruning");
          node.pruned = append("prune", request.reason);
        } else {
          requireOpen(request.parentId);
          node.parentId = request.parentId;
          append("move", request.reason);
        }
      }
      break;
    }
    case "release":
    case "reassign": {
      if (request.operation === "reassign" && !manager) throw denied("Only Main or the user can reassign");
      if (node.claim && !ownsClaim(node.claim, actor)) {
        if (!manager) throw denied("Only the claimant may return this task");
        if (!await authority.stopped?.(node.claim)) throw conflict("Original execution has not been confirmed stopped");
      }
      if (node.claim) {
        delete node.claim;
        node.execution = { status: "unknown", details: request.reason };
      } else if (request.operation === "release" && (!node.assignedTo || !manager)) {
        throw conflict("Node has no releasable claim");
      }
      delete node.assignedTo;
      if (request.operation === "reassign") {
        requireOpen(nodeId);
        if (!authority.agents?.includes(request.agentId)) throw new SearchTreeRequestError(400, "Unknown project Agent");
        if (node.execution?.status === "succeeded") throw conflict("Completed experiment. Create a review node");
        node.assignedTo = request.agentId;
      }
      append(request.operation, request.reason);
      break;
    }
    case "protect":
      if (actor.kind !== "user") throw denied("Only the user can mark required exploration");
      if (request.required) requireOpen(nodeId);
      node.required = request.required;
      append(request.required ? "protect" : "unprotect", request.reason);
      break;
    case "delete":
      if (actor.kind !== "user") throw denied("Only the user may delete nodes");
      if (node.claim || node.assignedTo) throw conflict("Release the active claim before deleting this node");
      if (nodes.some(n => n.parentId === nodeId)) throw conflict("Move child nodes before deleting their parent");
      if (nodes.some(n => n.reviewOf === nodeId)) throw conflict("This node is referenced by a review");
      return nodes.filter(n => n.id !== nodeId);
  }
  if (prior) nodes[index] = node;
  else nodes.push(node);
  return nodes;
}
