import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentContextSources, publishAgentContextIndex } from "../../src/core/agent-context-index.js";
import type { CredentialFreeProjectStateProjection, ScopedArrivalRecord } from "../../src/core/collaboration-state/contracts.js";
import { assertInjectionBudget } from "../../src/core/context-injection-budget.js";
import { scopedGroupOutput, scopedPredecessorMessages } from "../../src/core/scoped-group-output.js";
import type { AgentRunRequest } from "../../src/core/types.js";
import { bindWorkflowGates, gateInputSources } from "../../src/core/workflow-gate-binding.js";
import { gateFeedback, prepareGateRun, requireGateChoice, type GateRun, type GateJournal, type WorkflowGate } from "../../src/core/workflow-gate.js";
import { workflowMessagesText } from "../../src/core/workflow-input.js";

const gate: WorkflowGate = { id: "quality", name: "Survey review",
  verifier: { kind: "agent", agentId: "review", instructions: "Verify the source." } };
const recipient = { projectId: "p", scopeId: "group", nodeId: "repair" };
const requirement = "核实论文原文，保留原有用户要求。";
function delivered(round: number, task: string): GateRun {
  return { ...prepareGateRun(gate, ["repair"], { ...recipient, sourceRunId: `task-${round - 1}`, workflowRevision: 1,
    input: { requirement, task } }),
    status: "delivered", selectedTarget: "repair", deliveredTo: { arrivalRequestId: `task-${round}` },
    result: { status: "repair", reason: `核对原始数据第 ${round} 次` },
    evidence: { invocationId: "review", callId: `call-${round}`, eventId: `event-${round}` } };
}

