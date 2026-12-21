import { describe, expect, it, vi } from "vitest";
import { CollaborationRuntimeCoordinator } from "../../src/core/collaboration-runtime.js";
import { ProjectStorage } from "../../src/core/storage.js";
import { EventHub } from "../../src/core/event-hub.js";
import type { ScopedRuntimeIssue } from "../../src/core/scoped-workflow-runtime.js";
import type { ProjectState } from "../../src/core/types.js";
import { beginWorkflowRecovery, checkpointWorkflowRecovery } from "../../src/core/workflow-recovery.js";
import { HarnessRuntimeError } from "../../src/core/harness-runtime/errors.js";

// Exercise the coordinator boundary independently of the full native Worker.
// The scoped runtime, event reader and projection sink are the only doubles.
function fixture() {
  const group = { id: "group", status: "running" };
  const state = { id: "p", status: "running", phase: "collaboration:scoped-failure",
    retryAt: new Date().toISOString(), workflowRecovery: { pending: true, attempt: 4 } } as ProjectState;
  const projection = {
    scopedGroupRuns: [group],
    scopedArrivals: ["a106", "a108"].map(requestId => ({ requestId, groupRunId: group.id, status: "skipped" })),
    scopedExecutions: [{ id: "e106", groupRunId: group.id, arrivalRequestId: "a106", status: "stopped" }]
  };
  const history = [{
    scope: "scheduler", operation: "scoped.runtime:group:group", status: "failed", attemptId: "old",
    redactedMessage: "Gate verify has no original checking input from a106",
    metadata: { rootGroupRunId: group.id, groupRunId: group.id } as Record<string, string>
  }];
  const receipts = new Map<string, string>();
  const database = {
    projectState: async () => projection, failureAttempts: async () => history,
    scopedApplicationRecoveryBlocker: async () => undefined,
    eventByRequestId: async (_: string, key: string) => {
      const id = key.replace(/^scoped-skip-continuation:/, "");
      if (receipts.has(id)) return { type: "scoped.skipped.continuation.accepted",
        payload: { groupRunId: receipts.get(id), arrivalRequestId: id } };
    }
  };
  const accepted = vi.fn(), failed = vi.fn();
  const coordinator = new CollaborationRuntimeCoordinator({ storage: new ProjectStorage(".", new EventHub()) });
  Object.assign(coordinator, { database: () => database, appendSuccessfulAttempt: accepted, appendFailureAttempt: failed,
    publishProjection: vi.fn(), saveState: vi.fn() });
  const advance = (issue: ScopedRuntimeIssue = { kind: "waiting_for_management", groupRunId: group.id, message: "waiting" },
    ...others: ScopedRuntimeIssue[]) =>
    (coordinator as unknown as { advanceScopedGroup(...args: unknown[]): Promise<void> })
      .advanceScopedGroup(state, group, new AbortController().signal, {
        advance: async () => ({ groupRun: group, status: "waiting", issues: [issue, ...others] })
      });
  return { state, history, receipts, accepted, failed, advance };
}

