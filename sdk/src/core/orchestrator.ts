import { usesCollaborationScheduler } from "./types.js";
import { projectListSummary, publicProjectInterruption, type ProjectListItem } from "./project-list-summary.js";
import { SearchTreeRequestError, SearchTreeStore, searchTreeRequestSchema } from "./search-tree.js";
import { summarizeFailureAttempts } from "./internal/shared/failure-attempt-history.js";
import type { ProjectAgentQueueSource } from "./agent-queue-view.js";
import { checkpointWorkflowRecovery, finishWorkflowRecovery, hasUserWorkflowPause } from "./workflow-recovery.js";
import { assertWorkflowSessionHarnesses } from "./workflow-session-compatibility.js";
import type { WorkflowAdjustmentPageInput } from "./workflow-adjustments.js";
import { credentialFreeAgentConfiguration } from "./scoped-agent-configuration.js";
import { InvocationPerformanceTracker } from "./invocation-performance.js";
import { isDeepStrictEqual } from "node:util";
import { CollaborationStateError } from "./collaboration-state/errors.js";
import path from "node:path";
import { ZodError, type z } from "zod";
import type { AppConfig } from "./config.js";
import { AgentScheduler, DEFAULT_AGENT_KIND_CAPACITY } from "./agent-scheduler.js";
import type { AgentConfig, AgentConfigMap, CollaborationDissolutionPlan, CollaborationRuntimeUserInteractionLifecycle, AgentName, AgentMcpServer, AgentProgress, AgentQueueSnapshot, AgentKind, AgentRunner, AgentOrchestrationTemplate, ProjectComputeUsage, ProjectTokenUsage, ProjectGitState, ProjectState, ProjectView, ThreadTokenUsageCursor, TokenUsageTotals, TimelineEvent } from "./types.js";
import { dissolveCollaborationGroup } from "./collaboration-dissolution.js";
import { buildAgentQueueSnapshot } from "./agent-queue-view.js";
import { readProjectGitGraph, type GitGraphPage } from "./git-graph.js";
import type { CollaborationProjectResumeOptions, CollaborationRuntimeLifecycle } from "./collaboration-runtime.js";
import { DEFAULT_MODEL_ACTIVITY_IDLE_WINDOW_MS, DEFAULT_TOOL_ACTIVITY_IDLE_WINDOW_MS, type InvocationActivityTimeoutOptions } from "./internal/shared/invocation-activity.js";
import {
  applyGatewayUsageReport,
  createProjectTokenUsage,
  emptyTokenUsageTotals,
  gatewayUsageReportFromData,
  isProjectTokenUsage as isSharedProjectTokenUsage,
  refreshUsageCompleteness
} from "./internal/shared/token-usage-ledger.js";
import { cancellationLabel, type CancellationRequest } from "./cancellation.js";
import {
  DEFAULT_HARNESS_ID,
  type AgentProtocol
} from "./agent-runtime.js";
import {
  harnessCatalogRegistry,
  harnessSupportsNativeProfile,
  selectModelProtocol,
  toPublicHarnessDescriptor
} from "./harness-runtime/registry.js";
import { DEFAULT_AGENT_ORCHESTRATION_TEMPLATE, agentTemplateFor, loopIterationCount } from "./agent-orchestration.js";
import {
  agentDefinitionFor,
  SYSTEM_CONTROLLER_AGENT,
  isSystemController
} from "./system-controller.js";
import {
  emptyProjectComputeUsage,
  isProjectComputeUsage
} from "./inspire-compute-usage.js";
import { ProjectStorage } from "./storage.js";
import { SkillCatalog } from "./skill-catalog.js";
import { agentDisplayState, agentProgressState } from "./internal/shared/project-runtime-status.js";
import { workflowProgressPercent } from "./workflow-progress.js";
import { MainDecisionValidationError, resolveMainDecision } from "./main-decision.js";
import { startControlActionBridge } from "./orchestration-control-bridge.js";
import { createProjectSchema, defaultInstructionsForAgent, mergeAgentConfigs, withoutLegacyAgentProxy, normalizeAgentOrchestrationTemplate, normalizedAgentMcpServers, normalizedAgentSkills, projectUserInputSchema, publicAgentConfigs } from "./validation.js";
import { newId, nowIso } from "./utils.js";
import {
  migrateLegacyGatewayReasoning,
  resolveGatewayReasoning
} from "./gateway-reasoning.js";
import type { GatewayStore } from "./agent-runtime.js";
import type { GitHubAccountStore } from "./github-accounts.js";
import { affectedCollaborationGroupIds } from "./workflow-reconfiguration.js";
export { affectedCollaborationGroupIds } from "./workflow-reconfiguration.js";
import { type AgentOrchestrationProposal } from "./agent-orchestration-reconfiguration.js";
import { materializeProjectSkills, validateProjectSkillReferences } from "./project-skills.js";
import { materializeProjectMcps, validateProjectMcpReferences } from "./project-mcp.js";

interface RuntimeProject {
  state: ProjectState;
  mainInputRefresh?: MainInputRefreshRequest;
  cancellationFinalizing?: Promise<void>;
  /** Ephemeral telemetry used to build a durable, credential-free checkpoint. */
  activeInvocationTelemetry?: ActiveInvocationTelemetry;
  eventQueue: Promise<void>;
}

interface ActiveInvocationTelemetry {
  invocationId: string;
  agent: AgentName;
  kind: AgentKind;
  startedAt: string;
  lastActivityAt: string;
  workspacePath?: string;
  runtimePath?: string;
  threadId?: string;
  traceTail: string[];
  activeTools: string[];
  partialOutput: string;
  partialHandoff?: string;
}

interface MainInputRefreshRequest {
  inputIds: string[];
  requestedAt: string;
  pendingWrites: number;
  writesSettled: Promise<void>;
  resolveWritesSettled: () => void;
}

interface EventDraft {
  type: TimelineEvent["type"];
  level?: TimelineEvent["level"];
  agent?: AgentName;
  message: string;
  data?: Record<string, unknown>;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function mcpServersEqual(
  left: readonly AgentMcpServer[],
  right: readonly AgentMcpServer[]
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (server, index) =>
        server.name === right[index]?.name &&
        server.url === right[index]?.url &&
        server.project === right[index]?.project
    )
  );
}

export const AGENT_ACTIVITY_IDLE_WINDOW_MS = DEFAULT_MODEL_ACTIVITY_IDLE_WINDOW_MS;
export const AGENT_TOOL_ACTIVITY_IDLE_WINDOW_MS = DEFAULT_TOOL_ACTIVITY_IDLE_WINDOW_MS;
export const WORKER_INVOCATION_FAILURE_LIMIT = 5;
export const MAIN_AUTOMATIC_RETRY_LIMIT = 1;
/** Maximum time an interrupt may wait after abort before cleanup is forced. */
export const DEFAULT_INTERRUPT_FORCE_TIMEOUT_MS = 8_000;

export { InvocationPerformanceTracker, updatedPerformanceAggregate } from "./invocation-performance.js";

export const EXECUTION_TOKEN_GRACE_MS = 0;
export const EXECUTION_TOKEN_IDLE_WINDOW_MS = AGENT_ACTIVITY_IDLE_WINDOW_MS;
export const EXECUTION_TOKEN_FINAL_FALLBACK_MS = 120 * 60_000;

interface AgentApiWatchdogConfig extends InvocationActivityTimeoutOptions {
  /** Injectable only for deterministic control-channel startup tests. */
  controlBridgeFactory?: typeof startControlActionBridge;
}

export interface AgentActivityIdleObservation {
  lastActivityAt: number;
  observedAt: number;
  idleWindowMs: number;
}

export { MainDecisionValidationError, resolveMainDecision } from "./main-decision.js";

/** The model returned prose but did not commit the required control action. */
export class ControlProtocolError extends Error {
  override name = "ControlProtocolError";
}

class MissingMainTerminalActionError extends ControlProtocolError {
  override name = "MissingMainTerminalActionError";
}

export class ProjectConfigurationLockedError extends Error {
  override name = "ProjectConfigurationLockedError";
}

type OrchestratorCollaborationRuntime = CollaborationRuntimeLifecycle &
  Partial<CollaborationRuntimeUserInteractionLifecycle>;


