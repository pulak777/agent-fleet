import * as vscode from 'vscode';
import { FleetOrchestrator } from './agents/fleetOrchestrator';
import { WorktreeManager } from './git/worktreeManager';
import { VsCodeLmClient, VsCodeModelCatalog } from './models/lmClient';
import { formatPlanSourceLabel } from './sessions/markdownArtifacts';
import { SessionStore } from './sessions/sessionStore';
import { readFleetSettings, updateRoleModelSetting } from './settings';
import { registerFleetLanguageModelTools } from './tools/fleetLmTools';
import type { ModelRole } from './types';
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

  const storageRoot = context.globalStorageUri.fsPath;
  const worktreeManager = new WorktreeManager(storageRoot);
  const sessionStore = new SessionStore(context.workspaceState, storageRoot);
  const orchestrator = new FleetOrchestrator(
    lmClient,
    worktreeManager,
    (source, message, err) => {
      if (err) {
        logger.error(source, message, err);
      } else {
        logger.info(source, message);
      }
    },
    sessionStore
  );

  const defaultWorkspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
  void orchestrator.initializeSessions(defaultWorkspaceRoot);

  const diffReview = new DiffReviewController(orchestrator, worktreeManager);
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
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      webviewProvider.notifyEditorChanged(editor);
    }),
    vscode.window.onDidChangeTextEditorSelection(() => {
      webviewProvider.notifySelectionChanged();
    }),
    vscode.workspace.onDidCreateFiles(() => {
      webviewProvider.notifyWorkspaceFilesChanged();
    }),
    vscode.workspace.onDidDeleteFiles(() => {
      webviewProvider.notifyWorkspaceFilesChanged();
    }),
    vscode.workspace.onDidRenameFiles(() => {
      webviewProvider.notifyWorkspaceFilesChanged();
    }),
    vscode.languages.onDidChangeDiagnostics(() => {
      webviewProvider.notifyDiagnosticsChanged();
    }),

    // Automatically validate and sync manual edits when a user saves a session's plan.md in VS Code
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      const matchedSession = sessionStore.findSessionByPlanFilePath(doc.uri.fsPath);
      if (!matchedSession) {
        return;
      }
      const settings = readFleetSettings();
      try {
        await orchestrator.updateSessionPlanFromMarkdown({
          sessionId: matchedSession.sessionId,
          planMarkdown: doc.getText(),
          maxWorkers: settings.maxWorkers,
        });
        vscode.window.setStatusBarMessage(
          `$(check) Agent Fleet: Synced plan.md for "${matchedSession.title}"`,
          4000
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Agent Fleet plan.md validation failed: ${msg}`);
      }
    }),

    vscode.commands.registerCommand('agentFleet.newSession', async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const title = await vscode.window.showInputBox({
        title: 'Agent Fleet — New Session',
        prompt: 'Optional title for the new Fleet session (leave blank for auto-title)',
        placeHolder: 'e.g. Auth token refresh refactor',
      });
      if (title === undefined) {
        return;
      }
      const settings = readFleetSettings();
      await orchestrator.createSession({
        title: title.trim() || undefined,
        workspaceRoot: workspaceFolder?.uri.fsPath ?? '',
        maxIterations: settings.maxIterations,
        switchTo: true,
      });
      await vscode.commands.executeCommand('agentFleet.dashboard.focus');
    }),

    vscode.commands.registerCommand('agentFleet.switchSession', async () => {
      const summaries = orchestrator.listSessionSummaries();
      if (summaries.length === 0) {
        vscode.window.showInformationMessage('Agent Fleet: No sessions yet.');
        return;
      }
      const activeId = orchestrator.getActiveSession()?.sessionId;
      const picked = await vscode.window.showQuickPick(
        summaries.map((s) => ({
          label: `${s.sessionId === activeId ? '$(check) ' : ''}${s.title}`,
          description: `${s.phase} · ${s.changedFilesCount} file(s)`,
          detail: s.prompt || 'No task prompt yet',
          sessionId: s.sessionId,
        })),
        {
          title: 'Agent Fleet — Switch Session',
          placeHolder: 'Select a session to inspect',
        }
      );
      if (picked) {
        await orchestrator.switchSession(picked.sessionId);
        await vscode.commands.executeCommand('agentFleet.dashboard.focus');
      }
    }),

    vscode.commands.registerCommand('agentFleet.deleteSession', async () => {
      const active = orchestrator.getActiveSession();
      if (!active) {
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Delete session "${active.title}" and discard any unmerged staging worktree changes?`,
        { modal: true },
        'Delete Session'
      );
      if (confirm === 'Delete Session') {
        const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
        await orchestrator.deleteSession(active.sessionId, wsRoot);
      }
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

    vscode.commands.registerCommand('agentFleet.replanSession', async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Agent Fleet: Please open a Git workspace folder first.');
        return;
      }
      const active = orchestrator.getActiveSession();
      if (!active?.runState.prompt) {
        vscode.window.showWarningMessage('Agent Fleet: Active session has no task prompt to re-plan.');
        return;
      }
      const guidance = await vscode.window.showInputBox({
        title: `Re-run Planning — ${active.title}`,
        prompt: 'Optional guidance for the High-Capability Planner (leave blank to re-plan from existing context)',
        placeHolder: 'e.g. Split database layer into a separate worker and add edge-case tests',
      });
      if (guidance === undefined) {
        return;
      }
      await vscode.commands.executeCommand('agentFleet.dashboard.focus');
      const settings = readFleetSettings();
      await orchestrator.replanSession({
        sessionId: active.sessionId,
        workspaceRoot: workspaceFolder.uri.fsPath,
        settings,
        additionalGuidance: guidance.trim() || undefined,
        autoExecute: false,
      });
    }),

    vscode.commands.registerCommand('agentFleet.executePlan', async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Agent Fleet: Please open a Git workspace folder first.');
        return;
      }
      const active = orchestrator.getActiveSession();
      if (!active?.runState.plan) {
        vscode.window.showWarningMessage('Agent Fleet: Active session has no plan to execute.');
        return;
      }
      await vscode.commands.executeCommand('agentFleet.dashboard.focus');
      const settings = readFleetSettings();
      const result = await orchestrator.executeSessionPlan({
        sessionId: active.sessionId,
        workspaceRoot: workspaceFolder.uri.fsPath,
        settings,
      });
      if (result.phase === 'awaiting_review' && settings.autoMerge) {
        await diffReview.mergeStagingToCurrentBranch(active.sessionId);
      }
    }),

    vscode.commands.registerCommand('agentFleet.openPlan', async () => {
      await diffReview.openPlanDocument(undefined, false);
    }),

    vscode.commands.registerCommand('agentFleet.planHistory', async () => {
      const active = orchestrator.getActiveSession();
      if (!active || (active.planVersions?.length ?? 0) === 0) {
        vscode.window.showInformationMessage('Agent Fleet: Active session has no plan versions yet.');
        return;
      }
      const versions = active.planVersions;
      const latestVer = active.currentPlanVersion;
      const picked = await vscode.window.showQuickPick(
        [...versions].reverse().map((pv) => {
          const isCurrent = pv.version === latestVer;
          const iterDesc =
            pv.iterationsUsed.length > 0
              ? pv.iterationsUsed.map((it) => `Run #${it.runNumber} Iter ${it.iteration}`).join(', ')
              : 'Not executed yet';
          return {
            label: `${isCurrent ? '$(check) ' : ''}v${pv.version} — ${formatPlanSourceLabel(pv.source)}${isCurrent ? ' (Active)' : ''}`,
            description: iterDesc,
            detail: pv.reason || pv.plan.summary,
            version: pv.version,
          };
        }),
        {
          title: `Agent Fleet — Plan Versions (${active.title})`,
          placeHolder: 'Select a plan version to open, compare, or restore',
        }
      );
      if (!picked) {
        return;
      }

      const idx = versions.findIndex((v) => v.version === picked.version);
      const prevVer = idx > 0 ? versions[idx - 1].version : null;
      const isHistorical = picked.version !== latestVer;

      interface PlanVersionActionItem extends vscode.QuickPickItem {
        action: 'open' | 'preview' | 'diffPrev' | 'diffActive' | 'restore' | 'history';
      }
      const actions: PlanVersionActionItem[] = [
        {
          label: `$(file) Open Plan v${picked.version} in Editor`,
          action: 'open',
        },
        {
          label: `$(open-preview) Preview Plan v${picked.version} Markdown`,
          action: 'preview',
        },
      ];
      if (prevVer !== null) {
        actions.push({
          label: `$(diff) Compare v${prevVer} ↔ v${picked.version} (Diff)`,
          action: 'diffPrev',
        });
      }
      if (isHistorical) {
        actions.push({
          label: `$(diff) Compare v${picked.version} ↔ Active v${latestVer} (Diff)`,
          action: 'diffActive',
        });
        if (!orchestrator.isSessionRunning(active.sessionId)) {
          actions.push({
            label: `$(history) Restore v${picked.version} as Active Plan (plan.md)`,
            action: 'restore',
          });
        }
      }
      if (versions.length > 1) {
        actions.push({
          label: '$(book) Open Full Plan Version History (plan-history.md)',
          action: 'history',
        });
      }

      const chosen = await vscode.window.showQuickPick(actions, {
        title: `Plan v${picked.version} Actions — ${active.title}`,
        placeHolder: 'Choose an action for this plan version',
      });
      if (!chosen) {
        return;
      }

      switch (chosen.action) {
        case 'open':
          await diffReview.openPlanDocument(active.sessionId, false, picked.version);
          break;
        case 'preview':
          await diffReview.openPlanDocument(active.sessionId, true, picked.version);
          break;
        case 'diffPrev':
          if (prevVer !== null) {
            await diffReview.openPlanVersionDiff(prevVer, picked.version, active.sessionId);
          }
          break;
        case 'diffActive':
          await diffReview.openPlanVersionDiff(picked.version, latestVer, active.sessionId);
          break;
        case 'restore':
          await orchestrator.restoreSessionPlanVersion({
            sessionId: active.sessionId,
            version: picked.version,
          });
          vscode.window.showInformationMessage(
            `Agent Fleet: Restored Plan v${picked.version} as active plan.md.`
          );
          break;
        case 'history':
          await diffReview.openPlanHistoryDocument(active.sessionId, true);
          break;
      }
    }),

    vscode.commands.registerCommand('agentFleet.openEvalReport', async () => {
      await diffReview.openEvalDocument(undefined, true);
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
        // Cancel any active LLM/worker run; persisted session staging worktrees remain intact across reloads.
        orchestrator.cancel();
      },
    }
  );
}

export function deactivate(): void {
  // Handled by context.subscriptions disposables
}
