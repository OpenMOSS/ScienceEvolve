import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SearchTreeStore, type SearchTreeActor, type SearchTreeSnapshot } from "../../src/core/search-tree.js";
import type { SearchTreeAuthority } from "../../src/core/search-tree-commands.js";
import { requestInvocationSearchTree } from "../../src/core/search-tree-mcp.js";
import { SearchTreeParticipation, participationSummary } from "../../src/core/search-tree-participation.js";
import type { AgentRunRequest } from "../../src/core/types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
const user = { kind: "user" as const };
const a = { kind: "agent" as const, agentId: "a", invocationId: "turn-a", executionId: "work-a", taskId: "task-a", ownershipEpoch: 1 };
const b = { ...a, agentId: "b", invocationId: "turn-b", executionId: "work-b", taskId: "task-b" };
const main = { kind: "agent" as const, agentId: "main", invocationId: "turn-m", role: "main" as const };
const node = { id: "lr", name: "学习率", parentId: "root" };
const reason = "verified evidence";
const claim = { operation: "claim", nodeId: node.id };
const finish = { operation: "record", nodeId: node.id, progress: {
  execution: { status: "succeeded" }, result: { mean: 9 }, evidence: ["seeds.csv"] } };
async function fixture() {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "shared-exploration-"));
  roots.push(root);
  const store = new SearchTreeStore("project", root, false);
  let current = await store.initialize({ root: { name: "目标" }, nodes: [node] }, root);
  let next = 0;
  const send = async (actor: SearchTreeActor, data: object, authority?: SearchTreeAuthority) => {
    const input = { requestId: "operation-" + ++next, expectedRevision: current.revision, ...data };
    current = await store.request(actor, input, authority) as SearchTreeSnapshot;
    return current.tree.nodes[0];
  };
  return { root, store, send, snapshot: () => current };
}

