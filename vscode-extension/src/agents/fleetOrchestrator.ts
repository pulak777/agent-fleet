import * as crypto from 'node:crypto';
import { resolvePromptContextSnippets } from '../context/workspaceContext';
import { detectBaseBranch, detectProjectTestProfile } from '../git/gitRunner';
import { executeMergeGate } from '../git/mergeGate';
import {
  toPersistedWorktreeInfo,
  type RunWorktreeContext,
  type WorktreeManager,
} from '../git/worktreeManager';
import {
  parsePlanFromMarkdown,
  serializeSingleEvalReportToMarkdown,
  stripPlanVersionHeader,
} from '../sessions/markdownArtifacts';
import {
  deriveSessionTitle,
  InMemoryMetadataStore,
  SessionStore,
} from '../sessions/sessionStore';
import {
  createInitialRunState,
  type ActivityLogEntry,
  type EvalReportRecord,
  type ExecutionPlan,
  type FleetRunState,
  type FleetSession,
  type FleetSessionSummary,
  type FleetSettings,
  type LmClient,
  type MentionItem,
  type ModelRole,
  type ModelTier,
  type PersistedWorktreeInfo,
  type PlanVersionRecord,
  type SessionChangesStatus,
  type WorkerEvalVerdict,
  type WorkerRunReport,
} from '../types';
import { runEvaluatorAgent } from './evaluatorAgent';
import { runPlannerAgent } from './plannerAgent';
import { runWorkerAgent } from './workerAgent';

export type FleetStateListener = (state: FleetRunState) => void;

export interface FleetRunOptions {
  prompt: string;
  workspaceRoot: string;
  settings: FleetSettings;
  sessionId?: string;
  attachedMentions?: MentionItem[];
  contextSnippets?: string[];
  planOnly?: boolean;
  signal?: AbortSignal;
}

export interface ReplanSessionOptions {
  sessionId?: string;
  workspaceRoot: string;
  settings: FleetSettings;
  promptOverride?: string;
  additionalGuidance?: string;
  attachedMentions?: MentionItem[];
  contextSnippets?: string[];
  autoExecute?: boolean;
  signal?: AbortSignal;
}

export interface ExecutePlanOptions {
  sessionId?: string;
  workspaceRoot: string;
  settings: FleetSettings;
  signal?: AbortSignal;
}

export interface RefineSessionOptions {
  sessionId?: string;
  workspaceRoot: string;
  settings: FleetSettings;
  userFeedback?: string;
  maxRounds?: number;
  signal?: AbortSignal;
}

/**
 * Coordinates the multi-session tiered pipeline:
 * High-tier Planner -> Low-tier Parallel Workers -> Deterministic Merge/Test Gate -> High-tier Evaluator,
 * persisting sessions, `plan.md`, `eval-report.md`, and isolated per-session staging worktrees.
 */
export class FleetOrchestrator {
  private readonly sessionStore: SessionStore;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly activeRunWorktrees = new Map<string, RunWorktreeContext>();
  private readonly listeners = new Set<FleetStateListener>();

  constructor(
    private readonly lmClient: LmClient,
    private readonly worktreeManager: WorktreeManager,
    private readonly externalLog?: (source: string, message: string, err?: unknown) => void,
    sessionStore?: SessionStore
  ) {
    this.sessionStore =
      sessionStore ??
      new SessionStore(new InMemoryMetadataStore(), worktreeManager.getStorageRootDir());
  }

  async initializeSessions(workspaceRoot?: string): Promise<void> {
    await this.sessionStore.initialize(workspaceRoot);
    this.emit();
  }

  getSessionStore(): SessionStore {
    return this.sessionStore;
  }

  listSessions(): FleetSession[] {
    return this.sessionStore.listSessions();
  }

  listSessionSummaries(): FleetSessionSummary[] {
    return this.sessionStore.listSummaries();
  }

  getActiveSession(): FleetSession | null {
    return this.sessionStore.getActiveSession();
  }

  getSession(sessionId?: string): FleetSession | null {
    if (sessionId) {
      return this.sessionStore.getSession(sessionId);
    }
    return this.sessionStore.getActiveSession();
  }

  listPlanVersions(sessionId?: string): PlanVersionRecord[] {
    const session = this.getSession(sessionId);
    if (!session) {
      return [];
    }
    return this.sessionStore.listPlanVersions(session.sessionId);
  }

  getPlanVersion(version: number, sessionId?: string): PlanVersionRecord | null {
    const session = this.getSession(sessionId);
    if (!session) {
      return null;
    }
    return this.sessionStore.getPlanVersion(session.sessionId, version);
  }

  getState(): FleetRunState {
    const active = this.sessionStore.getActiveSession();
    return active ? active.runState : createInitialRunState();
  }

  getActiveWorktreeContext(sessionId?: string): RunWorktreeContext | null {
    const targetId = sessionId ?? this.sessionStore.getActiveSessionId();
    if (!targetId) {
      return null;
    }
    const inFlight = this.activeRunWorktrees.get(targetId);
    if (inFlight) {
      return inFlight;
    }
    const session = this.sessionStore.getSession(targetId);
    if (!session?.worktree) {
      return null;
    }
    return {
      ...session.worktree,
      iterationBaseCommit: session.worktree.baseCommit,
      workers: [],
    };
  }

  getSessionWorktreeInfo(sessionId?: string): PersistedWorktreeInfo | null {
    const session = this.getSession(sessionId);
    return session?.worktree ?? null;
  }

  isSessionRunning(sessionId?: string): boolean {
    const targetId = sessionId ?? this.sessionStore.getActiveSessionId();
    return Boolean(targetId && this.activeAbortControllers.has(targetId));
  }

  onDidChangeState(listener: FleetStateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  cancel(sessionId?: string): void {
    if (sessionId) {
      this.activeAbortControllers.get(sessionId)?.abort();
      return;
    }
    const activeId = this.sessionStore.getActiveSessionId();
    if (activeId && this.activeAbortControllers.has(activeId)) {
      this.activeAbortControllers.get(activeId)?.abort();
      return;
    }
    for (const ctrl of this.activeAbortControllers.values()) {
      ctrl.abort();
    }
  }

  async createSession(options?: {
    title?: string;
    workspaceRoot?: string;
    maxIterations?: number;
    switchTo?: boolean;
  }): Promise<FleetSession> {
    const session = await this.sessionStore.createSession(options);
    this.emit();
    return session;
  }

  async switchSession(sessionId: string): Promise<FleetSession | null> {
    const switched = await this.sessionStore.setActiveSession(sessionId);
    this.emit();
    return switched;
  }

  /**
   * Quietly persists draft prompt text and pinned context mentions for a session without re-emitting UI state.
   */
  async saveSessionDraft(
    sessionId: string | undefined,
    prompt: string,
    attachedMentions?: MentionItem[]
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session || this.isSessionRunning(session.sessionId)) {
      return;
    }
    session.runState.prompt = prompt;
    session.runState.attachedMentions = attachedMentions
      ? structuredClone(attachedMentions)
      : undefined;
    await this.sessionStore.saveSession(session);
  }

  async renameSession(sessionId: string, newTitle: string): Promise<void> {
    const trimmed = newTitle.trim();
    if (!trimmed) {
      return;
    }
    const session = this.sessionStore.getSession(sessionId);
    if (!session) {
      return;
    }
    session.title = trimmed;
    await this.sessionStore.saveSession(session);
    this.emit();
  }

  async deleteSession(sessionId: string, defaultWorkspaceRoot = ''): Promise<void> {
    this.activeAbortControllers.get(sessionId)?.abort();
    const session = this.sessionStore.getSession(sessionId);
    if (session?.worktree) {
      await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
    }
    const inFlight = this.activeRunWorktrees.get(sessionId);
    if (inFlight) {
      await this.worktreeManager.cleanupAll(inFlight).catch(() => undefined);
      this.activeRunWorktrees.delete(sessionId);
    }
    await this.sessionStore.deleteSession(sessionId);
    if (this.sessionStore.listSessions().length === 0 && defaultWorkspaceRoot) {
      await this.sessionStore.createSession({
        workspaceRoot: defaultWorkspaceRoot,
        title: 'Session 1',
        switchTo: true,
      });
    }
    this.emit();
  }

