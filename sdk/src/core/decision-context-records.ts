import type { AgentRunRequest, WorkflowEdgeMap } from "./types.js";
import type { InvocationInputs } from "./harness-runtime/contracts.js";
import { workflowRuntimeFacts } from "./workflow-context.js";
import { blockedBranches } from "./internal/shared/search-tree.js";
import type { SearchTreeSnapshot } from "./search-tree.js";
import { redactConversationText, redactTrace } from "./utils.js";

export type Section = "Workflow" | "运行" | "搜索树" | "用户要求";
export interface ContextRecord {
  section: Section;
  id: string;
  text: string;
  priority: number;
  compact?: string;
}
type ObjectRow = Record<string, unknown>;
const small = (value: string, limit = 320) => value.length <= limit ? value : value.slice(0, limit) + "…";
function brief(value: unknown, limit?: number) {
  if (value == null) return undefined;
  return small(typeof value === "string" ? redactConversationText(value) : redactTrace(JSON.stringify(value)), limit);
}

export function decisionScope(request: AgentRunRequest, inputs: InvocationInputs) {
  // Never infer a management role from the name of a Worker or a stored session.
  const snapshot = inputs.workflowContext;
  const main = request.kind === "main" && request.agent === "main";
  const group = snapshot?.scope === "group" ? snapshot.groupId : undefined;
  const role = main ? "main" : group ? "leader" : "worker";
  return { role, group, permission: request.permission, taskRole: request.executionContext?.role,
    control: request.control?.collaboration?.role };
}

/** Only project facts go inline. Private prompts, credentials, Skill/MCP
 * configuration, canvas coordinates and implementation code stay out. */