describe("shared exploration", () => {
  it("keeps three learning rates independently claimed and preserves the other two when one finishes", async () => {
    const { send, snapshot } = await fixture();
    const workers = [a, b, { ...b, agentId: "c", invocationId: "turn-c", executionId: "work-c", taskId: "task-c" }];
    const rates = [0.01, 0.001, 0.0001];
    for (const [index, worker] of workers.entries()) {
      await send(worker, { operation: "claim", node: { id: "rate-" + index, parentId: "lr",
        name: "lr=" + rates[index], parameters: { learningRate: rates[index] } } });
    }
    const children = () => snapshot().tree.nodes.filter(n => n.parentId === "lr");
    expect(children().map(n => n.claim?.actor.agentId)).toEqual(["a", "b", "c"]);
    expect(children().map(n => n.parameters?.learningRate)).toEqual(rates);
    await send(b, { ...finish, nodeId: "rate-1" });
    expect(children().map(n => n.claim?.actor.agentId)).toEqual(["a", undefined, "c"]);
    expect(children().map(n => n.execution?.status)).toEqual(["running", "succeeded", "running"]);
    await expect(send(b, { ...finish, nodeId: "rate-2" })).rejects.toMatchObject({ status: 403 });
  });

  it("allows the root as parent, atomically claims once, retains notes and allows an independent review", async () => {
    const { store, send, snapshot } = await fixture();
    const request = { ...claim, expectedRevision: snapshot().revision, requestId: "race" };
    const attempts = await Promise.allSettled([store.request(a, request), store.request(b, request)]);
    expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find(r => r.status === "rejected");
    expect(rejected?.reason).toMatchObject({ status: 409, message: expect.stringMatching(/claimed by (a|b)/) });
    const first = await store.snapshot();
    const [winner, other] = first.tree.nodes[0].claim!.actor.agentId === "a" ? [a, b] : [b, a];
    expect(first.tree.nodes[0].execution?.status).toBe("running");
    await expect(send(other, { ...claim, expectedRevision: first.revision })).rejects.toThrow("claimed by");
    const run = { id: "grid", name: "Grid", parentId: "root" };
    await send(other, { operation: "claim", node: run, expectedRevision: first.revision });
    expect(snapshot().tree.nodes.map(n => n.claim?.actor.agentId)).toEqual([winner.agentId, other.agentId]);
    await send(other, { operation: "annotate", action: "suggest_prune", reason, nodeId: node.id });
    const done = await send({ ...winner, invocationId: "continuation" }, finish);
    expect(done.claim).toBeUndefined();
    expect(done.pruned).toBeUndefined();
    expect(done.notes?.[0]).toMatchObject({ action: "suggest_prune", reason, actor: other });
    expect(done.evidence).toEqual(["seeds.csv"]);
    await expect(send(other, claim)).rejects.toThrow("Completed");
    await send(other, { operation: "claim", node: { id: "check", name: "独立复算", parentId: "lr", reviewOf: "lr" } });
    expect(snapshot().tree.nodes.at(-1)).toMatchObject({ reviewOf: "lr", claim: { actor: other } });
  });

  it("prevents bypass via forged fields, role names, stale epochs and edits to someone else's result", async () => {
    const { send, snapshot } = await fixture();
    const active = await send(a, claim);
    const original = snapshot().revision;
    for (const req of [
      { operation: "put", node: { ...node, name: "overwritten" } },
      { operation: "delete", nodeId: "lr" }, { operation: "move", nodeId: "lr", parentId: "root", reason },
      { operation: "prune", nodeId: "lr", reason }, { operation: "release", nodeId: "lr", reason },
      { operation: "protect", nodeId: "lr", required: true, reason }, finish
    ]) await expect(send({ ...b, role: "leader" }, req)).rejects.toMatchObject({ status: 403 });
    await expect(send(main, { operation: "delete", nodeId: "lr" })).rejects.toMatchObject({ status: 403 });
    await expect(send(user, { operation: "delete", nodeId: "lr" })).rejects.toMatchObject({ status: 409 });
    await expect(send(main, finish)).rejects.toMatchObject({ status: 403 });
    await expect(send({ ...a, taskId: "changed" }, finish)).rejects.toMatchObject({ status: 403 });
    await expect(send({ ...a, ownershipEpoch: 0 }, finish)).rejects.toMatchObject({ status: 403 });
    await expect(send(user, { operation: "put", node: { ...active, claim: undefined, required: true } })).rejects.toThrow();
    await expect(send(a, { ...finish, progress: { ...finish.progress, evidence: [] } })).rejects.toThrow("evidence");
    await expect(send(a, { ...finish, progress: { ...finish.progress, parentId: "other" } })).rejects.toThrow();
    expect(snapshot().revision).toBe(original);
    await send(a, finish);
    const renamed = await send(user, { operation: "put", node: { ...node, name: "New title" } });
    expect(renamed).toMatchObject({ name: "New title", evidence: ["seeds.csv"], result: { mean: 9 }, recorded: { actor: a } });
  });

  it("keeps in-flight work and child prune decisions when pruning and restoring an ancestor", async () => {
    const { send, store } = await fixture();
    await send(a, { operation: "claim", node: { id: "child", parentId: "lr", name: "child" } });
    await send(main, { operation: "prune", nodeId: "child", reason });
    await send(user, { operation: "prune", nodeId: "lr", reason });
    await expect(send(b, { operation: "put", node: { id: "q", parentId: "child", name: "q" } })).rejects.toThrow("pruned");
    await expect(send(b, claim)).rejects.toThrow("pruned");
    await expect(send(b, { operation: "restore", nodeId: "lr", reason })).rejects.toMatchObject({ status: 403 });
    await send(a, { ...finish, nodeId: "child" });
    await send(main, { operation: "restore", nodeId: "lr", reason });
    expect(await store.request(user, { operation: "overview" })).toMatchObject({ nodes: [{ id: "lr" },
      { id: "child", prunedBy: "child", status: "succeeded" }] });
    await send(b, claim);
    await send(main, { operation: "restore", nodeId: "child", reason });
    await send(user, { operation: "protect", nodeId: "child", required: true, reason });
    await expect(send(main, { operation: "prune", nodeId: "lr", reason })).rejects.toThrow("protected");
    await expect(send(main, { operation: "move", nodeId: "child", parentId: "root", reason })).rejects.toThrow("protected");
  });

  it("requires positive stop evidence and fences old writes after recovery or reassignment", async () => {
    const { send } = await fixture();
    await send(a, claim);
    const resumed = { ...a, invocationId: "resumed", ownershipEpoch: 2 };
    await send(resumed, claim);
    await expect(send(a, finish)).rejects.toMatchObject({ status: 403 });
    const transfer = { operation: "reassign", agentId: "b", reason, nodeId: "lr" };
    await expect(send(main, transfer)).rejects.toThrow("confirmed stopped");
    await expect(send(user, transfer, { stopped: async () => false })).rejects.toThrow("confirmed stopped");
    const reserved = await send(main, transfer, { stopped: async owner => owner.actor.invocationId === "resumed", agents: ["b"] });
    expect(reserved.assignedTo).toBe("b");
    await expect(send(a, claim)).rejects.toThrow("Reserved");
    await send(b, claim);
    await expect(send(resumed, finish)).rejects.toMatchObject({ status: 403 });
    const failed = await send(b, { operation: "record", nodeId: "lr", progress: { execution: { status: "failed", details: "resource limit" } } });
    expect(failed.claim).toBeUndefined();
    await send(b, claim);
    expect((await send(b, finish)).execution?.status).toBe("succeeded");
  });

  it("links interrupted attempts and appends evidence from repeated measurements without mixing owners", async () => {
    const { send, snapshot, store } = await fixture();
    await send(a, claim);
    const running = { operation: "record", nodeId: "lr", progress: { conditions: "GPU", execution: { status: "running" },
      version: { status: "uncommitted" }, result: { mean: 7 }, evidence: ["first.csv"] } };
    await send(a, running);
    await send(main, { operation: "reassign", agentId: "b", reason, nodeId: "lr" }, { stopped: async () => true, agents: ["b"] });
    const previous = snapshot().revision;
    const next = await send(b, claim);
    expect(next.previousAttempt).toBe(previous);
    expect([next.result, next.version, next.recorded, next.evidence]).toEqual([undefined, undefined, undefined, undefined]);
    expect(await store.request(b, { operation: "node", nodeId: "lr", revision: next.previousAttempt }))
      .toMatchObject({ node: { recorded: { actor: a }, evidence: ["first.csv"], result: { mean: 7 } } });
    await expect(send(a, finish)).rejects.toMatchObject({ status: 403 });
    for (const evidence of [["seed1"], ["seed1", "seed2"], ["seed3"]])
      await send(b, { ...running, progress: { ...running.progress, evidence } });
    expect(await send(b, finish)).toMatchObject({ conditions: "GPU", evidence: ["seed1", "seed2", "seed3", "seeds.csv"],
      recorded: { actor: b }, result: { mean: 9 }, previousAttempt: previous });
  });

  it("counts real claim and result receipts, deduplicates missing actions and accepts post-hoc evidence without rerunning", async () => {
    const { root, store } = await fixture();
    const make = (id: string) => ({ projectPath: root, project: { id: "project", searchTree: {}, agents: { a: {} } },
      kind: "worker", agent: "a", invocationId: "turn-" + id, onProjectStateRequest: async () => ({ role: "worker" }),
      executionContext: { executionId: id, taskId: id, ownershipEpoch: 1, role: "delivery" } }) as unknown as AgentRunRequest;
    const req = make("task");
    const advisory = new SearchTreeParticipation(req, "跑三次学习率实验");
    const write = async (request: AgentRunRequest, value: object) => {
      const { revision } = await store.snapshot();
      return requestInvocationSearchTree(request, { ...value, requestId: "write-" + revision, expectedRevision: revision });
    };
    await requestInvocationSearchTree(req, { operation: "overview" });
    const hints = await Promise.all([advisory.control({ tool: "publish_artifact" } as never), advisory.control({ tool: "publish_artifact" } as never)]);
    expect(hints.filter(Boolean)).toEqual(["请先在搜索树中认领或新建本次实验节点。"]);
    expect(await advisory.handoff("已完成实验")).toContain("无需重跑");
    expect(await advisory.handoff("已完成实验")).toBeUndefined();
    const report = await participationSummary(root);
    expect(report.missing).toEqual([{ agent: "a", task: "task", missing: "claim", nodes: [] }]);
    await expect(write(req, finish)).rejects.toMatchObject({ status: 403 });
    expect(await participationSummary(root)).toEqual(report);
    const claimRevision = (await store.snapshot()).revision;
    await write(req, claim);
    expect(await advisory.control({ tool: "finish_task" })).toContain("回填到节点 lr");
    expect(await new SearchTreeParticipation(req).handoff("已完成实验")).toBeUndefined();
    const performedAt = "2026-12-17T15:00:00+08:00";
    await write(req, { ...finish, progress: { ...finish.progress, execution: { status: "succeeded", performedAt } } });
    expect((await store.snapshot()).tree.nodes[0].execution?.performedAt).toBe(performedAt);
    expect(await advisory.handoff("已完成实验")).toBeUndefined();
    expect(await participationSummary(root)).toEqual({ proactive: 0, corrected: 1, missing: [] });
    // Replaying an earlier claim can only return a receipt, never reopen an experiment.
    await requestInvocationSearchTree(req, { ...claim, requestId: "write-" + claimRevision, expectedRevision: claimRevision });
    expect(await participationSummary(root)).toEqual({ proactive: 0, corrected: 1, missing: [] });
    const second = make("task2");
    await write(second, { operation: "claim", node: { id: "lr2", name: "LR 2", parentId: "root" } });
    await write(second, { ...finish, nodeId: "lr2" });
    expect(await new SearchTreeParticipation(second).handoff("实验已完成")).toBeUndefined();
    expect(await new SearchTreeParticipation(make("writer"), "仅汇总已完成的实验，引用 lr").handoff("已引用 lr")).toBeUndefined();
    expect(await participationSummary(root)).toEqual({ proactive: 1, corrected: 1, missing: [] });
  });

  it("uses the live MCP role, checks again before publishing, and never confuses session identity with Main", async () => {
    const { root, store, snapshot } = await fixture();
    const check = vi.fn().mockResolvedValue({ role: "worker" });
    const request = { projectPath: root, project: { id: "project", searchTree: {}, agents: { main: {} } },
      kind: "main", agent: "main", invocationId: "m", onProjectStateRequest: check } as unknown as AgentRunRequest;
    const prune = { operation: "prune", reason, nodeId: "lr", expectedRevision: snapshot().revision, requestId: "r" };
    check.mockResolvedValueOnce({});
    await expect(requestInvocationSearchTree(request, prune)).rejects.toThrow("authority");
    await expect(requestInvocationSearchTree(request, prune)).rejects.toMatchObject({ status: 403 });
    check.mockResolvedValueOnce({ role: "leader" });
    await expect(requestInvocationSearchTree(request, prune)).rejects.toMatchObject({ status: 403 });
    check.mockResolvedValueOnce({ role: "main" }).mockRejectedValueOnce(new Error("stale invocation"));
    await expect(requestInvocationSearchTree(request, prune)).rejects.toThrow("stale invocation");
    expect((await store.snapshot()).revision).toBe(snapshot().revision);
    check.mockResolvedValue({ role: "main" });
    const receipt = await requestInvocationSearchTree(request, prune);
    expect(receipt).toMatchObject({ operation: "prune", nodeId: "lr" });
    expect(receipt).not.toHaveProperty("tree");
  });

  it("distinguishes Main summarizing delegated work from conducting its own experiment", async () => {
    const { root } = await fixture();
    const request = { projectPath: root, project: { id: "project", searchTree: {} },
      kind: "main", agent: "main", invocationId: "decision" } as unknown as AgentRunRequest;
    const mainTurn = new SearchTreeParticipation(request);
    expect(await mainTurn.handoff("研究员 A 已完成三组实验，建议由 B 独立复核。")).toBeUndefined();
    expect((await participationSummary(root)).missing).toHaveLength(0);
    expect(await mainTurn.handoff("我亲自运行了三组实验，原始结果已保存。")).toContain("无需重跑");
    expect((await participationSummary(root)).missing).toHaveLength(1);
  });
});
