import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { CollaborationStateDatabase } from "../../src/core/collaboration-state/index.js";
import { initializeCollaborationStateSchema } from "../../src/core/collaboration-state/schema.js";
import { legacyWriterFixture, withOfflineFixtureOwner } from "./helpers/legacy-writer-fixture.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkflowGateSession, requireGateChoice, gateRunId, gateFeedback, projectGateJournal, codeGateRepairTaskId, type GateRun, type GateJournal, type GateOrigin, type GateShellOutput } from "../../src/core/workflow-gate.js";
import { gateMatchingTargets, workflowGateConfigurationErrors, type WorkflowGate } from "../../src/core/internal/shared/workflow-gate.js";
import type { HarnessEvent } from "../../src/core/harness-runtime/contracts.js";
import { OfficialEventBridge } from "../../src/core/harness-runtime/official-event-bridge.js";
import { BUILTIN_HARNESS_DESCRIPTORS } from "../../src/core/harness-runtime/registry.js";
import { mapPiOfficialEvent } from "../../src/core/harness-runtime/adapters/pi-event-mapper.js";
import { bindWorkflowGates, gateInputSources } from "../../src/core/workflow-gate-binding.js";
import type { AgentRunRequest } from "../../src/core/types.js";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
const gate: WorkflowGate = { id: "quality", name: "Quality", verifier: { kind: "code", interpreter: "node", output: "json",
  code: 'console.log(JSON.stringify({score: JSON.parse(Buffer.from(process.env.SCIENCEEVOLVE_GATE_INPUT_BASE64,"base64").toString()).score, cwd:process.cwd()}))' },
  rules: [ { target: "high", all: [{ path: ["score"], operator: "gte", value: 80 }] },
    { target: "middle", all: [{ path: ["score"], operator: "gte", value: 60 }, { path: ["score"], operator: "lt", value: 80 }] },
    { target: "low", all: [{ path: ["score"], operator: "lt", value: 60 }] } ] };
