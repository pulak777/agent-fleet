import * as path from 'node:path';
import type {
  EvalVerdict,
  ExecutionPlan,
  GateResult,
  LmClient,
  LmResponse,
  RoundRecord,
  Subtask,
  WorkerDiffSummary,
  WorkerEvalVerdict,
  WorkerRunReport,
} from '../types';
import { parseWorkerEvalVerdict } from './jsonParser';
import { buildWorkerEvaluatorSystemPrompt, buildWorkerEvaluatorUserPrompt } from './prompts';

export interface EvaluatorRunOptions {
  lmClient: LmClient;
  userPrompt: string;
  plan: ExecutionPlan;
  workers: WorkerRunReport[];
  gateResult: GateResult;
  roundHistory: RoundRecord[];
  /** Previously approved worker verdicts that may be carried forward (0 LLM tokens) when unchanged. */
  priorApprovedVerdicts?: Record<string, WorkerEvalVerdict>;
  /** Set of workerIds that actually executed during the current iteration. */
  executedWorkerIds?: Set<string>;
  modelId?: string;
  signal?: AbortSignal;
}

export interface EvaluatorRunResult {
  verdict: EvalVerdict;
  response: LmResponse;
}

function isWorkerImplicatedInFailure(
  worker: WorkerRunReport,
  workerDiff: WorkerDiffSummary | undefined,
  failureLog: string
): boolean {
  if (!failureLog) {
    return false;
  }
  const lowerLog = failureLog.toLowerCase();
  if (lowerLog.includes(worker.workerId.toLowerCase())) {
    return true;
  }
  const candidatePaths = [
    ...worker.ownedPaths,
    ...(workerDiff?.changedFiles.map((f) => f.path) ?? []),
  ];
  for (const p of candidatePaths) {
    const norm = p.replace(/\\/g, '/').toLowerCase();
    const base = path.basename(norm);
    if ((norm && lowerLog.includes(norm)) || (base && base.length > 3 && lowerLog.includes(base))) {
      return true;
    }
  }
  return false;
}

/**
 * High-Capability Per-Worker Evaluator.
 * Evaluates each worker's isolated output individually (in parallel), carries forward
 * previously approved unchanged workers with 0 LLM tokens, short-circuits crashed/conflicted
 * workers deterministically, and produces selective `feedbackByWorker` ONLY for rejected workers.
 */
