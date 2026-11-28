import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { branchExists, detectBaseBranch, getHeadCommit, runGit } from './gitRunner';

export interface WorkerWorktreeHandle {
  workerId: string;
  branch: string;
  worktreePath: string;
}

export interface RunWorktreeContext {
  runId: string;
  repoDir: string;
  baseBranch: string;
  baseCommit: string;
  runRootDir: string;
  stagingBranch: string;
  stagingWorktreePath: string;
  workers: WorkerWorktreeHandle[];
}

/**
 * Manages ephemeral per-worker and staging Git worktrees outside the user's repository
 * so VS Code's Explorer, Source Control, and active working tree stay untouched during runs.
 */
export class WorktreeManager {
  constructor(private readonly storageRootDir: string) {}

  private getRepoHash(repoDir: string): string {
    return crypto.createHash('sha256').update(path.resolve(repoDir)).digest('hex').slice(0, 12);
  }

  async createRunWorktrees(
    repoDir: string,
    runId: string,
    workerIds: string[],
    baseBranchOverride?: string
  ): Promise<RunWorktreeContext> {
    const resolvedRepo = path.resolve(repoDir);
    const baseBranch = await detectBaseBranch(resolvedRepo, baseBranchOverride);
    const baseCommit = await getHeadCommit(resolvedRepo);
    const repoHash = this.getRepoHash(resolvedRepo);
    const runRootDir = path.join(this.storageRootDir, 'worktrees', repoHash, runId);

    await fs.mkdir(runRootDir, { recursive: true });

    const stagingBranch = `agent/fleet-staging-${runId}`;
    const stagingWorktreePath = path.join(runRootDir, '_staging');

    await this.addWorktree(resolvedRepo, stagingWorktreePath, stagingBranch, baseCommit);

    const workers: WorkerWorktreeHandle[] = [];
    for (const workerId of workerIds) {
      const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, '-');
      const branch = `agent/fleet-${runId}-${safeId}`;
      const worktreePath = path.join(runRootDir, safeId);
      await this.addWorktree(resolvedRepo, worktreePath, branch, baseCommit);
      workers.push({ workerId, branch, worktreePath });
    }

    return {
      runId,
      repoDir: resolvedRepo,
      baseBranch,
      baseCommit,
      runRootDir,
      stagingBranch,
      stagingWorktreePath,
      workers,
    };
  }

  private async addWorktree(
    repoDir: string,
    worktreePath: string,
    branch: string,
    startPoint: string
  ): Promise<void> {
    if (await branchExists(repoDir, branch)) {
      await runGit(repoDir, ['branch', '-D', branch]);
    }
    await runGit(repoDir, ['worktree', 'add', '-b', branch, worktreePath, startPoint], {
      check: true,
    });
  }

  async resetStagingWorktree(ctx: RunWorktreeContext): Promise<void> {
    // Abort any in-progress merge in staging
    await runGit(ctx.stagingWorktreePath, ['merge', '--abort']);
    await runGit(ctx.stagingWorktreePath, ['reset', '--hard', ctx.baseCommit], { check: true });
    await runGit(ctx.stagingWorktreePath, ['clean', '-fd'], { check: true });
  }

  /**
   * Removes worker worktrees & branches while optionally keeping the staging branch
   * alive for user diff review and merge/apply.
   */
  async cleanupWorkers(ctx: RunWorktreeContext): Promise<void> {
    for (const w of ctx.workers) {
      await runGit(ctx.repoDir, ['worktree', 'remove', '--force', w.worktreePath]);
      await fs.rm(w.worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(ctx.repoDir, ['branch', '-D', w.branch]);
    }
    await runGit(ctx.repoDir, ['worktree', 'prune']);
  }

  /**
   * Removes all worktrees and ephemeral branches (including staging).
   */
  async cleanupAll(ctx: RunWorktreeContext): Promise<void> {
    await this.cleanupWorkers(ctx);
    await runGit(ctx.repoDir, ['worktree', 'remove', '--force', ctx.stagingWorktreePath]);
    await fs.rm(ctx.stagingWorktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runGit(ctx.repoDir, ['branch', '-D', ctx.stagingBranch]);
    await runGit(ctx.repoDir, ['worktree', 'prune']);
    await fs.rm(ctx.runRootDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
