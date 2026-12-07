import { codexAppServerFixture } from "./helpers/codex-app-server-fixture.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CollaborationStateDatabase } from "../../src/core/collaboration-state/store.js";
import { cloneAgentOrchestrationTemplate } from "../../src/core/agent-orchestration.js";
import { operationPayloadHash } from "../../src/core/collaboration-git/operation.js";
import { workflowAdjustmentChanges } from "../../src/core/workflow-adjustments.js";
import { mergeAgentConfigs } from "../../src/core/validation.js";
import { HarnessRuntimeFacade } from "../../src/core/harness-runtime/runtime.js";
import type { AgentRunRequest, ProjectState } from "../../src/core/types.js";
import type { SessionRef } from "../../src/core/harness-runtime/contracts.js";
import type { SerialWorkflowNotificationContext } from "../../src/core/serial-workflow-notifications.js";
import { workflowAdjustmentContextSources, type WorkflowAdjustmentNotificationFact } from "../../src/core/workflow-adjustment-notifications.js";
import { dshSessionArtifactPath } from "../../src/core/harness-runtime/adapters/dsh-adapter.js";
import { serialTaskRecoveryMessage } from "../../src/core/serial-task-recovery.js";

const roots: string[] = [], databases: CollaborationStateDatabase[] = [];
afterEach(async () => {
  databases.splice(0).forEach(database => database.close());
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

type Harness = "codex" | "dsh" | "pi";
// Controlled native CLIs exercise the actual built-in Adapter and process/input
// transport. They do not establish receipt by an installed production model.
async function nativeExecutable(root: string, workspacePath: string, harness: Harness, echo = true, initialCodexHandoff?: string) {
  const executable = join(root, `${harness}.mjs`), capture = join(root, `${harness}-input.json`);
  await writeFile(executable, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { zstdCompressSync } from "node:zlib";
const harness = ${JSON.stringify(harness)}, echo = ${JSON.stringify(echo)};
const args = process.argv.slice(2);
const initialCodexHandoff = ${JSON.stringify(initialCodexHandoff ?? null)};
if (harness === "codex" && args[0] === "debug" && args[1] === "models") {
  console.log(JSON.stringify({ models: [{ slug: "fixture-model", use_responses_lite: false, tool_mode: null }] }));
  process.exit(0);
}
const emit = value => process.stdout.write(JSON.stringify(value) + "\\n");
const capture = (prompt, open) => {
  const workflowUpdates = [];
  for (const line of prompt.split("\\n").filter(line => line.startsWith("Context index: "))) {
    const index = JSON.parse(fs.readFileSync(line.slice("Context index: ".length), "utf8"));
    const source = index.entries.find(entry => entry.key === "workflow-updates");
    if (!source) continue;
    const list = JSON.parse(fs.readFileSync(path.join(index.baseDirectory, source.list.path), "utf8"));
    for (const entry of list.entries) workflowUpdates.push(JSON.parse(fs.readFileSync(path.join(list.baseDirectory, entry.detail.path), "utf8")));
  }
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ prompt, args, open, workflowUpdates }));
};
if (args.includes("--help") || args.includes("--version")) { console.log("Controlled native fixture 1.0"); process.exit(0); }
if (harness === "dsh") {
  let seq = 0;
  const event = (sessionId, type, data, extra = {}) => emit({ jsonrpc: "2.0", method: "session.event", params: {
    sessionId, event: { type, seq: seq++, time: Date.now(), data, ...extra }
  }});
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", line => {
    const request = JSON.parse(line);
    if (request.method === "initialize") emit({ jsonrpc: "2.0", id: request.id, result: {
      serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" }
    }});
    else if (request.method === "shutdown") { emit({ jsonrpc: "2.0", id: request.id, result: {} }); lines.close(); }
    else if (request.method === "session/prompt") {
      const sessionId = request.params.sessionId;
      const prompt = request.params.contentBlocks.map(block => block.text ?? "").join("\\n"); capture(prompt);
      const artifact = path.join(process.env.DSH_HOME, "sessions", ${JSON.stringify(basename(dirname(dirname(dshSessionArtifactPath(root, workspacePath, "original-session")))))}, sessionId, "session.jsonl.zstd");
      fs.mkdirSync(path.dirname(artifact), { recursive: true });
      fs.writeFileSync(artifact, zstdCompressSync(Buffer.from(JSON.stringify({ type: "session", version: 0, id: sessionId, createdAt: Date.now(), cwd: process.cwd(), delegationDepth: 0 }) + "\\n")));
      emit({ jsonrpc: "2.0", id: request.id, result: { messageId: "original-user-input" } });
      emit({ jsonrpc: "2.0", method: "session.status", params: { sessionId, status: "running" } });
      event(sessionId, "sandbox/mode", { mode: "workspace-write" });
      event(sessionId, "turn/start", { turn: 1 });
      if (echo) event(sessionId, "user/message", { source: { kind: "user" }, content: [{ type: "text", text: prompt }] }, { surfaceOp: "append" });
      event(sessionId, "assistant/message", { turn: 1, step: 1,
        message: { role: "assistant", content: [{ type: "text", text: "Original native handoff." }] } });
      event(sessionId, "turn/end", { turn: 1, reason: { kind: "completed" } });
      emit({ jsonrpc: "2.0", method: "session.status", params: { sessionId, status: "idle" } });
    }
  });
 } else if (harness === "codex") {
  ${codexAppServerFixture}
  const prompt = await openCodexTurn("e7994308-34ed-4e5a-9319-8261cbd0744c");
  capture(prompt, rpcOpen);
  const handoff = rpcOpen.method === "thread/start" && initialCodexHandoff !== null ? initialCodexHandoff : "Original native handoff.";
  await completeCodexTurn([
    ...(echo ? [{ id: "original-user-input", type: "userMessage", content: [{ type: "text", text: prompt }] }] : []),
    { id: "progress", type: "agentMessage", phase: "commentary", text: "Checking the original request." },
    ...(handoff ? [{ id: "original-answer", type: "agentMessage", phase: "final_answer", text: handoff }] : [])
  ]);
} else {
    process.stdin.setEncoding("utf8");
    let prompt = ""; for await (const chunk of process.stdin) prompt += chunk;
    capture(prompt);
    const file = args[args.indexOf("--session") + 1];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "original-pi-session", timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\\n");
    emit({ type: "session", id: "original-pi-session" });
    if (echo) emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: prompt }] } });
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Original native handoff." }] } });
}
`, { mode: 0o700 });
  return { executable, capture };
}

async function fixture(harness: Harness, large = false, echo = true, initialCodexHandoff?: string) {
  const root = await mkdtemp(join(tmpdir(), "openfars-serial-native-input-")); roots.push(root);
  const projectId = `prj_${"1".repeat(32)}`, invocationId = "inv_original_notification";
  const projectPath = join(root, projectId), workspacePath = join(projectPath, "workspaces"),
    runtimePath = join(projectPath, "runtime", invocationId), inboxPath = join(projectPath, "messages", `0001_${invocationId}_to_main.md`);
  await Promise.all([mkdir(workspacePath, { recursive: true }), mkdir(runtimePath, { recursive: true }), mkdir(join(projectPath, "messages"), { recursive: true })]);
  await Promise.all([writeFile(inboxPath, "Original Main assignment.\n"), writeFile(join(workspacePath, "Memory.md"), "Original persistent memory.\n")]);
  const orchestration = cloneAgentOrchestrationTemplate();
  orchestration.schemaVersion = 2;
  delete orchestration.scopedWorkflow;
  const agents = mergeAgentConfigs(undefined, orchestration);
  const database = CollaborationStateDatabase.open({ databasePath: join(root, "state.sqlite"), serviceId: "serial-native-test", hostId: "test", topology: "single-host" }); databases.push(database);
  database.createProject({ projectId, workflowRevision: 1, workflowSnapshot: orchestration, workerCapacity: 1, git: { enabled: false, status: "disabled" } });
  database.initializeScopedConfiguration(projectId, { agents, skillDefinitions: {}, mcpDefinitions: {} }); database.initializeSerialWorkflowJournal(projectId);
  const context: SerialWorkflowNotificationContext = { projectId, agentId: "main", invocationId, agentExecutionId: "original-native-task", mainInvocationSeq: 1 };
  for (let index = 0; index < (large ? 8 : 1); index++) {
    const current = database.workflowAdjustmentCurrent(projectId), proposal = structuredClone(current.snapshot), requestId = `original-change-${index}`;
    proposal.agents.idea.instructions = `Original role update ${index}`;
    // Replay a submission already accepted by the historical serial scheduler.
    const explanation = large ? `原始说明${index}` + "界\\\"\n".repeat(4990) : "Original explanation";
    const submission = { projectId, requestId, base: current.version, baseSnapshot: current.snapshot,
      source: { kind: "user" }, submittedAt: new Date().toISOString(), proposal, explanation,
      changes: workflowAdjustmentChanges(current.snapshot, proposal) };
    database.appendEvent({ projectId, type: "workflow.adjustment.submitted", workflowRevision: current.version.revision,
      requestId: "workflow-adjustment-submission:" + operationPayloadHash(requestId), payload: { protocol: "workflow-adjustment-v1",
        submission, snapshotHash: operationPayloadHash(submission), proofHash: operationPayloadHash({ projectId, requestId, base: current.version, proposal, explanation }) } });
    database.appendEvent({ projectId, type: "workflow.adjustment.transitioned", workflowRevision: current.version.revision,
      requestId: "workflow-adjustment-applied:" + operationPayloadHash(requestId), payload: { protocol: "workflow-adjustment-v1",
        transition: { requestId, status: "applied", at: submission.submittedAt, appliedVersion: current.version } } });
  }
  const project = { id: projectId, agents: { main: { ...agents.main, harness, model: "fixture-model", gatewayId: "gwy_fixture",
    gatewaySnapshot: { id: "gwy_fixture", name: "Fixture Gateway", url: "https://gateway.example.test/v1", apiKey: "fixture-secret",
      models: ["fixture-model"], defaultModel: "fixture-model", protocol: "responses",
      nativeProtocol: harness === "codex" ? "responses" : harness === "pi" ? "chat-completions" : "anthropic-messages", routeMode: "proxy" },
    sessionPersistence: true, permission: "workspace", webSearch: false, skills: [], autoSkills: [], mcpServers: [] } },
    agentSessionIds: {}, agentSessions: {}, agentSessionMeta: {} } as unknown as ProjectState;
  const prepared: Array<{ inputId: string; expectedSession?: SessionRef; text: string; facts: WorkflowAdjustmentNotificationFact[] }> = [], received: SessionRef[] = [],
    nativeInputs: string[] = [], actualSessions: SessionRef[] = [];
  const request: AgentRunRequest = { project, agent: "main", kind: "main", permission: "workspace", invocationId, inboxPath,
    projectPath, workspacePath, schemaPath: join(projectPath, "schema.json"), runtimePath,
    skillPaths: [], autoSkillPaths: [], availableSkillPaths: [], onModelActivity: vi.fn(),
    onNativeUserInput: event => { nativeInputs.push(String(event.message)); },
    onDurableSessionStarted: session => { actualSessions.push(session); },
    onPrepareWorkflowAdjustmentInput: async input => {
      const notification = database.prepareSerialWorkflowAdjustmentInput(context, input.inputId, input.expectedSession);
      const details = notification ? await input.publishContext?.(workflowAdjustmentContextSources(notification.facts)) : undefined;
      const text = notification ? `${notification.text}${details ? `\n\n${details}` : ""}` : "";
      prepared.push({ ...input, text, facts: notification?.facts ?? [] }); return text;
    },
    onWorkflowAdjustmentInputReceived: (event, session, inputId) => {
      database.confirmSerialWorkflowAdjustmentInput(context, inputId, session, event); received.push(session);
    }
  };
  const native = await nativeExecutable(root, workspacePath, harness, echo, initialCodexHandoff);
  const runtime = new HarnessRuntimeFacade({ harnessExecutables: { [harness]: native.executable },
    protocolProxyFactory: async () => ({ baseUrl: "http://127.0.0.1:43198/v1", token: "fixture-token", close: async () => undefined }) });
  const receiptEvents = () => database.eventsAfter(projectId, 0, 1000).filter(event => event.type === "workflow.adjustment.notification.received");
  return { root, database, context, request, prepared, received, nativeInputs, actualSessions, native, runtime, receiptEvents };
}

describe("Ordinary workflow notification input through the actual built-in process transports", () => {
  it.each([262144, 524288])("admits a 15A-sized handoff against the actual Pi receiver window %i before sending native input", async window => {
    const f = await fixture("pi");
    const config = f.request.project.agents.main;
    config.gatewaySnapshot!.modelContextWindows = { [config.model]: window };
    const body = "界".repeat(39_837) + "OK";
    expect(Buffer.byteLength(body)).toBe(119_513);
    const inbox = (text: string) => `来源：auditor\n内容：${text}\n\n来源：user\n内容：保留待办 X`;
    const compact = inbox("证据在 results/check.md；需要决定 X。");
    await writeFile(f.request.inboxPath, inbox(body));
    const revise = vi.fn(async (remaining: (input: string) => number) => {
      expect(remaining(inbox(body))).toBeLessThan(0);
      expect(remaining(compact)).toBeGreaterThan(0);
      expect(f.nativeInputs).toHaveLength(0);
      await writeFile(f.request.inboxPath, compact);
    });
    f.request.onOversizedHandoff = revise;
    await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    expect(revise).toHaveBeenCalledTimes(window === 262144 ? 1 : 0);
    expect(f.nativeInputs).toHaveLength(1);
    expect(f.nativeInputs[0]).toContain(window === 262144 ? compact : inbox(body));
    if (window === 262144) expect(f.nativeInputs[0]).not.toContain(body);
  }, 15_000);

  it("accounts for notifications prepared at native send time without shortening them", async () => {
    const f = await fixture("pi");
    const body = "源".repeat(24_000), notice = "新".repeat(15_000), compact = "short handoff and evidence path";
    await writeFile(f.request.inboxPath, body);
    f.request.onPrepareWorkflowAdjustmentInput = async () => notice;
    const revise = vi.fn(async (remaining: (input: string) => number) => {
      expect(remaining(body)).toBeLessThan(0);
      expect(remaining(compact)).toBeGreaterThan(0);
      await writeFile(f.request.inboxPath, compact);
    });
    f.request.onOversizedHandoff = revise;
    await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    expect(revise).toHaveBeenCalledTimes(1);
    expect(f.nativeInputs).toHaveLength(1);
    expect(f.nativeInputs[0]).toContain(notice); expect(f.nativeInputs[0]).toContain(compact);
    expect(f.nativeInputs[0]).not.toContain(body);
  });

  it("sends the editorial message alone to the author's confirmed Pi task session", async () => {
    const f = await fixture("pi");
    const initial = await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    const session = f.actualSessions.at(-1)!;
    f.request.project.taskSessionRefs = { "original-task": session };
    f.request.project.taskSessionIds = { "original-task": initial.threadId! };
    const message = "请简写交接。保留结论、证据路径和风险。";
    await writeFile(f.request.inboxPath, message);
    const revision = await f.runtime.run({ ...f.request, handoffRewrite: true, taskSessionId: "original-task",
      resumeThreadId: initial.threadId, sessionContinuity: "strict", onPrepareWorkflowAdjustmentInput: undefined
    }, async () => undefined, new AbortController().signal);
    expect(revision.threadId).toBe(initial.threadId); expect(f.nativeInputs.at(-1)?.trim()).toBe(message);
  });

  it.each<Harness>(["codex", "dsh", "pi"])("%s carries complete large accepted facts and records the actual native Session once", async harness => {
    const f = await fixture(harness, true);
    const result = await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    expect(result.handoff).toContain("Original native handoff");
    expect(f.prepared).toHaveLength(1);
    const native = JSON.parse(await readFile(f.native.capture, "utf8"));
    const captured = native.prompt as string;
    expect(f.nativeInputs.some(text => text === captured), `Native input lengths ${f.nativeInputs.map(text => text.length)}, actual ${captured.length}`).toBe(true);
    expect(captured.includes(f.prepared[0]!.text), `Prepared ${f.prepared[0]!.text.length}, actually sent ${captured.length}`).toBe(true);
    expect(f.received).toHaveLength(1);
    const full = f.prepared[0]!.text, actual = f.received[0]!;
    const details = native.workflowUpdates as Array<{ id: string; status: string } & WorkflowAdjustmentNotificationFact>;
    expect(Buffer.byteLength(JSON.stringify(details))).toBeGreaterThan(128 * 1024);
    expect(details).toEqual(f.prepared[0]!.facts.map(fact => ({ id: fact.record.requestId, status: fact.transition.status, ...fact })));
    expect(details.map(fact => fact.record.requestId)).toEqual(Array.from({ length: 8 }, (_, index) => `original-change-${index}`));
    expect(captured).toContain("source=workflow-updates");
    expect(captured).not.toContain(details[0]!.record.explanation);
    expect(captured.includes(full)).toBe(true);
    expect(actual.nativeId).not.toMatch(/^pending:/); expect(actual).toEqual(f.actualSessions.at(-1));
    expect(f.prepared[0]!.expectedSession?.nativeId).toBe(actual.nativeId);
    expect(f.receiptEvents()).toHaveLength(8);
    expect(f.database.prepareSerialWorkflowAdjustmentInput(f.context, "next-legitimate-input", actual)).toBeUndefined();
    expect(f.database.projectState(f.context.projectId).executions).toEqual([]);
  }, 15_000);

  it.each(["", "\n"])("resumes Codex for one missing final handoff in its original thread (%j)", async blank => {
    const f = await fixture("codex", false, true, blank);
    const result = await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    const captured = JSON.parse(await readFile(f.native.capture, "utf8"));
    expect(result.handoff).toBe("Original native handoff.");
    expect(f.nativeInputs).toHaveLength(2);
    expect(captured.prompt.trim()).toBe("上一轮没有交回结果说明。请根据刚才的工具结果，简短说明已完成什么、还有什么待做。");
    expect(captured.open.method).toBe("thread/resume");
    expect(captured.open.params.threadId).toBe(result.threadId);
    expect(new Set(f.actualSessions.map(session => session.nativeId))).toEqual(new Set([result.threadId]));
    expect(f.receiptEvents()).toHaveLength(1);
  }, 15_000);

  it.each<Harness>(["codex", "pi"])("%s receives only the missing decision reminder in its confirmed Main session", async harness => {
    const f = await fixture(harness);
    const first = await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    const session = f.actualSessions.at(-1)!;
    f.request.project.agentSessions = { main: session };
    f.request.project.agentSessionIds = { main: first.threadId! };
    f.request.resumeThreadId = first.threadId;
    f.request.terminalControlRepair = { originalHandoff: first.handoff };
    const supplement = vi.fn(async () => "Unrelated pending workflow content");
    f.request.onPrepareWorkflowAdjustmentInput = supplement;
    await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    const captured = JSON.parse(await readFile(f.native.capture, "utf8"));
    expect(captured.prompt.trim()).toBe("上一轮还没有提交下一步决定。请根据刚才的判断，用本轮可用的流程工具提交决定。");
    expect(supplement).not.toHaveBeenCalled();
    expect(f.actualSessions.at(-1)?.nativeId).toBe(session.nativeId);
    if (harness === "codex") expect(captured.open.method).toBe("thread/resume");
    else expect(captured.args[captured.args.indexOf("--session") + 1]).toBe(session.nativeId);
  }, 15_000);

  it.each<Harness>(["codex", "pi"])("%s receives exact retained-Worker recovery facts through native stdin and its original Session", async harness => {
    const f = await fixture(harness);
    f.request.project.agents.worker = { ...f.request.project.agents.main, sessionPersistence: true };
    f.request.agent = "worker"; f.request.kind = "worker"; f.request.taskSessionId = "original-worker-task";
    f.request.inboxPath = join(f.request.projectPath, "messages", `0001_${f.request.invocationId}_to_worker.md`);
    await writeFile(f.request.inboxPath, "Inspect the existing report; do not repeat its write.");
    f.request.onPrepareWorkflowAdjustmentInput = undefined;
    f.request.onWorkflowAdjustmentInputReceived = undefined;
    await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    const original = f.actualSessions.at(-1)!;
    f.request.project.agentSessions = { worker: original };
    f.request.project.agentSessionIds = { worker: harness === "pi" ? `pi:${original.nativeId}` : original.nativeId };
    const failedInvocation = f.request.invocationId;
    f.request.project.activeAgentExecution = { id: "original-worker-task", agent: "worker", source: "configured-route",
      createdAt: "2026-11-17T00:00:00Z", firstInvocationId: failedInvocation, latestInvocationId: failedInvocation };
    f.request.project.agentFailureHistory = { worker: [{ invocationId: failedInvocation, failedAt: "2026-11-17T00:01:00Z",
      error: "empty final handoff", errorType: "HarnessRuntimeError", errorCode: "HARNESS_CONTRACT_VIOLATION", errorSource: "adapter",
      tracePath: "traces/original-worker.md", message: "Original assignment", candidateAgents: [] }] };
    const message = serialTaskRecoveryMessage(f.request.project, "worker", failedInvocation)!;
    const invocationId = "inv_retained_worker_resume";
    const runtimePath = join(f.request.projectPath, "runtime", invocationId);
    const inboxPath = join(f.request.projectPath, "messages", `0002_${invocationId}_to_worker.md`);
    await mkdir(runtimePath, { recursive: true });
    await writeFile(inboxPath, `来源：ScienceEvolve\n内容：${message}\n\n来源：main\n内容：Inspect the existing report; do not repeat its write.`);
    f.request = { ...f.request, invocationId, runtimePath, inboxPath };
    await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    const captured = JSON.parse(await readFile(f.native.capture, "utf8"));
    expect(captured.prompt).toContain(message);
    expect(f.nativeInputs.at(-1)).toBe(captured.prompt);
    expect(captured.prompt).toContain(failedInvocation);
    expect(captured.prompt).toContain("original-worker-task");
    expect(captured.prompt).toContain("empty final handoff");
    expect(f.actualSessions.at(-1)?.nativeId).toBe(original.nativeId);
    if (harness === "codex") expect(captured.open.method).toBe("thread/resume");
    else expect(captured.args[captured.args.indexOf("--session") + 1]).toBe(original.nativeId);
  }, 15_000);

  it("a successful native turn without the received input keeps notification facts pending", async () => {
    const f = await fixture("codex", false, false);
    const result = await f.runtime.run(f.request, async () => undefined, new AbortController().signal);
    expect(result.handoff).toContain("Original native handoff"); expect(f.received).toEqual([]); expect(f.receiptEvents()).toEqual([]);
    expect(f.database.prepareSerialWorkflowAdjustmentInput(f.context, "next-legitimate-input", f.actualSessions.at(-1))!.text).toContain("original-change-0");
  });

  it("a failure preparing the last input sends no prompt and preserves facts for a later legal invocation", async () => {
    const f = await fixture("codex");
    const prepare = vi.fn(() => { throw new Error("Original boundary persistence failed"); });
    f.request.onPrepareWorkflowAdjustmentInput = prepare;
    await expect(f.runtime.run(f.request, async () => undefined, new AbortController().signal)).rejects.toThrow();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(f.receiptEvents()).toEqual([]);
    expect(f.database.prepareSerialWorkflowAdjustmentInput(f.context, "later-input")!.text).toContain("original-change-0");
  });
});
