import {
  boundedPreview,
  contentText,
  eventArray,
  eventRecord,
  eventString,
  nativeUserNoticeFromResult,
  normalizedUsage,
  safeEventText,
  type HarnessEventDraft,
  type OfficialEventMapper
} from "../official-event-bridge.js";

const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "command_status",
  "send_command_input",
  "bash",
  "shell",
  "exec_command",
  "shell_command"
]);

const FILE_TOOL_NAMES = new Set([
  "read_file",
  "write_file",
  "edit_file",
  "view_file",
  "create_file",
  "replace_file_content",
  "multi_replace_file_content",
  "list_dir",
  "find_by_name",
  "grep_search"
]);

const WEB_TOOL_NAMES = new Set([
  "search_web",
  "read_url_content",
  "web_search",
  "web_fetch"
]);

function inferToolType(
  name: string,
  kind: string | undefined
): "shell" | "mcp" | "file" | "web" | "other" {
  if (kind === "execute" || SHELL_TOOL_NAMES.has(name)) return "shell";
  if (name.startsWith("mcp_") || name === "call_mcp_tool") return "mcp";
  if (kind === "read" || kind === "edit" || FILE_TOOL_NAMES.has(name)) return "file";
  if (kind === "fetch" || WEB_TOOL_NAMES.has(name)) return "web";
  return "other";
}

function normalizeShellInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const command = typeof record.command === "string"
    ? record.command
    : typeof record.CommandLine === "string"
      ? record.CommandLine
      : typeof record.commandLine === "string"
        ? record.commandLine
        : typeof record.cmd === "string"
          ? record.cmd
          : undefined;
  if (command !== undefined && record.command === undefined) {
    return { ...record, command };
  }
  return record;
}

function extractToolOutputText(update: Record<string, unknown>): {
  text: string;
  exitCode?: number;
  hasErrorField: boolean;
} {
  const rawOutput = update.rawOutput;
  let exitCode: number | undefined;
  let hasErrorField = false;
  if (typeof rawOutput === "string") {
    return { text: rawOutput, hasErrorField: false };
  }
  const outputObj = eventRecord(rawOutput);
  if (outputObj) {
    if (typeof outputObj.exit_code === "number" && Number.isFinite(outputObj.exit_code)) {
      exitCode = outputObj.exit_code;
    } else if (typeof outputObj.exitCode === "number" && Number.isFinite(outputObj.exitCode)) {
      exitCode = outputObj.exitCode;
    }
    if (outputObj.error !== undefined && outputObj.error !== null && outputObj.error !== false) {
      hasErrorField = true;
    }
    if (typeof outputObj.output === "string") {
      return { text: outputObj.output, exitCode, hasErrorField };
    }
    if (typeof outputObj.error === "string") {
      return { text: outputObj.error, exitCode, hasErrorField: true };
    }
  }
  const contentBlocks = eventArray(update.content);
  if (contentBlocks.length > 0) {
    const parts: string[] = [];
    for (const block of contentBlocks) {
      const record = eventRecord(block);
      if (!record) continue;
      if (typeof record.text === "string") {
        parts.push(record.text);
        continue;
      }
      const nested = eventRecord(record.content);
      if (nested && typeof nested.text === "string") {
        parts.push(nested.text);
        continue;
      }
      const fallback = contentText(record.content ?? record);
      if (fallback) parts.push(fallback);
    }
    if (parts.length > 0) {
      return { text: parts.join("\n"), exitCode, hasErrorField };
    }
  }
  if (rawOutput !== undefined) {
    return { text: contentText(rawOutput) || JSON.stringify(rawOutput), exitCode, hasErrorField };
  }
  return { text: "", exitCode, hasErrorField };
}

function extractMcpServer(name: string, input: unknown): string | undefined {
  if (name === "call_mcp_tool") {
    const record = eventRecord(input);
    return eventString(record?.ServerName ?? record?.serverName ?? record?.server);
  }
  if (name.startsWith("mcp_")) {
    const rest = name.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0) return rest.slice(0, sep);
  }
  return undefined;
}

function unwrapAcpContentNotice(update: Record<string, unknown>, extractedText: string): { nativeUserNotice?: string } {
  const fromRaw = nativeUserNoticeFromResult(update.rawOutput);
  if (fromRaw.nativeUserNotice) return fromRaw;
  const contentBlocks = eventArray(update.content);
  if (contentBlocks.length > 0) {
    const unwrapped = contentBlocks.map((block) => {
      const record = eventRecord(block);
      return eventRecord(record?.content) ?? block;
    });
    const fromContent = nativeUserNoticeFromResult(unwrapped);
    if (fromContent.nativeUserNotice) return fromContent;
  }
  if (extractedText) {
    const lines = extractedText.split(/\r?\n/);
    const idx = lines.findIndex((line) => line.startsWith("User message chat_"));
    if (idx >= 0) {
      return { nativeUserNotice: lines.slice(idx).join("\n") };
    }
  }
  return {};
}

