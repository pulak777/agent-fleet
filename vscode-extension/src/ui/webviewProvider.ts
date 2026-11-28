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
        case 'runTask': {
          const prompt = String(msg.prompt ?? '').trim();
          const planOnly = Boolean(msg.planOnly);
          const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
          if (!workspaceFolder) {
            vscode.window.showWarningMessage('Agent Fleet: Open a Git workspace folder first.');
            return;
          }
          if (!prompt) {
            return;
          }
          const settings = readFleetSettings();
          this.logger?.info('UI', `Starting ${planOnly ? 'plan-only' : 'full'} run in ${workspaceFolder.uri.fsPath}`);
          void this.orchestrator.run({
            prompt,
            workspaceRoot: workspaceFolder.uri.fsPath,
            settings,
            planOnly,
          });
          break;
        }
        case 'cancelTask':
          this.orchestrator.cancel();
          break;
        case 'openDiff':
          await this.diffReview.openFileDiff(String(msg.path ?? ''));
          break;
        case 'mergeStaging':
          await this.diffReview.mergeStagingToCurrentBranch();
          break;
        case 'applyWorkingTree':
          await this.diffReview.applyStagingToWorkingTree();
          break;
        case 'discardStaging':
          await this.diffReview.discardStaging();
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
    const runState = this.orchestrator.getState();

    await this.view.webview.postMessage({
      type: 'stateUpdate',
      models,
      settings,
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
      gap: 10px;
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
    .icon-actions { display: flex; gap: 4px; }
    .icon-btn {
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 2px 7px;
      font-size: 11px;
      cursor: pointer;
    }
    .icon-btn:hover { color: var(--vscode-foreground); background: var(--surface); }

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
    .col { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; }
    select, textarea {
      width: 100%;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 5px;
      padding: 6px 8px;
      font-family: inherit;
      font-size: 12px;
    }
    select:focus, textarea:focus { outline: 1px solid var(--accent); border-color: var(--accent); }
    textarea { min-height: 68px; resize: vertical; }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 5px;
      padding: 5px 11px;
      cursor: pointer;
      font-size: 12px;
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
      padding: 6px;
      font-family: var(--vscode-editor-font-family);
      font-size: 10.5px;
      max-height: 120px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .meter-bar {
      height: 8px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--border);
      display: flex;
    }
    .meter-low { background: var(--low-badge); height: 100%; transition: width 0.25s ease; }
    .meter-high { background: var(--high-badge); height: 100%; transition: width 0.25s ease; }
    .file-link {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 7px;
      border-radius: 4px;
      cursor: pointer;
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      border: 1px solid transparent;
    }
    .file-link:hover { background: var(--vscode-list-hoverBackground); border-color: var(--border); }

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
      max-height: 210px;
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
