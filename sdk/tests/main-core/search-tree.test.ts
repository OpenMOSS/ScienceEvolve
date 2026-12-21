import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { SearchTreeStore, searchTreeConfigSchema, type SearchTreeNode, type SearchTreeSnapshot } from "../../src/core/search-tree.js";
import { ExecFileGitCommandRunner } from "../../src/core/collaboration-git/command-runner.js";
import { toolsFor, type CapabilityContext } from "../../src/core/orchestration-control-mcp.js";
import { requestInvocationSearchTree, searchTreeTools } from "../../src/core/search-tree-mcp.js";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
const user = { kind: "user" as const };
const agent = { kind: "agent" as const, agentId: "worker", executionId: "task-1", invocationId: "inv-1" };
const direction = { id: "speed", kind: "direction" as const, name: "速度", parentId: "root" };
const candidate = { id: "cache", kind: "candidate", name: "缓存", parentId: "speed", goal: "Reduce repeated work",
  source: "Agent proposal", version: { status: "uncommitted" }, execution: { status: "not_started" } } as const;
async function fixture(git = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "search-tree-test-")); temporary.push(root);
  const project = path.join(root, "project");
  const inputs = path.join(project, "workspaces", "user_inputs");
  await fs.mkdir(inputs, { recursive: true });
  return { project, inputs, store: new SearchTreeStore("project", project, git) };
}
const put = (node: SearchTreeNode | typeof candidate | typeof direction | Record<string, unknown>, revision: string, requestId: string) => ({ operation: "put", node, expectedRevision: revision, requestId });