export class Orchestrator {
  private readonly runtimes = new Map<string, RuntimeProject>();
  private readonly deletingProjects = new Set<string>();
  private readonly scheduler: AgentScheduler;
  private listingViewTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: ProjectStorage,
    private readonly skills: SkillCatalog,
    private readonly runner: AgentRunner,
    private readonly config: Pick<AppConfig, "retryBaseMs" | "retryMaxMs"> &
      Partial<Pick<AppConfig, "agentConcurrency" | "interruptForceTimeoutMs">> &
      AgentApiWatchdogConfig,
    private readonly gatewayStore?: GatewayStore,
    private readonly collaborationRuntime?: OrchestratorCollaborationRuntime,
    private readonly githubAccounts?: GitHubAccountStore,
    /** Trusted host lifecycle, independent of the per-create source selection. */
    private readonly hostLifecycle?: {
      beforePersist?: (context: { projectId: string; gitEnabled: boolean }) => Promise<void>;
      validateNativeCodexProfile?: (config: AgentConfig) => Promise<void>;
    }
  ) {
    this.scheduler = new AgentScheduler(
      config.agentConcurrency ?? DEFAULT_AGENT_KIND_CAPACITY
    );
  }

  async initialize(): Promise<void> {
    await this.collaborationRuntime?.initialize();
    await this.storage.initialize();
    await this.storage.recoverIncompleteCommits();
    const states = await this.storage.listStates();
    for (const state of states) {
      if (state.orchestration?.schemaVersion !== 3) throw new Error(`Project ${state.id} requires offline Workflow v3 migration`);
      let stateShapeRepaired = false;
      if (!state.orchestration) {
        throw new Error(`Project ${state.id} has no orchestration configuration`);
      }
      const normalizedOrchestration = normalizeAgentOrchestrationTemplate(
        state.orchestration
      );
      if (
        JSON.stringify(state.orchestration) !==
        JSON.stringify(normalizedOrchestration)
      ) {
        state.orchestration = normalizedOrchestration;
        stateShapeRepaired = true;
      }
      const normalizedAgents = mergeAgentConfigs(
        state.agents,
        normalizedOrchestration,
        { restoreRuntimeState: true }
      );
      const readableAgents = Object.fromEntries(Object.entries(state.agents).map(([name, config]) => [name, withoutLegacyAgentProxy(config)]));
      if (JSON.stringify(readableAgents) !== JSON.stringify(normalizedAgents)) stateShapeRepaired = true;
      // Drop the obsolete field in memory; do not migrate completed project
      // files solely because their old config contains it.
      state.agents = normalizedAgents;
      if (!state.skillDefinitions) {
        state.skillDefinitions = {};
        stateShapeRepaired = true;
      }
      if (!state.mcpDefinitions) {
        state.mcpDefinitions = {};
        stateShapeRepaired = true;
      }
      validateProjectSkillReferences(state.agents, state.skillDefinitions);
      validateProjectMcpReferences(state.agents, state.mcpDefinitions);
      await materializeProjectSkills(this.storage.projectDir(state.id), state.skillDefinitions);
      await materializeProjectMcps(this.storage.projectDir(state.id), state.mcpDefinitions);
      // Every persisted project has already crossed the startup boundary.
      // Older state files predate the explicit lock fields, so repair them as
      // locked instead of silently restoring a configuration-edit window.
      if (state.configurationLocked !== true) {
        state.configurationLocked = true;
        state.lockedAt ??= state.createdAt;
        stateShapeRepaired = true;
      }
      if (state.controlProtocol !== "natural-language-tools-v1") {
        // ProjectStorage filters pre-protocol projects. Keep this guard so a
        // custom storage implementation cannot silently upgrade an old state.
        throw new Error(
          `Project ${state.id} uses an incompatible control protocol`
        );
      }
      const sessionIds = { ...(state.agentSessionIds ?? {}) };
      state.agentSessionIds = sessionIds;
      state.agentSessions = { ...(state.agentSessions ?? {}) };
      const sessionMeta = { ...(state.agentSessionMeta ?? {}) };
      for (const definition of normalizedOrchestration.agents) {
        const current = sessionMeta[definition.name];
        if (!current || !Number.isSafeInteger(current.generation) || !Number.isSafeInteger(current.contextSeq) || !Number.isSafeInteger(current.resumeFailureCount)) {
          sessionMeta[definition.name] = {
            generation: current?.generation >= 0 ? current.generation : 0,
            contextSeq: current?.contextSeq >= 0 ? current.contextSeq : 0,
            resumeFailureCount: current?.resumeFailureCount >= 0 ? current.resumeFailureCount : 0
          };
          stateShapeRepaired = true;
        }
      }
      state.agentSessionMeta = sessionMeta;
      if (!Array.isArray(state.artifacts)) {
        state.artifacts = [];
        stateShapeRepaired = true;
      }
      const normalizedRunCounts = Object.fromEntries(
        [...Object.entries(state.runCounts ?? {}), ...normalizedOrchestration.agents
          .map((definition) => definition.name)
          .map((name) => [
          name,
          isNonNegativeSafeInteger(state.runCounts?.[name])
            ? state.runCounts[name]
            : 0
          ])]
      );
      if (JSON.stringify(state.runCounts) !== JSON.stringify(normalizedRunCounts)) {
        state.runCounts = normalizedRunCounts;
        stateShapeRepaired = true;
      }
      // Upgrade previously persisted single-budget loops without losing their
      // already-started iterations or reusing historical evidence numbers.
      for (const loop of normalizedOrchestration.loops ?? []) {
        const iterations = loopIterationCount(state.loopIterations, loop.id);
        if (!state.loopBatches || !Object.hasOwn(state.loopBatches, loop.id)) {
          state.loopBatches = {
            ...state.loopBatches,
            [loop.id]: iterations > 0 ? 1 : 0
          };
          stateShapeRepaired = true;
        }
        if (!state.loopTotalIterations || !Object.hasOwn(state.loopTotalIterations, loop.id)) {
          state.loopTotalIterations = {
            ...state.loopTotalIterations,
            [loop.id]: iterations
          };
          stateShapeRepaired = true;
        }
      }
      const normalizedExecutionCounts = Object.fromEntries(
        [...Object.entries(state.executionCounts ?? {}), ...normalizedOrchestration.agents.map((definition) => {
          const name = definition.name;
          return [
            name,
            isNonNegativeSafeInteger(state.executionCounts?.[name])
              ? state.executionCounts[name]
              : state.runCounts[name]
          ];
        })]
      );
      if (
        JSON.stringify(state.executionCounts) !==
        JSON.stringify(normalizedExecutionCounts)
      ) {
        state.executionCounts = normalizedExecutionCounts;
        stateShapeRepaired = true;
      }
      if (
        state.activeAgentExecution &&
        (!state.activeAgentExecution.id ||
          !normalizedOrchestration.agents.some(
            (definition) =>
              definition.name === state.activeAgentExecution?.agent
          ))
      ) {
        state.activeAgentExecution = undefined;
        stateShapeRepaired = true;
      }
      const tokenUsageNeedsBackfill = !isProjectTokenUsage(
        state.tokenUsage,
        normalizedOrchestration
      );
      if (tokenUsageNeedsBackfill) {
        state.tokenUsage = emptyProjectTokenUsage(normalizedOrchestration);
        stateShapeRepaired = true;
      }
      if (!isProjectComputeUsage(state.computeUsage)) {
        state.computeUsage = emptyProjectComputeUsage();
        stateShapeRepaired = true;
      }
      const mainInvocationSeq =
        Number.isSafeInteger(state.mainInvocationSeq) &&
        state.mainInvocationSeq >= state.runCounts[SYSTEM_CONTROLLER_AGENT]
          ? state.mainInvocationSeq
          : state.runCounts[SYSTEM_CONTROLLER_AGENT];
      if (state.mainInvocationSeq !== mainInvocationSeq) {
        state.mainInvocationSeq = mainInvocationSeq;
        stateShapeRepaired = true;
      }
      if (!Array.isArray(state.userInputs)) {
        state.userInputs = [];
        stateShapeRepaired = true;
      }
      if (!isNonNegativeSafeInteger(state.completionGeneration)) {
        state.completionGeneration = 0;
        stateShapeRepaired = true;
      }
      const eventSeqBeforeRecovery = state.eventSeq;
      await this.storage.reconcileEventLog(state);
      if (tokenUsageNeedsBackfill) {
        const rebuiltUsage = tokenUsageFromEvents(
          await this.storage.readEvents(state.id, 0, Number.MAX_SAFE_INTEGER),
          normalizedOrchestration,
          state.agentSessionIds?.[SYSTEM_CONTROLLER_AGENT]
        );
        state.tokenUsage = rebuiltUsage;
      }
      if (state.activeInvocationId && this.runner.cleanupInterrupted) {
        const runtimePath = await this.storage.invocationRuntimePath(
          state.id,
          state.activeInvocationId
        );
        await this.runner.cleanupInterrupted(
          state.activeInvocationId,
          runtimePath
        );
      }
      if (
        state.eventSeq !== eventSeqBeforeRecovery ||
        stateShapeRepaired
      ) {
        await this.storage.saveState(state);
      }
    // Keep the human-readable request/config snapshot aligned with the
    // normalized project configuration.
      await this.storage.refreshRequestSnapshot(state);
      const runtime: RuntimeProject = {
        state,
        eventQueue: Promise.resolve()
      };
      this.runtimes.set(state.id, runtime);
      if (["paused", "pausing"].includes(state.status) && !hasUserWorkflowPause(state)) {
        state.status = "retrying";
        checkpointWorkflowRecovery(state);
        await this.storage.saveState(state);
      }
      if (!await this.collaborationRuntime?.recoverProject(state)) {
        throw new Error(`Collaboration scheduler could not recover project ${state.id}`);
      }
    }
  }

  async getQueueSnapshot(): Promise<AgentQueueSnapshot> {
    const states = [...this.runtimes.values()].map(runtime => runtime.state);
    const formal: ProjectAgentQueueSource[] = [];
    for (const state of states) {
      if (!usesCollaborationScheduler(state) || state.archivedAt || ["completed", "cancelled"].includes(state.status)) continue;
      const source = await this.collaborationRuntime?.queueReadModel?.(state);
      if (source) formal.push(source);
    }
    return buildAgentQueueSnapshot(this.scheduler.snapshot(), states, formal);
  }

  private async projectView(state: ProjectState, summaryOnly = false): Promise<ProjectView> {
    const liveState = (await this.collaborationRuntime?.projectReadModel?.(state)) ?? state;
    const project = structuredClone(liveState) as ProjectView;
    if (!summaryOnly) {
      const assistance = await this.collaborationRuntime?.mainAssistanceRecords?.(state.id);
      if (assistance?.length) project.mainAssistance = assistance;
      const conversation = await this.collaborationRuntime?.mainConversationRecords?.(state.id);
      if (conversation?.length) project.mainConversation = conversation;
      if (liveState.orchestration.gates?.length) project.workflowGates = await this.collaborationRuntime?.workflowGateRuns?.(state.id);
    }
    project.agents = publicAgentConfigs(project.agents);
    return publicProjectInterruption(Object.assign(project, this.projectProgress(liveState)));
  }

  private async projectSummary(state: ProjectState, includeArchived: boolean, signal?: AbortSignal): Promise<ProjectListItem | undefined> {
    if (!this.collaborationRuntime?.readProjectSummary) return this.readStableProject(state, async stable =>
      includeArchived || !stable.archivedAt ? projectListSummary(await this.projectView(stable, true)) : undefined, signal);
    const snapshot = await this.collaborationRuntime.readProjectSummary(state, includeArchived, signal);
    if (!snapshot) return undefined;
    const { state: live, stateRevision } = snapshot;
    return projectListSummary({ ...live, ...this.projectProgress(live), collaboration: { stateRevision } });
  }

  private projectProgress(liveState: ProjectState) {
    const queue =
      liveState.queuedAgent && !liveState.currentAgent
        ? this.scheduler.position(
            agentKindForState(liveState, liveState.queuedAgent),
            liveState.id
          )
        : undefined;
    const agentProgress = Object.fromEntries(
      orchestrationFor(liveState).agents.map((definition) => [
        definition.name,
        this.agentProgress(liveState, definition.name, queue)
      ])
    ) as Record<AgentName, AgentProgress>;
    return { ...(queue ? { queuePosition: queue.position } : {}), queueDepth: queue?.depth ?? 0,
      agentProgress, overallProgress: overallProgress(liveState) };
  }

  private agentProgress(
    state: ProjectState,
    role: AgentName,
    queue: { position: number; depth: number } | undefined
  ): AgentProgress {
    const runs = state.runCounts[role] ?? 0;
    const scopedExecutions = new Set((state.scopedExecutions ?? [])
      .filter((execution) => execution.agentId === role).map((execution) => execution.arrivalRequestId)).size;
    const executions = (state.executionCounts?.[role] ?? runs) + scopedExecutions;
    const fallback = runs > 0 ? "completed" : "waiting";
    let progressState = agentProgressState(agentDisplayState(state, role, fallback));
    if (state.queuedAgent === role && state.phase === "storage-recovery-required") progressState = "failed";
    return { state: progressState, runs, executions,
      ...(progressState === "queued" && queue ? { queuePosition: queue.position } : {}) };
  }

  async shutdown(): Promise<void> {
    await this.collaborationRuntime?.shutdown();
  }

  async createProject(
    input: z.input<typeof createProjectSchema>,
    /** Trusted host lifecycle only; never parsed from HTTP/workflow/Agent input. */
    hostInput?: {
      beforePersist?: (context: { projectId: string; gitEnabled: boolean }) => Promise<void>;
      initialInputs?: { files: string[]; install: (projectId: string) => Promise<void> };
    } | { files: string[]; install: (projectId: string) => Promise<void> }
  ): Promise<ProjectView> {
    // Preserve the Web host's existing positional initial-input contract.
    const host = hostInput && "files" in hostInput ? { initialInputs: hostInput } : hostInput;
    const creationStartedAt = performance.now();
    const parsed = createProjectSchema.parse(input);
    if (Boolean(parsed.inputUploadId) !== Boolean(host?.initialInputs)) {
      throw new Error("上传会话与课题输入不匹配");
    }
    const selectedGitHubAccount = parsed.git.enabled && this.githubAccounts
      ? await this.githubAccounts.requireReady(parsed.git.accountId ?? "")
      : undefined;
    const orchestration = parsed.orchestration;
    if (!this.collaborationRuntime) {
      throw new Error("组内 Workflow/v3 项目需要协作调度器");
    }
    const agents = mergeAgentConfigs(parsed.agents, orchestration);
    const projectId = newId("prj");
    const skillDefinitions = parsed.skillDefinitions ?? {};
    const mcpDefinitions = parsed.mcpDefinitions ?? {};
    validateProjectSkillReferences(agents, skillDefinitions);
    validateProjectMcpReferences(agents, mcpDefinitions);
    await this.validateAndSnapshotGatewayConfigs(agents, orchestration);
    const projectSkills = await materializeProjectSkills(
      this.storage.projectDir(projectId),
      skillDefinitions
    );
    await materializeProjectMcps(
      this.storage.projectDir(projectId),
      mcpDefinitions
    );
    const skillValidationStartedAt = performance.now();
    const availableSkills = await this.skills.forSelections(Object.values(agents).flatMap(config => [...config.skills, ...config.autoSkills]));
    for (const role of Object.keys(agents)) {
      await this.skills.resolveConfigured(availableSkills, [
        ...agents[role].skills,
        ...agents[role].autoSkills
      ], projectSkills);
    }
    const skillValidationMs = Math.round(performance.now() - skillValidationStartedAt);
    const timestamp = nowIso();
    const firstAgent = orchestration.input.target;
    const git: ProjectGitState = parsed.git.enabled
      ? {
          enabled: true,
          status: "authorizing",
          provider: "github",
          ...(selectedGitHubAccount
            ? {
                account: {
                  id: selectedGitHubAccount.id,
                  login: selectedGitHubAccount.login,
                  providerUserId: selectedGitHubAccount.providerUserId,
                  ...(selectedGitHubAccount.avatarUrl
                    ? { avatarUrl: selectedGitHubAccount.avatarUrl }
                    : {})
                }
              }
            : {}),
          ...(parsed.git.repositoryName
            ? { requestedRepositoryName: parsed.git.repositoryName }
            : {}),
          requestedRepositoryVisibility: parsed.git.repositoryVisibility ?? "private",
          initialization: {
            operationId: `git-init-pending`,
            attempt: 1,
            completedSteps: []
          }
        }
      : { enabled: false, status: "disabled" };
    if (git.initialization) {
      git.initialization.operationId = `git-init-${projectId}`;
    }
    const state: ProjectState = {
      id: projectId,
      formalStateProtocol: "project-state-v1",
      ...(parsed.searchTree ? { searchTree: parsed.searchTree } : {}),
      skillDefinitions,
      mcpDefinitions,
      title: parsed.title,
      requirement: parsed.requirement,
      inputFiles: host?.initialInputs?.files ?? [],
      inputDescription: parsed.inputDescription ?? "",
      status: "queued",
      phase: parsed.git.enabled ? "git:initializing" : "collaboration:ready",
      createdAt: timestamp,
      updatedAt: timestamp,
      turn: 0,
      cycle: 1,
      eventSeq: 0,
      consecutiveFailures: 0,
      completionGeneration: 0,
      controlProtocol: "natural-language-tools-v1",
      agentSessionIds: {},
      agentSessions: {},
      agentSessionMeta: Object.fromEntries(
        orchestration.agents.map((definition) => [definition.name, {
          generation: 0,
          contextSeq: 0,
          resumeFailureCount: 0
        }])
      ),
      mainContextSeq: 0,
      runCounts: Object.fromEntries(
        orchestration.agents.map((definition) => [definition.name, 0])
      ),
      loopIterations: Object.fromEntries(
        (orchestration.loops ?? []).map((loop) => [
          loop.id,
          loop.to === firstAgent ? 1 : 0
        ])
      ),
      loopBatches: Object.fromEntries(
        (orchestration.loops ?? [])
          .filter((loop) => loop.to === firstAgent)
          .map((loop) => [loop.id, 1])
      ),
      loopTotalIterations: Object.fromEntries(
        (orchestration.loops ?? [])
          .filter((loop) => loop.to === firstAgent)
          .map((loop) => [loop.id, 1])
      ),
      executionCounts: Object.fromEntries(
        orchestration.agents.map((definition) => [definition.name, 0])
      ),
      mainInvocationSeq: 0,
      userInputs: [],
      tokenUsage: emptyProjectTokenUsage(orchestration),
      computeUsage: emptyProjectComputeUsage(),
      configurationLocked: true,
      lockedAt: timestamp,
      workerFailureCounts: Object.fromEntries(
        orchestration.agents.map((definition) => [definition.name, 0])
      ),
      agentFailureHistory: Object.fromEntries(
        orchestration.agents.map((definition) => [definition.name, []])
      ),
      artifacts: [],
      git,
      workflowRevision: 1,
      agents,
      orchestration
    };
    // Bind host-owned initial source before any durable project/provider/Agent work.
    await host?.beforePersist?.({ projectId, gitEnabled: parsed.git.enabled });
    await this.hostLifecycle?.beforePersist?.({ projectId, gitEnabled: parsed.git.enabled });
    // Bind the selected workspace first, then install original inputs before
    // persistence/queueing so neither ordinary nor Git Agents race the copy.
    await host?.initialInputs?.install(projectId);
    if (state.searchTree) {
      for (const file of state.searchTree.root.inputFiles ?? []) {
        if (!state.inputFiles?.includes(file)) throw new Error(`Search tree initial input is not an uploaded file: ${file}`);
      }
      const workspace = await this.storage.roleWorkspace(state.id, "main", "inv_search_tree_initial");
      await new SearchTreeStore(state.id, this.storage.projectDir(state.id), state.git?.enabled === true)
        .initialize(state.searchTree, path.join(workspace, "user_inputs"));
    }
    await this.storage.createProject(state);
    const runtime: RuntimeProject = {
      state,
      eventQueue: Promise.resolve()
    };
    this.runtimes.set(state.id, runtime);
    await this.emit(runtime, {
      type: "project.created",
      message: `Project created; orchestration input is routed to ${firstAgent}`,
      data: { firstAgent, orchestration, preparationMs: Math.round(performance.now() - creationStartedAt), skillValidationMs }
    });
    if (orchestration.loops?.some((loop) => loop.to === firstAgent)) {
      await this.beginLoopBatch(runtime, firstAgent, true);
    }
    await this.emit(runtime, {
      type: "configuration.locked",
      message: "Project configuration snapshot locked at creation",
      data: { lockedAt: timestamp, configurationLocked: true }
    });
    await this.collaborationRuntime.createProject(state, parsed.git);
    return await this.projectView(state);
  }

  async searchTree(projectId: string, value: unknown): Promise<unknown> {
    const runtime = await this.requireRuntime(projectId);
    if (!runtime.state.searchTree) throw new SearchTreeRequestError(409, "Search tree is not enabled for this project");
    const request = searchTreeRequestSchema.parse(value);
    const result = await new SearchTreeStore(projectId, this.storage.projectDir(projectId), runtime.state.git?.enabled === true)
      .request({ kind: "user" }, request, {
        agents: Object.keys(runtime.state.agents),
        stopped: async claim => await this.collaborationRuntime?.searchClaimStopped?.(projectId, claim) ?? false
      });
    if ("requestId" in request) await this.emit(runtime, {
      type: "search_tree.updated", message: "User explicitly updated search tree metadata", data: { requestId: request.requestId }
    });
    return result;
  }

  async retryGitInitialization(projectId: string): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    if (!runtime.state.git?.enabled || !this.collaborationRuntime) {
      throw new Error("Project does not have an available Git collaboration runtime");
    }
    if (this.githubAccounts) {
      const binding = runtime.state.git.account;
      if (!binding) throw new Error("该 Git 项目尚未绑定 GitHub 账号");
      const account = await this.githubAccounts.requireReady(binding.id);
      if (account.providerUserId !== binding.providerUserId) {
        throw new Error("GitHub 账号身份与项目绑定不一致");
      }
      runtime.state.git.account = {
        id: account.id,
        login: account.login,
        providerUserId: account.providerUserId,
        ...(account.avatarUrl ? { avatarUrl: account.avatarUrl } : {})
      };
    }
    await this.collaborationRuntime.retryInitialization(runtime.state);
    return await this.projectView(runtime.state);
  }

  /**
   * Validate Workflow Harness eligibility and resolve global gateways exactly
   * once at project creation. When the GatewayStore is enabled (the production
   * wiring), every Agent must select a global gateway; no harness may silently
   * inherit a host provider environment. Connection probe failures are shown
   * to the user but do not prevent an attempted run. Missing or incompatible
   * configurations still prevent the automatic create→run transition.
   */
  private async validateAndSnapshotGatewayConfigs(
    agents: AgentConfigMap,
    orchestration: AgentOrchestrationTemplate,
    options: {
      preserveGatewaySnapshots?: boolean;
      currentAgents?: AgentConfigMap;
    } = {}
  ): Promise<void> {
    const gatewayStore = this.gatewayStore;
    const harnesses = this.runner.harnessCatalog
      ? await this.runner.harnessCatalog()
      : harnessCatalogRegistry.list().map((descriptor) =>
          toPublicHarnessDescriptor(descriptor, {
            available: false,
            availabilityReason: "Runner 未提供 Harness Runtime Catalog"
          })
        );
    const issues: z.ZodIssue[] = [];
    const snapshots: Array<{
      config: AgentConfig;
      snapshot: NonNullable<AgentConfig["gatewaySnapshot"]>;
    }> = [];
    const reject = (agent: AgentName, message: string) => {
      issues.push({ code: "custom", path: ["agents", agent], message });
    };
    for (const definition of orchestration.agents) {
      const config = agents[definition.name];
      if (!config) {
        reject(definition.name, `${definition.name} Agent 缺少运行配置`);
        continue;
      }
      const harness = config?.harness ?? DEFAULT_HARNESS_ID;
      const harnessInfo = harnesses.find((item) => item.id === harness);
      const supportsWorkflow = harnessInfo?.purposes.includes("workflow") === true;
      if (!harnessInfo?.available) {
        reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 当前不可用`);
      }
      if (harnessInfo?.available && !supportsWorkflow) {
        reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 不支持 Workflow purpose`);
        continue;
      }
      if (harnessInfo) {
        const capabilities = harnessInfo.capabilities;
        if (config.webSearch && !capabilities.webSearch) {
          reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 不支持 Web Search`);
        }
        if (config.skills.length > 0 && !capabilities.skills) {
          reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 不支持 Skills`);
        }
        if (config.autoSkills.length > 0 && !capabilities.autoSkills) {
          reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 不支持 Auto Skills`);
        }
        if ((config.mcpServers.length > 0 || config.experimentMcp) && !capabilities.mcp) {
          reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 不支持 MCP`);
        }
        if (!capabilities.permissionPrompts.includes(config.permission)) {
          reject(definition.name, `${definition.name} Agent 选择的 ${harness} harness 不支持 ${config.permission} 权限约束`);
        }
      }
      if (config.nativeCodexProfileId) {
        try {
          if (!harnessSupportsNativeProfile(harness) || config.gatewayId || config.gatewaySnapshot || config.gatewayReasoningOption ||
            !this.hostLifecycle?.validateNativeCodexProfile) {
            throw new Error("Native Codex profile requires an explicit trusted host binding and cannot be mixed with a Gateway");
          }
          await this.hostLifecycle.validateNativeCodexProfile(config);
        } catch (error) {
          reject(definition.name, error instanceof Error ? error.message : "Invalid native Codex profile binding");
        }
        continue;
      }
      if (!gatewayStore) continue;
      if (options.preserveGatewaySnapshots && config.gatewaySnapshot) {
        // A running project's Gateway identity and credentials are locked.
        // Keep the credential-bearing snapshot and refresh derived route
        // metadata. Probe status is advisory and must not block execution.
        const lockedSnapshot = structuredClone(config.gatewaySnapshot);
        if (
          config.gatewayId &&
          lockedSnapshot.id !== config.gatewayId
        ) {
          reject(
            definition.name,
            `${definition.name} Agent 的 Gateway 运行快照与已选择网关不一致`
          );
          continue;
        }
        if (!lockedSnapshot.models.includes(config.model)) {
          reject(
            definition.name,
            `${definition.name} Agent 的 Gateway 运行快照不包含当前 model`
          );
          continue;
        }
        const gateway = await gatewayStore.get(lockedSnapshot.id);
        if (!gateway) {
          reject(
            definition.name,
            `${definition.name} Agent 的锁定 Gateway 已不存在，不能切换 Harness`
          );
          continue;
        }
        if (
          gateway.name !== lockedSnapshot.name ||
          gateway.url !== lockedSnapshot.url ||
          gateway.protocol !== lockedSnapshot.protocol
        ) {
          reject(
            definition.name,
            `${definition.name} Agent 的锁定 Gateway 已发生变化，请重新创建项目`
          );
          continue;
        }
        let lockedReasoning: ReturnType<typeof resolveGatewayReasoning>;
        const before = options.currentAgents?.[definition.name];
        const unchangedRoute = before && before.model === config.model &&
          before.gatewayId === config.gatewayId &&
          (before.harness ?? DEFAULT_HARNESS_ID) === harness &&
          before.gatewayReasoningOption === config.gatewayReasoningOption &&
          isDeepStrictEqual(before.gatewaySnapshot, config.gatewaySnapshot);
        try {
          lockedReasoning = resolveGatewayReasoning(
            lockedSnapshot.modelReasoning,
            config.model,
            config.gatewayReasoningOption
          );
          if (lockedReasoning?.fingerprint !== lockedSnapshot.reasoning?.fingerprint) {
            reject(
              definition.name,
              `${definition.name} Agent 的 Gateway 思考强度运行快照与所选项不一致`
            );
            continue;
          }
          if (!unchangedRoute && resolveGatewayReasoning(
            gateway.modelReasoning, config.model, config.gatewayReasoningOption
          )?.fingerprint !== lockedReasoning?.fingerprint) {
            reject(
              definition.name,
              `${definition.name} Agent 的锁定 Gateway 思考强度配置已发生变化，请重新创建项目`
            );
            continue;
          }
        } catch (error) {
          reject(
            definition.name,
            `${definition.name} Agent 的 Gateway 思考强度配置无效：${error instanceof Error ? error.message : "未知配置错误"}`
          );
          continue;
        }
        const hasPassingProbe = await gatewayStore.harnessCombinationPassed(
          gateway.id,
          harness,
          config.model,
          config.gatewayReasoningOption
        );
        const nativeProtocol = harnessInfo && selectModelProtocol(harnessInfo, lockedSnapshot.protocol);
        if (!nativeProtocol) {
          reject(definition.name, `${definition.name} Agent 的 Harness 缺少 native protocol`);
          continue;
        }
        const routeMode = nativeProtocol === gateway.protocol ? "direct" : "proxy";
        const routeDirection = routeMode === "proxy"
          ? `${nativeProtocol}->${gateway.protocol}` as `${AgentProtocol}->${AgentProtocol}`
          : undefined;
        const matchingTests = gateway.tests?.length ? gateway.tests : [gateway.test];
        const matchingTest = hasPassingProbe ? [...matchingTests].reverse().find((test) =>
          test.status === "passed" &&
          test.probeKind === "adapter-smoke" &&
          test.protocol === gateway.protocol &&
          test.model === config.model &&
          test.harness === harness &&
          test.reasoningOptionId === config.gatewayReasoningOption &&
          test.reasoningFingerprint === lockedReasoning?.fingerprint &&
          test.nativeProtocol === nativeProtocol &&
          (test.routeMode ?? "direct") === routeMode &&
          (routeMode === "direct" || test.routeDirection === routeDirection)
        ) : undefined;
        snapshots.push({ config, snapshot: {
          ...lockedSnapshot,
          nativeProtocol,
          routeMode,
          routeDirection,
          deliveryMode: matchingTest?.deliveryMode ?? lockedSnapshot.deliveryMode,
          ...(matchingTest?.testedAt ? { testedAt: matchingTest.testedAt } : {})
        } });
        continue;
      }
      if (!config.gatewayId) {
        reject(definition.name, `${definition.name} Agent 必须选择全局网关`);
        continue;
      }
      const gateway = await gatewayStore.get(config.gatewayId);
      if (!gateway) {
        reject(definition.name, `${definition.name} Agent 选择的全局网关不存在，请重新选择`);
        continue;
      }
      try {
        await this.gatewayStore.assertAllowedNetworkTarget(gateway.url);
      } catch (error) {
        reject(
          definition.name,
          `${definition.name} Agent 的全局网关网络目标校验失败：${error instanceof Error ? error.message : "域名解析失败"}`
        );
        continue;
      }
      const protocol = gateway.protocol;
      if (!gateway.models.includes(config.model)) {
        reject(definition.name, `${definition.name} Agent 的 model 不在所选网关模型列表中`);
        continue;
      }
      const legacyReasoningEffort = config.legacyReasoningEffort ?? config.reasoningEffort;
      if (!config.gatewayReasoningOption && legacyReasoningEffort) {
        const migration = migrateLegacyGatewayReasoning(
          gateway.modelReasoning,
          config.model,
          legacyReasoningEffort
        );
        if (migration.optionId) {
          config.gatewayReasoningOption = migration.optionId;
          delete config.reasoningMigrationWarning;
        } else if (migration.warning) {
          config.reasoningMigrationWarning = migration.warning;
        }
      } else if (config.gatewayReasoningOption) {
        delete config.reasoningMigrationWarning;
      }
      delete config.reasoningEffort;
      delete config.legacyReasoningEffort;
      let reasoning: ReturnType<typeof resolveGatewayReasoning>;
      // An explicit Agent choice wins; only previously confirmed defaults are
      // used here. Project creation never probes the model or scans gateways.
      if (!config.gatewayReasoningOption && gateway.autoReasoning !== false && gateway.modelReasoning?.[config.model]?.defaultOptionId)
        config.gatewayReasoningOption = gateway.modelReasoning[config.model]!.defaultOptionId;
      try {
        reasoning = resolveGatewayReasoning(
          gateway.modelReasoning,
          config.model,
          config.gatewayReasoningOption
        );
      } catch (error) {
        reject(
          definition.name,
          `${definition.name} Agent 的 Gateway 思考强度配置无效：${error instanceof Error ? error.message : "未知配置错误"}`
        );
        continue;
      }
      if (!harnessInfo?.available) continue;
      const nativeProtocol = selectModelProtocol(harnessInfo, protocol);
      const routeMode = nativeProtocol === protocol ? "direct" : "proxy";
      const routeDirection = routeMode === "proxy"
        ? `${nativeProtocol}->${protocol}` as `${AgentProtocol}->${AgentProtocol}`
        : undefined;
      const matchingTests = gateway.tests?.length ? gateway.tests : [gateway.test];
      // Use only an exact passing smoke record for optional delivery metadata.
      // A failed or missing probe keeps the default delivery mode and does not
      // prevent the project from attempting the configured route.
      const hasPassingProbe = await gatewayStore.harnessCombinationPassed(
        gateway.id,
        harness,
        config.model,
        config.gatewayReasoningOption
      );
      const matchingTest = hasPassingProbe ? [...matchingTests].reverse().find((test) =>
        test.status === "passed" &&
        test.probeKind === "adapter-smoke" &&
        test.protocol === protocol &&
        test.model === config.model &&
        test.harness === harness &&
        test.reasoningOptionId === config.gatewayReasoningOption &&
        test.reasoningFingerprint === reasoning?.fingerprint &&
        test.nativeProtocol === nativeProtocol &&
        (test.routeMode ?? "direct") === routeMode &&
        (routeMode === "direct" || test.routeDirection === routeDirection)
      ) : undefined;
      snapshots.push({ config, snapshot: {
        id: gateway.id,
        name: gateway.name,
        url: gateway.url,
        apiKey: gateway.apiKey,
        models: [...gateway.models],
        modelContextWindows: { ...gateway.modelContextWindows },
        modelReasoning: structuredClone(gateway.modelReasoning ?? {}),
        ...(reasoning ? { reasoning } : {}),
        ...(config.reasoningMigrationWarning
          ? { reasoningMigrationWarning: config.reasoningMigrationWarning }
          : {}),
        defaultModel: gateway.defaultModel,
        protocol,
        nativeProtocol,
        routeMode,
        ...(routeDirection ? { routeDirection } : {}),
        deliveryMode: matchingTest?.deliveryMode ?? "native-stream",
        ...(matchingTest?.testedAt ? { testedAt: matchingTest.testedAt } : {})
      } });
    }
    if (issues.length) {
      throw new ZodError(issues);
    }
    for (const { config, snapshot } of snapshots) {
      config.gatewaySnapshot = snapshot;
      delete config.reasoningEffort;
      delete config.legacyReasoningEffort;
    }
  }

  /** Same route/Skill/MCP validation for Main and a scoped Leader. Updating
   * configuration never deletes a durable Agent session or changes cwd. */
  async prepareWorkflowConfiguration(state: ProjectState, proposal: AgentOrchestrationProposal): Promise<void> {
    assertWorkflowSessionHarnesses(state, proposal.agents);
    await this.validateAndSnapshotGatewayConfigs(
      proposal.agents,
      proposal.orchestration,
      { preserveGatewaySnapshots: true, currentAgents: state.agents }
    );
    const availableSkills = await this.skills.forSelections(Object.values(proposal.agents).flatMap(config => [...config.skills, ...config.autoSkills]));
    const projectSkills = await materializeProjectSkills(
      this.storage.projectDir(state.id),
      proposal.skillDefinitions
    );
    await materializeProjectMcps(
      this.storage.projectDir(state.id),
      proposal.mcpDefinitions
    );
    for (const definition of proposal.orchestration.agents) {
      const config = proposal.agents[definition.name];
      await this.skills.resolveConfigured(availableSkills, [
        ...config.skills,
        ...config.autoSkills
      ], projectSkills);
    }
    assertWorkflowSessionHarnesses(state, proposal.agents);
  }

  async getWorkflowReplayConfigurationHistory(projectId: string) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.workflowReplayConfigurationHistory)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow revision history is unavailable for this project runtime");
    return await this.collaborationRuntime.workflowReplayConfigurationHistory(runtime.state);
  }

  async getWorkflowAdjustments(projectId: string) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.getWorkflowAdjustments)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow adjustments require the project runtime");
    const committed = await this.collaborationRuntime.committedProjectState?.(runtime.state);
    if (committed) return await this.collaborationRuntime.getWorkflowAdjustments(committed);
    return this.storage.withStableProjectSnapshot(projectId, async () => await this.collaborationRuntime!.getWorkflowAdjustments!(runtime.state));
  }

  async queryWorkflowAdjustments(projectId: string, ifNoneMatch?: string) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.getWorkflowAdjustments)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow adjustments require the project runtime");
    const committed = await this.collaborationRuntime.committedProjectState?.(runtime.state);
    if (committed) return this.collaborationRuntime.queryWorkflowAdjustments
      ? (await this.collaborationRuntime.queryWorkflowAdjustments(committed, ifNoneMatch))
      : { context: await this.collaborationRuntime.getWorkflowAdjustments(committed) };
    return this.storage.withStableProjectSnapshot(projectId, async () => this.collaborationRuntime!.queryWorkflowAdjustments
      ? (await this.collaborationRuntime!.queryWorkflowAdjustments(runtime.state, ifNoneMatch))
      : { context: await this.collaborationRuntime!.getWorkflowAdjustments!(runtime.state) });
  }

  async getWorkflowAdjustmentPage(projectId: string, input: WorkflowAdjustmentPageInput, ifNoneMatch?: string) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.getWorkflowAdjustmentPage)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow history requires the project runtime");
    const committed = await this.collaborationRuntime.committedProjectState?.(runtime.state);
    if (committed) return await this.collaborationRuntime.getWorkflowAdjustmentPage(committed, input, ifNoneMatch);
    return this.storage.withStableProjectSnapshot(projectId, async () => await this.collaborationRuntime!.getWorkflowAdjustmentPage!(runtime.state, input, ifNoneMatch));
  }

  async getWorkflowAdjustmentDetail(projectId: string, requestId: string, expectedVersion?: string) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.getWorkflowAdjustmentDetail)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow history requires the project runtime");
    const committed = await this.collaborationRuntime.committedProjectState?.(runtime.state);
    if (committed) return await this.collaborationRuntime.getWorkflowAdjustmentDetail(committed, requestId, expectedVersion);
    return this.storage.withStableProjectSnapshot(projectId, async () => await this.collaborationRuntime!.getWorkflowAdjustmentDetail!(runtime.state, requestId, expectedVersion));
  }

  async submitWorkflowAdjustment(projectId: string, input: unknown) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.submitWorkflowAdjustment)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow adjustments require the project runtime");
    // Git admission is already fenced by S's transaction and publication
    // queue. Holding the native-event queue here would prevent its reserved
    // events from clearing the stable read needed by projection publication.
    return this.collaborationRuntime.submitWorkflowAdjustment(runtime.state, input);
  }

  async withdrawWorkflowAdjustment(projectId: string, input: unknown) {
    const runtime = await this.requireRuntime(projectId);
    if (!this.collaborationRuntime?.withdrawWorkflowAdjustment)
      throw new CollaborationStateError("INVALID_STATE_TRANSITION", "Workflow adjustments require the project runtime");
    return this.collaborationRuntime.withdrawWorkflowAdjustment(runtime.state, input);
  }

  async hasProject(projectId: string): Promise<boolean> {
    return this.runtimes.has(projectId) || (await this.storage.tryLoadState(projectId)) !== undefined;
  }

  async getProject(projectId: string, summaryOnly = false, signal?: AbortSignal): Promise<ProjectView | undefined> {
    return this.readProject(projectId, state => this.projectView(state, summaryOnly), signal);
  }

  async getProjectSummary(projectId: string, signal?: AbortSignal): Promise<ProjectListItem | undefined> {
    const state = this.runtimes.get(projectId)?.state ?? await this.storage.tryLoadState(projectId);
    signal?.throwIfAborted();
    return state ? this.projectSummary(state, true, signal) : undefined;
  }

  private async readProject<T>(projectId: string, read: (state: ProjectState) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    const runtime = this.runtimes.get(projectId);
    if (runtime) return this.readStableProject(runtime.state, read, signal);
    const state = await this.storage.tryLoadState(projectId);
    signal?.throwIfAborted();
    return state ? read(state) : undefined;
  }

  private async readStableProject<T>(state: ProjectState, read: (state: ProjectState) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (state.phase === "storage-recovery-required") return read(state);
    const committed = await this.collaborationRuntime?.committedProjectState?.(state);
    signal?.throwIfAborted();
    if (committed) return read(committed);
    return this.storage.withStableProjectSnapshot(state.id, () => read(state), signal);
  }

  async listProjects(includeArchived = false, summaryOnly = false): Promise<ProjectView[]> {
    return this.listProjectRows(state => this.readStableProject(state, async stable =>
      includeArchived || !stable.archivedAt ? this.projectView(stable, summaryOnly) : undefined));
  }

  async listProjectSummaries(includeArchived = false, onProject?: (project: ProjectListItem) => Promise<void>, signal?: AbortSignal) {
    return this.listProjectRows(state => this.projectSummary(state, includeArchived, signal), onProject, signal);
  }

  private async listProjectRows<T extends { updatedAt: string }>(
    read: (state: ProjectState) => Promise<T | undefined>, onProject?: (project: T) => Promise<void>, signal?: AbortSignal): Promise<T[]> {
    const runtimes = [...this.runtimes.values()];
    // Stream newly created projects early even when older projects share a busy database worker.
    if (onProject) runtimes.sort((a, b) => b.state.createdAt.localeCompare(a.state.createdAt));
    const rows = await Promise.all(runtimes.map(async runtime => {
      const row = await this.captureListingProjectView(() => {
        signal?.throwIfAborted();
        return read(runtime.state);
      });
      signal?.throwIfAborted();
      if (row) await onProject?.(row);
      return row;
    }));
    return rows.filter((row): row is NonNullable<typeof row> => row !== undefined)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  // Yield between projection starts without making independent projects wait for each other's I/O.
  private captureListingProjectView<T>(read: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = this.listingViewTail.then(() => new Promise<void>(release => {
        setImmediate(() => {
          try { resolve(read()); } catch (error) { reject(error); }
          release();
        });
      }));
      this.listingViewTail = start.catch(error => { reject(error); });
    });
  }

  async pause(projectId: string): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const { state } = runtime;
    if (!this.collaborationRuntime) throw new Error("Collaboration runtime is unavailable");
    await this.collaborationRuntime.pauseProject(state);
    return this.projectView(state);
  }

  async resume(projectId: string, options?: CollaborationProjectResumeOptions): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const { state } = runtime;
    if (state.archivedAt) throw new Error("Cannot resume an archived project; unarchive it first");
    if (!this.collaborationRuntime) throw new Error("Collaboration runtime is unavailable");
    if (options?.preserveRecoveryBudget) await this.collaborationRuntime.resumeProject(state, options);
    else await this.collaborationRuntime.resumeProject(state);
    return this.projectView(state);
  }

  async respondToUserIntervention(
    projectId: string,
    message: string,
    expectedInterventionId?: string
  ): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const response = message.trim();
    if (!response) throw new Error("User intervention response cannot be empty");
    const respond = this.collaborationRuntime?.respondToUserIntervention;
    if (!respond) {
      throw new Error(
        "Git collaboration runtime does not support user intervention responses"
      );
    }
    await respond.call(this.collaborationRuntime, runtime.state, {
      message: response,
      ...(expectedInterventionId ? { expectedInterventionId } : {})
    });
    return await this.projectView(runtime.state);
  }

  async addProjectUserInput(
    projectId: string,
    message: string,
    mode: "chat" | "wait" | "interrupt" = "wait",
    requestId?: string
  ): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const text = message.trim();
    if (!text) throw new Error("Project user input cannot be empty");

    const normalizedRequestId = requestId?.trim() || undefined;
    if (mode === "chat") {
      if (!this.collaborationRuntime?.addMainConversation) throw new Error("Main conversation requires the project runtime");
      const input = projectUserInputSchema.parse({ message: text, requestId, mode });
      await this.collaborationRuntime.addMainConversation(runtime.state, input.message, input.requestId);
      return this.projectView(runtime.state);
    }
    const addInput = this.collaborationRuntime?.addProjectUserInput;
    if (!addInput) {
      throw new Error(
        "Git collaboration runtime does not support project user input"
      );
    }
    await addInput.call(this.collaborationRuntime, runtime.state, {
      message: text,
      mode,
      ...(normalizedRequestId ? { requestId: normalizedRequestId } : {})
    });
    return await this.projectView(runtime.state);
  }

  async updateAgentModels(
    projectId: string,
    models: Partial<Record<AgentName, string>>
  ): Promise<ProjectView> {
    return this.updateAgentConfigs(
      projectId,
      Object.fromEntries(
        Object.entries(models).flatMap(([agent, model]) =>
          model === undefined ? [] : [[agent, { model }]]
        )
      )
    );
  }

  async updateCollaborationGroup(
    projectId: string,
    input:
      | {
          action: "rename";
          groupId: string;
          displayName: string;
          requestId?: string;
        }
      | {
          action: "dissolve";
          groupId: string;
          expectedWorkflowRevision: number;
          restoration?: CollaborationDissolutionPlan;
          requestId: string;
        }
  ): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    if (!usesCollaborationScheduler(runtime.state)) {
      throw new Error("Collaboration group edits require a project using the collaboration scheduler");
    }
    if (!this.collaborationRuntime) {
      throw new Error("Collaboration runtime is unavailable");
    }
    const collaborationRuntime = this.collaborationRuntime;
    const releaseMutation = this.storage.reserveProjectMutation(projectId);
    try {
      return await this.serializeProjectWrite(runtime, async () => {
        const current = runtime.state.orchestration;
        const requestContext = {
          kind: `collaboration.${input.action}` as const,
          subjectId: input.groupId
        };
        if (
          input.requestId &&
          (await collaborationRuntime.isWorkflowRevisionRequestRecorded?.(runtime.state, {
            requestId: input.requestId,
            ...requestContext
          }))
        ) {
          return await this.projectView(runtime.state);
        }
        const next = structuredClone(current);
        const group = (next.collaborations ?? []).find(
          (entry) => entry.id === input.groupId
        );
        if (!group) throw new Error(`Unknown collaboration group: ${input.groupId}`);
        if (group.renamePolicy !== "editable") {
          throw new ProjectConfigurationLockedError(
            `Collaboration group ${input.groupId} is policy locked`
          );
        }
        if (input.action === "rename") {
          if (group.displayName === input.displayName) return await this.projectView(runtime.state);
          group.displayName = input.displayName;
        } else {
          if (input.expectedWorkflowRevision !== runtime.state.workflowRevision) {
            throw new Error(
              `Workflow revision changed from ${input.expectedWorkflowRevision} to ${runtime.state.workflowRevision}; reload before dissolving the collaboration group`
            );
          }
          dissolveCollaborationGroup(next, input.groupId, input.restoration);
        }
        const orchestration = normalizeAgentOrchestrationTemplate(next);
        await collaborationRuntime.saveWorkflowRevision(runtime.state, {
          orchestration,
          affectedGroupIds: affectedCollaborationGroupIds(current, orchestration),
          ...(input.requestId ? { requestId: input.requestId } : {}),
          requestContext
        });
        return await this.projectView(runtime.state);
      });
    } finally {
      releaseMutation();
    }
  }

  async getProjectGitGraph(
    projectId: string,
    options: { limit: number; cursor?: string; includeTechnical?: boolean }
  ): Promise<GitGraphPage> {
    const runtime = await this.requireRuntime(projectId);
    return readProjectGitGraph(runtime.state, options);
  }

  async updateAgentConfigs(
    projectId: string,
    agents: Partial<
      Record<
        AgentName,
        Partial<
          Pick<
            AgentConfig,
            | "model"
            | "harness"
            | "gatewayId"
            | "instructions"
            | "skills"
            | "autoSkills"
            | "mcpServers"
            | "experimentMcp"
            | "permission"
            | "webSearch"
            | "sessionPersistence"
            | "decisionBy"
          >
        > & { gatewayReasoningOption?: string | null }
      >
    >
  ): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    type RuntimeConfigUpdate = Partial<
      Pick<
        AgentConfig,
        | "model"
        | "harness"
        | "gatewayId"
        | "instructions"
        | "skills"
        | "autoSkills"
        | "mcpServers"
        | "experimentMcp"
        | "permission"
        | "webSearch"
        | "sessionPersistence"
        | "decisionBy"
      > & { gatewayReasoningOption?: string | null }
    >;
    const orchestration = orchestrationFor(runtime.state);
    const configuredNames = new Set(
      orchestration.agents.map((definition) => definition.name)
    );
    const requested = Object.fromEntries(
      Object.entries(agents).flatMap(([agent, requestedConfig]) => {
        if (!requestedConfig) return [];
        if (!configuredNames.has(agent)) {
          throw new Error(`Unknown Agent name: ${agent}`);
        }
        const definition = agentDefinitionFor(orchestration, agent);
        const config: RuntimeConfigUpdate = {};
        if (Object.hasOwn(requestedConfig, "proxy")) throw new Error("Agent-level proxy configuration is no longer supported");
        if (requestedConfig.model !== undefined) {
          const model = requestedConfig.model.trim();
          if (!model) throw new Error("Agent model cannot be empty");
          config.model = model;
        }
        if (requestedConfig.harness !== undefined) config.harness = requestedConfig.harness;
        if (requestedConfig.gatewayId !== undefined) config.gatewayId = requestedConfig.gatewayId ?? undefined;
        if (Object.prototype.hasOwnProperty.call(requestedConfig, "gatewayReasoningOption")) {
          config.gatewayReasoningOption = requestedConfig.gatewayReasoningOption ?? null;
        }
        if (requestedConfig.instructions !== undefined) {
          config.instructions =
            requestedConfig.instructions.trim() ||
            defaultInstructionsForAgent(definition.name, definition.template);
        }
        if (requestedConfig.skills !== undefined) {
          config.skills = [...requestedConfig.skills];
        }
        if (requestedConfig.autoSkills !== undefined) {
          config.autoSkills = [...requestedConfig.autoSkills];
        }
        if (requestedConfig.mcpServers !== undefined) {
          config.mcpServers = requestedConfig.mcpServers.map((server) => ({
            ...server
          }));
        }
        if (requestedConfig.experimentMcp !== undefined) {
          config.experimentMcp = requestedConfig.experimentMcp;
        }
        if (requestedConfig.permission !== undefined) {
          config.permission = requestedConfig.permission;
        }
        if (requestedConfig.webSearch !== undefined) {
          config.webSearch = requestedConfig.webSearch;
        }
        if (requestedConfig.sessionPersistence !== undefined) {
          config.sessionPersistence = requestedConfig.sessionPersistence;
        }
        if (requestedConfig.decisionBy !== undefined) {
          config.decisionBy = requestedConfig.decisionBy;
        }
        if (Object.keys(config).length === 0) return [];
        return [[agent, config]];
      })
    ) as Partial<Record<AgentName, RuntimeConfigUpdate>>;
    if (Object.keys(requested).length === 0) {
      throw new Error("At least one agent configuration must be provided");
    }
    const availableSkills = await this.skills.forSelections(Object.values(requested).flatMap(config => [...(config?.skills ?? []), ...(config?.autoSkills ?? [])]));
    const projectSkills = await materializeProjectSkills(
      this.storage.projectDir(projectId),
      runtime.state.skillDefinitions
    );
    for (const agent of Object.keys(requested)) {
      const config = requested[agent];
      if (config?.skills !== undefined) {
        await this.skills.resolveConfigured(
          availableSkills,
          config.skills,
          projectSkills
        );
      }
      if (config?.autoSkills !== undefined) {
        await this.skills.resolveConfigured(
          availableSkills,
          config.autoSkills,
          projectSkills
        );
      }
    }

    const releaseMutation = this.storage.reserveProjectMutation(projectId);
    try {
      while (true) {
        await this.storage.waitForInvocationCommit(projectId);
        let retryAfterCommit = false;
        const result = await this.serializeProjectWrite(runtime, async () => {
          if (this.storage.hasActiveInvocationCommit(projectId)) {
            retryAfterCommit = true;
            return undefined;
          }
          const { state } = runtime;
          const changes = orchestration.agents.flatMap((definition) => {
            const agent = definition.name;
            const config = requested[agent];
            if (!config) return [];
            const model = config.model ?? state.agents[agent].model;
            const gatewayReasoningOption = config.gatewayReasoningOption === null
              ? undefined
              : config.gatewayReasoningOption ?? state.agents[agent].gatewayReasoningOption;
            const instructions =
              config.instructions ?? state.agents[agent].instructions;
            const skillSelection = normalizedAgentSkills(
              definition.name,
              config.skills ?? state.agents[agent].skills,
              config.autoSkills ?? state.agents[agent].autoSkills
            );
            const mcpServers = config.mcpServers
              ? normalizedAgentMcpServers(config.mcpServers)
              : state.agents[agent].mcpServers;
            const experimentMcp = config.experimentMcp ?? state.agents[agent].experimentMcp;
            if (
              model === state.agents[agent].model &&
              (config.harness ?? state.agents[agent].harness) === state.agents[agent].harness &&
              (config.gatewayId ?? state.agents[agent].gatewayId) === state.agents[agent].gatewayId &&
              gatewayReasoningOption === state.agents[agent].gatewayReasoningOption &&
              instructions === state.agents[agent].instructions &&
              arraysEqual(skillSelection.skills, state.agents[agent].skills) &&
              arraysEqual(
                skillSelection.autoSkills,
                state.agents[agent].autoSkills
              ) &&
              mcpServersEqual(mcpServers, state.agents[agent].mcpServers) &&
              experimentMcp === state.agents[agent].experimentMcp &&
              (config.permission ?? state.agents[agent].permission) === state.agents[agent].permission &&
              (config.webSearch ?? state.agents[agent].webSearch) === state.agents[agent].webSearch
              && (config.sessionPersistence ?? state.agents[agent].sessionPersistence) === state.agents[agent].sessionPersistence
              && (config.decisionBy ?? state.agents[agent].decisionBy) === state.agents[agent].decisionBy
            ) {
              return [];
            }
            return [
              {
                agent,
                kind: definition.name === SYSTEM_CONTROLLER_AGENT ? "main" : "worker",
                template: definition.template,
                previousWebSearch: state.agents[agent].webSearch,
                previousModel: state.agents[agent].model,
                previousHarness: state.agents[agent].harness,
                previousGatewayId: state.agents[agent].gatewayId,
                previousGatewayReasoningOption: state.agents[agent].gatewayReasoningOption,
                previousInstructions: state.agents[agent].instructions,
                previousSkills: [...state.agents[agent].skills],
                previousAutoSkills: [...state.agents[agent].autoSkills],
                previousMcpServers: state.agents[agent].mcpServers.map(
                  (server) => ({ ...server })
                ),
                previousPermission: state.agents[agent].permission,
                previousExperimentMcp: state.agents[agent].experimentMcp,
                previousSessionPersistence: state.agents[agent].sessionPersistence,
                previousDecisionBy: state.agents[agent].decisionBy,
                model,
                harness: config.harness ?? state.agents[agent].harness ?? DEFAULT_HARNESS_ID,
                gatewayId: config.gatewayId ?? state.agents[agent].gatewayId,
                gatewayReasoningOption,
                instructions,
                skills: skillSelection.skills,
                autoSkills: skillSelection.autoSkills,
                mcpServers,
                experimentMcp,
                permission: config.permission ?? state.agents[agent].permission,
                webSearch: config.webSearch ?? state.agents[agent].webSearch,
                sessionPersistence: config.sessionPersistence ?? state.agents[agent].sessionPersistence,
                decisionBy: config.decisionBy ?? state.agents[agent].decisionBy
              }
            ];
          });
          if (changes.length === 0) return await this.projectView(state);

          const candidateAgents = structuredClone(state.agents);
          for (const change of changes) {
            candidateAgents[change.agent].mcpServers = change.mcpServers;
          }
          validateProjectMcpReferences(
            candidateAgents,
            state.mcpDefinitions ?? {}
          );

          const previousConfiguration = credentialFreeAgentConfiguration({ agents: state.agents,
            skillDefinitions: state.skillDefinitions ?? {}, mcpDefinitions: state.mcpDefinitions ?? {} });
          for (const change of changes) {
            state.agents[change.agent].model = change.model;
            state.agents[change.agent].harness = change.harness ?? state.agents[change.agent].harness ?? DEFAULT_HARNESS_ID;
            state.agents[change.agent].gatewayId = change.gatewayId;
            state.agents[change.agent].gatewayReasoningOption = change.gatewayReasoningOption;
            delete state.agents[change.agent].reasoningEffort;
            state.agents[change.agent].instructions = change.instructions;
            state.agents[change.agent].skills = change.skills;
            state.agents[change.agent].autoSkills = change.autoSkills;
            state.agents[change.agent].mcpServers = change.mcpServers;
            if (change.experimentMcp !== undefined) state.agents[change.agent].experimentMcp = change.experimentMcp;
            state.agents[change.agent].permission = change.permission;
            state.agents[change.agent].webSearch = change.webSearch;
            state.agents[change.agent].sessionPersistence = change.agent === SYSTEM_CONTROLLER_AGENT
              ? true
              : change.sessionPersistence;
            state.agents[change.agent].decisionBy = change.agent === SYSTEM_CONTROLLER_AGENT
              ? "main"
              : change.decisionBy;
          }
          try {
            await this.collaborationRuntime?.updateRuntimeConfiguration?.(state, previousConfiguration);
            await this.storage.appendEvent(state, {
              type: "project.config.updated",
              message: `${changes.length} agent runtime configuration${changes.length === 1 ? "" : "s"} updated`,
              data: {
                changes: changes.map((change) => ({
                  agent: change.agent,
                  kind: change.kind,
                  template: change.template,
                  previousModel: change.previousModel,
                  previousHarness: change.previousHarness,
                  previousGatewayId: change.previousGatewayId,
                  previousGatewayReasoningOption: change.previousGatewayReasoningOption,
                  model: change.model,
                  harness: change.harness,
                  gatewayId: change.gatewayId,
                  gatewayReasoningOption: change.gatewayReasoningOption,
                  instructionsChanged:
                    change.previousInstructions !== change.instructions,
                  instructionsLength: change.instructions.length,
                  previousSkills: change.previousSkills,
                  previousAutoSkills: change.previousAutoSkills,
                  previousMcpServers: change.previousMcpServers,
                  previousPermission: change.previousPermission,
                  previousExperimentMcp: change.previousExperimentMcp,
                  skills: change.skills,
                  autoSkills: change.autoSkills,
                  mcpServers: change.mcpServers,
                  experimentMcp: change.experimentMcp,
                  permission: change.permission,
                  webSearch: change.webSearch,
                  sessionPersistence: change.sessionPersistence,
                  decisionBy: change.decisionBy
                })),
                activeInvocationUnaffected: Boolean(
                  state.currentAgent &&
                    changes.some((change) => change.agent === state.currentAgent)
                ),
                effectiveFor: "future-invocations"
              }
            });
          } catch (error) {
            for (const change of changes) {
              state.agents[change.agent].model = change.previousModel;
              state.agents[change.agent].harness = change.previousHarness;
              state.agents[change.agent].gatewayId = change.previousGatewayId;
              state.agents[change.agent].gatewayReasoningOption =
                change.previousGatewayReasoningOption;
              state.agents[change.agent].instructions =
                change.previousInstructions;
              state.agents[change.agent].skills = change.previousSkills;
              state.agents[change.agent].autoSkills = change.previousAutoSkills;
              state.agents[change.agent].mcpServers =
                change.previousMcpServers;
              if (change.previousExperimentMcp === undefined) delete state.agents[change.agent].experimentMcp;
              else state.agents[change.agent].experimentMcp = change.previousExperimentMcp;
              state.agents[change.agent].permission =
                change.previousPermission;
              state.agents[change.agent].webSearch = change.previousWebSearch;
              state.agents[change.agent].sessionPersistence =
                change.previousSessionPersistence;
              state.agents[change.agent].decisionBy = change.previousDecisionBy;
            }
            throw error;
          }
          return await this.projectView(state);
        });
        if (result) return result;
        if (!retryAfterCommit) {
          throw new Error("Failed to update agent configurations");
        }
      }
    } finally {
      releaseMutation();
    }
  }

  async updateComputeUsage(
    projectId: string,
    usage: ProjectComputeUsage
  ): Promise<ProjectView> {
    if (!isProjectComputeUsage(usage)) {
      throw new Error("Invalid project compute usage");
    }
    const runtime = await this.requireRuntime(projectId);
    const releaseMutation = this.storage.reserveProjectMutation(projectId);
    try {
      while (true) {
        await this.storage.waitForInvocationCommit(projectId);
        let retryAfterCommit = false;
        const result = await this.serializeProjectWrite(runtime, async () => {
          if (this.storage.hasActiveInvocationCommit(projectId)) {
            retryAfterCommit = true;
            return undefined;
          }
          const previous = runtime.state.computeUsage;
          runtime.state.computeUsage = structuredClone(usage);
          try {
            await this.storage.saveState(runtime.state);
          } catch (error) {
            runtime.state.computeUsage = previous;
            throw error;
          }
          return await this.projectView(runtime.state);
        });
        if (result) return result;
        if (!retryAfterCommit) {
          throw new Error("Failed to update project compute usage");
        }
      }
    } finally {
      releaseMutation();
    }
  }

  async cancel(projectId: string, input: CancellationRequest = {}): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const { state } = runtime;
    if (!this.collaborationRuntime) throw new Error("Collaboration runtime is unavailable");
    await this.collaborationRuntime.cancelProject(state, input);
    return await this.projectView(state);
  }

  async archive(projectId: string): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const { state } = runtime;
    if (state.archivedAt) return await this.projectView(state);
    if (usesCollaborationScheduler(state) && this.collaborationRuntime?.archiveProject) {
      await this.collaborationRuntime.archiveProject(state);
      return await this.projectView(state);
    }
    if (state.status !== "cancelled" && state.status !== "completed") {
      throw new Error("Only completed or cancelled projects can be archived");
    }
    if (state.archivedAt) return await this.projectView(state);
    state.archivedAt = nowIso();
    await this.emit(runtime, {
      type: "project.status",
      message: "Terminal project archived; all project data remains available",
      data: { archived: true, archivedAt: state.archivedAt }
    });
    return await this.projectView(state);
  }

  async unarchive(projectId: string): Promise<ProjectView> {
    const runtime = await this.requireRuntime(projectId);
    const { state } = runtime;
    if (!state.archivedAt) return await this.projectView(state);
    state.archivedAt = undefined;
    await this.emit(runtime, {
      type: "project.status",
      message: "Project restored from archive",
      data: { archived: false }
    });
    return await this.projectView(state);
  }

  async deleteArchived(projectId: string, confirmation: string): Promise<void> {
    if (this.deletingProjects.has(projectId)) {
      throw new Error("Project deletion is already in progress");
    }
    const runtime = await this.requireRuntime(projectId);
    if (this.deletingProjects.has(projectId)) {
      throw new Error("Project deletion is already in progress");
    }
    const { state } = runtime;
    if (!state.archivedAt) {
      throw new Error("Only archived projects can be deleted");
    }
    if (confirmation !== state.title) {
      throw new Error("Project name confirmation does not match");
    }
    if (
      state.currentAgent ||
      state.activeInvocationId ||
      this.storage.hasActiveInvocationCommit(projectId)
    ) {
      throw new Error("Archived project is still settling and cannot be deleted");
    }
    this.deletingProjects.add(projectId);
    try {
      await runtime.eventQueue;
      if (!state.archivedAt) {
        throw new Error("Only archived projects can be deleted");
      }
      await this.storage.deleteProject(projectId);
      this.runtimes.delete(projectId);
      this.storage.hub.clearProject(projectId);
    } finally {
      this.deletingProjects.delete(projectId);
    }
  }

  async deleteArchivedConfirmed(projectId: string): Promise<void> {
    const runtime = await this.requireRuntime(projectId);
    await this.deleteArchived(projectId, runtime.state.title);
  }

  async waitForIdle(projectId: string): Promise<void> {
    await this.requireRuntime(projectId);
    await this.collaborationRuntime?.waitForIdle?.(projectId);
  }

  private async beginLoopBatch(
    runtime: RuntimeProject,
    entry: AgentName,
    initialized = false
  ): Promise<void> {
    const { state } = runtime;
    const loop = orchestrationFor(state).loops?.find((item) => item.to === entry);
    if (!loop) return;
    const batch = loopIterationCount(state.loopBatches, loop.id) + (initialized ? 0 : 1);
    const totalIterations = loopIterationCount(state.loopTotalIterations, loop.id) + (initialized ? 0 : 1);
    state.loopIterations = { ...state.loopIterations, [loop.id]: 1 };
    state.loopBatches = { ...state.loopBatches, [loop.id]: batch };
    state.loopTotalIterations = {
      ...state.loopTotalIterations,
      [loop.id]: totalIterations
    };
    await this.emit(runtime, {
      type: "workflow.loop.batch.started",
      agent: entry,
      message: `Loop group ${loop.id} starting batch ${batch} at ${entry}`,
      data: {
        loopId: loop.id,
        batch,
        iterations: 1,
        totalIterations,
        maxIterations: loop.maxIterations,
        entry
      }
    });
  }

  private emit(
    runtime: RuntimeProject,
    draft: EventDraft
  ): Promise<TimelineEvent> {
    checkpointWorkflowRecovery(runtime.state);
    if (["completed", "cancelled"].includes(runtime.state.status)) finishWorkflowRecovery(runtime.state);
    const releaseMutation = this.storage.reserveProjectMutation(
      runtime.state.id
    );
    const result = this.serializeProjectWrite(runtime, async () =>
      this.storage.appendEvent(runtime.state, draft)
    );
    return result.finally(releaseMutation);
  }

  private serializeProjectWrite<T>(
    runtime: RuntimeProject,
    operation: () => Promise<T>
  ): Promise<T> {
    const result = runtime.eventQueue.then(operation);
    runtime.eventQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async requireRuntime(projectId: string): Promise<RuntimeProject> {
    if (this.deletingProjects.has(projectId)) {
      throw new Error("Project deletion is already in progress");
    }
    const current = this.runtimes.get(projectId);
    if (current) return current;
    const state = await this.storage.tryLoadState(projectId);
    if (!state) throw new Error("Project not found");
    const runtime: RuntimeProject = {
      state,
      eventQueue: Promise.resolve()
    };
    this.runtimes.set(projectId, runtime);
    return runtime;
  }
}

