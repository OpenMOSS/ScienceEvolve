import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyAdapter, prepareAgyHome } from "../../src/core/harness-runtime/adapters/agy-adapter.js";
import { agyAcpCodec, assertNoPersonalAntigravityTier, toAcpMcpServers } from "../../src/core/harness-runtime/adapters/agy-acp-codec.js";
import { agyOfficialEventMapper } from "../../src/core/harness-runtime/adapters/agy-event-mapper.js";
import { readAgyNativeNotification } from "../../src/core/harness-runtime/adapters/agy-native-input-history.js";
import type { HarnessEvent, SessionRef } from "../../src/core/harness-runtime/contracts.js";
import { OfficialEventBridge } from "../../src/core/harness-runtime/official-event-bridge.js";
import { BUILTIN_HARNESS_DESCRIPTORS } from "../../src/core/harness-runtime/registry.js";
import { ResidentNativeDriver } from "../../src/core/harness-runtime/resident-native-driver.js";
import { HarnessRuntimeFacade } from "../../src/core/harness-runtime/runtime.js";
import { mainAssistanceTools } from "../../src/core/main-assistance-mcp.js";
import { adaptControlToolsForHost } from "../../src/core/orchestration-control-mcp.js";
import { searchTreeTools } from "../../src/core/search-tree-mcp.js";
import { workflowGateTools } from "../../src/core/workflow-gate-mcp.js";
import {
  WorkflowGateSession,
  type GateJournal,
  type GateOrigin,
  type GateRun,
  type GateShellOutput
} from "../../src/core/workflow-gate.js";
import type { AgentRunRequest, ProjectState, WorkflowGate } from "../../src/core/types.js";

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && !child.killed) {
      child.kill();
    }
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const AGY_DESCRIPTOR = BUILTIN_HARNESS_DESCRIPTORS.find((item) => item.id === "agy")!;

const FAKE_AGY_ACP_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const capturePath = process.env.FAKE_AGY_CAPTURE;
const mode = process.env.FAKE_AGY_MODE || "normal";
const sessionId = process.env.FAKE_AGY_SESSION_ID || "11111111-2222-4333-8444-555555555555";
const transcriptHome = process.env.HOME;

const record = {
  argv: process.argv.slice(2),
  env: {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN
  },
  requests: []
};

function flushCapture() {
  if (!capturePath) return;
  fs.writeFileSync(capturePath, JSON.stringify(record, null, 2), "utf8");
}

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function writeTranscript(lines) {
  if (!transcriptHome) return;
  const logsDir = path.join(
    transcriptHome,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs"
  );
  fs.mkdirSync(logsDir, { recursive: true });
  const content = lines.map((row) => JSON.stringify(row)).join("\n") + "\n";
  fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), content, "utf8");
  fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), content, "utf8");
}