describe("search tree Git authority", () => {
  it("recognizes an unchanged v1 MCP receipt after an ownership-aware writer upgrades the tree", async () => {
    const { store, inputs, project } = await fixture();
    const start = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    // v1 hashed the parsed object in this exact order. Do not use the new parser in the fixture.
    const oldNode = { id: "cache", kind: "candidate", parentId: "speed", name: "Cache",
      goal: "Compare", source: "trial", version: { status: "uncommitted" },
      execution: { status: "succeeded" }, result: { latency: 12 }, evidence: ["run.csv"] };
    const write = { operation: "put", requestId: "prior", expectedRevision: start.revision, node: oldNode };
    const originalActor = { kind: "agent", agentId: agent.agentId, invocationId: agent.invocationId, executionId: agent.executionId };
    const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const raw = JSON.stringify({ ...start.tree, schemaVersion: 1, nodes: [direction, oldNode],
      update: { actor: originalActor, requestId: write.requestId, at: start.tree.update.at, payloadHash: hash(write) } });
    const git = (args: string[], input = "") => execFileSync("git", ["--git-dir", store.repositoryPath,
      "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8", input }).trim();
    const blob = git(["hash-object", "-w", "--stdin"], raw);
    const treeId = git(["mktree"], "100644 blob " + blob + "\ttree.json\n");
    const prior = git(["commit-tree", treeId, "-p", start.revision], "v1 receipt");
    git(["update-ref", "refs/heads/metadata/search-tree", prior, start.revision]);
    git(["update-ref", "refs/scienceevolve/search-tree/requests/" + hash([originalActor, write.requestId]), prior]);
    const next = await store.request(agent, { operation: "claim", requestId: "review", expectedRevision: prior,
      node: { id: "review", name: "Check", parentId: "cache", reviewOf: "cache" } }) as SearchTreeSnapshot;
    const request = { project: { id: "project", searchTree: {} }, projectPath: project, kind: "worker",
      agent: agent.agentId, invocationId: agent.invocationId, onProjectStateRequest: async () => ({ role: "worker" }),
      executionContext: { role: "delivery", executionId: agent.executionId, ownershipEpoch: 1 } } as unknown as
      Parameters<typeof requestInvocationSearchTree>[0];
    expect(await requestInvocationSearchTree(request, write)).toEqual({ requestId: "prior", revision: prior, replay: true });
    await expect(requestInvocationSearchTree(request, { ...write, node: { ...oldNode, name: "Changed" } })).rejects.toThrow("reused");
    expect((await store.snapshot()).revision).toBe(next.revision);
    expect(next.tree.schemaVersion).toBe(2);
    expect(next.tree.nodes[1]).toMatchObject({ ...oldNode, kind: "node" });
    expect(git(["show", prior + ":tree.json"])).toBe(raw);
  });

  it("keeps the last readable revision at 10,000 nodes and still allows edits and deletes", async () => {
    const { store, inputs } = await fixture();
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    // Seed a single read just below capacity. The write, subsequent reads and receipts use real Git.
    const nodes = Array.from({ length: 9999 }, (_, i) => ({ ...direction, id: "d" + i }));
    vi.spyOn(store, "snapshot").mockResolvedValueOnce({ ...initial, tree: { ...initial.tree, nodes } });
    const full = await store.request(user, put(direction, initial.revision, "last")) as SearchTreeSnapshot;
    expect((await store.snapshot()).tree.nodes).toHaveLength(10_000);
    await expect(store.request(agent, put(candidate, full.revision, "overflow"))).rejects.toMatchObject({ status: 413 });
    expect((await store.snapshot()).revision).toBe(full.revision);
    const edited = await store.request(user, put({ ...direction, name: "Renamed" }, full.revision, "edit")) as SearchTreeSnapshot;
    expect(edited.tree.nodes).toHaveLength(10_000);
    const removed = await store.request(user, { operation: "delete", requestId: "remove", expectedRevision: edited.revision,
      nodeId: "d0" }) as SearchTreeSnapshot;
    const accepted = await store.request(agent, put(candidate, removed.revision, "overflow")) as SearchTreeSnapshot;
    expect(accepted.tree.nodes).toHaveLength(10_000);
    expect((await store.snapshot()).revision).toBe(accepted.revision);
  }, 20_000);
  it("accepts a decimal history limit from MCP only, keeping mutations and authority checks strict", async () => {
    const { store, project, inputs } = await fixture();
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    const saved = await store.request(agent, put(candidate, initial.revision, "add")) as SearchTreeSnapshot;
    const head = await store.request(user, put({ ...candidate, name: "renamed" }, saved.revision, "rename")) as SearchTreeSnapshot;
    const invocation = { project: { id: "project", searchTree: {}, git: { enabled: false } }, projectPath: project,
      agent: agent.agentId, invocationId: agent.invocationId, onProjectStateRequest: async () => ({ role: "worker" }) } as unknown as Parameters<typeof requestInvocationSearchTree>[0];
    const history = { operation: "history", limit: "2" };
    await expect(requestInvocationSearchTree(invocation, history)).resolves.toMatchObject({
      entries: [{ revision: head.revision }, { revision: saved.revision }], nextBefore: initial.revision
    });
    expect(history.limit).toBe("2");
    await expect(store.request(user, history)).rejects.toThrow();
    for (const limit of ["0", "01", "101", "2.0", " 2", "2e0", "2x", false, ["2"]]) {
      await expect(requestInvocationSearchTree(invocation, { operation: "history", limit })).rejects.toThrow();
    }
    await expect(requestInvocationSearchTree(invocation, { ...history, before: "14" })).rejects.toThrow();
    await expect(requestInvocationSearchTree(invocation, { ...put(candidate, head.revision, "extra"), limit: "2" })).rejects.toThrow();
    await expect(requestInvocationSearchTree({ ...invocation, onProjectStateRequest: undefined }, history)).rejects.toThrow("authority");
    expect((await store.snapshot()).revision).toBe(head.revision);
  });
  it("ST-01 exposes the tool only for an enabled project", () => {
    const context = { kind: "worker", candidates: [], decisionBy: "agent", canComplete: false } as unknown as CapabilityContext;
    expect(toolsFor(context).map(tool => tool.name)).not.toContain("search_tree");
    expect(toolsFor({ ...context, searchTree: true }).map(tool => tool.name)).toContain("search_tree");
  });
  it("unwraps an MCP candidate once and preserves strict authority, validation and request identity", async () => {
    const { store, inputs, project } = await fixture();
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    const invocation = { project: { id: "project", searchTree: {}, git: { enabled: false } }, projectPath: project,
      agent: agent.agentId, invocationId: agent.invocationId, onProjectStateRequest: async () => ({ role: "worker" }) } as unknown as Parameters<typeof requestInvocationSearchTree>[0];
    const request = put(candidate, initial.revision, "one");
    const serialized = { ...request, node: JSON.stringify(candidate) };
    await expect(store.request(agent, serialized)).rejects.toThrow();
    await expect(requestInvocationSearchTree({ ...invocation, onProjectStateRequest: undefined }, serialized)).rejects.toThrow("authority");
    for (const node of ["{}", "null", "[]", "bad JSON", JSON.stringify(serialized.node), JSON.stringify(direction),
      JSON.stringify({ ...candidate, extra: true }), JSON.stringify({ ...candidate, execution: { status: "succeeded" } })]) {
      await expect(requestInvocationSearchTree(invocation, { ...serialized, node })).rejects.toThrow();
    }
    expect((await store.snapshot()).revision).toBe(initial.revision);
    const saved = await requestInvocationSearchTree(invocation, serialized) as SearchTreeSnapshot;
    expect(saved).toMatchObject({ nodeId: "cache", operation: "put", requestId: "one" });
    expect(saved).not.toHaveProperty("tree");
    expect((await store.snapshot()).tree.nodes).toMatchObject([{ ...direction, kind: "node" }, { ...candidate, kind: "node" }]);
    expect(await requestInvocationSearchTree(invocation, request)).toEqual(saved);
    await expect(requestInvocationSearchTree(invocation, { ...serialized, requestId: "stale" })).rejects.toMatchObject({ status: 409 });
    await expect(requestInvocationSearchTree(invocation, { ...serialized, node: JSON.stringify({ ...candidate, name: "changed" }) })).rejects.toThrow("reused");
    expect((await store.snapshot()).revision).toBe(saved.revision);
  });
  it("ST-06 reconciles a lost save response without a second commit and exposes failed saves", async () => {
    const { store, inputs, project } = await fixture();
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    const real = new ExecFileGitCommandRunner();
    const lost = new SearchTreeStore("project", project, false, { async run(input) {
      const result = await real.run(input);
      if (input.args[0] === "update-ref" && input.args[1] === "--stdin") throw new Error("response lost");
      return result;
    } });
    const request = put(candidate, initial.revision, "lost-response");
    const saved = await lost.request(agent, request) as SearchTreeSnapshot;
    expect((await lost.request(agent, request) as SearchTreeSnapshot).revision).toBe(saved.revision);
    const failed = new SearchTreeStore("project", project, false, { async run(input) {
      if (input.args[0] === "update-ref" && input.args[1] === "--stdin") throw new Error("storage unavailable");
      return real.run(input);
    } });
    await expect(failed.request(user, put({ ...candidate, name: "changed" }, saved.revision, "failed"))).rejects.toThrow("not confirmed");
    expect((await store.snapshot()).revision).toBe(saved.revision);
  });
  it("ST-02/03 validates empty roots and nested directions without score or business commit", async () => {
    const { store, inputs } = await fixture();
    const initial = await store.initialize({ root: { name: "起点" }, directions: [] }, inputs);
    expect(initial.tree.nodes).toEqual([]);
    expect(execFileSync("git", ["--git-dir", store.repositoryPath, "show-ref", "--heads"], { encoding: "utf8" })).not.toContain("refs/heads/main");
    const next = await store.request(user, put(direction, initial.revision, "direction")) as SearchTreeSnapshot;
    const nested = { ...direction, id: "latency", name: "推理延迟", parentId: "speed" };
    const latest = await store.request(user, put(nested, next.revision, "nested")) as SearchTreeSnapshot;
    await expect(store.request(user, put({ ...direction, parentId: "latency" }, latest.revision, "cycle"))).rejects.toThrow("cycle");
    await expect(store.request(user, put({ ...direction, parentId: "missing" }, latest.revision, "missing"))).rejects.toThrow("does not exist");
    expect((await store.snapshot()).revision).toBe(latest.revision);
  });
  it("ST-04 attributes candidates, rejects fake results, restricts directions, and preserves deletion history", async () => {
    const { store, inputs } = await fixture();
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    await expect(store.request(agent, put({ ...direction, name: "changed" }, initial.revision, "direction"))).rejects.toThrow("Only the user");
    await expect(store.request(agent, put({ ...candidate, execution: { status: "succeeded" } }, initial.revision, "fake"))).rejects.toThrow("evidence");
    const saved = await store.request(agent, put(candidate, initial.revision, "proposal")) as SearchTreeSnapshot;
    expect(saved.tree.update.actor).toEqual(agent);
    await expect(store.request(user, { operation: "delete", requestId: "bad-delete", expectedRevision: saved.revision, nodeId: "speed" })).rejects.toThrow("child nodes");
    await expect(store.request(agent, { operation: "delete", requestId: "delete", expectedRevision: saved.revision, nodeId: "cache" })).rejects.toMatchObject({ status: 403 });
    const deleted = await store.request(user, { operation: "delete", requestId: "delete", expectedRevision: saved.revision, nodeId: "cache" }) as SearchTreeSnapshot;
    expect(deleted.tree.nodes).toEqual(initial.tree.nodes);
    expect(await store.request(user, { operation: "node", revision: saved.revision, nodeId: "cache" })).toMatchObject({ node: { ...candidate, kind: "node" } });
    expect(await store.request(user, { operation: "history" })).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ requestId: "proposal" })]) });
  });
  it("ST-05 keeps business worktrees clean and retains actual version objects atomically", async () => {
    const { store, inputs, project } = await fixture(true);
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    const runner = new ExecFileGitCommandRunner();
    const tree = execFileSync("git", ["--git-dir", store.repositoryPath, "mktree"], { input: "", encoding: "utf8" }).trim();
    const commit = (await runner.run({ cwd: store.repositoryPath, args: ["commit-tree", tree], stdin: "Business baseline\n",
      environment: { GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@localhost", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@localhost" } })).stdout.trim();
    await runner.run({ cwd: store.repositoryPath, args: ["update-ref", "refs/heads/main", commit] });
    const workspace = path.join(project, "business");
    execFileSync("git", ["--git-dir", store.repositoryPath, "worktree", "add", workspace, "main"]);
    await fs.writeFile(path.join(workspace, "uncommitted.txt"), "owned by the Agent");
    const before = execFileSync("git", ["-C", workspace, "status", "--porcelain"], { encoding: "utf8" });
    const saved = await store.request(agent, put({ ...candidate, version: { status: "committed", commit } }, initial.revision, "version")) as SearchTreeSnapshot;
    expect(execFileSync("git", ["-C", workspace, "status", "--porcelain"], { encoding: "utf8" })).toBe(before);
    expect(execFileSync("git", ["--git-dir", store.repositoryPath, "rev-parse", "main"], { encoding: "utf8" }).trim()).toBe(commit);
    expect(execFileSync("git", ["--git-dir", store.repositoryPath, "rev-parse", `refs/scienceevolve/search-tree/versions/${commit}`], { encoding: "utf8" }).trim()).toBe(commit);
    await expect(store.request(agent, put({ ...candidate, id: "bad-version", version: { status: "committed", commit: initial.revision } }, saved.revision, "metadata"))).rejects.toThrow("metadata");
  });
  it("ST-06 fences concurrent writers, replays the original request and recovers after restart", async () => {
    const { store, inputs, project } = await fixture();
    const initial = await store.initialize({ root: { name: "Root" }, directions: [direction] }, inputs);
    const request = put(candidate, initial.revision, "write");
    const results = await Promise.allSettled([store.request(agent, request), store.request(agent, put({ ...candidate, id: "other" }, initial.revision, "other"))]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const winner = results[0].status === "fulfilled" ? request : put({ ...candidate, id: "other" }, initial.revision, "other");
    const restarted = new SearchTreeStore("project", project, false);
    const latest = await restarted.snapshot();
    expect((await restarted.request(agent, winner) as SearchTreeSnapshot).revision).toBe(latest.revision);
    await expect(restarted.request(agent, { ...winner, node: { ...winner.node, name: "changed" } })).rejects.toThrow("reused");
  });
  it("ST-07 keeps immutable original inputs and query operations never commit", async () => {
    const { store, inputs } = await fixture();
    const original = Buffer.alloc(24 * 1024, 0xff);
    await fs.writeFile(path.join(inputs, "seed.bin"), original);
    const saved = await store.initialize({ root: { name: "Input", inputFiles: ["seed.bin"] }, directions: [direction] }, inputs);
    await fs.writeFile(path.join(inputs, "seed.bin"), "changed by task");
    expect(await store.request(user, { operation: "input", path: "seed.bin" })).toMatchObject({ content: original.toString("base64") });
    await store.request(user, { operation: "overview" });
    await store.request(user, { operation: "subtree", nodeId: "root" });
    expect((await store.snapshot()).revision).toBe(saved.revision);
  });
  it("reads and updates committed trees larger than the Git diagnostic preview", async () => {
    const { store, inputs } = await fixture();
    const directions = ["first", "second"].map(id => ({ ...direction, id, description: "研究方向".repeat(2400) }));
    const saved = await store.initialize({ root: { name: "Root" }, directions }, inputs);
    expect(await store.request(agent, { operation: "overview" })).toMatchObject({ revision: saved.revision,
      nodes: directions.map(({ id }) => ({ id })) });
    const request = put({ ...candidate, parentId: "first" }, saved.revision, "add-candidate");
    const updated = await store.request(agent, request) as SearchTreeSnapshot;
    expect(updated.tree.nodes).toMatchObject([...saved.tree.nodes, { ...request.node, kind: "node" }]);
    expect(await store.request(agent, request)).toEqual(updated);
    expect(await store.snapshot(saved.revision)).toEqual(saved);
  });
  it("ST-03/08 rejects malformed initial plans and only offers role-appropriate operations", () => {
    expect(() => searchTreeConfigSchema.parse({ root: { name: "Root" }, directions: [{ ...direction, parentId: "speed" }] })).toThrow("cycle");
    const names = (main = false) => (searchTreeTools(main)[0].inputSchema as { properties: { operation: { enum: string[] } } }).properties.operation.enum;
    expect(names()).toEqual(["overview", "node", "subtree", "history", "input", "put", "claim", "record", "annotate", "release"]);
    expect(names(true)).toEqual([...names(), "prune", "restore", "move", "reassign"]);
    const operations = (role?: "scoped-leader" | "scoped-main") => {
      const context = { kind: "main", agent: "main", candidates: [], decisionBy: "main", canComplete: false,
        searchTree: true, ...(role && { collaboration: { role, memberNodeIds: [], routeCandidates: [],
          failedArrivalRequestIds: [], allowReconfiguration: false } }) } as unknown as CapabilityContext;
      return (toolsFor(context).find(tool => tool.name === "search_tree")!.inputSchema as
        { properties: { operation: { enum: string[] } } }).properties.operation.enum;
    };
    expect(operations()).toEqual(names(true));
    expect(operations("scoped-main")).toEqual(names(true));
    expect(operations("scoped-leader")).toEqual(names(false));
    expect(searchTreeTools()[0]).toMatchObject({ name: "search_tree", inputSchema: { type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 100 }, node: { type: "object" } } } });
  });
});