function emptyProjectTokenUsage(
  orchestration: AgentOrchestrationTemplate = DEFAULT_AGENT_ORCHESTRATION_TEMPLATE,
  historicalIncomplete = false
): ProjectTokenUsage {
  return createProjectTokenUsage(
    orchestration.agents.map((definition) => definition.name),
    historicalIncomplete
  );
}

function tokenCount(
  data: Record<string, unknown>,
  keys: string[]
): number | undefined {
  for (const key of keys) {
    const raw = data[key];
    const value =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim()
          ? Number(raw)
          : Number.NaN;
    if (Number.isFinite(value) && value >= 0) {
      return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
    }
  }
  return undefined;
}

function tokenUsageFromData(
  data: Record<string, unknown> | undefined
): TokenUsageTotals | undefined {
  if (!data) return undefined;
  const inputTokens = tokenCount(data, [
    "input_tokens",
    "inputTokens",
    "prompt_tokens",
    "promptTokens"
  ]);
  const outputTokens = tokenCount(data, [
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "completionTokens"
  ]);
  const cachedInputTokens = tokenCount(data, [
    "cached_input_tokens",
    "cachedInputTokens",
    "cached_tokens",
    "cachedTokens"
  ]);
  const reportedTotal = tokenCount(data, ["total_tokens", "totalTokens"]);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    reportedTotal === undefined
  ) {
    return undefined;
  }
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  return {
    inputTokens: input,
    cachedInputTokens: cachedInputTokens ?? 0,
    outputTokens: output,
    totalTokens: reportedTotal ?? input + output,
    invocations: 1
  };
}

