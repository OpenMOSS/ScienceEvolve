import type { WorkflowAdjustmentStatus } from "./workflow-adjustment-contracts.js";

export function canQueueMainConversation(project: { status: string; phase?: string; archivedAt?: string }): boolean {
  return !project.archivedAt && project.phase !== "collaboration:user-cancelled" &&
    ["queued", "running", "retrying", "pausing", "paused", "interrupting", "interrupted"].includes(project.status);
}

export type MainConversationReceipt = {
  tool: "apply_workflow";
  requestId: string;
  status: WorkflowAdjustmentStatus;
  targets: string[];
  models: { agentId: string; model: string }[];
  explanation: string;
  reason?: string;
  submittedAt: string;
  effectiveAt?: string;
  appliedRevision?: number;
} | {
  tool: "state_stop_agent";
  requestId: string;
  status: "requested" | "stopped" | "failed";
  agentId: string;
  invocationId: string;
  submittedAt: string;
  effectiveAt?: string;
  reason: string;
};
