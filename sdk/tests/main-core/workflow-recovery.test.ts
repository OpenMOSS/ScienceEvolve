import { describe, expect, it } from "vitest";
import { beginWorkflowRecovery, canAutomaticallyRecoverWorkflow, checkpointWorkflowRecovery, hasUserWorkflowPause, recordWorkflowFailure } from "../../src/core/workflow-recovery.js";
import type { ProjectState } from "../../src/core/types.js";

function state(patch: Partial<ProjectState> = {}): ProjectState {
  return { status: "retrying", phase: "collaboration:recovering", lastError: "Local synchronization failed", ...patch } as ProjectState;
}

describe("durable workflow recovery", () => {
  it.each([["ECONNRESET", 5], ["GIT_COMMAND_FAILED", 2], ["UNCLASSIFIED_RUNTIME_FAILURE", 3]] as const)(
    "limits actual %s failures across restarts without charging polling or changing invocation IDs", (code, limit) => {
      let project = state({ activeNodeRunId: "original" });
      for (let index = 0; index < limit; index++) {
        project.activeInvocationId = `inv-${index}`;
        project.eventSeq = index * 10;
        expect(recordWorkflowFailure(project, code, undefined, index)).toBe(true);
        for (let n = 0; n < 4; n++) checkpointWorkflowRecovery(project, { now: index });
        project = JSON.parse(JSON.stringify(project));
        beginWorkflowRecovery(project);
      }
      expect(recordWorkflowFailure(project, code, undefined, 50)).toBe(false);
      project.activeNodeRunId = "next";
      expect(recordWorkflowFailure(project, code, undefined, 51)).toBe(true);
      expect(project.workflowRecovery?.failure?.consecutive).toBe(1);
      beginWorkflowRecovery(project, { renew: true });
      expect(project.workflowRecovery?.failure).toBeUndefined();
    });

  it("permits throttling to recover over time, but bounds a stuck operation even if codes change", () => {
    const project = state();
    for (let i = 0; i < 10; i++) expect(recordWorkflowFailure(project, "MODEL_RATE_LIMITED", 429, i * 60_000)).toBe(true);
    expect(recordWorkflowFailure(project, "MODEL_PROVIDER_FAILED", 503, 600_000)).toBe(false);
    expect(recordWorkflowFailure(project, "ECONNRESET", undefined, 600_001)).toBe(false);
  });

  it("joins repeated checkpoints and keeps retry time and round across restart", () => {
    const project = state();
    checkpointWorkflowRecovery(project, { now: 1_000 });
    const saved = structuredClone(project.workflowRecovery);
    checkpointWorkflowRecovery(project, { now: 1_500 });
    expect(project.workflowRecovery).toEqual(saved);
    expect(project.retryAt).toBe(new Date(2_000).toISOString());
    const restarted = JSON.parse(JSON.stringify(project)) as ProjectState;
    beginWorkflowRecovery(restarted);
    checkpointWorkflowRecovery(restarted, { now: 3_000 });
    expect(restarted.workflowRecovery).toMatchObject({ attempt: 2, pending: true });
    expect(restarted.retryAt).toBe(new Date(5_000).toISOString());
    for (let round = 0; round < 12; round++) {
      beginWorkflowRecovery(restarted);
      checkpointWorkflowRecovery(restarted, { now: 100_000 * (round + 1) });
    }
    expect(Date.parse(restarted.retryAt!) - 1_200_000).toBe(60_000);
    expect(restarted.status).toBe("retrying");
  });

  it.each(["collaboration:paused", "main-recovery-required", "harness-recovery-required", "user-intervention-required"])(
    "recovers a legacy technical wait without treating it as user Pause (%s)", phase => {
      const project = state({ status: "paused", phase });
      expect(hasUserWorkflowPause(project)).toBe(false);
      expect(canAutomaticallyRecoverWorkflow(project)).toBe(true);
    });

  it.each([
    { status: "paused", phase: "paused" },
    { status: "pausing", phase: "pausing:after:main" },
    { status: "paused", phase: "collaboration:user-paused" },
    { status: "paused", phase: "collaboration:user-cancelled" },
    { status: "retrying", pauseRequest: { requestedAt: "2026-10-15T00:00:00.000Z" } },
    { status: "cancelled" }, { status: "cancelling" }, { status: "completed" }, { archivedAt: "2026-10-15" }
  ] as Partial<ProjectState>[])("never resumes user intent or terminal history: %j", patch => {
    const project = state(patch);
    expect(canAutomaticallyRecoverWorkflow(project)).toBe(false);
    expect(checkpointWorkflowRecovery(project)).toBe(false);
    expect(project.workflowRecovery).toBeUndefined();
  });

  it("explicit Resume opens another repair round without discarding the previous audit", () => {
    const project = state();
    beginWorkflowRecovery(project, { renew: true });
    expect(project.workflowRecovery).toMatchObject({ attempt: 1, pending: false });
    checkpointWorkflowRecovery(project, { now: 10_000 });
    expect(project.workflowRecovery).toMatchObject({ attempt: 2, pending: true });
    beginWorkflowRecovery(project, { renew: true });
    expect(project.workflowRecovery).toMatchObject({ attempt: 2, pending: false });
  });
});
