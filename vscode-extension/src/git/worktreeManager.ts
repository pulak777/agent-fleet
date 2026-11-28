import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseNameStatus } from './mergeGate';
import { normalizePosixPath, resolveSafePath } from '../tools/pathGuard';
import type { ChangedFileSummary, PersistedWorktreeInfo } from '../types';
import { branchExists, detectBaseBranch, getHeadCommit, runGit } from './gitRunner';

export interface WorkerWorktreeHandle {
  workerId: string;
  branch: string;
  worktreePath: string;
}

export interface RunWorktreeContext extends PersistedWorktreeInfo {
  /**
   * Commit to reset `_staging` to before merging worker branches on each round.
   * For fresh runs this equals `baseCommit`; for post-evaluation refinement rounds
   * this equals the prior staging branch HEAD while `baseCommit` remains the session's root base.
   */
  iterationBaseCommit: string;
  workers: WorkerWorktreeHandle[];
}

export function toPersistedWorktreeInfo(ctx: RunWorktreeContext): PersistedWorktreeInfo {
  return {
    runId: ctx.runId,
    repoDir: ctx.repoDir,
    baseBranch: ctx.baseBranch,
    baseCommit: ctx.baseCommit,
    runRootDir: ctx.runRootDir,
    stagingBranch: ctx.stagingBranch,
    stagingWorktreePath: ctx.stagingWorktreePath,
  };
}

/**
 * Manages ephemeral per-worker and per-session staging Git worktrees outside the user's repository
 * so VS Code's Explorer, Source Control, and active working tree stay untouched across sessions.
 */
export class WorktreeManager {
  constructor(private readonly storageRootDir: string) {}

