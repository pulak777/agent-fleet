import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { FleetOrchestrator } from '../agents/fleetOrchestrator';
import type { VsCodeModelCatalog } from '../models/lmClient';
import {
  readFleetSettings,
  updateReviewOnPassSetting,
  updateRoleModelSetting,
} from '../settings';
import type { ModelRole } from '../types';
import type { DiffReviewController } from './diffReview';
import type { FleetOutputLogger } from './outputLogger';

export class FleetWebviewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'agentFleet.dashboard';
  private view?: vscode.WebviewView;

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
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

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

        case 'runTask': {
          const prompt = String(msg.prompt ?? '').trim();
          const planOnly = Boolean(msg.planOnly);
          if (!workspaceFolder) {
            vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
            return;
          }
          if (!prompt) {
            return;
          }
          const settings = readFleetSettings();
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
          const autoExecute = Boolean(msg.autoExecute);
          const settings = readFleetSettings();
          void this.orchestrator
            .replanSession({
              sessionId,
              workspaceRoot: workspaceFolder.uri.fsPath,
              settings,
              promptOverride,
              additionalGuidance: guidance || undefined,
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
          const userFeedback = String(msg.userFeedback ?? '').trim();
          const settings = readFleetSettings();
          void this.orchestrator
            .refineSessionAfterEval({
              sessionId,
              workspaceRoot: workspaceFolder.uri.fsPath,
              settings,
              userFeedback: userFeedback || undefined,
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

  async postState(): Promise<void> {
    if (!this.view) {
      return;
    }
    const models = await this.catalog.listModels().catch(() => []);
    const settings = readFleetSettings();
    const sessions = this.orchestrator.listSessionSummaries();
    const activeSession = this.orchestrator.getActiveSession();
    const runState = this.orchestrator.getState();

    await this.view.webview.postMessage({
      type: 'stateUpdate',
      models,
      settings,
      sessions,
      activeSession,
      runState,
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
  </style>
</head>
<body>
  <div id="app">Loading Agent Fleet...</div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
