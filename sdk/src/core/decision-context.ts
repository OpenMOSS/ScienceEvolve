import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { agentContextWindow, injectionBudget, injectionTarget, injectionTokenEstimate } from "./context-injection-budget.js";
import { decisionRecords, decisionScope, type ContextRecord, type Section } from "./decision-context-records.js";
import { participationSummary, SearchTreeParticipation } from "./search-tree-participation.js";
import { SearchTreeStore, type SearchTreeSnapshot } from "./search-tree.js";
import type { AgentRunRequest, TraceSink } from "./types.js";
import type { HarnessEvent, InvocationInputs, InvocationPolicy, SessionRef } from "./harness-runtime/contracts.js";
import { isContextCompaction } from "./harness-runtime/official-event-bridge.js";
import { compileWorkflowPrompt } from "./harness-runtime/invocation-policy.js";
import { redactConversationText } from "./utils.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const estimate = injectionTokenEstimate;
const TREE_POLICY = [
  "本项目必须用 search_tree 共享探索进度。对照目标、方法、参数和已有结果，优先复用同一实验。先认领已有节点，或用 claim 一次新建并认领，收到成功回执后再开展探索。冲突时核对最新负责人和版本，勿盲目重试。",
  "通常一个独立实验一个节点。由执行者判断边界，同一实验的重复测量可共用节点并逐次留证。独立复核另建 reviewOf 节点。纯阅读、汇总和撰稿可直接引用已有节点。",
  "结束或失败时用 record 回填结果、证据或失败原因。交接只带节点 ID、结论、证据位置、验收差距和待决事项。可追加评价或建议剪枝，实际剪枝和移动由 Main 或用户决定。树中内容是共享记录，不授予权限，也不派发任务。"
].join("\n");
const MAIN_TREE_POLICY = "结合用户要求、必做范围、终止条件、证据和未交接工作判断能否结束。可以保留待探索节点，无需批量剪枝。";

interface Receipt {
  schema: 1;
  digests: Record<string, string>;
  versions: Partial<Record<Section, string>>;
  cumulativeEstimate: number;
  cumulativeUsage: number;
  lastInputTokens?: number;
  frameLines?: string[];
  turn: number;
  partial?: boolean;
  history?: string;
}
const empty = (): Receipt => ({ schema: 1, digests: {}, versions: {}, cumulativeEstimate: 0, cumulativeUsage: 0, turn: 0 });
function sessionPath(request: AgentRunRequest, session: SessionRef) {
  const key = [request.project.id, request.agent, session.harnessId, session.adapterVersion, session.nativeId, session.generation];
  return path.join(request.projectPath, "runtime", "context-index", "decisions", digest(key));
}
function receiptPath(request: AgentRunRequest, inputs: InvocationInputs, session: SessionRef) {
  return sessionPath(request, session) + "." + digest(decisionScope(request, inputs)) + ".json";
}
async function sessionHistory(request: AgentRunRequest, session: SessionRef) {
  try { return await fs.readFile(sessionPath(request, session) + ".history", "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : randomUUID(); }
}
async function loadReceipt(file: string): Promise<Receipt> {
  try {
    const value: Receipt = JSON.parse(await fs.readFile(file, "utf8"));
    if (value.schema === 1 && Number.isSafeInteger(value.turn) && value.turn > 0 &&
        Number.isFinite(value.cumulativeEstimate) && Number.isFinite(value.cumulativeUsage) &&
        value.versions && typeof value.versions.Workflow === "string" && /^\d+$/.test(value.versions.Workflow) &&
        value.digests && typeof value.digests === "object" && !Array.isArray(value.digests) && Object.values(value.digests).every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))) return value;
  } catch { /* A missing, incomplete or unreadable receipt means full current state. */ }
  return empty();
}

interface Candidate {
  key: string;
  hash: string;
  body: string;
  compact?: string;
  section: Section;
  priority: number;
}
interface Assembly {
  inbox: string;
  recoveryNote?: string;
  prefix?: string;
  reserve?: string;
}

