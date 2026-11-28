import { isPathOwnedByWorker } from '../tools/pathGuard';
import type { ChangedFileSummary, GateResult, Subtask, WorkerDiffSummary } from '../types';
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
  ctx: RunWorktreeContext,
  subtasks: Subtask[],
  allIterationFiles: ChangedFileSummary[]
): Promise<Record<string, WorkerDiffSummary>> {
  const result: Record<string, WorkerDiffSummary> = {};
  const diffBase = ctx.iterationBaseCommit || ctx.baseCommit;
  const subtaskById = new Map(subtasks.map((s) => [s.id, s]));

  await Promise.all(
    ctx.workers.map(async (worker) => {
      const ownedPaths = subtaskById.get(worker.workerId)?.ownedPaths ?? [];
      const workerFiles =
        ownedPaths.length > 0
          ? allIterationFiles.filter((f) => isPathOwnedByWorker(f.path, ownedPaths))
          : allIterationFiles;

      if (workerFiles.length === 0) {
        result[worker.workerId] = {
          workerId: worker.workerId,
          diff: '',
          changedFiles: [],
        };
        return;
      }

      const diffRes = await runGit(ctx.stagingWorktreePath, [
        'diff',
        `${diffBase}..HEAD`,
        '--',
        ...workerFiles.map((f) => f.path),
      ]);

      result[worker.workerId] = {
        workerId: worker.workerId,
        diff: diffRes.stdout.slice(0, 16_000),
        changedFiles: workerFiles,
      };
    })
  );

  return result;
}

/**
 * Deterministic zero-LLM-token verification & integration test gate.
 * Runs inside the unified session worktree so the user's active VS Code workspace
 * is never switched or mutated during refinement rounds, while preserving a clean
 * linear Git commit history without merge-commit noise.
 */
export async function executeMergeGate(options: {
  ctx: RunWorktreeContext;
  worktreeManager: WorktreeManager;
  iteration: number;
  testCommand: string;
  testTimeoutMs: number;
  subtasks?: Subtask[];
  failedWorkers?: Array<{ workerId: string; error?: string }>;
}): Promise<GateResult> {
  const {
    ctx,
    iteration,
    testCommand,
    testTimeoutMs,
    subtasks = [],
    failedWorkers = [],
  } = options;

  const diffBase = ctx.iterationBaseCommit || ctx.baseCommit;

  // Collect staged diff, total changed files (from baseCommit), and current-run files (from diffBase)
  const [diffRes, nameStatusRes, iterNameStatusRes] = await Promise.all([
    runGit(ctx.stagingWorktreePath, ['diff', `${ctx.baseCommit}..HEAD`]),
    runGit(ctx.stagingWorktreePath, ['diff', '--name-status', `${ctx.baseCommit}..HEAD`]),
    diffBase === ctx.baseCommit
      ? Promise.resolve(null)
      : runGit(ctx.stagingWorktreePath, ['diff', '--name-status', `${diffBase}..HEAD`]),
  ]);

  const stagedDiff = diffRes.stdout.slice(0, 40_000);
  const changedFiles = parseNameStatus(nameStatusRes.stdout);
  const iterationFiles = iterNameStatusRes
    ? parseNameStatus(iterNameStatusRes.stdout)
    : changedFiles;

  const workerDiffs = await collectWorkerDiffs(ctx, subtasks, iterationFiles);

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
        'No files were created or modified by any worker. Workers must write their changes and call commit_worktree.',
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
      summary: `[Gate] All ${ctx.workers.length} worker(s) committed cleanly on iteration ${iteration} (no test command configured for this task).`,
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
    summary: `[Gate] All ${ctx.workers.length} worker(s) committed and \`${trimmedCmd}\` passed on iteration ${iteration}.`,
    failureLog: '',
    stagingBranch: ctx.stagingBranch,
    baseBranch: ctx.baseBranch,
    stagedDiff,
    changedFiles,
    workerDiffs,
  };
}
