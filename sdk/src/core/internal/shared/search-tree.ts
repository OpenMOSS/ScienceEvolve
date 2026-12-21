import { z } from "zod";

export const searchTreeId = z.string().min(1).max(128).regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u);
const text = z.string().trim().min(1).max(16_000);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const file = z.string().min(1).max(1024).refine(value => !value.includes("\\") && !value.includes("\0") &&
  !value.startsWith("/") && value.split("/").every(part => part && part !== "." && part !== ".."), "Expected a relative input file path");
const description = z.string().max(16_000).optional();
const base = { id: searchTreeId, parentId: searchTreeId, name: text, description };
const plan = {
  goal: text.optional(), hypothesis: text.optional(), method: text.optional(), change: text.optional(),
  parameters: z.record(z.unknown()).optional(), conditions: text.optional(), source: text.optional(), reviewOf: searchTreeId.optional()
};
const version = z.discriminatedUnion("status", [
  z.object({ status: z.literal("uncommitted") }).strict(),
  z.object({ status: z.literal("committed"), commit: sha }).strict()
]);
const execution = z.object({
  status: z.enum(["not_started", "running", "succeeded", "failed", "unknown"]), details: text.optional(),
  performedAt: z.string().datetime({ offset: true }).optional()
}).strict();
const outcome = {
  version: version.optional(), execution: execution.optional(), result: z.unknown().optional(),
  evidence: z.array(text).max(100).optional(), evaluation: z.unknown().optional()
};

export const treeAgentSchema = z.object({
  kind: z.literal("agent"), agentId: text, invocationId: text, executionId: text.optional(), scopeId: text.optional(),
  taskId: text.optional(), coordinatorEpoch: z.number().int().nonnegative().optional(), ownershipEpoch: z.number().int().nonnegative().optional(), role: z.enum(["main", "leader", "worker"]).optional()
}).strict();
export const treeActorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }).strict(), treeAgentSchema
]);
export type SearchTreeActor = z.infer<typeof treeActorSchema>;
const provenance = { actor: treeActorSchema, at: z.string().datetime() };
export const treeDecision = z.enum(["note", "evaluation", "suggest_prune", "prune", "restore", "release", "reassign", "move", "protect", "unprotect"]);
const note = z.object({ ...provenance, action: treeDecision, reason: text }).strict();
const claim = z.object({ actor: treeAgentSchema, at: provenance.at }).strict();
export type SearchTreeClaim = z.infer<typeof claim>;

// Drafts and agent proposals never carry authority, ownership or previous outcomes.
export const newSearchNodeSchema = z.object({ ...base, kind: z.literal("node").optional(), ...plan }).strict();
export const searchTreeProgressSchema = z.object({
  ...plan, ...outcome, execution
}).omit({ reviewOf: true }).strict();

const stored = z.object({
  ...base, kind: z.literal("node"), ...plan, ...outcome,
  created: z.object(provenance).strict().optional(), recorded: z.object(provenance).strict().optional(),
  origin: z.enum(["user", "suggested"]).optional(), required: z.boolean().optional(),
  previousAttempt: sha.optional(), claim: claim.optional(), assignedTo: text.optional(), pruned: note.optional(), notes: z.array(note).optional()
}).strict();
export type SearchNode = z.infer<typeof stored>;
export type SearchTreeNode = SearchNode;

// Read v1 project drafts, immutable Git commits and pre-existing SQLite mirrors.
// The original IDs, parent links, evidence, code references and inputs stay intact.
// v1 fingerprints are computed from parsed JSON, including key order.
const legacyDirection = z.object({ id: searchTreeId, kind: z.literal("direction"), parentId: searchTreeId, name: text, description }).strict();
const legacyCandidate = z.object({
  id: searchTreeId, kind: z.literal("candidate"), parentId: searchTreeId, name: text, description,
  goal: text, source: text, change: plan.change, parameters: plan.parameters, version, execution,
  result: outcome.result, evidence: outcome.evidence, evaluation: outcome.evaluation
}).strict();
export const legacyTreeNodeSchema = z.discriminatedUnion("kind", [legacyDirection, legacyCandidate]);
export const searchTreeNodeSchema = z.discriminatedUnion("kind", [stored, legacyDirection, legacyCandidate])
  .transform((node): SearchNode => ({ ...node, kind: "node" }));
