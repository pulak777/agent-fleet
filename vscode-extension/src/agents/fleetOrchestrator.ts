import * as crypto from 'node:crypto';
import { detectBaseBranch, detectTestCommand } from '../git/gitRunner';
import { executeMergeGate } from '../git/mergeGate';
import type { RunWorktreeContext, WorktreeManager } from '../git/worktreeManager';
import {
  createInitialRunState,
  type ActivityLogEntry,
  type ExecutionPlan,
  type FleetRunState,
  type FleetSettings,
  type LmClient,
  type ModelRole,
  type ModelTier,
} from '../types';
import { runEvaluatorAgent } from './evaluatorAgent';
import { runPlannerAgent } from './plannerAgent';
import { runWorkerAgent } from './workerAgent';

export type FleetStateListener = (state: FleetRunState) => void;

export interface FleetRunOptions {
  prompt: string;
  workspaceRoot: string;
  settings: FleetSettings;
  contextSnippets?: string[];
  planOnly?: boolean;
  signal?: AbortSignal;
}

/**
 * Coordinates the full tiered pipeline:
 * High-tier Planner -> Low-tier Parallel Workers -> Deterministic Merge/Test Gate -> High-tier Evaluator.
 */
export class FleetOrchestrator {
  private state: FleetRunState = createInitialRunState();
  private activeWorktreeCtx: RunWorktreeContext | null = null;
  private activeAbortController: AbortController | null = null;
  private readonly listeners = new Set<FleetStateListener>();

  constructor(
    private readonly lmClient: LmClient,
    private readonly worktreeManager: WorktreeManager,
    private readonly externalLog?: (source: string, message: string, err?: unknown) => void
  ) {}

  getState(): FleetRunState {
    return this.state;
  }

  getActiveWorktreeContext(): RunWorktreeContext | null {
    return this.activeWorktreeCtx;
  }

