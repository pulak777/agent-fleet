import * as vscode from 'vscode';
import { FleetOrchestrator } from './agents/fleetOrchestrator';
import { WorktreeManager } from './git/worktreeManager';
import { VsCodeLmClient, VsCodeModelCatalog } from './models/lmClient';
import { readFleetSettings, updateRoleModelSetting } from './settings';
import type { ModelRole } from './types';
import { registerFleetLanguageModelTools } from './tools/fleetLmTools';
import {
  DiffReviewController,
  FLEET_GIT_SCHEME,
  FleetGitContentProvider,
} from './ui/diffReview';
import { FleetOutputLogger } from './ui/outputLogger';
import { FleetStatusBar } from './ui/statusBar';
import { FleetWebviewProvider } from './ui/webviewProvider';

export function activate(context: vscode.ExtensionContext): void {
  const logger = new FleetOutputLogger('Agent Fleet');
  logger.info('Extension', 'Agent Fleet activated.');

  const catalog = new VsCodeModelCatalog();
  const lmClient = new VsCodeLmClient(
    catalog,
    (role: ModelRole) => {
      const s = readFleetSettings();
      if (role === 'planner') {
        return s.plannerModelId || undefined;
      }
      if (role === 'evaluator') {
        return s.evaluatorModelId || undefined;
      }
      return s.workerModelId || undefined;
    },
    (source, message) => logger.info(source, message)
  );

  const worktreeManager = new WorktreeManager(context.globalStorageUri.fsPath);
  const orchestrator = new FleetOrchestrator(lmClient, worktreeManager, (source, message, err) => {
    if (err) {
      logger.error(source, message, err);
    } else {
      logger.info(source, message);
    }
  });
  const diffReview = new DiffReviewController(orchestrator);
  const statusBar = new FleetStatusBar();
  const webviewProvider = new FleetWebviewProvider(
    context.extensionUri,
    orchestrator,
    catalog,
    diffReview,
    logger
  );

  orchestrator.onDidChangeState((state) => statusBar.update(state));

  context.subscriptions.push(
    logger,
    statusBar,
    vscode.workspace.registerTextDocumentContentProvider(
      FLEET_GIT_SCHEME,
      new FleetGitContentProvider()
    ),
    vscode.window.registerWebviewViewProvider(FleetWebviewProvider.viewType, webviewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    registerFleetLanguageModelTools({ orchestrator, catalog, diffReview }),
    vscode.lm.onDidChangeChatModels(() => {
      void webviewProvider.postState();
    }),

    vscode.commands.registerCommand('agentFleet.runTask', async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Agent Fleet: Please open a Git workspace folder first.');
        return;
      }
      const prompt = await vscode.window.showInputBox({
        prompt: 'Describe the coding task for Agent Fleet',
        placeHolder: 'e.g. Add rate limiting middleware and unit tests',
      });
      if (!prompt || !prompt.trim()) {
        return;
      }
      await vscode.commands.executeCommand('agentFleet.dashboard.focus');
      const settings = readFleetSettings();
      const result = await orchestrator.run({
        prompt: prompt.trim(),
        workspaceRoot: workspaceFolder.uri.fsPath,
        settings,
      });
      if (result.phase === 'awaiting_review' && settings.autoMerge) {
        await diffReview.mergeStagingToCurrentBranch();
      }
    }),

    vscode.commands.registerCommand('agentFleet.cancelTask', () => {
      orchestrator.cancel();
    }),

    vscode.commands.registerCommand('agentFleet.selectModels', async () => {
      const models = await catalog.listModels();
      if (models.length === 0) {
        vscode.window.showWarningMessage(
          'No VS Code Language Models found. Sign in to GitHub Copilot or another LM provider.'
        );
        return;
      }
      const roles: Array<{ role: ModelRole; label: string }> = [
        { role: 'planner', label: 'Planner (High-Capability Tier)' },
        { role: 'evaluator', label: 'Evaluator (High-Capability Tier)' },
        { role: 'worker', label: 'Workers (Lower-Capability / Fast Tier)' },
      ];
      for (const { role, label } of roles) {
        const items = [
          { label: '$(sparkle) Auto-select best match', id: '' },
          ...models.map((m) => ({
            label: `${m.name} (${m.family})`,
            description: `suggested: ${m.suggestedTier}`,
            id: m.id,
          })),
        ];
        const picked = await vscode.window.showQuickPick(items, {
          title: `Agent Fleet — Select ${label}`,
          placeHolder: `Choose a vscode.lm model for ${label}`,
        });
        if (!picked) {
          break;
        }
        await updateRoleModelSetting(role, picked.id);
      }
      await webviewProvider.postState();
    }),

    vscode.commands.registerCommand('agentFleet.openDiff', async (relPath?: string) => {
      if (typeof relPath === 'string' && relPath.trim()) {
        await diffReview.openFileDiff(relPath);
      } else {
        await diffReview.openAllDiffs();
      }
    }),

    vscode.commands.registerCommand('agentFleet.mergeStaging', async () => {
      await diffReview.mergeStagingToCurrentBranch();
    }),

    vscode.commands.registerCommand('agentFleet.applyToWorkingTree', async () => {
      await diffReview.applyStagingToWorkingTree();
    }),

    vscode.commands.registerCommand('agentFleet.discardStaging', async () => {
      await diffReview.discardStaging();
    }),

    vscode.commands.registerCommand('agentFleet.showOutput', () => {
      logger.show(false);
    }),

    {
      dispose: () => {
        orchestrator.cancel();
        void orchestrator.discardActiveStaging();
      },
    }
  );
}

export function deactivate(): void {
  // Handled by context.subscriptions disposables
}