export const initialNodeSchema = newSearchNodeSchema.extend({
  origin: z.enum(["user", "suggested"]).optional(), required: z.boolean().optional()
});
export type InitialSearchNode = z.infer<typeof initialNodeSchema>;
const root = z.object({ name: text, description, inputFiles: z.array(file).max(1000).optional() }).strict();
const config = z.union([
  z.object({ root, nodes: z.array(initialNodeSchema).max(2000).default([]) }).strict(),
  z.object({ root, directions: z.array(legacyDirection).max(2000) }).strict()
]);
export type SearchTreeConfig = z.infer<typeof config>;
export function initialSearchNodes(value: SearchTreeConfig): (InitialSearchNode & { kind: "node" })[] {
  return ("directions" in value ? value.directions : value.nodes ?? []).map(node => ({ ...node, kind: "node" as const }));
}
export const searchTreeConfigSchema = config.superRefine((value, context) => {
  try { validateNodes(initialSearchNodes(value)); }
  catch (error) { context.addIssue({ code: "custom", message: (error as Error).message }); }
});

export function validateNodes(nodes: SearchNode[]) {
  const map = new Map(nodes.map(node => [node.id, node]));
  if (map.size !== nodes.length || map.has("root")) throw new Error("Search tree node identities must be unique; root is reserved");
  // Bound total work even for a 10,000-node chain.
  const checked = new Set(["root"]);
  for (const node of nodes) {
    const path = new Set<string>();
    let current = node;
    while (!checked.has(current.id)) {
      if (path.has(current.id)) throw new Error("Search tree cycle at " + current.id);
      path.add(current.id);
      if (current.parentId === "root") break;
      const parent = map.get(current.parentId);
      if (!parent) throw new Error("Search tree parent " + current.parentId + " does not exist");
      current = parent;
    }
    for (const id of path) checked.add(id);
    if (node.reviewOf && (node.reviewOf === node.id || !map.has(node.reviewOf)))
      throw new Error("Review must reference another existing node");
    const status = node.execution?.status;
    if (status === "succeeded" && !node.evidence?.length)
      throw new Error("Node " + node.id + ": succeeded requires execution evidence");
    if ((!status || status === "not_started") && (node.result !== undefined || node.evaluation !== undefined))
      throw new Error("Unexecuted ideas cannot carry experimental results or evaluations");
    if (node.claim && status !== "running") throw new Error("Only running nodes can be claimed");
    if (node.claim && node.assignedTo) throw new Error("A claimed node cannot have a pending assignment");
  }
}

/** Index the closest explicitly pruned ancestor (including self), without modifying descendants. */
export function blockedBranches(nodes: Pick<SearchNode, "id" | "parentId" | "pruned">[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const blocked = new Map<string, string>();
  const seen = new Set(["root"]);
  for (const start of nodes) {
    let current: typeof start | undefined = start;
    const trail: string[] = [];
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.pruned) { blocked.set(current.id, current.id); break; }
      trail.push(current.id);
      current = byId.get(current.parentId);
    }
    const ancestor = current && blocked.get(current.id);
    if (ancestor) for (const id of trail) blocked.set(id, ancestor);
  }
  return blocked;
}

export function treeOverview(nodes: SearchNode[]) {
  const blocked = blockedBranches(nodes);
  return nodes.map(({ id, kind, name, parentId, claim, execution, required, assignedTo }) => ({
    id, kind, name, parentId, ...(execution && { status: execution.status }),
    ...(claim && { owner: claim.actor.agentId }), ...(assignedTo && { assignedTo }),
    ...(blocked.has(id) && { prunedBy: blocked.get(id) }), ...(required && { required })
  }));
}