function safeTokenSum(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function tokenUsageCursor(
  usage: TokenUsageTotals
): ThreadTokenUsageCursor {
  return {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens
  };
}

function tokenUsageDelta(
  current: TokenUsageTotals,
  previous: ThreadTokenUsageCursor
): TokenUsageTotals {
  const counterReset =
    current.inputTokens < previous.inputTokens ||
    current.cachedInputTokens < previous.cachedInputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.totalTokens < previous.totalTokens;
  if (counterReset) {
    return {
      ...emptyTokenUsageTotals(),
      // A completed turn remains one invocation even when a provider counter
      // restarts or temporarily reports a lower cumulative value.
      invocations: current.invocations
    };
  }
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: current.cachedInputTokens - previous.cachedInputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    totalTokens: current.totalTokens - previous.totalTokens,
    invocations: current.invocations
  };
}

function threadUsageCursorKey(agent: AgentName, threadId: string): string {
  return JSON.stringify([agent, threadId]);
}

function traceThreadId(data: Record<string, unknown> | undefined): string | undefined {
  const threadId = data?.threadId;
  return typeof threadId === "string" && threadId.trim()
    ? threadId
    : undefined;
}

function isThreadCumulativeUsage(
  data: Record<string, unknown> | undefined,
  kind: AgentKind | undefined
): boolean {
  return data?.usageScope === "thread" || kind === "main";
}

