import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ownsClaim } from "./search-tree-commands.js";
import { SearchTreeStore, type SearchTreeActor, type SearchTreeSnapshot } from "./search-tree.js";
import type { AgentRunRequest, ControlAction } from "./types.js";

type Agent = Extract<SearchTreeActor, { kind: "agent" }>;
export function treeInvocationActor(request: AgentRunRequest, role?: string): Agent {
  const context = request.executionContext;
  const execution = context && "executionId" in context ? context : undefined;
  const active = request.project.activeAgentExecution;
  const executionId = execution?.executionId ?? (context ? undefined :
    (active?.agent === request.agent ? active.id : request.taskSessionId));
  return {
    kind: "agent", agentId: request.agent, invocationId: request.invocationId,
    role: role === "main" && request.agent === "main" && request.kind === "main" ? "main" :
      role === "leader" ? "leader" : "worker",
    ...(executionId && { executionId }),
    ...(execution && { ownershipEpoch: execution.ownershipEpoch, taskId: execution.taskId ?? execution.executionId }),
    ...(context?.groupRunId && { scopeId: context.groupRunId }),
    ...(context?.role === "leader" && { coordinatorEpoch: context.coordinatorEpoch })
  };
}

interface Participation {
  agent: string;
  task: string;
  reminded: string[];
  active: string[];
  completed: string[];
  status: "active" | "missing" | "returned" | "proactive" | "corrected";
  missing?: "claim" | "record";
}
const directory = (root: string) => path.join(root, "runtime", "search-tree-participation");
const serial = new Map<string, Promise<unknown>>();
const claimHint = "请先在搜索树中认领或新建本次实验节点。";
function ledgerId(projectId: string, a: Agent) {
  return createHash("sha256").update(JSON.stringify([projectId, a.agentId, a.taskId,
    a.executionId ?? a.invocationId, a.ownershipEpoch])).digest("hex");
}

// Advisory only. Never infer permissions, completion or successful registration
// from a phrase, tool name, tool arguments or directory read.
function exploration(message: string) {
  if (/仅(?:需|作)?(?:阅读|汇总|整理|撰写|引用)|无需(?:重跑|实验|复算)|不(?:做|要|用)(?:新|重新)?(?:实验|运行)|(?:only summarize|no new experiments|do not (?:run|repeat))/i.test(message)) return false;
  return /(?:运行|开展|执行|进行|完成|做|跑|设计并执行|已完成|已做).{0,18}(?:实验|测试|测量|探索|消融|复算)|独立(?:验证|复算|复核|复现)|(?:run|conduct|perform|ran|completed|executed) (?:\S+ ){0,4}(?:experiment|trial|benchmark|ablation|measurement)|independent(?:ly)? (?:verify|replicat|recomput)/i.test(message);
}

/** One advisory ledger per actual task/ownership epoch. Git is authoritative.
 * No diagnostics failure may revoke a successful write or block an action. */
export class SearchTreeParticipation {
  private readonly actor: Agent;
  private readonly file: string;
  private readonly assigned: boolean;
  private readonly management: boolean;
  private experimentToolUsed = false;
  constructor(private request: AgentRunRequest, assignment = "") {
    this.actor = treeInvocationActor(request);
    const a = this.actor;
    const id = ledgerId(request.project.id, a);
    this.file = path.join(directory(request.projectPath), id + ".json");
    const task = a.taskId && request.project.tasks?.find(t => t.id === a.taskId);
    this.management = request.kind === "main" || request.executionContext?.role === "leader";
    this.assigned = !this.management && exploration(task ? task.assignment : assignment);
  }

  dispatchHint(snapshot: SearchTreeSnapshot) {
    if (!this.assigned || snapshot.tree.nodes.some(n => (n.claim && ownsClaim(n.claim, this.actor)) ||
        (n.recorded?.actor.kind === "agent" && ownsClaim({ actor: n.recorded.actor, at: "" }, this.actor)))) return;
    return { key: "dispatch/" + ledgerId(this.request.project.id, this.actor), text: claimHint };
  }

  observeTool(name: string) {
    if (/sii_(?:submit_experiment|register_experiment|submit_batch)$/.test(name)) this.experimentToolUsed = true;
  }

  async afterWrite(snapshot: SearchTreeSnapshot) {
    if (["claim", "record", "release"].includes(snapshot.tree.update.operation ?? ""))
      await this.check("write", "");
  }

  async control(action: ControlAction) {
    if (action.tool === "finish_task") return this.check("handoff", action.summary ?? "");
    if (action.tool === "publish_artifact" || this.experimentToolUsed)
      return this.check("tool", "");
  }

  async handoff(summary: string) { return this.check("handoff", summary); }

