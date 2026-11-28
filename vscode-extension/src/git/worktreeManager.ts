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

const worktreeLocks = new Map<string, Promise<void>>();

/**
 * Serializes Git index/commit operations inside a shared unified worktree so parallel
 * workers with disjoint `ownedPaths` never collide on `.git/index.lock` and produce
 * clean linear commits.
 */
export async function withWorktreeCommitLock<T>(
  worktreeDir: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = path.resolve(worktreeDir);
  const prev = worktreeLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  worktreeLocks.set(key, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (worktreeLocks.get(key) === chained) {
      worktreeLocks.delete(key);
    }
  }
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

const LINKABLE_DEP_DIRS = ['node_modules', '.venv', 'venv'] as const;
const MONOREPO_CONTAINERS = new Set(['packages', 'apps', 'services', 'crates']);
const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.github',
  '.vscode',
  '.idea',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  'target',
]);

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

  /**
   * Symlinks untracked local dependency/environment directories (`node_modules`, `.venv`, `venv`)
   * from the main repository into the isolated Git worktree (root, immediate subprojects, and
   * monorepo containers) so worker `run_tests` and `commit_worktree` compile checks have full
   * access to installed toolchains (`vitest`, `tsc`, `pytest`, etc.) without reinstalling.
   */
  private async linkRepoDependencies(repoDir: string, worktreePath: string): Promise<void> {
    const resolvedRepo = path.resolve(repoDir);
    const resolvedWt = path.resolve(worktreePath);
    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';

    const tryLinkInRelDir = async (relSubdir: string): Promise<void> => {
      const repoSub = relSubdir ? path.join(resolvedRepo, relSubdir) : resolvedRepo;
      const wtSub = relSubdir ? path.join(resolvedWt, relSubdir) : resolvedWt;

      const wtSubStat = await fs.stat(wtSub).catch(() => null);
      if (!wtSubStat || !wtSubStat.isDirectory()) {
        return;
      }

      for (const depName of LINKABLE_DEP_DIRS) {
        const srcDep = path.join(repoSub, depName);
        const dstDep = path.join(wtSub, depName);
        const srcStat = await fs.stat(srcDep).catch(() => null);
        if (!srcStat || !srcStat.isDirectory()) {
          continue;
        }
        const dstExisting = await fs.lstat(dstDep).catch(() => null);
        if (dstExisting) {
          continue;
        }
        await fs.symlink(srcDep, dstDep, symlinkType).catch(() => undefined);
      }
    };

    await tryLinkInRelDir('');

    const topEntries = await fs.readdir(resolvedRepo, { withFileTypes: true }).catch(() => []);
    for (const entry of topEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name)) {
        continue;
      }
      await tryLinkInRelDir(entry.name);

      if (MONOREPO_CONTAINERS.has(entry.name)) {
        const containerFull = path.join(resolvedRepo, entry.name);
        const nestedEntries = await fs
          .readdir(containerFull, { withFileTypes: true })
          .catch(() => []);
        for (const nested of nestedEntries) {
          if (!nested.isDirectory() || nested.name.startsWith('.')) {
            continue;
          }
          await tryLinkInRelDir(path.join(entry.name, nested.name));
        }
      }
    }
  }

  /**
   * Unlinks any dependency directory symlinks inside a worktree prior to removal so symlink targets
   * in the main repository are never touched on any platform.
   */
  private async unlinkWorktreeDependencySymlinks(worktreePath: string): Promise<void> {
    const resolvedWt = path.resolve(worktreePath);
    const unlinkInDir = async (dir: string): Promise<void> => {
      for (const depName of LINKABLE_DEP_DIRS) {
        const candidate = path.join(dir, depName);
        const st = await fs.lstat(candidate).catch(() => null);
        if (st?.isSymbolicLink()) {
          await fs.unlink(candidate).catch(() => undefined);
        }
      }
    };

    await unlinkInDir(resolvedWt);
    const topEntries = await fs.readdir(resolvedWt, { withFileTypes: true }).catch(() => []);
    for (const entry of topEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name)) {
        continue;
      }
      const subDir = path.join(resolvedWt, entry.name);
      await unlinkInDir(subDir);
      if (MONOREPO_CONTAINERS.has(entry.name)) {
        const nestedEntries = await fs.readdir(subDir, { withFileTypes: true }).catch(() => []);
        for (const nested of nestedEntries) {
          if (nested.isDirectory() && !nested.name.startsWith('.')) {
            await unlinkInDir(path.join(subDir, nested.name));
          }
        }
      }
    }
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
    await this.linkRepoDependencies(resolvedRepo, stagingWorktreePath);

    // Unified single worktree: all parallel workers share the session's staging worktree & branch
    // with strictly disjoint ownedPaths and serialized commits for clean linear Git history.
    const workers: WorkerWorktreeHandle[] = workerIds.map((workerId) => ({
      workerId,
      branch: stagingBranch,
      worktreePath: stagingWorktreePath,
    }));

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
   * Reuses an existing session's unified staging worktree for post-evaluation refinement rounds
   * while recording `iterationBaseCommit` at the current staging HEAD and preserving `baseCommit`
   * for total session diff calculation.
   */
  async createRefinementWorktrees(
    persisted: PersistedWorktreeInfo,
    _newRunId: string,
    workerIds: string[]
  ): Promise<RunWorktreeContext> {
    await this.linkRepoDependencies(persisted.repoDir, persisted.stagingWorktreePath);
    const stagingHead = await getHeadCommit(persisted.stagingWorktreePath);
    const workers: WorkerWorktreeHandle[] = workerIds.map((workerId) => ({
      workerId,
      branch: persisted.stagingBranch,
      worktreePath: persisted.stagingWorktreePath,
    }));

    return {
      ...persisted,
      iterationBaseCommit: stagingHead,
      workers,
    };
  }

  /**
   * Updates worker handles when mid-loop plan refinement changes the worker set
   * while keeping the single unified session worktree intact.
   */
  async replaceWorkerWorktrees(
    ctx: RunWorktreeContext,
    _newRunId: string,
    workerIds: string[]
  ): Promise<RunWorktreeContext> {
    const workers: WorkerWorktreeHandle[] = workerIds.map((workerId) => ({
      workerId,
      branch: ctx.stagingBranch,
      worktreePath: ctx.stagingWorktreePath,
    }));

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
    await this.linkRepoDependencies(ctx.repoDir, ctx.stagingWorktreePath);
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

    const status = await runGit(info.stagingWorktreePath, ['status', '--porcelain', '--', normPath]);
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
   * Removes any separate worker worktrees & branches (no-op in unified single-worktree mode,
   * where all workers share the session's staging worktree).
   */
  async cleanupWorkers(ctx: RunWorktreeContext): Promise<void> {
    const stagingPathResolved = path.resolve(ctx.stagingWorktreePath);
    const workerParents = new Set<string>();
    let removedAny = false;
    for (const w of ctx.workers) {
      if (path.resolve(w.worktreePath) === stagingPathResolved || w.branch === ctx.stagingBranch) {
        continue;
      }
      removedAny = true;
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
    if (removedAny) {
      await runGit(ctx.repoDir, ['worktree', 'prune']);
    }
  }

  /**
   * Removes a session's persisted staging worktree and branch.
   */
  async cleanupStaging(info: PersistedWorktreeInfo): Promise<void> {
    await this.unlinkWorktreeDependencySymlinks(info.stagingWorktreePath).catch(() => undefined);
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