export function decisionRecords(request: AgentRunRequest, inputs: InvocationInputs, tree?: SearchTreeSnapshot) {
  const records: ContextRecord[] = [];
  function add(section: Section, id: string, value: unknown, priority: number, compact?: unknown) {
    const text = redactTrace(JSON.stringify(value));
    records.push({ section, id, text, priority, ...(compact !== undefined && { compact: redactTrace(JSON.stringify(compact)) }) });
  }
  const { project: state, agent, executionContext: execution } = request;
  const { role, group } = decisionScope(request, inputs);
  const main = role === "main";
  const leader = role === "leader";
  const orchestration = state.orchestration;
  const groups = orchestration?.scopedWorkflow?.groups ?? [];
  const local = groups.find(g => g.id === group);
  const routes = (scope: string, map: WorkflowEdgeMap) => {
    for (const [source, paths] of Object.entries(map)) add("Workflow", scope + "/出边/" + source, paths, 3);
  };
  if (orchestration?.agents) {
    if (main) {
      add("Workflow", "全局", { input: orchestration.input, termination: orchestration.termination,
        rootAgentIds: orchestration.scopedWorkflow?.rootAgentIds, resultFormat: orchestration.resultFormat,
        allowUserIntervention: orchestration.allowUserIntervention, allowMainReconfiguration: orchestration.allowMainReconfiguration }, 0);
      routes("全局", orchestration.routes ?? {});
      for (const [id, plan] of Object.entries(orchestration.decisionPlans ?? {})) add("Workflow", "判断/" + id, plan, 3);
      for (const loop of orchestration.loops ?? []) add("Workflow", "循环/" + loop.id, loop, 3);
    } else {
      add("Workflow", "全局交付约束", { resultFormat: orchestration.resultFormat,
        terminationCondition: orchestration.termination?.condition }, 1);
    }
    const members = new Set([agent]);
    for (const g of orchestration.collaborations ?? []) {
      if (!main && g.id !== group) continue;
      if (leader && !local) g.memberAgentIds.forEach(id => members.add(id));
      add("Workflow", "协作组/" + g.id, { name: g.displayName, members: local || groups.some(it => it.id === g.id)
        ? undefined : g.memberAgentIds }, 3);
    }
    for (const g of groups) {
      if (!main && g.id !== group) continue;
      const scope = "组/" + g.id;
      add("Workflow", scope, { parent: g.parentGroupId, leader: g.leaderAgentId, decisionBy: g.decisionBy,
        input: g.workflow.input }, 2);
      for (const node of g.workflow.nodes) {
        if (node.kind === "agent") members.add(node.agentId);
        const child = node.kind === "collaboration" && groups.find(it => it.id === node.groupId);
        add("Workflow", scope + "/节点/" + node.nodeId, { ...node,
          ...(child && { leader: child.leaderAgentId, decisionBy: child.decisionBy }) }, 3);
      }
      routes(scope, g.workflow.routes);
      for (const loop of g.workflow.loops ?? []) add("Workflow", scope + "/循环/" + loop.id, loop, 3);
    }
    for (const def of orchestration.agents) {
      if (!main && !members.has(def.name)) continue;
      const config = state.agents[def.name];
      add("Workflow", "角色/" + def.name, { template: def.template, description: def.description,
        decisionBy: config?.decisionBy, permission: config?.permission }, 3);
    }
    for (const gate of orchestration.gates ?? []) {
      if (!main && (!leader || gate.groupId !== group)) continue;
      const { verifier, ...rules } = gate;
      add("Workflow", "Gate/" + gate.id, { ...rules, verifier: verifier.kind === "agent"
        ? { kind: verifier.kind, agentId: verifier.agentId } : { kind: verifier.kind, interpreter: verifier.interpreter, output: verifier.output } }, 2);
    }
    if (!main && !leader) {
      const run = state.scopedGroupRuns?.find(r => r.id === execution?.groupRunId);
      const scope = run && groups.find(g => g.id === run.groupId);
      // If a group is still being recovered, never substitute the root graph for it.
      const outer = !execution?.groupRunId;
      const targets = scope?.workflow.nodes.filter(n => n.kind === "agent" && n.agentId === agent).map(n => n.nodeId) ??
        (outer ? [agent] : []);
      const map = scope?.workflow.routes ?? (outer ? orchestration.routes : undefined) ?? {};
      for (const target of targets) {
        const upstream = Object.entries(map).filter(([, edges]) => edges.some(e => e.target === target)).map(([id]) => id);
        add("Workflow", "自身/" + target, { upstream, downstream: map[target] ?? [] }, 1);
      }
    }
  }
  const control = request.control;
  const collab = control?.collaboration;
  const candidates = collab && "routeCandidates" in collab ? collab.routeCandidates :
    control?.mainCapabilities?.routeCandidates ?? control?.candidates ?? request.workflowContext?.candidates;
  const task = execution && "executionId" in execution ? execution : undefined;
  const pending = main && state.pendingMainDecision;
  const facts = workflowRuntimeFacts(inputs.workflowContext);
  add("运行", "本轮", { role, agent, groupId: group, groupRunId: execution?.groupRunId, execution: task?.executionId,
    task: task?.taskId, epoch: task?.ownershipEpoch, routeCandidates: candidates,
    ...(main && { status: facts?.runState ?? state.status, phase: state.phase, currentNode: facts?.currentNode ?? state.activeNodeRunId,
      frozen: facts?.frozen ?? state.collaboration?.frozen, loopIterations: state.loopIterations, loopBatches: state.loopBatches }),
    ...(pending && { decision: pending.reason, source: pending.sourceAgent, diagnostic: brief(pending.diagnostic) }) }, 0);
  if (main || leader) {
    const scoped = facts?.scopedRuntime as ObjectRow | undefined;
    const sources: Record<string, unknown> = {
      nodeRuns: main ? facts?.nodeRuns ?? state.nodeRuns : undefined, groupRuns: facts?.groupRuns ?? state.groupRuns,
      tasks: facts?.tasks ?? state.tasks, executions: facts?.executions ?? state.executions,
      members: facts?.members, groups: scoped?.groupRuns ?? state.scopedGroupRuns,
      arrivals: scoped?.arrivals ?? state.scopedArrivals, scopedExecutions: scoped?.executions ?? state.scopedExecutions,
      integrations: scoped?.finalIntegrations ?? state.scopedFinalIntegrations, issues: scoped?.issues ?? state.scopedGroupIssues,
      merges: scoped?.agentMerges ?? state.scopedAgentMerges, groupMerges: scoped?.groupFinalMerges ?? state.scopedGroupFinalMerges,
      gates: state.workflowGates
    };
    for (const [name, rows] of Object.entries(sources)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows as ObjectRow[]) {
        if (leader && (!execution?.groupRunId || (name === "groups" || name === "groupRuns" ? row.id : row.groupRunId) !== execution.groupRunId)) continue;
        const id = row.id ?? row.requestId ?? row.executionId ?? row.taskId ?? row.agentId;
        if (!id) continue;
        const fields = ["status", "runState", "rawStatus", "agentId", "assigneeAgentId", "leaderAgentId", "node", "nodeId",
          "targetNodeId", "groupId", "groupRunId", "taskId", "dependencyTaskIds", "executionId", "currentExecutionId",
          "ownershipEpoch", "workflowRevision", "resultPath", "reportPath", "pullRequestId", "commit", "gateId", "kind", "reason"];
        const record = Object.fromEntries(fields.flatMap(k => row[k] == null ? [] : [[k, row[k]]]));
        const issue = row.failureReason ?? row.waitReason ?? row.message ?? row.summary;
        add("运行", name + "/" + id, { ...record, assignment: brief(row.assignment), issue: brief(issue) },
          name === "issues" || issue ? 1 : /complete|cancel|succeed|merged|closed/.test(String(row.status)) ? 7 : 2);
      }
    }
    if (main) for (const file of state.artifacts ?? []) {
      add("运行", "证据/" + file.id, { agent: file.agent, title: file.title, path: file.path }, 4);
    }
  } else {
    const current = state.tasks?.find(t => t.id === task?.taskId);
    if (current) {
      for (const row of state.tasks ?? []) {
        if (row.id === current.id || current.dependencyTaskIds.includes(row.id))
          add("运行", "任务/" + row.id, { status: row.status, agent: row.assigneeAgentId, dependencies: row.dependencyTaskIds }, 1);
      }
    }
  }
  if (tree) {
    const { nodes, root } = tree.tree;
    const sameGoal = root.name === state.requirement;
    const description = root.description === state.requirement ? "同用户原始要求" : brief(root.description);
    add("搜索树", "root", { goal: sameGoal ? "同用户原始要求" : root.name, description, inputs: root.inputs.map(input => input.path) }, 0,
      { goal: sameGoal ? "同用户原始要求" : small(root.name, 128), inputCount: root.inputs.length });
    const blocked = blockedBranches(nodes);
    // When the tree outgrows a turn, keep the context of active work and
    // reviews ahead of unrelated experiments, regardless of insertion order.
    const byId = new Map(nodes.map(n => [n.id, n]));
    const related = new Set<string>();
    const queue = nodes.filter(n => n.claim || n.assignedTo || n.required);
    while (queue.length) {
      const current = queue.pop()!;
      if (related.has(current.id)) continue;
      related.add(current.id);
      const parent = byId.get(current.parentId);
      const original = current.reviewOf && byId.get(current.reviewOf);
      if (parent) queue.push(parent);
      if (original) queue.push(original);
    }
    for (const n of nodes) {
      const owner = n.claim?.actor;
      const key = { parent: n.parentId, name: small(n.name, 128), status: n.execution?.status ?? "not_started",
        owner: owner?.agentId, task: owner?.taskId ?? owner?.executionId, assignedTo: n.assignedTo, required: n.required || undefined,
        reviewOf: n.reviewOf, prunedBy: blocked.get(n.id), reason: brief(n.pruned?.reason, 128), result: brief(n.result, 128) };
      const actor = n.recorded?.actor;
      const last = n.notes?.at(-1);
      const suggestion = n.notes?.slice().reverse().find(note => note.action === "suggest_prune");
      add("搜索树", n.id, { ...key, name: n.name, goal: brief(n.goal ?? n.description), hypothesis: brief(n.hypothesis),
        method: brief(n.method), conditions: brief(n.conditions), parameters: brief(n.parameters), change: brief(n.change), reason: brief(n.pruned?.reason),
        by: actor?.kind === "agent" ? actor.agentId : undefined, details: brief(n.execution?.details), result: brief(n.result),
        evidence: n.evidence?.slice(0, 5), evidenceCount: n.evidence?.length, version: n.version, previousAttempt: n.previousAttempt, evaluation: brief(n.evaluation),
        note: last && { action: last.action, reason: brief(last.reason) }, suggestion: suggestion && suggestion !== last ? brief(suggestion.reason) : undefined },
        owner?.agentId === agent || n.assignedTo === agent || n.required ? 0 : related.has(n.id) || suggestion ? 1 :
          n.execution?.status === "succeeded" || blocked.has(n.id) ? 6 : 4, key);
    }
  }
  return records;
}
