import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FleetOrchestrator } from '../agents/fleetOrchestrator';
import { isWorkingTreeDirty, runGit } from '../git/gitRunner';
import type { WorktreeManager } from '../git/worktreeManager';
import { serializePlanHistoryToMarkdown } from '../sessions/markdownArtifacts';

export const FLEET_GIT_SCHEME = 'agent-fleet-git';

/**
 * Virtual document provider serving file contents at a specific Git ref (`agent-fleet-git:<path>?ref=<ref>&repo=<repo>`)
 * so VS Code's native side-by-side diff editor can compare base vs session staging without mutating the working tree.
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
  constructor(
    private readonly orchestrator: FleetOrchestrator,
    private readonly worktreeManager?: WorktreeManager
  ) {}

  async openFileDiff(relPath: string, sessionId?: string): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    const wt = session?.worktree;
    if (!session || !wt) {
      vscode.window.showWarningMessage('Agent Fleet: No active staged changes in this session to inspect.');
      return;
    }

    const baseUri = vscode.Uri.from({
      scheme: FLEET_GIT_SCHEME,
      path: `/${relPath}`,
      query: new URLSearchParams({
        ref: wt.baseCommit,
        repo: wt.repoDir,
        file: relPath,
      }).toString(),
    });

    const stagedUri = vscode.Uri.from({
      scheme: FLEET_GIT_SCHEME,
      path: `/${relPath}`,
      query: new URLSearchParams({
        ref: wt.stagingBranch,
        repo: wt.repoDir,
        file: relPath,
      }).toString(),
    });

    const title = `${path.basename(relPath)} (${wt.baseBranch} ↔ ${session.title})`;
    await vscode.commands.executeCommand('vscode.diff', baseUri, stagedUri, title);
  }

  async openAllDiffs(sessionId?: string): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    if (!session || session.runState.changedFiles.length === 0 || !session.worktree) {
      vscode.window.showInformationMessage('Agent Fleet: No staged changed files in this session.');
      return;
    }
    for (const file of session.runState.changedFiles) {
      await this.openFileDiff(file.path, session.sessionId);
    }
  }

  async mergeStagingToCurrentBranch(sessionId?: string): Promise<boolean> {
    const session = this.orchestrator.getSession(sessionId);
    const wt = session?.worktree;
    if (!session || !wt) {
      vscode.window.showWarningMessage('Agent Fleet: No staged changes available to merge in this session.');
      return false;
    }

    const dirty = await isWorkingTreeDirty(wt.repoDir);
    if (dirty) {
      const choice = await vscode.window.showWarningMessage(
        'Your working tree has uncommitted changes. Merging may conflict. Would you like to apply changes to the working tree instead?',
        'Apply to Working Tree',
        'Cancel'
      );
      if (choice === 'Apply to Working Tree') {
        return this.applyStagingToWorkingTree(session.sessionId);
      }
      return false;
    }

    const mergeRes = await runGit(wt.repoDir, [
      'merge',
      '--no-ff',
      wt.stagingBranch,
      '-m',
      `feat(agent-fleet): merge session "${session.title}" (${wt.runId})`,
    ]);

    if (mergeRes.returncode !== 0) {
      await runGit(wt.repoDir, ['merge', '--abort']);
      vscode.window.showErrorMessage(
        `Agent Fleet: Merge failed: ${(mergeRes.stderr || mergeRes.stdout).trim()}`
      );
      return false;
    }

    await this.orchestrator.markCompleted(
      `Merged ${wt.stagingBranch} cleanly into ${wt.baseBranch}.`,
      session.sessionId,
      'merged'
    );
    vscode.window.showInformationMessage(
      `Agent Fleet: Merged session "${session.title}" changes into ${wt.baseBranch}.`
    );
    return true;
  }

  async applyStagingToWorkingTree(sessionId?: string): Promise<boolean> {
    const session = this.orchestrator.getSession(sessionId);
    const wt = session?.worktree;
    if (!session || !wt) {
      vscode.window.showWarningMessage('Agent Fleet: No staged changes available to apply in this session.');
      return false;
    }

    const patchRes = await runGit(wt.repoDir, [
      'diff',
      '--binary',
      `${wt.baseCommit}..${wt.stagingBranch}`,
    ]);
    if (patchRes.returncode !== 0 || !patchRes.stdout.trim()) {
      vscode.window.showWarningMessage('Agent Fleet: Session staging diff is empty.');
      return false;
    }

    const { spawn } = await import('node:child_process');
    const applyResult = await new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn('git', ['apply', '--3way'], { cwd: wt.repoDir });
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
      'Applied staged changes to working tree (uncommitted) for Source Control review.',
      session.sessionId,
      'applied'
    );
    vscode.window.showInformationMessage(
      `Agent Fleet: Applied session "${session.title}" changes to your working tree.`
    );
    return true;
  }

  async discardStaging(sessionId?: string): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    await this.orchestrator.discardSessionChanges(session?.sessionId);
    vscode.window.showInformationMessage(
      `Agent Fleet: Discarded staged changes${session ? ` for "${session.title}"` : ''}.`
    );
  }

  async discardFile(relPath: string, sessionId?: string): Promise<void> {
    try {
      await this.orchestrator.discardSessionFile(relPath, sessionId);
      vscode.window.showInformationMessage(`Agent Fleet: Discarded changes to ${relPath}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Agent Fleet: Failed to discard ${relPath}: ${msg}`);
    }
  }

  async createBranchFromSession(branchName?: string, sessionId?: string): Promise<boolean> {
    const session = this.orchestrator.getSession(sessionId);
    const wt = session?.worktree;
    if (!session || !wt || !this.worktreeManager) {
      vscode.window.showWarningMessage('Agent Fleet: No staged changes available to promote to a branch.');
      return false;
    }

    const slug = session.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    const defaultBranch = `feat/fleet-${slug || session.sessionId.slice(0, 6)}`;

    const targetBranch =
      branchName?.trim() ||
      (await vscode.window.showInputBox({
        title: 'Create Local Git Branch from Session Changes',
        prompt: 'Enter a name for the new Git branch',
        value: defaultBranch,
      }))?.trim();

    if (!targetBranch) {
      return false;
    }

    try {
      await this.worktreeManager.promoteStagingToBranch(wt, targetBranch);
      vscode.window.showInformationMessage(
        `Agent Fleet: Created local branch "${targetBranch}" from session "${session.title}".`
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Agent Fleet: Could not create branch: ${msg}`);
      return false;
    }
  }

  async openPlanDocument(sessionId?: string, preview = false, version?: number): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    if (!session) {
      vscode.window.showInformationMessage('Agent Fleet: No active session.');
      return;
    }

    if (typeof version === 'number' && version > 0 && version !== session.currentPlanVersion) {
      const pv = this.orchestrator.getPlanVersion(version, session.sessionId);
      if (!pv) {
        vscode.window.showWarningMessage(`Agent Fleet: Plan version v${version} not found.`);
        return;
      }
      await fs.mkdir(path.dirname(pv.filePath), { recursive: true });
      await fs.writeFile(pv.filePath, pv.markdown, 'utf8');
      const uri = vscode.Uri.file(pv.filePath);
      if (preview) {
        await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
      } else {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: false });
      }
      return;
    }

    if (!session.planFilePath || !session.planMarkdown.trim()) {
      vscode.window.showInformationMessage('Agent Fleet: This session does not have a plan.md yet.');
      return;
    }
    const uri = vscode.Uri.file(session.planFilePath);
    if (preview) {
      await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    }
  }

  async openPlanHistoryDocument(sessionId?: string, preview = true): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    if (!session || (session.planVersions?.length ?? 0) === 0) {
      vscode.window.showInformationMessage('Agent Fleet: No plan versions recorded yet.');
      return;
    }
    const sessionDir = this.orchestrator
      .getSessionStore()
      .getSessionArtifactDir(session.workspaceRoot, session.sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    const historyPath = path.join(sessionDir, 'plan-history.md');
    const historyMd = serializePlanHistoryToMarkdown({
      sessionTitle: session.title,
      prompt: session.runState.prompt,
      versions: session.planVersions,
      currentVersion: session.currentPlanVersion,
    });
    await fs.writeFile(historyPath, historyMd, 'utf8');
    const uri = vscode.Uri.file(historyPath);
    if (preview) {
      await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    }
  }

  async openPlanVersionDiff(
    fromVersion: number,
    toVersion: number,
    sessionId?: string
  ): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    if (!session) {
      return;
    }
    const fromPv = this.orchestrator.getPlanVersion(fromVersion, session.sessionId);
    const toPv = this.orchestrator.getPlanVersion(toVersion, session.sessionId);
    if (!fromPv || !toPv) {
      vscode.window.showWarningMessage(
        `Agent Fleet: Could not locate plan versions v${fromVersion} and v${toVersion}.`
      );
      return;
    }

    await fs.mkdir(path.dirname(fromPv.filePath), { recursive: true });
    await Promise.all([
      fs.writeFile(fromPv.filePath, fromPv.markdown, 'utf8'),
      fs.writeFile(toPv.filePath, toPv.markdown, 'utf8'),
    ]);

    const fromUri = vscode.Uri.file(fromPv.filePath);
    const toUri = vscode.Uri.file(toPv.filePath);
    const title = `plan.md (v${fromVersion} ↔ v${toVersion} · ${session.title})`;
    await vscode.commands.executeCommand('vscode.diff', fromUri, toUri, title);
  }

  async openEvalDocument(sessionId?: string, preview = false): Promise<void> {
    const session = this.orchestrator.getSession(sessionId);
    if (!session?.evalFilePath || !session.evalMarkdown.trim()) {
      vscode.window.showInformationMessage(
        'Agent Fleet: This session does not have an evaluation report yet.'
      );
      return;
    }
    const uri = vscode.Uri.file(session.evalFilePath);
    if (preview) {
      await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    }
  }
}
