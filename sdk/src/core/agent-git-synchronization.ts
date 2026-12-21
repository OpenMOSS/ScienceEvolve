import type { AgentGitDeliveryStatus } from "./agent-git-delivery.js";
import type { AgentGitFacts } from "./agent-git-tools.js";
import type { GitHubRepositoryFact } from "./collaboration-git/contracts.js";
import { GitOwnershipStaleError } from "./collaboration-git/errors.js";
import type { CollaborationGitFacade } from "./collaboration-git/facade.js";
import { mergedPullSynchronizationOperationId } from "./collaboration-git/operation.js";
import type { ScopedExecutionRecord } from "./collaboration-state/contracts.js";
import type { CollaborationStateStore } from "./collaboration-state/database-worker.js";
import { supervisionError } from "./task-supervision.js";

/** Only for the active delivery supervisor. A query of the journal or a UI
 * read must never fetch Git objects or change a checkout. */
export class ScopedMergeRecovery {
  // A failed sync must stay visible to the original Agent. Repeated inspections
  // of the same turn must not keep fetching the same failed merge.
  private readonly failures = new WeakMap<ScopedExecutionRecord, { operationId: string; reason: string }>();

  async missingActions(input: {
    execution: ScopedExecutionRecord; repository: GitHubRepositoryFact; signal?: AbortSignal;
    database: Pick<CollaborationStateStore, "scopedAgentRecordedDeliveryPull" | "scopedMergedSynchronization">;
    git: Partial<Pick<CollaborationGitFacade, "reconcileMergedPullRequest">>;
    facts?: AgentGitFacts;
    inspect(): Promise<AgentGitDeliveryStatus>;
  }): Promise<string[]> {
    const { execution, database, git, facts, signal } = input;
    const { id: executionId, projectId, ownershipEpoch } = execution;
    const { missingActions, unresolvedOperations, headSha } = await input.inspect();
    if (!git.reconcileMergedPullRequest || !headSha || !execution.executionBranch ||
      !missingActions.includes("github_merge_pr") ||
      unresolvedOperations.some(op => op.localStage !== "synchronization_pending")) return missingActions;

    const pull = await database.scopedAgentRecordedDeliveryPull(projectId, executionId, ownershipEpoch, headSha,
      { requireUniqueProvider: true });
    if (pull?.status !== "merged" || !pull.mergeCommitSha || pull.ownerExecutionId !== executionId ||
      pull.head !== execution.executionBranch || pull.headSha !== headSha ||
      (facts?.pullRequest && facts.pullRequest.providerNumber !== pull.providerNumber)) return missingActions;
    const identity = { projectId, executionId, ownershipEpoch, providerNumber: pull.providerNumber,
      expectedHead: headSha, expectedBase: pull.base, expectedMergeCommitSha: pull.mergeCommitSha };
    const operationId = mergedPullSynchronizationOperationId(executionId, ownershipEpoch, headSha, pull.base, pull.mergeCommitSha);
    if (await database.scopedMergedSynchronization(identity)) return (await input.inspect()).missingActions;
    const prior = this.failures.get(execution);
    if (prior?.operationId === operationId) return [...missingActions, prior.reason];
    signal?.throwIfAborted();
    let merged;
    let failure = "Missing durable synchronization proof";
    try {
      // The facade rechecks ownership, the exact merged provider PR and target
      // ancestry. It has no authority here to push, create or merge a PR.
      merged = await git.reconcileMergedPullRequest({ ...identity, operationId, repository: input.repository,
        execution: { ...execution, purpose: "delivery" }, signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitOwnershipStaleError) throw error;
      failure = supervisionError(error);
    }
    // The response may be lost after the exact synchronization was stored.
    const proof = await database.scopedMergedSynchronization(identity);
    if (proof?.operationId !== operationId) {
      const reason = `PR #${pull.providerNumber} is merged. Local synchronization failed: ${failure}. Preserve the original PR and inspect this failure before continuing.`;
      this.failures.set(execution, { operationId, reason });
      return [...missingActions, reason];
    }
    if (facts && merged) {
      facts.pullRequest = merged;
      facts.merged = { ...merged, localSynchronization: proof };
    }
    return (await input.inspect()).missingActions;
  }
}
