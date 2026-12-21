import { isDeepStrictEqual } from "node:util";
import type { AgentOrchestrationTemplate } from "./types.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { gateMatchingTargets, workflowGateSchema, type WorkflowGate, type GateOrigin, type GateRun } from "./internal/shared/workflow-gate.js";

export class WorkflowGateRepairError extends Error {
  readonly code = "WORKFLOW_GATE_REPAIR_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "WorkflowGateRepairError";
  }
}
import type { HarnessEvent } from "./harness-runtime/contracts.js";
import type { CollaborationStateStore } from "./collaboration-state/database-worker.js";

export { workflowGateSchema, gateMatchingTargets } from "./internal/shared/workflow-gate.js";
export type { WorkflowGate, GateOrigin, GateRun } from "./internal/shared/workflow-gate.js";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest("hex");
const quote = (text: string) => `'${text.replace(/'/g, `'"'"'`)}'`;
export interface GateShellOutput {
  evidence: Required<NonNullable<GateRun["evidence"]>>;
  lineEnding?: string;
}
export interface GateJournal {
  read(id: string): Promise<GateRun | undefined>;
  save(run: GateRun, expectedVersion: number): Promise<GateRun>;
  shellOutput(id: string, resultHash: string): Promise<GateShellOutput | undefined>;
  recordShellOutput(id: string, resultHash: string, output: GateShellOutput): Promise<void>;
}
export function projectGateJournal(projectId: string, database: () => Pick<CollaborationStateStore,
  "workflowGate" | "saveWorkflowGate" | "workflowGateShellOutput" | "recordWorkflowGateShellOutput">): GateJournal {
  return {
    read: async id => database().workflowGate(projectId, id),
    save: async (run, version) => {
      if (run.origin.projectId !== projectId) throw new Error("Gate belongs to another project");
      return database().saveWorkflowGate(run, version);
    },
    shellOutput: async (id, hash) => database().workflowGateShellOutput(projectId, id, hash),
    recordShellOutput: async (id, hash, output) => database().recordWorkflowGateShellOutput(projectId, id, hash, output)
  };
}
export function gateRunId(origin: Pick<GateOrigin, "projectId" | "sourceRunId" | "scopeId">, gateId: string): string {
  return `gate_${digest([origin.projectId, origin.scopeId ?? null, origin.sourceRunId, gateId])}`;
}
export function codeGateRepairTaskId(runId: string): string {
  return `gate-repair-${runId}`;
}
export function gateCodeCommand(gate: WorkflowGate, origin: GateOrigin): string {
  if (gate.verifier.kind !== "code") throw new Error("Only a code Gate has a native command");
  if (!origin.agentId || !origin.executionId || !origin.invocationId || !origin.workspacePath)
    throw new Error("Code Gate requires the actual predecessor's task, invocation and workspace");
  const input = Buffer.from(JSON.stringify(origin.input)).toString("base64");
  const flag = gate.verifier.interpreter === "node" ? "-e" : "-c";
  return `cd -- ${quote(origin.workspacePath)} && SCIENCEEVOLVE_GATE_INPUT_BASE64=${quote(input)} ${gate.verifier.interpreter} ${flag} ${quote(gate.verifier.code)}`;
}
export function prepareGateRun(gate: WorkflowGate, targets: string[], origin: GateOrigin): GateRun {
  const executorAgentId = gate.verifier.kind === "code" ? origin.agentId : gate.verifier.agentId;
  if (!executorAgentId) throw new Error("Gate requires an actual configured executor");
  const timestamp = new Date().toISOString();
  return { id: gateRunId(origin, gate.id), version: 1, gate: workflowGateSchema.parse(gate), targets: [...targets],
    configurationHash: digest({ gate, targets }), inputHash: digest(origin.input), origin: structuredClone(origin), status: "prepared",
    executorAgentId, decisionAgentId: gate.decisionAgentId ?? executorAgentId,
    ...(gate.verifier.kind === "code" ? { command: gateCodeCommand(gate, origin) } : {}), createdAt: timestamp, updatedAt: timestamp };
}
function nativeCommand(input: unknown): unknown {
  if (Array.isArray(input) && input.length === 3 && ["bash", "/bin/bash", "sh", "/bin/sh"].includes(String(input[0])) && ["-c", "-lc"].includes(String(input[1]))) return input[2];
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const value = input as Record<string, unknown>;
    return nativeCommand(value.command ?? value.cmd ?? value.CommandLine ?? value.commandLine);
  }
  return input;
}
function actualCommand(input: unknown, expected: string): boolean {
  // The canonical event bridge encodes native argument objects and argv as JSON text.
  if (typeof input === "string" && /^\s*(?:\[|\{)/.test(input)) {
    try { input = JSON.parse(input); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A Shell command may itself start with a bracket.
    }
  }
  const command = nativeCommand(input);
  return command === expected || ["bash", "/bin/bash", "sh", "/bin/sh"].some(shell =>
    ["-c", "-lc"].some(flag => command === `${shell} ${flag} ${quote(expected)}`));
}
const name = z.string().min(1).max(128);
export const gateRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list") }).strict(),
  z.object({ operation: z.literal("prepare"), gateId: name }).strict(),
  z.object({ operation: z.literal("read"), gateId: name }).strict(),
  z.object({ operation: z.literal("report"), gateId: name, result: z.unknown().refine(value => value !== undefined, "Gate result is required") }).strict(),
  z.object({ operation: z.literal("choose"), gateId: name, target: name }).strict()
]);