function threadIdForUsage(
  data: Record<string, unknown> | undefined,
  agent: AgentName,
  kind: AgentKind | undefined,
  knownMainThreadId?: string
): string {
  return (
    traceThreadId(data) ??
    (kind === "main" ? knownMainThreadId : undefined) ??
    `thread:${agent}`
  );
}

function addTokenUsage(
  target: TokenUsageTotals,
  usage: TokenUsageTotals
): void {
  target.inputTokens = safeTokenSum(target.inputTokens, usage.inputTokens);
  target.cachedInputTokens = safeTokenSum(
    target.cachedInputTokens,
    usage.cachedInputTokens
  );
  target.outputTokens = safeTokenSum(target.outputTokens, usage.outputTokens);
  target.totalTokens = safeTokenSum(target.totalTokens, usage.totalTokens);
  target.invocations = safeTokenSum(target.invocations, usage.invocations);
}

function applyTokenUsage(
  projectUsage: ProjectTokenUsage,
  agent: AgentName,
  usage: TokenUsageTotals,
  updatedAt: string,
  cumulativeThreadId?: string
): void {
  let usageToAdd = usage;
  if (cumulativeThreadId) {
    projectUsage.threadUsageCursors ??= {};
    const key = threadUsageCursorKey(agent, cumulativeThreadId);
    const cursor = projectUsage.threadUsageCursors[key];
    if (cursor) {
      usageToAdd = tokenUsageDelta(usage, cursor);
    }
    projectUsage.threadUsageCursors[key] = tokenUsageCursor(usage);
  }
  addTokenUsage(projectUsage, usageToAdd);
  projectUsage.byAgent[agent] ??= emptyTokenUsageTotals();
  addTokenUsage(projectUsage.byAgent[agent], usageToAdd);
  projectUsage.updatedAt = updatedAt;
}