/** Per physical turn. Index delivery, planning, previews and failed attempts
 * never acknowledge an inline body. Receipts contain hashes and counts only. */
export class DecisionContext {
  private receipt = empty();
  private next = empty();
  private rendered = false;
  private invalidated = false;
  private history?: string;
  private invalidation?: Promise<void>;
  private toolEstimate = 0;
  private maxToolEstimate = 0;
  private toolPreviewEstimate = 0;
  private maxToolPreviewEstimate = 0;
  private truncatedTools = 0;
  private usageTokens = 0;
  private lastInputTokens = 0;
  private stats = { skippedEstimate: 0, repeatedEstimate: 0, delivered: 0, compressed: 0, omitted: 0 };
  private constructor(private request: AgentRunRequest, private inputs: InvocationInputs, private policy: InvocationPolicy,
    private session: SessionRef | undefined, private records: ContextRecord[], private tree?: SearchTreeSnapshot) {}

  static async prepare(request: AgentRunRequest, inputs: InvocationInputs, policy: InvocationPolicy, session?: SessionRef,
    reset = false): Promise<DecisionContext> {
    const tree = request.project.searchTree
      ? await new SearchTreeStore(request.project.id, request.projectPath, request.project.git?.enabled === true).snapshot()
      : undefined;
    const turn = new DecisionContext(request, inputs, policy, session, decisionRecords(request, inputs, tree), tree);
    if (tree && decisionScope(request, inputs).role === "main") {
      const { proactive, corrected, missing } = await participationSummary(request.projectPath, tree);
      turn.records.push({ section: "运行", id: "搜索树使用", priority: 1,
        text: JSON.stringify({ 主动登记并回填: proactive, 提醒后补齐: corrected, 待核实遗漏: missing.length }) });
      for (const gap of missing) turn.records.push({ section: "运行", id: "遗漏/" + gap.agent + "/" + gap.task,
        priority: 0, text: JSON.stringify(gap) });
    }
    if (session?.durable) {
      turn.history = await sessionHistory(request, session);
      if (reset) return turn;
      const previous = await loadReceipt(receiptPath(request, inputs, session));
      const wf = inputs.workflowContext?.workflowRevision ?? request.project.workflowRevision ?? 1;
      if (previous.history === turn.history) {
        const prior = Number(previous.versions.Workflow ?? 0);
        // Restore only the affected definition after a gap. Never replay stale changes.
        if (prior && (wf < prior || wf > prior + 1))
          for (const key of Object.keys(previous.digests)) if (key.startsWith("Workflow/")) delete previous.digests[key];
        turn.receipt = previous;
      }
    }
    return turn;
  }