  private emit(): void {
    const snapshot = structuredClone(this.getState());
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private async appendSessionLog(
    session: FleetSession,
    author: string,
    tier: ModelTier | 'deterministic',
    message: string
  ): Promise<void> {
    const entry: ActivityLogEntry = {
      timestamp: new Date().toISOString(),
      author,
      tier,
      message,
    };
    session.runState.logs = [...session.runState.logs.slice(-199), entry];
    this.externalLog?.(`${author}/${tier}`, `[${session.title}] ${message}`);
    await this.sessionStore.saveSession(session);
    this.emit();
  }

  private recordSessionTokens(
    session: FleetSession,
    role: ModelRole,
    inputTokens: number,
    outputTokens: number
  ): void {
    const total = Math.max(0, inputTokens) + Math.max(0, outputTokens);
    const t = session.runState.telemetry;
    if (role === 'worker') {
      t.lowTierTokens += total;
      t.workerTokens += total;
      t.lowTierCalls += 1;
    } else {
      t.highTierTokens += total;
      t.highTierCalls += 1;
      if (role === 'planner') {
        t.plannerTokens += total;
      } else {
        t.evaluatorTokens += total;
      }
    }
    const grandTotal = t.highTierTokens + t.lowTierTokens;
    t.offloadPercent = grandTotal > 0 ? Math.round((t.lowTierTokens / grandTotal) * 100) : 0;
  }

  /**
   * Discards all staged worktree changes for the specified (or active) session.
   */
  async discardSessionChanges(sessionId?: string): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session) {
      return;
    }
    const inFlight = this.activeRunWorktrees.get(session.sessionId);
    if (inFlight) {
      await this.worktreeManager.cleanupAll(inFlight).catch(() => undefined);
      this.activeRunWorktrees.delete(session.sessionId);
    } else if (session.worktree) {
      await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
    }

