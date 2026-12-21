import { isDeepStrictEqual } from "node:util";
import type { ScopedArrivalRecord } from "./collaboration-state/contracts.js";
import type { GateRun } from "./workflow-gate.js";

// These are review checkpoints, never alternate verdicts or implicit exits.
const SAME_RESULT = 3;
const SAME_PATH = 5;
export const GATE_WAIT_MS = 15 * 60_000;

export function gateReviewId(arrivalId: string): string {
  return `gate-review:${arrivalId}`;
}

/** Newest first, from one causal chain only. Reworded results, changed scores
 * and new evidence are not assumed to be identical or proof of progress. */
export function gateReviewReason(history: GateRun[]): string | undefined {
  const latest = history[0];
  if (!latest?.selectedTarget || latest.selectedTarget === "finish") return;
  const same = history.length >= SAME_RESULT &&
    history.slice(1, SAME_RESULT).every(run => isDeepStrictEqual(run.result, latest.result));
  if (!same && history.length < SAME_PATH) return;
  const detail = same ? `连续 ${SAME_RESULT} 次审核结果相同` : `连续 ${SAME_PATH} 次选择同一路径`;
  return `Gate ${latest.gate.id} ${detail}，已暂缓派发 ${latest.selectedTarget}，等待负责人核对进展并决定下一步。`;
}

/** Follow actual deliveries, never the global event order. A separate checker
 * and decision Agent share one Gate run. A declared Loop owns its counters. */
export function scopedGateHistory(arrivalId: string, arrivals: ScopedArrivalRecord[],
  read: (id: string) => GateRun | undefined): GateRun[] {
  const byId = new Map(arrivals.map(item => [item.requestId, item]));
  const arrival = byId.get(arrivalId);
  if (!arrival || arrival.status !== "queued" || !byId.get(arrival.sourceRunId)?.gateRunId) return [];
  const history: GateRun[] = [];
  let child = arrival;
  while (history.length < SAME_PATH) {
    const parent = byId.get(child.sourceRunId);
    if (!parent || parent.sequence >= child.sequence || parent.groupRunId !== arrival.groupRunId ||
      parent.status !== "completed" || !isDeepStrictEqual(parent.pathContext, arrival.pathContext)) break;
    if (parent.gateRunId && parent.gateRunId !== child.gateRunId) {
      const gate = read(parent.gateRunId);
      if (!gate || gate.status !== "delivered" || gate.deliveredTo?.arrivalRequestId !== child.requestId ||
        gate.origin.scopeId !== arrival.groupRunId || gate.selectedTarget !== child.targetNodeId) break;
      const latest = history[0];
      if (!latest || gate.gate.id === latest.gate.id) {
        if (latest && (gate.selectedTarget !== latest.selectedTarget ||
          gate.configurationHash !== latest.configurationHash ||
          gate.origin.workflowRevision !== latest.origin.workflowRevision)) break;
        history.push(gate);
      }
    }
    child = parent;
  }
  return history;
}