async function fixture(definition = gate, score = 76) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "scienceevolve-gate-"))); roots.push(root);
  const records = new Map<string, GateRun>();
  const outputs = new Map<string, GateShellOutput>();
  const journal: GateJournal = { read: async id => records.has(id) ? structuredClone(records.get(id)!) : undefined,
    shellOutput: async (id, hash) => outputs.get(`${id}:${hash}`),
    recordShellOutput: async (id, hash, output) => { if (!outputs.has(`${id}:${hash}`)) outputs.set(`${id}:${hash}`, output); },
    save: async (run, expected) => { if ((records.get(run.id)?.version ?? 0) !== expected) throw new Error("conflict");
      records.set(run.id, structuredClone(run)); return run; } };
  const origin: GateOrigin = { projectId: "p", executionId: "task1", sourceRunId: "arrival1", nodeId: "worker", agentId: "worker",
    invocationId: "inv1", workspacePath: root, workflowRevision: 1, scopeId: "loop1", input: { score, originalTask: "research" } };
  const targets = definition.rules ? ["high", "middle", "low"] : ["next"];
  const session = new WorkflowGateSession(origin, [{ gate: definition, targets }], journal, { agentId: "worker", invocationId: "inv1" }, async () => {});
  return { root, records, origin, journal, session, targets, read: () => journal.read(gateRunId(origin, definition.id)) };
}
function event(kind: "tool.started" | "tool.completed" | "tool.failed", command?: string, output?: string): HarnessEvent {
  return { schemaVersion: 1, eventId: kind, seq: 1, timestamp: new Date().toISOString(), invocationId: "inv1", harnessId: "fixture",
    kind, phase: kind === "tool.started" ? "started" : kind === "tool.failed" ? "failed" : "completed",
    tool: { name: "bash", toolType: "shell", callId: "actual-tool-call", status: kind.slice(5) as "started" | "completed" | "failed",
      ...(command ? { input: { command } } : {}), ...(output !== undefined ? { outputPreview: output } : {}), ...(kind === "tool.failed" ? { isError: true } : {}) } };
}
async function execute(session: WorkflowGateSession) {
  const prepared = await session.request({ operation: "prepare", gateId: "quality" }, "prepare") as GateRun;
  await session.observe(event("tool.started", prepared.command));
  const output = await promisify(execFile)("bash", ["-c", prepared.command!]);
  await session.observe(event("tool.completed", undefined, output.stdout));
}
describe("Workflow Gate actual execution contract", () => {
  it("binds a retained code Gate check only to its frozen input and permits actual report and choice", async () => {
    const f = await fixture();
    const retained = await f.session.request({ operation: "prepare", gateId: gate.id }, "original-prepare") as GateRun;
    const other = { ...gate, id: "unrelated" };
    const request = { agent: "worker", invocationId: "inv2", project: { orchestration: { gates: [gate, other] } },
      control: {}, onProjectStateRequest: async () => ({}) } as unknown as AgentRunRequest;
    await bindWorkflowGates(request, f.journal, { ...f.origin, executionId: "gate-task", sourceRunId: "gate-node", nodeId: "quality" },
      { quality: [{ target: "unrelated", kind: "strong" }], unrelated: [{ target: "next", kind: "strong" }] },
      { run: retained, stage: "check" });
    await expect(request.onWorkflowGateRequest!({ operation: "read", gateId: "unrelated" }, "other")).rejects.toThrow("outside this invocation");
    await request.onWorkflowGateRequest!({ operation: "prepare", gateId: gate.id }, "prepare");
    const start = { ...event("tool.started", "node verify.cjs"), invocationId: "inv2" };
    const end = { ...event("tool.completed", undefined, '{"score":76}'), invocationId: "inv2" };
    await request.onLiveHarnessEvent!(start);
    await request.onLiveHarnessEvent!(end);
    await request.onWorkflowGateRequest!({ operation: "report", gateId: gate.id, result: { score: 76 } }, "report");
    await request.onWorkflowGateRequest!({ operation: "choose", gateId: gate.id, target: "middle" }, "choose");
    expect(await f.read()).toMatchObject({ status: "selected", selectedTarget: "middle", evidence: { invocationId: "inv2" } });
  });
  it("lets the Agent run a verifier file, report its native output and choose an eligible route", async () => {
    const f = await fixture();
    const prepared = await f.session.request({ operation: "prepare", gateId: gate.id }, "prepare") as GateRun;
    if (prepared.gate.verifier.kind !== "code") throw new Error("Expected the configured verifier code");
    await fs.writeFile(path.join(f.root, "verify.cjs"), prepared.gate.verifier.code);
    const start = event("tool.started");
    start.harnessId = "pi";
    start.tool!.input = JSON.stringify({ command: "node ./verify.cjs", timeout: 20 });
    await f.session.observe(start);
    const { stdout } = await promisify(execFile)("node", ["./verify.cjs"], { cwd: f.root, env: {
      ...process.env, SCIENCEEVOLVE_GATE_INPUT_BASE64: Buffer.from(JSON.stringify(prepared.origin.input)).toString("base64")
    } });
    const end = event("tool.completed", undefined, stdout);
    end.harnessId = "pi";
    await f.session.observe(end);
    const diagnostic = event("tool.started", "pwd");
    diagnostic.tool!.callId = "diagnose";
    await f.session.observe(diagnostic);
    const diagnosticEnd = event("tool.completed", undefined, f.root);
    diagnosticEnd.tool!.callId = "diagnose";
    await f.session.observe(diagnosticEnd);
    const report = { operation: "report", gateId: gate.id, result: { cwd: f.root, score: 76 } };
    await expect(f.session.request({ ...report, result: { score: 100 } }, "wrong")).rejects.toThrow("actual Shell output");
    await expect(f.session.request({ operation: "choose", gateId: gate.id, target: "high" }, "unclaimed")).rejects.toThrow("executor must report");
    const recorded = await f.session.request(report, "claim");
    expect(recorded).toMatchObject({ status: "result", result: JSON.parse(stdout),
      evidence: { harnessId: "pi", invocationId: "inv1", callId: end.tool!.callId, eventId: end.eventId } });
    expect(await f.session.request(report, "claim")).toEqual(recorded);
    await expect(f.session.request({ operation: "choose", gateId: gate.id, target: "high" }, "wrong-route")).rejects.toThrow("rejects path");
    await f.session.request({ operation: "choose", gateId: gate.id, target: "middle" }, "choose");
    expect(requireGateChoice(await f.read(), f.origin, gate.id).selectedTarget).toBe("middle");
  });
  it("recognizes the suggested command inside Pi's JSON-encoded Shell arguments", async () => {
    const f = await fixture();
    const run = await f.session.request({ operation: "prepare", gateId: gate.id }, "prepare") as GateRun;
    const start = event("tool.started");
    start.tool!.input = JSON.stringify({ command: run.command, timeout: 20 });
    await f.session.observe(start);
    await f.session.observe(event("tool.completed", undefined, '{"score":76}'));
    expect(await f.read()).toMatchObject({ status: "result", result: { score: 76 } });
  });
  it("binds the reported result to the selected Gate and a matching successful Shell start and finish", async () => {
    const f = await fixture();
    const second = { ...gate, id: "review" };
    const session = new WorkflowGateSession(f.origin, [gate, second].map(g => ({ gate: g, targets: f.targets })),
      f.journal, { agentId: "worker", invocationId: "inv1" }, async () => {});
    const report = (gateId: string) => session.request({ operation: "report", gateId, result: { score: 76 } }, "report");
    await session.request({ operation: "prepare", gateId: gate.id }, "prepare-first");
    await session.request({ operation: "prepare", gateId: second.id }, "prepare-second");
    const start = event("tool.started", "node verify.cjs");
    const end = event("tool.completed", undefined, '{"score":76}');
    await session.observe(end);
    await expect(report(second.id)).rejects.toThrow("completed Shell call");
    await session.observe(start);
    await session.observe({ ...end, invocationId: "other" });
    await session.observe({ ...end, tool: { ...end.tool!, callId: "other-call" } });
    await expect(report(second.id)).rejects.toThrow("completed Shell call");
    await session.observe(event("tool.failed", undefined, "missing file"));
    await expect(report(second.id)).rejects.toThrow("missing file");
    await session.observe({ ...start, tool: { ...start.tool!, callId: "verified" } });
    await session.observe({ ...end, tool: { ...end.tool!, callId: "verified" } });
    await expect(report(gate.id)).rejects.toThrow("Prepare code Gate");
    expect(await report(second.id)).toMatchObject({ evidence: { callId: "verified" }, result: { score: 76 } });
  });
  it("retains the native text line ending and refuses to confirm a truncated Shell result", async () => {
    const f = await fixture({ ...gate, rules: undefined, verifier: { kind: "code", interpreter: "bash", output: "text", code: "echo checked" } });
    await f.session.request({ operation: "prepare", gateId: gate.id }, "prepare");
    const start = event("tool.started", "bash verify.sh");
    const end = event("tool.completed", undefined, "checked\r\n");
    await f.session.observe(start);
    await f.session.observe({ ...end, tool: { ...end.tool!, truncated: true } });
    const report = { operation: "report", gateId: gate.id, result: "checked" };
    await expect(f.session.request(report, "partial")).rejects.toThrow("truncated");
    await f.session.observe({ ...start, tool: { ...start.tool!, callId: "complete-call" } });
    await f.session.observe({ ...end, tool: { ...end.tool!, callId: "complete-call" } });
    expect(await f.session.request(report, "verified")).toMatchObject({ status: "selected", result: "checked\r\n",
      evidence: { callId: "complete-call" } });
  });
  it.each([[90,"high"],[76,"middle"],[25,"low"]])("GT-01/03 executes in the predecessor context and routes score %s", async (score,target) => {
    const f = await fixture(gate, score as number); await execute(f.session);
    expect((await f.read())?.result).toEqual({ score, cwd: f.root });
    await expect(f.session.request({ operation: "choose", gateId: "quality", target: target === "high" ? "low" : "high" }, "bad")).rejects.toThrow("rejects path");
    await f.session.request({ operation: "choose", gateId: "quality", target }, "choose");
    const choice = requireGateChoice(await f.read(), f.origin, "quality");
    expect(choice.selectedTarget).toBe(target);
    expect(choice.origin.input).toMatchObject({ originalTask: "research" });
    expect(gateFeedback(choice)).toContain(choice.id);
    expect(gateFeedback(choice)).not.toContain('"originalTask":"research"');
    expect(choice.evidence?.callId).toBe("actual-tool-call");
  });
  it("GT-04 passes negative feedback on a sole unfiltered edge", async () => {
    const f = await fixture({ ...gate, rules: undefined, verifier: { kind: "code", interpreter: "node", output: "text", code: 'console.log("The experiment is unsuccessful")' } });
    await execute(f.session);
    expect(requireGateChoice(await f.read(), f.origin, "quality").selectedTarget).toBe("next");
  });
  it("GT-05 rejects self-report, unrelated calls, unstarted output and altered frozen evidence", async () => {
    const f = await fixture();
    await f.session.request({ operation: "prepare", gateId: "quality" }, "prepare");
    await expect(f.session.request({ operation: "report", gateId: "quality", result: { score: 100 } }, "invented")).rejects.toThrow("No recorded output matches");
    await f.session.observe(event("tool.started", "echo '{\"score\":100}'"));
    await f.session.observe(event("tool.completed", undefined, '{"score":100}'));
    expect((await f.read())?.status).toBe("prepared");
    await execute(f.session);
    await f.session.request({ operation: "choose", gateId: "quality", target: "middle" }, "choose");
    expect(() => requireGateChoice(awaited(f.records), { ...f.origin, sourceRunId: "other-arrival" }, "quality")).toThrow("this execution");
    const changed = { ...await f.read()!, inputHash: "invented" } as GateRun;
    expect(() => requireGateChoice(changed, f.origin, "quality")).toThrow("binding");
  });
  it("GT-06/07 preserves execution errors and unknown calls without automatic rerun", async () => {
    const f = await fixture(); const prepared = await f.session.request({ operation: "prepare", gateId: "quality" }, "prepare") as GateRun;
    await f.session.observe(event("tool.started", prepared.command));
    const resumed = new WorkflowGateSession(f.origin, [{ gate, targets: f.targets }], f.journal, { agentId: "worker", invocationId: "inv1" }, async () => {});
    await expect(resumed.request({ operation: "prepare", gateId: "quality" }, "resume")).rejects.toThrow("unknown");
    await resumed.observe(event("tool.failed", undefined, "missing dependency"));
    expect(await f.read()).toMatchObject({ status: "error", error: "Gate tool failed: missing dependency" });
    expect(() => requireGateChoice(awaited(f.records), f.origin, "quality")).toThrow("missing dependency");
  });
  it.each([
    ['{}', 'missing required field'],
    ['{"score":"76"}', 'finite number'],
    ['not-json', 'valid JSON']
  ])("GT-06 retains invalid output %s as a contract failure", async (output, error) => {
    const f = await fixture();
    const run = await f.session.request({ operation: "prepare", gateId: "quality" }, "prepare") as GateRun;
    await f.session.observe(event("tool.started", run.command));
    await f.session.observe(event("tool.completed", undefined, output));
    expect(await f.read()).toMatchObject({ status: "error", error: expect.stringContaining(error) });
    expect((await f.read())?.selectedTarget).toBeUndefined();
  });
  it("GT-04/06 preserves multi-match choice and rejects no-match and truncated results", async () => {
    const rules = [{ target: "a", all: [{ path: ["score"], operator: "gte" as const, value: 80 }] },
      { target: "b", all: [{ path: ["score"], operator: "gte" as const, value: 70 }] }];
    expect(gateMatchingTargets({ ...gate, rules }, ["a", "b"], { score: 90 })).toEqual(["a", "b"]);
    expect(() => gateMatchingTargets({ ...gate, rules }, ["a", "b"], { score: 60 })).toThrow("no outgoing path");
    const f = await fixture(); const run = await f.session.request({ operation: "prepare", gateId: "quality" }, "prepare") as GateRun;
    await f.session.observe(event("tool.started", run.command));
    const output = event("tool.completed", undefined, '{"score":90}'); output.tool!.truncated = true;
    await f.session.observe(output);
    expect(await f.read()).toMatchObject({ status: "error", error: "Gate tool output is truncated" });
  });
  it("rejects unsupported Gate combinations at the configuration boundary", () => {
    const definition = { ...gate, rules: undefined };
    const workflow = { agents: [{ name: "worker" }], gates: [definition], input: { target: "quality" },
      routes: { quality: [{ target: "worker" }] }, loops: [{ from: "quality" }] };
    expect(workflowGateConfigurationErrors(workflow)).toEqual(expect.arrayContaining([
      expect.stringContaining("Input cannot execute code"), expect.stringContaining("iteration-limit exit")
    ]));
    expect(workflowGateConfigurationErrors({ ...workflow, loops: [], input: { target: "worker" },
      gates: [definition, { ...definition, id: "second" }], routes: { quality: [{ target: "second" }], second: [{ target: "worker" }] } }))
      .toEqual([expect.stringContaining("between consecutive code Gates")]);
  });
  it("GT-02 binds the configured checker result to its actual invocation", async () => {
    const definition: WorkflowGate = { id: "quality", name: "Review", verifier: { kind: "agent", agentId: "reviewer", instructions: "Assess the submitted evidence" } };
    const f = await fixture(definition); await f.session.request({ operation: "prepare", gateId: "quality" }, "prepare");
    await expect(f.session.request({ operation: "report", gateId: "quality", result: "feedback" }, "wrong")).rejects.toThrow("different checker");
    const checker = new WorkflowGateSession(f.origin, [{ gate: definition, targets: f.targets }], f.journal, { agentId: "reviewer", invocationId: "review1" }, async () => {});
    await checker.bindChecker("quality");
    const retained = await checker.request({ operation: "prepare", gateId: "quality" }, "repeat");
    expect(retained).toMatchObject({ status: "running", checkerInvocationId: "review1" });
    await expect(f.session.request({ operation: "prepare", gateId: "quality" }, "foreign")).rejects.toThrow("outcome is unknown");
    await checker.request({ operation: "report", gateId: "quality", result: { category: "needs changes", notes: ["missing comparison"] } }, "real-report");
    expect(requireGateChoice(await f.read(), f.origin, "quality")).toMatchObject({ selectedTarget: "next", evidence: { invocationId: "review1", callId: "real-report" } });
  });
});
function awaited(records: Map<string, GateRun>) { return [...records.values()][0]; }