// One predecessor invocation may have several outgoing Gates. Only the one
// prepared by the Agent may claim an explicitly reported Shell result.
interface PreparedCodeCheck {
  selected?: {
    gateRunId: string;
    started: Set<string>;
    lastError?: string;
  };
}

function reportedValue(gate: WorkflowGate, value: unknown): unknown {
  return gate.verifier.kind === "code" && gate.verifier.output === "text" && typeof value === "string"
    ? value.replace(/\r?\n$/, "") : value;
}

/** Native tools execute code under the original Harness permission. This
 * observer only captures actual tool output; it never launches the verifier. */
export class WorkflowGateSession {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly origin: GateOrigin, readonly gates: Array<{ gate: WorkflowGate; targets: string[] }>,
    private readonly journal: GateJournal,
    private readonly current: { agentId: string; invocationId: string },
    private readonly assertActive: () => Promise<void>, private readonly preparedCheck: PreparedCodeCheck = {}) {}
  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run, run); this.tail = next.then(() => {}, () => {}); return next;
  }
  private definition(gateId: string) {
    const entry = this.gates.find(entry => entry.gate.id === gateId);
    if (!entry) throw new Error(`Gate ${gateId} is not in this invocation's configured path`);
    return entry;
  }
  private async update(run: GateRun, change: Partial<GateRun>) {
    return this.journal.save({ ...run, ...change, version: run.version + 1, updatedAt: new Date().toISOString() }, run.version);
  }
  private ownsCodeCheck(run: GateRun) {
    return run.executorAgentId === this.current.agentId && run.origin.executionId === this.origin.executionId &&
      run.origin.nodeId === this.origin.nodeId;
  }
  async bindChecker(gateId: string): Promise<GateRun> {
    return this.serialized(async () => {
      await this.assertActive();
      const run = await this.journal.read(gateRunId(this.origin, gateId));
      if (!run || run.gate.verifier.kind !== "agent" || run.executorAgentId !== this.current.agentId)
        throw new Error("Gate checker requires its configured Agent and original input");
      if (run.status !== "prepared") {
        if (run.checkerInvocationId === this.current.invocationId || ["result", "selected", "delivered", "error"].includes(run.status)) return run;
        throw new Error("Gate checker outcome is unknown; reconcile the original invocation before continuing");
      }
      return this.update(run, { status: "running", checkerInvocationId: this.current.invocationId });
    });
  }
  async request(value: unknown, callId: string): Promise<unknown> {
    const request = gateRequestSchema.parse(value);
    return this.serialized(async () => {
      await this.assertActive();
      if (request.operation === "list") return this.gates.map(({ gate, targets }) => ({ id: gate.id, name: gate.name,
        verifier: gate.verifier.kind, targets, hardRules: Boolean(gate.rules), decisionAgentId: gate.decisionAgentId }));
      const { gate, targets } = this.definition(request.gateId);
      const id = gateRunId(this.origin, gate.id);
      let run = await this.journal.read(id);
      if (request.operation === "prepare") {
        // Binding the checker starts the Agent Gate before its first tool call.
        if (run?.status === "running" && run.gate.verifier.kind === "agent" &&
          run.executorAgentId === this.current.agentId && run.checkerInvocationId === this.current.invocationId) return run;
        if (run?.status === "running") throw new Error(`Gate ${gate.id} execution outcome is unknown; inspect its retained call, do not rerun it`);
        if (!run || run.status === "prepared") {
          if (gate.verifier.kind === "code" && (this.current.agentId !== this.origin.agentId || run && !this.ownsCodeCheck(run)))
            throw new Error("Code Gate must run in its actual predecessor's task");
          run ??= await this.journal.save(prepareGateRun(gate, targets, this.origin), 0);
          if (gate.verifier.kind === "code" && this.preparedCheck.selected?.gateRunId !== id) {
            this.preparedCheck.selected = { gateRunId: id, started: new Set() };
          }
        }
        return run;
      }
      if (!run) throw new Error(`Gate ${gate.id} has no bound execution; prepare it first`);
      if (request.operation === "read") return run;
      if (request.operation === "report") {
        if (run.gate.verifier.kind === "code") {
          if (!this.ownsCodeCheck(run)) throw new Error("Only the code Gate executor in its original task may report its Shell result");
          if (run.evidence && ["result", "selected", "delivered"].includes(run.status) &&
            isDeepStrictEqual(reportedValue(run.gate, run.result), reportedValue(run.gate, request.result))) return run;
          if (run.status !== "prepared") throw new Error(`Gate ${gate.id} is ${run.status}; read its retained execution before continuing`);
          return this.confirmShellResult(run, request.result);
        }
        if (this.current.agentId !== run.executorAgentId || run.checkerInvocationId !== this.current.invocationId)
          throw new Error("Gate result belongs to a different checker invocation");
        if (run.evidence?.callId === callId && digest(run.result) === digest(request.result)) return run;
        if (run.status !== "running") throw new Error(`Gate ${gate.id} is not awaiting this checker's result`);
        return this.acceptResult(run, request.result, { invocationId: this.current.invocationId, callId, eventId: `gate-report:${callId}` });
      }
      if (this.current.agentId !== run.decisionAgentId) throw new Error("Only the configured Gate decision Agent may choose its outgoing path");
      if (run.status === "selected" || run.status === "delivered") {
        if (run.selectedTarget !== request.target) throw new Error("Gate path was already selected; its executed decision cannot be replaced");
        return run;
      }
      if (run.status !== "result" || !run.evidence) throw new Error(`Gate ${gate.id} has no confirmed execution result${run.status === "prepared" && run.gate.verifier.kind === "code" ? "; the executor must report its actual Shell output" : ""}`);
      const matches = gateMatchingTargets(run.gate, run.targets, run.result);
      if (!matches.includes(request.target)) throw new Error(`Gate ${gate.id} rejects path ${request.target}; eligible paths: ${matches.join(", ")}`);
      return this.update(run, { status: "selected", selectedTarget: request.target, selectedByInvocationId: this.current.invocationId });
    });
  }
  private async confirmShellResult(run: GateRun, reported: unknown) {
    const check = this.preparedCheck.selected;
    if (check && check.gateRunId !== run.id) throw new Error(`Prepare code Gate ${run.gate.id} before reporting its output; a different Gate is selected`);
    const value = reportedValue(run.gate, reported);
    const match = await this.journal.shellOutput(run.id, digest(value));
    if (!match) throw new Error(`No recorded output matches this report for Gate ${run.gate.id}. Report the verifier's actual Shell output from a completed Shell call after preparing this Gate.${check?.lastError ? ` Last Shell error: ${check.lastError}` : ""}`);
    return this.acceptResult(run, match.lineEnding !== undefined ? String(value) + match.lineEnding : value, match.evidence);
  }
  private async acceptResult(run: GateRun, result: unknown, evidence: NonNullable<GateRun["evidence"]>) {
    if (Buffer.byteLength(JSON.stringify(result)) > 64_000) return this.update(run, { status: "error", error: "Gate result exceeds 64 KB", evidence });
    try { gateMatchingTargets(run.gate, run.targets, result); }
    catch (error) { return this.update(run, { status: "error", result, evidence, error: (error as Error).message }); }
    const automatic = !run.gate.rules && run.targets.length === 1;
    return this.update(run, { status: automatic ? "selected" : "result", result, evidence,
      ...(automatic ? { selectedTarget: run.targets[0] } : {}) });
  }
  private shellCall(event: HarnessEvent) {
    return { invocationId: event.invocationId, callId: event.tool!.callId, eventId: event.eventId, harnessId: event.harnessId };
  }
  private codeOutput(gate: WorkflowGate, event: HarnessEvent): { result: unknown } | { error: string } {
    const tool = event.tool!;
    if (tool.truncated) return { error: "Gate tool output is truncated" };
    if (event.kind !== "tool.completed" || tool.isError) return { error: `Gate tool failed: ${tool.outputPreview ?? "no output"}` };
    if (tool.outputPreview === undefined) return { error: "Gate tool returned no output" };
    if (gate.verifier.kind === "code" && gate.verifier.output === "json") {
      try { return { result: JSON.parse(tool.outputPreview) }; } catch { return { error: "Gate tool did not return valid JSON" }; }
    }
    return { result: tool.outputPreview };
  }
  async observe(event: HarnessEvent): Promise<void> {
    if (!event.tool || !["tool.started", "tool.completed", "tool.failed"].includes(event.kind) ||
      event.invocationId !== this.current.invocationId ||
      !(event.tool.toolType === "shell" || ["bash", "shell", "exec_command", "shell_command"].includes(event.tool.name))) return;
    await this.serialized(async () => {
      for (const { gate } of this.gates) {
        const run = await this.journal.read(gateRunId(this.origin, gate.id));
        if (!run?.command || !this.ownsCodeCheck(run)) continue;
        const check = this.preparedCheck.selected;
        if (check?.gateRunId === run.id && run.status === "prepared") {
          const key = JSON.stringify([event.harnessId, event.tool!.callId]);
          if (event.kind === "tool.started") check.started.add(key);
          else if (check.started.has(key)) {
            const parsed = this.codeOutput(run.gate, event);
            if ("error" in parsed) check.lastError = parsed.error;
            else {
              const value = reportedValue(run.gate, parsed.result);
              const lineEnding = typeof parsed.result === "string" && typeof value === "string" ? parsed.result.slice(value.length) : undefined;
              const evidence = { ...this.shellCall(event), outputHash: digest(event.tool!.outputPreview) };
              await this.journal.recordShellOutput(run.id, digest(value), { evidence, ...(lineEnding ? { lineEnding } : {}) });
            }
            check.started.delete(key);
          }
        }
        const matches = (!check || check.gateRunId === run.id) && actualCommand(event.tool!.input, run.command);
        const retained = run.evidence?.callId === event.tool!.callId && run.evidence.invocationId === event.invocationId &&
          run.evidence.harnessId === event.harnessId;
        if (!matches && !retained) continue;
        if (event.kind === "tool.started") {
          if (run.status !== "prepared") continue;
          await this.update(run, { status: "running", evidence: this.shellCall(event) });
          continue;
        }
        if (run.status !== "running" || !retained) continue;
        const parsed = this.codeOutput(run.gate, event);
        const output = event.tool!.outputPreview;
        const evidence = { ...this.shellCall(event), ...(output === undefined ? {} : { outputHash: digest(output) }) };
        if ("error" in parsed) await this.update(run, { status: "error", evidence, error: parsed.error });
        else await this.acceptResult(run, parsed.result, evidence);
      }
    });
  }
}