function isProjectTokenUsage(
  value: unknown,
  orchestration: AgentOrchestrationTemplate
): value is ProjectTokenUsage {
  return isSharedProjectTokenUsage(
    value,
    orchestration.agents.map((definition) => definition.name)
  );
}

function tokenUsageFromEvents(
  events: TimelineEvent[],
  orchestration: AgentOrchestrationTemplate,
  mainThreadId?: string
): ProjectTokenUsage {
  // Recovery-only compatibility reader for timelines written before gateway
  // request metering became authoritative. Live accounting above never
  // recognizes CLI labels or any concrete Harness's trace wording.
  const usage = emptyProjectTokenUsage(orchestration, true);
  const seenInvocations = new Set<string>();
  const gatewayMeteredInvocations = new Set<string>();
  const currentThreads = new Map<AgentName, string>();
  const mainThreadIdByInvocation = new Map<string, string>();
  for (const event of events) {
    if (
      event.type === "agent.trace" &&
      (event.message === "Gateway token usage" || event.message === "Gateway token usage unknown") &&
      event.agent &&
      gatewayUsageReportFromData(event.data)
    ) {
      gatewayMeteredInvocations.add(
        typeof event.data?.invocationId === "string"
          ? event.data.invocationId
          : event.id
      );
    }
    if (
      event.type === "agent.completed" &&
      event.agent &&
      typeof event.data?.invocationId === "string" &&
      typeof event.data.threadId === "string"
    ) {
      mainThreadIdByInvocation.set(
        event.data.invocationId,
        event.data.threadId
      );
    }
  }
  for (const event of events) {
    if (
      event.type === "agent.trace" &&
      (event.message === "Gateway token usage" || event.message === "Gateway token usage unknown") &&
      event.agent
    ) {
      const invocationId =
        typeof event.data?.invocationId === "string"
          ? event.data.invocationId
          : event.id;
      const usageId =
        typeof event.data?.usageId === "string" && event.data.usageId.trim()
          ? event.data.usageId
          : `${invocationId}:${event.id}`;
      const requestUsage = gatewayUsageReportFromData({
        ...(event.data ?? {}),
        usageId
      });
      if (!requestUsage) continue;
      applyGatewayUsageReport(
        usage,
        event.agent,
        requestUsage,
        event.ts
      );
      continue;
    }
    if (
      event.type === "agent.trace" &&
      event.message === "Codex thread started" &&
      event.agent
    ) {
      const threadId = traceThreadId(event.data);
      if (threadId) currentThreads.set(event.agent, threadId);
      continue;
    }
    if (
      event.type !== "agent.trace" ||
      event.message !== "Codex turn completed" ||
      !event.agent
    ) {
      continue;
    }
    const invocationId =
      typeof event.data?.invocationId === "string"
        ? event.data.invocationId
        : event.id;
    if (gatewayMeteredInvocations.has(invocationId)) continue;
    if (seenInvocations.has(invocationId)) continue;
    const turnUsage = tokenUsageFromData(event.data);
    if (!turnUsage) continue;
    seenInvocations.add(invocationId);
    let kind: AgentKind | undefined;
    kind = event.agent === SYSTEM_CONTROLLER_AGENT ? "main" : "worker";
    const cumulativeThreadId = isThreadCumulativeUsage(event.data, kind)
      ? threadIdForUsage(
          event.data,
          event.agent,
          kind,
          mainThreadIdByInvocation.get(invocationId) ??
            currentThreads.get(event.agent) ??
            mainThreadId
        )
      : undefined;
    applyTokenUsage(
      usage,
      event.agent,
      turnUsage,
      event.ts,
      cumulativeThreadId
    );
  }
  refreshUsageCompleteness(usage);
  return usage;
}