  onDidChangeState(listener: FleetStateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  cancel(): void {
    this.activeAbortController?.abort();
  }

  private emit(): void {
    const snapshot: FleetRunState = structuredClone(this.state);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private appendLog(author: string, tier: ModelTier | 'deterministic', message: string): void {
    const entry: ActivityLogEntry = {
      timestamp: new Date().toISOString(),
      author,
      tier,
      message,
    };
    this.state.logs = [...this.state.logs.slice(-199), entry];
    this.externalLog?.(`${author}/${tier}`, message);
    this.emit();
  }

  private recordTokens(role: ModelRole, inputTokens: number, outputTokens: number): void {
    const total = Math.max(0, inputTokens) + Math.max(0, outputTokens);
    const t = this.state.telemetry;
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

  async discardActiveStaging(): Promise<void> {
    if (this.activeWorktreeCtx) {
      await this.worktreeManager.cleanupAll(this.activeWorktreeCtx);
      this.activeWorktreeCtx = null;
    }
    this.state.stagingBranch = null;
    this.state.changedFiles = [];
    if (this.state.phase === 'awaiting_review') {
      this.state.phase = 'idle';
    }
    this.appendLog('Fleet', 'deterministic', 'Discarded staging branch and cleaned up worktrees.');
  }

  async markCompleted(message: string): Promise<void> {
    if (this.activeWorktreeCtx) {
      await this.worktreeManager.cleanupAll(this.activeWorktreeCtx);
      this.activeWorktreeCtx = null;
    }
    this.state.phase = 'completed';
    this.state.stagingBranch = null;
    this.appendLog('Fleet', 'deterministic', message);
  }

  async run(options: FleetRunOptions): Promise<FleetRunState> {
    // Clean up any previous staging worktrees before starting a new run
    if (this.activeWorktreeCtx) {
      await this.worktreeManager.cleanupAll(this.activeWorktreeCtx).catch(() => undefined);
      this.activeWorktreeCtx = null;
    }

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    const onExternalAbort = () => abortController.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const runId = crypto.randomBytes(4).toString('hex');
    this.state = createInitialRunState(options.settings.maxIterations);
    this.state.runId = runId;
    this.state.prompt = options.prompt;
    this.state.phase = 'planning';
    this.emit();

    try {
      if (!options.planOnly) {
        // Fail fast before spending high-tier Planner tokens if workspace is not a valid Git repo with commits
        this.state.baseBranch = await detectBaseBranch(options.workspaceRoot);
      }

      const detectedTestCmd = await detectTestCommand(
        options.workspaceRoot,
        options.settings.testCommand
      );

      this.appendLog(
        'Planner',
        'high',
        `Inspecting workspace and decomposing task (max ${options.settings.maxWorkers} workers)...`
      );

      const plannerResult = await runPlannerAgent({
        lmClient: this.lmClient,
        workspaceRoot: options.workspaceRoot,
        userPrompt: options.prompt,
        contextSnippets: options.contextSnippets,
        maxWorkers: options.settings.maxWorkers,
        detectedTestCommand: detectedTestCmd,
        modelId: options.settings.plannerModelId || undefined,
        signal: abortController.signal,
        onToolCall: (toolName, input) => {
          const argPreview = Object.keys(input).length > 0 ? ` (${JSON.stringify(input).slice(0, 80)})` : '';
          this.appendLog('Planner', 'high', `Called tool \`${toolName}\`${argPreview}`);
        },
        onLog: (msg) => {
          this.appendLog('Planner', 'high', msg);
        },
      });

      this.recordTokens('planner', plannerResult.totalInputTokens, plannerResult.totalOutputTokens);
      const plan: ExecutionPlan = plannerResult.plan;
      this.state.plan = plan;
      this.appendLog(
        'Planner',
        'high',
        `Planned ${plan.subtasks.length} disjoint worker(s): ${plan.subtasks.map((s) => `${s.id} (${s.role})`).join(', ')}.`
      );

      if (options.planOnly) {
        this.state.phase = 'completed';
        this.emit();
        return this.getState();
      }

      // Create isolated worktrees for workers + dedicated staging worktree
      const wtCtx = await this.worktreeManager.createRunWorktrees(
        options.workspaceRoot,
        runId,
        plan.subtasks.map((s) => s.id)
      );
      this.activeWorktreeCtx = wtCtx;
      this.state.baseBranch = wtCtx.baseBranch;
      this.state.stagingBranch = wtCtx.stagingBranch;

      this.state.workers = plan.subtasks.map((subtask, idx) => ({
        workerId: subtask.id,
        role: subtask.role,
        branch: wtCtx.workers[idx].branch,
        worktreePath: wtCtx.workers[idx].worktreePath,
        ownedPaths: subtask.ownedPaths,
        status: 'idle',
        summary: '',
        toolCalls: 0,
      }));
      this.emit();

      let feedbackByWorker: Record<string, string> = {};
      const testTimeoutMs = options.settings.testTimeoutSeconds * 1000;

      for (let iteration = 1; iteration <= options.settings.maxIterations; iteration++) {
        if (abortController.signal.aborted) {
          throw new Error('Cancelled by user.');
        }

        this.state.iteration = iteration;
        this.state.phase = 'workers_running';
        this.emit();

        // On iteration 1 run all workers; on subsequent iterations run workers with feedback (or all if feedback map is empty)
        const hasTargetedFeedback =
          iteration > 1 && Object.keys(feedbackByWorker).length > 0;

        this.appendLog(
          'Fleet',
          'low',
          `Iteration ${iteration}/${options.settings.maxIterations}: launching parallel worker(s)...`
        );

        const workerPromises = plan.subtasks.map(async (subtask, idx) => {
          const wt = wtCtx.workers[idx];
          if (hasTargetedFeedback && !feedbackByWorker[subtask.id]) {
            return;
          }

          this.state.workers[idx] = {
            ...this.state.workers[idx],
            status: 'running',
            lastTool: undefined,
            error: undefined,
          };
          this.emit();

          const res = await runWorkerAgent({
            lmClient: this.lmClient,
            plan,
            subtask,
            branch: wt.branch,
            worktreePath: wt.worktreePath,
            iteration,
            evaluatorFeedback: feedbackByWorker[subtask.id],
            testTimeoutMs,
            modelId: options.settings.workerModelId || undefined,
            signal: abortController.signal,
            onToolCall: (workerId, toolName) => {
              const target = this.state.workers.find((w) => w.workerId === workerId);
              if (target) {
                target.toolCalls += 1;
                target.lastTool = toolName;
                this.emit();
              }
            },
          });

          if (res.response) {
            this.recordTokens('worker', res.response.inputTokens, res.response.outputTokens);
          }

          this.state.workers[idx] = res.report;
          this.appendLog(
            subtask.id,
            'low',
            res.report.status === 'failed'
              ? `Failed: ${res.report.error}`
              : `Finished (${res.report.status}, ${res.report.toolCalls} tool calls).`
          );
        });

        await Promise.all(workerPromises);

        // Deterministic Merge & Test Gate (0 LLM tokens)
        this.state.phase = 'merge_gate';
        this.appendLog(
          'MergeGate',
          'deterministic',
          `Merging worker branches into ${wtCtx.stagingBranch} and running \`${plan.testCommand}\`...`
        );

        const gateResult = await executeMergeGate({
          ctx: wtCtx,
          worktreeManager: this.worktreeManager,
          iteration,
          testCommand: plan.testCommand,
          testTimeoutMs,
        });

        this.state.lastGateResult = gateResult;
        this.state.changedFiles = gateResult.changedFiles;
        this.appendLog('MergeGate', 'deterministic', gateResult.summary);

        // Fast-path if tests passed and user opted out of pass-review
        if (gateResult.succeeded && !options.settings.reviewOnPass) {
          this.state.lastVerdict = {
            approved: true,
            score: 1.0,
            summary: 'Approved (tests passed; Evaluator pass-review disabled in settings).',
            issues: [],
            feedbackByWorker: {},
          };
          this.state.roundHistory.push({
            iteration,
            gateSucceeded: true,
            gateSummary: gateResult.summary,
            evalApproved: true,
            evalScore: 1.0,
            evalSummary: this.state.lastVerdict.summary,
          });
          await this.worktreeManager.cleanupWorkers(wtCtx);
          this.state.phase = 'awaiting_review';
          this.appendLog('Fleet', 'deterministic', 'Staged changes ready for diff review.');
          return this.getState();
        }

        // High-Capability Evaluator (Always-on: diagnoses failures OR reviews passing diff)
        this.state.phase = 'evaluating';
        this.appendLog(
          'Evaluator',
          'high',
          gateResult.succeeded
            ? 'Reviewing staged diff & test quality against acceptance criteria...'
            : 'Diagnosing merge/test failure and preparing targeted worker feedback...'
        );

        const evalResult = await runEvaluatorAgent({
          lmClient: this.lmClient,
          userPrompt: options.prompt,
          plan,
          workers: this.state.workers,
          gateResult,
          roundHistory: this.state.roundHistory,
          modelId: options.settings.evaluatorModelId || undefined,
          signal: abortController.signal,
        });

        this.recordTokens(
          'evaluator',
          evalResult.response.inputTokens,
          evalResult.response.outputTokens
        );
        this.state.lastVerdict = evalResult.verdict;
        this.state.roundHistory.push({
          iteration,
          gateSucceeded: gateResult.succeeded,
          gateSummary: gateResult.summary,
          evalApproved: evalResult.verdict.approved,
          evalScore: evalResult.verdict.score,
          evalSummary: evalResult.verdict.summary,
        });

        this.appendLog(
          'Evaluator',
          'high',
          `${evalResult.verdict.approved ? 'APPROVED' : 'CHANGES REQUESTED'} (score ${evalResult.verdict.score.toFixed(2)}): ${evalResult.verdict.summary}`
        );

        if (evalResult.verdict.approved) {
          await this.worktreeManager.cleanupWorkers(wtCtx);
          this.state.phase = 'awaiting_review';
          this.emit();
          return this.getState();
        }

        feedbackByWorker = evalResult.verdict.feedbackByWorker;
      }

      // Max iterations exhausted without approval
      await this.worktreeManager.cleanupAll(wtCtx);
      this.activeWorktreeCtx = null;
      this.state.stagingBranch = null;
      this.state.phase = 'halted';
      this.appendLog(
        'Fleet',
        'deterministic',
        `Halted after ${options.settings.maxIterations} iteration(s) without Evaluator approval. Your workspace was left untouched.`
      );
      return this.getState();
    } catch (err) {
      if (this.activeWorktreeCtx) {
        await this.worktreeManager.cleanupAll(this.activeWorktreeCtx).catch(() => undefined);
        this.activeWorktreeCtx = null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (abortController.signal.aborted) {
        this.state.phase = 'cancelled';
        this.appendLog('Fleet', 'deterministic', 'Run cancelled by user. Worktrees cleaned up.');
      } else {
        this.state.phase = 'error';
        this.state.errorMessage = msg;
        this.externalLog?.('Fleet', `Run failed: ${msg}`, err);
        this.appendLog('Fleet', 'deterministic', `Error: ${msg}`);
      }
      return this.getState();
    } finally {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
