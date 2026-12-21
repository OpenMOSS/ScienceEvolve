import type { ProjectState } from "./types.js";
import { redactTrace } from "./utils.js";

export type WorkflowFaultKind = "network" | "provider" | "throttled" | "git" | "unknown";
export interface WorkflowFailureBudget {
  kind: WorkflowFaultKind;
  code: string;
  progress: string;
  consecutive: number;
  startedAt: number;
}

// These are *additional* retries. User input, an occupied slot, and polling a
// running job are not failed attempts. A new native PID is not progress.
const retries = { network: 5, provider: 5, throttled: Infinity, git: 2, unknown: 3 };
const noProgressTimeout = 10 * 60_000;

function faultKind(code: string, httpStatus?: unknown): WorkflowFaultKind {
  if (code === "MODEL_RATE_LIMITED" || httpStatus === 429 || httpStatus === 503) return "throttled";
  if (code === "MODEL_PROVIDER_FAILED") return "provider";
  if (/^(?:E(?:CONN|PIPE|TIMEDOUT|AI_AGAIN|HOSTUNREACH|NETUNREACH)|INVOCATION_TIMED_OUT|PROTOCOL_ROUTE_FAILED|GITHUB_PROVIDER_FAILED)/.test(code)) return "network";
  if (/^GIT(?:HUB)?_/.test(code)) return "git";
  return "unknown";
}

/** Shared by a single resident turn and durable scheduler operations. Reject
 * a wait that would already exceed the no-progress deadline. */
export function nextWorkflowFailureBudget(previous: WorkflowFailureBudget | undefined, input: {
  code: string; httpStatus?: unknown; progress: string; now: number; delayMs?: number;
}): WorkflowFailureBudget | undefined {
  const { code, httpStatus, progress, now, delayMs = 0 } = input;
  const kind = faultKind(code, httpStatus);
  const prior = previous?.progress === progress ? previous : undefined;
  const failure = { code, kind, progress, startedAt: prior?.startedAt ?? now,
    consecutive: (prior?.kind === kind ? prior.consecutive : 0) + 1 };
  if (failure.consecutive > retries[kind] || now + delayMs - failure.startedAt >= noProgressTimeout) return undefined;
  return failure;
}

/** Called only by the owner of a failed operation, once per real attempt.
 * Never use an invocation ID, error text, epoch or event sequence here: they
 * change even while the exact same operation is failing. */
export function recordWorkflowFailure(state: ProjectState, code: string, httpStatus?: unknown, now = Date.now(),
  scoped?: { operation: string; progress: string }): boolean {
  const progress = scoped?.progress ?? JSON.stringify([state.workflowRevision, state.completionGeneration, state.activeNodeRunId,
    state.scopedAgentReports?.length, state.scopedAgentMerges?.length,
    state.workflowGates?.filter(gate => gate.status === "delivered").length]);
  const previous = scoped ? state.workflowRecovery?.scopedFailures?.[scoped.operation] : state.workflowRecovery?.failure;
  const failure = nextWorkflowFailureBudget(previous, { code, httpStatus, progress, now });
  if (!failure) return false;
  const timestamp = new Date(now).toISOString();
  state.workflowRecovery ??= { attempt: 0, pending: false, phase: state.phase, reason: "",
    startedAt: timestamp, nextRetryAt: timestamp };
  if (scoped) (state.workflowRecovery.scopedFailures ??= {})[scoped.operation] = failure;
  else state.workflowRecovery.failure = failure;
  return true;
}

/** A runtime failure never withdraws the user's authorization to run. Only
 * the explicit Pause/Stop lifecycle may do that. Legacy user pauses retain
 * their meaning even before pauseRequest was introduced. */
export function hasUserWorkflowPause(state: Pick<ProjectState, "status" | "phase" | "pauseRequest">): boolean {
  return Boolean(state.pauseRequest) ||
    (["paused", "pausing"].includes(state.status) && (
      state.phase === "paused" || state.phase.startsWith("pausing:") ||
      state.phase.startsWith("collaboration:user-paus") ||
      state.phase === "collaboration:user-cancelled"
    ));
}

export function canAutomaticallyRecoverWorkflow(state: ProjectState): boolean {
  return !state.archivedAt && !hasUserWorkflowPause(state) &&
    !["completed", "cancelled", "cancelling", "interrupting", "interrupted"].includes(state.status);
}

export function workflowRecoveryDelayMs(attempt: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.min(6, Math.max(0, attempt - 1)));
}

/** Called at a durable scheduler boundary. Repeated checkpoint writes join
 * the same pending retry; they neither spend a new attempt nor postpone it.
 * Counters describe recovery rounds, never a permission or lifetime budget. */
export function checkpointWorkflowRecovery(state: ProjectState, options: {
  now?: number; delayMs?: (attempt: number) => number;
} = {}): boolean {
  if (state.status !== "retrying" || !canAutomaticallyRecoverWorkflow(state)) return false;
  const now = options.now ?? Date.now();
  const previous = state.workflowRecovery;
  const attempt = previous?.pending ? previous.attempt : Math.min(Number.MAX_SAFE_INTEGER,
    Math.max(0, previous?.attempt ?? 0) + 1);
  const requested = state.retryAt ? Date.parse(state.retryAt) : NaN;
  const nextRetryAt = previous?.pending ? previous.nextRetryAt : new Date(
    Number.isFinite(requested) && requested > now ? requested
      : now + Math.max(1, (options.delayMs ?? workflowRecoveryDelayMs)(attempt))
  ).toISOString();
  state.workflowRecovery = { attempt, pending: true, nextRetryAt,
    startedAt: previous?.startedAt ?? new Date(now).toISOString(),
    ...(previous?.failure ? { failure: previous.failure } : {}),
    ...(previous?.scopedFailures ? { scopedFailures: previous.scopedFailures } : {}),
    phase: state.phase, reason: redactTrace(state.lastError ?? (
      state.userIntervention?.status === "pending" ? "等待用户补充信息；其余可执行分支继续运行" : "正在恢复未完成的 Workflow 步骤"
    )).slice(0, 4_000) };
  state.retryAt = nextRetryAt;
  return true;
}

/** Consume scheduling intent before a retry. The attempt counter and original
 * checkpoint remain durable until actual progress succeeds. */
export function beginWorkflowRecovery(state: ProjectState, options: { renew?: boolean } = {}): void {
  if (options.renew) {
    const now = new Date().toISOString();
    const previous = state.workflowRecovery;
    state.workflowRecovery = { attempt: Math.min(Number.MAX_SAFE_INTEGER,
      Math.max(0, previous?.attempt ?? 0) + (previous?.pending ? 0 : 1)), pending: false,
      startedAt: previous?.startedAt ?? now, nextRetryAt: now,
      phase: state.phase, reason: previous?.reason ?? "用户继续原 Workflow" };
  }
  if (state.workflowRecovery) state.workflowRecovery.pending = false;
  state.retryAt = undefined;
}

export function finishWorkflowRecovery(state: ProjectState): void {
  state.workflowRecovery = undefined;
  state.retryAt = undefined;
}
