import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sameDurableSession } from "./control-result-receipts.js";
import { validateSessionRef } from "./harness-runtime/session-ref.js";
import { contentText } from "./harness-runtime/official-event-bridge.js";
import type { SessionRef } from "./harness-runtime/contracts.js";
import type { AgentRunRequest, CollaborationExecutionContext } from "./types.js";

export interface MainAssistanceOrigin {
  projectId: string; agentId: string; taskId: string; invocationId: string; session: SessionRef;
  executionContext?: CollaborationExecutionContext;
}
interface MainMessageRecord {
  id: string; version: number; question: string;
  status: "queued" | "processing" | "replied" | "failed" | "unknown";
  main?: { invocationId: string; epoch: number; writerEpoch: number; inputId: string; text: string; session?: SessionRef;
    receivedAt?: string; eventId?: string; stoppedAt?: string };
  reply?: { text: string; callId: string; invocationId: string; savedAt: string };
  error?: string; createdAt: string; updatedAt: string;
}
export interface MainAssistanceRecord extends MainMessageRecord {
  origin: MainAssistanceOrigin; callId: string;
  delivery?: { status: "queued" | "offered" | "received" | "late" | "unknown"; inputId?: string;
    invocationId?: string; session?: SessionRef; text?: string; eventId?: string; receivedAt?: string; reason?: string };
}
export interface MainConversationRecord extends MainMessageRecord {
  origin: { kind: "user"; projectId: string };
  requestId?: string;
  offered?: Pick<NonNullable<MainMessageRecord["main"]>, "inputId" | "invocationId" | "text" | "session" | "receivedAt" | "eventId">;
}
export type MainInboxRecord = MainAssistanceRecord | MainConversationRecord;
export function isUserConversation(record: MainInboxRecord): record is MainConversationRecord {
  return "kind" in record.origin && record.origin.kind === "user";
}
export function conversationView(record: MainConversationRecord, receipts?: import("./internal/shared/main-conversation.js").MainConversationReceipt[]) {
  return { id: record.id, message: record.question, createdAt: record.createdAt, status: record.status,
    receivedAt: (record.main ?? record.offered)?.receivedAt, reply: record.reply?.text, error: record.error,
    ...(receipts?.length ? { receipts } : {}) };
}
export function conversationId(projectId: string, key: string): string { return `chat_${hash([projectId, key])}`; }
export function conversationWorkflowRequestId(invocationId: string): string {
  return `main-conversation-workflow:${invocationId}`;
}
export function conversationPrompt(record: MainConversationRecord): string {
  return [
    `User message ${record.id}\n${record.question}\nEnd of user message ${record.id}`,
    "Respond in the user's language using reply_to_user with this messageId. Answer ordinary questions directly.",
    "For progress, read the actual tasks and live invocations with state_list and state_get.",
    "For an assignment on a currently authorized route use its routing tool. For future work, a model switch or a review step, use the authorized apply_workflow tool to place the assignment, model and route at the requested boundary. Preserve work already in flight. Clarify an unspecified model or assignment if this conversation does not identify it.",
    "For an explicit stop, read the exact active agentId and invocationId and await state_stop_agent.",
    "Use the tool receipt to identify the affected task and when the change takes effect. Distinguish queued work, pending and applied configuration, and actual execution. Explain tool errors, including missing authority."
  ].join("\n");
}
export interface MainAssistanceJournal {
  list(projectId: string): Promise<MainAssistanceRecord[]>;
  prepareDelivery(current: MainAssistanceOrigin, inputId: string): Promise<string>;
  failDelivery(current: MainAssistanceOrigin, inputId: string, reason: string): Promise<void>;
  observeInput(projectId: string, agentId: string, invocationId: string, session: SessionRef, event: Record<string, unknown>): Promise<void>;
  save(record: MainAssistanceRecord, expectedVersion: number): Promise<MainAssistanceRecord>;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const mainAssistanceRequestSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("request"), question: z.string().trim().min(1).max(16_000), requestId: z.string().min(1).max(128) }).strict(),
  z.object({ operation: z.literal("list") }).strict(),
  z.object({ operation: z.literal("read"), requestId: z.string().min(1).max(128) }).strict(),
  z.object({ operation: z.literal("reply"), requestId: z.string().min(1).max(128), text: z.string().trim().min(1).max(24_000) }).strict()
]);
export const userReplySchema = z.object({
  messageId: z.string().min(1).max(128), text: z.string().trim().min(1).max(100_000)
}).strict();

export async function dispatchMainInboxRequest(request: Pick<AgentRunRequest, "onMainAssistanceRequest" | "onReplyToUser">, value: unknown, callId: string) {
  if (value && typeof value === "object" && "operation" in value && value.operation === "reply_user") {
    if (!request.onReplyToUser) throw new Error("Only the receiving Main invocation can reply to a user");
    const { operation, ...args } = value;
    const { messageId, text } = userReplySchema.parse(args);
    return request.onReplyToUser(messageId, text, callId);
  }
  if (!request.onMainAssistanceRequest) throw new Error("Main assistance is unavailable in this task");
  return request.onMainAssistanceRequest(value, callId);
}

