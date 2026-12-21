import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { existsSync, promises as fs } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import type { AgentProtocol } from "../../src/core/agent-runtime.js";
import type { HarnessEvent } from "../../src/core/harness-runtime/contracts.js";
import { openInvocationGatewayRoute } from "../../src/core/harness-runtime/gateway-route.js";
import { BUILTIN_HARNESS_DESCRIPTORS } from "../../src/core/harness-runtime/registry.js";
import { createProductionHarnessRuntimeResidentAdapter } from "../../src/core/harness-runtime/resident-runtime-adapter.js";
import { HarnessRuntimeFacade } from "../../src/core/harness-runtime/runtime.js";
import { startProtocolProxy } from "../../src/core/protocol-router.js";
import type { AgentRunRequest, GatewayModelStreamEvent, GatewayUsageReport, ProjectState, TraceSink } from "../../src/core/types.js";

const managedPi = path.resolve("../harness/pi/node_modules/.bin/pi");
const sdkPackage = "@earendil-works/pi-coding-agent";
const sdkPi = createRequire(import.meta.url).resolve.paths(sdkPackage)?.map(dir => path.join(dir, sdkPackage, "dist", "cli.js")).find(existsSync);
const pi = existsSync(managedPi) ? managedPi : sdkPi ?? managedPi;
const paths = { responses: "/v1/responses", "chat-completions": "/v1/chat/completions", "anthropic-messages": "/v1/messages" };
const answer = "The fixture file was read.";
const args = { path: "wire input.txt", offset: 2, limit: 1 };
const fragments = ['{"path":"wire ', 'input.txt","offset":2,', '"limit":1}'];

function providerFrames(protocol: AgentProtocol, tool?: string): string {
  const frames: object[] = [];
  if (protocol === "responses") {
    if (tool) {
      const item = { type: "function_call", id: "fc_one", call_id: "call_one", name: tool };
      frames.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
      for (const delta of fragments) frames.push({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta });
      frames.push({ type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: fragments.join("") },
        { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: fragments.join("") } });
    } else frames.push({ type: "response.output_text.delta", delta: answer });
    frames.push({ type: "response.completed", response: { id: "resp_one", status: "completed", usage: { input_tokens: 13, output_tokens: 5, total_tokens: 18 } } });
  } else if (protocol === "chat-completions") {
    const chunk = (delta: object, finish_reason: string | null = null) => ({
      id: "chatcmpl_one", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }]
    });
    if (tool) {
      frames.push(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_one", type: "function", function: { name: tool, arguments: "" } }] }));
      for (const part of fragments) frames.push(chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] }));
    } else frames.push(chunk({ role: "assistant", content: answer }));
    frames.push(chunk({}, tool ? "tool_calls" : "stop"), { choices: [], usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 } });
  } else {
    frames.push({ type: "message_start", message: { id: "msg_one", type: "message", role: "assistant", content: [], model: "fixture",
      stop_reason: null, usage: { input_tokens: 13, output_tokens: 0 } } });
    frames.push({ type: "content_block_start", index: 0, content_block: tool
      ? { type: "tool_use", id: "call_one", name: tool, input: {} } : { type: "text", text: "" } });
    for (const delta of tool ? fragments : [answer]) frames.push({ type: "content_block_delta", index: 0,
      delta: tool ? { type: "input_json_delta", partial_json: delta } : { type: "text_delta", text: delta } });
    frames.push({ type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } },
      { type: "message_stop" });
  }
  return frames.map(frame => ("type" in frame ? "event: " + frame.type + "\n" : "") + "data: " + JSON.stringify(frame) + "\n\n").join("") +
    (protocol === "chat-completions" ? "data: [DONE]\n\n" : "");
}

const cases = [
  ["assistant", "chat-completions", "chat-completions"],
  ["assistant", "responses", "responses"],
  ["assistant", "anthropic-messages", "anthropic-messages"],
  ["ordinary", "responses", "responses"],
  ["resident", "responses", "responses"],
  ["resident", "anthropic-messages", "anthropic-messages"],
  ["assistant", "chat-completions", "anthropic-messages"]
] as const;

