import { describe, expect, it } from "vitest";
import type { RouteOutboxRecord } from "../../src/core/collaboration-state/contracts.js";
import { replayGateFeedback, reviewedGateFeedback, standaloneGateReview } from "../../src/core/standalone-gate-review.js";
import type { NodeRun } from "../../src/core/types.js";
import { prepareGateRun, type GateRun } from "../../src/core/workflow-gate.js";

function chain() {
  const workflowGates: GateRun[] = [], nodeRuns: NodeRun[] = [], routeOutbox: RouteOutboxRecord[] = [];
  for (let i = 0; i < 5; i++) {
    const previous = nodeRuns.at(-1);
    const gate = prepareGateRun({ id: "quality", name: "Review",
      verifier: { kind: "agent", agentId: "review", instructions: "Check results" } }, ["repair", "accept"], {
      projectId: "p", sourceRunId: previous?.id ?? "input", nodeId: "repair", workflowRevision: 1, input: { task: "original" }
    });
    workflowGates.push({ ...gate, result: { score: i }, selectedTarget: "repair",
      ...(i === 4 ? { status: "selected" } : { status: "delivered", deliveredTo: { nodeRunId: `repair-${i}` } }) });
    nodeRuns.push({ id: `check-${i}`, gateRunId: gate.id, node: { kind: "gate", nodeId: "quality", gateId: "quality", agentId: "review" },
      sourceNodeRunId: previous?.id, workflowRevision: 1, activationRequestId: `check-${i}`, inputSnapshotRef: "task",
      activatedByAgentId: "execution", status: i === 4 ? "running" : "completed" });
    if (i !== 4) nodeRuns.push({ id: `repair-${i}`, sourceNodeRunId: `check-${i}`, node: { kind: "agent", nodeId: "repair", agentId: "execution" },
      workflowRevision: 1, activationRequestId: `repair-${i}`, inputSnapshotRef: "task", activatedByAgentId: "review", status: "completed" });
  }
  for (const child of nodeRuns.slice(1)) {
    const parent = nodeRuns.find(n => n.id === child.sourceNodeRunId)!;
    parent.routeEmissionId = `route-${parent.id}`;
    routeOutbox.push({ routeEmissionId: parent.routeEmissionId, projectId: "p", sourceNodeRunId: parent.id, targetNodeId: child.node.nodeId,
      decisionKind: "weak", decisionId: parent.id, status: "delivered", createdAt: "", deliveryAttempts: 1, payload: {} });
  }
  const projection = { nodeRuns, routeOutbox, workflowGates };
  return { ...projection, review: () => standaloneGateReview(nodeRuns.at(-1)!, workflowGates.at(-1)!, projection) };
}

describe("standalone Gate review", () => {
  it("follows five actual returns even with varying scores, excluding unrelated or explicitly bounded iterations", () => {
    expect(chain().review()).toContain("5");
    const loop = chain(); loop.routeOutbox[3].payload = { loopTransition: { id: "bounded" } };
    const fork = chain(); fork.workflowGates[2].deliveredTo = { nodeRunId: "another-branch" };
    const revision = chain(); revision.workflowGates[2].origin.workflowRevision = 2;
    const path = chain(); path.workflowGates[2].selectedTarget = "accept";
    const replay = chain(); replay.routeOutbox.push({ ...replay.routeOutbox[0], sourceNodeRunId: "check-4", status: "pending" });
    for (const graph of [loop, fork, revision, path, replay]) expect(graph.review()).toBeUndefined();
  });

  it("compacts a legacy pending message and preserves committed Main instructions on replay", () => {
    const run = chain().workflowGates[0];
    const legacy = `Gate Review (${run.id})\nOriginal input: ${JSON.stringify(run.origin.input)}\nVerifier result: {"score":0}\nEvidence: {}\nSelected path: repair`;
    const revised = reviewedGateFeedback(run, "Use the archive");
    expect(replayGateFeedback(run, legacy)).toBe(reviewedGateFeedback(run));
    expect(replayGateFeedback(run, revised)).toBe(revised);
    expect(replayGateFeedback(run, legacy + "\n\nMain review instructions:\nUse the archive")).toBe(revised);
    expect(replayGateFeedback(run, "Historical task with Original input: marker")).toBe("Historical task with Original input: marker");
  });
});
