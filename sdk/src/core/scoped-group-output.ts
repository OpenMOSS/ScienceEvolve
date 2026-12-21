import { gateFeedback } from "./workflow-gate.js";
import type { AgentContextSources } from "./agent-context-index.js";
import type { WorkflowDirectMessage } from "./workflow-input.js";
import type { CredentialFreeProjectStateProjection, ScopedArrivalRecord } from "./collaboration-state/contracts.js";

/** sourceRunId names the predecessor arrival, not its execution or child run. */
export function scopedPredecessorOutput(projection: CredentialFreeProjectStateProjection, arrival: ScopedArrivalRecord): string | undefined {
  const source = projection.scopedArrivals?.find((item) => item.requestId === arrival.sourceRunId && item.groupRunId === arrival.groupRunId);
  if (!source) return undefined;
  if (source.status === "skipped") return `Explicitly skipped (not successful work): ${source.targetNodeId}/${source.requestId}`;
  if (source.status !== "completed") return undefined;
  if (source.targetKind === "gate") {
    const gate = projection.workflowGates?.find(item => item.id === source.gateRunId);
    if (!gate) throw new Error("Completed Gate lost its retained feedback");
    return gateFeedback(gate);
  }
  if (source.targetKind === "agent") {
    const execution = projection.scopedExecutions?.find((item) => item.arrivalRequestId === source.requestId && item.groupRunId === source.groupRunId && item.status === "completed");
    if (!execution) return undefined;
    const report = projection.scopedAgentReports?.find((report) => report.executionId === execution.id && report.ownershipEpoch === execution.ownershipEpoch);
    return report ? availableReport(projection, report.output, execution) : undefined;
  }
  const child = projection.scopedGroupRuns?.find((group) => group.parentArrivalRequestId === source.requestId && group.parentGroupRunId === source.groupRunId && group.status === "completed");
  return child ? scopedGroupOutput(projection, child.id) : undefined;
}

/** Completed task reports and their actual Git delivery facts travel together. */
export function scopedGroupOutput(projection: CredentialFreeProjectStateProjection, groupRunId: string): string {
  const groups = new Set([groupRunId]);
  for (;;) {
    const children = (projection.scopedGroupRuns ?? []).filter((group) => group.parentGroupRunId && groups.has(group.parentGroupRunId) && !groups.has(group.id));
    if (!children.length) break;
    children.forEach((group) => groups.add(group.id));
  }
  const owners = new Map((projection.scopedExecutions ?? []).filter((execution) => groups.has(execution.groupRunId) && execution.status === "completed")
    .map((execution) => [execution.id, execution]));
  const gateArrivals = new Map((projection.scopedArrivals ?? []).filter(item => groups.has(item.groupRunId) && item.targetKind === "gate")
    .map(item => [item.requestId, item.gateRunId]));
  const gates = new Map((projection.workflowGates ?? []).map(run => [run.id, run]));
  const reports = (projection.scopedAgentReports ?? []).flatMap(report => {
    const owner = owners.get(report.executionId);
    if (!owner || owner.ownershipEpoch !== report.ownershipEpoch) return [];
    // Historical Gate reports may contain the entire nested inbox. Group
    // rollups carry only the receipt. Exact checks remain in the journal.
    const id = gateArrivals.get(owner.arrivalRequestId);
    const gate = id && gates.get(id);
    const output = gate ? `Gate ${gate.gate.name} (${gate.id}) selected ${gate.selectedTarget ?? "no path yet"}.` : report.output;
    return [availableReport(projection, output, owner)];
  });
  const skips = (projection.scopedArrivals ?? []).filter((arrival) => groups.has(arrival.groupRunId) && arrival.status === "skipped");
  return [reports.filter(Boolean).join("\n\n"),
    skips.length ? `Explicitly skipped (not successful work): ${skips.map((arrival) => `${arrival.targetNodeId}/${arrival.requestId}`).join(", ")}` : ""]
    .filter(Boolean).join("\n\n") || "Necessary paths reached Finish; no business report was supplied.";
}

function availableReport(projection: CredentialFreeProjectStateProjection, output: string,
  execution: NonNullable<CredentialFreeProjectStateProjection["scopedExecutions"]>[number]): string {
  if (!projection.git.enabled) return output;
  const merge = projection.scopedAgentMerges?.find(item => item.executionId === execution.id);
  return merge ? output : `${output}\n\nSource: ${execution.agentId}, task ${execution.id}, directory ${execution.worktreePath}. No merged delivery has been confirmed. Materials may be uncommitted or unavailable after directory cleanup; use the existing files according to the current task.`;
}

/** All completed, relevant predecessors in this scheduling batch. Readiness
 * and arrivals are untouched; message selection never creates a dependency. */
export function scopedPredecessorMessages(projection: CredentialFreeProjectStateProjection,
  arrival: ScopedArrivalRecord, routes: Record<string, Array<{ target: string; kind: string }>>,
  sources?: AgentContextSources): WorkflowDirectMessage[] {
  const candidates = (projection.scopedArrivals ?? []).filter(source =>
    source.groupRunId === arrival.groupRunId && source.status === "completed" &&
    (source.requestId === arrival.sourceRunId ||
      // Gate results belong only to their concrete delivery (including a
      // separate decision invocation), even if the configured edge is strong.
      source.targetKind !== "gate" && (routes[source.targetNodeId] ?? []).some(edge => edge.kind === "strong" && edge.target === arrival.targetNodeId) &&
      JSON.stringify(source.pathContext?.loops ?? {}) === JSON.stringify(arrival.pathContext?.loops ?? {})));
  const reports = candidates.flatMap(source => {
    const body = scopedPredecessorOutput(projection, { ...arrival, sourceRunId: source.requestId });
    return body === undefined ? [] : [{ source, message: { sender: source.agentId ?? source.targetNodeId, body } }];
  });
  if (arrival.targetKind !== "gate" || !sources) return reports.map(report => report.message);

  // A repair cycle can send many reports over the same strong edge. Keep
  // each parallel path's latest report AND the actual triggering report,
  // which may be older if a different branch returned while a check waited.
  const key = (source: ScopedArrivalRecord) => JSON.stringify([source.targetNodeId, source.pathContext?.pathId]);
  const latest = new Map<string, ScopedArrivalRecord>();
  for (const { source } of reports) {
    const prior = latest.get(key(source));
    if (!prior || source.sequence > prior.sequence) latest.set(key(source), source);
  }
  const messages: WorkflowDirectMessage[] = [];
  const history = [];
  for (const { source, message } of reports) {
    if (source.requestId === arrival.sourceRunId || source === latest.get(key(source))) messages.push(message);
    else history.push({ requestId: source.requestId, nodeId: source.targetNodeId, pathId: source.pathContext?.pathId,
      sequence: source.sequence, ...message });
  }
  if (history.length) messages.push({ sender: "OpenFARS", body: sources.list("gate-predecessor-history",
    "Earlier reports for this check", history, "history") });
  return messages;
}