  getStorageRootDir(): string {
    return this.storageRootDir;
  }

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
      iterationBaseCommit: baseCommit,
      runRootDir,
      stagingBranch,
      stagingWorktreePath,
      workers,
    };
  }

  /**
   * Creates fresh worker worktrees branched from an existing session's `stagingBranch` HEAD
   * so post-evaluation refinement rounds build on top of the session's integrated changes
   * while preserving `baseCommit` for total session diff calculation.
   */
  async createRefinementWorktrees(
    persisted: PersistedWorktreeInfo,
    newRunId: string,
    workerIds: string[]
  ): Promise<RunWorktreeContext> {
    const stagingHead = await getHeadCommit(persisted.stagingWorktreePath);
    const repoHash = this.getRepoHash(persisted.repoDir);
    const workersRoot = path.join(this.storageRootDir, 'worktrees', repoHash, newRunId);
    await fs.mkdir(workersRoot, { recursive: true });

    const workers: WorkerWorktreeHandle[] = [];
    for (const workerId of workerIds) {
      const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, '-');
      const branch = `agent/fleet-${newRunId}-${safeId}`;
      const worktreePath = path.join(workersRoot, safeId);
      await this.addWorktree(persisted.repoDir, worktreePath, branch, stagingHead);
      workers.push({ workerId, branch, worktreePath });
    }

    return {
      ...persisted,
      iterationBaseCommit: stagingHead,
      workers,
    };
  }

  /**
   * Replaces ephemeral worker worktrees when mid-loop plan refinement changes the worker set
   * (e.g. adding, removing, or renaming workers) while preserving the session's staging worktree.
   */
  async replaceWorkerWorktrees(
    ctx: RunWorktreeContext,
    newRunId: string,
    workerIds: string[]
  ): Promise<RunWorktreeContext> {
    await this.cleanupWorkers(ctx);
    const startPoint = ctx.iterationBaseCommit || ctx.baseCommit;
    const repoHash = this.getRepoHash(ctx.repoDir);
    const workersRoot = path.join(this.storageRootDir, 'worktrees', repoHash, newRunId);
    await fs.mkdir(workersRoot, { recursive: true });

    const workers: WorkerWorktreeHandle[] = [];
    for (const workerId of workerIds) {
      const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, '-');
      const branch = `agent/fleet-${newRunId}-${safeId}`;
      const worktreePath = path.join(workersRoot, safeId);
      await this.addWorktree(ctx.repoDir, worktreePath, branch, startPoint);
      workers.push({ workerId, branch, worktreePath });
    }

    return {
      ...ctx,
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
    const resetTarget = ctx.iterationBaseCommit || ctx.baseCommit;
    await runGit(ctx.stagingWorktreePath, ['merge', '--abort']);
    await runGit(ctx.stagingWorktreePath, ['reset', '--hard', resetTarget], { check: true });
    await runGit(ctx.stagingWorktreePath, ['clean', '-fd'], { check: true });
  }

  /**
   * Discards changes to a single relative file path inside a session's staging worktree,
   * restoring it to `baseCommit` (or deleting it if newly added) and returning the remaining changed files.
   */
  async discardFileInStaging(
    info: PersistedWorktreeInfo,
    relPath: string
  ): Promise<ChangedFileSummary[]> {
    const normPath = normalizePosixPath(relPath);
    // Validate against path traversal / symlink escape / .git access
    resolveSafePath(info.stagingWorktreePath, normPath);

    const inBase = await runGit(info.stagingWorktreePath, [
      'cat-file',
      '-e',
      `${info.baseCommit}:${normPath}`,
    ]);

    if (inBase.returncode === 0) {
      await runGit(info.stagingWorktreePath, ['checkout', info.baseCommit, '--', normPath], {
        check: true,
      });
    } else {
      await runGit(info.stagingWorktreePath, ['rm', '-f', '--', normPath]);
      await fs.rm(path.join(info.stagingWorktreePath, normPath), { force: true }).catch(() => undefined);
    }

    const status = await runGit(info.stagingWorktreePath, ['status', '--porcelain']);
    if (status.stdout.trim().length > 0) {
      await runGit(info.stagingWorktreePath, ['add', '-A', '--', normPath]);
      await runGit(
        info.stagingWorktreePath,
        ['commit', '-m', `chore(fleet): discard changes to ${normPath}`],
        { check: true }
      );
    }

    return this.getStagingChangedFiles(info);
  }

  async getStagingChangedFiles(info: PersistedWorktreeInfo): Promise<ChangedFileSummary[]> {
    const nameStatusRes = await runGit(info.stagingWorktreePath, [
      'diff',
      '--name-status',
      `${info.baseCommit}..HEAD`,
    ]);
    return parseNameStatus(nameStatusRes.stdout);
  }

  /**
   * Promotes a session's ephemeral staging branch to a user-named local branch in the main repository.
   */
  async promoteStagingToBranch(info: PersistedWorktreeInfo, branchName: string): Promise<void> {
    const trimmed = branchName.trim();
    if (!trimmed) {
      throw new Error('Branch name must be non-empty.');
    }
    if (await branchExists(info.repoDir, trimmed)) {
      throw new Error(`Branch "${trimmed}" already exists.`);
    }
    await runGit(info.repoDir, ['branch', trimmed, info.stagingBranch], { check: true });
  }

  /**
   * Removes worker worktrees & branches while keeping the session's staging worktree
   * alive for diff review, file-level discard, refinement, or merge/apply.
   */
  async cleanupWorkers(ctx: RunWorktreeContext): Promise<void> {
    const workerParents = new Set<string>();
    for (const w of ctx.workers) {
      await runGit(ctx.repoDir, ['worktree', 'remove', '--force', w.worktreePath]);
      await fs.rm(w.worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(ctx.repoDir, ['branch', '-D', w.branch]);
      const parent = path.dirname(w.worktreePath);
      if (parent !== ctx.runRootDir) {
        workerParents.add(parent);
      }
    }
    for (const dir of workerParents) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await runGit(ctx.repoDir, ['worktree', 'prune']);
  }

  /**
   * Removes a session's persisted staging worktree and branch.
   */
  async cleanupStaging(info: PersistedWorktreeInfo): Promise<void> {
    await runGit(info.repoDir, ['worktree', 'remove', '--force', info.stagingWorktreePath]);
    await fs.rm(info.stagingWorktreePath, { recursive: true, force: true }).catch(() => undefined);
    await runGit(info.repoDir, ['branch', '-D', info.stagingBranch]);
    await runGit(info.repoDir, ['worktree', 'prune']);
    await fs.rm(info.runRootDir, { recursive: true, force: true }).catch(() => undefined);
  }

  /**
   * Removes all worktrees and ephemeral branches (workers + staging).
   */
  async cleanupAll(ctx: RunWorktreeContext): Promise<void> {
    await this.cleanupWorkers(ctx);
    await this.cleanupStaging(ctx);
  }
}
