import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CollaborationRuntimeCoordinator, type CollaborationResidentLauncher, type CollaborationResidentOpenInput } from "../../src/core/collaboration-runtime.js";
import { EventHub } from "../../src/core/event-hub.js";
import { harnessCatalogRegistry, toPublicHarnessDescriptor } from "../../src/core/harness-runtime/registry.js";
import { ControlActionService } from "../../src/core/orchestration-control-bridge.js";
import { Orchestrator } from "../../src/core/orchestrator.js";
import { SkillCatalog } from "../../src/core/skill-catalog.js";
import { ProjectStorage } from "../../src/core/storage.js";
import type { MainAgentOrchestrationDocument } from "../../src/core/agent-orchestration-reconfiguration.js";
import type { MainConversationReceipt } from "../../src/core/internal/shared/main-conversation.js";
import type { AgentRunRequest, ControlAction, TimelineEvent } from "../../src/core/types.js";
import { agentFixtureMainDecision, agentFixtureRequests } from "./helpers/agent-git-native-fixture.js";

const session = { schemaVersion: 1 as const, harnessId: "codex", nativeId: "experiment-project-main", adapterVersion: "local",
  generation: 0, durable: true, createdAt: "2026-11-01T00:00:00Z" };

async function nativeReceipt(request: AgentRunRequest, prompt: string) {
  expect(request.resumeThreadId).toBe(session.nativeId);
  await request.onDurableSessionStarted!(session, session.nativeId);
  await request.onNativeUserInput!({ kind: "user.message", eventId: "received-" + request.invocationId,
    invocationId: request.invocationId, harnessId: session.harnessId, message: prompt }, session);
}

async function fixture(launcher: CollaborationResidentLauncher) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-main-controls-"));
  const hub = new EventHub();
  const events: TimelineEvent[] = [];
  const unsubscribe = hub.subscribeAll(event => events.push(event));
  async function start() {
    const storage = new ProjectStorage(root, hub);
    const coordinator = new CollaborationRuntimeCoordinator({ storage, residentLauncher: launcher,
      validateWorkflowConfiguration: (state, proposal): Promise<void> => host.prepareWorkflowConfiguration(state, proposal) });
    const host: Orchestrator = new Orchestrator(storage, new SkillCatalog([]), {
      harnessCatalog: async () => harnessCatalogRegistry.list().map(x => toPublicHarnessDescriptor(x, { available: true })),
      run: async () => { throw new Error("Unexpected serial dispatch"); }
    }, {}, undefined, coordinator);
    await host.initialize();
    return { host, coordinator };
  }
  let current = await start();
  return { ...current, events, async restart() {
    await current.host.shutdown(); current = await start(); return current.host;
  }, async close() {
    unsubscribe(); await current.host.shutdown(); await fs.rm(root, { recursive: true, force: true });
  } };
}

function appendAgent(draft: MainAgentOrchestrationDocument, name: string, model: string, after: string, before: string, assignment: string) {
  draft.orchestration.agents.push({ name, template: "general" });
  draft.orchestration.scopedWorkflow!.rootAgentIds.push(name);
  draft.orchestration.routes[after] = [{ kind: "strong", target: name }];
  draft.orchestration.routes[name] = [{ kind: "strong", target: before }];
  draft.orchestration.decisionPlans[name] = assignment;
  draft.agents[name] = { ...draft.agents.analysis, instructions: assignment, model };
}

async function scheduleAgent(input: CollaborationResidentOpenInput, turn: { inputId: string; invocationId: string; prompt: string },
  name: string, model: string, after: string, before: string, rationale: string) {
  const draft: MainAgentOrchestrationDocument = JSON.parse(await fs.readFile(input.inputs!.workflowCurrentPath!, "utf8"));
  appendAgent(draft, name, model, after, before, rationale);
  await fs.writeFile(input.inputs!.workflowAuthoringPath!, JSON.stringify(draft));
  const request = input.request;
  const { control, revalidate } = await input.controlAuthorityFactory!({ request, turn });
  const service = new ControlActionService({ projectId: request.project.id, agent: "main", invocationId: turn.invocationId,
    stateVersion: control.stateVersion, capability: control.capability, capabilityHash: control.capabilityHash, stagingPath: control.stagingPath, revalidate });
  const apply = () => service.stageWithResult(control.capability, "edit-" + name, { tool: "apply_workflow", path: "workflow.json", rationale });
  const receipt = (await apply()).result as Extract<MainConversationReceipt, { tool: "apply_workflow" }>;
  expect((await apply()).result).toEqual(receipt);
  return receipt;
}