/** Map Antigravity ACP JSON-RPC frames to canonical ScienceEvolve events. */
export function agyOfficialEventMapper(expectedSessionId?: string): OfficialEventMapper {
  let boundSessionId = expectedSessionId;
  let seq = 0;
  const startedTools = new Set<string>();
  const toolNames = new Map<string, string>();
  const toolTypes = new Map<string, "shell" | "mcp" | "file" | "web" | "other">();

  return (frame, protocol = "gemini"): HarnessEventDraft[] => {
    const method = eventString(frame.method);
    const params = eventRecord(frame.params);

    if (method === "scienceevolve/acp.turn_completed") {
      const sessionId = eventString(params?.sessionId);
      if (boundSessionId && sessionId && sessionId !== boundSessionId) return [];
      const text = safeEventText(params?.text);
      const usage = normalizedUsage(params?.usage, protocol);
      const itemId = `agy:${boundSessionId ?? sessionId ?? "session"}:turn:${++seq}`;
      return [
        ...(text ? [{
          kind: "assistant.message" as const,
          sourceType: "session/prompt",
          itemId,
          message: text
        }] : []),
        ...(usage ? [{
          kind: "usage" as const,
          sourceType: "session/prompt.usage",
          itemId,
          usage
        }] : [])
      ];
    }

    if (method !== "session/update" || !params) return [];
    const sessionId = eventString(params.sessionId);
    if (!boundSessionId && sessionId) boundSessionId = sessionId;
    if (boundSessionId && sessionId && sessionId !== boundSessionId) return [];

    const update = eventRecord(params.update);
    if (!update) return [];
    const sessionUpdate = eventString(update.sessionUpdate) ?? "session/update";
    const itemId = `agy:${boundSessionId ?? "session"}:${++seq}`;

    if (sessionUpdate === "agent_message_chunk") {
      const content = eventRecord(update.content);
      const text = content?.type === "text" ? safeEventText(content.text) : safeEventText(update.text);
      return text ? [{ kind: "assistant.delta", sourceType: sessionUpdate, itemId, message: text }] : [];
    }

    if (sessionUpdate === "agent_thought_chunk") {
      // Hidden reasoning stays body-free activity per Harness contract.
      return [{ kind: "activity", sourceType: sessionUpdate, itemId }];
    }

    if (sessionUpdate === "user_message_chunk") {
      const content = eventRecord(update.content);
      const text = content?.type === "text" ? safeEventText(content.text) : safeEventText(update.text);
      return text ? [{ kind: "user.message", sourceType: sessionUpdate, itemId, message: text }] : [];
    }

    if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
      const callId = eventString(update.toolCallId)?.trim();
      if (!callId) return [];
      const rawName = eventString(update.name)?.trim();
      const name = rawName || toolNames.get(callId) || eventString(update.title)?.trim() || "tool";
      const kind = eventString(update.kind);
      const toolType = toolTypes.get(callId) ?? inferToolType(name, kind);
      const status = eventString(update.status)?.toLowerCase() ?? "in_progress";
      const rawInput = update.rawInput !== undefined ? update.rawInput : update.args;
      const input = toolType === "shell" ? normalizeShellInput(rawInput) : rawInput;
      const server = toolType === "mcp" ? extractMcpServer(name, input) : undefined;

      const isTerminalSuccess = status === "completed";
      const isTerminalFailure = status === "failed" || status === "error" || status === "cancelled" || status === "canceled";

      if (isTerminalSuccess || isTerminalFailure) {
        const extracted = extractToolOutputText(update);
        const failed = isTerminalFailure || extracted.hasErrorField ||
          (typeof extracted.exitCode === "number" && extracted.exitCode !== 0);
        const bounded = boundedPreview(extracted.text);
        const drafts: HarnessEventDraft[] = [];
        if (!startedTools.has(callId)) {
          drafts.push({
            kind: "tool.started",
            sourceType: sessionUpdate,
            itemId: `${itemId}:start`,
            message: name,
            tool: {
              callId,
              name,
              ...(server ? { server } : {}),
              toolType,
              status: "started",
              ...(input !== undefined ? { input } : {})
            }
          });
        }
        startedTools.delete(callId);
        toolNames.delete(callId);
        toolTypes.delete(callId);
        drafts.push({
          ...(!failed && bounded.truncated
            ? unwrapAcpContentNotice(update, extracted.text)
            : {}),
          kind: failed ? "tool.failed" : "tool.completed",
          sourceType: sessionUpdate,
          itemId,
          message: name,
          tool: {
            callId,
            name,
            ...(server ? { server } : {}),
            toolType,
            status: failed ? "failed" : "completed",
            ...(input !== undefined ? { input } : {}),
            outputPreview: bounded.text,
            ...(bounded.outputEstimate !== undefined && { outputEstimate: bounded.outputEstimate }),
            truncated: bounded.truncated,
            ...(failed ? { isError: true } : {})
          }
        });
        return drafts;
      }

      const alreadyStarted = startedTools.has(callId);
      startedTools.add(callId);
      toolNames.set(callId, name);
      toolTypes.set(callId, toolType);
      return [{
        kind: alreadyStarted ? "tool.updated" : "tool.started",
        sourceType: sessionUpdate,
        itemId,
        message: name,
        tool: {
          callId,
          name,
          ...(server ? { server } : {}),
          toolType,
          status: alreadyStarted ? "updated" : "started",
          ...(input !== undefined ? { input } : {})
        }
      }];
    }

    if (
      sessionUpdate === "usage_update" ||
      sessionUpdate === "session_info_update" ||
      sessionUpdate === "config_option_update" ||
      sessionUpdate === "available_commands_update" ||
      sessionUpdate === "current_mode_update"
    ) {
      return [{ kind: "lifecycle", sourceType: sessionUpdate, itemId, message: sessionUpdate }];
    }

    return [];
  };
}
