import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import {
  nativeSessionHome,
  type NativeInputHistoryEvidence,
  type NativeInputHistoryRequest
} from "../native-input-history.js";
import { safeName } from "./adapter-utils.js";
import { redactTrace } from "../../utils.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function candidateAgyHomes(projectPath: string, agentId: string): string[] {
  return [
    path.join(projectPath, "runtime", "harness-agents", safeName(agentId), "agy-home"),
    nativeSessionHome(projectPath, agentId, "agy")
  ];
}

/**
 * Bounded read of this Agent's isolated Antigravity transcript JSONL.
 * Never reads host ~/.gemini or another session's transcript.
 */
export async function readAgyNativeNotification(
  input: NativeInputHistoryRequest
): Promise<NativeInputHistoryEvidence | undefined> {
  const { session } = input;
  if (
    session.harnessId !== "agy" ||
    !session.durable ||
    !input.notification ||
    !UUID_PATTERN.test(session.nativeId)
  ) {
    return undefined;
  }
  const project = path.resolve(input.projectPath);
  try {
    if (await fs.realpath(project) !== project) return undefined;
  } catch {
    return undefined;
  }

  for (const home of candidateAgyHomes(project, input.agentId)) {
    const transcriptPath = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      session.nativeId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    try {
      if (await fs.realpath(home) !== path.resolve(home)) continue;
      if (await fs.realpath(transcriptPath) !== path.resolve(transcriptPath)) continue;
      const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      const file = await fs.open(transcriptPath, flags);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1) continue;
        const start = Math.max(0, stat.size - 8 * 1024 * 1024);
        const tail = Buffer.alloc(stat.size - start);
        const read = await file.read(tail, 0, tail.length, start);
        const bytes = tail.subarray(0, read.bytesRead);
        let offset = start ? bytes.indexOf(10) + 1 : 0;
        if (offset < 0 || (start && offset === 0)) continue;
        let evidence: NativeInputHistoryEvidence | undefined;
        while (offset < bytes.length) {
          const newline = bytes.indexOf(10, offset);
          const lineEnd = newline < 0 ? bytes.length : newline;
          const line = bytes.subarray(offset, lineEnd);
          offset = newline < 0 ? bytes.length : newline + 1;
          if (!line.length) continue;
          let row: Record<string, unknown>;
          try {
            row = JSON.parse(line.toString("utf8")) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (
            row.type === "USER_INPUT" &&
            typeof row.content === "string" &&
            typeof row.created_at === "string" &&
            Number.isFinite(Date.parse(row.created_at))
          ) {
            if (redactTrace(row.content).includes(input.notification)) {
              evidence = {
                session: structuredClone(session),
                history: {
                  relativePath: path.relative(home, transcriptPath),
                  byteOffset: start + (lineEnd - line.length),
                  sha256: createHash("sha256").update(line).digest("hex"),
                  nativeTimestamp: row.created_at
                }
              };
            }
          }
        }
        if (evidence) return evidence;
      } finally {
        await file.close();
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Antigravity ACP omits `rawOutput`/`content` on completed MCP `tool_call_update`
 * frames while persisting the tool output to the isolated session's own
 * `transcript_full.jsonl` (and `transcript.jsonl`). Read only inside the
 * isolated `home` directory and correlate each `PLANNER_RESPONSE.tool_calls`
 * entry with its paired `GENERIC` output step.
 */
export async function hydrateAgyToolOutput(
  home: string,
  sessionId: string,
  toolName: string,
  consumedSteps: Set<number>
): Promise<string | undefined> {
  if (!home || !UUID_PATTERN.test(sessionId) || !toolName) return undefined;
  const resolvedHome = path.resolve(home);
  try {
    if (await fs.realpath(resolvedHome) !== resolvedHome) return undefined;
  } catch {
    return undefined;
  }
  const logsDir = path.join(
    resolvedHome,
    ".gemini",
    "antigravity-cli",
    "brain",
    sessionId,
    ".system_generated",
    "logs"
  );
  for (const filename of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const transcriptPath = path.join(logsDir, filename);
    try {
      if (await fs.realpath(transcriptPath) !== path.resolve(transcriptPath)) continue;
      const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      const file = await fs.open(transcriptPath, flags);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0) continue;
        const start = Math.max(0, stat.size - 4 * 1024 * 1024);
        const tail = Buffer.alloc(stat.size - start);
        const read = await file.read(tail, 0, tail.length, start);
        const bytes = tail.subarray(0, read.bytesRead);
        const raw = bytes.toString("utf8");
        const lines = (start > 0 ? raw.slice(raw.indexOf("\n") + 1) : raw).split(/\r?\n/);
        const rows: Array<Record<string, unknown>> = [];
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              rows.push(parsed as Record<string, unknown>);
            }
          } catch {
            continue;
          }
        }
        // Pair each PLANNER_RESPONSE tool_calls[k] with its subsequent GENERIC step.
        let expectedNames: string[] = [];
        let cursor = 0;
        let matched: { stepIndex: number; content: string } | undefined;
        for (const row of rows) {
          if (row.type === "PLANNER_RESPONSE" && Array.isArray(row.tool_calls)) {
            expectedNames = row.tool_calls
              .map((entry) =>
                entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).name === "string"
                  ? (entry as Record<string, unknown>).name as string
                  : ""
              );
            cursor = 0;
            continue;
          }
          if (
            row.type === "GENERIC" &&
            row.status === "DONE" &&
            typeof row.content === "string" &&
            typeof row.step_index === "number"
          ) {
            const pairedName = expectedNames[cursor];
            cursor += 1;
            if (pairedName === toolName && !consumedSteps.has(row.step_index)) {
              matched = { stepIndex: row.step_index, content: row.content };
            }
          }
        }
        if (matched) {
          consumedSteps.add(matched.stepIndex);
          return matched.content;
        }
      } finally {
        await file.close();
      }
    } catch {
      continue;
    }
  }
  return undefined;
}
