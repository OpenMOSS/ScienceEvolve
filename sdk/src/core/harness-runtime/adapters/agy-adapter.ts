import { randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import type { AgentRunResult } from "../../types.js";
import type {
  HarnessAdapter,
  HarnessAdapterContext,
  HarnessAdapterRequest,
  InvocationInputs,
  ProcessExit,
  SessionRef
} from "../contracts.js";
import {
  HarnessEventStreamError,
  HarnessRuntimeError,
  SessionResumeError
} from "../errors.js";
import { OfficialEventBridge, type OfficialEventMapper } from "../official-event-bridge.js";
import {
  boundedUtf8Suffix,
  DEFAULT_RAW_LOG_LIMIT_BYTES,
  type ManagedProcess
} from "../process-host.js";
import { BUILTIN_HARNESS_DESCRIPTORS } from "../registry.js";
import { selectedSkillInstructions } from "../selected-skills.js";
import {
  AdapterBase,
  adapterResult,
  harnessExecutableLaunch,
  prepareAdapterRuntime,
  settleAdapterCleanup,
  writeAdapterLogs,
  type AdapterRuntimeOptions
} from "./adapter-utils.js";
import {
  assertNoPersonalAntigravityTier,
  pickAcpPermissionOption,
  selectAcpConfigValues,
  toAcpMcpServers
} from "./agy-acp-codec.js";
import { agyOfficialEventMapper } from "./agy-event-mapper.js";
import { hydrateAgyToolOutput, readAgyNativeNotification } from "./agy-native-input-history.js";

const descriptor = BUILTIN_HARNESS_DESCRIPTORS.find((item) => item.id === "agy")!;
const DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS = 60_000;
const DEFAULT_AGY_TURN_IDLE_TIMEOUT_MS = 20 * 60_000;

/**
 * Prepare an isolated Antigravity home directory locked to `modelProvider: "gemini"`.
 * Both HOME and USERPROFILE are pointed here so `agy acp` never touches ~/.gemini
 * or any cached personal Google OAuth session.
 */
export async function prepareAgyHome(home: string): Promise<void> {
  const cliDir = path.join(home, ".gemini", "antigravity-cli");
  await fs.mkdir(cliDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(cliDir, "settings.json"),
    `${JSON.stringify({ modelProvider: "gemini" }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
}

export function agyAcpArgs(explainer = false): string[] {
  return [
    "acp",
    "--stdio",
    "--include-default-customizations=false",
    "--disable-telemetry",
    ...(explainer ? [] : ["--dangerously-skip-permissions"])
  ];
}

const AGY_GATEWAY_WEB_SEARCH_NOTE =
  "Note: Antigravity's built-in `search_web` tool relies on Gemini server-side Google Search grounding, which is unavailable on third-party gateways. For web or literature search, use the configured `openfars-web` MCP tools or direct shell HTTP/API queries (e.g., arXiv, Crossref, Semantic Scholar) instead.";

export function agySystemPromptAppend(skillPaths: readonly string[]): string {
  const text = selectedSkillInstructions(skillPaths).trim();
  return text
    ? `${text}\n\n${AGY_GATEWAY_WEB_SEARCH_NOTE}`
    : AGY_GATEWAY_WEB_SEARCH_NOTE;
}

export function agyResidentOfficialEventMapper(): OfficialEventMapper {
  return agyOfficialEventMapper();
}

export class AgyAdapter extends AdapterBase implements HarnessAdapter {
  readonly readNativeNotification = readAgyNativeNotification;
  readonly resident = {
    protocol: "agy-acp-json-rpc",
    recoveryStrategy: "native-session-resume",
    createOfficialEventMapper: agyResidentOfficialEventMapper
  } as const;

  constructor(options: AdapterRuntimeOptions = {}) {
    super(descriptor, options);
  }

  override async resolveExecutable(): Promise<string | undefined> {
    const resolved = await super.resolveExecutable();
    if (resolved) return resolved;
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      const candidate = path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe");
      try {
        await fs.access(candidate, fsConstants.F_OK);
        return candidate;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  createSession(
    _request: HarnessAdapterRequest,
    _inputs: InvocationInputs,
    generation: number,
    durable: boolean
  ): SessionRef {
    return this.session(`pending:${randomUUID()}`, generation, durable);
  }

  sessionFromLegacyId(value: string, generation: number, durable: boolean): SessionRef | undefined {
    if (!value.startsWith("agy:")) return undefined;
    const nativeId = value.slice("agy:".length);
    return this.validateNativeSession(nativeId)
      ? this.session(nativeId, generation, durable)
      : undefined;
  }

  sessionToLegacyId(session: SessionRef): string {
    return `agy:${session.nativeId}`;
  }

  validateNativeSession(nativeId: string): boolean {
    const normalized = nativeId.trim();
    return normalized.length > 0 &&
      normalized === nativeId &&
      !nativeId.includes("\0") &&
      !nativeId.startsWith("pending:") &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(nativeId);
  }

  async run(context: HarnessAdapterContext): Promise<AgentRunResult> {
    if ("nativeCodexProfileHome" in context.route) {
      throw new Error("Antigravity requires a Gateway route");
    }
    const executable = await this.resolveExecutable();
    if (!executable) {
      throw new HarnessRuntimeError(
        "HARNESS_UNAVAILABLE",
        "Unable to find the agy executable",
        { harnessId: this.descriptor.id },
        { source: "adapter" }
      );
    }
    const { request, spec } = context;
    const explainer = spec.purpose === "explainer";
    const runtime = await prepareAdapterRuntime(context, this.descriptor, this.options, {
      SCIENCEEVOLVE_WEB_SEARCH_ENABLED: !explainer && spec.policy.webSearch ? "1" : "0"
    });
    // Lock 1: isolate BOTH HOME and USERPROFILE inside the invocation home.
    runtime.environment.HOME = runtime.home;
    runtime.environment.USERPROFILE = runtime.home;
    await prepareAgyHome(runtime.home);

    const skillAppend = explainer
      ? undefined
      : agySystemPromptAppend([...spec.policy.skillPaths, ...spec.policy.autoSkillPaths]);

    let currentSegment = "";
    let lastNonEmptySegment = "";
    let activeSessionId: string | undefined;
    let managed: ManagedProcess | undefined;
    let exit: ProcessExit | undefined;
    let stderr = "";
    let bridgeFailure: HarnessEventStreamError | undefined;
    let invocationFailed = false;
    const consumedTranscriptSteps = new Set<number>();
    let notificationTail: Promise<void> = Promise.resolve();

    const bridge = new OfficialEventBridge({
      descriptor: this.descriptor,
      invocationId: spec.invocationId,
      mapEvent: agyOfficialEventMapper(),
      onActivity: request.onModelActivity,
      onContextCompacted: context.onContextCompacted,
      onNativeUserInput: context.onNativeUserInput,
      onFullAssistantMessage: (message) => {
        if (message.trim()) lastNonEmptySegment = message;
      },
      onEvent: async (event) => {
        await context.onEvent(event);
      },
      onFatal: (error) => {
        bridgeFailure = error;
        managed?.terminate();
      }
    });

    const rpc = new OneShotAcpRpc((notification) => {
      notificationTail = notificationTail.then(async () => {
        let outbound = notification;
        if (notification.method === "session/update") {
          const params = maybeRecord(notification.params);
          const update = maybeRecord(params?.update);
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
            const status = typeof update.status === "string" ? update.status.toLowerCase() : "";
            const isTerminal = status === "completed" || status === "failed" || status === "error";
            if (
              isTerminal &&
              activeSessionId &&
              update.rawOutput === undefined &&
              !Array.isArray(update.content) &&
              typeof update.name === "string" &&
              update.name.trim()
            ) {
              const hydrated = await hydrateAgyToolOutput(
                runtime.home,
                activeSessionId,
                update.name,
                consumedTranscriptSteps
              );
              if (hydrated !== undefined && params) {
                outbound = {
                  ...notification,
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
        bridge.feed(`${JSON.stringify(outbound)}\n`);
      }).catch(() => undefined);
    }, async (serverReq) => {
      if (serverReq.method === "session/request_permission" && managed) {
        const optionId = pickAcpPermissionOption(maybeRecord(serverReq.params), explainer);
        await managed.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: serverReq.id,
          result: optionId
            ? { outcome: { outcome: "selected", optionId } }
            : { outcome: { outcome: "cancelled" } }
        })}\n`);
      }
    });

    try {
      managed = context.processHost.start({
        ...harnessExecutableLaunch(executable, agyAcpArgs(explainer)),
        cwd: spec.inputs.workspacePath,
        env: runtime.environment,
        eventFormat: "json-rpc",
        session: spec.session!,
        rawLogLimitBytes: DEFAULT_RAW_LOG_LIMIT_BYTES,
        adapterEnvironmentKeys: ["SCIENCEEVOLVE_WEB_SEARCH_ENABLED"]
      }, {
        onStdout: (chunk) => rpc.feed(chunk),
        onStderr: (chunk) => {
          stderr = boundedUtf8Suffix(stderr + chunk, DEFAULT_RAW_LOG_LIMIT_BYTES);
          return context.onTrace("stderr", chunk, {
            harness: this.descriptor.id,
            diagnostic: true,
            diagnosticSource: "cli"
          });
        }
      });

      const onAbort = () => {
        if (activeSessionId && managed) {
          void managed.write(`${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: activeSessionId }
          })}\n`).catch(() => undefined);
        }
        managed?.terminate();
      };
      context.signal.addEventListener("abort", onAbort, { once: true });

      try {
        let nextId = 1;
        const call = async (method: string, params: Record<string, unknown>, timeoutMs: number) => {
          const id = nextId++;
          await managed!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          const response = await rpc.waitResponse(id, managed!, context.signal, timeoutMs);
          if (response.error !== undefined) {
            const errObj = maybeRecord(response.error);
            const detail = typeof errObj?.message === "string"
              ? errObj.message
              : JSON.stringify(response.error);
            throw new HarnessRuntimeError(
              "HARNESS_CONTRACT_VIOLATION",
              `Antigravity ACP ${method} failed: ${detail}`,
              { harnessId: this.descriptor.id },
              { source: "adapter" }
            );
          }
          const result = maybeRecord(response.result);
          if (!result) {
            throw new HarnessRuntimeError(
              "HARNESS_CONTRACT_VIOLATION",
              `Antigravity ACP ${method} returned an invalid result`,
              { harnessId: this.descriptor.id },
              { source: "adapter" }
            );
          }
          return result;
        };

        const initResult = await call(
          "initialize",
          { protocolVersion: 1, clientCapabilities: {} },
          DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS
        );
        const agentName = maybeRecord(initResult.agentInfo)?.name;
        if (typeof agentName !== "string" || !agentName.toLowerCase().includes("antigravity")) {
          throw new HarnessRuntimeError(
            "HARNESS_CONTRACT_VIOLATION",
            `Unexpected Antigravity ACP identity: ${String(agentName ?? "missing")}`,
            { harnessId: this.descriptor.id },
            { source: "adapter" }
          );
        }

        // Lock 2: explicit gemini-api-key auth (never personal OAuth keyring).
        await call("authenticate", { methodId: "gemini-api-key" }, DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS);

        const mcpServers = toAcpMcpServers(runtime.mcpRows);
        const eagerMcpServers = mcpServers.map((server) => server.name);
        const agyMeta: Record<string, unknown> = {
          ...(eagerMcpServers.length ? { eagerMcpServers } : {}),
          ...(skillAppend ? { systemPrompt: { append: skillAppend } } : {})
        };
        const metaBlock = Object.keys(agyMeta).length ? { _meta: { antigravity: agyMeta } } : {};

        const resume = Boolean(spec.session?.resumedAt && !spec.session.nativeId.startsWith("pending:"));
        let sessionResult: Record<string, unknown>;
        if (resume) {
          try {
            sessionResult = await call("session/resume", {
              sessionId: spec.session!.nativeId,
              cwd: spec.inputs.workspacePath,
              mcpServers,
              ...metaBlock
            }, DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS);
          } catch (error) {
            throw new SessionResumeError(this.descriptor.id, spec.session!.nativeId, {
              cause: error instanceof Error ? error : undefined
            });
          }
          assertNoPersonalAntigravityTier(sessionResult);
          activeSessionId = spec.session!.nativeId;
        } else {
          sessionResult = await call("session/new", {
            cwd: spec.inputs.workspacePath,
            mcpServers,
            ...metaBlock
          }, DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS);
          assertNoPersonalAntigravityTier(sessionResult);
          const openedId = typeof sessionResult.sessionId === "string" ? sessionResult.sessionId.trim() : "";
          if (!openedId || !this.validateNativeSession(openedId)) {
            throw new HarnessRuntimeError(
              "HARNESS_CONTRACT_VIOLATION",
              "Antigravity ACP session/new returned an invalid sessionId",
              { harnessId: this.descriptor.id },
              { source: "adapter" }
            );
          }
          activeSessionId = openedId;
        }

        const effectiveSession: SessionRef = { ...spec.session!, nativeId: activeSessionId };
        await context.onSessionStarted?.(effectiveSession);

        const desired = selectAcpConfigValues(
          sessionResult,
          undefined,
          spec.policy.reasoningEffort === "low" ? "low" : "high"
        );
        if (desired.model) {
          await call("session/set_config_option", {
            sessionId: activeSessionId,
            configId: "model",
            value: desired.model
          }, DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS);
        }
        if (desired.thoughtLevel) {
          await call("session/set_config_option", {
            sessionId: activeSessionId,
            configId: "thought_level",
            value: desired.thoughtLevel
          }, DEFAULT_AGY_HANDSHAKE_TIMEOUT_MS);
        }

        const promptText = context.prepareNativeInput
          ? await context.prepareNativeInput(spec.prompt)
          : spec.prompt;
        const promptResult = await call("session/prompt", {
          sessionId: activeSessionId,
          prompt: [{ type: "text", text: promptText }]
        }, DEFAULT_AGY_TURN_IDLE_TIMEOUT_MS);

        const stopReason = typeof promptResult.stopReason === "string" ? promptResult.stopReason : undefined;
        if (stopReason && stopReason !== "end_turn" && stopReason !== "max_tokens") {
          throw new HarnessRuntimeError(
            "HARNESS_CONTRACT_VIOLATION",
            `Antigravity ACP turn ended with stopReason=${stopReason}`,
            { harnessId: this.descriptor.id },
            { source: "adapter" }
          );
        }

        await notificationTail;
        const finalHandoff = (currentSegment.trim() ? currentSegment : lastNonEmptySegment).trim();
        bridge.feed(`${JSON.stringify({
          method: "scienceevolve/acp.turn_completed",
          params: {
            sessionId: activeSessionId,
            stopReason,
            usage: promptResult.usage,
            text: finalHandoff
          }
        })}\n`);

        try {
          await call("session/close", { sessionId: activeSessionId }, 5_000);
        } catch {
          // Best-effort close.
        }
        await managed.end();
        exit = await managed.completed;
        await notificationTail;
        await bridge.finish();

        if (bridgeFailure) throw bridgeFailure;
        if (exit.code !== 0 && !context.signal.aborted) {
          throw new HarnessRuntimeError(
            "HARNESS_PROCESS_EXITED",
            `Antigravity ACP exited with code ${exit.code ?? "null"}${exit.signal ? ` (${exit.signal})` : ""}`,
            { harnessId: this.descriptor.id, exitCode: exit.code, signal: exit.signal }
          );
        }

        return adapterResult(request, effectiveSession, finalHandoff);
      } finally {
        context.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      invocationFailed = true;
      throw error;
    } finally {
      await settleAdapterCleanup({
        harnessId: this.descriptor.id,
        invocationFailed,
        onTrace: context.onTrace,
        steps: [
          {
            phase: "terminate-process",
            cleanup: async () => {
              if (managed && !exit) {
                managed.terminate();
                await managed.completed.catch(() => undefined);
              }
            }
          },
          {
            phase: "write-adapter-logs",
            cleanup: async () => {
              await writeAdapterLogs(spec.inputs, this.descriptor.id, "", stderr);
            }
          }
        ]
      });
    }
  }
}

function maybeRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

class OneShotAcpRpc {
  #buffer = "";
  readonly #responses = new Map<number, Record<string, unknown>>();
  readonly #waiters = new Map<number, { resolve: (frame: Record<string, unknown>) => void; reject: (error: Error) => void }>();

  constructor(
    private readonly onNotification: (frame: Record<string, unknown>) => void,
    private readonly onServerRequest: (frame: Record<string, unknown>) => Promise<void>
  ) {}

  feed(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const frame = maybeRecord(parsed);
      if (!frame) continue;
      if (frame.id !== undefined && typeof frame.method === "string") {
        void this.onServerRequest(frame).catch(() => undefined);
        continue;
      }
      if (typeof frame.id === "number") {
        const waiter = this.#waiters.get(frame.id);
        if (waiter) {
          this.#waiters.delete(frame.id);
          waiter.resolve(frame);
        } else {
          this.#responses.set(frame.id, frame);
        }
        continue;
      }
      this.onNotification(frame);
    }
  }

  waitResponse(
    id: number,
    managed: ManagedProcess,
    signal: AbortSignal,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const existing = this.#responses.get(id);
    if (existing) {
      this.#responses.delete(id);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.#waiters.delete(id);
        fn();
      };
      const onAbort = () => done(() => reject(new Error("Antigravity ACP request aborted")));
      const timer = setTimeout(() => {
        done(() => reject(new Error(`Antigravity ACP response timed out after ${timeoutMs}ms`)));
      }, timeoutMs);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiters.set(id, {
        resolve: (frame) => done(() => resolve(frame)),
        reject: (err) => done(() => reject(err))
      });
      void managed.completed.then((exit) => {
        done(() => reject(new Error(
          `Antigravity ACP process exited before replying (code=${exit.code ?? "null"})`
        )));
      }, (err) => {
        done(() => reject(err instanceof Error ? err : new Error("Antigravity ACP process failed")));
      });
    });
  }
}
