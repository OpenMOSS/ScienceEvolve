import { workflowOuterNodeRefs } from "./agent-orchestration.js";
import type { NodeRef, OverallProgress, ProjectState, WorkflowEdgeMap, WorkflowLoop } from "./types.js";

type Snapshot = Pick<ProjectState, "status" | "orchestration" | "workflowRevision" | "nodeRuns" |
  "activeNodeRunId" | "scopedGroupRuns" | "scopedArrivals" | "scopedExecutions" | "executions" |
  "runtime" | "currentAgent">;
type Graph = { routes: WorkflowEdgeMap; loops?: WorkflowLoop[] };
type Milestones = NonNullable<OverallProgress["milestones"]>;
type Arrival = NonNullable<Snapshot["scopedArrivals"]>[number];

/**
 * A milestone must be on every path from its entry to Finish. Compute immediate
 * postdominators once per graph. Begin with a shortest-path tree to Finish,
 * then intersect successor chains at forks until every edge is accounted for.
 * Parents only move towards Finish. Loop limits never need to be unrolled.
 */
function requiredSteps(nodes: NodeRef[], graph: Graph, budget: { left: number }, termination?: string) {
  // A large imported graph with many shared tails should never stall a view.
  const tick = () => {
    if (--budget.left < 0) throw new Error("Workflow display traversal limit reached");
  };
  const edges = new Map(nodes.map(n => [n.nodeId, new Set((graph.routes[n.nodeId] ?? []).map(e => e.target))]));
  if (termination) edges.get(termination)?.add("finish");
  for (const loop of graph.loops ?? []) {
    edges.get(loop.from)?.add(loop.to);
    edges.get(loop.from)?.add(loop.exitTo);
  }
  const incoming = new Map<string, string[]>();
  for (const [source, targets] of edges) for (const target of targets) {
    tick();
    const list = incoming.get(target) ?? [];
    list.push(source);
    incoming.set(target, list);
  }
  const order = ["finish"];
  const rank = new Map([["finish", 0]]);
  const parent = new Map<string, string>();
  for (const target of order) for (const source of incoming.get(target) ?? []) {
    if (rank.has(source)) continue;
    rank.set(source, order.length);
    order.push(source);
    parent.set(source, target);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [source, previous] of parent) {
      let common = previous;
      for (let target of edges.get(source)!) {
        tick();
        if (!rank.has(target)) continue;
        while (target !== common) {
          tick();
          if (rank.get(common)! > rank.get(target)!) common = parent.get(common)!;
          else target = parent.get(target)!;
        }
      }
      if (common !== previous) {
        parent.set(source, common);
        changed = true;
      }
    }
  }
  const refs = new Map(nodes.map(n => [n.nodeId, n]));
  return (entry: string) => {
    const steps: NodeRef[] = [];
    for (let id = entry; parent.has(id); id = parent.get(id)!) {
      tick();
      const node = refs.get(id)!;
      // A delivered Gate may have selected a repair. Count the work beyond it.
      if (node.kind !== "gate" && !(node.kind === "agent" && node.agentId === "main")) steps.push(node);
    }
    const last = steps.at(-1);
    const directFinish = last && edges.get(last.nodeId)?.size === 1 && edges.get(last.nodeId)?.has("finish");
    return { steps, directFinish };
  };
}