function agentKindForState(state: ProjectState, agent: AgentName): AgentKind {
  return agent === SYSTEM_CONTROLLER_AGENT ? "main" : "worker";
}

function orchestrationFor(state: ProjectState): AgentOrchestrationTemplate {
  return state.orchestration;
}

export function overallProgress(
  state: ProjectState
): ProjectView["overallProgress"] {
  const accepted = state.status === "completed";
  const unresolvedFailures = state.failureAttempts?.length
    ? summarizeFailureAttempts(state.failureAttempts).unresolvedFailures : state.failureSummary?.unresolvedFailures ?? 0;
  const workerNames = orchestrationFor(state).agents
    .map((definition) => definition.name)
    .filter((name) => name !== SYSTEM_CONTROLLER_AGENT);
  const successfulCalls = workerNames.length > 0
    ? workerNames.reduce((sum, name) => sum + (state.runCounts[name] ?? 0), 0)
    : state.runCounts[SYSTEM_CONTROLLER_AGENT] ?? 0;
  const latestGitRetry = state.gitRetryScheduling?.at(-1);
  const priorRunWait = latestGitRetry?.gitReadyPersistedAt?.waitingFor.kind ===
      "prior-project-run" && !latestGitRetry.priorRunSettledAt
    ? latestGitRetry.gitReadyPersistedAt.waitingFor
    : undefined;
  let label = "等待科研任务启动";
  if (priorRunWait) {
    label = `等待旧运行 ${priorRunWait.objectId} 安全结束：${priorRunWait.reason}` +
      `（截止 ${priorRunWait.deadlineAt}）`;
  } else if (state.phase === "storage-recovery-required") {
    label = "存储恢复后才能继续";
  } else if (state.phase === "main-recovery-required") {
    label = "main 运行失败，等待恢复";
  } else if (state.pendingMainDecision?.reason === "route-missing" && (state.status === "queued" || state.status === "running")) {
    label = "Worker 工作已返回，等待 Main 补交路由";
  } else if (
    state.phase === "user-intervention-required" &&
    state.userIntervention?.status === "pending"
  ) {
    label = "Main Agent 等待用户介入";
  } else if (accepted) {
    label = unresolvedFailures > 0
      ? `项目已完成；${unresolvedFailures} 组历史失败尚无确认的解决记录`
      : "项目已完成";
  } else if (state.status === "cancelled" || state.status === "cancelling") {
    label = state.status === "cancelled" ? cancellationLabel(state) : "正在取消任务";
  } else if (state.runtime?.status === state.status && state.runtime.waiting) {
    label = state.runtime.waiting.reason;
  } else if (state.status === "paused" || state.status === "pausing") {
    label = state.status === "paused" ? "任务已暂停" : "将在安全边界暂停";
  } else if (state.status === "retrying" && state.queuedAgent) {
    label = `${agentDisplayName(state, state.queuedAgent)}等待重试`;
  } else if (state.status === "interrupted" && state.queuedAgent) {
    label = `${agentDisplayName(state, state.queuedAgent)}运行中断，等待恢复`;
  } else if (state.currentAgent) {
    label = `${agentDisplayName(state, state.currentAgent)}正在运行`;
  } else if (state.queuedAgent) {
    label = `${agentDisplayName(state, state.queuedAgent)}排队中`;
  }
  return {
    percent: workflowProgressPercent(state),
    label,
    estimated: true,
    successfulCalls
  };
}

