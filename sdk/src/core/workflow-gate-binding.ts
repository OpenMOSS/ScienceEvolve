import { promises as fs } from "node:fs";
import { GATE_INPUT_SOURCE, WorkflowGateSession, prepareGateRun, gateRunId, type GateJournal, type GateOrigin, type GateRun } from "./workflow-gate.js";
import type { AgentContextSource } from "./agent-context-index.js";
import type { AgentRunRequest, WorkflowEdgeMap } from "./types.js";

/** Only follow confirmed delivery edges in the same project and group.
 * Never interpret an ID or an input reference supplied in an Agent message.
 * Expose the current check and the initial assignment, not every old inbox. */
export function gateInputSources(runs: readonly GateRun[] | undefined,
  recipient: Pick<GateOrigin, "projectId" | "scopeId" | "sourceRunId" | "nodeId">): AgentContextSource[] {
  const deliveries = new Map<string, GateRun>();
  for (const run of runs ?? []) {
    if (run.status !== "delivered" || run.origin.projectId !== recipient.projectId || run.origin.scopeId !== recipient.scopeId) continue;
    const id = recipient.scopeId ? run.deliveredTo?.arrivalRequestId : run.deliveredTo?.nodeRunId;
    if (id) deliveries.set(id, run);
  }
  const current = deliveries.get(recipient.sourceRunId);
  if (!current || current.selectedTarget !== recipient.nodeId) return [];
  let first = current;
  deliveries.delete(recipient.sourceRunId);
  for (;;) {
    const previous = deliveries.get(first.origin.sourceRunId);
    if (!previous || previous.selectedTarget !== first.origin.nodeId) break;
    deliveries.delete(first.origin.sourceRunId);
    first = previous;
  }
  const records = (current === first ? [current] : [current, first]).map(run => ({
    id: run.id, kind: run === current ? "current" : "initial", sourceRunId: run.origin.sourceRunId,
    nodeId: run.origin.nodeId, input: run.origin.input, inputHash: run.inputHash, result: run.result,
    evidence: run.evidence, selectedTarget: run.selectedTarget
  }));
  return [{ key: GATE_INPUT_SOURCE, label: "Gate delivery and initial assignment", records }];
}

export async function bindWorkflowGates(request: AgentRunRequest, journal: GateJournal, origin: GateOrigin,
  routes: WorkflowEdgeMap, active?: { run: GateRun; stage: "check" | "decision" }, runs?: readonly GateRun[]): Promise<void> {
  const inputs = gateInputSources(runs, origin);
  if (inputs.length) request.contextSources = [...(request.contextSources ?? []), ...inputs];
  const definitions = request.project.orchestration.gates ?? [];
  if (!definitions.length) return;
  const ids = new Set((routes[origin.nodeId] ?? []).map(edge => edge.target));
  const available = active?.stage === "check" && active.run.gate.verifier.kind === "code"
    ? [] : definitions.filter(gate => ids.has(gate.id));
  const sessions = new Map<string, WorkflowGateSession>();
  const preparedCheck = {};
  const authority = async () => {
    if (!request.onProjectStateRequest) throw new Error("Gate requires the original task's live invocation authority");
    await request.onProjectStateRequest({ operation: "list" });
  };
  for (const gate of available) {
    const session = new WorkflowGateSession(origin, [{ gate, targets: (routes[gate.id] ?? []).map(edge => edge.target) }], journal,
      { agentId: request.agent, invocationId: request.invocationId }, authority, preparedCheck);
    // Bind inputs and configuration before the native turn; no code or model
    // is executed here and an unselected candidate Gate never activates.
    const existing = await journal.read(gateRunId(origin, gate.id));
    if (!existing) await journal.save(prepareGateRun(gate, (routes[gate.id] ?? []).map(edge => edge.target), origin), 0);
    sessions.set(gate.id, session);
  }
  if (active) {
    const session = new WorkflowGateSession(active.run.origin, [{ gate: active.run.gate, targets: active.run.targets }], journal,
      { agentId: request.agent, invocationId: request.invocationId }, authority, preparedCheck);
    sessions.set(active.run.gate.id, session);
  }
  if (!sessions.size) return;
  request.onWorkflowGateRequest = async (value, callId) => {
    if (active?.stage === "check" && active.run.gate.verifier.kind === "agent") await sessions.get(active.run.gate.id)!.bindChecker(active.run.gate.id);
    if (value && typeof value === "object" && (value as { operation?: unknown }).operation === "list") {
      return (await Promise.all([...sessions.values()].map(session => session.request(value, callId)))).flat();
    }
    const session = sessions.get(String((value as { gateId?: unknown })?.gateId));
    if (!session) throw new Error("Gate is outside this invocation's actual input and configured path");
    return session.request(value, callId);
  };
  const prior = request.onLiveHarnessEvent;
  request.onLiveHarnessEvent = async event => {
    for (const session of sessions.values()) await session.observe(event);
    await prior?.(event);
  };
  if (request.control) request.control.workflowGate = true;
  request.contextSources = [...(request.contextSources ?? []), { key: "workflow-gates", label: "Configured Workflow Gate checks", records: [
    { instructions: active?.stage === "decision"
      ? 'The check is complete. Use workflow_gate "read", then "choose" an eligible target from the saved result before returning.'
      : active?.run.gate.verifier.kind === "agent"
        ? 'Your Agent Gate is already bound. Use workflow_gate "read" for the input, then "report" your actual assessment. If you are the decision Agent, also call "choose" before returning.'
        : "Prepare your chosen code Gate. Run the supplied code with its bound input in your workspace, inline or from a script. Report the actual output, then choose an eligible path.",
      gates: [...sessions.keys()] },
    ...(active ? [{ id: active.run.id, gate: active.run.gate, input: active.run.origin.input, result: active.run.result, evidence: active.run.evidence,
      stage: active.stage, instructions: active.stage === "check" ? "You are the configured Gate checker. Use your normal tools, then report your actual result through workflow_gate. Choose a path when you are also its decision Agent." : "Choose one configured outgoing path from the retained actual result. Do not rerun or replace the check." }] : [])
  ] }];
}

export async function workflowGateInput(request: AgentRunRequest): Promise<unknown> {
  return { requirement: request.project.requirement, task: await fs.readFile(request.inboxPath, "utf8") };
}
