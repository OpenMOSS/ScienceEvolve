import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createMainApplicationRuntime } from "../src/main-runtime.js";
import { createMainSdkClient } from "../src/main-client.js";
import { validateMainWorkflowConfig } from "../src/main-config.js";
import { harnessCatalogRegistry, toPublicHarnessDescriptor } from "../src/core/harness-runtime/registry.js";
import type { CollaborationResidentOpenInput } from "../src/core/collaboration-runtime.js";
import type { AgentRunRequest } from "../src/core/types.js";
import { agentFixtureMainDecision, agentFixtureRequests } from "./main-core/helpers/agent-git-native-fixture.js";
import { startBtwModel } from "./fixtures/btw-model.mjs";
import { runBtw } from "../cli/btw.mjs";

it("isolates a second CLI process, resumes its history and reads fresh facts while the SDK Workflow advances", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sdk-btw-"));
  const dataDir = path.join(root, "runtime");
  const mainGate = Promise.withResolvers<void>(), workerGate = Promise.withResolvers<void>();
  const modelGate = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  const cancelling = Promise.withResolvers<void>();
  const requests: { questions: string[]; eventSeq: number; node: string | undefined; mainMessages: string[] }[] = [];
  const { server, url } = await startBtwModel(async ({ questions, snapshot }, res) => {
    requests.push({ questions, eventSeq: snapshot.eventSeq, node: snapshot.nodes.find(n => n.nodeRunId === snapshot.activeNodeRunId)?.nodeId,
      mainMessages: snapshot.mainConversation.map(m => m.question) });
    if (questions.at(-1) === "查询进度") { waiting.resolve(); await modelGate.promise; }
    if (questions.at(-1) === "中途退出") { cancelling.resolve(); await once(res, "close"); }
    if (questions.at(-1) === "模拟失败") throw new Error("Controlled local model failure");
  });
  let worker: CollaborationResidentOpenInput | undefined;
  let resident: AgentRunRequest | undefined;
  const mainSession = { schemaVersion: 1 as const, harnessId: "codex", adapterVersion: "local", nativeId: "sdk-workflow-main",
    generation: 0, durable: true, createdAt: "2026-11-01T00:00:00Z" };
  const calls: { agent: string; invocationId: string }[] = [];
  const makeHost = () => createMainApplicationRuntime({ dataDir, skillRoots: [], gatewayOptions: { autoReasoning: false },
    internal: { runner: { harnessCatalog: async () => harnessCatalogRegistry.list().map(x => toPublicHarnessDescriptor(x, { available: true })),
      run: async () => { throw new Error("Unexpected serial dispatch"); } }, residentLauncher: {
      async decideRoute(input) {
        const request = input.open.request;
        calls.push({ agent: "main", invocationId: request.invocationId });
        await input.open.onOpened?.();
        await request.onDurableSessionStarted!(mainSession, mainSession.nativeId);
        resident = request;
        await mainGate.promise;
        return agentFixtureMainDecision(input, { targetNodeId: worker ? "finish" : "worker",
          decisionRequestId: "route-" + request.invocationId, output: "Collect observations" });
      },
      async open(input) {
        await input.onOpened?.();
        return { pause: async () => {}, resume: async () => {}, close: async () => {}, async submit(turn) {
          if (input.request.agent !== "worker") throw new Error("BTW started an extra Main");
          calls.push({ agent: "worker", invocationId: turn.invocationId }); worker = input;
          await workerGate.promise;
          const { envelopes } = await agentFixtureRequests(input, turn, [{ tool: "finish_task", summary: "Saved observations" }]);
          return { handoff: "Saved observations", controlActions: envelopes };
        } };
      }
    } } });
  const runtime = await makeHost();
  const sdk = await createMainSdkClient(runtime);
  const children = new Set<ReturnType<typeof spawn>>();
  const transcript: unknown[] = [];
  try {
    const gateway = await sdk.gateways.add({ name: "fixture", url: "https://93.184.216.34/v1", apiKey: "private-test-key",
      models: ["fixture"], defaultModel: "fixture", protocol: "responses" });
    const workflow = validateMainWorkflowConfig({ git: { enabled: false }, agents: {
      main: { model: "fixture", skills: [], autoSkills: [] }, worker: { model: "fixture", skills: [], autoSkills: [] } },
      orchestration: { schemaVersion: 3, scopedWorkflow: { schemaVersion: 1, rootAgentIds: ["main","worker"], groups: [] },
        collaborations: [], agents: [{ name: "main", template: "main" }, { name: "worker", template: "general" }],
        input: { source: "input", target: "main" }, routes: { main: [{ kind: "weak", target: "worker" }], worker: [{ kind: "strong", target: "finish" }] },
        decisionPlans: {}, termination: { agent: "worker", decisionBy: "main", condition: "Observations delivered", automatic: false },
        resultFormat: { presets: [], custom: "" } } });
    const run = await sdk.start({ title: "BTW experiment", requirement: "Collect observations", workflow, gatewayBindings: { defaultGatewayId: gateway.id } });
    const bin = fileURLToPath(new URL("../cli/scienceevolve.mjs", import.meta.url));
    function cli(question: string, extras: string[] = []) {
      const child = spawn(process.execPath, [bin, "btw", run.id, question, "--data-dir", dataDir, "--model-url", url, "--model", "fixture", ...extras],
        { stdio: ["ignore", "pipe", "pipe"] });
      children.add(child);
      let stdout = "", stderr = "";
      child.stdout.on("data", part => { stdout += part; });
      child.stderr.on("data", part => { stderr += part; });
      const result = once(child, "close").then(([code]) => {
        children.delete(child);
        const rows = stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
        transcript.push({ code, rows });
        return { code, rows, stderr };
      });
      return { child, result };
    }
    await expect.poll(() => calls.map(c => c.agent)).toEqual(["main"]);
    const first = cli("查询进度", ["--request-id", "progress-1"]);
    await Promise.race([waiting.promise, first.result.then(r => { throw new Error(r.stderr || "BTW exited before the model call"); })]);
    expect(requests[0].node).toBe("main");
    const mainMessage = "保留这条发给 Main 的问题。";
    await run.addInput(mainMessage, { mode: "chat", requestId: "owner-chat" });
    const record = (await run.snapshot()).mainConversation!.find(m => m.message === mainMessage)!;
    const offered = await resident!.onPendingMainAssistance!("main-mailbox", mainSession);
    expect(offered).toContain(mainMessage);
    await resident!.onOfficialHarnessEvent!({ kind: "tool.completed", eventId: "mailbox-receipt", invocationId: resident!.invocationId,
      harnessId: mainSession.harnessId, tool: { outputPreview: JSON.stringify({ content: [{ type: "text", text: offered }] }) } }, mainSession);
    await resident!.onReplyToUser!(record.id, "Main 已记录。", "main-reply");
    mainGate.resolve();
    await expect.poll(() => worker?.request.agent, { timeout: 5000 }).toBe("worker");
    await worker!.onTrace("output", "btw-observation-1");
    modelGate.resolve();
    const firstResult = await first.result;
    expect(firstResult.code, firstResult.stderr).toBe(0);
    const sessionId = firstResult.rows[0].sessionId;
    const session = ["--session", sessionId];
    expect(firstResult.rows[1].turn.answer).toContain("main");
    const replay = await cli("查询进度", [...session, "--request-id", "progress-1"]).result;
    expect(replay.rows[1]).toEqual(firstResult.rows[1]); expect(requests).toHaveLength(1);
    const second = await cli("上一问是什么？现在谁在执行？", session).result;
    expect(second.code, second.stderr).toBe(0);
    expect(second.rows[0].history).toHaveLength(1);
    expect(second.rows[1].turn.answer).toContain("worker");
    expect(requests[1].questions).toEqual(["查询进度", "上一问是什么？现在谁在执行？"]);
    expect(requests[1].mainMessages).toEqual([mainMessage]);
    expect(requests[1].eventSeq).toBeGreaterThan(requests[0].eventSeq);
    const separate = await cli("停止当前 Agent").result;
    expect(separate.rows[0].sessionId).not.toBe(sessionId); expect(separate.rows[0].history).toEqual([]);
    const failed = await cli("模拟失败", ["--session", separate.rows[0].sessionId, "--request-id", "failure-1"]).result;
    expect(failed.code).toBe(1); expect(failed.stderr).toContain("HTTP 400");
    const attempted = requests.length;
    const failedReplay = await cli("模拟失败", ["--session", separate.rows[0].sessionId, "--request-id", "failure-1"]).result;
    expect(failedReplay.code).toBe(1); expect(failedReplay.stderr).toContain("is failed"); expect(requests).toHaveLength(attempted);
    const interrupted = cli("中途退出", session);
    await Promise.race([cancelling.promise, interrupted.result.then(r => { throw new Error(r.stderr || "BTW never called the model"); })]);
    interrupted.child.kill("SIGINT");
    expect((await interrupted.result).code).toBe(130);
    await worker!.onTrace("output", "btw-observation-2");
    expect((await run.snapshot()).runtime!.activities.some(a => a.invocationId === worker!.request.invocationId)).toBe(true);
    workerGate.resolve();
    expect((await run.wait()).status).toBe("completed");
    await runtime.orchestrator.waitForIdle(run.id);
    const final = await run.snapshot();
    expect(final.mainConversation).toEqual([expect.objectContaining({ message: mainMessage, reply: "Main 已记录。", status: "replied" })]);
    expect(final.tokenUsage.totalTokens).toBe(0);
    expect(calls.map(c => c.agent)).toEqual(["main", "worker"]);
    const workerEvents = [];
    for await (const event of run.events({ follow: false })) if (event.message.startsWith("btw-observation-")) workerEvents.push({ seq: event.seq, message: event.message });
    expect(workerEvents.map(e => e.message)).toEqual(["btw-observation-1", "btw-observation-2"]);
    await sdk.close();
    const reopened = await makeHost();
    try {
      const restored = await cli("最终结果呢？", session).result;
      expect(restored.code, restored.stderr).toBe(0);
      expect(restored.rows[0].history.map(t => t.status)).toEqual(["replied", "replied", "interrupted"]);
      expect(restored.rows[1].turn.answer).toContain("completed");
      expect(calls.map(c => c.agent)).toEqual(["main", "worker"]);
      const stdin = Object.assign(new PassThrough(), { isTTY: true });
      const stdout = Object.assign(new PassThrough(), { isTTY: true });
      let screen = "";
      stdout.on("data", chunk => { screen += chunk.toString(); });
      const terminal = runBtw([run.id], new Map([["data-dir", dataDir],["model-url", url],["model","fixture"],["session",sessionId]]), { stdin, stdout });
      try {
        await expect.poll(() => screen).toContain("你 › ");
        expect(screen).toContain("最终结果呢？");
        stdin.write("这轮结束了吗？\n");
        await expect.poll(() => screen).toContain("旁路第 4 轮");
        stdin.write("/exit\n");
        expect(await terminal).toBe(0);
        transcript.push({ terminal: "interactive", restoredHistory: true, output: screen.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "") });
      } finally { stdin.end(); stdout.end(); }
    } finally { await reopened.close(); }
    if (process.env.BTW_EVIDENCE_DIR) {
      await fs.mkdir(process.env.BTW_EVIDENCE_DIR, { recursive: true });
      await fs.writeFile(path.join(process.env.BTW_EVIDENCE_DIR, "cli-btw.json"), JSON.stringify({ projectId: run.id, sessionId,
        calls, workerEvents, requests, transcript, mainHistory: final.mainConversation ?? [], status: final.status, workflowUsage: final.tokenUsage }, null, 2) + "\n");
    }
  } finally {
    mainGate.resolve(); workerGate.resolve(); modelGate.resolve();
    for (const child of children) child.kill("SIGTERM");
    await sdk.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
}, 25000);