/** Presentation only. No clock, writes, callbacks, model requests, or scheduler state transitions. */
export function workflowMilestones(state: Snapshot): Milestones | undefined {
  const template = state.orchestration;
  if (!template?.input || !template.routes || !template.termination || !state.nodeRuns) return;
  const current = (run: { workflowRevision: number }) =>
    state.workflowRevision === undefined || run.workflowRevision === state.workflowRevision;
  const runs = state.nodeRuns.filter(current);
  // Legacy projects without durable observations keep the original display.
  if (!runs.length && !state.scopedGroupRuns?.some(current)) return;

  const groups = new Map((template.scopedWorkflow?.groups ?? []).map(g => [g.id, g]));
  const scope = new Map((state.scopedGroupRuns ?? []).filter(current).map(g => [g.id, g]));
  const arrivals = state.scopedArrivals ?? [];
  const byRequest = new Map(arrivals.map(a => [a.requestId, a]));
  const successors = new Set(arrivals.map(a => a.sourceRunId));
  const roots = new Map<string, Arrival>();
  function entryFor(arrival: Arrival) {
    // Before pathContext was introduced, only the source chain was persisted.
    // Follow strictly earlier receipts in the same scope, memoizing shared chains.
    const trail: Arrival[] = [];
    let cursor = byRequest.get(arrival.pathContext?.pathId ?? arrival.requestId);
    while (cursor && cursor.groupRunId === arrival.groupRunId) {
      const known = roots.get(cursor.requestId);
      if (known || cursor.sourceRunId === "input:" + cursor.groupRunId) {
        const entry = known ?? cursor;
        for (const item of trail) roots.set(item.requestId, entry);
        return entry;
      }
      const source = byRequest.get(cursor.sourceRunId);
      if (!source || source.sequence >= cursor.sequence) break;
      trail.push(cursor);
      cursor = source;
    }
  }
  const done = new Map<string, Set<string>>();
  const key = (group: string, entry: string) => JSON.stringify([group, entry]);
  for (const a of arrivals) {
    const group = scope.get(a.groupRunId);
    if (!group || a.status !== "completed") continue;
    const workflow = groups.get(group.groupId)?.workflow;
    if (!workflow) continue;
    // A shared Gate or Agent can process several parallel branches. Keep each
    // entry separate and collapse retries, repeated activations and epochs.
    const start = entryFor(a);
    if (!start) continue;
    const branch = key(group.groupId, start.targetNodeId);
    const reached = done.get(branch) ?? new Set<string>();
    reached.add(a.targetNodeId);
    // Completion and routing are committed together. In a conditional tail,
    // a repair/continuation has a successor, a delivered path ends here.
    if (!successors.has(a.requestId) && workflow.routes[a.targetNodeId]?.some(edge => edge.target === "finish")) {
      reached.add("finish");
    }
    done.set(branch, reached);
  }

  let total = 1, completed = 0; // Reserve the last milestone for confirmed project completion.
  const budget = { left: 100_000 };
  const expanded = new Set<string>();
  function count(steps: NodeRef[], reached?: Set<string>) {
    for (const step of steps) {
      total++;
      if (reached?.has(step.nodeId)) completed++;
      if (step.kind !== "collaboration" || expanded.has(step.groupId)) continue;
      const group = groups.get(step.groupId);
      if (!group) continue;
      expanded.add(group.id);
      const plan = requiredSteps(group.workflow.nodes, group.workflow, budget);
      for (const entry of group.workflow.input.edges) {
        const path = plan(entry.target);
        const branch = done.get(key(group.id, entry.target));
        count(path.steps, branch);
        if (!path.directFinish) {
          total++;
          if (branch?.has("finish")) completed++;
        }
      }
    }
  }
  // Main can dispatch to any node and terminate directly. Pin its first actual
  // business dispatch for this revision; a later loopback cannot change the plan.
  const entry = template.input.target === "main"
    ? runs.find(r => r.node.nodeId !== "main")?.node.nodeId ?? "main"
    : template.input.target;
  const outer = requiredSteps(workflowOuterNodeRefs(template), template, budget, template.termination.agent);
  count(outer(entry).steps, new Set(runs.filter(r => r.status === "completed").map(r => r.node.nodeId)));
  const executions = new Set(state.executions?.map(e => e.taskId)).size +
    new Set(state.scopedExecutions?.map(e => e.id)).size;
  const phase = milestonePhase(state, runs.find(r => r.id === state.activeNodeRunId)?.node);
  return { completed: state.status === "completed" ? total : completed, total,
    executions: Math.max(executions, state.runtime?.executionCount ?? 0), ...(phase ? { phase } : {}) };
}

function milestonePhase(state: Snapshot, active?: NodeRef): string | undefined {
  if (state.status !== "running" || state.runtime?.waiting || state.runtime?.leaseState === "recovering") return;
  const execution = state.scopedExecutions?.find(e => e.id === state.runtime?.executionId && e.status === "running");
  const arrival = execution && state.scopedArrivals?.find(a => a.requestId === execution.arrivalRequestId);
  if (arrival?.targetKind === "gate" || active?.kind === "gate") return "正在进行质量检查";
  if (active?.kind === "collaboration" && state.scopedGroupRuns?.some(g => g.groupId === active.groupId &&
    g.status === "integrating" && g.workflowRevision === state.workflowRevision)) return "正在整合协作组成果";
  const agent = execution?.agentId ?? state.runtime?.currentAgent ?? state.currentAgent;
  if (agent) return agent + " 正在执行";
  if (active?.kind === "collaboration") return "协作组正在执行";
}

/** Also handles persisted views produced by earlier ACS Worker releases. */
export function withWorkflowMilestones<T extends Snapshot & { overallProgress: OverallProgress }>(view: T): T {
  if (!view.overallProgress) return view;
  try {
    const milestones = workflowMilestones(view);
    if (!milestones) return view;
    const percent = view.status === "completed" ? 100 :
      Math.min(99.9, Math.round(1000 * milestones.completed / milestones.total) / 10);
    return { ...view, overallProgress: { ...view.overallProgress, percent, milestones } };
  } catch {
    // Incomplete historical templates must never block reading or resuming a project.
    return view;
  }
}
