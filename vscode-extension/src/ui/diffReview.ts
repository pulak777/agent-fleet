import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FleetOrchestrator } from '../agents/fleetOrchestrator';
import { isWorkingTreeDirty, runGit } from '../git/gitRunner';

export const FLEET_GIT_SCHEME = 'agent-fleet-git';

/**
 * Virtual document provider serving file contents at a specific Git ref (`agent-fleet-git:<path>?ref=<ref>&repo=<repo>`)
 * so VS Code's native side-by-side diff editor can compare base vs staging without mutating the working tree.
 */
export class FleetGitContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    const ref = params.get('ref');
    const repoDir = params.get('repo');
    const relPath = params.get('file');
    if (!ref || !repoDir || !relPath) {
      return '';
    }
    const res = await runGit(repoDir, ['show', `${ref}:${relPath}`]);
    if (res.returncode !== 0) {
      return '';
    }
    return res.stdout;
  }
}

export class DiffReviewController {
  constructor(private readonly orchestrator: FleetOrchestrator) {}

  async openFileDiff(relPath: string): Promise<void> {
    const ctx = this.orchestrator.getActiveWorktreeContext();
    if (!ctx) {
      vscode.window.showWarningMessage('Agent Fleet: No active staged changes to inspect.');
      return;
    }

    const baseUri = vscode.Uri.from({
      scheme: FLEET_GIT_SCHEME,
      path: `/${relPath}`,
      query: new URLSearchParams({
        ref: ctx.baseCommit,
        repo: ctx.repoDir,
        file: relPath,
      }).toString(),
    });

    const stagedUri = vscode.Uri.from({
      scheme: FLEET_GIT_SCHEME,
      path: `/${relPath}`,
      query: new URLSearchParams({
        ref: ctx.stagingBranch,
        repo: ctx.repoDir,
        file: relPath,
      }).toString(),
    });

    const title = `${path.basename(relPath)} (${ctx.baseBranch} ↔ Fleet Staged)`;
    await vscode.commands.executeCommand('vscode.diff', baseUri, stagedUri, title);
  }

  async openAllDiffs(): Promise<void> {
    const state = this.orchestrator.getState();
    if (state.changedFiles.length === 0) {
      vscode.window.showInformationMessage('Agent Fleet: No changed files in staging.');
      return;
    }
    for (const file of state.changedFiles) {
      await this.openFileDiff(file.path);
    }
  }

  async mergeStagingToCurrentBranch(): Promise<boolean> {
    const ctx = this.orchestrator.getActiveWorktreeContext();
    if (!ctx) {
      vscode.window.showWarningMessage('Agent Fleet: No staged changes available to merge.');
      return false;
    }

    const dirty = await isWorkingTreeDirty(ctx.repoDir);
    if (dirty) {
      const choice = await vscode.window.showWarningMessage(
        'Your working tree has uncommitted changes. Merging may conflict. Would you like to apply changes to the working tree instead?',
        'Apply to Working Tree',
        'Cancel'
      );
      if (choice === 'Apply to Working Tree') {
        return this.applyStagingToWorkingTree();
      }
      return false;
    }

    const mergeRes = await runGit(ctx.repoDir, [
      'merge',
      '--no-ff',
      ctx.stagingBranch,
      '-m',
      `feat(agent-fleet): merge run ${ctx.runId}`,
    ]);

    if (mergeRes.returncode !== 0) {
      await runGit(ctx.repoDir, ['merge', '--abort']);
      vscode.window.showErrorMessage(
        `Agent Fleet: Merge failed: ${(mergeRes.stderr || mergeRes.stdout).trim()}`
      );
      return false;
    }

    await this.orchestrator.markCompleted(
      `Merged ${ctx.stagingBranch} cleanly into ${ctx.baseBranch}.`
    );
    vscode.window.showInformationMessage(
      `Agent Fleet: Merged staged changes into ${ctx.baseBranch}.`
    );
    return true;
  }

  async applyStagingToWorkingTree(): Promise<boolean> {
    const ctx = this.orchestrator.getActiveWorktreeContext();
    if (!ctx) {
      vscode.window.showWarningMessage('Agent Fleet: No staged changes available to apply.');
      return false;
    }

    const patchRes = await runGit(ctx.repoDir, [
      'diff',
      '--binary',
      `${ctx.baseCommit}..${ctx.stagingBranch}`,
    ]);
    if (patchRes.returncode !== 0 || !patchRes.stdout.trim()) {
      vscode.window.showWarningMessage('Agent Fleet: Staging diff is empty.');
      return false;
    }

    // Apply patch via git apply using stdin via child_process
    const { spawn } = await import('node:child_process');
    const applyResult = await new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn('git', ['apply', '--3way'], { cwd: ctx.repoDir });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('close', (code) => resolve({ code: code ?? 1, stderr }));
      child.stdin.write(patchRes.stdout);
      child.stdin.end();
    });

    if (applyResult.code !== 0) {
      vscode.window.showErrorMessage(
        `Agent Fleet: Failed to apply patch to working tree: ${applyResult.stderr.trim()}`
      );
      return false;
    }

    await this.orchestrator.markCompleted(
      'Applied staged changes to working tree (uncommitted) for Source Control review.'
    );
    vscode.window.showInformationMessage(
      'Agent Fleet: Applied changes to your working tree. Review them in Source Control.'
    );
    return true;
  }

  async discardStaging(): Promise<void> {
    await this.orchestrator.discardActiveStaging();
    vscode.window.showInformationMessage('Agent Fleet: Discarded staged changes and cleaned up worktrees.');
  }
}
