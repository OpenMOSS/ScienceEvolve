import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentNativeSessionBinding } from "../../src/core/collaboration-state/contracts.js";
import type { SessionRef } from "../../src/core/harness-runtime/contracts.js";
import type { ResidentProcessLease } from "../../src/core/harness-runtime/resident-lease.js";
import type { AgentRunRequest, MemberExecution, ProjectState } from "../../src/core/types.js";
import { createResidentRecoveryProofSeed } from "../../src/core/recovery-proof.js";
import { prepareUnstartedCodexSession } from "../../src/core/unstarted-codex-session.js";

const agent = "evidence-reviewer";
const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture(epoch = 2) {
  const projectPath = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "unstarted-codex-"));
  folders.push(projectPath);
  const projectId = "prj_" + randomUUID().replaceAll("-", "");
  const oldInvocation = "inv_" + randomUUID().replaceAll("-", "");
  const invocationId = "inv_" + randomUUID().replaceAll("-", "");
  const workspacePath = path.join(projectPath, "workspace");
  const runtime = path.join(projectPath, "runtime");
  const priorRuntime = path.join(runtime, oldInvocation);
  const home = path.join(runtime, "harness-agents", agent, "codex-home");
  const oldHome = path.join(priorRuntime, "codex-home");
  const markerPath = path.join(priorRuntime, "resident-process.json");
  for (const dir of [workspacePath, home, oldHome, path.join(runtime, invocationId)]) {
    await fs.mkdir(dir, { recursive: true });
  }
  const session: SessionRef = {
    schemaVersion: 1, harnessId: "codex", adapterVersion: "4", generation: 0,
    durable: true, nativeId: randomUUID(), createdAt: new Date().toISOString()
  };
  const state = {
    id: projectId, orchestration: { schemaVersion: 3 },
    agents: { [agent]: { harness: "codex", model: "nex", gatewaySnapshot: { id: "test" } } },
    agentSessions: { [agent]: structuredClone(session), main: { ...session, nativeId: randomUUID() } },
    agentSessionIds: { [agent]: session.nativeId, main: "retained-main" },
    agentSessionMeta: { [agent]: { generation: 0, contextSeq: 1, resumeFailureCount: 0 } }
  } as unknown as ProjectState;
  const execution: MemberExecution = {
    id: "exec-review", agentId: agent, taskId: "task-review", nodeRunId: "node-review",
    purpose: "delivery", status: "working", ownershipEpoch: epoch, worktreePath: workspacePath, invocationId
  };
  const context = {
    executionId: execution.id, taskId: execution.taskId, nodeRunId: execution.nodeRunId,
    role: "delivery" as const, ownershipEpoch: epoch, executionWorktree: workspacePath
  };
  const request: AgentRunRequest = {
    projectPath, workspacePath, runtimePath: path.join(runtime, invocationId), project: structuredClone(state),
    purpose: "workflow", kind: "worker", permission: "workspace", agent, invocationId, executionContext: context,
    inboxPath: path.join(projectPath, "messages", "review.md"), schemaPath: "", skillPaths: [], availableSkillPaths: [],
    sessionContinuity: "strict", resumeThreadId: session.nativeId
  };
  const binding: AgentNativeSessionBinding = {
    agentId: agent, projectId, invocationId: oldInvocation, runtimePath: priorRuntime, worktreePath: workspacePath,
    executionContext: { ...context, ownershipEpoch: 1 }, session: structuredClone(session)
  };
  const marker: ResidentProcessLease = {
    schemaVersion: 1, executionId: execution.id, role: "delivery", ownershipEpoch: 1,
    pid: 12345, bootId: "boot", startTicks: "123", physicalLeaseId: randomUUID(),
    harnessId: "codex", session: structuredClone(session), workspacePath, state: "stopped",
    // Pause / close can advance the control sequence even without a single task input.
    inputStarted: false, controlSeq: 2, acknowledgedControlSeq: 2, lastActivityAt: new Date().toISOString()
  };
  const writeMarker = () => fs.writeFile(markerPath, JSON.stringify(marker));
  await writeMarker();
  const stoppedFirstCodexBinding = vi.fn(async (): Promise<AgentNativeSessionBinding | undefined> => structuredClone(binding));
  const prepare = () => prepareUnstartedCodexSession(
    { stoppedFirstCodexBinding }, state, request, execution
  );
  async function history(root: string, archive: boolean, id = session.nativeId) {
    const dir = archive ? path.join(root, "archived_sessions") : path.join(root, "sessions", "2026", "12", "15");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `rollout-2026-12-15T12-00-00-${id}.jsonl`), "");
  }
  async function expectRetained() {
    const original = structuredClone({ state, request });
    await expect(prepare()).resolves.toBeUndefined();
    expect({ state, request }).toEqual(original);
  }
  return { state, execution, request, binding, marker, markerPath, writeMarker, home, oldHome, history,
    stoppedFirstCodexBinding, prepare, expectRetained };
}

