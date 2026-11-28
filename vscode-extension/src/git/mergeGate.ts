import type { ChangedFileSummary, GateResult, WorkerDiffSummary } from '../types';
import { runGit, runShellCommand } from './gitRunner';
import type { RunWorktreeContext, WorktreeManager } from './worktreeManager';

export function parseNameStatus(output: string): ChangedFileSummary[] {
  const files: ChangedFileSummary[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split(/\t+/);
    if (parts.length >= 2) {
      const status = parts[0].charAt(0);
      const filePath = parts[parts.length - 1];
      files.push({ status, path: filePath });
    }
  }
  return files;
}

async function collectWorkerDiffs(
  ctx: RunWorktreeContext
): Promise<Record<string, WorkerDiffSummary>> {
  const result: Record<string, WorkerDiffSummary> = {};
  const diffBase = ctx.iterationBaseCommit || ctx.baseCommit;
  for (const worker of ctx.workers) {
    const [diffRes, statusRes] = await Promise.all([
      runGit(ctx.repoDir, ['diff', `${diffBase}..${worker.branch}`]),
      runGit(ctx.repoDir, ['diff', '--name-status', `${diffBase}..${worker.branch}`]),
    ]);
    result[worker.workerId] = {
      workerId: worker.workerId,
      diff: diffRes.stdout.slice(0, 16_000),
      changedFiles: parseNameStatus(statusRes.stdout),
    };
  }
  return result;
}

/**
 * Deterministic zero-LLM-token merge & integration test gate.
 * Runs inside the dedicated staging worktree so the user's active VS Code workspace
 * is never switched or mutated during refinement rounds.
 */