/** Keep the configured Agent in charge of choosing, even for a single matching rule. */
export function gateDecisionRequirement(run: GateRun): string {
  const id = run.gate.id;
  if (run.status !== "result" || run.id !== gateRunId(run.origin, id) || run.result === undefined ||
    !run.evidence?.callId || !run.evidence.invocationId || !run.evidence.eventId ||
    (run.gate.verifier.kind === "agent" && run.evidence.invocationId !== run.checkerInvocationId) ||
    run.inputHash !== digest(run.origin.input) || run.configurationHash !== digest({ gate: run.gate, targets: run.targets }))
    throw new WorkflowGateRepairError(`Gate ${id} lost its original result binding or evidence`);
  const eligible = gateMatchingTargets(run.gate, run.targets, run.result).join(", ");
  // Scoped supervision persists at most 256 characters per missing action.
  const hint = eligible.length <= 64 ? ` (${eligible})` : " from the recorded rules";
  return `Use workflow_gate "read" for gateId "${id}", then "choose" one eligible target${hint}. Do not rerun or report the check again.`;
}

export function requireGateChoice(run: GateRun | undefined, origin: Pick<GateOrigin, "projectId" | "sourceRunId" | "scopeId">, gateId: string): GateRun & { selectedTarget: string } {
  if (!run || run.id !== gateRunId(origin, gateId) || !["selected", "delivered"].includes(run.status) || !run.selectedTarget || !run.evidence)
    throw new Error(`Gate ${gateId} has no confirmed result and selected path for this execution${run?.error ? `: ${run.error}` : ""}`);
  if (run.inputHash !== digest(run.origin.input) || run.configurationHash !== digest({ gate: run.gate, targets: run.targets }) ||
    !gateMatchingTargets(run.gate, run.targets, run.result).includes(run.selectedTarget)) throw new Error("Gate execution binding is inconsistent");
  return run as GateRun & { selectedTarget: string };
}
export const GATE_INPUT_SOURCE = "workflow-gate-inputs";
const INLINE_GATE_RESULT_BYTES = 8192;

