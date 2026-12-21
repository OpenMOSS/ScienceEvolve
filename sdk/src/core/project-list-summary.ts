import { withWorkflowMilestones } from "./workflow-milestones.js";
import type { ProjectView } from "./types.js";
import { currentProjectModelFailure } from "./internal/shared/project-balance.js";

/** Upgrade both live views and retained ACS snapshots without rewriting the checkpoint or incident history. */
export function publicProjectInterruption<T extends Omit<ProjectView, "collaboration">>(
  snapshot: T
): T & Pick<ProjectView, "interruptionReason"> {
  const view = withWorkflowMilestones(snapshot);
  const failure = currentProjectModelFailure(view);
  if (!failure) return view.interruptionReason ? { ...view, interruptionReason: undefined } : view;
  const waiting = { kind: failure.kind, errorCode: failure.code, reason: failure.reason };
  return { ...view, interruptionReason: failure.code, lastError: failure.message,
    ...(view.runtime ? { runtime: { ...view.runtime, waiting } } : {}),
    overallProgress: { ...view.overallProgress, label: failure.message } };
}

/** Display facts for cards and the repository library; details stay on GET /:id. */
export function projectListSummary(view: Omit<ProjectView, "collaboration"> & { collaboration?: { stateRevision?: number } }) {
  const project = publicProjectInterruption(view);
  const usage = project.tokenUsage;
  return {
    id: project.id, title: project.title, requirement: project.requirement,
    status: project.status, phase: project.phase, cycle: project.cycle, turn: project.turn,
    ...(project.interruptionReason ? { interruptionReason: project.interruptionReason } : {}),
    createdAt: project.createdAt, updatedAt: project.updatedAt, archivedAt: project.archivedAt,
    currentAgent: project.currentAgent, queuedAgent: project.queuedAgent,
    activeInvocationId: project.activeInvocationId, runtime: project.runtime,
    collaboration: project.collaboration?.stateRevision === undefined ? undefined : { stateRevision: project.collaboration.stateRevision },
    queueDepth: project.queueDepth, queuePosition: project.queuePosition,
    workflowRevision: project.workflowRevision, overallProgress: project.overallProgress, agentProgress: project.agentProgress,
    orchestration: project.orchestration, userIntervention: project.userIntervention,
    git: project.git, pullRequests: project.pullRequests,
    tokenUsage: usage ? {
      inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
      invocations: usage.invocations, byAgent: {}
    } : undefined
  };
}

export type ProjectListItem = ReturnType<typeof projectListSummary>;
