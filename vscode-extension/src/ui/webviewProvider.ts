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

export class FleetWebviewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'agentFleet.dashboard';
  private view?: vscode.WebviewView;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly orchestrator: FleetOrchestrator,
    private readonly catalog: VsCodeModelCatalog,
    private readonly diffReview: DiffReviewController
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
      --border: var(--vscode-panel-border, rgba(128,128,128,0.25));
      --card-bg: var(--vscode-editorWidget-background, rgba(128,128,128,0.08));
      --muted: var(--vscode-descriptionForeground, #888);
      --accent: var(--vscode-button-background, #0e639c);
      --high-badge: #7c3aed;
      --low-badge: #0f766e;
      --det-badge: #475569;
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
      gap: 12px;
    }
    h3 {
      margin: 0 0 6px 0;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
    }
    .row { display: flex; gap: 6px; align-items: center; }
    .col { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; align-items: center; }
    select, textarea {
      width: 100%;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, var(--border));
      border-radius: 4px;
      padding: 5px 7px;
      font-family: inherit;
      font-size: 12px;
    }
    textarea { min-height: 64px; resize: vertical; }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 4px;
      padding: 5px 10px;
      cursor: pointer;
      font-size: 12px;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      color: #fff;
    }
    .badge.high { background: var(--high-badge); }
    .badge.low { background: var(--low-badge); }
    .badge.deterministic { background: var(--det-badge); }
    .pipeline {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .stage {
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 6px 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12px;
    }
    .stage.active {
      border-color: var(--vscode-focusBorder, #3794ff);
      box-shadow: 0 0 0 1px var(--vscode-focusBorder, #3794ff);
    }
    .stage.done { opacity: 0.9; }
    .workers-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 6px;
      padding-left: 12px;
      border-left: 2px solid var(--border);
    }
    .worker-lane {
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 6px 8px;
      font-size: 11px;
    }
    .worker-lane .paths { color: var(--muted); font-family: var(--vscode-editor-font-family); font-size: 10px; margin-top: 2px; }
    .meter-bar {
      height: 8px;
      border-radius: 4px;
      overflow: hidden;
      background: var(--border);
      display: flex;
      margin: 6px 0;
    }
    .meter-low { background: var(--low-badge); height: 100%; }
    .meter-high { background: var(--high-badge); height: 100%; }
    .file-link {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 4px 6px;
      border-radius: 4px;
      cursor: pointer;
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
    }
    .file-link:hover { background: var(--vscode-list-hoverBackground); }
    .logs {
      max-height: 180px;
      overflow-y: auto;
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .log-line { line-height: 1.35; word-break: break-word; }
    .muted { color: var(--muted); font-size: 11px; }
  </style>
</head>
<body>
  <div id="app">Loading Agent Fleet...</div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