function verifierFeedback(run: GateRun): string {
  // Some checkers echo the original input, including the inbox. Only
  // substitute an exact copy in the display, never in the recorded result.
  const input = run.origin.input;
  let echoed = false;
  const result = JSON.stringify(run.result, (_key, value) => {
    if (value && typeof value === "object" && isDeepStrictEqual(value, input)) {
      echoed = true;
      return { gateInputRef: run.id };
    }
    return value;
  });
  if (!result || Buffer.byteLength(result) <= INLINE_GATE_RESULT_BYTES)
    return `Verifier result${echoed ? " (echoed input referenced)" : ""}: ${result}`;

  // Keep complete fields only. A clipped string can reverse a correction.
  const fields: Record<string, unknown> = {};
  if (run.result && typeof run.result === "object" && !Array.isArray(run.result)) {
    const record = JSON.parse(result);
    for (const key of ["status", "verdict", "reason", "instructions", "feedback", "evidence"]) {
      if (Object.hasOwn(record, key) && Buffer.byteLength(JSON.stringify({ ...fields, [key]: record[key] })) <= INLINE_GATE_RESULT_BYTES)
        fields[key] = record[key];
    }
  }
  return `Verifier result exceeds the inline budget. Read the complete result before acting.${
    Object.keys(fields).length ? ` Selected fields: ${JSON.stringify(fields)}` : ""}`;
}