function agentDisplayName(state: ProjectState, agent: AgentName): string {
  if (isSystemController(agent)) return "main";
  const template = agentTemplateFor(orchestrationFor(state), agent);
  const builtins: Record<string, string> = {
    idea: "构思 Agent", main: "main", execution: "执行 Agent",
    writing: "写作 Agent", review: "评审 Agent", general: `${agent} Agent`
  };
  return builtins[template] ?? `${agent} Agent`;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Delay aborted"));
      return;
    }
    const abort = () => {
      clearTimeout(timeout);
      reject(new Error("Delay aborted"));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function waitForAgentActivityIdle(
  readLastActivityAt: () => number,
  signal: AbortSignal,
  idleWindowMs = AGENT_ACTIVITY_IDLE_WINDOW_MS
): Promise<AgentActivityIdleObservation | undefined> {
  const normalizedIdleWindowMs = Math.max(1, Math.floor(idleWindowMs));
  try {
    while (!signal.aborted) {
      const lastActivityAt = readLastActivityAt();
      const remainingMs = Math.max(
        1,
        lastActivityAt + normalizedIdleWindowMs - Date.now()
      );
      await abortableDelay(remainingMs, signal);
      const observedAt = Date.now();
      const currentLastActivityAt = readLastActivityAt();
      if (observedAt - currentLastActivityAt >= normalizedIdleWindowMs) {
        return {
          lastActivityAt: currentLastActivityAt,
          observedAt,
          idleWindowMs: normalizedIdleWindowMs
        };
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return undefined;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}