  private check(phase: "write" | "handoff" | "tool", summary: string): Promise<string | undefined> {
    const pending = (serial.get(this.file) ?? Promise.resolve()).then(async () => {
      const a = this.actor;
      const prior: Participation | undefined = await fs.readFile(this.file, "utf8").then(JSON.parse).catch(() => undefined);
      // Main and group Leaders routinely summarize experiments by others. Only
      // treat a management summary as personal work when the author says so.
      const personal = /(?:我|本人)(?:已|刚|亲自|自行|独立|经|在本轮)*(?:做|运行|完成|执行|开展|跑|复算)|\bI (?:personally |have )?(?:ran|conducted|completed|performed|executed)\b/i.test(summary);
      const expected = this.experimentToolUsed || this.assigned || ((!this.management || personal) && exploration(summary));
      if (!expected && !prior && phase === "tool") return;
      // An idempotent write can return its original revision after a later handoff.
      // Always reconcile against the current head, never an old receipt.
      const { tree } = await new SearchTreeStore(this.request.project.id, this.request.projectPath,
        this.request.project.git?.enabled === true).snapshot();
      const mine = (other: SearchTreeActor) => other.kind === "agent" && ownsClaim({ actor: other, at: "" }, a);
      const active = tree.nodes.filter(n => n.claim && ownsClaim(n.claim, a)).map(n => n.id).sort();
      const completed = tree.nodes.filter(n => n.recorded && mine(n.recorded.actor) &&
        (n.execution?.status === "succeeded" || n.execution?.status === "failed")).map(n => n.id).sort();
      const returned = !active.length && !completed.length && (prior?.active.length || prior?.status === "returned" ||
        tree.nodes.some(n => n.notes?.some(note => note.action === "release" && mine(note.actor))));
      if (!expected && !prior && !active.length && !completed.length) return;
      const data: Participation = { agent: a.agentId, task: a.taskId ?? a.executionId ?? a.invocationId,
        active, completed, reminded: prior?.reminded ?? [], status: active.length ? "active" : returned ? "returned" :
          completed.length ? prior?.reminded.length ? "corrected" : "proactive" : "missing" };
      let reminder: string | undefined;
      if (active.length && (phase === "handoff" || prior?.missing === "record")) {
        data.missing = "record";
        const missing = active.filter(id => !data.reminded.includes("record/" + id));
        if (missing.length && phase === "handoff") {
          reminder = "请把结果或失败原因及证据回填到节点 " + missing.slice(0, 8).join("、") +
            (missing.length > 8 ? " 等 " + missing.length + " 个节点" : "") + "。";
          data.reminded.push(...missing.map(id => "record/" + id));
        }
      } else if (!active.length && !completed.length && !returned && (expected || prior?.missing)) {
        data.missing = "claim";
        const key = phase === "handoff" || this.experimentToolUsed ? "backfill" : "claim";
        if (phase !== "write" && !data.reminded.includes(key)) {
          reminder = key === "backfill" ? "如已完成实验，请补登记实验和证据，保留实际执行时间，无需重跑。" : claimHint;
          data.reminded.push(key);
        }
      }
      if (data.missing) data.status = "missing";
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = this.file + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
        await fs.rename(temp, this.file);
      } finally { await fs.rm(temp, { force: true }); }
      return reminder;
    }).catch(() => undefined);
    serial.set(this.file, pending);
    return pending.finally(() => { if (serial.get(this.file) === pending) serial.delete(this.file); });
  }
}

export async function participationSummary(root: string, snapshot?: SearchTreeSnapshot) {
  const dir = directory(root);
  const names = (await fs.readdir(dir).catch(() => [])).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
  const rows: Participation[] = [];
  const live = new Map<string, string>();
  if (snapshot) for (const n of snapshot.tree.nodes) if (n.claim)
    live.set(n.id, ledgerId(snapshot.tree.projectId, n.claim.actor) + ".json");
  for (let i = 0; i < names.length; i += 32) {
    const batch = await Promise.all(names.slice(i, i + 32).map(name => fs.readFile(path.join(dir, name), "utf8")
      .then(JSON.parse).catch(() => undefined)));
    for (const [offset, row] of batch.entries()) {
      if (!row || typeof row.task !== "string" || !Array.isArray(row.active)) continue;
      if (snapshot && row.missing === "record") {
        row.active = row.active.filter((id: string) => live.get(id) === names[i + offset]);
        if (!row.active.length) continue; // The owner has since released or transferred the claim.
      }
      rows.push(row);
    }
  }
  return { proactive: rows.filter(r => r.status === "proactive").length,
    corrected: rows.filter(r => r.status === "corrected").length,
    missing: rows.filter(r => r.status === "missing").map(r => ({ agent: r.agent, task: r.task,
      missing: r.missing, nodes: r.active })).sort((a, b) => a.task.localeCompare(b.task)) };
}
