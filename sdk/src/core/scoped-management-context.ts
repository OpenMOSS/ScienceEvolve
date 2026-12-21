import type { CredentialFreeProjectStateProjection, ScopedArrivalRecord, ScopedGroupRunRecord, ScopedRecoveryCandidate } from "./collaboration-state/contracts.js";
import type { ScopedWorkflow } from "./scoped-workflow-contract.js";
import type { AgentOrchestrationTemplate } from "./types.js";
import { redactTrace } from "./utils.js";

/** The inbox goes to the model. The graph, complete diagnostics and verifier
 * bodies stay in read-only files. These facts do not change tool authority. */
export function scopedManagementContext(input: {
  group: ScopedGroupRunRecord;
  workflow: ScopedWorkflow;
  orchestration: AgentOrchestrationTemplate;
  projection: Pick<CredentialFreeProjectStateProjection, "id" | "scopedArrivals" | "scopedGroupRuns" | "workflowGates">;
  agentId: string;
  globalMain: boolean;
  purpose: string;
  source?: ScopedArrivalRecord;
  candidates: string[];
  failures: ScopedRecoveryCandidate[];
}): string {
  const { group, workflow, orchestration, projection, source, purpose } = input;
  const globalView = input.agentId === "main";
  const lines = [
    `${input.globalMain ? "GLOBAL Main" : "Leader"} · ${purpose} · group=${group.groupId} (${group.status}) · workflow revision=${group.workflowRevision}`,
    `See definition.json for the ${globalView ? "full project workflow and group graphs" : "current group graph"} and workflow.gates. See current-state.json for progress.`
  ];
  const edges = (graph: ScopedWorkflow, id: string) =>
    (graph.routes[id] ?? []).map(edge => `${edge.kind}→${edge.target}`);
  function list(items: string[], limit = 5): string {
    return [...items.slice(0, limit), ...(items.length > limit ? [`+${items.length - limit} more`] : [])].join(", ");
  }
  if (globalView && !group.parentGroupRunId) {
    const exits = orchestration.routes[group.groupId] ?? [];
    if (exits.length) lines.push(`Group exits after completion — ${list(exits.map(edge => edge.target))}`);
  }
  if (purpose === "plan") lines.push(`Group entry → ${list(workflow.input.edges.map(edge => edge.target))}`);
  if (input.candidates.length) lines.push(`Route candidates (delivery depends on current inputs) — ${list(input.candidates)}`);

  const describe = (arrival: ScopedArrivalRecord) => {
    const local = arrival.groupRunId === group.id;
    const groupId = local ? group.groupId : projection.scopedGroupRuns?.find(run => run.id === arrival.groupRunId)?.groupId;
    const graph = local ? workflow : globalView && orchestration.scopedWorkflow?.groups.find(g => g.id === groupId)?.workflow;
    if (!graph || !groupId) return;
    lines.push(`Source ${groupId}/${arrival.targetNodeId} (${arrival.requestId}) status=${arrival.status}. Configured edges — ${list(edges(graph, arrival.targetNodeId))}`);
    const runs = (projection.workflowGates ?? []).filter(run =>
      run.origin.projectId === projection.id && run.origin.scopeId === arrival.groupRunId);
    const incoming = runs.find(run => run.status === "delivered" && run.selectedTarget === arrival.targetNodeId &&
      run.deliveredTo?.arrivalRequestId === arrival.requestId);
    if (incoming) lines.push(`Incoming Gate ${incoming.gate.id} selected ${incoming.selectedTarget} for prior source ${incoming.origin.sourceRunId}.`);
    // The configured successor comes first when a skip exposes a large group.
    const targets = new Set([...(graph.routes[arrival.targetNodeId] ?? []).map(edge => edge.target), ...input.candidates]);
    const nodes = new Map(graph.nodes.map(node => [node.nodeId, node]));
    const checks = [...targets].flatMap(id => {
      const node = nodes.get(id);
      return node?.kind === "gate" ? [node] : [];
    });
    if (!checks.length) return;
    lines.push("A Gate verifies the original task input bound to this exact source. A previous check or routing request cannot supply it.");
    for (const node of checks.slice(0, 3)) {
      const run = runs.find(item => item.origin.sourceRunId === arrival.requestId && item.gate.id === node.gateId);
      const gate = run?.gate ?? orchestration.gates?.find(item => item.groupId === groupId && item.id === node.gateId);
      const verifier = gate?.verifier;
      const checker = verifier?.kind === "agent" ? verifier.agentId : verifier?.kind === "code" ? `code/${verifier.interpreter}` : "unknown";
      const binding = run ? `bound (${run.status}${run.selectedTarget ? ", selected=" + run.selectedTarget : ""})` : "missing";
      const destinations = run?.targets ?? (graph.routes[node.nodeId] ?? []).map(edge => edge.target);
      lines.push(`Gate ${node.gateId} verifier=${checker} input=${binding} → ${list(destinations)}`);
    }
  };
  if (source) describe(source);
  if (purpose === "recover") {
    lines.push("See recovery-candidates and recovery-options in the context index for each failure, prior attempts and available actions.");
    for (const issue of input.failures.slice(0, 3)) {
      const id = globalView ? issue.failedArrivalRequestId : issue.arrivalRequestId;
      const arrival = projection.scopedArrivals?.find(item => item.requestId === id);
      if (issue.reason && issue.kind !== "gate-review") lines.push(`Recorded failure — ${JSON.stringify(redactTrace(issue.reason).slice(0, 240))}`);
      if (arrival) describe(arrival);
    }
  }
  const summary = lines.join("\n");
  return summary.length <= 2200 ? summary : summary.slice(0, summary.lastIndexOf("\n", 2150)) + "\n… See the full records in the context index.";
}