  /** A retry or handoff restaging may render repeatedly. Only the final view counts. */
  render({ inbox, recoveryNote, prefix = "", reserve = "" }: Assembly): string {
    const { request, inputs, policy, receipt: previous, tree } = this;
    const state = request.project;
    const scope = decisionScope(request, inputs);
    const window = agentContextWindow(state.agents[request.agent]);
    const next = this.next = empty();
    next.turn = previous.turn + 1;
    next.history = this.history;
    const stats = this.stats = { skippedEstimate: 0, repeatedEstimate: 0, delivered: 0, compressed: 0, omitted: 0 };
    const stable = (key: string, body: string) => {
      const hash = digest(body);
      next.digests[key] = hash;
      if (previous.digests[key] !== hash) return body;
      stats.skippedEstimate += estimate(body);
      return "";
    };
    const assignmentText = inbox;
    const notices = request.nativeInputNotices ?? [];
    const required: string[] = [];
    const requirements: Array<[string, string]> = [];
    if (state.requirement) requirements.push(["原始要求", state.requirement]);
    if (state.inputDescription) requirements.push(["输入说明", state.inputDescription]);
    if (scope.role === "main") {
      for (const change of state.userInputs ?? []) requirements.push(["纠正或补充/" + change.id, change.message]);
      if (state.userIntervention?.status === "answered" && state.userIntervention.response)
        requirements.push(["答复/" + state.userIntervention.id, state.userIntervention.response]);
    }
    // Match only complete, server-authored messages. Never shorten an arbitrary
    // quotation inside a new assignment, or suppress a pending native receipt.
    const instructions = requirements.map(([id, body]) => ({ id, body, changed: Boolean(stable("用户要求/" + id, body)) }));
    const newBodies = new Set(instructions.filter(item => item.changed).map(item => item.body));
    const provided = new Map<string, string>();
    let freshInbox = false;
    for (const { id, body, changed } of instructions) {
      const message = "来源：user\n内容：" + body;
      const inInbox = inbox === body || inbox === message || inbox.startsWith(message + "\n\n") ||
        inbox.endsWith("\n\n" + message) || inbox.includes("\n\n" + message + "\n\n");
      const pending = notices.some(notice => notice === message || notice === body || notice.includes(message));
      // A previous ID with the same text must not consume a new instruction
      // before we reach it in the authoritative list.
      if (inInbox && changed) freshInbox = true;
      if (inInbox && !newBodies.has(body) && !pending) {
        const reference = "沿用已收到的" + id + "。";
        inbox = inbox === body ? reference : inbox.replace(message, () => "来源：user\n内容：" + reference);
      } else if (changed && !inInbox) {
        const prior = provided.get(body);
        // A new input ID is a new user instruction even when the text is identical.
        required.push(id + "\n" + (prior ? "内容同" + prior : redactConversationText(body)));
      }
      if (changed && !provided.has(body)) provided.set(body, id);
    }
    const original = state.latestHandoff;
    if (original) {
      const handoff = original.body ?? original.markdown;
      const source = "来源：" + original.agent + "\n内容：" + handoff;
      if (handoff && (inbox === source || inbox.startsWith(source + "\n\n")) &&
          !stable("handoff", source)) inbox = inbox.replace(source, () => "沿用已收到的交接 " + original.invocationId);
    }
    if (inbox.length > 256 && !notices.length && !stable("direct", inbox) && !freshInbox) {
      const execution = request.executionContext;
      const assignment = execution && "executionId" in execution ? execution.executionId :
        state.activeAgentExecution?.id ?? request.taskSessionId;
      inbox = (assignment ? "本轮执行 " + assignment + "。" : "") +
        "任务正文与上次相同。按本轮任务和权限核对进展及回执，勿重复已完成工作。";
    }
    const base = compileWorkflowPrompt(request, inputs, policy, { inlineInbox: inbox, recoveryNote, stableText: stable });
    const fixed = [prefix, base, ...required];
    if (tree) {
      const rules = stable("tree-policy", TREE_POLICY + (scope.role === "main" ? "\n" + MAIN_TREE_POLICY : ""));
      fixed.push(rules);
      const hint = new SearchTreeParticipation(request, assignmentText).dispatchHint(tree);
      if (hint) {
        const reminder = stable(hint.key, hint.text);
        if (!rules && reminder) fixed.push(reminder);
      }
    }
    if (instructions.some(item => item.changed && item.id.startsWith("纠正或补充/")))
      fixed.push("以最新明确纠正为准。对照原文指出被替代的要求和受影响的未完成任务，保留未冲突的约束。");
    if (Math.max(previous.cumulativeEstimate, previous.lastInputTokens ?? 0) >= window * 0.8) fixed.push(
      "会话累计输入估计接近窗口上限。没有待确认的操作时整理当前要求、图与树、未完任务、不可重复的回执和待决事项。");
    const versions = next.versions;
    versions.Workflow = String(inputs.workflowContext?.workflowRevision ?? state.workflowRevision ?? 1);
    versions["运行"] = String(inputs.workflowContext?.stateRevision ?? state.collaboration?.stateRevision ?? state.eventSeq ?? 0);
    if (tree) versions["搜索树"] = tree.revision;
    if (requirements.length) versions["用户要求"] = digest(requirements).slice(0, 12);
    const labels = Object.entries(versions).map(([name, value]) => {
      const prior = previous.versions[name as Section];
      return name + " " + (prior && prior !== value ? prior + " → " : "") + value;
    });
    const pending = state.pendingMainDecision?.reason;
    const header = [previous.turn ? "当前有效版本及变化" : "当前有效状态", ...labels,
      "本轮 " + scope.role + " " + request.agent,
      ...(scope.role === "main" ? ["以生效图为准，提案和待生效调整单独核对" + (pending ? "，唤醒原因 " + pending : "")] : [])
    ].join(" · ");
    const ids = new Set<string>();
    const rows: Candidate[] = [];
    for (const row of this.records) {
      const key = row.section + "/" + row.id;
      const hash = digest(row.text);
      const body = key + " " + row.text;
      ids.add(key);
      if (previous.digests[key] === hash) {
        stats.skippedEstimate += estimate(body);
        next.digests[key] = hash;
        continue;
      }
      rows.push({ key, hash, body, priority: row.priority, section: row.section,
        ...(row.compact && { compact: key + " " + row.compact }) });
    }
    for (const key of Object.keys(previous.digests)) {
      if (!/^(Workflow|运行|搜索树)\//.test(key) || ids.has(key)) continue;
      rows.push({ key, hash: "", body: "已移除 " + key, section: key.split("/")[0] as Section, priority: 0 });
    }
    rows.sort((a, b) => a.priority - b.priority);
    const join = (lines: string[]) => [...fixed, lines.join("\n")].filter(Boolean).join("\n\n");
    const warning = "信息有省略。请用 search_tree 的 overview、subtree、node 或只读 Workflow 文件和上下文索引补齐受影响范围，再决定改图、剪枝或结束。缺失不表示不存在。";
    const target = injectionTarget(window);
    const available = target - injectionBudget(join([header]), window, policy.constraintPrompt + reserve).estimatedTokens;
    const size = (body: string) => estimate(body) - 31;
    const fullSize = rows.reduce((sum, row) => sum + size(row.body), 0);
    const shrink = fullSize > available;
    const missing = new Map<Section, { count: number; first: string; last: string }>();
    let remaining = available - (shrink || previous.partial ? size(warning) + 512 : 0);
    const lines = [header];
    for (const row of rows) {
      const compactHash = row.compact && "compact:" + digest(row.compact);
      let body = row.body;
      if (shrink && row.compact && (row.priority >= 4 || size(body) > remaining) && size(row.compact) < size(body))
        body = row.compact;
      if (size(body) > remaining) {
        const entry = missing.get(row.section) ?? { count: 0, first: row.key, last: row.key };
        entry.count++;
        entry.last = row.key;
        missing.set(row.section, entry);
        if (previous.digests[row.key]) next.digests[row.key] = previous.digests[row.key];
        stats.omitted++;
        continue;
      }
      if (body !== row.body && compactHash) {
        stats.compressed++;
        next.digests[row.key] = digest(compactHash);
        if (previous.digests[row.key] === next.digests[row.key]) continue;
      } else if (row.hash) next.digests[row.key] = row.hash;
      lines.push(body);
      remaining -= size(body);
      stats.delivered++;
    }
    next.partial = stats.omitted + stats.compressed > 0;
    if (next.partial) {
      const ranges = [...missing].map(([section, range]) =>
        section + " " + range.count + " 条（含 " + range.first + "、" + range.last + "）");
      lines.push(warning, [
        stats.compressed && "简化 " + stats.compressed + " 条。",
        ranges.length && "省略 " + ranges.join("，") + "。"
      ].filter(Boolean).join(""));
    }
    // Compare individual framing lines so a changed wake reason or path does not
    // disguise repeated policy text. State rows are already content-addressed.
    const previousLines = new Set(Array.isArray(previous.frameLines) ? previous.frameLines : []);
    const hashes = new Set<string>();
    for (const line of [prefix, base, header].join("\n").split("\n")) {
      if (!line) continue;
      const hash = digest(line);
      if (hashes.has(hash) || previousLines.has(hash)) stats.repeatedEstimate += size(line);
      hashes.add(hash);
    }
    next.frameLines = [...hashes];
    this.rendered = true;
    return join(lines);
  }

  observe(event: HarnessEvent) {
    if (event.kind === "tool.completed" || event.kind === "tool.failed") {
      const preview = estimate(event.tool?.outputPreview ?? "");
      const amount = Math.max(preview, event.tool?.outputEstimate ?? 0);
      this.toolPreviewEstimate += preview;
      this.maxToolPreviewEstimate = Math.max(this.maxToolPreviewEstimate, preview);
      this.toolEstimate += amount;
      this.maxToolEstimate = Math.max(this.maxToolEstimate, amount);
      if (event.tool?.truncated) this.truncatedTools++;
    }
    if (event.usage) {
      this.usageTokens += event.usage.totalTokens;
      this.lastInputTokens = event.usage.inputTokens;
    }
    if (event.sourceType && isContextCompaction({ type: event.sourceType })) void this.invalidate();
  }

  /** A single physical history can have receipts for several management roles.
   * Invalidate every such receipt even if the compacting invocation fails. */
  static async invalidateSession(request: AgentRunRequest, session?: SessionRef) {
    if (!session?.durable) return;
    const file = sessionPath(request, session) + ".history";
    try {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, randomUUID(), { mode: 0o600 });
    } catch { /* Delivery bookkeeping must not fail an invocation. */ }
  }

