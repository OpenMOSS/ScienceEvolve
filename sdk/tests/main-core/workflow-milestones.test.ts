import { describe, expect, it } from "vitest";
import { SHORT_WORKFLOW } from "./fixtures/short-workflow.js";
import { projectListSummary, publicProjectInterruption } from "../../src/core/project-list-summary.js";
import { LEGACY_RESEARCH_WORKFLOW } from "./fixtures/legacy-research-workflow.js";
import { normalizeAgentOrchestrationTemplate } from "../../src/core/validation.js";
import { workflowMilestones } from "../../src/core/workflow-milestones.js";
import type { AgentOrchestrationTemplate, NodeRef, NodeRun, ProjectView } from "../../src/core/types.js";
import type { ScopedArrivalRecord, ScopedGroupRunRecord } from "../../src/core/collaboration-state/contracts.js";

const agent = (nodeId: string, agentId = nodeId): NodeRef => ({ kind: "agent", nodeId, agentId });
const gate = (nodeId: string): NodeRef => ({ kind: "gate", nodeId, gateId: nodeId });
const group = (nodeId: string, groupId = nodeId): NodeRef => ({ kind: "collaboration", nodeId, groupId });
const strong = (target: string) => [{ kind: "strong" as const, target }];
const weak = (...targets: string[]) => targets.map(target => ({ kind: "weak" as const, target }));
const run = (node: NodeRef, status: NodeRun["status"] = "completed", workflowRevision = 1): NodeRun =>
  ({ id: node.nodeId, node, status, workflowRevision, inputSnapshotRef: "s", activationRequestId: "act", activatedByAgentId: "main" });
const scope = (id: string, groupId = "team", workflowRevision = 1): ScopedGroupRunRecord =>
  ({ id, groupId, workflowRevision, projectId: "project", activationRequestId: "act", leaderAgentId: "main", status: "running" });

function research() {
  const inputs = ["idea", "execution", "writing"];
  const orchestration = {
    schemaVersion: 3, input: { target: "team" }, termination: { agent: "review" },
    routes: { team: strong("review"), review: weak("team", "finish") },
    scopedWorkflow: {
      rootAgentIds: ["main", "review"], groups: [{ id: "team", leaderAgentId: "main", workflow: {
        nodes: [...inputs.map(id => agent(id)), gate("check"), agent("redo", "execution"), agent("accept", "writing")],
        input: { edges: inputs.map(target => ({ kind: "parallel", target })) },
        routes: { idea: strong("check"), execution: strong("check"), writing: strong("check"),
          check: weak("redo", "accept"), redo: strong("check"), accept: strong("finish") }
      } }]
    }
  } as AgentOrchestrationTemplate;
  const arrivals: ScopedArrivalRecord[] = [];
  const add = (target: string, previous?: ScopedArrivalRecord, status = "completed", groupRunId = "g") => {
    const requestId = "r" + arrivals.length;
    const row: ScopedArrivalRecord = {
      sequence: arrivals.length + 1, requestId, groupRunId, targetNodeId: target,
      targetKind: target === "check" ? "gate" : "agent", status,
      sourceRunId: previous?.requestId ?? "input:" + groupRunId,
      pathContext: { pathId: previous?.pathContext?.pathId ?? requestId, loops: {} }
    };
    arrivals.push(row);
    return row;
  };
  const view = {
    id: "project", workflowRevision: 1, status: "running", phase: "resident:running", turn: 0, orchestration,
    activeNodeRunId: "team", nodeRuns: [run(group("team"), "running")], scopedGroupRuns: [scope("g")],
    scopedArrivals: arrivals, scopedExecutions: [], overallProgress: { percent: 0, estimated: true, label: "旧进度", successfulCalls: 0 }
  } as ProjectView;
  return { view, inputs, add, arrivals, workflow: orchestration.scopedWorkflow!.groups[0].workflow };
}