export function assistancePrompt(record: MainAssistanceRecord): string {
  return `Main assistance request ${record.id}\nFrom Agent ${record.origin.agentId}, original task ${record.origin.taskId}.\n${record.question}\n\nReply with main_assistance operation=reply, requestId=${record.id}. Use your authorized native tools when useful. This request does not authorize routing, reassignment, Workflow edits, Gate changes or project completion. The requester continues its original task independently. State any inability to resolve the question in your reply.`;
}
export function assistanceUpdate<T extends MainInboxRecord>(record: T, change: Partial<NoInfer<T>>): T {
  return { ...record, ...change, version: record.version + 1, updatedAt: new Date().toISOString() };
}
export async function enqueueMainAssistance(journal: MainAssistanceJournal, origin: MainAssistanceOrigin, value: unknown, callId: string): Promise<MainAssistanceRecord> {
  const request = mainAssistanceRequestSchema.parse(value);
  if (request.operation !== "request") throw new Error("Expected an explicit Main assistance request");
  if (origin.agentId === "main") throw new Error("Main cannot request assistance from itself");
  if (!callId || !origin.taskId || !origin.invocationId || !validateSessionRef(origin.session).valid || !origin.session.durable)
    throw new Error("Main assistance requires the original logical task and actual durable native Session");
  const id = `assist_${hash([origin.projectId, origin.agentId, origin.taskId, request.requestId])}`;
  const existing = (await journal.list(origin.projectId)).find(item => item.id === id);
  if (existing) {
    if (existing.question !== request.question || existing.origin.agentId !== origin.agentId ||
      existing.origin.taskId !== origin.taskId || !sameDurableSession(existing.origin.session, origin.session))
      throw new Error("Main assistance requestId already belongs to another immutable request");
    return existing;
  }
  const timestamp = new Date().toISOString();
  return journal.save({ id, version: 1, origin: structuredClone(origin), callId, question: request.question,
    status: "queued", createdAt: timestamp, updatedAt: timestamp }, 0);
}
export function sameAssistanceTask(origin: MainAssistanceOrigin, current: MainAssistanceOrigin): boolean {
  return origin.projectId === current.projectId && origin.agentId === current.agentId && origin.taskId === current.taskId &&
    sameDurableSession(origin.session, current.session);
}
export function assistanceDeliveryText(record: MainAssistanceRecord): string {
  if (!record.reply) throw new Error("Main assistance has no reply to deliver");
  return `Main assistance reply ${record.id}\nOriginal request: ${record.question}\nMain reply: ${record.reply.text}\nThis answer belongs to original task ${record.origin.taskId}. It supplements your existing work; it does not replace your input, undo work, change your route or complete your task.`;
}
export async function prepareAssistanceDelivery(journal: MainAssistanceJournal, current: MainAssistanceOrigin, inputId: string): Promise<string> {
  return journal.prepareDelivery(current, inputId);
}
export async function observeAssistanceInput(journal: MainAssistanceJournal, projectId: string, agentId: string, invocationId: string,
  session: SessionRef, event: Record<string, unknown>): Promise<void> {
  return journal.observeInput(projectId, agentId, invocationId, session, event);
}
export function assistanceReceiptChange(record: MainAssistanceRecord, agentId: string, invocationId: string,
  session: SessionRef, event: Record<string, unknown>): Partial<MainAssistanceRecord> | undefined {
  const message = nativeMainMessageText(invocationId, session, event);
  if (!message) return;
  if (event.kind === "user.message" && agentId === "main" && record.main?.invocationId === invocationId && !record.main.receivedAt && message.includes(record.main.text)) {
    return { main: { ...record.main, session: structuredClone(session), receivedAt: new Date().toISOString(), eventId: String(event.eventId) } };
  }
  if (agentId === record.origin.agentId && record.delivery && ["offered", "unknown", "late"].includes(record.delivery.status) && record.delivery.invocationId === invocationId &&
    record.delivery.session && sameDurableSession(record.delivery.session, session) && record.delivery.text && message.includes(record.delivery.text)) {
    return { delivery: { ...record.delivery, status: "received", receivedAt: new Date().toISOString(), eventId: String(event.eventId) } };
  }
}
export function nativeMainMessageText(invocationId: string, session: SessionRef, event: Record<string, unknown>): string | undefined {
  if (event.invocationId !== invocationId || event.harnessId !== session.harnessId || typeof event.eventId !== "string") return;
  const tool = event.tool as { outputPreview?: unknown; truncated?: boolean; isError?: boolean } | undefined;
  let message = event.kind === "user.message" && typeof event.message === "string" ? event.message
    : event.kind === "tool.completed" && tool && !tool.truncated && !tool.isError && typeof tool.outputPreview === "string" ? tool.outputPreview : undefined;
  if (!message) return;
  if (event.kind === "tool.completed" && message.trimStart().startsWith("{")) {
    // Codex preserves the MCP result envelope; Pi exposes its text content.
    try {
      const result = JSON.parse(message) as { content?: unknown };
      message = contentText(result.content) || message;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return message;
}
export function assertAssistanceImmutable(previous: MainAssistanceRecord, next: MainAssistanceRecord): void {
  for (const key of ["id", "origin", "callId", "question", "createdAt"] as const)
    if (!isDeepStrictEqual(previous[key], next[key])) throw new Error(`Main assistance ${key} is immutable`);
  if (previous.reply && !isDeepStrictEqual(previous.reply, next.reply)) throw new Error("Main assistance reply is immutable");
}