export async function executeMergeGate(options: {
  ctx: RunWorktreeContext;
  worktreeManager: WorktreeManager;
  iteration: number;
  testCommand: string;
  testTimeoutMs: number;
  failedWorkers?: Array<{ workerId: string; error?: string }>;
}): Promise<GateResult> {
  const { ctx, worktreeManager, iteration, testCommand, testTimeoutMs, failedWorkers = [] } = options;

  const workerDiffs = await collectWorkerDiffs(ctx);

  try {
    await worktreeManager.resetStagingWorktree(ctx);
  } catch (err) {
    return {
      iteration,
      succeeded: false,
      summary: `[Gate] Failed to reset staging worktree (iter ${iteration}).`,
      failureLog: `Iteration ${iteration} staging reset failed:\n${err instanceof Error ? err.message : String(err)}`,
      stagingBranch: ctx.stagingBranch,
      baseBranch: ctx.baseBranch,
      stagedDiff: '',
      changedFiles: [],
      workerDiffs,
    };
  }

  // Merge all worker branches into the staging worktree
  for (const worker of ctx.workers) {
    const mergeRes = await runGit(ctx.stagingWorktreePath, [
      'merge',
      '--no-ff',
      worker.branch,
      '-m',
      `merge ${worker.branch}`,
    ]);
    if (mergeRes.returncode !== 0) {
      const conflictDiff = (await runGit(ctx.stagingWorktreePath, ['diff'])).stdout.slice(-2500);
      if (workerDiffs[worker.workerId]) {
        workerDiffs[worker.workerId].mergeConflict = conflictDiff;
      }
      await worktreeManager.resetStagingWorktree(ctx).catch(() => undefined);
      return {
        iteration,
        succeeded: false,
        summary: `[Gate] Merge conflict on ${worker.workerId} (${worker.branch}) (iter ${iteration}).`,
        failureLog:
          `Iteration ${iteration} Git merge conflict on ${worker.workerId} (${worker.branch}):\n` +
          `${mergeRes.stdout}\n${mergeRes.stderr}\nDiff:\n${conflictDiff}`,
        stagingBranch: ctx.stagingBranch,
        baseBranch: ctx.baseBranch,
        stagedDiff: '',
        changedFiles: [],
        workerDiffs,
      };
    }
  }

  // Collect staged diff and changed file list before running tests
  const diffRes = await runGit(ctx.stagingWorktreePath, ['diff', `${ctx.baseCommit}..HEAD`]);
  const nameStatusRes = await runGit(ctx.stagingWorktreePath, [
    'diff',
    '--name-status',
    `${ctx.baseCommit}..HEAD`,
  ]);
  const stagedDiff = diffRes.stdout.slice(0, 40_000);
  const changedFiles = parseNameStatus(nameStatusRes.stdout);

  if (failedWorkers.length > 0 && changedFiles.length === 0) {
    const details = failedWorkers
      .map((w) => `- ${w.workerId}: ${w.error || 'worker failed'}`)
      .join('\n');
    return {
      iteration,
      succeeded: false,
      summary: `[Gate] ${failedWorkers.length} worker(s) failed and produced 0 committed file changes (iter ${iteration}).`,
      failureLog: `Worker execution failed before committing changes:\n${details}`,
      stagingBranch: ctx.stagingBranch,
      baseBranch: ctx.baseBranch,
      stagedDiff,
      changedFiles,
      workerDiffs,
    };
  }

  if (failedWorkers.length > 0) {
    const details = failedWorkers
      .map((w) => `- ${w.workerId}: ${w.error || 'worker failed'}`)
      .join('\n');
    return {
      iteration,
      succeeded: false,
      summary: `[Gate] ${failedWorkers.length} worker(s) failed during execution (iter ${iteration}).`,
      failureLog: `One or more workers failed before completing their assigned subtask:\n${details}`,
      stagingBranch: ctx.stagingBranch,
      baseBranch: ctx.baseBranch,
      stagedDiff,
      changedFiles,
      workerDiffs,
    };
  }

  if (changedFiles.length === 0) {
    return {
      iteration,
      succeeded: false,
      summary: `[Gate] Workers produced 0 committed file changes (iter ${iteration}).`,
      failureLog:
        'No files were created or modified by any worker branch. Workers must write their changes and call commit_worktree.',
      stagingBranch: ctx.stagingBranch,
      baseBranch: ctx.baseBranch,
      stagedDiff,
      changedFiles,
      workerDiffs,
    };
  }

  const trimmedCmd = testCommand.trim();
  if (!trimmedCmd) {
    return {
      iteration,
      succeeded: true,
      summary: `[Gate] All ${ctx.workers.length} worker branch(es) merged cleanly on iteration ${iteration} (no test command configured for this task).`,
      failureLog: '',
      stagingBranch: ctx.stagingBranch,
      baseBranch: ctx.baseBranch,
      stagedDiff,
      changedFiles,
      workerDiffs,
    };
  }

  // Run unified integration test command in the staging worktree
  const testRes = await runShellCommand(trimmedCmd, ctx.stagingWorktreePath, testTimeoutMs);
  if (testRes.status !== 'passed') {
    const label =
      testRes.status === 'timeout'
        ? `timed out after ${Math.round(testTimeoutMs / 1000)}s`
        : `failed (exit ${testRes.returncode})`;
    return {
      iteration,
      succeeded: false,
      summary: `[Gate] Integration tests ${label} (iter ${iteration}).`,
      failureLog:
        `Iteration ${iteration} \`${trimmedCmd}\` ${label}:\n` +
        `STDOUT:\n${testRes.stdout}\nSTDERR:\n${testRes.stderr}`,
      stagingBranch: ctx.stagingBranch,
      baseBranch: ctx.baseBranch,
      stagedDiff,
      changedFiles,
      workerDiffs,
    };
  }

  return {
    iteration,
    succeeded: true,
    summary: `[Gate] All ${ctx.workers.length} worker branch(es) merged and \`${trimmedCmd}\` passed on iteration ${iteration}.`,
    failureLog: '',
    stagingBranch: ctx.stagingBranch,
    baseBranch: ctx.baseBranch,
    stagedDiff,
    changedFiles,
    workerDiffs,
  };
}