async function chatWithMain(host: Orchestrator, projectId: string, question: string, requestId: string) {
  const record = async () => (await host.getProject(projectId))!.mainConversation?.find(m => m.message === question);
  await host.addProjectUserInput(projectId, question, "chat", requestId);
  await expect.poll(async () => { const m = await record(); return m?.error ?? m?.status; }, { timeout: 5000 }).toBe("replied");
  return (await record())!;
}

async function evidence(name: string, data: unknown) {
  const directory = process.env.MAIN_CHAT_EVIDENCE_DIR;
  if (!directory) return;
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, name + ".json"), JSON.stringify(data, null, 2) + "\n");
}

it.each([false, true])("runs the control group on its requested model and the review before writing (restart at task boundary=%s)", async restart => {
  const workerGate = Promise.withResolvers<void>();
  const boundary = Promise.withResolvers<void>(), leaveBoundary = Promise.withResolvers<void>();
  const launches: { agent: string; model: string; assignment?: string; invocationId: string; nodeRunId?: string }[] = [];
  const toolResponses: MainConversationReceipt[] = [];
  const answers: string[] = [];
  const experiment = await fixture({
    async decideRoute(input) {
      await input.open.onOpened?.();
      await input.open.request.onDurableSessionStarted!(session, session.nativeId);
      return agentFixtureMainDecision(input, { targetNodeId: launches.length ? "finish" : "analysis",
        decisionRequestId: "initial-" + input.turn.invocationId, output: "Run the analysis" });
    },
    async open(input) {
      const request = input.request;
      await input.onOpened?.();
      return { pause: async () => {}, resume: async () => {}, close: async () => {}, async submit(turn) {
        if (request.agent !== "main") {
          launches.push({ agent: request.agent, model: request.project.agents[request.agent].model,
            ...(["review", "contrast"].includes(request.agent) ? { assignment: request.project.agents[request.agent].instructions } : {}),
            invocationId: turn.invocationId, nodeRunId: request.executionContext?.nodeRunId });
          await input.onTrace("output", "Starting " + request.agent + " on " + request.project.agents[request.agent].model);
          if (request.agent === "analysis") await workerGate.promise;
          const summary = "Delivered " + request.agent;
          const { envelopes } = await agentFixtureRequests(input, turn, [{ tool: "finish_task", summary }]);
          return { handoff: summary, controlActions: envelopes };
        }
        await nativeReceipt(request, turn.prompt);
        const view = await request.onProjectStateRequest!({ operation: "get", object: { kind: "project", id: request.project.id } }) as
          { core: { runtimeActivities: { agentId: string; invocationId: string }[] } };
        const active = view.core.runtimeActivities.find(item => item.agentId === "analysis")!;
        const question = turn.prompt.includes("在写作前复核") ? "review" : turn.prompt.includes("加一组对照") ? "contrast" : "progress";
        if (question === "progress") return { handoff: "analysis 正在执行 " + active.invocationId };
        const rationale = question === "review" ? "review 在写作前复核。" : "analysis 这组结束后，contrast 使用 model-B 做对照。";
        const receipt = question === "review" ? await scheduleAgent(input, turn, "review", "model-A", "prepare", "writing", rationale)
          : await scheduleAgent(input, turn, "contrast", "model-B", "analysis", "prepare", rationale);
        toolResponses.push(receipt);
        const handoff = (receipt.status === "applied" ? "已生效。" : "已提交，等待生效。") + rationale;
        answers.push(handoff);
        return { handoff };
      } };
    }
  });
  let { host } = experiment;
  const { events, close, coordinator } = experiment;
  try {
    const agents = ["main", "analysis", "prepare", "writing"];
    const project = await host.createProject({ title: "Control and review", requirement: "Finish one group and write up the results.",
      git: { enabled: false }, agents: Object.fromEntries(agents.map(name => [name, { model: "model-A", skills: [], autoSkills: [] }])),
      orchestration: { schemaVersion: 3, allowMainReconfiguration: true, scopedWorkflow: { schemaVersion: 1, rootAgentIds: agents, groups: [] },
        agents: agents.map(name => ({ name, template: name === "main" ? "main" : "general" })), collaborations: [], input: { source: "input", target: "main" },
        routes: { main: [{ kind: "weak", target: "analysis" }], analysis: [{ kind: "strong", target: "prepare" }],
          prepare: [{ kind: "strong", target: "writing" }], writing: [{ kind: "strong", target: "finish" }] }, decisionPlans: {},
        resultFormat: { presets: [], custom: "" }, termination: { agent: "writing", decisionBy: "main", condition: "Writing finished", automatic: false } } });
    const data = async () => (await host.getProject(project.id))!;
    await expect.poll(async () => launches[0]?.agent ?? (await data()).lastError, { timeout: 5000 }).toBe("analysis");
    const chat = (question: string, requestId: string) => chatWithMain(host, project.id, question, requestId);
    expect((await chat("分析 Agent 跑到哪了？", "progress")).reply).toContain(launches[0].invocationId);
    const review = await chat("加一个 Agent 在写作前复核。", "review");
    expect(review.receipts).toEqual([expect.objectContaining({ status: "applied", effectiveAt: expect.any(String),
      targets: expect.arrayContaining(["review", "prepare"]) })]);
    const contrast = await chat("这组做完后，用 model-B 加一组对照。", "contrast");
    expect(contrast.receipts).toEqual([expect.objectContaining({ status: "pending", targets: expect.arrayContaining(["analysis","contrast"]),
      reason: expect.any(String), models: expect.arrayContaining([{ agentId: "contrast", model: "model-B" }]) })]);
    expect((await chat(contrast.message, "contrast")).id).toBe(contrast.id);
    expect(launches.map(l => l.agent)).toEqual(["analysis"]);
    if (restart) {
      const apply = coordinator.applyWaitingWorkflowAdjustments.bind(coordinator);
      vi.spyOn(coordinator, "applyWaitingWorkflowAdjustments").mockImplementation(async (state, executionId) => {
        if (!executionId) return apply(state);
        boundary.resolve(); await leaveBoundary.promise;
      });
    }
    workerGate.resolve();
    if (restart) {
      await boundary.promise;
      const stopped = host.shutdown(); leaveBoundary.resolve(); await stopped;
      host = await experiment.restart();
    }
    await expect.poll(async () => { const p = await data(); return p.lastError ?? p.status; }, { timeout: 8000 }).toBe("completed");
    await host.waitForIdle(project.id);
    const final = await data();
    await evidence(restart ? "main-control-restart" : "main-control", { projectId: project.id, mainSessionId: session.nativeId, restart, beforeBoundary: [review, contrast],
      toolResponses, answers, launches, afterBoundary: final.mainConversation, workflowRevision: final.workflowRevision,
      workerEvents: events.filter(e => e.message.startsWith("Starting ")), status: final.status });
    expect(launches.map(l => [l.agent, l.model])).toEqual([["analysis","model-A"],["contrast","model-B"],["prepare","model-A"],["review","model-A"],["writing","model-A"]]);
    expect(launches[1].assignment).toContain("model-B 做对照");
    expect(launches[3].assignment).toContain("写作前复核");
    expect(final.mainConversation!.at(-1)!.receipts).toEqual([expect.objectContaining({ status: "applied",
      requestId: contrast.receipts![0].requestId, effectiveAt: expect.any(String) })]);
    expect(toolResponses).toHaveLength(2);
  } finally { workerGate.resolve(); leaveBoundary.resolve(); await close(); }
}, 25000);