describe("bounded, auditable Gate deliveries", () => {
  it("keeps strong-edge history off a Gate's inbox while preserving the triggering report and parallel paths", () => {
    const loop = (batch = 1) => ({ review: { batch, iterations: 1, totalIterations: 1 } });
    const source = (sequence: number, pathId = "A", targetNodeId = "repair", batch = 1) => ({
      requestId: `source-${sequence}`, agentId: "worker", targetNodeId, sequence,
      targetKind: "agent", groupRunId: "group", status: "completed", pathContext: { pathId, loops: loop(batch) }
    });
    const arrivals = [...Array.from({ length: 30 }, (_, i) => source(i)), source(30, "B"), source(31, "B", "analysis"),
      source(32, "A", "repair", 2), { ...source(33), groupRunId: "other" }];
    const text = (i: number) => `report-${i} ` + "x".repeat(5000);
    const projection = { git: { enabled: false }, scopedArrivals: arrivals,
      scopedExecutions: arrivals.map(item => ({ id: item.requestId, arrivalRequestId: item.requestId, groupRunId: item.groupRunId,
        status: "completed", ownershipEpoch: 1 })),
      scopedAgentReports: arrivals.map((item, i) => ({ executionId: item.requestId, ownershipEpoch: 1, output: text(i) }))
    } as unknown as CredentialFreeProjectStateProjection;
    const target = { ...source(34), sourceRunId: "source-21", targetNodeId: "quality", targetKind: "gate" } as ScopedArrivalRecord;
    const edges = [{ kind: "strong", target: "quality" }];
    const routes = { analysis: edges, repair: edges };
    const sources = new AgentContextSources();
    const messages = scopedPredecessorMessages(projection, target, routes, sources);
    expect(messages.map(message => message.body)).toEqual([text(21), text(29), text(30), text(31), expect.stringContaining("gate-predecessor-history")]);
    expect(() => assertInjectionBudget(workflowMessagesText(messages), 262144)).not.toThrow();
    expect(sources.sources[0].records).toHaveLength(28);
    expect(sources.sources[0].records[0]).toMatchObject({ nodeId: "repair", requestId: "source-0", body: text(0) });
    const worker = scopedPredecessorMessages(projection, { ...target, targetKind: "agent" }, routes, new AgentContextSources());
    expect(worker).toHaveLength(32);
    expect(() => assertInjectionBudget(workflowMessagesText(worker), 262144)).toThrow("exceeds half");
  });

  it("keeps repair inboxes independent of chain length and exposes only the current and original task", () => {
    const initial = "初始任务，逐份核对原始附件。";
    let task = initial;
    const runs: GateRun[] = [];
    for (let round = 1; round <= 100; round++) {
      const run = delivered(round, task);
      runs.push(run);
      const text = gateFeedback(requireGateChoice(run, run.origin, gate.id));
      expect(text).toContain(`核对原始数据第 ${round} 次`);
      expect(text).toContain(`event-${round}`);
      expect(text).not.toContain(task);
      expect(text).not.toContain("Original input:");
      expect(Buffer.byteLength(text)).toBeLessThan(1024);
      task = workflowMessagesText([{ sender: "leader", body: "修订报告。" }, { sender: "review", body: text }]);
    }
    const [source] = gateInputSources(runs, { ...recipient, sourceRunId: "task-100" });
    expect(source.records).toMatchObject([
      { id: runs[99].id, input: runs[99].origin.input, evidence: runs[99].evidence },
      { id: runs[0].id, input: { requirement, task: initial } }
    ]);
  });

  it("renders a legacy scoped arrival without mutating its large frozen input or redelivering a parallel Gate", async () => {
    const oldInbox = "Original input: " + "旧内容".repeat(20000);
    const run = delivered(67, oldInbox);
    const previous = delivered(62, "belongs to a different delivery");
    const snapshot = structuredClone(run);
    const target = { requestId: "task-67", sourceRunId: "gate-63", targetNodeId: "repair", groupRunId: "group" } as ScopedArrivalRecord;
    const arrivals = [previous, run].map((check, index) => ({
      requestId: index ? "gate-63" : "gate-57", targetNodeId: gate.id, targetKind: "gate", agentId: "review",
      groupRunId: "group", status: "completed", gateRunId: check.id }));
    const projection = { git: { enabled: false }, workflowGates: [previous, run], scopedArrivals: arrivals,
      scopedExecutions: [{ id: "exec", arrivalRequestId: "gate-63", groupRunId: "group", status: "completed", ownershipEpoch: 1 }],
      scopedAgentReports: [{ executionId: "exec", ownershipEpoch: 1, output: oldInbox }] } as unknown as CredentialFreeProjectStateProjection;
    const inbox = workflowMessagesText(scopedPredecessorMessages(projection, target, { quality: [{ kind: "strong", target: "repair" }] }));
    expect(inbox).toContain(run.id);
    expect(inbox).not.toContain(previous.id);
    expect(inbox).not.toContain("旧内容");
    expect(() => assertInjectionBudget(oldInbox, 262144)).toThrow("exceeds half");
    expect(() => assertInjectionBudget(inbox, 262144)).not.toThrow();
    expect(scopedGroupOutput(projection, "group")).toContain(run.id);
    expect(scopedGroupOutput(projection, "group")).not.toContain(oldInbox);
    const request = { project: { orchestration: { gates: [gate] } } } as AgentRunRequest;
    await bindWorkflowGates(request, {} as GateJournal, { ...recipient, sourceRunId: target.requestId, workflowRevision: 1,
      input: { requirement, task: inbox } }, {}, undefined, projection.workflowGates);
    expect(request.onWorkflowGateRequest).toBeUndefined();
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gate-context-")));
    try {
      const index = await publishAgentContextIndex(path.join(directory, "inbox.md"), request.contextSources!);
      expect(index!.preview).toContain("workflow-gate-inputs");
      expect(index!.preview).not.toContain("旧内容");
      const read = async (file: string) => JSON.parse(await fs.readFile(path.resolve(directory, file), "utf8"));
      const sources = await read(index!.indexPath);
      const list = await read(sources.entries[0].list.path);
      expect(list.entries).toHaveLength(1);
      expect(await read(list.entries[0].detail.path)).toMatchObject({ id: run.id, input: { requirement, task: oldInbox },
        inputHash: run.inputHash, result: run.result, evidence: run.evidence });
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
    expect(run).toEqual(snapshot);
  });

  it("does not trust embedded IDs or expose another project, group, path or unconfirmed check", () => {
    const run = delivered(2, gateFeedback(delivered(1, "not authorized")));
    const target = { ...recipient, sourceRunId: "task-2" };
    for (const changed of [{ projectId: "other" }, { scopeId: "other" }, { scopeId: undefined }, { nodeId: "other" }, { sourceRunId: "task-1" }])
      expect(gateInputSources([run], { ...target, ...changed })).toEqual([]);
    expect(gateInputSources([{ ...run, status: "selected" }], target)).toEqual([]);
    const root: GateRun = { ...run, origin: { ...run.origin, scopeId: undefined }, deliveredTo: { nodeRunId: target.sourceRunId } };
    const [source] = gateInputSources([root], { ...target, scopeId: undefined });
    expect(source.records).toHaveLength(1);
  });

  it("retains full machine results and gives a separate decision maker the bound record before selection", async () => {
    const run = delivered(2, "old inbox must stay out of the next check");
    run.result = { status: "repair", reason: "补原文", input: structuredClone(run.origin.input) };
    expect(gateFeedback(run)).toContain("补原文");
    expect(gateFeedback(run)).not.toContain("old inbox");
    const result = { ...run.result as object, evidence: "证据".repeat(3000) };
    run.result = result;
    expect(gateFeedback(run)).toContain("补原文");
    expect(gateFeedback(run)).toContain("Read the complete result");
    const [source] = gateInputSources([run], { ...recipient, sourceRunId: "task-2" });
    expect(source.records).toMatchObject([{ result }]);
    const pending: GateRun = { ...run, status: "result", decisionAgentId: "decider", selectedTarget: undefined, deliveredTo: undefined };
    const request = { agent: "decider", invocationId: "decision", project: { orchestration: { gates: [gate] } } } as AgentRunRequest;
    await bindWorkflowGates(request, {} as GateJournal, { ...run.origin, sourceRunId: "decision", nodeId: gate.id }, {},
      { run: pending, stage: "decision" }, [pending]);
    expect(gateFeedback(pending)).toContain('"workflow-gates"');
    expect(gateFeedback(pending)).not.toContain("undefined");
    expect(request.contextSources).toMatchObject([{ key: "workflow-gates", records: [{}, { id: run.id, result, input: run.origin.input }] }]);
  });
});