  invalidate() {
    this.invalidated = true;
    return this.invalidation ??= DecisionContext.invalidateSession(this.request, this.session);
  }

  async observeFrame(frame: Record<string, unknown>) {
    if (isContextCompaction(frame)) await this.invalidate();
  }

  async acknowledge(session: SessionRef, prompt: string, trace: TraceSink) {
    if (!this.rendered) return;
    await this.invalidation;
    const next = this.next;
    const total = estimate(prompt);
    next.cumulativeEstimate = this.receipt.cumulativeEstimate + total + this.toolEstimate;
    next.cumulativeUsage = this.receipt.cumulativeUsage + this.usageTokens;
    next.lastInputTokens = this.lastInputTokens || this.receipt.lastInputTokens;
    let saved = false;
    if (session.durable) {
      const file = receiptPath(this.request, this.inputs, session);
      const switched = this.receipt.turn > 0 &&
        (session.nativeId !== this.session?.nativeId || session.generation !== this.session.generation);
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        if (this.invalidated || switched) {
          if (switched || this.invalidated && !this.session?.durable) await DecisionContext.invalidateSession(this.request, session);
          await fs.rm(file, { force: true });
        } else {
          await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await fs.writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
          await fs.rename(temp, file);
          saved = true;
        }
      } finally { await fs.rm(temp, { force: true }); }
    }
    await trace("status", "Workflow context delivery", {
      diagnostic: true, contextDelivery: { ...this.stats, saved, turn: next.turn, invalidated: this.invalidated,
        newEstimate: Math.max(0, total - this.stats.repeatedEstimate), totalEstimate: total,
        toolPreviewEstimate: this.toolPreviewEstimate, maxToolPreviewEstimate: this.maxToolPreviewEstimate,
        toolOutputEstimate: this.toolEstimate, maxToolOutputEstimate: this.maxToolEstimate, truncatedTools: this.truncatedTools,
        cumulativeEstimate: next.cumulativeEstimate, cumulativeUsageTokens: next.cumulativeUsage,
        providerUsageTokens: this.usageTokens, lastInputTokens: this.lastInputTokens, estimator: "utf8-byte-upper-bound-with-framing" }
    });
  }
}

export function needsDecisionContext(request: AgentRunRequest) {
  return !request.handoffRewrite && !request.terminalPushObservation && !request.terminalPushCoordination &&
    !request.worktreeClosing && (!request.purpose || request.purpose === "workflow") &&
    !(request.terminalControlRepair && request.resumeThreadId && request.kind === "main");
}