it("shows the pending native stop until confirmation while an independent scoped Worker continues", async () => {
  const analysis = Promise.withResolvers<void>(), independent = Promise.withResolvers<void>(), confirm = Promise.withResolvers<void>();
  const invoked: Record<string, string[]> = {};
  const receivedStops: string[] = [];
  let sibling: CollaborationResidentOpenInput | undefined;
  const { host, coordinator, events, close } = await fixture({
    async decideRoute(input) {
      await input.open.onOpened?.();
      await input.open.request.onDurableSessionStarted!(session, session.nativeId);
      return agentFixtureMainDecision(input, { targetNodeId: "study", decisionRequestId: "start-" + input.turn.invocationId, output: "Run both tasks" });
    },
    async open(input) {
      const request = input.request, scope = input.controlScope;
      const agent = request.agent;
      await input.onOpened?.();
      return { activeInvocationId: request.invocationId, pause: async () => {}, resume: async () => {}, close: async () => {},
        async stop() {
          receivedStops.push(request.invocationId);
          if (agent !== "analysis") throw new Error("Unrequested stop of " + agent);
          await confirm.promise;
          analysis.reject(new Error("Analysis invocation terminated at user's request"));
        }, async submit(turn) {
          if (scope?.role === "main-assistance") {
            await nativeReceipt(request, turn.prompt);
            const state = await request.onProjectStateRequest!({ operation: "get", object: { kind: "project", id: request.project.id } }) as
              { core: { runtimeActivities: { agentId: string; invocationId: string }[] } };
            if (turn.prompt.includes("跑到哪") || turn.prompt.includes("还在运行")) return {
              handoff: state.core.runtimeActivities.map(a => a.agentId + " " + a.invocationId).join("\n") };
            if (turn.prompt.includes("加复核") || turn.prompt.includes("换模型")) {
              const receipt = turn.prompt.includes("加复核")
                ? await scheduleAgent(input, turn, "review", "model-A", "prepare", "writing", "写作前由 review 复核。")
                : await scheduleAgent(input, turn, "contrast", "model-B", "study", "prepare", "本组交付后由 contrast 使用 model-B 做对照。");
              return { handoff: (receipt.status === "applied" ? "已生效。" : "已提交，等待生效。") + receipt.explanation };
            }
            const target = state.core.runtimeActivities.find(a => a.agentId === "analysis")!;
            const action = { operation: "stop_agent", agentId: target.agentId, invocationId: target.invocationId, reason: "用户要求停止分析", callId: "stop-analysis" };
            const result = await request.onProjectStateRequest!(action);
            expect(result).toMatchObject({ status: "stopped", invocationId: target.invocationId });
            expect(await request.onProjectStateRequest!(action)).toEqual(result);
            return { handoff: "已确认停止 analysis 的调用 " + target.invocationId };
          }
          (invoked[agent] ??= []).push(turn.invocationId);
          if (scope?.role === "scoped-leader") {
            const actions: ControlAction[] = [{ tool: "finish_task", summary: "Assigned independent observations" }];
            if (scope.failedArrivalRequestIds.length) actions.push({ tool: "coordinate_group_task", groupRunId: scope.groupRunId,
              coordinatorEpoch: scope.coordinatorEpoch, arrivalRequestId: scope.failedArrivalRequestIds[0], operation: "escalate", rationale: "User stopped this invocation" });
            else actions.push({ tool: "assign_group_tasks", groupRunId: scope.groupRunId, coordinatorEpoch: scope.coordinatorEpoch,
              tasks: scope.memberNodeIds.map(taskId => ({ taskId, assignment: "Collect observations for " + taskId })) });
            // Group management actions are committed when the native turn returns.
            const authority = await input.controlAuthorityFactory!({ request, turn });
            const envelopes = [];
            for (const [i, action] of actions.entries()) {
              const envelope = { projectId: request.project.id, agent, invocationId: turn.invocationId, stateVersion: authority.control.stateVersion,
                capabilityHash: authority.control.capabilityHash, callId: "group-" + turn.invocationId + "-" + i, receivedAt: new Date().toISOString(), action };
              await authority.revalidate(envelope, envelopes); envelopes.push(envelope);
            }
            return { handoff: "Independent observations assigned", controlActions: envelopes };
          }
          if (agent === "analysis") await analysis.promise;
          if (agent === "independent") { sibling = input; await independent.promise; }
          const summary = "Delivered " + agent;
          const { envelopes } = await agentFixtureRequests(input, turn, [{ tool: "finish_task", summary }]);
          return { handoff: summary, controlActions: envelopes };
        } };
    }
  });
  try {
    const names = ["main","lead","analysis","independent","prepare","writing"];
    const project = await host.createProject({ title: "Selective stop", requirement: "Run two independent observations",
      git: { enabled: false }, agents: Object.fromEntries(names.map(name => [name, { model: "model-A", skills: [], autoSkills: [] }])),
      orchestration: { schemaVersion: 3, allowMainReconfiguration: true, agents: names.map(name => ({ name, template: name === "main" ? "main" : "general" })),
        scopedWorkflow: { schemaVersion: 1, rootAgentIds: ["main","prepare","writing"], groups: [{ id: "study", leaderAgentId: "lead", allowLeaderReconfiguration: false,
          workflow: { nodes: ["analysis","independent"].map(agentId => ({ kind: "agent", nodeId: agentId, agentId })),
            input: { source: "input", edges: [{ kind: "parallel", target: "analysis" },{ kind: "parallel", target: "independent" }] },
            routes: { analysis: [{ kind: "strong", target: "finish" }], independent: [{ kind: "strong", target: "finish" }] } } }] },
        collaborations: [{ id: "study", displayName: "Study", memberAgentIds: [], renamePolicy: "editable" }],
        input: { source: "input", target: "main" }, routes: { main: [{ kind: "weak", target: "study" }],
          study: [{ kind: "strong", target: "prepare" }], prepare: [{ kind: "strong", target: "writing" }], writing: [{ kind: "strong", target: "finish" }] },
        decisionPlans: {}, resultFormat: { presets: [], custom: "" }, termination: { agent: "writing", decisionBy: "main", condition: "Collect observations", automatic: false } } });
    const data = async () => (await host.getProject(project.id))!;
    await expect.poll(async () => invoked.analysis && sibling ? "running" : (await data()).lastError ?? Object.keys(invoked).join(","),
      { timeout: 6000 }).toBe("running");
    const chat = (question: string, id: string) => chatWithMain(host, project.id, question, id);
    expect((await chat("分析 Agent 跑到哪了？", "progress")).reply).toContain(invoked.analysis[0]);
    expect((await chat("写作前加复核。", "review")).receipts?.[0]).toMatchObject({ status: "applied", targets: expect.arrayContaining(["review"]) });
    expect((await chat("本组做完后换模型，用 model-B 做对照。", "contrast")).receipts?.[0]).toMatchObject({
      models: [{ agentId: "contrast", model: "model-B" }], targets: expect.arrayContaining(["contrast", "study"]) });
    const query = "现在停掉分析 Agent。";
    await host.addProjectUserInput(project.id, query, "chat", "stop-once");
    const turn = async () => (await data()).mainConversation?.find(m => m.message === query);
    await expect.poll(async () => (await turn())?.error ?? (await turn())?.receipts?.[0]?.status, { timeout: 4500 }).toBe("requested");
    const requested = await turn();
    expect(requested?.reply).toBeUndefined();
    expect(receivedStops).toEqual(invoked.analysis);
    await sibling!.onTrace("output", "Sibling while stop awaits confirmation");
    confirm.resolve();
    await expect.poll(async () => (await turn())?.error ?? (await turn())?.status, { timeout: 5000 }).toBe("replied");
    const confirmed = await turn();
    expect(confirmed?.receipts).toEqual([expect.objectContaining({ tool: "state_stop_agent", status: "stopped",
      agentId: "analysis", invocationId: invoked.analysis[0], effectiveAt: expect.any(String) })]);
    await host.addProjectUserInput(project.id, query, "chat", "stop-once");
    expect(receivedStops).toEqual([invoked.analysis[0]]);
    const followup = await chat("独立任务还在运行吗？", "followup");
    expect(followup.reply).toContain(invoked.independent[0]);
    await sibling!.onTrace("output", "Sibling after stop confirmed");
    independent.resolve();
    await expect.poll(async () => (await coordinator.database().projectState(project.id)).scopedExecutions?.find(e => e.agentId === "independent")?.status,
      { timeout: 5500 }).toBe("completed");
    expect(invoked.analysis).toHaveLength(1); expect(invoked.independent).toHaveLength(1);
    const journal = (await coordinator.database().eventsAfter(project.id, 0, 1000)).filter(e => e.type.startsWith("project.agent.stop."));
    expect(journal.map(e => e.type)).toEqual(["project.agent.stop.requested", "project.agent.stop.confirmed"]);
    const progress = events.filter(e => e.message.startsWith("Sibling "));
    expect(progress).toHaveLength(2);
    await evidence("main-stop", { projectId: project.id, mainSessionId: session.nativeId, workflowRevision: (await data()).workflowRevision,
      conversation: (await data()).mainConversation, requested, confirmed, invoked, receivedStops, journal, progress,
      executions: (await coordinator.database().projectState(project.id)).scopedExecutions });
  } finally {
    confirm.resolve(); analysis.resolve(); independent.resolve(); await close();
  }
}, 25000);