it("rejects an unsupported gateway protocol before opening the Pi proxy", async () => {
  const descriptor = BUILTIN_HARNESS_DESCRIPTORS.find(item => item.id === "pi")!;
  const request = { agent: "coder", project: { agents: { coder: { gatewaySnapshot: { protocol: "unknown-api" } } } } } as unknown as AgentRunRequest;
  const protocolProxyFactory = vi.fn();
  await expect(openInvocationGatewayRoute(descriptor, request, () => {}, new AbortController().signal, { protocolProxyFactory }))
    .rejects.toThrow(/No model protocol route from pi .*unknown-api/);
  expect(protocolProxyFactory).not.toHaveBeenCalled();
});

it.skipIf(!existsSync(pi)).concurrent.for(cases)("installed Pi %s sends %s through the proxy to %s", async ([mode, source, target], context) => {
  if (mode === "resident" && process.platform !== "linux") context.skip("Resident launch fencing requires Linux process identity");
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "pi-gateway-wire-"));
  const projectId = "prj_" + randomUUID().replaceAll("-", "");
  const invocationId = "inv_" + randomUUID();
  const projectPath = path.join(root, projectId);
  const runtimePath = path.join(projectPath, "runtime", invocationId);
  const workspacePath = path.join(mode === "assistant" ? runtimePath : projectPath, "workspaces");
  const inboxPath = mode === "assistant" ? path.join(workspacePath, invocationId + ".md")
    : path.join(projectPath, "messages", "0001_" + invocationId + "_to_coder.md");
  const memoryPath = path.join(workspacePath, "Memory.md");
  const marker = "read-result-" + randomUUID();
  const observed: Array<{ path?: string; stream: boolean; hasResult: boolean }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    observed.push({ path: req.url, stream: body.stream, hasResult: JSON.stringify(body.input ?? body.messages).includes(marker) });
    const tools = body.tools.map((item: { function?: { name: string }; name?: string }) => item.function?.name ?? item.name);
    const tool = tools.find((name: string) => name.toLowerCase() === "read");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(providerFrames(target, observed.length === 1 ? tool : undefined));
  });
  const proxyPorts = new Set<number>();
  const incoming: Array<{ port?: number; path?: string }> = [];
  const channelHttp = channel("http.server.request.start");
  const observe = (message: unknown) => {
    const { request } = message as { request: IncomingMessage };
    if (request.method === "POST") incoming.push({ port: request.socket.localPort, path: request.url });
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
  try {
    channelHttp.subscribe(observe);
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    await Promise.all([workspacePath, runtimePath, path.dirname(inboxPath)].map(dir => fs.mkdir(dir, { recursive: true })));
    await fs.writeFile(inboxPath, "Read the requested test file.");
    await fs.writeFile(memoryPath, "Fixture\n");
    await fs.writeFile(path.join(workspacePath, args.path), "first line\n" + marker + "\nlast line\n");
    let executable = pi;
    if (source !== target) {
      // Opaque executable override: the real CLI runs with the portable provider.
      executable = path.join(root, "pi-wrapper.mjs");
      await fs.writeFile(executable, "#!/usr/bin/env node\nawait import(" +
        JSON.stringify(pathToFileURL(await fs.realpath(pi)).href) + ");\n", { mode: 0o700 });
    }
    const gateway = { id: "gwy_fixture", name: "Local fixture", url: "http://127.0.0.1:" + (upstream.address() as AddressInfo).port + "/v1",
      apiKey: "fixture-only", protocol: target, models: ["fixture"], defaultModel: "fixture" };
    const usage: GatewayUsageReport[] = [], stream: GatewayModelStreamEvent[] = [], official: HarnessEvent[] = [];
    const forwarded: unknown[] = [], activity: string[] = [];
    const trace: TraceSink = (_kind, message, data) => {
      if (message === "Protocol proxy forwarded request") forwarded.push(data);
    };
    const callbacks = {
      onTokenUsage: (value: GatewayUsageReport) => { usage.push(value); },
      onModelStreamEvent: (value: GatewayModelStreamEvent) => { stream.push(value); }
    };
    const runtime = new HarnessRuntimeFacade({ harnessExecutables: { pi: executable },
      protocolProxyFactory: async options => {
        const proxy = await startProtocolProxy({ ...options, validateGatewayTarget: async url => { expect(url).toBe(gateway.url); } });
        proxyPorts.add(Number(new URL(proxy.baseUrl).port));
        return proxy;
      } });
    if (mode === "assistant") {
      const result = await runtime.runExplainer({ projectId, projectPath, workspacePath, inboxPath, memoryPath, runtimePath, invocationId,
        harnessId: "pi", model: "fixture", reasoningEffort: "low", gateway, prompt: "Read the fixture.", onTrace: trace,
        onEvent: event => { official.push(event); }, ...callbacks }, signal);
      expect(result.answer).toBe(answer);
    } else {
      const project = { id: projectId, title: "Pi wire test", requirement: "Read the fixture", git: { enabled: false }, orchestration: { schemaVersion: 3 },
        agents: { coder: { harness: "pi", model: "fixture", gatewayId: gateway.id, gatewaySnapshot: gateway, instructions: "",
          skills: [], autoSkills: [], mcpServers: [], permission: "workspace", sessionPersistence: true, decisionBy: "main" } },
        agentSessionIds: {}, agentSessions: {}, agentSessionMeta: {}, taskSessionIds: {}, taskSessionRefs: {} } as unknown as ProjectState;
      const request: AgentRunRequest = { project, projectPath, workspacePath, runtimePath, inboxPath, invocationId,
        agent: "coder", kind: "worker", permission: "workspace", schemaPath: path.join(runtimePath, "schema.json"),
        skillPaths: [], availableSkillPaths: [], taskSessionId: "task", sessionContinuity: "strict",
        onModelActivity: value => { activity.push(value.source + "." + value.kind); }, onOfficialHarnessEvent: event => { official.push(event); }, ...callbacks };
      if (mode === "ordinary") {
        const result = await runtime.run(request, trace, signal);
        expect(result.handoff).toBe(answer);
      } else {
        request.executionContext = { role: "delivery", executionId: randomUUID(), ownershipEpoch: 1, nodeRunId: "node",
          taskId: "task", executionBranch: "main", executionWorktree: workspacePath };
        const handle = await createProductionHarnessRuntimeResidentAdapter(runtime).open({ request, signal, onTrace: trace,
          executionRuntimePath: path.join(projectPath, "runtime", "resident"), filesystemAuthorityInput: { serviceUserRoot: root,
            protectedRoots: [runtimePath] } });
        try {
          const result = await handle.submit({ inputId: "read-file", invocationId, prompt: "Read the fixture." });
          expect(result.handoff).toBe(answer);
        } finally { await handle.close(); }
      }
      expect(activity).toContain("gateway.model");
    }
    const home = mode === "resident" ? ["harness-agents", "coder", "pi-home"]
      : ["harness-sessions", mode === "assistant" ? "__explainer__" : "coder", "pi"];
    const { providers } = JSON.parse(await fs.readFile(path.join(projectPath, "runtime", ...home, "models.json"), "utf8"));
    const cliUrl = new URL(providers.openfars.baseUrl);
    expect(cliUrl.hostname).toBe("127.0.0.1");
    expect(cliUrl.port).not.toBe(String((upstream.address() as AddressInfo).port));
    expect(proxyPorts.size).toBe(1);
    // Pi 1.x's Anthropic SDK can add its beta marker to the local request.
    // The gateway-facing URL below must still be the exact canonical endpoint.
    const sourcePath = source === "anthropic-messages" ? expect.stringMatching(/^\/v1\/messages(?:\?beta=true)?$/) : paths[source];
    for (const port of new Set([Number(cliUrl.port), ...proxyPorts])) {
      expect(incoming.filter(req => req.port === port).map(req => req.path)).toEqual([sourcePath, sourcePath]);
    }
    expect(observed).toEqual([false, true].map(hasResult => ({ path: paths[target], stream: true, hasResult })));
    expect(forwarded).toEqual([0, 1].map(() => expect.objectContaining({ harness: "pi", sourceProtocol: source, targetProtocol: target })));
    expect(official.filter(event => event.kind === "tool.started").map(event => JSON.parse(String(event.tool?.input)))).toEqual([args]);
    expect(usage).toEqual([0, 1].map(() => expect.objectContaining({ protocol: target, inputTokens: 13, outputTokens: 5, totalTokens: 18 })));
    const ids = usage.map(report => report.usageId);
    expect(new Set(ids).size).toBe(2);
    for (const phase of ["started", "completed"]) expect(stream.filter(event => event.phase === phase).map(event => event.requestId)).toEqual(ids);
    expect(stream.some(event => event.deltaKind === "tool-arguments")).toBe(true);
  } finally {
    controller.abort();
    channelHttp.unsubscribe(observe);
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}, 35_000);
