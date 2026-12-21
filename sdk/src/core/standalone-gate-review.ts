import type { CredentialFreeProjectStateProjection } from "./collaboration-state/contracts.js";
import { gateReviewReason } from "./gate-review.js";
import type { NodeRun } from "./types.js";
import { gateFeedback, type GateRun } from "./workflow-gate.js";

/** The current root Gate is still active. Follow only its actual, acknowledged
 * predecessors. An explicit Loop has its own budget and transition history. */
export function standaloneGateReview(node: NodeRun, current: GateRun,
  projection: Pick<CredentialFreeProjectStateProjection, "nodeRuns" | "routeOutbox" | "workflowGates">): string | undefined {
  if (current.origin.scopeId || current.status !== "selected" || !current.selectedTarget || current.selectedTarget === "finish" ||
    node.status === "completed" || projection.routeOutbox.some(route => route.sourceNodeRunId === node.id)) return;
  const nodes = new Map(projection.nodeRuns.map(n => [n.id, n]));
  const routes = new Map(projection.routeOutbox.map(route => [route.routeEmissionId, route]));
  const checks = new Map(projection.workflowGates?.map(run => [run.id, run]));
  const history = [current];
  let child = node;
  while (child.sourceNodeRunId) {
    nodes.delete(child.id);
    const parent = nodes.get(child.sourceNodeRunId);
    if (!parent?.routeEmissionId || parent.status !== "completed" || parent.workflowRevision !== node.workflowRevision) break;
    const route = routes.get(parent.routeEmissionId);
    if (route?.status !== "delivered" || route.sourceNodeRunId !== parent.id || route.targetNodeId !== child.node.nodeId ||
      route.payload.loopTransition) break;
    if (parent.gateRunId) {
      const run = checks.get(parent.gateRunId);
      if (!run || run.status !== "delivered" || run.deliveredTo?.nodeRunId !== child.id ||
        run.origin.scopeId || run.selectedTarget !== child.node.nodeId) break;
      if (run.gate.id === current.gate.id) {
        if (run.selectedTarget !== current.selectedTarget || run.configurationHash !== current.configurationHash ||
          run.origin.workflowRevision !== current.origin.workflowRevision) break;
        history.push(run);
        const reason = gateReviewReason(history);
        if (reason) return reason;
      }
    }
    child = parent;
  }
}

export function reviewedGateFeedback(run: GateRun, assignment?: string): string {
  return assignment ? `${gateFeedback(run)}\n\nMain review instructions:\n${assignment}` : gateFeedback(run);
}

/** Keep the committed outbox immutable. Only migrate the previous server
 * format at delivery, leaving new messages and any appended strategy intact. */
export function replayGateFeedback(run: GateRun, output: string): string {
  const prefix = `Gate ${run.gate.name} (${run.id})\nOriginal input: `;
  if (!output.startsWith(prefix)) return output;
  const end = `\nSelected path: ${run.selectedTarget}`;
  const index = output.indexOf(end, prefix.length);
  return index < 0 ? output : gateFeedback(run) + output.slice(index + end.length);
}