describe("Workflow Gate durable execution and migration", () => {
  it.each([false, true])("retires only the evidenced historical check and its stopped execution (Git=%s)", async gitEnabled => {
    const f = await fixture();
    const db = CollaborationStateDatabase.open({ databasePath: path.join(f.root, "repair.sqlite"), serviceId: "test",
      instanceId: "test", hostId: "test", topology: "single-host" });
    try {
      const origin = { ...f.origin, scopeId: undefined, sourceRunId: "source-node" };
      const definition = { ...gate, rules: undefined };
      db.createProject({ projectId: "p", workflowRevision: 1, workflowSnapshot: { agents: [{ name: "worker" }], gates: [definition] },
        git: { enabled: gitEnabled, status: gitEnabled ? "ready" : "disabled" }, workerCapacity: 1, managementCapacity: 1 });
      db.activateNode({ projectId: "p", nodeRunId: "source-node", node: { kind: "agent", nodeId: "worker", agentId: "worker" },
        workflowRevision: 1, activationRequestId: "source", inputSnapshotRef: "input", activatedByAgentId: "main" });
      db.startStandaloneExecution({ projectId: "p", nodeRunId: "source-node", taskId: "source-task", executionId: "task1",
        invocationId: "inv1", agentId: "worker", assignment: "original work", worktreePath: f.root,
        ...(gitEnabled ? { executionBranch: "executions/task1" } : {}) });
      const journal = projectGateJournal("p", () => db);
      const session = new WorkflowGateSession(origin, [{ gate: definition, targets: ["next"] }], journal,
        { agentId: "worker", invocationId: "inv1" }, async () => {});
      const run = await session.request({ operation: "prepare", gateId: gate.id }, "prepare") as GateRun;
      if (!gitEnabled) {
        for (const [requestId, type] of [["workspace-finish:task1", "execution.workspace.task.completed"],
          ["workspace-return:task1", "execution.workspace.returned"]]) db.appendEvent({ projectId: "p", requestId, type,
          nodeRunId: "source-node", executionId: "task1", agentId: "worker", ownershipEpoch: 1, payload: { output: "source" } });
      }
      db.completeExecution({ projectId: "p", executionId: "task1", ownershipEpoch: 1, output: "source" });
      db.completeStandaloneNode({ projectId: "p", nodeRunId: "source-node", executionId: "task1", ownershipEpoch: 1,
        output: "source", routeEmissionId: "route-source", route: { kind: "fixed", targetNodeId: gate.id } });
      db.activateNode({ projectId: "p", nodeRunId: "gate-node", node: { kind: "gate", nodeId: gate.id, gateId: gate.id, agentId: "worker" },
        gateRunId: run.id, workflowRevision: 1, activationRequestId: "gate", inputSnapshotRef: "route-source",
        sourceNodeRunId: "source-node", activatedByAgentId: "worker" });
      db.startStandaloneExecution({ projectId: "p", nodeRunId: "gate-node", taskId: codeGateRepairTaskId(run.id), executionId: "repair",
        invocationId: "repair-inv", agentId: "worker", assignment: "Gate check", worktreePath: f.root,
        ...(gitEnabled ? { executionBranch: "executions/task1" } : {}) });
      db.transitionExecutionStatus({ projectId: "p", executionId: "repair", ownershipEpoch: 1, status: "working", invocationId: "repair-inv" });
      const completion = { projectId: "p", executionId: "repair", ownershipEpoch: 1, output: "Gate report",
        stopEvidence: { nativeStopConfirmed: true, executionId: "repair", invocationId: "repair-inv", ownershipEpoch: 1, observation: { residentClosed: true } } };
      expect(() => db.completeExecution(completion)).toThrow("Prepare code Gate");
      await execute(session);
      expect(() => db.completeExecution(completion)).toThrow("prepared return");
      db.prepareExecutionRetirement("p", "repair", 1, completion.output);
      expect(() => db.completeExecution({ ...completion, stopEvidence: undefined })).toThrow("confirmed native stop");
      for (const change of [{ executionId: "task1" }, { invocationId: "inv1" }, { ownershipEpoch: 2 }])
        expect(() => db.completeExecution({ ...completion, stopEvidence: { ...completion.stopEvidence, ...change } })).toThrow("confirmed native stop");
      expect(() => db.completeExecution({ ...completion, output: "other" })).toThrow("prepared return");
      expect(db.completeExecution(completion)).toMatchObject({ replay: false, execution: { status: "succeeded" } });
      expect(db.completeExecution(completion).replay).toBe(true);
      expect(db.eventByRequestId("p", "workspace-finish:repair")).toBeUndefined();
      expect(db.projectState("p").pullRequests).toHaveLength(0);
    } finally { db.close(); }
  });
  it("confirms a completed verifier script after reopening SQLite under a new invocation of the same task", async () => {
    const f = await fixture();
    const options = { databasePath: path.join(f.root, "state.sqlite"), serviceId: "test", instanceId: "test", hostId: "test", topology: "single-host" as const };
    let db = CollaborationStateDatabase.open(options);
    try {
      db.createProject({ projectId: "p", workflowRevision: 1, workflowSnapshot: { agents: [{ name: "worker" }], gates: [gate] },
        git: { enabled: false, status: "disabled" }, workerCapacity: 1, managementCapacity: 1 });
      const journal = projectGateJournal("p", () => db);
      const session = (invocationId: string, origin = f.origin, agentId = "worker") => new WorkflowGateSession(
        { ...origin, invocationId }, [{ gate, targets: f.targets }], journal, { agentId, invocationId }, async () => {});
      const original = session("inv1");
      await original.request({ operation: "prepare", gateId: gate.id }, "prepare");
      await fs.writeFile(path.join(f.root, "verify.cjs"), 'console.log(JSON.stringify({score:76}))');
      const command = "node ./verify.cjs";
      const { stdout } = await promisify(execFile)("node", ["./verify.cjs"], { cwd: f.root });
      const observed: HarnessEvent[] = [];
      const bridge = new OfficialEventBridge({ descriptor: BUILTIN_HARNESS_DESCRIPTORS.find(row => row.id === "pi")!,
        invocationId: "inv1", mapEvent: mapPiOfficialEvent, onEvent: event => observed.push(event) });
      const content = (text: string) => [{ type: "text", text }];
      for (const [toolCallId, args] of Object.entries({
        truncated: { result: { content: content('{"score":90}'), details: { truncation: { truncated: true } } } },
        partial: { partialResult: { content: content('{"score":91}') } },
        failed: { result: { content: content('{"score":92}') }, isError: true },
        missingContent: { result: { score: 93 } },
        verified: { result: { content: content(stdout) } },
        duplicate: { result: { content: content(stdout) } }
      })) {
        bridge.feed(JSON.stringify({ type: "tool_execution_start", toolName: "bash", toolCallId, args: { command, timeout: 20 } }) + "\n");
        bridge.feed(JSON.stringify({ type: "tool_execution_end", toolName: "bash", toolCallId, ...args }) + "\n");
      }
      await bridge.finish();
      for (const event of observed) await original.observe(event);
      const completed = observed.find(event => event.kind === "tool.completed" && event.tool?.callId === "verified")!;
      db.close(); db = CollaborationStateDatabase.open(options);
      const resumed = session("inv2"), report = { operation: "report", gateId: gate.id, result: { score: 76 } };
      await expect(session("inv2", { ...f.origin, scopeId: "other" }).request(report, "scope")).rejects.toThrow();
      await expect(session("inv2", { ...f.origin, executionId: "other" }).request(report, "execution")).rejects.toThrow();
      await expect(session("inv2", f.origin, "other").request(report, "agent")).rejects.toThrow();
      for (const score of [77, 90, 91, 92, 93]) {
        await expect(resumed.request({ ...report, result: { score } }, "wrong")).rejects.toThrow("No recorded output matches");
      }
      expect(await resumed.request(report, "claim")).toMatchObject({ status: "result", result: { score: 76 },
        evidence: { harnessId: "pi", invocationId: "inv1", callId: "verified", eventId: completed.eventId } });
      const version = db.projectState("p").stateRevision;
      await resumed.request(report, "replay");
      expect(db.projectState("p").stateRevision).toBe(version);
    } finally { db.close(); }
  });
  it("retains exact results across reopen and publishes a code Gate route only once", async () => {
    const f = await fixture({ ...gate, rules: undefined });
    const file = path.join(f.root, "state.sqlite");
    const options = { databasePath: file, serviceId: "test", instanceId: "test", hostId: "test", topology: "single-host" as const };
    let db = CollaborationStateDatabase.open(options);
    try {
      db.createProject({ projectId: "p", workflowRevision: 1, workflowSnapshot: { agents: [{ name: "worker" }], gates: [gate] },
        git: { enabled: false, status: "disabled" }, workerCapacity: 1, managementCapacity: 1 });
      const origin = { ...f.origin, scopeId: undefined, sourceRunId: "predecessor" };
      const journal = projectGateJournal("p", () => db);
      const session = new WorkflowGateSession(origin, [{ gate: { ...gate, rules: undefined }, targets: ["next"] }], journal,
        { agentId: "worker", invocationId: "inv1" }, async () => {});
      await execute(session);
      const recorded = (await journal.read(gateRunId(origin, gate.id)))!;
      db.activateNode({ projectId: "p", nodeRunId: "predecessor", node: { kind: "agent", nodeId: "main", agentId: "main" },
        workflowRevision: 1, activationRequestId: "first", inputSnapshotRef: "input", activatedByAgentId: "main" });
      db.completeManagementNode({ projectId: "p", nodeRunId: "predecessor", output: "original input", routeEmissionId: "route-first", route: { kind: "fixed", targetNodeId: gate.id } });
      const activation = { projectId: "p", nodeRunId: "check", node: { kind: "gate" as const, gateId: gate.id, nodeId: gate.id, agentId: "worker" },
        gateRunId: recorded.id, workflowRevision: 1, activationRequestId: "gate-entry", inputSnapshotRef: "route-first", sourceNodeRunId: "predecessor", activatedByAgentId: "worker" };
      const before = db.projectState("p").stateRevision;
      expect(() => db.activateNode({ ...activation, sourceNodeRunId: "wrong-predecessor" })).toThrow(/exact predecessor/);
      expect(() => db.activateNode({ ...activation, node: { ...activation.node, agentId: "other" } })).toThrow(/configured Agent/);
      expect(() => db.activateNode({ ...activation, node: { kind: "agent", nodeId: "worker", agentId: "worker" } })).toThrow(/ordinary Agent/);
      expect(db.projectState("p").stateRevision).toBe(before);
      db.activateNode(activation);
      expect(db.completeCodeGateNode("p", "check")).toMatchObject({ replay: false, outbox: { targetNodeId: "next" } });
      expect(db.completeCodeGateNode("p", "check")).toMatchObject({ replay: true });
      expect(db.projectState("p").executions).toHaveLength(0);
      db.close(); db = CollaborationStateDatabase.open(options);
      expect(db.workflowGate("p", recorded.id)).toEqual(recorded);
      const outbox = db.completeCodeGateNode("p", "check").outbox;
      expect(outbox.payload.output).toContain(recorded.id);
      expect(outbox.payload.output).not.toContain('"originalTask":"research"');
      expect(() => db.saveWorkflowGate({ ...recorded, version: recorded.version + 1, inputHash: "changed" }, recorded.version)).toThrow("immutable");
      const delivery = { projectId: "p", routeEmissionId: outbox.routeEmissionId, activationRequestId: `route-${outbox.routeEmissionId}` };
      expect(() => db.deliverRoute(delivery)).toThrow(/actual selected downstream/);
      expect(db.workflowGate("p", recorded.id)).toEqual(recorded);
      db.activateNode({ projectId: "p", activationRequestId: delivery.activationRequestId, nodeRunId: "next-run", node: { kind: "agent", nodeId: "next", agentId: "next" },
        workflowRevision: 1, inputSnapshotRef: "gate-result", sourceNodeRunId: "check", activatedByAgentId: "worker" });
      expect(db.deliverRoute(delivery).activationInserted).toBe(true);
      expect(db.deliverRoute(delivery).activationInserted).toBe(false);
      expect(db.workflowGate("p", recorded.id)).toMatchObject({ status: "delivered", deliveredTo: { nodeRunId: "next-run" } });
      expect(gateInputSources(db.workflowGates("p"), { projectId: "p", sourceRunId: "next-run", nodeId: "next" })[0].records)
        .toMatchObject([{ id: recorded.id, input: { originalTask: "research" }, result: recorded.result, evidence: recorded.evidence }]);
    } finally { db.close(); }
  });
  it.each([false, true])("migrates v28 node and arrival constraints while preserving records and references (existing gate column=%s)", async existingGateColumn => {
    const f = await fixture();
    const file = path.join(f.root, "migration.sqlite");
    const options = { databasePath: file, serviceId: "test", instanceId: "test", hostId: "test", topology: "single-host" as const };
    const owner = CollaborationStateDatabase.open(options);
    owner.createProject({ projectId: "preserved", workflowRevision: 1, workflowSnapshot: { agents: [] },
      git: { enabled: false, status: "disabled" }, workerCapacity: 1, managementCapacity: 1 });
    const lease = owner.writerLease(); owner.close();
    const db = new DatabaseSync(file);
    try {
      legacyWriterFixture(db, lease, Date.now());
      db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON; BEGIN IMMEDIATE");
      for (const table of ["node_runs", "scoped_arrivals"]) {
        if (!existingGateColumn) db.exec(`ALTER TABLE ${table} DROP COLUMN gate_run_id`);
        const row = db.prepare("SELECT sql FROM sqlite_schema WHERE name=? AND type='table'").get(table) as { sql: string };
        const auxiliary = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name=? AND sql IS NOT NULL AND type IN ('index','trigger')").all(table) as { sql: string }[];
        const sql = row.sql.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${table}_v28`)
          .replace("IN ('agent','collaboration','gate')", "IN ('agent','collaboration')")
          .replace("IN ('agent','gate') AND", "= 'agent' AND");
        db.exec(sql); db.exec(`DROP TABLE ${table}; ALTER TABLE ${table}_v28 RENAME TO ${table}`);
        for (const item of auxiliary) db.exec(item.sql);
      }
      db.exec("UPDATE collaboration_state_meta SET schema_version=28; COMMIT; PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
      withOfflineFixtureOwner(file, offlineOwner => initializeCollaborationStateSchema(db, { writerLease: lease, offlineOwner }));
      expect(db.prepare("SELECT project_id FROM project_heads").all()).toEqual([{ project_id: "preserved" }]);
      expect(db.prepare("SELECT schema_version FROM collaboration_state_meta").get()).toMatchObject({ schema_version: 29 });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      for (const table of ["node_runs", "scoped_arrivals"]) {
        expect(db.prepare(`PRAGMA table_info(${table})`).all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "gate_run_id" })]));
        expect(String(db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table)!.sql)).toContain("'gate'");
      }
    } finally { db.close(); }
  });
  it("rejects an invalid existing Gate reference column without changing schema or records", async () => {
    const f = await fixture(), file = path.join(f.root, "invalid-gate-migration.sqlite");
    const owner = CollaborationStateDatabase.open({ databasePath: file, serviceId: "test", instanceId: "test", hostId: "test", topology: "single-host" });
    const lease = owner.writerLease(); owner.close();
    const db = new DatabaseSync(file);
    try {
      legacyWriterFixture(db, lease, Date.now());
      db.exec("ALTER TABLE scoped_arrivals DROP COLUMN gate_run_id; ALTER TABLE scoped_arrivals ADD COLUMN gate_run_id INTEGER; UPDATE collaboration_state_meta SET schema_version=28");
      const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type,name").all();
      const authority = db.prepare("SELECT * FROM writer_service_lease").all();
      expect(() => withOfflineFixtureOwner(file, offlineOwner => initializeCollaborationStateSchema(db, { writerLease: lease, offlineOwner })))
        .toThrow("invalid scoped_arrivals.gate_run_id");
      expect(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type,name").all()).toEqual(schema);
      expect(db.prepare("SELECT * FROM writer_service_lease").all()).toEqual(authority);
      expect(db.prepare("SELECT schema_version FROM collaboration_state_meta").get()).toMatchObject({ schema_version: 28 });
      expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
      expect(db.isTransaction).toBe(false);
    } finally { db.close(); }
  });
});
