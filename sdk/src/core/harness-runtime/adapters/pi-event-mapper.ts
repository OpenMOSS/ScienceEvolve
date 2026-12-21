import type { HarnessEventKind } from "../contracts.js";
import {
  boundedPreview,
  nativeUserNoticeFromResult,
  contentText,
  diagnosticEvent,
  eventRecord,
  eventString,
  isCanonicalToolName,
  normalizedUsage,
  safeEventText,
  type OfficialEventMapper
} from "../official-event-bridge.js";

/** Shallow mapping of Pi's official JSON-mode events. */
export const mapPiOfficialEvent: OfficialEventMapper = (event, protocol = "chat-completions") => {
  const type = eventString(event.type) ?? "unknown";
  if (type === "session" || type === "agent_start" || type === "agent_end" ||
    type === "agent_settled" || type === "turn_start" || type === "turn_end") {
    return [{ kind: "lifecycle", sourceType: type, message: type }];
  }
  if (type === "tool_execution_start" || type === "tool_execution_update" ||
    type === "tool_execution_end") {
    const status = type === "tool_execution_start"
      ? "started"
      : type === "tool_execution_update"
        ? "updated"
        : event.isError === true ? "failed" : "completed";
    const output = event.result ?? (status === "updated" ? event.partialResult : undefined);
    const result = eventRecord(output);
    const outputContent = result?.content ?? output;
    const shell = event.toolName === "bash" && status === "completed";
    const block = Array.isArray(outputContent) && outputContent.length === 1 ? eventRecord(outputContent[0]) : undefined;
    const shellText = typeof outputContent === "string" ? outputContent : block?.type === "text" ? block.text : undefined;
    const preview = shell ? (typeof shellText === "string" ? shellText : undefined) : contentText(outputContent) || output;
    const bounded = preview === undefined ? undefined : boundedPreview(preview);
    const requestedName = event.toolName;
    if (typeof requestedName !== "string") throw new Error("Pi official tool event is missing a string toolName");
    // Pi announces a model's request before checking whether the tool exists.
    // Keep the failed call observable without treating model text as a tool identity.
    const invalidName = !isCanonicalToolName(requestedName);
    if (invalidName && status !== "started" && status !== "failed") {
      throw new Error("Pi reported tool execution with an invalid toolName");
    }
    const name = invalidName ? "invalid Pi tool name" : requestedName;
    const truncation = eventRecord(eventRecord(result?.details)?.truncation);
    const callId = requiredCallId(event.toolCallId);
    return [{
      ...(status === "completed" && bounded?.truncated ? nativeUserNoticeFromResult(output) : {}),
      kind: `tool.${status}` as HarnessEventKind,
      sourceType: type,
      message: invalidName ? "Pi tool call has an invalid tool name" : name,
      tool: {
        callId,
        name,
        toolType: "other",
        status,
        ...(event.args !== undefined ? { input: event.args } : {}),
        ...(bounded ? { outputPreview: bounded.text,
          ...(bounded.outputEstimate !== undefined && { outputEstimate: bounded.outputEstimate }), truncated: bounded.truncated || truncation?.truncated === true } : {}),
        ...(status === "failed" ? { isError: true } : {})
      }
    }];
  }
  if (type === "message_update") {
    const update = eventRecord(event.assistantMessageEvent);
    if (update?.type !== "text_delta") {
      return update?.type?.toString().includes("thinking")
        ? [{ kind: "activity", sourceType: type }]
        : [];
    }
    const message = safeEventText(update.delta);
    return message ? [{ kind: "assistant.delta", sourceType: type, message }] : [];
  }
  if (type === "message_end") {
    const message = eventRecord(event.message);
    if (message?.role === "user") {
      const text = contentText(message.content);
      return text ? [{ kind: "user.message", sourceType: type, message: text }] : [];
    }
    if (message?.role !== "assistant") return [];
    const text = contentText(message.content);
    const usage = normalizedUsage(message.usage, protocol);
    return [
      ...(text ? [{ kind: "assistant.message" as const, sourceType: type, message: text }] : []),
      ...(usage ? [{ kind: "usage" as const, sourceType: type, usage }] : [])
    ];
  }
  if (type === "auto_retry_start" || type === "compaction_start") {
    return [diagnosticEvent(type, safeEventText(event.errorMessage) || type, "warning")];
  }
  return [];
};

function requiredCallId(value: unknown): string {
  const callId = eventString(value);
  if (!callId) throw new Error("Pi official tool event is missing toolCallId");
  return callId;
}