describe("read-only workflow progress", () => {
  it("counts mandatory work on each parallel path, never repair iterations or skipped acceptance", () => {
    const { view, inputs, add } = research();
    const [a, b, c] = inputs.map(id => add(id));
    let last = a;
    for (let i = 0; i < 36; i++) last = add("redo", add("check", last));
    add("accept", add("check", b), "skipped");
    const check = add("check", c, "running");
    view.scopedExecutions = Array.from({ length: 79 }, (_, i) => ({ id: String(i), status: "running",
      agentId: "review", arrivalRequestId: check.requestId })) as ProjectView["scopedExecutions"];
    view.runtime = { status: "running", executionId: "78", executionCount: 79, stateRevision: 1, phase: view.phase, activities: [] };
    const before = structuredClone(view);
    const detail = publicProjectInterruption(view);
    expect(detail.overallProgress).toMatchObject({ percent: 33.3, milestones: {
      completed: 3, total: 9, executions: 79, phase: "正在进行质量检查" } });
    expect(projectListSummary(view)).toMatchObject({ overallProgress: detail.overallProgress, workflowRevision: 1 });
    expect(view).toEqual(before);
    expect(detail.turn).toBe(0);
    expect(detail.scopedArrivals).toBe(view.scopedArrivals);
    const pass = add("accept", add("check", last));
    expect(workflowMilestones(view)?.completed).toBe(4);
    view.scopedArrivals!.push(pass);
    expect(workflowMilestones(view)?.completed).toBe(4);
    check.status = "completed";
    add("accept", check);
    expect(workflowMilestones(view)?.completed).toBe(5);
  });

  it("does not lose delivered milestones during pauses, retries or subsequent outer runs", () => {
    const { view, inputs, add } = research();
    for (const id of inputs) add("accept", add("check", add(id)));
    expect(workflowMilestones(view)).toMatchObject({ completed: 6, total: 9 });
    view.nodeRuns![0].status = "completed";
    view.nodeRuns!.push(run(agent("review")), run(group("team"), "running"));
    for (const status of ["running", "retrying", "interrupted", "paused", "cancelled"] as const) {
      const display = publicProjectInterruption({ ...view, status });
      expect(display.overallProgress.percent).toBe(88.9);
      if (status !== "running") expect(display.overallProgress.milestones?.phase).toBeUndefined();
    }
    expect(publicProjectInterruption({ ...view, status: "completed" }).overallProgress)
      .toMatchObject({ percent: 100, milestones: { completed: 9, total: 9 } });
  });

  it("uses arrival ancestry in legacy snapshots and isolates new revisions and disconnected repairs", () => {
    const { view, add, arrivals } = research();
    add("accept", add("check", add("idea")));
    for (const r of arrivals) delete r.pathContext;
    const detached = add("execution");
    detached.sourceRunId = "final-repair:other";
    expect(workflowMilestones(view)?.completed).toBe(2);
    view.workflowRevision = 2;
    view.nodeRuns!.push(run(group("team"), "running", 2));
    view.scopedGroupRuns!.push(scope("new", "team", 2));
    add("writing", undefined, "completed", "new");
    expect(workflowMilestones(view)?.completed).toBe(1);
  });

  it("requires an actual exit from a conditional Gate even when the check itself completed", () => {
    const { view, workflow, add } = research();
    workflow.routes.check = weak("redo", "finish");
    const a = add("idea");
    const repair = add("redo", add("check", a));
    expect(workflowMilestones(view)).toMatchObject({ completed: 1, total: 9 });
    add("check", repair);
    expect(workflowMilestones(view)).toMatchObject({ completed: 2, total: 9 });
  });

  it("expands a child group independently of the parent's delivery receipt", () => {
    const { view, workflow, add } = research();
    workflow.nodes = [group("child-ref", "nested")];
    workflow.input.edges = [{ kind: "parallel", target: "child-ref" }];
    workflow.routes = { "child-ref": strong("finish") };
    view.orchestration.scopedWorkflow!.groups.push({ id: "nested", parentGroupId: "team", leaderAgentId: "lead",
      workflow: { nodes: [agent("work")], input: { source: "input", edges: [{ kind: "parallel", target: "work" }] },
        routes: { work: strong("finish") } } });
    view.scopedGroupRuns!.push({ ...scope("child-run", "nested"), parentGroupRunId: "g" });
    add("work", undefined, "completed", "child-run");
    expect(workflowMilestones(view)).toMatchObject({ completed: 1, total: 5 });
    add("child-ref").targetKind = "collaboration";
    expect(workflowMilestones(view)).toMatchObject({ completed: 2, total: 5 });
  });

  it("reserves the last milestone of the default workflow for Main acceptance", () => {
    const { view } = research();
    view.orchestration = normalizeAgentOrchestrationTemplate(SHORT_WORKFLOW);
    view.nodeRuns = [run(agent("main")), run(agent("研究员"))];
    expect(workflowMilestones(view)).toMatchObject({ completed: 1, total: 3 });
    view.nodeRuns.push(run(agent("撰稿人")), run(agent("main"), "running"));
    expect(workflowMilestones(view)).toMatchObject({ completed: 2, total: 3 });
    view.status = "completed";
    expect(workflowMilestones(view)).toMatchObject({ completed: 3, total: 3 });
  });

  it("uses the first dispatch of the legacy Main workflow and skips optional loop branches", () => {
    const { view } = research();
    view.orchestration = normalizeAgentOrchestrationTemplate(LEGACY_RESEARCH_WORKFLOW);
    view.nodeRuns = [run(agent("main")), run(agent("文献研究员"))];
    expect(workflowMilestones(view)).toMatchObject({ completed: 1, total: 4 });
    view.nodeRuns.push(run(agent("因果裁判")), run(agent("证据复核员")), run(agent("定点补证员")), run(agent("证据复核员")));
    expect(workflowMilestones(view)).toMatchObject({ completed: 2, total: 4 });
    view.nodeRuns.push(run(agent("研究总编")), run(agent("main"), "running"));
    expect(workflowMilestones(view)).toMatchObject({ completed: 3, total: 4 });
  });

  it("counts each mandatory loop node once regardless of its iteration budget", () => {
    const { view } = research();
    const o = view.orchestration;
    o.input.target = "a";
    o.scopedWorkflow!.rootAgentIds.push("a", "b");
    o.routes = { a: strong("b"), b: strong("a"), review: strong("finish") };
    o.loops = [{ id: "loop", from: "b", to: "a", exitTo: "review", maxIterations: 1_000_000 }];
    view.nodeRuns = [run(agent("a")), run(agent("b")), run(agent("a"))];
    expect(workflowMilestones(view)).toMatchObject({ completed: 2, total: 4 });
  });

  it("does not invent execution or completion evidence for old or broken views", () => {
    const { view } = research();
    delete view.nodeRuns;
    expect(publicProjectInterruption(view)).toBe(view);
    view.nodeRuns = [run(group("team"))];
    view.orchestration.scopedWorkflow!.groups[0].workflow.nodes = null as never;
    expect(publicProjectInterruption(view)).toBe(view);
  });
});