    session.worktree = null;
    session.changesStatus = 'discarded';
    session.runState.stagingBranch = null;
    session.runState.changedFiles = [];
    if (session.runState.phase === 'awaiting_review') {
      session.runState.phase = 'idle';
    }
    await this.appendSessionLog(
      session,
      'Fleet',
      'deterministic',
      'Discarded session staging branch and cleaned up worktree.'
    );
  }

  /**
   * Backwards-compatible alias for discarding the active session's staging branch.
   */
  async discardActiveStaging(): Promise<void> {
    await this.discardSessionChanges();
  }

  /**
   * Discards changes to a single file inside the session's staging worktree while keeping all other changed files.
   */
  async discardSessionFile(relPath: string, sessionId?: string): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session?.worktree) {
      throw new Error('No active staging worktree found for this session.');
    }

    const remaining = await this.worktreeManager.discardFileInStaging(session.worktree, relPath);
    session.runState.changedFiles = remaining;

    if (remaining.length === 0) {
      await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
      session.worktree = null;
      session.changesStatus = 'discarded';
      session.runState.stagingBranch = null;
      if (session.runState.phase === 'awaiting_review') {
        session.runState.phase = 'idle';
      }
      await this.appendSessionLog(
        session,
        'Fleet',
        'deterministic',
        `Discarded \`${relPath}\`. No staged changes remain; cleaned up staging worktree.`
      );
      return;
    }

    await this.appendSessionLog(
      session,
      'Fleet',
      'deterministic',
      `Discarded changes to \`${relPath}\` (${remaining.length} file(s) remaining in session worktree).`
    );
  }

  async markCompleted(
    message: string,
    sessionId?: string,
    finalChangesStatus: SessionChangesStatus = 'merged'
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session) {
      return;
    }
    const inFlight = this.activeRunWorktrees.get(session.sessionId);
    if (inFlight) {
      await this.worktreeManager.cleanupAll(inFlight).catch(() => undefined);
      this.activeRunWorktrees.delete(session.sessionId);
    } else if (session.worktree) {
      await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
    }

    session.worktree = null;
    session.changesStatus = finalChangesStatus;
    session.runState.phase = 'completed';
    session.runState.stagingBranch = null;
    await this.appendSessionLog(session, 'Fleet', 'deterministic', message);
  }

  /**
   * Manually updates and validates a session's `ExecutionPlan` from edited `plan.md` Markdown (or JSON),
   * recording a new `manual` plan version when the plan content changes.
   */
  async updateSessionPlanFromMarkdown(options: {
    sessionId?: string;
    planMarkdown: string;
    maxWorkers?: number;
    reason?: string;
  }): Promise<ExecutionPlan> {
    const session = this.getSession(options.sessionId);
    if (!session) {
      throw new Error('Session not found.');
    }
    if (this.isSessionRunning(session.sessionId)) {
      throw new Error('Cannot modify the plan while the session pipeline is actively running.');
    }

    const fallbackTestCmd = session.runState.plan?.testCommand ?? '';
    const parsedPlan = parsePlanFromMarkdown(
      options.planMarkdown,
      fallbackTestCmd,
      options.maxWorkers ?? 8
    );

    const hasExistingVersion = (session.planVersions?.length ?? 0) > 0;
    const sameMarkdownBody =
      hasExistingVersion &&
      stripPlanVersionHeader(options.planMarkdown) ===
        stripPlanVersionHeader(session.planMarkdown);
    const sameParsedPlan =
      hasExistingVersion &&
      JSON.stringify(parsedPlan) === JSON.stringify(session.runState.plan);

    if (sameMarkdownBody && sameParsedPlan) {
      return parsedPlan;
    }

    const updated = await this.sessionStore.writePlanArtifact(
      session,
      parsedPlan,
      options.planMarkdown.endsWith('\n') ? options.planMarkdown : `${options.planMarkdown}\n`,
      {
        source: 'manual',
        reason: options.reason ?? 'Manual plan.md edit',
      }
    );

    if (
      updated.runState.phase === 'idle' ||
      updated.runState.phase === 'error' ||
      updated.runState.phase === 'cancelled'
    ) {
      updated.runState.phase = 'plan_ready';
    }

    await this.appendSessionLog(
      updated,
      'Planner',
      'deterministic',
      `Updated plan.md manually as v${updated.currentPlanVersion} (${parsedPlan.subtasks.length} subtask(s): ${parsedPlan.subtasks.map((s) => s.id).join(', ')}).`
    );
    return parsedPlan;
  }

  /**
   * Restores a historical plan version as the session's active `plan.md` by appending a new `restored` head version.
   */
  async restoreSessionPlanVersion(options: {
    sessionId?: string;
    version: number;
  }): Promise<ExecutionPlan> {
    const session = this.getSession(options.sessionId);
    if (!session) {
      throw new Error('Session not found.');
    }
    if (this.isSessionRunning(session.sessionId)) {
      throw new Error('Cannot restore a plan version while the session pipeline is actively running.');
    }

    const target = this.sessionStore.getPlanVersion(session.sessionId, options.version);
    if (!target) {
      throw new Error(`Plan version v${options.version} not found.`);
    }

    if (target.version === session.currentPlanVersion) {
      return structuredClone(target.plan);
    }

    const updated = await this.sessionStore.writePlanArtifact(session, target.plan, undefined, {
      source: 'restored',
      reason: `Restored from Plan v${target.version}`,
    });

    if (
      updated.runState.phase === 'idle' ||
      updated.runState.phase === 'error' ||
      updated.runState.phase === 'cancelled'
    ) {
      updated.runState.phase = 'plan_ready';
    }

    await this.appendSessionLog(
      updated,
      'Planner',
      'deterministic',
      `Restored plan.md from v${target.version} as v${updated.currentPlanVersion} (${target.plan.subtasks.length} subtask(s)).`
    );
    return structuredClone(target.plan);
  }

  private async resolveTargetSession(
    sessionId: string | undefined,
    workspaceRoot: string,
    maxIterations: number,
    promptForTitle?: string
  ): Promise<FleetSession> {
    let session = sessionId
      ? this.sessionStore.getSession(sessionId)
      : this.sessionStore.getActiveSession();

    if (!session) {
      session = await this.sessionStore.createSession({
        title: promptForTitle ? deriveSessionTitle(promptForTitle) : undefined,
        workspaceRoot,
        maxIterations,
        switchTo: true,
      });
    } else {
      if (!session.workspaceRoot && workspaceRoot) {
        session.workspaceRoot = workspaceRoot;
      }
      if (
        promptForTitle &&
        (/^Session \d+$/i.test(session.title) || session.title === 'New Session')
      ) {
        session.title = deriveSessionTitle(promptForTitle, session.title);
      }
    }
    return session;
  }

  /**
   * Runs a full (or plan-only) pipeline inside the target or active session.
   */
  async run(options: FleetRunOptions): Promise<FleetRunState> {
    let session = await this.resolveTargetSession(
      options.sessionId,
      options.workspaceRoot,
      options.settings.maxIterations,
      options.prompt
    );

    if (this.isSessionRunning(session.sessionId)) {
      throw new Error(`Session "${session.title}" is already running.`);
    }

    // Clean up any prior staging worktree belonging ONLY to this session (other sessions remain untouched)
    if (session.worktree) {
      await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
      session.worktree = null;
    }

    const abortController = new AbortController();
    this.activeAbortControllers.set(session.sessionId, abortController);
    const onExternalAbort = () => abortController.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const runId = crypto.randomBytes(4).toString('hex');
    const preservedLogs = session.runState.logs;
    const preservedTelemetry = session.runState.telemetry;
    session.runState = createInitialRunState(options.settings.maxIterations);
    session.runState.logs = preservedLogs;
    session.runState.telemetry = preservedTelemetry;
    session.runState.runId = runId;
    session.runState.prompt = options.prompt;
    session.runState.attachedMentions = options.attachedMentions
      ? structuredClone(options.attachedMentions)
      : undefined;
    session.runState.phase = 'planning';
    session.changesStatus = 'none';
    await this.sessionStore.saveSession(session);
    this.emit();

    try {
      if (!options.planOnly) {
        session.runState.baseBranch = await detectBaseBranch(options.workspaceRoot);
      }

      const testProfile = await detectProjectTestProfile(
        options.workspaceRoot,
        options.settings.testCommand
      );

      let contextSnippets = options.contextSnippets;
      if (!contextSnippets) {
        const resolved = await resolvePromptContextSnippets({
          workspaceRoot: options.workspaceRoot,
          prompt: options.prompt,
          attachedMentions: options.attachedMentions,
        });
        if (resolved.snippets.length > 0) {
          contextSnippets = resolved.snippets;
          await this.appendSessionLog(
            session,
            'Planner',
            'deterministic',
            `Resolved ${resolved.resolvedMentions.length} mentioned context item(s): ${resolved.resolvedMentions.map((m) => `@${m.token}`).join(', ')}`
          );
        }
      }

      await this.appendSessionLog(
        session,
        'Planner',
        'high',
        `Inspecting workspace and allocating task-specific workers (up to ${options.settings.maxWorkers})...`
      );

      const plannerResult = await runPlannerAgent({
        lmClient: this.lmClient,
        workspaceRoot: options.workspaceRoot,
        userPrompt: options.prompt,
        contextSnippets,
        maxWorkers: options.settings.maxWorkers,
        detectedTestCommand: testProfile.defaultCommand,
        detectedRunners: testProfile.detectedRunners,
        modelId: options.settings.plannerModelId || undefined,
        signal: abortController.signal,
        onToolCall: (toolName, input) => {
          const argPreview =
            Object.keys(input).length > 0 ? ` (${JSON.stringify(input).slice(0, 80)})` : '';
          void this.appendSessionLog(
            session,
            'Planner',
            'high',
            `Called tool \`${toolName}\`${argPreview}`
          );
        },
        onLog: (msg) => {
          void this.appendSessionLog(session, 'Planner', 'high', msg);
        },
      });

      this.recordSessionTokens(
        session,
        'planner',
        plannerResult.totalInputTokens,
        plannerResult.totalOutputTokens
      );
      const plan: ExecutionPlan = plannerResult.plan;
      const nextRunNum = options.planOnly ? undefined : session.runCount + 1;
      session = await this.sessionStore.writePlanArtifact(session, plan, undefined, {
        source: 'initial',
        runNumber: nextRunNum,
        iteration: options.planOnly ? undefined : 1,
        reason: options.planOnly
          ? 'Initial plan (plan-only)'
          : `Initial plan for Run #${nextRunNum} · Iteration 1`,
        plannerModelId: plannerResult.response.modelName || plannerResult.response.modelId,
        inputTokens: plannerResult.totalInputTokens,
        outputTokens: plannerResult.totalOutputTokens,
      });

      await this.appendSessionLog(
        session,
        'Planner',
        'high',
        `Saved plan.md (v${session.currentPlanVersion}) with ${plan.subtasks.length} disjoint worker(s): ${plan.subtasks.map((s) => `${s.id} (${s.role})`).join(', ')}.`
      );

      if (options.planOnly) {
        session.runState.phase = 'plan_ready';
        await this.sessionStore.saveSession(session);
        this.emit();
        return structuredClone(session.runState);
      }

      return await this.runExecutionLoop({
        session,
        plan,
        workspaceRoot: options.workspaceRoot,
        settings: options.settings,
        abortController,
        mode: 'fresh',
      });
    } catch (err) {
      return await this.handleSessionRunError(session, abortController, err);
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbortControllers.get(session.sessionId) === abortController) {
        this.activeAbortControllers.delete(session.sessionId);
      }
    }
  }

  /**
   * Re-runs the High-Capability Planner on an existing session (supported after both passing and failing evaluations),
   * incorporating prior plan/evaluation context and optional user guidance, then updates `plan.md`.
   */
  async replanSession(options: ReplanSessionOptions): Promise<FleetRunState> {
    let session = await this.resolveTargetSession(
      options.sessionId,
      options.workspaceRoot,
      options.settings.maxIterations,
      options.promptOverride
    );

    if (this.isSessionRunning(session.sessionId)) {
      throw new Error(`Session "${session.title}" is already running.`);
    }

    const basePrompt = (options.promptOverride ?? session.runState.prompt).trim();
    if (!basePrompt) {
      throw new Error('Session has no task prompt to plan.');
    }
    session.runState.prompt = basePrompt;
    if (options.attachedMentions !== undefined) {
      session.runState.attachedMentions = structuredClone(options.attachedMentions);
    }

    const abortController = new AbortController();
    this.activeAbortControllers.set(session.sessionId, abortController);
    const onExternalAbort = () => abortController.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    session.runState.phase = 'planning';
    session.runState.errorMessage = undefined;
    await this.sessionStore.saveSession(session);
    this.emit();

    try {
      const testProfile = await detectProjectTestProfile(
        options.workspaceRoot,
        options.settings.testCommand
      );

      let contextSnippets = options.contextSnippets;
      if (!contextSnippets) {
        const combinedText = [basePrompt, options.additionalGuidance ?? ''].filter(Boolean).join('\n');
        const resolved = await resolvePromptContextSnippets({
          workspaceRoot: options.workspaceRoot,
          prompt: combinedText,
          attachedMentions: options.attachedMentions ?? session.runState.attachedMentions,
        });
        if (resolved.snippets.length > 0) {
          contextSnippets = resolved.snippets;
        }
      }

      const replanContextParts: string[] = [basePrompt];
      if (session.runState.plan) {
        replanContextParts.push(
          '',
          '# Previous Execution Plan (For Revision)',
          JSON.stringify(session.runState.plan, null, 2)
        );
      }
      const latestEvalReport =
        session.evalReports.length > 0
          ? session.evalReports[session.evalReports.length - 1]
          : null;
      if (latestEvalReport) {
        replanContextParts.push(
          '',
          '# Latest Per-Worker Evaluation Report',
          serializeSingleEvalReportToMarkdown(latestEvalReport)
        );
      } else if (session.runState.lastVerdict) {
        const v = session.runState.lastVerdict;
        replanContextParts.push(
          '',
          `# Latest Evaluation Outcome (${v.approved ? 'PASSED' : 'FAILED'}, Score ${v.score.toFixed(2)})`,
          `Summary: ${v.summary}`,
          v.issues.length > 0 ? `Issues:\n${v.issues.map((i) => `- ${i}`).join('\n')}` : ''
        );
      }
      if (options.additionalGuidance?.trim()) {
        replanContextParts.push(
          '',
          '# User Re-Planning Instructions (HIGH PRIORITY)',
          options.additionalGuidance.trim()
        );
      }

      await this.appendSessionLog(
        session,
        'Planner',
        'high',
        `Re-running Planner${options.additionalGuidance?.trim() ? ' with user guidance' : ''}...`
      );

      const plannerResult = await runPlannerAgent({
        lmClient: this.lmClient,
        workspaceRoot: options.workspaceRoot,
        userPrompt: replanContextParts.filter(Boolean).join('\n'),
        contextSnippets,
        maxWorkers: options.settings.maxWorkers,
        detectedTestCommand: testProfile.defaultCommand,
        detectedRunners: testProfile.detectedRunners,
        modelId: options.settings.plannerModelId || undefined,
        signal: abortController.signal,
        onToolCall: (toolName, input) => {
          const argPreview =
            Object.keys(input).length > 0 ? ` (${JSON.stringify(input).slice(0, 80)})` : '';
          void this.appendSessionLog(
            session,
            'Planner',
            'high',
            `Called tool \`${toolName}\`${argPreview}`
          );
        },
        onLog: (msg) => {
          void this.appendSessionLog(session, 'Planner', 'high', msg);
        },
      });

      this.recordSessionTokens(
        session,
        'planner',
        plannerResult.totalInputTokens,
        plannerResult.totalOutputTokens
      );

      const guidancePreview = options.additionalGuidance?.trim()
        ? options.additionalGuidance.trim().replace(/\s+/g, ' ').slice(0, 80)
        : '';
      const nextRunNum = options.autoExecute ? session.runCount + 1 : undefined;
      session = await this.sessionStore.writePlanArtifact(
        session,
        plannerResult.plan,
        undefined,
        {
          source: 'replan',
          runNumber: nextRunNum,
          iteration: options.autoExecute ? 1 : undefined,
          reason: guidancePreview
            ? `Re-planned with guidance: ${guidancePreview}`
            : 'Re-planned session',
          plannerModelId: plannerResult.response.modelName || plannerResult.response.modelId,
          inputTokens: plannerResult.totalInputTokens,
          outputTokens: plannerResult.totalOutputTokens,
        }
      );
      await this.appendSessionLog(
        session,
        'Planner',
        'high',
        `Updated plan.md (v${session.currentPlanVersion}) with ${plannerResult.plan.subtasks.length} disjoint worker(s).`
      );

      if (options.autoExecute) {
        if (session.worktree) {
          await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
          session.worktree = null;
          session.changesStatus = 'none';
          session.runState.stagingBranch = null;
          session.runState.changedFiles = [];
        }
        return await this.runExecutionLoop({
          session,
          plan: plannerResult.plan,
          workspaceRoot: options.workspaceRoot,
          settings: options.settings,
          abortController,
          mode: 'fresh',
        });
      }

      session.runState.phase = 'plan_ready';
      await this.sessionStore.saveSession(session);
      this.emit();
      return structuredClone(session.runState);
    } catch (err) {
      return await this.handleSessionRunError(session, abortController, err);
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbortControllers.get(session.sessionId) === abortController) {
        this.activeAbortControllers.delete(session.sessionId);
      }
    }
  }

  /**
   * Executes the session's current `ExecutionPlan` (e.g. after `Plan Only`, `Re-run Planning`,
   * or manual `plan.md` edits) without invoking the Planner LLM.
   */
  async executeSessionPlan(options: ExecutePlanOptions): Promise<FleetRunState> {
    const session = this.getSession(options.sessionId);
    if (!session) {
      throw new Error('Session not found.');
    }
    if (this.isSessionRunning(session.sessionId)) {
      throw new Error(`Session "${session.title}" is already running.`);
    }
    const plan = session.runState.plan;
    if (!plan || plan.subtasks.length === 0) {
      throw new Error('Session does not have a valid ExecutionPlan to execute.');
    }

    const abortController = new AbortController();
    this.activeAbortControllers.set(session.sessionId, abortController);
    const onExternalAbort = () => abortController.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      if (session.worktree) {
        await this.worktreeManager.cleanupStaging(session.worktree).catch(() => undefined);
        session.worktree = null;
        session.changesStatus = 'none';
        session.runState.stagingBranch = null;
        session.runState.changedFiles = [];
      }

      session.workspaceRoot = options.workspaceRoot;
      session.runState.maxIterations = options.settings.maxIterations;
      session.runState.errorMessage = undefined;

      return await this.runExecutionLoop({
        session,
        plan,
        workspaceRoot: options.workspaceRoot,
        settings: options.settings,
        abortController,
        mode: 'fresh',
      });
    } catch (err) {
      return await this.handleSessionRunError(session, abortController, err);
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbortControllers.get(session.sessionId) === abortController) {
        this.activeAbortControllers.delete(session.sessionId);
      }
    }
  }

  /**
   * Sends a failed evaluation output to the High-Capability Planner so it creates Plan Version N (`v2`, `v3`, ...)
   * and computes the exact worker set to dispatch next (preserving unchanged approved workers, revising failed workers,
   * or re-allocating 1..maxWorkers when splitting/consolidating/adding workers).
   */
  private async createNextPlanVersionFromFailedEval(params: {
    session: FleetSession;
    prevPlan: ExecutionPlan;
    prevPlanVersion: number;
    evalReport: EvalReportRecord;
    priorWorkers: WorkerRunReport[];
    approvedVerdictsByWorker: Record<string, WorkerEvalVerdict>;
    inspectionRoot: string;
    settings: FleetSettings;
    targetRunNumber: number;
    targetIteration: number;
    userFeedback?: string;
    abortController: AbortController;
  }): Promise<{
    session: FleetSession;
    plan: ExecutionPlan;
    approvedVerdictsByWorker: Record<string, WorkerEvalVerdict>;
    workersToRun: Set<string>;
    feedbackByWorker: Record<string, string>;
  }> {
    let { session } = params;
    const {
      prevPlan,
      prevPlanVersion,
      evalReport,
      priorWorkers,
      inspectionRoot,
      settings,
      targetRunNumber,
      targetIteration,
      userFeedback,
      abortController,
    } = params;

    const verdict = evalReport.verdict;
    const workerVerdicts = verdict.workerVerdicts ?? [];
    const rejectedWorkerIds =
      workerVerdicts.length > 0
        ? workerVerdicts.filter((wv) => !wv.approved).map((wv) => wv.workerId)
        : Object.keys(verdict.feedbackByWorker ?? {});
    const lockedApprovedIds = workerVerdicts
      .filter((wv) => wv.approved)
      .map((wv) => wv.workerId);
    const nextPlanVersion = (session.currentPlanVersion || prevPlanVersion || 1) + 1;

    session.runState.phase = 'planning';
    await this.appendSessionLog(
      session,
      'Planner',
      'high',
      `Evaluation failed (${rejectedWorkerIds.length > 0 ? `failed worker(s): ${rejectedWorkerIds.join(', ')}` : `score ${verdict.score.toFixed(2)}`}) — sending evaluation output to Planner to create Plan v${nextPlanVersion} for Run #${targetRunNumber} · Iteration ${targetIteration}...`
    );

    const testProfile = await detectProjectTestProfile(inspectionRoot, settings.testCommand);
    const evalReportMd = serializeSingleEvalReportToMarkdown(evalReport);
    const workerExecutionLines = priorWorkers.map(
      (w) =>
        `- \`${w.workerId}\` (${w.role}) — status: \`${w.status}\`, toolCalls: ${w.toolCalls}, ownedPaths: [${w.ownedPaths.join(', ')}]${w.error ? ` | error: ${w.error}` : w.summary ? ` | report: ${w.summary.slice(0, 240)}` : ''}`
    );

    const refinePlannerPrompt = [
      session.runState.prompt,
      userFeedback?.trim() ? `\n# Additional User Instructions\n${userFeedback.trim()}` : '',
      '',
      `# Current Execution Plan (v${prevPlanVersion} — Evaluation Failed)`,
      JSON.stringify(prevPlan, null, 2),
      '',
      workerExecutionLines.length > 0
        ? `# Previous Worker Execution Summary\n${workerExecutionLines.join('\n')}`
        : '',
      '',
      '# Latest Per-Worker Evaluation Report',
      evalReportMd,
      '',
      `# Instructions for Creating Plan Version v${nextPlanVersion}`,
      `Analyze the failed evaluation output above and inspect the current session worktree files as needed, then produce Plan Version v${nextPlanVersion} (\`ExecutionPlan\` JSON) for the next worker execution round:`,
      lockedApprovedIds.length > 0
        ? `- ALREADY APPROVED worker(s) from the previous round: ${lockedApprovedIds.join(', ')}. Their committed changes are already present in the session worktree.`
        : '- Approved workers from the previous round: (none).',
      rejectedWorkerIds.length > 0
        ? `- FAILED / REJECTED worker(s) from the previous round: ${rejectedWorkerIds.join(', ')}.`
        : '',
      `- Decide which worker(s) and how many workers (1 to ${settings.maxWorkers}) are required for Plan v${nextPlanVersion}:`,
      '  1. If an already-approved worker’s files need NO further edits, you may EITHER preserve that subtask with its exact `id`, `ownedPaths`, and `instructions` (the orchestrator will keep it locked and skip re-running it) OR omit it and include ONLY the worker(s) required for the remaining fixes (already-committed files remain intact in the session worktree).',
      '  2. For failed workers, revise their `instructions`, `ownedPaths`, or `testCommand` with concrete, file-specific fix instructions addressing every issue and gate failure in the evaluation report.',
      '  3. If the failure shows a subtask should be split into multiple parallel workers, consolidated into fewer/1 worker, supplemented with a new worker, or requires updating a cross-worker contract on a previously approved worker, allocate the exact `1..maxWorkers` subtasks required with strictly disjoint `ownedPaths`.',
    ]
      .filter(Boolean)
      .join('\n');

    const refinedPlannerRes = await runPlannerAgent({
      lmClient: this.lmClient,
      workspaceRoot: inspectionRoot,
      userPrompt: refinePlannerPrompt,
      maxWorkers: settings.maxWorkers,
      detectedTestCommand: testProfile.defaultCommand,
      detectedRunners: testProfile.detectedRunners,
      modelId: settings.plannerModelId || undefined,
      signal: abortController.signal,
      onToolCall: (toolName, input) => {
        const argPreview =
          Object.keys(input).length > 0 ? ` (${JSON.stringify(input).slice(0, 80)})` : '';
        void this.appendSessionLog(
          session,
          'Planner',
          'high',
          `Called tool \`${toolName}\`${argPreview}`
        );
      },
      onLog: (msg) => {
        void this.appendSessionLog(session, 'Planner', 'high', msg);
      },
    });

    this.recordSessionTokens(
      session,
      'planner',
      refinedPlannerRes.totalInputTokens,
      refinedPlannerRes.totalOutputTokens
    );

    const refinedPlan = refinedPlannerRes.plan;
    const prevSubtasksById = new Map(prevPlan.subtasks.map((s) => [s.id, s]));
    const rejectedSet = new Set(rejectedWorkerIds);
    const evalFeedbackByWorker = verdict.feedbackByWorker ?? {};

    const evalContextParts: string[] = [
      `Previous Evaluation Failed (Score ${verdict.score.toFixed(2)}): ${verdict.summary}`,
    ];
    if (verdict.issues.length > 0) {
      evalContextParts.push(
        `Issues:\n${verdict.issues.slice(0, 8).map((i) => `- ${i}`).join('\n')}`
      );
    }
    if (!evalReport.gateSucceeded && evalReport.failureLog) {
      evalContextParts.push(`Gate Failure Log:\n${evalReport.failureLog.slice(-1200)}`);
    }
    const generalEvalContext = evalContextParts.join('\n\n');

    const nextApprovedVerdicts: Record<string, WorkerEvalVerdict> = {};
    const workersToRun = new Set<string>();
    const nextFeedbackByWorker: Record<string, string> = {};

    for (const st of refinedPlan.subtasks) {
      const prevSt = prevSubtasksById.get(st.id);
      const sameSpec =
        Boolean(prevSt) &&
        prevSt!.instructions.trim() === st.instructions.trim() &&
        prevSt!.ownedPaths.map((p) => p.trim()).join('|') ===
          st.ownedPaths.map((p) => p.trim()).join('|') &&
        (prevSt!.testCommand ?? '').trim() === (st.testCommand ?? '').trim();
      const priorApproved = params.approvedVerdictsByWorker[st.id];
      const keepLocked = Boolean(priorApproved) && !rejectedSet.has(st.id) && sameSpec;

      if (keepLocked) {
        nextApprovedVerdicts[st.id] = priorApproved;
        continue;
      }

      workersToRun.add(st.id);
      const fbParts: string[] = [];
      if (evalFeedbackByWorker[st.id]) {
        fbParts.push(evalFeedbackByWorker[st.id]);
      } else if (priorApproved && prevSt && !sameSpec) {
        fbParts.push(
          `The Planner updated your subtask specification in Plan v${nextPlanVersion} after evaluation failure (${verdict.summary}). Apply the revised subtask instructions and commit your changes.`
        );
      } else {
        fbParts.push(generalEvalContext);
      }
      if (userFeedback?.trim()) {
        fbParts.push(`User Reviewer Instructions:\n${userFeedback.trim()}`);
      }
      nextFeedbackByWorker[st.id] = fbParts.join('\n\n');
    }

    // Defensive guard: ensure at least one worker executes to address the failed evaluation
    if (workersToRun.size === 0) {
      for (const st of refinedPlan.subtasks) {
        delete nextApprovedVerdicts[st.id];
        workersToRun.add(st.id);
        const fbParts = [evalFeedbackByWorker[st.id] || generalEvalContext];
        if (userFeedback?.trim()) {
          fbParts.push(`User Reviewer Instructions:\n${userFeedback.trim()}`);
        }
        nextFeedbackByWorker[st.id] = fbParts.join('\n\n');
      }
    }

    const failedSummaryLabel =
      rejectedWorkerIds.length > 0
        ? `failed: ${rejectedWorkerIds.join(', ')}`
        : 'evaluation failed';
    const dispatchedIds = refinedPlan.subtasks
      .filter((s) => workersToRun.has(s.id))
      .map((s) => s.id);
    const reason = `After eval failure (${failedSummaryLabel}) — dispatching ${dispatchedIds.length}/${refinedPlan.subtasks.length} worker(s): ${dispatchedIds.join(', ')}`;

    session = await this.sessionStore.writePlanArtifact(session, refinedPlan, undefined, {
      source: 'iteration_refinement',
      runNumber: targetRunNumber,
      iteration: targetIteration,
      reason,
      plannerModelId: refinedPlannerRes.response.modelName || refinedPlannerRes.response.modelId,
      inputTokens: refinedPlannerRes.totalInputTokens,
      outputTokens: refinedPlannerRes.totalOutputTokens,
    });

    const keptIds = Object.keys(nextApprovedVerdicts);
    await this.appendSessionLog(
      session,
      'Planner',
      'high',
      `Created Plan v${session.currentPlanVersion} for Run #${targetRunNumber} · Iteration ${targetIteration} (${refinedPlan.subtasks.length} worker(s) in plan; dispatching ${dispatchedIds.length}: [${dispatchedIds.join(', ')}]${keptIds.length > 0 ? `; keeping approved: [${keptIds.join(', ')}]` : ''}).`
    );

    return {
      session,
      plan: refinedPlan,
      approvedVerdictsByWorker: nextApprovedVerdicts,
      workersToRun,
      feedbackByWorker: nextFeedbackByWorker,
    };
  }

  /**
   * Runs additional round(s) directly on top of the session's staged changes
   * (available in BOTH passing `awaiting_review` and failing `halted` scenarios).
   * When the latest evaluation failed, routes the evaluation output through the Planner
   * first to create Plan Version N and dispatch only the required worker(s).
   */
  async refineSessionAfterEval(options: RefineSessionOptions): Promise<FleetRunState> {
    let session = this.getSession(options.sessionId);
    if (!session) {
      throw new Error('Session not found.');
    }
    if (this.isSessionRunning(session.sessionId)) {
      throw new Error(`Session "${session.title}" is already running.`);
    }
    let plan = session.runState.plan;
    if (!plan || plan.subtasks.length === 0) {
      throw new Error('Session has no ExecutionPlan to refine.');
    }

    const abortController = new AbortController();
    this.activeAbortControllers.set(session.sessionId, abortController);
    const onExternalAbort = () => abortController.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      session.workspaceRoot = options.workspaceRoot;
      session.runState.errorMessage = undefined;
      const mode = session.worktree ? 'refine' : 'fresh';

      let initialApprovedVerdicts: Record<string, WorkerEvalVerdict> | undefined;
      let initialWorkersToRun: Set<string> | undefined;
      let initialFeedbackByWorker: Record<string, string> | undefined;
      const priorWorkersSnapshot = structuredClone(session.runState.workers);

      if (session.runState.lastVerdict && !session.runState.lastVerdict.approved) {
        const seedApproved: Record<string, WorkerEvalVerdict> = {};
        for (const wv of session.runState.lastVerdict.workerVerdicts ?? []) {
          if (wv.approved) {
            seedApproved[wv.workerId] = wv;
          }
        }
        const latestEvalReport: EvalReportRecord =
          session.evalReports.length > 0
            ? session.evalReports[session.evalReports.length - 1]
            : {
                id: crypto.randomBytes(4).toString('hex'),
                runNumber: session.runCount || 1,
                iteration: session.runState.iteration || 1,
                planVersion: session.currentPlanVersion || 1,
                timestamp: new Date().toISOString(),
                gateSucceeded: session.runState.lastGateResult?.succeeded ?? false,
                gateSummary: session.runState.lastGateResult?.summary ?? '',
                failureLog: session.runState.lastGateResult?.failureLog ?? '',
                verdict: session.runState.lastVerdict,
                changedFiles: session.runState.changedFiles,
                inputTokens: 0,
                outputTokens: 0,
              };

        const inspectionRoot = session.worktree?.stagingWorktreePath || options.workspaceRoot;
        const nextPlanRes = await this.createNextPlanVersionFromFailedEval({
          session,
          prevPlan: plan,
          prevPlanVersion: session.currentPlanVersion || 1,
          evalReport: latestEvalReport,
          priorWorkers: priorWorkersSnapshot,
          approvedVerdictsByWorker: seedApproved,
          inspectionRoot,
          settings: options.settings,
          targetRunNumber: session.runCount + 1,
          targetIteration: 1,
          userFeedback: options.userFeedback,
          abortController,
        });

        session = nextPlanRes.session;
        plan = nextPlanRes.plan;
        initialApprovedVerdicts = nextPlanRes.approvedVerdictsByWorker;
        initialWorkersToRun = nextPlanRes.workersToRun;
        initialFeedbackByWorker = nextPlanRes.feedbackByWorker;
      }

      return await this.runExecutionLoop({
        session,
        plan,
        workspaceRoot: options.workspaceRoot,
        settings: options.settings,
        abortController,
        mode,
        userFeedback: options.userFeedback,
        maxRoundsOverride: options.maxRounds,
        initialApprovedVerdicts,
        initialWorkersToRun,
        initialFeedbackByWorker,
        priorWorkersSnapshot,
      });
    } catch (err) {
      return await this.handleSessionRunError(session, abortController, err);
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbortControllers.get(session.sessionId) === abortController) {
        this.activeAbortControllers.delete(session.sessionId);
      }
    }
  }

  private async runExecutionLoop(params: {
    session: FleetSession;
    plan: ExecutionPlan;
    workspaceRoot: string;
    settings: FleetSettings;
    abortController: AbortController;
    mode: 'fresh' | 'refine';
    userFeedback?: string;
    maxRoundsOverride?: number;
    initialApprovedVerdicts?: Record<string, WorkerEvalVerdict>;
    initialWorkersToRun?: Set<string>;
    initialFeedbackByWorker?: Record<string, string>;
    priorWorkersSnapshot?: WorkerRunReport[];
  }): Promise<FleetRunState> {
    let { session } = params;
    let activePlan: ExecutionPlan = structuredClone(params.plan);
    const { workspaceRoot, settings, abortController, mode, userFeedback } = params;
    const maxRounds = params.maxRoundsOverride ?? settings.maxIterations;

    const runId = crypto.randomBytes(4).toString('hex');
    session.runCount += 1;
    const currentRunNumber = session.runCount;
    session.runState.runId = runId;
    session.runState.maxIterations = maxRounds;

    let wtCtx: RunWorktreeContext;
    if (mode === 'refine' && session.worktree) {
      wtCtx = await this.worktreeManager.createRefinementWorktrees(
        session.worktree,
        runId,
        activePlan.subtasks.map((s) => s.id)
      );
      await this.appendSessionLog(
        session,
        'Fleet',
        'deterministic',
        `Starting post-evaluation refinement (Run #${currentRunNumber}) on top of staged branch \`${wtCtx.stagingBranch}\`...`
      );
    } else {
      wtCtx = await this.worktreeManager.createRunWorktrees(
        workspaceRoot,
        runId,
        activePlan.subtasks.map((s) => s.id)
      );
      await this.appendSessionLog(
        session,
        'Fleet',
        'deterministic',
        `Created unified session worktree (${wtCtx.stagingWorktreePath} on branch \`${wtCtx.stagingBranch}\`).`
      );
    }

    this.activeRunWorktrees.set(session.sessionId, wtCtx);
    session.runState.baseBranch = wtCtx.baseBranch;
    session.runState.stagingBranch = wtCtx.stagingBranch;

    const approvedVerdictsByWorker: Record<string, WorkerEvalVerdict> = {
      ...(params.initialApprovedVerdicts ?? {}),
    };
    let workersToRun: Set<string> | null = params.initialWorkersToRun
      ? new Set(params.initialWorkersToRun)
      : null;

    const seedReportsById = new Map(
      (params.priorWorkersSnapshot ?? []).map((w) => [w.workerId, w])
    );

    session.runState.workers = activePlan.subtasks.map((subtask, idx) => {
      const wt = wtCtx.workers[idx];
      const seedReport = seedReportsById.get(subtask.id);
      if (
        seedReport &&
        approvedVerdictsByWorker[subtask.id] &&
        workersToRun &&
        !workersToRun.has(subtask.id)
      ) {
        return {
          ...seedReport,
          role: subtask.role,
          branch: wt.branch,
          worktreePath: wt.worktreePath,
          ownedPaths: subtask.ownedPaths,
        };
      }
      return {
        workerId: subtask.id,
        role: subtask.role,
        branch: wt.branch,
        worktreePath: wt.worktreePath,
        ownedPaths: subtask.ownedPaths,
        status: 'idle',
        summary: '',
        toolCalls: 0,
      };
    });
    await this.sessionStore.saveSession(session);
    this.emit();

    let feedbackByWorker: Record<string, string> = {};
    if (params.initialFeedbackByWorker) {
      feedbackByWorker = { ...params.initialFeedbackByWorker };
    } else if (mode === 'refine') {
      const priorFeedback = session.runState.lastVerdict?.feedbackByWorker ?? {};
      for (const st of activePlan.subtasks) {
        const parts: string[] = [];
        if (priorFeedback[st.id]) {
          parts.push(priorFeedback[st.id]);
        }
        if (userFeedback?.trim()) {
          parts.push(`User Reviewer Instructions:\n${userFeedback.trim()}`);
        }
        if (parts.length > 0) {
          feedbackByWorker[st.id] = parts.join('\n\n');
        }
      }
    }

    const testTimeoutMs = settings.testTimeoutSeconds * 1000;

    for (let iteration = 1; iteration <= maxRounds; iteration++) {
      if (abortController.signal.aborted) {
        throw new Error('Cancelled by user.');
      }

      session.runState.iteration = iteration;
      session.runState.phase = 'workers_running';
      session = await this.sessionStore.recordPlanIterationUsage(
        session,
        currentRunNumber,
        iteration,
        session.currentPlanVersion || undefined
      );
      const iterationPlanVersion = session.currentPlanVersion || 1;
      await this.sessionStore.saveSession(session);
      this.emit();

      const assignedSubtasks =
        workersToRun && workersToRun.size > 0
          ? activePlan.subtasks.filter((st) => workersToRun!.has(st.id))
          : activePlan.subtasks;
      const executedWorkerIds = new Set(assignedSubtasks.map((s) => s.id));

      await this.appendSessionLog(
        session,
        'Fleet',
        'low',
        `Run #${currentRunNumber} · Iteration ${iteration}/${maxRounds} (Plan v${iterationPlanVersion}): dispatching ${assignedSubtasks.length}/${activePlan.subtasks.length} assigned worker(s) (${assignedSubtasks.map((s) => `${s.id} [${s.role}]`).join(', ')})...`
      );

      const effectiveWorkerIter = mode === 'refine' && iteration === 1 ? 2 : iteration;

      const workerPromises = activePlan.subtasks.map(async (subtask, idx) => {
        const wt = wtCtx.workers[idx];
        if (!executedWorkerIds.has(subtask.id)) {
          return;
        }

        session.runState.workers[idx] = {
          ...session.runState.workers[idx],
          status: 'running',
          lastTool: undefined,
          error: undefined,
        };
        this.emit();

        const res = await runWorkerAgent({
          lmClient: this.lmClient,
          plan: activePlan,
          subtask,
          branch: wt.branch,
          worktreePath: wt.worktreePath,
          iteration: effectiveWorkerIter,
          evaluatorFeedback: feedbackByWorker[subtask.id],
          testTimeoutMs,
          maxToolRounds: settings.maxWorkerToolRounds ?? 35,
          modelId: settings.workerModelId || undefined,
          signal: abortController.signal,
          onToolCall: (workerId, toolName, input) => {
            const target = session.runState.workers.find((w) => w.workerId === workerId);
            if (target) {
              target.toolCalls += 1;
              target.lastTool = toolName;
              this.emit();
            }
            const argPreview =
              Object.keys(input).length > 0 ? ` (${JSON.stringify(input).slice(0, 90)})` : '';
            this.externalLog?.(
              `${workerId}/low`,
              `[${session.title}] Called tool \`${toolName}\`${argPreview}`
            );
          },
        });

        if (res.response) {
          this.recordSessionTokens(
            session,
            'worker',
            res.response.inputTokens,
            res.response.outputTokens
          );
        }

        session.runState.workers[idx] = res.report;
        await this.appendSessionLog(
          session,
          subtask.id,
          'low',
          res.report.status === 'failed'
            ? `Failed: ${res.report.error}`
            : `Finished (${res.report.status}, ${res.report.toolCalls} tool calls).`
        );
      });

      await Promise.all(workerPromises);

      // Deterministic Verification & Test Gate (0 LLM tokens)
      session.runState.phase = 'merge_gate';
      await this.appendSessionLog(
        session,
        'MergeGate',
        'deterministic',
        activePlan.testCommand.trim()
          ? `Verifying unified branch ${wtCtx.stagingBranch} and running \`${activePlan.testCommand}\`...`
          : `Verifying unified branch ${wtCtx.stagingBranch} (no test command configured)...`
      );

      const failedWorkers = session.runState.workers
        .filter((w) => w.status === 'failed')
        .map((w) => ({ workerId: w.workerId, error: w.error }));

      const gateResult = await executeMergeGate({
        ctx: wtCtx,
        worktreeManager: this.worktreeManager,
        iteration,
        testCommand: activePlan.testCommand,
        testTimeoutMs,
        subtasks: activePlan.subtasks,
        failedWorkers,
      });

      session.runState.lastGateResult = gateResult;
      session.runState.changedFiles = gateResult.changedFiles;
      await this.appendSessionLog(session, 'MergeGate', 'deterministic', gateResult.summary);

      // Fast-path if tests passed and user opted out of pass-review
      if (gateResult.succeeded && !settings.reviewOnPass) {
        const fastVerdict = {
          approved: true,
          score: 1.0,
          summary: 'Approved (tests passed; Evaluator pass-review disabled in settings).',
          issues: [],
          feedbackByWorker: {},
        };
        session.runState.lastVerdict = fastVerdict;
        session.runState.roundHistory.push({
          iteration,
          planVersion: iterationPlanVersion,
          gateSucceeded: true,
          gateSummary: gateResult.summary,
          evalApproved: true,
          evalScore: 1.0,
          evalSummary: fastVerdict.summary,
        });

        const reportRecord: EvalReportRecord = {
          id: crypto.randomBytes(4).toString('hex'),
          runNumber: currentRunNumber,
          iteration,
          planVersion: iterationPlanVersion,
          timestamp: new Date().toISOString(),
          gateSucceeded: true,
          gateSummary: gateResult.summary,
          failureLog: '',
          verdict: fastVerdict,
          changedFiles: gateResult.changedFiles,
          evaluatorModelId: 'deterministic-gate-only',
          inputTokens: 0,
          outputTokens: 0,
        };
        session = await this.sessionStore.appendEvalArtifact(session, reportRecord);

        await this.worktreeManager.cleanupWorkers(wtCtx);
        this.activeRunWorktrees.delete(session.sessionId);
        session.worktree = toPersistedWorktreeInfo(wtCtx);
        session.changesStatus = gateResult.changedFiles.length > 0 ? 'staged' : 'none';
        session.runState.phase = 'awaiting_review';
        await this.appendSessionLog(
          session,
          'Fleet',
          'deterministic',
          'Staged changes and eval-report.md ready for review.'
        );
        return structuredClone(session.runState);
      }

      // High-Capability Per-Worker Evaluator (reviews each worker's output individually)
      session.runState.phase = 'evaluating';
      await this.appendSessionLog(
        session,
        'Evaluator',
        'high',
        `Individually evaluating ${executedWorkerIds.size}/${session.runState.workers.length} worker output(s) (${Object.keys(approvedVerdictsByWorker).length} previously approved)...`
      );

      const evalPrompt = userFeedback?.trim()
        ? `${session.runState.prompt}\n\nAdditional User Requirements:\n${userFeedback.trim()}`
        : session.runState.prompt;

      const evalResult = await runEvaluatorAgent({
        lmClient: this.lmClient,
        userPrompt: evalPrompt,
        plan: activePlan,
        workers: session.runState.workers,
        gateResult,
        roundHistory: session.runState.roundHistory,
        priorApprovedVerdicts: approvedVerdictsByWorker,
        executedWorkerIds,
        modelId: settings.evaluatorModelId || undefined,
        signal: abortController.signal,
      });

      this.recordSessionTokens(
        session,
        'evaluator',
        evalResult.response.inputTokens,
        evalResult.response.outputTokens
      );
      session.runState.lastVerdict = evalResult.verdict;
      session.runState.roundHistory.push({
        iteration,
        planVersion: iterationPlanVersion,
        gateSucceeded: gateResult.succeeded,
        gateSummary: gateResult.summary,
        evalApproved: evalResult.verdict.approved,
        evalScore: evalResult.verdict.score,
        evalSummary: evalResult.verdict.summary,
      });

      // Track per-worker approval memory across iterations
      for (const wv of evalResult.verdict.workerVerdicts ?? []) {
        if (wv.approved) {
          approvedVerdictsByWorker[wv.workerId] = wv;
        } else {
          delete approvedVerdictsByWorker[wv.workerId];
        }
      }

      const reportRecord: EvalReportRecord = {
        id: crypto.randomBytes(4).toString('hex'),
        runNumber: currentRunNumber,
        iteration,
        planVersion: iterationPlanVersion,
        timestamp: new Date().toISOString(),
        gateSucceeded: gateResult.succeeded,
        gateSummary: gateResult.summary,
        failureLog: gateResult.failureLog,
        verdict: evalResult.verdict,
        changedFiles: gateResult.changedFiles,
        evaluatorModelId: evalResult.response.modelName || evalResult.response.modelId,
        inputTokens: evalResult.response.inputTokens,
        outputTokens: evalResult.response.outputTokens,
      };
      session = await this.sessionStore.appendEvalArtifact(session, reportRecord);

      const perWorkerLog = (evalResult.verdict.workerVerdicts ?? [])
        .map(
          (wv) =>
            `${wv.workerId}=${wv.approved ? (wv.carriedForward ? 'KEPT' : 'PASS') : 'RETRY'}(${wv.score.toFixed(2)})`
        )
        .join(', ');
      await this.appendSessionLog(
        session,
        'Evaluator',
        'high',
        `${evalResult.verdict.approved ? 'APPROVED' : 'FAILED → PLANNER'} [${perWorkerLog || evalResult.verdict.score.toFixed(2)}]: ${evalResult.verdict.summary}`
      );

      if (evalResult.verdict.approved) {
        await this.worktreeManager.cleanupWorkers(wtCtx);
        this.activeRunWorktrees.delete(session.sessionId);
        session.worktree = toPersistedWorktreeInfo(wtCtx);
        session.changesStatus = gateResult.changedFiles.length > 0 ? 'staged' : 'none';
        session.runState.phase = 'awaiting_review';
        await this.sessionStore.saveSession(session);
        this.emit();
        return structuredClone(session.runState);
      }

      feedbackByWorker = { ...evalResult.verdict.feedbackByWorker };
      const rejectedWorkerIds = (evalResult.verdict.workerVerdicts ?? [])
        .filter((wv) => !wv.approved)
        .map((wv) => wv.workerId);

      // After evaluation fails, ALWAYS send the evaluation output to the High-Tier Planner
      // so it creates Plan Version N and dispatches the required worker(s) for Iteration + 1.
      if (iteration < maxRounds) {
        if (abortController.signal.aborted) {
          throw new Error('Cancelled by user.');
        }

        const prevReportsById = new Map(
          session.runState.workers.map((w) => [w.workerId, w])
        );

        try {
          const nextPlanRes = await this.createNextPlanVersionFromFailedEval({
            session,
            prevPlan: activePlan,
            prevPlanVersion: iterationPlanVersion,
            evalReport: reportRecord,
            priorWorkers: session.runState.workers,
            approvedVerdictsByWorker,
            inspectionRoot: wtCtx.stagingWorktreePath,
            settings,
            targetRunNumber: currentRunNumber,
            targetIteration: iteration + 1,
            userFeedback,
            abortController,
          });

          session = nextPlanRes.session;
          activePlan = nextPlanRes.plan;
          for (const key of Object.keys(approvedVerdictsByWorker)) {
            delete approvedVerdictsByWorker[key];
          }
          Object.assign(approvedVerdictsByWorker, nextPlanRes.approvedVerdictsByWorker);
          workersToRun = nextPlanRes.workersToRun;
          feedbackByWorker = nextPlanRes.feedbackByWorker;

          const nextSubRunId = crypto.randomBytes(4).toString('hex');
          wtCtx = await this.worktreeManager.replaceWorkerWorktrees(
            wtCtx,
            nextSubRunId,
            activePlan.subtasks.map((s) => s.id)
          );
          this.activeRunWorktrees.set(session.sessionId, wtCtx);

          session.runState.workers = activePlan.subtasks.map((subtask, idx) => {
            const wt = wtCtx.workers[idx];
            const prevReport = prevReportsById.get(subtask.id);
            if (
              prevReport &&
              approvedVerdictsByWorker[subtask.id] &&
              !workersToRun!.has(subtask.id)
            ) {
              return {
                ...prevReport,
                role: subtask.role,
                branch: wt.branch,
                worktreePath: wt.worktreePath,
                ownedPaths: subtask.ownedPaths,
              };
            }
            return {
              workerId: subtask.id,
              role: subtask.role,
              branch: wt.branch,
              worktreePath: wt.worktreePath,
              ownedPaths: subtask.ownedPaths,
              status: 'idle',
              summary: prevReport?.summary ?? '',
              toolCalls: prevReport?.toolCalls ?? 0,
            };
          });
          await this.sessionStore.saveSession(session);
          this.emit();
        } catch (refineErr) {
          if (abortController.signal.aborted) {
            throw refineErr;
          }
          const msg = refineErr instanceof Error ? refineErr.message : String(refineErr);
          workersToRun =
            rejectedWorkerIds.length > 0 ? new Set(rejectedWorkerIds) : null;
          await this.appendSessionLog(
            session,
            'Planner',
            'high',
            `Plan refinement fallback (${msg}); proceeding to Iteration ${iteration + 1} with existing plan and selective worker feedback.`
          );
        }
      }
    }

    // Max iterations exhausted without Evaluator approval:
    // Clean up worker branches, but KEEP staging worktree if there are changed files so the user
    // can inspect diffs, discard files, refine, edit plan.md, or re-plan!
    await this.worktreeManager.cleanupWorkers(wtCtx);
    this.activeRunWorktrees.delete(session.sessionId);

    const survivingFiles = await this.worktreeManager
      .getStagingChangedFiles(wtCtx)
      .catch(() => session.runState.changedFiles);

    if (survivingFiles.length > 0) {
      session.worktree = toPersistedWorktreeInfo(wtCtx);
      session.changesStatus = 'staged';
      session.runState.changedFiles = survivingFiles;
      session.runState.stagingBranch = wtCtx.stagingBranch;
    } else {
      await this.worktreeManager.cleanupStaging(wtCtx).catch(() => undefined);
      session.worktree = null;
      session.changesStatus = 'none';
      session.runState.stagingBranch = null;
      session.runState.changedFiles = [];
    }

    session.runState.phase = 'halted';
    await this.appendSessionLog(
      session,
      'Fleet',
      'deterministic',
      survivingFiles.length > 0
        ? `Halted after ${maxRounds} iteration(s) without Evaluator approval. ${survivingFiles.length} changed file(s) preserved in isolated session worktree — inspect diffs, discard, edit plan.md, or re-plan.`
        : `Halted after ${maxRounds} iteration(s) without Evaluator approval. Workspace untouched.`
    );
    return structuredClone(session.runState);
  }

  private async handleSessionRunError(
    session: FleetSession,
    abortController: AbortController,
    err: unknown
  ): Promise<FleetRunState> {
    const inFlight = this.activeRunWorktrees.get(session.sessionId);
    if (inFlight) {
      await this.worktreeManager.cleanupWorkers(inFlight).catch(() => undefined);
      // If this was a fresh run that errored/cancelled mid-flight without pre-existing staged changes, clean staging too
      if (session.changesStatus !== 'staged') {
        await this.worktreeManager.cleanupStaging(inFlight).catch(() => undefined);
        session.worktree = null;
        session.runState.stagingBranch = null;
      }
      this.activeRunWorktrees.delete(session.sessionId);
    }

    const msg = err instanceof Error ? err.message : String(err);
    if (abortController.signal.aborted) {
      session.runState.phase = 'cancelled';
      await this.appendSessionLog(
        session,
        'Fleet',
        'deterministic',
        'Run cancelled by user. Ephemeral worker worktrees cleaned up.'
      );
    } else {
      session.runState.phase = 'error';
      session.runState.errorMessage = msg;
      this.externalLog?.('Fleet', `Run failed: ${msg}`, err);
      await this.appendSessionLog(session, 'Fleet', 'deterministic', `Error: ${msg}`);
    }
    return structuredClone(session.runState);
  }
}
