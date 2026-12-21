export const MODEL_BALANCE_CODE = "MODEL_INSUFFICIENT_BALANCE";
export const MODEL_BALANCE_MESSAGE = "模型调用余额不足。";
export const MODEL_BALANCE_RECOVERY = "可用额度不足以支付本次模型请求。补充额度后，可以继续此项目。";
export const MODEL_RATE_LIMIT_CODE = "MODEL_RATE_LIMITED";
export const MODEL_TOOL_FORMAT_CODE = "MODEL_TOOL_FORMAT_UNSUPPORTED";
export const MODEL_TOOL_FORMAT_MESSAGE = "当前模型不支持所需的自定义工具格式。";
export const MODEL_OUTPUT_LIMIT_CODE = "MODEL_OUTPUT_LIMIT_EXCEEDED";
export const MODEL_OUTPUT_LIMIT_MESSAGE = "模型单次输出达到上限。请缩短单次交付内容或切换输出上限更高的模型，再从断点恢复。";

const balance = { code: MODEL_BALANCE_CODE, kind: "balance", label: "余额不足",
  message: MODEL_BALANCE_MESSAGE, reason: MODEL_BALANCE_RECOVERY } as const;
const rateLimit = { code: MODEL_RATE_LIMIT_CODE, kind: "rate-limit", label: "模型请求受限",
  message: "模型请求受限。", reason: "模型服务暂时限制了请求。请稍后从断点恢复。" } as const;
const toolFormat = { code: MODEL_TOOL_FORMAT_CODE, kind: "configuration", label: "工具格式不兼容",
  message: MODEL_TOOL_FORMAT_MESSAGE, reason: MODEL_TOOL_FORMAT_MESSAGE + "请切换兼容模型或更新工具配置后从断点恢复。" } as const;
const outputLimit = { code: MODEL_OUTPUT_LIMIT_CODE, kind: "configuration", label: "单次输出达到上限",
  message: MODEL_OUTPUT_LIMIT_MESSAGE, reason: MODEL_OUTPUT_LIMIT_MESSAGE } as const;
const modelError = { code: "MODEL_CALL_FAILED", kind: "model-error", label: "模型调用失败",
  message: "模型调用失败。", reason: "本次模型调用失败。请稍后从断点恢复。" } as const;
type ModelFailurePresentation = typeof balance | typeof rateLimit | typeof toolFormat | typeof outputLimit | typeof modelError;
export type ModelInterruptionCode = ModelFailurePresentation["code"];

function diagnosticFields(input: unknown): unknown[] {
  if (!input || typeof input !== "object") return [input];
  const d = input as Record<string, unknown>;
  return [d.httpStatus, d.status, d.code, d.type, d.errorCode, d.kind, d.message, d.redactedMessage, d.protocolMessage, d.reason];
}

const insufficientFunds = /\b(?:402\s+payment required|(?:http(?: status)?|unexpected status)\s*[:=]?\s*402|gateway error \(402\)|insufficient[ _-](?:project reservation|(?:user[ _-]|token[ _-])?quota|balance|credits?|funds)|billing_hard_limit_reached|credit balance is too low|subscription quota insufficient|(?:user|token) quota is not enough)\b|(?:余额|额度)不足|预扣费额度失败/i;
const throttled = /\b(?:429\s+too many requests|(?:http(?: status)?|unexpected status|status code)\s*[:=]?\s*429|gateway error \(429\)|too[ _-]many[ _-]requests|rate[ _-]limit(?:ed|[ _-](?:exceeded|error|reached))?)\b/i;
const nativeTurnFailed = /\bCodex resident turn did not complete successfully\b/i;
const unsupportedToolGrammar = /\bcustom tools? (?:with (?:a )?)?grammar formats? (?:is|are) not supported\b/i;
// A rejected request may mention max_output_tokens without producing any output.
const outputTruncated = /\bincomplete response returned,?\s*reason:\s*(?:max_output_tokens|max_tokens|length)\b/i;

function matchesPresentation(facts: readonly unknown[], presentation: ModelFailurePresentation, pattern: RegExp): boolean {
  return facts.some(text => typeof text === "string" && (text === presentation.code ||
    (presentation.kind !== "configuration" && text === presentation.kind) ||
    text === presentation.label || text === presentation.message || text === presentation.reason || pattern.test(text)));
}

/** Use only at failed model boundaries or on diagnostic fields. A 429 may carry a more specific billing error. */
export function modelFailurePresentation(...evidence: unknown[]): ModelFailurePresentation | undefined {
  const facts = evidence.flatMap(diagnosticFields);
  if (facts.includes(402) || facts.includes("402") || matchesPresentation(facts, balance, insufficientFunds)) return balance;
  if (facts.includes(429) || facts.includes("429") || matchesPresentation(facts, rateLimit, throttled)) return rateLimit;
  if (matchesPresentation(facts, toolFormat, unsupportedToolGrammar)) return toolFormat;
  if (matchesPresentation(facts, outputLimit, outputTruncated)) return outputLimit;
  if (matchesPresentation(facts, modelError, nativeTurnFailed)) return modelError;
  return undefined;
}

export function isModelBalanceError(value: unknown): boolean {
  return modelFailurePresentation(value)?.kind === "balance";
}

interface FailureEvidence {
  status: string;
  errorCode: string | null;
  redactedMessage: string;
  scope?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export function currentProjectModelFailure(project: {
  status: string;
  phase?: string;
  lastError?: string;
  runtime?: { status: string; waiting?: { kind: string; reason: string } };
  failureSummary?: { latestAttempt?: FailureEvidence };
  failureAttempts?: readonly FailureEvidence[];
}) {
  if (project.status !== "interrupted" || /^(?:git:|online:|storage-recovery-required|collaboration:writer-lease-lost)/.test(project.phase ?? ""))
    return undefined;
  const waiting = project.runtime?.status === project.status ? project.runtime.waiting : undefined;
  if (waiting && !["balance", "rate-limit", "model-error", "recovery", "configuration", "authorization"].includes(waiting.kind))
    return undefined;
  const currentError = project.lastError || waiting?.reason;
  if (currentError && /\bgithub\b/i.test(currentError) && !nativeTurnFailed.test(currentError)) return undefined;
  const latest = project.failureSummary?.latestAttempt ?? project.failureAttempts?.at(-1);
  const currentAttempt = currentError && latest?.status === "failed" && latest.redactedMessage === currentError ? latest : undefined;
  if (currentAttempt?.scope === "git" || currentAttempt?.scope === "control" || currentAttempt?.metadata?.provider === "github")
    return undefined;
  return modelFailurePresentation(currentError, currentAttempt, currentAttempt?.metadata,
    waiting && waiting.reason === currentError && waiting.kind);
}