let turnCount = 0;
let pendingPromptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  const msg = JSON.parse(line);
  record.requests.push(msg);
  flushCapture();

  // Client reply to server-initiated session/request_permission
  if (msg.id === "perm-1" && msg.result && pendingPromptId !== null) {
    const promptId = pendingPromptId;
    pendingPromptId = null;
    // Emit run_command tool call + completed update, then MCP tool call whose
    // completed update intentionally omits rawOutput/content (like real agy v1.5.18)
    // while persisting the output in transcript_full.jsonl.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "shell-call-1",
          name: "run_command",
          status: "in_progress",
          kind: "execute",
          rawInput: { CommandLine: "echo FAKE_AGY_OK", WaitMsBeforeAsync: 5000, toolSummary: "Echo test" }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "shell-call-1",
          name: "run_command",
          status: "completed",
          kind: "execute",
          rawInput: { CommandLine: "echo FAKE_AGY_OK", WaitMsBeforeAsync: 5000, toolSummary: "Echo test" },
          rawOutput: { output: "FAKE_AGY_OK\n", exit_code: 0 }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "mcp-call-1",
          name: "mcp_openfars-smoke_scienceevolve_read_smoke_sentinel",
          status: "in_progress",
          kind: "other",
          rawInput: { toolSummary: "Read sentinel" }
        }
      }
    });
    writeTranscript([
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-09T06:00:00Z",
        content: "<USER_REQUEST>\nNOTIF_MARKER_ALPHA\n</USER_REQUEST>"
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T06:00:01Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "echo FAKE_AGY_OK" } },
          { name: "mcp_openfars-smoke_scienceevolve_read_smoke_sentinel", args: {} }
        ]
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-09T06:00:01Z",
        content: "FAKE_AGY_OK\n"
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-09T06:00:02Z",
        content: "Created At: 2026-12-09T06:00:02Z\nCompleted At: 2026-12-09T06:00:02Z\nHYDRATED_MCP_SENTINEL_999"
      }
    ]);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "mcp-call-1",
          name: "mcp_openfars-smoke_scienceevolve_read_smoke_sentinel",
          status: "completed",
          kind: "other",
          rawInput: { toolSummary: "Read sentinel" }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Final handoff turn " + turnCount }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      id: promptId,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 120,
          outputTokens: 35,
          cachedReadTokens: 40,
          totalTokens: 155
        }
      }
    });
    // Emit benign asynchronous title update after prompt completes.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "session_info_update", title: "Async Generated Title" }
      }
    });
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.18-fake" }
      }
    });
    return;
  }
  if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/resume") {
    const configOptions = [
      {
        id: "model",
        options: [{ value: "gemini-3.1-pro" }, { value: "gemini-3.8-flash" }]
      },
      {
        id: "thought_level",
        options: [{ value: "low" }, { value: "high" }]
      }
    ];
    const injectTier =
      (mode === "tier-on-new" && msg.method === "session/new") ||
      (mode === "tier-on-resume" && msg.method === "session/resume");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.method === "session/resume" ? msg.params.sessionId : sessionId,
        configOptions,
        ...(injectTier
          ? { _meta: { antigravity: { tier: { id: "g1-ultra-tier", name: "Google AI Ultra" } } } }
          : {})
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.method === "session/resume" ? msg.params.sessionId : sessionId,
        update: { sessionUpdate: "available_commands_update", availableCommands: [] }
      }
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    turnCount += 1;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "SECRET_CHAIN_OF_THOUGHT_MUST_NOT_LEAK" }
        }
      }
    });
    if (turnCount === 1 && mode !== "simple-turn") {
      // Pre-tool narration should not be glued into the final handoff after tool_call.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Pre-tool narration..." }
          }
        }
      });
      pendingPromptId = msg.id;
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          toolCall: { kind: "execute" },
          options: [
            { optionId: "deny", kind: "reject_once" },
            { optionId: "allow", kind: "allow_always" }
          ]
        }
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn " + turnCount + " reply: " + msg.params.prompt[0].text }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 60, totalTokens: 100 }
      }
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
`;

async function createFakeAgyExecutable(root: string): Promise<string> {
  const scriptPath = path.join(root, "fake-agy.cjs");
  await fs.writeFile(scriptPath, FAKE_AGY_ACP_SCRIPT, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

async function createAgyRunFixture(root: string, skillText?: string): Promise<AgentRunRequest> {
  const projectPath = path.join(root, "prj_agy");
  const workspacePath = path.join(projectPath, "workspaces");
  const messagesPath = path.join(projectPath, "messages");
  const runtimePath = path.join(projectPath, "runtime", "inv_agy");
  const inboxPath = path.join(messagesPath, "0001_inv_agy_to_main.md");
  const memoryPath = path.join(workspacePath, "Memory.md");
  await fs.mkdir(projectPath, { recursive: true });
  await fs.mkdir(workspacePath, { recursive: true });
  await fs.mkdir(messagesPath, { recursive: true });
  await fs.mkdir(runtimePath, { recursive: true });
  await fs.writeFile(inboxPath, "Please verify Antigravity ACP integration.\n", "utf8");
  await fs.writeFile(memoryPath, "# Memory\n", "utf8");
  const skillPaths: string[] = [];
  if (skillText) {
    const skillDir = path.join(root, "skills", "custom-skill");
    await fs.mkdir(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, "SKILL.md");
    await fs.writeFile(skillFile, skillText, "utf8");
    skillPaths.push(skillFile);
  }
  const project = {
    id: "prj_agy",
    agents: {
      main: {
        name: "main",
        harness: "agy",
        model: "gpt-5-upstream",
        gatewayId: "gwy_agy",
        gatewaySnapshot: {
          id: "gwy_agy",
          name: "Test Gateway",
          url: "https://gateway.example.test/v1",
          apiKey: "upstream-secret-token",
          models: ["gpt-5-upstream"],
          defaultModel: "gpt-5-upstream",
          protocol: "responses" as const,
          nativeProtocol: "gemini" as const
        },
        mcpServers: [],
        webSearch: false,
        reasoningEffort: "high" as const,
        sessionPersistence: true,
        permission: "workspace" as const,
        instructions: "You are a research agent."
      }
    },
    agentSessionIds: {},
    agentSessions: {},
    agentSessionMeta: {}
  } as unknown as ProjectState;
  return {
    project,
    agent: "main",
    kind: "worker",
    permission: "workspace",
    invocationId: "inv_agy",
    inboxPath,
    projectPath,
    workspacePath,
    schemaPath: "",
    skillPaths,
    autoSkillPaths: [],
    availableSkillPaths: skillPaths,
    runtimePath,
    onModelActivity: () => undefined
  };
}

describe("Antigravity (agy) event mapping and Code Gate compatibility", () => {
  it("maps thought chunks to body-free activity, normalizes run_command for Code Gate, and extracts MCP metadata", async () => {
    const events: HarnessEvent[] = [];
    const bridge = new OfficialEventBridge({
      descriptor: AGY_DESCRIPTOR,
      invocationId: "inv_map",
      mapEvent: agyOfficialEventMapper("sess-1"),
      onEvent: (event) => { events.push(event); }
    });

    await bridge.accept({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "HIDDEN_THOUGHT_SECRET" }
        }
      }
    });
    await bridge.accept({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          name: "run_command",
          status: "in_progress",
          kind: "execute",
          rawInput: {
            CommandLine: "node verifier.mjs",
            WaitMsBeforeAsync: 5000,
            toolSummary: "Run verifier"
          }
        }
      }
    });
    await bridge.accept({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          name: "run_command",
          status: "completed",
          kind: "execute",
          rawInput: {
            CommandLine: "node verifier.mjs",
            WaitMsBeforeAsync: 5000,
            toolSummary: "Run verifier"
          },
          rawOutput: { output: "{\"score\":91}\n", exit_code: 0 }
        }
      }
    });
    await bridge.accept({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "mcp-1",
          name: "mcp_openfars-web_web_search",
          status: "in_progress",
          kind: "other",
          rawInput: { query: "scienceevolve", toolSummary: "Search" }
        }
      }
    });
    await bridge.accept({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "mcp-1",
          name: "mcp_openfars-web_web_search",
          status: "completed",
          kind: "other",
          rawOutput: { output: "search hits" }
        }
      }
    });
    await bridge.accept({
      method: "scienceevolve/acp.turn_completed",
      params: {
        sessionId: "sess-1",
        stopReason: "end_turn",
        text: "All done.",
        usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 30, totalTokens: 125 }
      }
    });

    // Hidden reasoning stays strictly body-free.
    const activity = events.find((e) => e.kind === "activity");
    expect(activity).toBeDefined();
    expect(JSON.stringify(activity)).not.toContain("HIDDEN_THOUGHT_SECRET");

    // Shell event normalizes CommandLine -> input.command and satisfies WorkflowGateSession.
    const shellStart = events.find((e) => e.kind === "tool.started" && e.tool?.callId === "cmd-1")!;
    const shellDone = events.find((e) => e.kind === "tool.completed" && e.tool?.callId === "cmd-1")!;
    expect(shellStart.tool?.toolType).toBe("shell");
    expect(String(shellStart.tool?.input)).toContain("\"command\":\"node verifier.mjs\"");

    const gateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "scienceevolve-agy-gate-"));
    roots.push(gateRoot);
    const gate: WorkflowGate = {
      id: "quality",
      name: "Quality",
      verifier: { kind: "code", interpreter: "node", output: "json", code: "console.log('{\"score\":91}')" },
      rules: [{ target: "next", all: [{ path: ["score"], operator: "gte", value: 80 }] }]
    };
    const records = new Map<string, GateRun>();
    const outputs = new Map<string, GateShellOutput>();
    const journal: GateJournal = {
      read: async (id) => records.has(id) ? structuredClone(records.get(id)!) : undefined,
      shellOutput: async (id, hash) => outputs.get(`${id}:${hash}`),
      recordShellOutput: async (id, hash, output) => {
        if (!outputs.has(`${id}:${hash}`)) outputs.set(`${id}:${hash}`, output);
      },
      save: async (run, expected) => {
        if ((records.get(run.id)?.version ?? 0) !== expected) throw new Error("conflict");
        records.set(run.id, structuredClone(run));
        return run;
      }
    };
    const origin: GateOrigin = {
      projectId: "prj_agy",
      executionId: "task1",
      sourceRunId: "arrival1",
      nodeId: "worker",
      agentId: "worker",
      invocationId: "inv_map",
      workspacePath: gateRoot,
      workflowRevision: 1,
      scopeId: "loop1",
      input: { score: 91 }
    };
    const gateSession = new WorkflowGateSession(
      origin,
      [{ gate, targets: ["next"] }],
      journal,
      { agentId: "worker", invocationId: "inv_map" },
      async () => undefined
    );
    await gateSession.request({ operation: "prepare", gateId: "quality" }, "prepare");
    await gateSession.observe(shellStart);
    await gateSession.observe(shellDone);
    const reported = await gateSession.request(
      { operation: "report", gateId: "quality", result: { score: 91 } },
      "report"
    );
    expect(reported).toMatchObject({ status: "result" });

    // MCP event extracts server name.
    const mcpDone = events.find((e) => e.kind === "tool.completed" && e.tool?.callId === "mcp-1")!;
    expect(mcpDone.tool?.toolType).toBe("mcp");
    expect(mcpDone.tool?.server).toBe("openfars-web");

    // Usage event matches gemini protocol.
    const usageEvent = events.find((e) => e.kind === "usage")!;
    expect(usageEvent.usage).toMatchObject({
      protocol: "gemini",
      inputTokens: 100,
      cachedInputTokens: 30,
      outputTokens: 25,
      totalTokens: 125
    });
  });

  it("enforces fail-closed personal tier rejection via assertNoPersonalAntigravityTier", () => {
    expect(() => assertNoPersonalAntigravityTier({ sessionId: "abc" })).not.toThrow();
    expect(() => assertNoPersonalAntigravityTier({
      sessionId: "abc",
      _meta: { antigravity: { tier: { id: "g1-ultra-tier" } } }
    })).toThrow(/personal account tier/i);
  });
});

describe("Antigravity (agy) one-shot adapter, Ultra isolation locks, and native input history", () => {
  it("isolates HOME/USERPROFILE, authenticates with gemini-api-key, hydrates MCP output, and reads native transcript", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "scienceevolve-agy-oneshot-"));
    roots.push(root);
    const fakeBin = await createFakeAgyExecutable(root);
    const capturePath = path.join(root, "capture.json");
    const req = await createAgyRunFixture(root, "# Custom Skill\nAlways follow custom skill rules.\n");

    const previousCapture = process.env.FAKE_AGY_CAPTURE;
    const previousMode = process.env.FAKE_AGY_MODE;
    process.env.FAKE_AGY_CAPTURE = capturePath;
    process.env.FAKE_AGY_MODE = "normal";

    const events: HarnessEvent[] = [];
    req.onOfficialHarnessEvent = (event) => {
      events.push(event as unknown as HarnessEvent);
    };

    try {
      const facade = new HarnessRuntimeFacade({
        harnessExecutables: { agy: fakeBin },
        protocolProxyFactory: async () => ({
          baseUrl: "http://127.0.0.1:44123/v1",
          token: "inv-gemini-token",
          close: async () => undefined
        })
      });

      // Because CommonProcessHost strips non-safe env vars, wrap the fake binary in a tiny
      // launcher script that sets FAKE_AGY_CAPTURE directly while preserving all ScienceEvolve env vars.
      const wrapperPath = path.join(root, "fake-agy-wrapper.cjs");
      await fs.writeFile(
        wrapperPath,
        `#!/usr/bin/env node\nprocess.env.FAKE_AGY_CAPTURE = ${JSON.stringify(capturePath)};\n` +
        `process.env.FAKE_AGY_MODE = "normal";\n` +
        `require(${JSON.stringify(fakeBin)});\n`,
        { encoding: "utf8", mode: 0o755 }
      );
      const wrappedFacade = new HarnessRuntimeFacade({
        harnessExecutables: { agy: wrapperPath },
        protocolProxyFactory: async () => ({
          baseUrl: "http://127.0.0.1:44123/v1",
          token: "inv-gemini-token",
          close: async () => undefined
        })
      });
      void facade;

      const result = await wrappedFacade.run(req, () => undefined, new AbortController().signal);
      expect(result.handoff).toBe("Final handoff turn 1");
      expect(result.threadId).toBe("agy:11111111-2222-4333-8444-555555555555");

      const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as {
        argv: string[];
        env: Record<string, string | undefined>;
        requests: Array<Record<string, unknown>>;
      };

      // Verify Lock 1 & Lock 3: isolated HOME + USERPROFILE + Gemini-only Gateway env.
      const expectedHome = path.join(req.projectPath, "runtime", "harness-sessions", "main", "agy");
      expect(captured.env.HOME).toBe(expectedHome);
      expect(captured.env.USERPROFILE).toBe(expectedHome);
      expect(captured.env.GOOGLE_GEMINI_BASE_URL).toBe("http://127.0.0.1:44123");
      expect(captured.env.GEMINI_API_KEY).toBe("inv-gemini-token");
      expect(captured.env.GOOGLE_API_KEY).toBeUndefined();
      expect(captured.env.OPENAI_API_KEY).toBeUndefined();
      expect(captured.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();

      const settingsJson = JSON.parse(
        await fs.readFile(path.join(expectedHome, ".gemini", "antigravity-cli", "settings.json"), "utf8")
      ) as Record<string, unknown>;
      expect(settingsJson).toEqual({ modelProvider: "gemini" });

      // Verify Lock 2: CLI isolation flags and explicit gemini-api-key authenticate call.
      expect(captured.argv).toEqual([
        "acp",
        "--stdio",
        "--include-default-customizations=false",
        "--disable-telemetry",
        "--dangerously-skip-permissions"
      ]);
      const methods = captured.requests.filter((r) => typeof r.method === "string").map((r) => r.method);
      expect(methods.slice(0, 5)).toEqual([
        "initialize",
        "authenticate",
        "session/new",
        "session/set_config_option",
        "session/set_config_option"
      ]);
      const authReq = captured.requests.find((r) => r.method === "authenticate")!;
      expect(authReq.params).toEqual({ methodId: "gemini-api-key" });

      const sessionNewReq = captured.requests.find((r) => r.method === "session/new")!;
      const sessionNewParams = sessionNewReq.params as Record<string, unknown>;
      const agyMeta = (sessionNewParams._meta as Record<string, unknown>)?.antigravity as Record<string, unknown>;
      expect(Array.isArray(agyMeta.eagerMcpServers)).toBe(true);
      expect((agyMeta.systemPrompt as { append: string }).append).toContain("custom-skill");
      expect((agyMeta.systemPrompt as { append: string }).append).toContain("SKILL.md");

      // Verify MCP output hydration populated outputPreview on tool.completed.
      const mcpCompleted = events.find(
        (e) => e.kind === "tool.completed" && e.tool?.name === "mcp_openfars-smoke_scienceevolve_read_smoke_sentinel"
      );
      expect(mcpCompleted?.tool?.outputPreview).toContain("HYDRATED_MCP_SENTINEL_999");

      // Verify hidden thought never leaked into any canonical event.
      expect(JSON.stringify(events)).not.toContain("SECRET_CHAIN_OF_THOUGHT_MUST_NOT_LEAK");

      // Verify readAgyNativeNotification finds USER_INPUT in isolated transcript.jsonl.
      const sessionRef: SessionRef = {
        schemaVersion: 1,
        harnessId: "agy",
        adapterVersion: "1",
        generation: 1,
        nativeId: "11111111-2222-4333-8444-555555555555",
        durable: true,
        createdAt: new Date().toISOString()
      };
      const evidence = await readAgyNativeNotification({
        projectPath: req.projectPath,
        agentId: "main",
        session: sessionRef,
        notification: "NOTIF_MARKER_ALPHA"
      });
      expect(evidence?.history.relativePath).toContain("transcript.jsonl");
      expect(evidence?.history.nativeTimestamp).toBe("2026-12-09T06:00:00Z");
    } finally {
      if (previousCapture === undefined) delete process.env.FAKE_AGY_CAPTURE;
      else process.env.FAKE_AGY_CAPTURE = previousCapture;
      if (previousMode === undefined) delete process.env.FAKE_AGY_MODE;
      else process.env.FAKE_AGY_MODE = previousMode;
    }
  });

  it("aborts fail-closed before session/prompt if session/new returns _meta.antigravity.tier", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "scienceevolve-agy-tier-lock-"));
    roots.push(root);
    const fakeBin = await createFakeAgyExecutable(root);
    const capturePath = path.join(root, "capture-tier.json");
    const wrapperPath = path.join(root, "fake-agy-tier.cjs");
    await fs.writeFile(
      wrapperPath,
      `#!/usr/bin/env node\nprocess.env.FAKE_AGY_CAPTURE = ${JSON.stringify(capturePath)};\n` +
      `process.env.FAKE_AGY_MODE = "tier-on-new";\n` +
      `require(${JSON.stringify(fakeBin)});\n`,
      { encoding: "utf8", mode: 0o755 }
    );
    const req = await createAgyRunFixture(root);
    const facade = new HarnessRuntimeFacade({
      harnessExecutables: { agy: wrapperPath },
      protocolProxyFactory: async () => ({
        baseUrl: "http://127.0.0.1:44124/v1",
        token: "inv-gemini-token",
        close: async () => undefined
      })
    });

    await expect(
      facade.run(req, () => undefined, new AbortController().signal)
    ).rejects.toMatchObject({
      code: "HARNESS_CONTRACT_VIOLATION"
    });

    const captured = JSON.parse(await fs.readFile(capturePath, "utf8")) as {
      requests: Array<Record<string, unknown>>;
    };
    const methods = captured.requests.filter((r) => typeof r.method === "string").map((r) => r.method);
    expect(methods).toContain("session/new");
    expect(methods).not.toContain("session/prompt");
  });
});

