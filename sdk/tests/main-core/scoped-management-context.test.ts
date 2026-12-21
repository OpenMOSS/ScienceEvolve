import { describe, expect, it } from "vitest";
import { cloneAgentOrchestrationTemplate } from "../../src/core/agent-orchestration.js";
import { scopedManagementContext } from "../../src/core/scoped-management-context.js";
import { prepareGateRun } from "../../src/core/workflow-gate.js";

function fixture(): Parameters<typeof scopedManagementContext>[0] {
  const orchestration = cloneAgentOrchestrationTemplate();
  orchestration.gates = [{ id: "quality", name: "Review", groupId: "G",
    verifier: { kind: "agent", agentId: "review", instructions: "Do not copy verbose instructions into routing." } }];
  return {
    group: { id: "run", projectId: "prj", groupId: "G", activationRequestId: "activate", leaderAgentId: "main", workflowRevision: 2, status: "running" },
    workflow: {
      input: { source: "input", edges: [{ target: "repair", kind: "parallel" }] },
      nodes: [{ kind: "agent", agentId: "execution", nodeId: "repair" }, { kind: "gate", gateId: "quality", nodeId: "quality" }],
      routes: { repair: [{ kind: "strong", target: "quality" }], quality: [{ kind: "weak", target: "repair" }, { kind: "weak", target: "finish" }] }
    },
    orchestration,
    projection: { id: "prj", workflowGates: [] },
    source: { sequence: 10, requestId: "current", groupRunId: "run", sourceRunId: "from-gate", targetNodeId: "repair",
      targetKind: "agent", agentId: "execution", status: "skipped" },
    agentId: "main", globalMain: false, purpose: "route", candidates: ["quality", "repair", "finish"], failures: []
  };
}

describe("scoped management facts", () => {
  it("keeps an earlier Gate delivery separate from the binding for a repeated task", () => {
    const f = fixture();
    const origin = { projectId: "prj", scopeId: "run", sourceRunId: "current", workflowRevision: 2,
      nodeId: "repair", input: { task: "private inbox" } };
    const run = (override: Partial<typeof origin>) =>
      prepareGateRun(f.orchestration.gates![0], ["repair", "finish"], { ...origin, ...override });
    f.projection.workflowGates = [
      { ...run({ sourceRunId: "earlier" }), status: "delivered", selectedTarget: "repair", deliveredTo: { arrivalRequestId: "current" } },
      run({ scopeId: "other-run" }), run({ projectId: "other-project" })
    ];
    const skipped = scopedManagementContext(f);
    expect(skipped).toContain("Leader · route");
    expect(skipped).toContain("full project workflow");
    expect(skipped).toContain("Incoming Gate quality selected repair for prior source earlier");
    expect(skipped).toContain("Gate quality verifier=review input=missing");
    expect(skipped).not.toContain("input=bound");
    f.projection.workflowGates.push(run({}));
    const bound = scopedManagementContext(f);
    expect(bound).toContain("Gate quality verifier=review input=bound (prepared)");
    expect(bound).not.toMatch(/input=missing|private inbox|verbose instructions/);
    expect(f.candidates).toEqual(["quality", "repair", "finish"]);
  });

  it("shows the actual code check without including command text or credentials in a large recovery", () => {
    const f = fixture();
    f.orchestration.gates![0].verifier = { kind: "code", interpreter: "node", code: "SENSITIVE_BODY", output: "text" };
    f.purpose = "recover";
    f.globalMain = true;
    f.projection.scopedArrivals = [f.source!];
    f.source = undefined;
    f.failures = Array.from({ length: 50 }, () => ({ arrivalRequestId: "current", failedArrivalRequestId: "current",
      originGroupRunId: "run", ownershipEpoch: 1, reason: "Commit unavailable https://user:token@host/repo " + "x".repeat(2000) }));
    const prompt = scopedManagementContext(f);
    expect(prompt).toContain("Gate quality verifier=code/node input=missing");
    expect(prompt).toContain("Commit unavailable");
    expect(prompt).not.toMatch(/SENSITIVE_BODY|user:token/);
    expect(prompt.length).toBeLessThanOrEqual(2200);
  });

  it("follows the escalated failure to its original group only for Main", () => {
    const f = fixture();
    const child = { ...f.group, id: "child-run", groupId: "child", parentGroupRunId: "run" };
    f.orchestration.scopedWorkflow = { schemaVersion: 1, rootAgentIds: [], groups: [
      { id: child.groupId, leaderAgentId: "execution", workflow: f.workflow }
    ] };
    f.orchestration.gates![0].groupId = child.groupId;
    f.workflow = { input: { source: "input", edges: [{ kind: "parallel", target: "child-node" }] },
      nodes: [{ kind: "collaboration", nodeId: "child-node", groupId: child.groupId }], routes: {} };
    f.projection.scopedGroupRuns = [f.group, child];
    f.projection.scopedArrivals = [
      { ...f.source!, groupRunId: child.id, status: "failed" },
      { ...f.source!, requestId: "delegation", targetNodeId: "child-node", targetKind: "collaboration", status: "running" }
    ];
    f.source = undefined;
    f.candidates = [];
    f.purpose = "recover";
    f.failures = [{ arrivalRequestId: "delegation", failedArrivalRequestId: "current", originGroupRunId: child.id, ownershipEpoch: 1 }];
    const local = scopedManagementContext({ ...f, agentId: "writing" });
    expect(local).toContain("G/child-node (delegation)");
    expect(local).not.toMatch(/child\/repair|Gate quality/);
    const global = scopedManagementContext({ ...f, globalMain: true });
    expect(global).toContain("child/repair (current) status=failed");
    expect(global).toContain("Gate quality verifier=review input=missing");
  });
});