export async function runEvaluatorAgent(options: EvaluatorRunOptions): Promise<EvaluatorRunResult> {
  const subtaskById = new Map<string, Subtask>(options.plan.subtasks.map((s) => [s.id, s]));
  const systemPrompt = buildWorkerEvaluatorSystemPrompt();

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let modelId = '';
  let modelName = '';
  const rawTexts: string[] = [];

  const workerVerdicts: WorkerEvalVerdict[] = await Promise.all(
    options.workers.map(async (worker): Promise<WorkerEvalVerdict> => {
      const subtask: Subtask = subtaskById.get(worker.workerId) ?? {
        id: worker.workerId,
        role: worker.role,
        ownedPaths: worker.ownedPaths,
        instructions: worker.summary || 'Complete assigned subtask.',
      };
      const workerDiff = options.gateResult.workerDiffs?.[worker.workerId];
      const changedFiles = workerDiff?.changedFiles ?? [];
      const priorApproved = options.priorApprovedVerdicts?.[worker.workerId];
      const executedThisRound =
        !options.executedWorkerIds || options.executedWorkerIds.has(worker.workerId);

      // 1. Carry-forward fast-path (0 LLM tokens) for previously approved & untouched workers
      if (priorApproved && !executedThisRound) {
        const implicated =
          !options.gateResult.succeeded &&
          isWorkerImplicatedInFailure(worker, workerDiff, options.gateResult.failureLog);
        if (!implicated) {
          return {
            ...priorApproved,
            changedFiles: changedFiles.length > 0 ? changedFiles : priorApproved.changedFiles,
            carriedForward: true,
          };
        }
      }

      // 2. Deterministic 0-token rejection for crashed workers or explicit Git merge conflicts
      if (worker.status === 'failed') {
        const errDetail = worker.error || 'Worker execution failed.';
        return {
          workerId: worker.workerId,
          role: worker.role,
          approved: false,
          score: 0,
          summary: `Worker failed before completing subtask: ${errDetail}`,
          issues: [`Execution error: ${errDetail}`],
          feedback: `Your previous run failed with: ${errDetail}. Complete your subtask cleanly inside [${worker.ownedPaths.join(', ')}] and call commit_worktree.`,
          changedFiles,
        };
      }

      if (workerDiff?.mergeConflict) {
        return {
          workerId: worker.workerId,
          role: worker.role,
          approved: false,
          score: 0,
          summary: `Git merge conflict occurred when integrating ${worker.workerId}.`,
          issues: [`Merge conflict on branch ${worker.branch}`],
          feedback: `Your branch caused a Git merge conflict. Restrict edits strictly to your ownedPaths [${worker.ownedPaths.join(', ')}] and resolve the conflict:\n${workerDiff.mergeConflict.slice(0, 1200)}`,
          changedFiles,
          needsReplan: true,
        };
      }

      if (changedFiles.length === 0 && options.gateResult.changedFiles.length === 0) {
        return {
          workerId: worker.workerId,
          role: worker.role,
          approved: false,
          score: 0,
          summary: `Worker committed 0 file changes.`,
          issues: ['No files were created or modified on this worker branch.'],
          feedback: `You did not commit any changes. Implement your assigned subtask inside [${worker.ownedPaths.join(', ')}] and call commit_worktree before finishing.`,
          changedFiles,
        };
      }

      // 3. Individual High-Capability LLM Evaluation scoped strictly to this worker's output
      const response = await options.lmClient.sendRequest({
        role: 'evaluator',
        tier: 'high',
        modelId: options.modelId,
        systemPrompt,
        userPrompt: buildWorkerEvaluatorUserPrompt({
          userPrompt: options.userPrompt,
          plan: options.plan,
          subtask,
          worker,
          workerDiff,
          gateResult: options.gateResult,
          roundHistory: options.roundHistory,
        }),
        maxToolRounds: 0,
        signal: options.signal,
      });

      totalInputTokens += response.inputTokens;
      totalOutputTokens += response.outputTokens;
      if (!modelId) {
        modelId = response.modelId;
        modelName = response.modelName;
      }
      rawTexts.push(`[${worker.workerId}]\n${response.text}`);

      try {
        return parseWorkerEvalVerdict(response.text, {
          workerId: worker.workerId,
          role: worker.role,
          changedFiles,
        });
      } catch (err) {
        return {
          workerId: worker.workerId,
          role: worker.role,
          approved: false,
          score: 0,
          summary: `Evaluator response for ${worker.workerId} could not be parsed as JSON (${err instanceof Error ? err.message : String(err)}).`,
          issues: [response.text.slice(0, 400)],
          feedback: response.text.slice(0, 1200) || 'Re-check your subtask and fix remaining issues.',
          changedFiles,
        };
      }
    })
  );

  // Safety invariant: if Merge/Test Gate failed yet every individual evaluator marked its worker approved,
  // reject the executed/implicated workers with the gate failure log so a red build is never approved or stalled.
  if (!options.gateResult.succeeded && workerVerdicts.every((v) => v.approved)) {
    for (const v of workerVerdicts) {
      const executed = !options.executedWorkerIds || options.executedWorkerIds.has(v.workerId);
      if (executed || workerVerdicts.length === 1) {
        v.approved = false;
        v.score = Math.min(v.score, 0.45);
        v.issues.push(`Integration gate failed: ${options.gateResult.summary}`);
        v.feedback =
          v.feedback ||
          `Integration gate failed (${options.gateResult.summary}). Fix any issues in your owned files:\n${options.gateResult.failureLog.slice(-1500)}`;
      }
    }
  }

  const approvedWorkers = workerVerdicts.filter((v) => v.approved);
  const rejectedWorkers = workerVerdicts.filter((v) => !v.approved);
  const overallApproved =
    options.gateResult.succeeded && workerVerdicts.length > 0 && rejectedWorkers.length === 0;

  const avgScore =
    workerVerdicts.length > 0
      ? Number(
          (
            workerVerdicts.reduce((acc, v) => acc + v.score, 0) / workerVerdicts.length
          ).toFixed(2)
        )
      : 0;

  const issues: string[] = [];
  const feedbackByWorker: Record<string, string> = {};
  for (const v of workerVerdicts) {
    for (const issue of v.issues) {
      issues.push(`[${v.workerId}] ${issue}`);
    }
    if (!v.approved) {
      feedbackByWorker[v.workerId] = v.feedback || v.summary;
    }
  }

  const summary = overallApproved
    ? workerVerdicts.length === 1
      ? workerVerdicts[0].summary
      : `All ${workerVerdicts.length} workers approved (avg score ${avgScore.toFixed(2)}): ${workerVerdicts.map((v) => `${v.workerId} ${v.score.toFixed(2)}`).join(', ')}.`
    : `${approvedWorkers.length}/${workerVerdicts.length} worker(s) approved; failed worker(s) [${rejectedWorkers.map((v) => v.workerId).join(', ')}] — sending evaluation output to Planner for next plan version.`;

  const needsReplan =
    !overallApproved && workerVerdicts.some((v) => !v.approved && Boolean(v.needsReplan));

  const verdict: EvalVerdict = {
    approved: overallApproved,
    score: avgScore,
    summary,
    issues,
    feedbackByWorker,
    workerVerdicts,
    needsReplan,
  };

  return {
    verdict,
    response: {
      text: rawTexts.join('\n\n'),
      modelId: modelId || 'evaluator',
      modelName: modelName || 'Evaluator',
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      toolCallsExecuted: 0,
    },
  };
}