describe("Antigravity (agy) Workflow v3 resident codec lifecycle", () => {
  const makeTurnAuthority = (ownershipEpoch: number) => ({
    activate: async (turn: { inputId: string; invocationId: string }) => ({
      inputId: turn.inputId,
      invocationId: turn.invocationId,
      ownershipEpoch,
      release: async () => undefined
    })
  });

  it("runs multi-turn resident execution, hydrates MCP output, closes, and resumes cleanly in Process 2", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "scienceevolve-agy-resident-"));
    roots.push(root);
    const home = path.join(root, "agy-home");
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    await prepareAgyHome(home);
    const fakeBin = await createFakeAgyExecutable(root);
    const capture1 = path.join(root, "capture-proc1.json");
    const capture2 = path.join(root, "capture-proc2.json");

    // Process 1: fresh session, 2 resident turns.
    const proc1 = spawn(process.execPath, [fakeBin], {
      cwd: workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home, FAKE_AGY_CAPTURE: capture1, FAKE_AGY_MODE: "normal" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    children.push(proc1);

    const observedFrames: Array<Readonly<Record<string, unknown>>> = [];
    const initialSession: SessionRef = {
      schemaVersion: 1,
      harnessId: "agy",
      adapterVersion: "1",
      generation: 1,
      nativeId: "pending:resident-1",
      durable: true,
      createdAt: new Date().toISOString()
    };

    const driver1 = await ResidentNativeDriver.open({
      child: proc1,
      session: initialSession,
      codec: agyAcpCodec({
        cwd: workspace,
        home,
        mcpRows: [{
          name: "openfars-smoke",
          namespace: "openfars-smoke",
          transport: "stdio",
          command: process.execPath,
          args: ["-e", ""]
        }],
        systemPromptAppend: "Resident skill guidance"
      }),
      turnAuthority: makeTurnAuthority(1),
      ownershipEpoch: 1,
      onFrame: (frame) => { observedFrames.push(frame); }
    });

    const openedSession = driver1.session;
    expect(openedSession.nativeId).toBe("11111111-2222-4333-8444-555555555555");

    const turn1 = await driver1.submit({
      inputId: "in_1",
      invocationId: "inv_1",
      prompt: "Run resident turn 1",
      route: {
        baseUrl: "http://127.0.0.1:44125/v1",
        token: "resident-turn-token-1",
        sourceProtocol: "gemini",
        targetProtocol: "responses"
      }
    });
    expect(turn1.handoff).toBe("Final handoff turn 1");
    expect(turn1.threadId).toBe("11111111-2222-4333-8444-555555555555");
    expect(Object.keys(turn1).sort()).toEqual(["handoff", "threadId"]);

    // Verify MCP output hydration worked on resident frame stream.
    const hydratedFrame = observedFrames.find((frame) => {
      const update = (frame.params as Record<string, unknown> | undefined)?.update as Record<string, unknown> | undefined;
      return update?.sessionUpdate === "tool_call_update" &&
        update?.name === "mcp_openfars-smoke_scienceevolve_read_smoke_sentinel" &&
        update?.status === "completed";
    });
    expect(JSON.stringify(hydratedFrame)).toContain("HYDRATED_MCP_SENTINEL_999");

    // Turn 2 in the SAME resident process (after async session_info_update from turn 1!).
    const turn2 = await driver1.submit({
      inputId: "in_2",
      invocationId: "inv_2",
      prompt: "Resident follow-up",
      route: {
        baseUrl: "http://127.0.0.1:44125/v1",
        token: "resident-turn-token-2",
        sourceProtocol: "gemini",
        targetProtocol: "responses"
      }
    });
    expect(turn2.handoff).toBe("Turn 2 reply: Resident follow-up");
    await driver1.close();

    // Process 2: session/resume with the durable session ID from Process 1.
    const proc2 = spawn(process.execPath, [fakeBin], {
      cwd: workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home, FAKE_AGY_CAPTURE: capture2, FAKE_AGY_MODE: "simple-turn" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    children.push(proc2);

    const driver2 = await ResidentNativeDriver.open({
      child: proc2,
      session: { ...openedSession, resumedAt: new Date().toISOString() },
      codec: agyAcpCodec({ cwd: workspace, home, mcpRows: [] }),
      turnAuthority: makeTurnAuthority(2),
      ownershipEpoch: 2
    });
    const turn3 = await driver2.submit({
      inputId: "in_3",
      invocationId: "inv_3",
      prompt: "Resumed turn 3",
      route: {
        baseUrl: "http://127.0.0.1:44125/v1",
        token: "resident-turn-token-3",
        sourceProtocol: "gemini",
        targetProtocol: "responses"
      }
    });
    expect(turn3.handoff).toBe("Turn 1 reply: Resumed turn 3");
    await driver2.close();

    const p2Captured = JSON.parse(await fs.readFile(capture2, "utf8")) as {
      requests: Array<Record<string, unknown>>;
    };
    const p2Methods = p2Captured.requests.filter((r) => typeof r.method === "string").map((r) => r.method);
    expect(p2Methods).toContain("session/resume");
    expect(p2Methods).not.toContain("session/new");
    // Verify thought_level was re-pinned after session/resume.
    expect(p2Captured.requests.some(
      (r) => r.method === "session/set_config_option" &&
        (r.params as Record<string, unknown>)?.configId === "thought_level"
    )).toBe(true);
  });

  it("rejects resident open fail-closed if session/resume reports a personal tier", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "scienceevolve-agy-res-tier-"));
    roots.push(root);
    const home = path.join(root, "agy-home");
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    await prepareAgyHome(home);
    const fakeBin = await createFakeAgyExecutable(root);
    const capture = path.join(root, "capture-tier-resume.json");

    const proc = spawn(process.execPath, [fakeBin], {
      cwd: workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home, FAKE_AGY_CAPTURE: capture, FAKE_AGY_MODE: "tier-on-resume" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    children.push(proc);

    await expect(
      ResidentNativeDriver.open({
        child: proc,
        session: {
          schemaVersion: 1,
          harnessId: "agy",
          adapterVersion: "1",
          generation: 1,
          nativeId: "11111111-2222-4333-8444-555555555555",
          durable: true,
          createdAt: new Date().toISOString(),
          resumedAt: new Date().toISOString()
        },
        codec: agyAcpCodec({ cwd: workspace, home, mcpRows: [] }),
        turnAuthority: makeTurnAuthority(2),
        ownershipEpoch: 2
      })
    ).rejects.toMatchObject({
      code: "HARNESS_CONTRACT_VIOLATION"
    });

    const captured = JSON.parse(await fs.readFile(capture, "utf8")) as {
      requests: Array<Record<string, unknown>>;
    };
    expect(captured.requests.some((r) => r.method === "session/prompt")).toBe(false);
  });

  it("declares AgyAdapter metadata and session codecs consistently", () => {
    const adapter = new AgyAdapter();
    expect(adapter.descriptor.id).toBe("agy");
    expect(adapter.descriptor.nativeProtocol).toBe("gemini");
    expect(adapter.descriptor.purposes).toEqual(["workflow", "probe"]);
    expect(adapter.descriptor.capabilities.readOnlyExplainer).toBe(false);
    expect(adapter.resident.protocol).toBe("agy-acp-json-rpc");
    expect(adapter.resident.recoveryStrategy).toBe("native-session-resume");

    const legacy = adapter.sessionFromLegacyId("agy:11111111-2222-4333-8444-555555555555", 2, true);
    expect(legacy?.nativeId).toBe("11111111-2222-4333-8444-555555555555");
    expect(adapter.sessionToLegacyId(legacy!)).toBe("agy:11111111-2222-4333-8444-555555555555");
    expect(adapter.validateNativeSession("pending:abc")).toBe(false);
    expect(adapter.validateNativeSession("11111111-2222-4333-8444-555555555555")).toBe(true);
  });

  it("allows agy-injected toolSummary inside strict anyOf MCP schemas only when SCIENCEEVOLVE_MCP_ALLOW_TOOL_SUMMARY=1", () => {
    const mcpServers = toAcpMcpServers([{
      name: "openfars-resident-control",
      namespace: "openfars-resident-control",
      transport: "stdio",
      command: process.execPath,
      args: ["control.js"]
    }]);
    const stdioEntry = mcpServers[0]!;
    expect("env" in stdioEntry && stdioEntry.env.some(
      (entry) => entry.name === "SCIENCEEVOLVE_MCP_ALLOW_TOOL_SUMMARY" && entry.value === "1"
    )).toBe(true);

    const unionTools = [
      ...mainAssistanceTools(),
      ...workflowGateTools()
    ];

    // Default harnesses (codex/pi/dsh) must receive untouched schemas without toolSummary.
    const unchanged = adaptControlToolsForHost([...unionTools, ...searchTreeTools()], {});
    expect(JSON.stringify(unchanged)).not.toContain("toolSummary");

    // Antigravity host flag allows toolSummary on strict union branches
    // while keeping additionalProperties: false intact.
    const adaptedUnions = adaptControlToolsForHost(unionTools, { SCIENCEEVOLVE_MCP_ALLOW_TOOL_SUMMARY: "1" });
    for (const tool of adaptedUnions) {
      const schema = tool.inputSchema as Record<string, unknown>;
      const collectLeafBranches = (node: Record<string, unknown>): Array<Record<string, unknown>> => {
        if (Array.isArray(node.anyOf)) {
          return node.anyOf.flatMap((branch) => collectLeafBranches(branch as Record<string, unknown>));
        }
        return [node];
      };
      const leaves = collectLeafBranches(schema);
      expect(leaves.length).toBeGreaterThanOrEqual(2);
      for (const leaf of leaves) {
        expect(leaf.additionalProperties).toBe(false);
        expect((leaf.properties as Record<string, unknown>)?.toolSummary).toEqual({ type: "string" });
      }
    }

    // search_tree uses a flat top-level object schema (no top-level anyOf),
    // which agy handles natively; adaptControlToolsForHost must leave it intact.
    const [adaptedSearchTree] = adaptControlToolsForHost(searchTreeTools(), {
      SCIENCEEVOLVE_MCP_ALLOW_TOOL_SUMMARY: "1"
    });
    const searchTreeSchema = adaptedSearchTree!.inputSchema as Record<string, unknown>;
    expect(searchTreeSchema.type).toBe("object");
    expect(searchTreeSchema.additionalProperties).toBe(false);
    expect(searchTreeSchema.anyOf).toBeUndefined();
    expect(JSON.stringify(searchTreeSchema)).not.toContain("toolSummary");
  });
});