/** A successor's inbox becomes the next Gate's frozen input. Never inline
 * that input again. The journal retains the exact input, result and proof. */
export function gateFeedback(run: GateRun): string {
  const source = run.selectedTarget ? GATE_INPUT_SOURCE : "workflow-gates";
  return [
    `Gate ${run.gate.name} (${run.id})`,
    `Selected path: ${run.selectedTarget ?? "awaiting decision"}`,
    verifierFeedback(run),
    `Evidence: ${JSON.stringify(run.evidence)}`,
    `Read the original task, full result and evidence on demand from context source "${source}" by Gate run ID.`
  ].join("\n");
}

/** A repair of the original code check can return its result to a separate decision Agent. */
export function codeGateRepairRequirement(run: GateRun): string | undefined {
  const id = run.gate.id;
  if (run.status === "prepared") return `Prepare code Gate "${id}" with workflow_gate and report its actual complete Shell output. If no completed check is available, run its frozen verifier with the original input in the original workspace.`;
  if (run.status === "running" || run.status === "error")
    throw new WorkflowGateRepairError(`Code Gate ${id} requires reconciliation: ${run.error ?? "the original Shell call has an unknown outcome"}`);
  if (!run.evidence?.callId || !run.evidence.invocationId || !run.evidence.eventId || !run.evidence.harnessId ||
    !run.evidence.outputHash || run.result === undefined || run.inputHash !== digest(run.origin.input) ||
    run.configurationHash !== digest({ gate: run.gate, targets: run.targets }))
    throw new WorkflowGateRepairError(`Code Gate ${id} lost its original input, configuration or native Shell evidence`);
  const eligible = gateMatchingTargets(run.gate, run.targets, run.result);
  if (run.status === "result") return run.executorAgentId === run.decisionAgentId
    ? `Read code Gate "${id}" and use workflow_gate operation "choose" with one eligible target: ${eligible.join(", ")}.` : undefined;
  if (!run.selectedTarget || !eligible.includes(run.selectedTarget))
    throw new WorkflowGateRepairError(`Code Gate ${id} has no eligible selected target`);
}

/** Gate standards and outgoing paths are user-owned, including during an
 * otherwise authorized Main workflow edit. */
export function assertAgentGateConfigurationUnchanged(before: AgentOrchestrationTemplate, after: AgentOrchestrationTemplate): void {
  const bindings = (graph: AgentOrchestrationTemplate) => (graph.gates ?? []).map(gate => ({ gate,
    routes: (gate.groupId ? graph.scopedWorkflow?.groups.find(group => group.id === gate.groupId)?.workflow.routes : graph.routes)?.[gate.id] }));
  if (!isDeepStrictEqual(bindings(before), bindings(after))) throw new Error("Only the user may change Gate checks, rules, decision Agents or outgoing paths");
}
