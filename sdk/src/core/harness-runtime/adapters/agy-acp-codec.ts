import type { AgentRunResult } from "../../types.js";
import type {
  ResidentActivitySignal,
  ResidentKnownUsage,
  ResidentProtocolObservation,
  SessionRef
} from "../contracts.js";
import { HarnessRuntimeError, SessionResumeError } from "../errors.js";
import { NATIVE_PROCESS_SUPPORT_ENV } from "../native-processes.js";
import type {
  ResidentProtocolCodec,
  ResidentProtocolConnection
} from "../resident-native-driver.js";
import type { AdapterMcpRow } from "./adapter-utils.js";
import { hydrateAgyToolOutput } from "./agy-native-input-history.js";

const BENIGN_ACP_UPDATES = new Set([
  "config_option_update",
  "available_commands_update",
  "session_info_update",
  "usage_update",
  "current_mode_update"
]);

const RESUME_STARTUP_ACP_UPDATES = new Set([
  ...BENIGN_ACP_UPDATES,
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "plan"
]);

export interface AcpMcpServerEntry {
  name: string;
  type?: "http";
  url?: string;
  headers?: Array<{ name: string; value: string }>;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AgyAcpCodecOptions {
  cwd: string;
  home?: string;
  mcpRows: readonly AdapterMcpRow[];
  systemPromptAppend?: string;
  preferredModel?: string;
  preferredThoughtLevel?: string;
  readOnlyExplainer?: boolean;
}

function maybeRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function maybeString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function maybeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function acpError(message: string, cause?: unknown): HarnessRuntimeError {
  return new HarnessRuntimeError(
    "HARNESS_CONTRACT_VIOLATION",
    message,
    { harnessId: "agy" },
    { source: "adapter", cause: cause instanceof Error ? cause : undefined }
  );
}

/** Convert ScienceEvolve Adapter MCP rows into ACP session/new mcpServers entries. */
export function toAcpMcpServers(rows: readonly AdapterMcpRow[]): AcpMcpServerEntry[] {
  return rows.map((row) => {
    if (row.transport === "stdio") {
      const envEntries = Object.entries({
        ...(row.env ?? {}),
        [NATIVE_PROCESS_SUPPORT_ENV]: "1",
        // Antigravity ACP injects top-level required `toolSummary` into every MCP tool schema
        // without injecting it into `anyOf`/`oneOf` branches that enforce `additionalProperties: false`.
        SCIENCEEVOLVE_MCP_ALLOW_TOOL_SUMMARY: "1"
      }).map(([name, value]) => ({ name, value }));
      return {
        name: row.name,
        command: row.command,
        args: [...row.args],
        env: envEntries
      };
    }
    return {
      name: row.name,
      type: "http",
      url: row.url,
      headers: Object.entries(row.headers ?? {}).map(([name, value]) => ({ name, value }))
    };
  });
}

/**
 * Fail-closed guard: in gateway-only mode (`gemini-api-key`), Antigravity ACP
 * must never attach to a personal/enterprise subscription tier (`_meta.antigravity.tier`).
 */
export function assertNoPersonalAntigravityTier(
  result: Record<string, unknown> | undefined
): void {
  const meta = maybeRecord(result?._meta);
  const agyMeta = maybeRecord(meta?.antigravity);
  if (agyMeta?.tier) {
    throw acpError(
      "Antigravity ACP attached to a personal account tier instead of the isolated Gateway API key route"
    );
  }
}

export function selectAcpConfigValues(
  result: Record<string, unknown> | undefined,
  preferredModel?: string,
  preferredThoughtLevel = "high"
): { model?: string; thoughtLevel?: string } {
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : [];
  let selectedModel: string | undefined;
  let selectedThoughtLevel: string | undefined;
  for (const rawOption of configOptions) {
    const option = maybeRecord(rawOption);
    if (!option) continue;
    const id = maybeString(option.id);
    const values = Array.isArray(option.options)
      ? option.options
        .map((item) => maybeString(maybeRecord(item)?.value))
        .filter((value): value is string => Boolean(value))
      : [];
    if (!values.length) continue;
    if (id === "model") {
      if (preferredModel && values.includes(preferredModel)) {
        selectedModel = preferredModel;
      } else if (values.includes("gemini-3.1-pro")) {
        selectedModel = "gemini-3.1-pro";
      } else {
        selectedModel = values[0];
      }
    } else if (id === "thought_level") {
      if (preferredThoughtLevel && values.includes(preferredThoughtLevel)) {
        selectedThoughtLevel = preferredThoughtLevel;
      } else if (values.includes("high")) {
        selectedThoughtLevel = "high";
      } else {
        selectedThoughtLevel = values[0];
      }
    }
  }
  return { model: selectedModel, thoughtLevel: selectedThoughtLevel };
}

export function pickAcpPermissionOption(
  params: Record<string, unknown> | undefined,
  readOnlyExplainer: boolean
): string | undefined {
  const options = Array.isArray(params?.options) ? params.options : [];
  const parsed = options
    .map((entry) => maybeRecord(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  if (!parsed.length) return undefined;

  if (readOnlyExplainer) {
    const toolCall = maybeRecord(params?.toolCall);
    const kind = maybeString(toolCall?.kind)?.toLowerCase();
    const allow = kind === "read" || kind === "search";
    const desiredKinds = allow
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
    for (const targetKind of desiredKinds) {
      const match = parsed.find((item) => maybeString(item.kind) === targetKind);
      if (match && maybeString(match.optionId)) return maybeString(match.optionId);
    }
  } else {
    for (const targetKind of ["allow_always", "allow_once"]) {
      const match = parsed.find((item) => maybeString(item.kind) === targetKind);
      if (match && maybeString(match.optionId)) return maybeString(match.optionId);
    }
  }
  return maybeString(parsed[0]?.optionId);
}

function acpKnownUsage(raw: unknown): ResidentKnownUsage | undefined {
  const usage = maybeRecord(raw);
  if (!usage) return undefined;
  const inputTokens = maybeNumber(usage.inputTokens ?? usage.input_tokens);
  const outputTokens = maybeNumber(usage.outputTokens ?? usage.output_tokens);
  const totalTokens = maybeNumber(usage.totalTokens ?? usage.total_tokens);
  const cachedInputTokens = maybeNumber(
    usage.cachedReadTokens ?? usage.cacheReadTokens ?? usage.cached_input_tokens
  );
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {})
  };
}

function isBenignAcpFrame(
  frame: Readonly<Record<string, unknown>>,
  sessionId?: string,
  allowResumeStartup = false
): boolean {
  if (frame.id !== undefined || frame.method !== "session/update") return false;
  const params = maybeRecord(frame.params);
  if (sessionId && params?.sessionId !== sessionId) return false;
  const update = maybeRecord(params?.update);
  const kind = maybeString(update?.sessionUpdate);
  const allowed = allowResumeStartup ? RESUME_STARTUP_ACP_UPDATES : BENIGN_ACP_UPDATES;
  return Boolean(kind && allowed.has(kind));
}

export function agyResidentObservation(
  frame: Readonly<Record<string, unknown>>
): ResidentProtocolObservation | undefined {
  if (frame.method === "scienceevolve/acp.turn_completed") {
    const params = maybeRecord(frame.params);
    const usage = acpKnownUsage(params?.usage);
    return {
      activities: [{ kind: "model", phase: "completed" }],
      ...(usage ? { usage } : {})
    };
  }
  if (frame.method !== "session/update") return undefined;
  const params = maybeRecord(frame.params);
  const update = maybeRecord(params?.update);
  const kind = maybeString(update?.sessionUpdate);
  if (!kind) return undefined;
  if (kind === "agent_message_chunk") {
    return { activities: [{ kind: "model", phase: "delta" }] };
  }
  if (kind === "agent_thought_chunk") {
    return { activities: [{ kind: "heartbeat" }] };
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    const callId = maybeString(update?.toolCallId);
    if (!callId) return undefined;
    const status = maybeString(update?.status)?.toLowerCase() ?? "in_progress";
    const name = maybeString(update?.name);
    const rawOutput = maybeRecord(update?.rawOutput);
    const exitCode = maybeNumber(rawOutput?.exit_code ?? rawOutput?.exitCode);
    const phase: "started" | "updated" | "completed" | "failed" =
      status === "failed" || status === "error" || status === "cancelled" || status === "canceled" ||
      (exitCode !== undefined && exitCode !== 0)
        ? "failed"
        : status === "completed"
          ? "completed"
          : kind === "tool_call"
            ? "started"
            : "updated";
    return {
      activities: [{
        kind: "tool",
        phase,
        callId,
        ...(name ? { name } : {})
      }]
    };
  }
  return undefined;
}

async function rpcResult(
  connection: ResidentProtocolConnection,
  id: number,
  label: string
): Promise<Record<string, unknown>> {
  const response = await connection.next((frame) => frame.id === id, label);
  if (response.error !== undefined) {
    const errObj = maybeRecord(response.error);
    const detail = maybeString(errObj?.message) ?? JSON.stringify(response.error);
    throw acpError(`${label} failed: ${detail}`);
  }
  const result = maybeRecord(response.result);
  if (!result) throw acpError(`${label} returned an invalid JSON-RPC result`);
  return result;
}

/** Resident ACP JSON-RPC 2.0 codec for Antigravity CLI (`agy acp --stdio`). */
export function agyAcpCodec(options: AgyAcpCodecOptions): ResidentProtocolCodec {
  let activeSessionId: string | undefined;
  let turnComplete = false;
  let resumeStartupWindow = false;
  const consumedTranscriptSteps = new Set<number>();

  return {
    protocol: "agy-acp-json-rpc",
    allocatesNativeSessionId: true,
    recoveryStrategy: "native-session-resume",
    observe: agyResidentObservation,
    completionTail: {
      isComplete: () => turnComplete,
      accept: (frame, session) => isBenignAcpFrame(frame, activeSessionId ?? session.nativeId)
    },

    async initialize(connection, session) {
      const initId = connection.requestId();
      await connection.send({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {}
        }
      });
      const initResult = await rpcResult(connection, initId, "Antigravity ACP initialize");
      const agentInfo = maybeRecord(initResult.agentInfo);
      const serverName = maybeString(agentInfo?.name);
      if (!serverName || !serverName.toLowerCase().includes("antigravity")) {
        throw acpError(`Unexpected ACP server identity: ${serverName ?? "missing"}`);
      }

      // Lock 2: explicitly authenticate with gemini-api-key (never OAuth keyring).
      const authId = connection.requestId();
      await connection.send({
        jsonrpc: "2.0",
        id: authId,
        method: "authenticate",
        params: { methodId: "gemini-api-key" }
      });
      await rpcResult(connection, authId, "Antigravity ACP authenticate");

      const mcpServers = toAcpMcpServers(options.mcpRows);
      const eagerMcpServers = mcpServers.map((server) => server.name);
      const agyMeta: Record<string, unknown> = {
        ...(eagerMcpServers.length ? { eagerMcpServers } : {}),
        ...(options.systemPromptAppend
          ? { systemPrompt: { append: options.systemPromptAppend } }
          : {})
      };
      const metaBlock = Object.keys(agyMeta).length ? { _meta: { antigravity: agyMeta } } : {};

      const resume = Boolean(session.resumedAt && !session.nativeId.startsWith("pending:"));
      let sessionResult: Record<string, unknown>;
      if (resume) {
        const resumeId = connection.requestId();
        await connection.send({
          jsonrpc: "2.0",
          id: resumeId,
          method: "session/resume",
          params: {
            sessionId: session.nativeId,
            cwd: options.cwd,
            mcpServers,
            ...metaBlock
          }
        });
        try {
          sessionResult = await rpcResult(connection, resumeId, "Antigravity ACP session/resume");
        } catch (error) {
          throw new SessionResumeError("agy", session.nativeId, {
            cause: error instanceof Error ? error : undefined
          });
        }
        // Lock 4: fail-closed check against personal subscription tier.
        assertNoPersonalAntigravityTier(sessionResult);
        const resumedId = maybeString(sessionResult.sessionId) ?? session.nativeId;
        if (resumedId !== session.nativeId) {
          throw new SessionResumeError("agy", session.nativeId);
        }
        activeSessionId = session.nativeId;
        resumeStartupWindow = true;
      } else {
        const newId = connection.requestId();
        await connection.send({
          jsonrpc: "2.0",
          id: newId,
          method: "session/new",
          params: {
            cwd: options.cwd,
            mcpServers,
            ...metaBlock
          }
        });
        sessionResult = await rpcResult(connection, newId, "Antigravity ACP session/new");
        // Lock 4: fail-closed check against personal subscription tier.
        assertNoPersonalAntigravityTier(sessionResult);
        const openedId = maybeString(sessionResult.sessionId);
        if (!openedId || openedId.startsWith("pending:") || openedId.includes("\0")) {
          throw acpError("Antigravity ACP session/new did not return a valid sessionId");
        }
        activeSessionId = openedId;
      }

      // Pin model and thought level after BOTH session/new and session/resume.
      const desired = selectAcpConfigValues(
        sessionResult,
        options.preferredModel,
        options.preferredThoughtLevel ?? "high"
      );
      if (desired.model) {
        const setModelId = connection.requestId();
        await connection.send({
          jsonrpc: "2.0",
          id: setModelId,
          method: "session/set_config_option",
          params: {
            sessionId: activeSessionId,
            configId: "model",
            value: desired.model
          }
        });
        await rpcResult(connection, setModelId, "Antigravity ACP set model");
      }
      if (desired.thoughtLevel) {
        const setEffortId = connection.requestId();
        await connection.send({
          jsonrpc: "2.0",
          id: setEffortId,
          method: "session/set_config_option",
          params: {
            sessionId: activeSessionId,
            configId: "thought_level",
            value: desired.thoughtLevel
          }
        });
        await rpcResult(connection, setEffortId, "Antigravity ACP set thought_level");
      }

      await connection.consumeInitializationNotifications(
        (frame) => isBenignAcpFrame(frame, activeSessionId, resumeStartupWindow),
        "Antigravity ACP initialization notifications"
      );
      return { ...session, nativeId: activeSessionId };
    },

    async settleIdle(connection, session) {
      await connection.drainBufferedNotifications(async (frame) => {
        if (!isBenignAcpFrame(frame, activeSessionId ?? session.nativeId, resumeStartupWindow)) {
          const updateKind = maybeString(maybeRecord(maybeRecord(frame.params)?.update)?.sessionUpdate);
          throw acpError(
            `Antigravity ACP emitted an unexpected idle frame (${maybeString(frame.method) ?? "unknown"}${updateKind ? `:${updateKind}` : ""})`
          );
        }
      });
    },

    async submit(connection, session, turn) {
      if (!activeSessionId || session.nativeId !== activeSessionId) {
        throw acpError("Antigravity ACP SessionRef changed during resident turn");
      }
      resumeStartupWindow = false;
      turnComplete = false;
      const promptId = connection.requestId();
      connection.expectInputEcho?.(session, turn.prompt);
      await connection.send({
        jsonrpc: "2.0",
        id: promptId,
        method: "session/prompt",
        params: {
          sessionId: activeSessionId,
          prompt: [{ type: "text", text: turn.prompt }]
        }
      });

      let currentSegment = "";
      let lastNonEmptySegment = "";
      let promptResult: Record<string, unknown> | undefined;

      for (;;) {
        const frame = await connection.next(() => true, "Antigravity ACP turn event");
        // Handle server-initiated permission requests without hanging headless turns.
        if (frame.id !== undefined && frame.method === "session/request_permission") {
          const optionId = pickAcpPermissionOption(
            maybeRecord(frame.params),
            options.readOnlyExplainer === true
          );
          await connection.send({
            jsonrpc: "2.0",
            id: frame.id,
            result: optionId
              ? { outcome: { outcome: "selected", optionId } }
              : { outcome: { outcome: "cancelled" } }
          });
          continue;
        }
        if (frame.id === promptId) {
          if (frame.error !== undefined) {
            const errObj = maybeRecord(frame.error);
            const detail = maybeString(errObj?.message) ?? JSON.stringify(frame.error);
            throw acpError(`Antigravity ACP turn failed: ${detail}`);
          }
          promptResult = maybeRecord(frame.result);
          if (!promptResult) {
            throw acpError("Antigravity ACP session/prompt returned an invalid result");
          }
          break;
        }
        if (frame.id !== undefined) {
          throw acpError(`Antigravity ACP emitted an unexpected JSON-RPC request/response (${String(frame.id)})`);
        }
        if (frame.method === "session/update") {
          const params = maybeRecord(frame.params);
          if (params?.sessionId !== activeSessionId) {
            throw acpError("Antigravity ACP emitted an event for a different session");
          }
          const update = maybeRecord(params.update);
          let outboundFrame = frame;
          if (update?.sessionUpdate === "agent_message_chunk") {
            const content = maybeRecord(update.content);
            if (content?.type === "text" && typeof content.text === "string") {
              currentSegment += content.text;
            }
          } else if (update?.sessionUpdate === "tool_call") {
            if (currentSegment.trim()) {
              lastNonEmptySegment = currentSegment;
              currentSegment = "";
            }
          } else if (update?.sessionUpdate === "tool_call_update") {
            const status = maybeString(update.status)?.toLowerCase();
            const isTerminal = status === "completed" || status === "failed" || status === "error";
            if (
              isTerminal &&
              options.home &&
              update.rawOutput === undefined &&
              !Array.isArray(update.content)
            ) {
              const toolName = maybeString(update.name);
              if (toolName) {
                const hydrated = await hydrateAgyToolOutput(
                  options.home,
                  activeSessionId,
                  toolName,
                  consumedTranscriptSteps
                );
                if (hydrated !== undefined) {
                  outboundFrame = {
                    ...frame,
                    params: {
                      ...params,
                      update: {
                        ...update,
                        rawOutput: { output: hydrated }
                      }
                    }
                  };
                }
              }
            }
          }
          await connection.notify(outboundFrame, turn);
          continue;
        }
        throw acpError(`Antigravity ACP emitted an unknown notification (${maybeString(frame.method) ?? "unknown"})`);
      }

      const stopReason = maybeString(promptResult.stopReason);
      if (stopReason && stopReason !== "end_turn" && stopReason !== "max_tokens") {
        throw acpError(`Antigravity ACP turn ended with non-success stopReason: ${stopReason}`);
      }
      const handoff = (currentSegment.trim() ? currentSegment : lastNonEmptySegment).trim();
      turnComplete = true;
      await connection.notify({
        method: "scienceevolve/acp.turn_completed",
        params: {
          sessionId: activeSessionId,
          stopReason,
          usage: promptResult.usage,
          text: handoff
        }
      }, turn);

      return {
        ...(handoff ? { handoff } : {}),
        threadId: activeSessionId
      };
    },

    async close(connection, session) {
      const targetSessionId = activeSessionId ?? session.nativeId;
      if (targetSessionId && !targetSessionId.startsWith("pending:")) {
        try {
          const closeId = connection.requestId();
          await connection.send({
            jsonrpc: "2.0",
            id: closeId,
            method: "session/close",
            params: { sessionId: targetSessionId }
          });
          await rpcResult(connection, closeId, "Antigravity ACP session/close");
        } catch {
          // Best-effort graceful session close before process termination.
        }
      }
    }
  };
}