describe("Codex reservation interrupted before its first native input", () => {
  it.each(["matching", "scope", "execution", "project", "node", "agent", "epoch", "session", "transcript"])(
    "requires the latest matching native stop observation after repeated failed starts (%s)", async mode => {
      const f = await fixture(9);
      const seed = createResidentRecoveryProofSeed({
        scope: mode === "scope" ? "group-leader" : "member",
        projectId: mode === "project" ? "another-project" : f.state.id,
        scopeId: mode === "execution" ? "another-execution" : f.execution.id,
        agentId: mode === "agent" ? "another-agent" : agent,
        sourceNodeRunId: mode === "node" ? "another-node" : f.execution.nodeRunId,
        stoppedEpoch: mode === "epoch" ? 7 : 8,
        oldSession: mode === "session" ? { ...f.binding.session, nativeId: randomUUID() } : f.binding.session,
        evidence: { residentProcessScanCleared: true }, observedAt: new Date().toISOString(),
        ...(mode === "transcript" ? { durableRehydrate: {
          transcript: "history", sourceDigest: createHash("sha256").update("history").digest("hex"),
          lastInputId: "prior-input", lastBusinessTurn: 1
        } } : {})
      });
      const original = structuredClone(f.request);
      const check = await prepareUnstartedCodexSession(f, f.state, f.request, f.execution, seed);
      if (mode === "matching") {
        expect(f.request.resumeThreadId).toBeUndefined();
        await expect(check!()).resolves.toBeUndefined();
      } else {
        expect(check).toBeUndefined();
        expect(f.request).toEqual(original);
      }
    }
  );

  it.each([["stopped", 2], ["crashed", 4]] as const)(
    "prepares a fresh request for a %s first reservation at epoch %i without deleting durable state", async (status, epoch) => {
      const f = await fixture(epoch);
      f.marker.state = status;
      await f.writeMarker();
      await f.history(f.home, false, randomUUID());
      const original = structuredClone(f.state);
      const revalidate = await f.prepare();
      expect(f.stoppedFirstCodexBinding).toHaveBeenCalledWith(f.state.id, f.execution.id, epoch, agent, f.request.invocationId);
      expect(revalidate).toBeTypeOf("function");
      expect(f.request.resumeThreadId).toBeUndefined();
      expect(f.request.project.agentSessions).toEqual({ main: original.agentSessions!.main });
      expect(f.request.project.agentSessionIds).toEqual({ main: original.agentSessionIds!.main });
      expect(f.request.project.agentSessionMeta).toEqual(original.agentSessionMeta);
      await expect(revalidate!()).resolves.toBeUndefined();
      expect(f.state).toEqual(original);
    }
  );

  it.each(["started", "legacy", "absent", "malformed", "active", "epoch", "workspace", "session", "scope"])(
    "retains the original thread when the marker is %s or mismatched", async mode => {
      const f = await fixture();
      if (mode === "started") f.marker.inputStarted = true;
      if (mode === "legacy") delete f.marker.inputStarted;
      if (mode === "active") f.marker.state = "waiting";
      if (mode === "epoch") f.marker.ownershipEpoch++;
      if (mode === "workspace") f.marker.workspacePath = f.home;
      if (mode === "session") f.marker.session.nativeId = randomUUID();
      if (mode === "scope") f.marker.executionId = "another-execution";
      if (mode === "absent") await fs.unlink(f.markerPath);
      else if (mode === "malformed") await fs.writeFile(f.markerPath, "{");
      else await f.writeMarker();
      await f.expectRetained();
    }
  );

  it.each(["not-first", "group", "node", "task", "worktree", "runtime", "legacy-id", "profile",
    "foreign-project", "other-agent", "other-epoch", "task-session", "other-harness", "resume-id"])(
    "does not replace an unproven or ineligible reservation (%s)", async mode => {
      const f = await fixture();
      if (mode === "not-first") f.stoppedFirstCodexBinding.mockResolvedValue(undefined);
      if (mode === "group") f.execution.groupRunId = "group";
      if (mode === "node") f.binding.executionContext.nodeRunId = "different";
      if (mode === "task") f.execution.taskId = "different";
      if (mode === "worktree") f.binding.worktreePath = f.home;
      if (mode === "runtime") f.binding.runtimePath = f.home;
      if (mode === "legacy-id") f.state.agentSessionIds![agent] = randomUUID();
      if (mode === "profile") delete f.state.agents[agent].gatewaySnapshot;
      if (mode === "foreign-project") f.binding.projectId = "another-project";
      if (mode === "other-agent") f.binding.agentId = "another-agent";
      if (mode === "other-epoch") Object.assign(f.binding.executionContext, { ownershipEpoch: 2 });
      if (mode === "task-session") f.request.taskSessionId = "retained-task";
      if (mode === "other-harness") f.state.agents[agent].harness = "pi";
      if (mode === "resume-id") f.request.resumeThreadId = randomUUID();
      await f.expectRetained();
    }
  );

  it.each([{ resumedAt: "2026-12-15T00:00:00Z" }, { generation: 1 }, { durable: false }])(
    "keeps a matching session that cannot be a first reservation (%o)", async changed => {
      const f = await fixture();
      for (const session of [f.state.agentSessions![agent], f.request.project.agentSessions![agent],
        f.binding.session, f.marker.session]) Object.assign(session, changed);
      await f.writeMarker();
      await f.expectRetained();
    }
  );

  it("does not mutate shared state even when the request initially shares the project's reference", async () => {
    const f = await fixture();
    f.request.project = f.state;
    const before = structuredClone(f.state);
    const revalidate = await f.prepare();
    expect(f.request.project).not.toBe(f.state);
    await expect(revalidate!()).resolves.toBeUndefined();
    expect(f.state).toEqual(before);
  });

  it("keeps strict resume when the session directory is a symbolic link", async () => {
    const f = await fixture();
    await fs.symlink(f.oldHome, path.join(f.home, "sessions"), "junction");
    await f.expectRetained();
  });

  it.each(["home", "oldHome"] as const)("never replaces active or archived native history in %s", async root => {
    for (const archive of [false, true]) {
      const f = await fixture();
      await f.history(f[root], archive);
      await f.expectRetained();
    }
  });

  it.each(["input", "session", "history", "binding"])("rejects publication if %s changes during native open", async mode => {
    const f = await fixture();
    const revalidate = await f.prepare();
    expect(revalidate).toBeTypeOf("function");
    if (mode === "input") {
      f.marker.inputStarted = true;
      await f.writeMarker();
    }
    if (mode === "session") f.state.agentSessions![agent].nativeId = randomUUID();
    if (mode === "history") await f.history(f.home, false);
    if (mode === "binding") f.stoppedFirstCodexBinding.mockResolvedValue(undefined);
    const before = structuredClone(f.state);
    await expect(revalidate!()).rejects.toThrow();
    expect(f.state).toEqual(before);
  });
});