describe("scoped failure history and current scheduling", () => {
  const wait: ScopedRuntimeIssue = { kind: "waiting_for_pull", groupRunId: "group", arrivalRequestId: "sibling", message: "PR open" };
  const fault: ScopedRuntimeIssue = { kind: "failure", phase: "worker", groupRunId: "group",
    executionId: "e106", arrivalRequestId: "a106", message: "delivery failed" };
  const operation = "scoped.runtime:group:a106:worker";

  it("counts actual failed actions behind mixed waits across restarts, excluding polls and unrelated progress", async () => {
    const { state, advance } = fixture();
    const sibling = { ...fault, executionId: "e108", arrivalRequestId: "a108" };
    beginWorkflowRecovery(state, { renew: true });
    await advance(wait, fault, sibling);
    checkpointWorkflowRecovery(state);
    state.workflowRecovery = JSON.parse(JSON.stringify(state.workflowRecovery));
    beginWorkflowRecovery(state);
    await advance(wait, { ...fault, observed: true });
    expect(state.workflowRecovery?.scopedFailures?.[operation]?.consecutive).toBe(1);
    state.scopedAgentReports = [{ executionId: "e108" }] as ProjectState["scopedAgentReports"];
    await advance(fault, sibling, wait);
    expect(state.workflowRecovery?.scopedFailures?.[operation]?.consecutive).toBe(2);
    expect(state.workflowRecovery?.scopedFailures?.["scoped.runtime:group:a108:worker"]?.consecutive).toBe(1);
    await advance(wait, fault);
    await expect(advance(wait, fault)).rejects.toMatchObject({ code: "WORKFLOW_RETRY_LIMIT", originalCode: "SCOPED_RUNTIME_FAILURE" });
    beginWorkflowRecovery(state, { renew: true });
    expect(state.workflowRecovery?.scopedFailures).toBeUndefined();
  });

  it("keeps a permanent Git failure ahead of retained observations and sibling transport retries", async () => {
    const { state, advance, failed } = fixture();
    await advance(wait, { ...fault, gitFailure: { code: "GIT_INVALID_INPUT", retryable: false } },
      { ...fault, kind: "waiting_for_management", severity: "failure" },
      { ...fault, arrivalRequestId: "other", transientFailure: new HarnessRuntimeError("MODEL_PROVIDER_FAILED", "busy") });
    expect(failed).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledWith(state, expect.objectContaining({ operation,
      errorCode: "GIT_INVALID_INPUT", retryable: false }));
    expect(state).toMatchObject({ status: "interrupted", phase: "collaboration:repair-required", lastError: fault.message });
    expect(state.workflowRecovery).toBeUndefined();
    expect(state.retryAt).toBeUndefined();
  });

  it("honors a Leader's confirmed continuation in the same pump, even after a permanent Git error", async () => {
    const { state, history, receipts, accepted, advance } = fixture();
    const gitFailure = { code: "GIT_INVALID_INPUT", retryable: false } as const;
    Object.assign(history[0]!, { operation, errorCode: gitFailure.code, retryable: false, redactedMessage: fault.message,
      metadata: { rootGroupRunId: "group", groupRunId: "group", arrivalRequestId: "a106", executionId: "e106" } });
    receipts.set("a106", "group");
    await advance(wait, { ...fault, gitFailure });
    expect(accepted).toHaveBeenCalledWith(state, expect.objectContaining({
      operation, metadata: expect.objectContaining({ resolvedAttemptId: "old" })
    }));
    expect(state.phase).toBe("collaboration:scoped-waiting");
    expect(state.lastError).toBeUndefined();
  });

  it("keeps the provider transport path while accounting for an independent technical failure", async () => {
    const { state, advance } = fixture();
    const transientFailure = new HarnessRuntimeError("MODEL_PROVIDER_FAILED", "provider unavailable", {}, { retryable: true });
    await expect(advance(wait, fault, { ...fault, arrivalRequestId: "other", transientFailure })).rejects.toBe(transientFailure);
    expect(state.workflowRecovery?.scopedFailures?.[operation]?.consecutive).toBe(1);
    expect(Object.keys(state.workflowRecovery!.scopedFailures!)).toHaveLength(1);
  });

  it("uses the Git retry allowance independently of a simultaneous second operation", async () => {
    const { state, advance, failed } = fixture();
    const git = { ...fault, gitFailure: { code: "GIT_COMMAND_FAILED", retryable: true } } as const;
    await advance(wait, git, { ...fault, phase: "route" });
    await advance(git, wait);
    expect(failed).toHaveBeenCalledWith(state, expect.objectContaining({ operation,
      errorCode: "GIT_COMMAND_FAILED", retryable: true }));
    expect(state.workflowRecovery?.scopedFailures?.[operation]?.consecutive).toBe(2);
    await expect(advance(git, wait)).rejects.toMatchObject({ code: "WORKFLOW_RETRY_LIMIT", originalCode: "GIT_COMMAND_FAILED" });
  });

  it("keeps a legacy group failure in history until both skipped tasks have matching receipts", async () => {
    const { state, receipts, accepted, advance } = fixture();
    receipts.set("a106", "group");
    receipts.set("a108", "foreign");
    await advance();
    expect(accepted).not.toHaveBeenCalled();
    expect(state.phase).toBe("collaboration:scoped-waiting");
    expect(state.lastError).toBeUndefined();
    expect(state.workflowRecovery?.failure).toBeUndefined();
    receipts.set("a108", "group");
    await advance();
    expect(accepted).toHaveBeenCalledWith(state, expect.objectContaining({
      metadata: expect.objectContaining({ resolvedAttemptId: "old",
        recoveryEvidence: expect.objectContaining({ continuationAccepted: true, businessSuccess: false }) })
    }));
  });

  it("checks the execution owner for a precise error without waiting on unrelated siblings", async () => {
    const { receipts, history, accepted, advance } = fixture();
    history[0]!.operation = "scoped.runtime:group:a106";
    Object.assign(history[0]!.metadata, { arrivalRequestId: "a106", executionId: "foreign" });
    receipts.set("a106", "group");
    await advance();
    expect(accepted).not.toHaveBeenCalled();
    history[0]!.metadata.executionId = "e106";
    await advance();
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it("ends automatic scheduling on exhausted correction while retaining the original failure", async () => {
    const { advance, state, failed } = fixture();
    await advance({ kind: "failure", groupRunId: "group", arrivalRequestId: "a108",
      message: "Cannot create the selected continuation", skippedContinuationExhausted: true });
    expect(failed).toHaveBeenCalledWith(state, expect.objectContaining({
      errorCode: "SCOPED_CONTINUATION_EXHAUSTED", retryable: false, operation: "scoped.runtime:group:a108"
    }));
    expect(state).toMatchObject({ status: "interrupted", phase: "collaboration:repair-required",
      lastError: "Cannot create the selected continuation" });
    expect(state.workflowRecovery).toBeUndefined();
    expect(state.retryAt).toBeUndefined();
  });
});
