import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AsyncCollaborationStateStore } from "./collaboration-state/database-worker.js";
import { safeName } from "./harness-runtime/adapters/adapter-utils.js";
import { readResidentMarker } from "./harness-runtime/resident-lease.js";
import { assertResidentRecoveryProofSeed } from "./recovery-proof.js";
import type { AgentRunRequest, MemberExecution, ProjectState, ResidentRecoveryProofSeed } from "./types.js";

// Codex can reserve a thread ID before it creates a rollout. An absent
// rollout alone never authorizes discarding a session.
async function hasHistory(directory: string, id: string): Promise<boolean> {
  let info;
  try { info = await fs.lstat(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!info.isDirectory() || await fs.realpath(directory) !== directory) return true;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name.includes(id)) return true;
    if (entry.isDirectory() && await hasHistory(path.join(directory, entry.name), id)) return true;
  }
  return false;
}

/** Prepare a fresh launch on the request copy only. Recheck before publishing
 * its native identity. The original binding remains in the event log. */
export async function prepareUnstartedCodexSession(
  db: Pick<AsyncCollaborationStateStore, "stoppedFirstCodexBinding">,
  state: ProjectState, request: AgentRunRequest, execution: MemberExecution,
  recoverySeed?: ResidentRecoveryProofSeed
): Promise<(() => Promise<void>) | undefined> {
  const agent = request.agent, ctx = request.executionContext, old = state.agentSessions?.[agent];
  if (state.orchestration.schemaVersion !== 3 || agent === "main" || state.agents[agent]?.harness !== "codex" ||
    !state.agents[agent]?.gatewaySnapshot || request.taskSessionId || !old?.durable || old.harnessId !== "codex" ||
    old.resumedAt || old.generation !== 0 || !old.nativeId || execution.agentId !== agent || execution.groupRunId ||
    execution.ownershipEpoch < 2 || ctx?.role !== "delivery" || ctx.groupRunId ||
    ctx.executionId !== execution.id || ctx.ownershipEpoch !== execution.ownershipEpoch ||
    ctx.taskId !== execution.taskId || ctx.nodeRunId !== execution.nodeRunId ||
    request.workspacePath !== execution.worktreePath || ctx.executionWorktree !== request.workspacePath ||
    request.project.id !== state.id || request.invocationId !== execution.invocationId ||
    (request.resumeThreadId && request.resumeThreadId !== old.nativeId) ||
    request.project.agentSessionIds?.[agent] !== old.nativeId ||
    !isDeepStrictEqual(request.project.agentSessions?.[agent], old)) return;

  // The launcher records a stop even when Codex only reserved the thread.
  // Keep that proof for the first turn, but never substitute a thread for a
  // different owner or for a recovery carrying a transcript.
  if (recoverySeed) {
    const seed = assertResidentRecoveryProofSeed(recoverySeed);
    if (seed.durableRehydrate || seed.projectId !== state.id || seed.scope !== "member" ||
      seed.scopeId !== execution.id || seed.sourceNodeRunId !== execution.nodeRunId ||
      seed.agentId !== agent || seed.stoppedEpoch !== execution.ownershipEpoch - 1 ||
      !isDeepStrictEqual(seed.oldSession, old)) return;
  }
  const expected = structuredClone(old);
  const verify = async () => {
    if (state.agentSessionIds?.[agent] !== expected.nativeId || !isDeepStrictEqual(state.agentSessions?.[agent], expected)) return false;
    const binding = await db.stoppedFirstCodexBinding(state.id, execution.id, execution.ownershipEpoch, agent, request.invocationId);
    const previous = binding?.executionContext;
    if (!binding || binding.projectId !== state.id || binding.agentId !== agent || previous?.role !== "delivery" ||
      previous.groupRunId || previous.executionId !== execution.id || previous.ownershipEpoch !== 1 ||
      previous.nodeRunId !== ctx.nodeRunId || previous.taskId !== ctx.taskId ||
      binding.invocationId === request.invocationId || !/^inv_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(binding.invocationId) ||
      binding.runtimePath !== path.join(request.projectPath, "runtime", binding.invocationId) ||
      binding.worktreePath !== request.workspacePath || previous.executionWorktree !== request.workspacePath ||
      !isDeepStrictEqual(binding.session, expected)) return false;
    try {
      if (await fs.realpath(binding.runtimePath) !== binding.runtimePath) return false;
      const marker = await readResidentMarker(binding.runtimePath);
      if (!marker || marker.inputStarted !== false || !["stopped", "crashed"].includes(marker.state) ||
        marker.ownershipEpoch !== previous.ownershipEpoch || marker.executionId !== execution.id ||
        marker.role !== previous.role || marker.harnessId !== "codex" || marker.workspacePath !== request.workspacePath ||
        !isDeepStrictEqual(marker.session, expected)) return false;
      const home = path.join(request.projectPath, "runtime", "harness-agents", safeName(agent), "codex-home");
      for (const base of [home, path.join(binding.runtimePath, "codex-home")]) {
        for (const directory of ["sessions", "archived_sessions"]) {
          if (await hasHistory(path.join(base, directory), expected.nativeId)) return false;
        }
      }
      return true;
    } catch {
      // Missing proof or unreadable storage keeps strict native resume in force.
      return false;
    }
  };
  if (!await verify()) return;
  request.project = { ...request.project, agentSessions: { ...request.project.agentSessions },
    agentSessionIds: { ...request.project.agentSessionIds } };
  delete request.project.agentSessions![agent];
  delete request.project.agentSessionIds![agent];
  delete request.resumeThreadId;
  return async () => {
    if (!await verify()) throw new Error("Unstarted Codex reservation changed before native publication");
  };
}
