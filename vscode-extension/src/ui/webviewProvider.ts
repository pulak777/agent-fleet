import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FleetOrchestrator } from '../agents/fleetOrchestrator';
import {
  buildMentionCatalog,
  invalidateWorkspaceMentionCache,
  resolvePromptContextSnippets,
  type DiagnosticSummaryItem,
  type WorkspaceRuntimeContext,
} from '../context/workspaceContext';
import type { VsCodeModelCatalog } from '../models/lmClient';
import {
  readFleetSettings,
  updateReviewOnPassSetting,
  updateRoleModelSetting,
} from '../settings';
import type { ActiveEditorSnapshot, MentionItem, ModelRole } from '../types';
import type { DiffReviewController } from './diffReview';
import type { FleetOutputLogger } from './outputLogger';

export class FleetWebviewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'agentFleet.dashboard';
  private view?: vscode.WebviewView;
  private readonly recentRelPaths: string[] = [];
  private contextPushTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly orchestrator: FleetOrchestrator,
    private readonly catalog: VsCodeModelCatalog,
    private readonly diffReview: DiffReviewController,
    private readonly logger?: FleetOutputLogger
  ) {
    this.orchestrator.onDidChangeState(() => {
      void this.postState();
    });
    this.recordRecentEditor(vscode.window.activeTextEditor);
  }

  private toWorkspaceRelPath(wsRoot: string, uri: vscode.Uri): string | null {
    if (!wsRoot || uri.scheme !== 'file') {
      return null;
    }
    const rel = path.relative(wsRoot, uri.fsPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    return rel;
  }

  private recordRecentEditor(editor?: vscode.TextEditor): void {
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    if (!editor || !wsRoot) {
      return;
    }
    const rel = this.toWorkspaceRelPath(wsRoot, editor.document.uri);
    if (!rel) {
      return;
    }
    const existingIdx = this.recentRelPaths.indexOf(rel);
    if (existingIdx !== -1) {
      this.recentRelPaths.splice(existingIdx, 1);
    }
    this.recentRelPaths.unshift(rel);
    if (this.recentRelPaths.length > 25) {
      this.recentRelPaths.length = 25;
    }
  }

  notifyEditorChanged(editor?: vscode.TextEditor): void {
    this.recordRecentEditor(editor);
    this.scheduleWorkspaceContextPush(80);
  }

  notifySelectionChanged(): void {
    this.scheduleWorkspaceContextPush(160);
  }

  notifyWorkspaceFilesChanged(): void {
    invalidateWorkspaceMentionCache();
    this.scheduleWorkspaceContextPush(150);
  }

  notifyDiagnosticsChanged(): void {
    this.scheduleWorkspaceContextPush(350);
  }

  private scheduleWorkspaceContextPush(delayMs = 120): void {
    if (!this.view || !this.view.visible) {
      return;
    }
    if (this.contextPushTimer) {
      clearTimeout(this.contextPushTimer);
    }
    this.contextPushTimer = setTimeout(() => {
      this.contextPushTimer = undefined;
      void this.postWorkspaceContext();
    }, delayMs);
  }

  private collectRuntimeContext(wsRoot: string): WorkspaceRuntimeContext {
    if (!wsRoot) {
      return {};
    }

    let activeEditor: (ActiveEditorSnapshot & { selectedText?: string }) | null = null;
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const rel = this.toWorkspaceRelPath(wsRoot, editor.document.uri);
      if (rel) {
        const hasSelection = !editor.selection.isEmpty;
        const selectionStartLine = hasSelection ? editor.selection.start.line + 1 : undefined;
        const selectionEndLine = hasSelection
          ? Math.max(
              selectionStartLine!,
              editor.selection.end.character === 0 &&
                editor.selection.end.line > editor.selection.start.line
                ? editor.selection.end.line
                : editor.selection.end.line + 1
            )
          : undefined;

        activeEditor = {
          relPath: rel,
          fileName: path.basename(rel),
          languageId: editor.document.languageId,
          hasSelection,
          selectionStartLine,
          selectionEndLine,
          selectedText: hasSelection ? editor.document.getText(editor.selection) : undefined,
        };
      }
    }

    const openEditorRelPaths: string[] = [];
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText) {
          const rel = this.toWorkspaceRelPath(wsRoot, tab.input.uri);
          if (rel && !openEditorRelPaths.includes(rel)) {
            openEditorRelPaths.push(rel);
          }
        }
      }
    }

    const diagnostics: DiagnosticSummaryItem[] = [];
    for (const [uri, uriDiags] of vscode.languages.getDiagnostics()) {
      const rel = this.toWorkspaceRelPath(wsRoot, uri);
      if (!rel) {
        continue;
      }
      for (const d of uriDiags) {
        if (
          d.severity !== vscode.DiagnosticSeverity.Error &&
          d.severity !== vscode.DiagnosticSeverity.Warning
        ) {
          continue;
        }
        diagnostics.push({
          relPath: rel,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
          message: d.message.replace(/\s+/g, ' ').trim(),
          source: d.source,
        });
        if (diagnostics.length >= 80) {
          break;
        }
      }
      if (diagnostics.length >= 80) {
        break;
      }
    }

    return {
      activeEditor,
      openEditorRelPaths,
      recentRelPaths: [...this.recentRelPaths],
      diagnostics,
    };
  }

  private async openMentionTarget(wsRoot: string, mention?: MentionItem): Promise<void> {
    if (!mention) {
      return;
    }
    if (mention.kind === 'problems') {
      await vscode.commands.executeCommand('workbench.actions.view.problems');
      return;
    }
    if (mention.kind === 'git_changes') {
      await vscode.commands.executeCommand('workbench.view.scm');
      return;
    }
    if (!wsRoot || !mention.relPath) {
      return;
    }
    const cleanRel = mention.relPath.replace(/\/+$/, '');
    const fullPath = path.resolve(wsRoot, cleanRel);
    if (path.relative(wsRoot, fullPath).startsWith('..')) {
      return;
    }
    const targetUri = vscode.Uri.file(fullPath);

    if (mention.kind === 'folder') {
      await vscode.commands.executeCommand('revealInExplorer', targetUri);
      return;
    }

    try {
      const doc = await vscode.workspace.openTextDocument(targetUri);
      const selection =
        mention.startLine && mention.startLine >= 1
          ? new vscode.Range(
              Math.max(0, mention.startLine - 1),
              0,
              Math.max(0, (mention.endLine ?? mention.startLine) - 1),
              0
            )
          : undefined;
      await vscode.window.showTextDocument(doc, {
        preview: true,
        selection,
      });
    } catch {
      // Fallback: if path turned out to be a directory, reveal in Explorer
      await vscode.commands.executeCommand('revealInExplorer', targetUri);
    }
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.postWorkspaceContext();
      }
    });

    webviewView.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const wsRoot = workspaceFolder?.uri.fsPath ?? '';
      const sessionId = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : undefined;

      switch (msg.type) {
        case 'ready':
          await this.postState();
          break;

        case 'setModel': {
          const role = msg.role as ModelRole;
          const modelId = String(msg.modelId ?? '');
          if (role === 'planner' || role === 'evaluator' || role === 'worker') {
            await updateRoleModelSetting(role, modelId);
            await this.postState();
          }
          break;
        }

        case 'setReviewOnPass': {
          await updateReviewOnPassSetting(Boolean(msg.enabled));
          await this.postState();
          break;
        }

        case 'newSession': {
          const settings = readFleetSettings();
          const title = typeof msg.title === 'string' ? msg.title.trim() : undefined;
          await this.orchestrator.createSession({
            title: title || undefined,
            workspaceRoot: wsRoot,
            maxIterations: settings.maxIterations,
            switchTo: true,
          });
          break;
        }

        case 'switchSession': {
          if (sessionId) {
            await this.orchestrator.switchSession(sessionId);
          }
          break;
        }

        case 'renameSession': {
          const target = this.orchestrator.getSession(sessionId);
          if (!target) {
            break;
          }
          const newTitle = await vscode.window.showInputBox({
            title: 'Rename Agent Fleet Session',
            prompt: 'Enter a new title for this session',
            value: target.title,
          });
          if (newTitle && newTitle.trim()) {
            await this.orchestrator.renameSession(target.sessionId, newTitle.trim());
          }
          break;
        }

        case 'deleteSession': {
          const target = this.orchestrator.getSession(sessionId);
          if (!target) {
            break;
          }
          const hasStaged = target.changesStatus === 'staged' && target.runState.changedFiles.length > 0;
          if (hasStaged) {
            const confirm = await vscode.window.showWarningMessage(
              `Session "${target.title}" has ${target.runState.changedFiles.length} unmerged staged file(s). Delete session and discard its worktree?`,
              { modal: true },
              'Delete & Discard'
            );
            if (confirm !== 'Delete & Discard') {
              break;
            }
          }
          await this.orchestrator.deleteSession(target.sessionId, wsRoot);
          break;
        }

        case 'saveDraft': {
          const draftPrompt = String(msg.prompt ?? '');
          const attachedMentions = Array.isArray(msg.attachedMentions)
            ? (msg.attachedMentions as MentionItem[])
            : undefined;
          await this.orchestrator.saveSessionDraft(sessionId, draftPrompt, attachedMentions);
          break;
        }

        case 'refreshMentions': {
          invalidateWorkspaceMentionCache();
          await this.postWorkspaceContext();
          break;
        }

        case 'openMentionTarget': {
          await this.openMentionTarget(wsRoot, msg.mention as MentionItem | undefined);
          break;
        }

        case 'runTask': {
          const prompt = String(msg.prompt ?? '').trim();
          const planOnly = Boolean(msg.planOnly);
          const attachedMentions = Array.isArray(msg.attachedMentions)
            ? (msg.attachedMentions as MentionItem[])
            : undefined;
          if (!workspaceFolder) {
            vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
            return;
          }
          if (!prompt) {
            return;
          }
          const settings = readFleetSettings();
          const runtime = this.collectRuntimeContext(workspaceFolder.uri.fsPath);
          const resolvedCtx = await resolvePromptContextSnippets({
            workspaceRoot: workspaceFolder.uri.fsPath,
            prompt,
            attachedMentions,
            runtime,
          });
          if (resolvedCtx.resolvedMentions.length > 0) {
            this.logger?.info(
              'UI',
              `Resolved ${resolvedCtx.resolvedMentions.length} context mention(s): ${resolvedCtx.resolvedMentions.map((m) => `@${m.token}`).join(', ')}`
            );
          }
          this.logger?.info(
            'UI',
            `Starting ${planOnly ? 'plan-only' : 'full'} run in ${workspaceFolder.uri.fsPath}`
          );
          void this.orchestrator
            .run({
              prompt,
              workspaceRoot: workspaceFolder.uri.fsPath,
              settings,
              sessionId,
              attachedMentions,
              contextSnippets: resolvedCtx.snippets.length > 0 ? resolvedCtx.snippets : undefined,
              planOnly,
            })
            .then(async (res) => {
              if (!planOnly && res.phase === 'awaiting_review' && settings.autoMerge) {
                await this.diffReview.mergeStagingToCurrentBranch(sessionId);
              }
            });
          break;
        }

        case 'replanSession': {
          if (!workspaceFolder) {
            vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
            return;
          }
          const guidance = String(msg.guidance ?? '').trim();
          const promptOverride =
            typeof msg.promptOverride === 'string' && msg.promptOverride.trim()
              ? msg.promptOverride.trim()
              : undefined;
          const attachedMentions = Array.isArray(msg.attachedMentions)
            ? (msg.attachedMentions as MentionItem[])
            : undefined;
          const autoExecute = Boolean(msg.autoExecute);
          const settings = readFleetSettings();
          const targetSession = this.orchestrator.getSession(sessionId);
          const effectivePrompt = [
            promptOverride ?? targetSession?.runState.prompt ?? '',
            guidance,
          ]
            .filter(Boolean)
            .join('\n');
          const runtime = this.collectRuntimeContext(workspaceFolder.uri.fsPath);
          const resolvedCtx = await resolvePromptContextSnippets({
            workspaceRoot: workspaceFolder.uri.fsPath,
            prompt: effectivePrompt,
            attachedMentions: attachedMentions ?? targetSession?.runState.attachedMentions,
            runtime,
          });
          void this.orchestrator
            .replanSession({
              sessionId,
              workspaceRoot: workspaceFolder.uri.fsPath,
              settings,
              promptOverride,
              additionalGuidance: guidance || undefined,
              attachedMentions,
              contextSnippets: resolvedCtx.snippets.length > 0 ? resolvedCtx.snippets : undefined,
              autoExecute,
            })
            .then(async (res) => {
              if (autoExecute && res.phase === 'awaiting_review' && settings.autoMerge) {
                await this.diffReview.mergeStagingToCurrentBranch(sessionId);
              }
            });
          break;
        }

        case 'savePlanMarkdown': {
          const planMarkdown = String(msg.planMarkdown ?? '');
          const executeAfterSave = Boolean(msg.executeAfterSave);
          const settings = readFleetSettings();
          try {
            await this.orchestrator.updateSessionPlanFromMarkdown({
              sessionId,
              planMarkdown,
              maxWorkers: settings.maxWorkers,
            });
            await this.view?.webview.postMessage({ type: 'planSaveSuccess' });
            await this.postState();

            if (executeAfterSave) {
              if (!workspaceFolder) {
                vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
                return;
              }
              void this.orchestrator
                .executeSessionPlan({
                  sessionId,
                  workspaceRoot: workspaceFolder.uri.fsPath,
                  settings,
                })
                .then(async (res) => {
                  if (res.phase === 'awaiting_review' && settings.autoMerge) {
                    await this.diffReview.mergeStagingToCurrentBranch(sessionId);
                  }
                });
            }
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            await this.view?.webview.postMessage({
              type: 'planSaveError',
              error: errorMsg,
            });
          }
          break;
        }

        case 'executePlan': {
          if (!workspaceFolder) {
            vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
            return;
          }
          const settings = readFleetSettings();
          void this.orchestrator
            .executeSessionPlan({
              sessionId,
              workspaceRoot: workspaceFolder.uri.fsPath,
              settings,
            })
            .then(async (res) => {
              if (res.phase === 'awaiting_review' && settings.autoMerge) {
                await this.diffReview.mergeStagingToCurrentBranch(sessionId);
              }
            });
          break;
        }

        case 'refineSession': {
          if (!workspaceFolder) {
            vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
            return;
          }
          const rawFeedback = String(msg.userFeedback ?? '').trim();
          let enrichedFeedback = rawFeedback;
          if (rawFeedback) {
            const runtime = this.collectRuntimeContext(workspaceFolder.uri.fsPath);
            const resolvedCtx = await resolvePromptContextSnippets({
              workspaceRoot: workspaceFolder.uri.fsPath,
              prompt: rawFeedback,
              runtime,
            });
            if (resolvedCtx.snippets.length > 0) {
              enrichedFeedback = `${rawFeedback}\n\n# Referenced Context\n${resolvedCtx.snippets.join('\n\n')}`;
            }
          }
          const settings = readFleetSettings();
          void this.orchestrator
            .refineSessionAfterEval({
              sessionId,
              workspaceRoot: workspaceFolder.uri.fsPath,
              settings,
              userFeedback: enrichedFeedback || undefined,
            })
            .then(async (res) => {
              if (res.phase === 'awaiting_review' && settings.autoMerge) {
                await this.diffReview.mergeStagingToCurrentBranch(sessionId);
              }
            });
          break;
        }

        case 'cancelTask':
          this.orchestrator.cancel(sessionId);
          break;

        case 'openPlanDoc': {
          const version =
            typeof msg.version === 'number' && Number.isFinite(msg.version)
              ? msg.version
              : undefined;
          await this.diffReview.openPlanDocument(sessionId, Boolean(msg.preview), version);
          break;
        }

        case 'openPlanHistoryDoc':
          await this.diffReview.openPlanHistoryDocument(sessionId, Boolean(msg.preview));
          break;

        case 'openPlanVersionDiff': {
          const fromVersion = Number(msg.fromVersion);
          const toVersion = Number(msg.toVersion);
          if (Number.isFinite(fromVersion) && Number.isFinite(toVersion)) {
            await this.diffReview.openPlanVersionDiff(fromVersion, toVersion, sessionId);
          }
          break;
        }

        case 'restorePlanVersion': {
          const version = Number(msg.version);
          if (!Number.isFinite(version) || version < 1) {
            break;
          }
          try {
            await this.orchestrator.restoreSessionPlanVersion({ sessionId, version });
            await this.view?.webview.postMessage({ type: 'planVersionRestored' });
            await this.postState();
            vscode.window.showInformationMessage(
              `Agent Fleet: Restored Plan v${version} as the active plan.md.`
            );
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Agent Fleet: Could not restore Plan v${version}: ${errMsg}`);
          }
          break;
        }

        case 'openEvalDoc':
          await this.diffReview.openEvalDocument(sessionId, Boolean(msg.preview));
          break;

        case 'openDiff':
          await this.diffReview.openFileDiff(String(msg.path ?? ''), sessionId);
          break;

        case 'openAllDiffs':
          await this.diffReview.openAllDiffs(sessionId);
          break;

        case 'discardFile':
          await this.diffReview.discardFile(String(msg.path ?? ''), sessionId);
          break;

        case 'mergeStaging':
          await this.diffReview.mergeStagingToCurrentBranch(sessionId);
          break;

        case 'applyWorkingTree':
          await this.diffReview.applyStagingToWorkingTree(sessionId);
          break;

        case 'createBranch':
          await this.diffReview.createBranchFromSession(undefined, sessionId);
          break;

        case 'discardStaging':
          await this.diffReview.discardStaging(sessionId);
          break;

        case 'openOutput':
          this.logger?.show(false);
          break;

        case 'openSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'agentFleet');
          break;

        case 'copyLogs': {
          const state = this.orchestrator.getState();
          const lines = state.logs.map(
            (l) => `[${l.timestamp}] [${l.tier}] [${l.author}] ${l.message}`
          );
          if (state.errorMessage) {
            lines.push(`[ERROR] ${state.errorMessage}`);
          }
          await vscode.env.clipboard.writeText(lines.join('\n'));
          vscode.window.showInformationMessage('Agent Fleet: Activity log copied to clipboard.');
          break;
        }
      }
    });
  }

  async postWorkspaceContext(): Promise<void> {
    if (!this.view) {
      return;
    }
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    const runtime = this.collectRuntimeContext(wsRoot);
    const mentionCatalog = await buildMentionCatalog(wsRoot, runtime).catch(() => []);
    const activeEditor: ActiveEditorSnapshot | null = runtime.activeEditor
      ? {
          relPath: runtime.activeEditor.relPath,
          fileName: runtime.activeEditor.fileName,
          languageId: runtime.activeEditor.languageId,
          hasSelection: runtime.activeEditor.hasSelection,
          selectionStartLine: runtime.activeEditor.selectionStartLine,
          selectionEndLine: runtime.activeEditor.selectionEndLine,
        }
      : null;

    await this.view.webview.postMessage({
      type: 'workspaceContextUpdate',
      workspaceRoot: wsRoot,
      mentionCatalog,
      activeEditor,
    });
  }

  async postState(): Promise<void> {
    if (!this.view) {
      return;
    }
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    const runtime = this.collectRuntimeContext(wsRoot);
    const [models, mentionCatalog] = await Promise.all([
      this.catalog.listModels().catch(() => []),
      buildMentionCatalog(wsRoot, runtime).catch(() => []),
    ]);
    const settings = readFleetSettings();
    const sessions = this.orchestrator.listSessionSummaries();
    const activeSession = this.orchestrator.getActiveSession();
    const runState = this.orchestrator.getState();
    const activeEditor: ActiveEditorSnapshot | null = runtime.activeEditor
      ? {
          relPath: runtime.activeEditor.relPath,
          fileName: runtime.activeEditor.fileName,
          languageId: runtime.activeEditor.languageId,
          hasSelection: runtime.activeEditor.hasSelection,
          selectionStartLine: runtime.activeEditor.selectionStartLine,
          selectionEndLine: runtime.activeEditor.selectionEndLine,
        }
      : null;

    await this.view.webview.postMessage({
      type: 'stateUpdate',
      models,
      settings,
      sessions,
      activeSession,
      runState,
      workspaceRoot: wsRoot,
      mentionCatalog,
      activeEditor,
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js')
    );
    const nonce = crypto.randomBytes(16).toString('hex');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Fleet</title>
  <style>
    :root {
      --border: var(--vscode-panel-border, rgba(128,128,128,0.22));
      --card-bg: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.06));
      --surface: var(--vscode-editorWidget-background, rgba(128,128,128,0.1));
      --muted: var(--vscode-descriptionForeground, #8b949e);
      --accent: var(--vscode-focusBorder, #3794ff);
      --high-badge: #7c3aed;
      --low-badge: #0d9488;
      --det-badge: #475569;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      padding: 10px;
      margin: 0;
      display: flex;
      flex-direction: column;
      gap: 9px;
      line-height: 1.4;
    }
    .header-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--border);
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--muted);
    }
    .status-pill.running { border-color: var(--accent); color: var(--accent); }
    .status-pill.running .status-dot { background: var(--accent); animation: pulse 1.2s infinite; }
    .status-pill.ok { border-color: var(--ok); color: var(--ok); }
    .status-pill.ok .status-dot { background: var(--ok); }
    .status-pill.warn { border-color: var(--warn); color: var(--warn); }
    .status-pill.warn .status-dot { background: var(--warn); }
    .status-pill.err { border-color: var(--err); color: var(--err); }
    .status-pill.err .status-dot { background: var(--err); }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.8); }
    }
    .icon-actions { display: flex; gap: 4px; align-items: center; }
    .icon-btn {
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 3px 7px;
      font-size: 11px;
      cursor: pointer;
    }
    .icon-btn:hover { color: var(--vscode-foreground); background: var(--surface); }
    .icon-btn.danger-hover:hover { color: #f87171; border-color: rgba(239,68,68,0.45); }

    .session-bar {
      display: flex;
      flex-direction: column;
      gap: 6px;
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
    }
    .session-row {
      display: flex;
      gap: 5px;
      align-items: center;
    }
    .session-row select {
      flex: 1;
      min-width: 0;
    }

    .tabs {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 4px;
      background: var(--card-bg);
      padding: 4px;
      border-radius: 7px;
      border: 1px solid var(--border);
    }
    .tab-btn {
      background: transparent;
      color: var(--muted);
      border: none;
      border-radius: 5px;
      padding: 5px 4px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tab-btn:hover { color: var(--vscode-foreground); background: var(--surface); }
    .tab-btn.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }

    h3 {
      margin: 0;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .alert {
      border-radius: 8px;
      padding: 10px;
      border: 1px solid var(--border);
      border-left-width: 4px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
    }
    .alert.err { border-left-color: var(--err); background: rgba(239,68,68,0.1); }
    .alert.warn { border-left-color: var(--warn); background: rgba(245,158,11,0.1); }
    .alert.ok { border-left-color: var(--ok); background: rgba(34,197,94,0.08); }
    .alert-title { font-weight: 700; font-size: 12px; }
    .alert-body { font-family: var(--vscode-editor-font-family); font-size: 11px; white-space: pre-wrap; word-break: break-word; }

    .row { display: flex; gap: 6px; align-items: center; }
    .row.wrap { flex-wrap: wrap; }
    .col { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; }
    select, textarea, input[type="text"] {
      width: 100%;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 5px;
      padding: 6px 8px;
      font-family: inherit;
      font-size: 12px;
    }
    select:focus, textarea:focus, input[type="text"]:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
    textarea { min-height: 64px; resize: vertical; }
    textarea.mono-editor {
      font-family: var(--vscode-editor-font-family);
      font-size: 11.5px;
      min-height: 250px;
      line-height: 1.45;
    }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 5px;
      padding: 5px 10px;
      cursor: pointer;
      font-size: 11.5px;
      font-weight: 500;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button.danger {
      background: rgba(239,68,68,0.16);
      color: #f87171;
      border: 1px solid rgba(239,68,68,0.35);
    }
    button.danger:hover { background: rgba(239,68,68,0.28); }
    button.sm { padding: 3px 8px; font-size: 11px; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }

    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.03em;
      color: #fff;
      text-transform: uppercase;
    }
    .badge.high { background: var(--high-badge); }
    .badge.low { background: var(--low-badge); }
    .badge.deterministic { background: var(--det-badge); }
    .badge.ok { background: #15803d; }
    .badge.err { background: #b91c1c; }
    .badge.warn { background: #b45309; }

    .drawer-toggle {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      background: transparent;
      color: var(--vscode-foreground);
      padding: 0;
      font-size: 11px;
      text-align: left;
    }
    .drawer-toggle:hover { background: transparent; opacity: 0.85; }
    .model-summary { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    .pipeline { display: flex; flex-direction: column; gap: 6px; }
    .stage-box {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
      background: rgba(128,128,128,0.03);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .stage-box.active {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px var(--accent);
      background: rgba(55,148,255,0.06);
    }
    .stage-box.done { border-left: 3px solid var(--ok); }
    .stage-box.err { border-left: 3px solid var(--err); }
    .stage-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12px;
      font-weight: 600;
    }
    .stage-icon { display: inline-block; width: 16px; text-align: center; margin-right: 4px; }
    .stage-detail {
      font-size: 11px;
      color: var(--muted);
      border-top: 1px dashed var(--border);
      padding-top: 5px;
    }
    .workers-grid {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding-left: 10px;
      border-left: 2px solid var(--border);
    }
    .worker-lane {
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 6px 8px;
      font-size: 11px;
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .worker-lane.running { border-color: var(--accent); }
    .worker-lane.failed { border-color: var(--err); }
    .worker-lane .paths {
      color: var(--muted);
      font-family: var(--vscode-editor-font-family);
      font-size: 10px;
      word-break: break-all;
    }
    .code-box {
      background: rgba(0,0,0,0.22);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 7px;
      font-family: var(--vscode-editor-font-family);
      font-size: 10.5px;
      max-height: 180px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .subtask-card {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px;
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .subtask-instructions {
      font-size: 11.5px;
      white-space: pre-wrap;
      word-break: break-word;
      color: var(--vscode-foreground);
    }
    .eval-card {
      border: 1px solid var(--border);
      border-left-width: 3px;
      border-radius: 6px;
      padding: 9px;
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .eval-card.approved { border-left-color: var(--ok); }
    .eval-card.rejected { border-left-color: var(--warn); }

    .meter-bar {
      height: 8px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--border);
      display: flex;
    }
    .meter-low { background: var(--low-badge); height: 100%; transition: width 0.25s ease; }
    .meter-high { background: var(--high-badge); height: 100%; transition: width 0.25s ease; }
    .file-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding: 4px 7px;
      border-radius: 4px;
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      border: 1px solid var(--border);
      background: rgba(128,128,128,0.04);
    }
    .file-row-main {
      flex: 1;
      min-width: 0;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .file-row-main:hover { text-decoration: underline; color: var(--accent); }
    .status-char { font-weight: 700; margin-right: 4px; }
    .status-char.A { color: var(--ok); }
    .status-char.M { color: var(--warn); }
    .status-char.D { color: var(--err); }

    .version-bar {
      display: flex;
      flex-direction: column;
      gap: 6px;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px;
      background: var(--surface);
    }
    .version-bar.historical {
      border-left: 3px solid var(--warn);
      background: rgba(245,158,11,0.07);
    }
    .iter-chip {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-family: var(--vscode-editor-font-family);
      border: 1px solid var(--border);
      background: rgba(128,128,128,0.08);
    }
    .inline-drawer {
      border: 1px dashed var(--border);
      border-radius: 6px;
      padding: 8px;
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .filter-pills { display: flex; gap: 4px; flex-wrap: wrap; }
    .pill-btn {
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 1px 7px;
      font-size: 10px;
      cursor: pointer;
    }
    .pill-btn.selected { background: var(--accent); color: #fff; border-color: var(--accent); }
    .logs {
      max-height: 190px;
      overflow-y: auto;
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .log-line { line-height: 1.4; word-break: break-word; display: flex; gap: 5px; align-items: baseline; }
    .log-ts { color: var(--muted); font-size: 9.5px; flex-shrink: 0; }
    .muted { color: var(--muted); font-size: 11px; }
    .link-btn {
      background: none;
      border: none;
      color: var(--accent);
      padding: 0;
      font-size: 11px;
      cursor: pointer;
      text-decoration: underline;
    }
    .link-btn:hover { background: none; opacity: 0.85; }
    details > summary { cursor: pointer; font-size: 11px; color: var(--muted); user-select: none; }
    ul.compact { margin: 4px 0 0 16px; padding: 0; font-size: 11px; }
    ul.compact li { margin-bottom: 2px; }

    /* Copilot / Antigravity Session Task Composer */
    .composer-wrap {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .task-composer {
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 8px;
      display: flex;
      flex-direction: column;
      transition: border-color 0.12s ease, box-shadow 0.12s ease;
    }
    .task-composer:focus-within {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px var(--accent);
    }
    .task-composer.drag-over {
      border-color: var(--accent);
      border-style: dashed;
      background: rgba(55, 148, 255, 0.08);
    }
    .composer-context-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 5px;
      padding: 6px 8px 3px 8px;
    }
    .add-context-btn {
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 2px 7px;
      font-size: 11px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
      line-height: 1.35;
    }
    .add-context-btn:hover {
      color: var(--vscode-foreground);
      border-color: var(--accent);
      background: rgba(55, 148, 255, 0.1);
    }
    .mention-chip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      max-width: 100%;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 11px;
      line-height: 1.3;
      background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.15));
      border: 1px solid var(--border);
      color: var(--vscode-foreground);
    }
    .mention-chip.folder {
      border-color: rgba(55, 148, 255, 0.35);
    }
    .mention-chip.special {
      border-color: rgba(124, 58, 237, 0.4);
      background: rgba(124, 58, 237, 0.1);
    }
    .mention-chip.suggested {
      border-style: dashed;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
    }
    .mention-chip.suggested:hover {
      color: var(--vscode-foreground);
      border-color: var(--accent);
      background: rgba(55, 148, 255, 0.08);
    }
    .mention-chip-body {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      cursor: pointer;
      min-width: 0;
      overflow: hidden;
    }
    .mention-chip-body:hover .mention-chip-label {
      text-decoration: underline;
      color: var(--accent);
    }
    .mention-chip-label {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 175px;
      font-family: var(--vscode-editor-font-family);
      font-size: 10.5px;
    }
    .mention-chip-remove {
      background: transparent;
      border: none;
      color: var(--muted);
      padding: 0 2px;
      font-size: 12px;
      line-height: 1;
      cursor: pointer;
      border-radius: 3px;
    }
    .mention-chip-remove:hover {
      color: var(--vscode-foreground);
      background: rgba(128, 128, 128, 0.25);
    }
    .mention-svg {
      width: 13px;
      height: 13px;
      flex-shrink: 0;
      display: inline-block;
      vertical-align: middle;
    }
    .mention-svg.folder-icon { color: #60a5fa; }
    .mention-svg.ts-icon { color: #38bdf8; }
    .mention-svg.py-icon { color: #facc15; }
    .mention-svg.md-icon { color: #a78bfa; }
    .mention-svg.json-icon { color: #fb923c; }
    .mention-svg.warn-icon { color: var(--warn); }
    .mention-svg.diff-icon { color: var(--ok); }
    .mention-svg.sel-icon { color: #c084fc; }

    textarea.composer-textarea {
      border: none;
      outline: none;
      background: transparent;
      color: var(--vscode-input-foreground);
      width: 100%;
      min-height: 60px;
      max-height: 220px;
      resize: none;
      padding: 5px 9px 6px 9px;
      font-family: var(--vscode-font-family);
      font-size: 12.5px;
      line-height: 1.45;
      overflow-y: auto;
    }
    textarea.composer-textarea:focus {
      border: none;
      outline: none;
    }
    textarea.composer-textarea::placeholder {
      color: var(--vscode-input-placeholderForeground, var(--muted));
    }
    .composer-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 7px 6px 7px;
      border-top: 1px solid rgba(128, 128, 128, 0.14);
      flex-wrap: wrap;
    }
    .composer-tools-left,
    .composer-tools-right {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }
    .composer-icon-btn {
      background: transparent;
      color: var(--muted);
      border: 1px solid transparent;
      border-radius: 5px;
      padding: 3px 6px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .composer-icon-btn:hover {
      color: var(--vscode-foreground);
      background: var(--surface);
      border-color: var(--border);
    }
    .shortcut-hint {
      font-size: 10px;
      color: var(--muted);
      padding: 0 2px;
      user-select: none;
    }
    .run-send-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 6px;
      font-weight: 600;
      font-size: 11.5px;
    }

    /* Floating @ / # Mention Autocomplete Popover */
    .mention-menu {
      position: absolute;
      left: 0;
      right: 0;
      top: 100%;
      margin-top: 4px;
      z-index: 120;
      background: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background, #1f2428));
      color: var(--vscode-editorSuggestWidget-foreground, var(--vscode-foreground));
      border: 1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-widget-border, var(--border)));
      border-radius: 8px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .mention-menu[hidden] {
      display: none !important;
    }
    .mention-menu-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 8px;
      font-size: 10.5px;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      background: rgba(128, 128, 128, 0.05);
    }
    .mention-menu-list {
      max-height: 228px;
      overflow-y: auto;
      padding: 4px;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .mention-option {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 8px;
      border-radius: 5px;
      cursor: pointer;
      font-size: 11.5px;
      user-select: none;
    }
    .mention-option:hover {
      background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.14));
    }
    .mention-option.active {
      background: var(--vscode-list-activeSelectionBackground, var(--accent));
      color: var(--vscode-list-activeSelectionForeground, #ffffff);
    }
    .mention-opt-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .mention-opt-label {
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mention-opt-right {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      max-width: 52%;
    }
    .mention-opt-desc {
      font-size: 10.5px;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-family: var(--vscode-editor-font-family);
    }
    .mention-opt-tag {
      font-size: 9.5px;
      padding: 0 5px;
      border-radius: 999px;
      border: 1px solid var(--border);
      color: var(--muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .mention-option.active .mention-opt-desc,
    .mention-option.active .mention-opt-tag {
      color: inherit;
      opacity: 0.86;
      border-color: rgba(255, 255, 255, 0.35);
    }
    .mention-option mark {
      background: transparent;
      color: var(--vscode-editorSuggestWidget-highlightForeground, var(--accent));
      font-weight: 700;
    }
    .mention-option.active mark {
      color: inherit;
      text-decoration: underline;
    }
    .mention-empty {
      padding: 12px 10px;
      text-align: center;
      font-size: 11px;
      color: var(--muted);
    }
    .mention-menu-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 4px 8px;
      font-size: 10px;
      color: var(--muted);
      border-top: 1px solid var(--border);
      background: rgba(128, 128, 128, 0.04);
    }
    .inline-drawer-composer {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
  </style>
</head>
<body>
  <div id="app">Loading Agent Fleet...</div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
