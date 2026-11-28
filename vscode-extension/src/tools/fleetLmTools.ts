import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FleetOrchestrator } from '../agents/fleetOrchestrator';
import type { VsCodeModelCatalog } from '../models/lmClient';
import { selectDefaultModelForRole } from '../models/modelRegistry';
import { readFleetSettings } from '../settings';
import type { DiffReviewController } from '../ui/diffReview';

interface FleetTaskInput {
  task: string;
  contextFiles?: string[];
}

interface EmptyInput {
  [key: string]: never;
}

async function collectContextSnippets(
  workspaceRoot: string,
  contextFiles?: string[]
): Promise<string[]> {
  const snippets: string[] = [];

  if (Array.isArray(contextFiles)) {
    for (const filePath of contextFiles) {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        continue;
      }
      const absPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(workspaceRoot, filePath);
      const rel = path.relative(workspaceRoot, absPath).replace(/\\/g, '/');
      if (rel.startsWith('..')) {
        continue;
      }
      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
        snippets.push(`File: ${rel}\n\`\`\`\n${doc.getText().slice(0, 6000)}\n\`\`\``);
      } catch {
        // Ignore unreadable paths
      }
    }
  }

  // Fall back to active editor selection/file if no explicit context files were supplied
  if (snippets.length === 0 && vscode.window.activeTextEditor) {
    const editor = vscode.window.activeTextEditor;
    const rel = path.relative(workspaceRoot, editor.document.uri.fsPath).replace(/\\/g, '/');
    if (!rel.startsWith('..')) {
      const sel = editor.selection;
      if (!sel.isEmpty) {
        snippets.push(
          `Active Selection in ${rel}:\n\`\`\`\n${editor.document.getText(sel).slice(0, 4000)}\n\`\`\``
        );
      } else {
        snippets.push(`Active Open File: ${rel}`);
      }
    }
  }

  return snippets;
}

function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

async function executeFleetTask(options: {
  input: FleetTaskInput;
  planOnly: boolean;
  token: vscode.CancellationToken;
  orchestrator: FleetOrchestrator;
  diffReview: DiffReviewController;
}): Promise<vscode.LanguageModelToolResult> {
  const { input, planOnly, token, orchestrator, diffReview } = options;

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    return textResult('No Git workspace folder is open. Please open a workspace folder first.');
  }

  const prompt = (input.task ?? '').trim();
  if (!prompt) {
    return textResult('Please provide a non-empty coding task description.');
  }

  const settings = readFleetSettings();
  const contextSnippets = await collectContextSnippets(
    workspaceFolder.uri.fsPath,
    input.contextFiles
  );

  const abortController = new AbortController();
  const cancelSub = token.onCancellationRequested(() => abortController.abort());

  try {
    const finalState = await orchestrator.run({
      prompt,
      workspaceRoot: workspaceFolder.uri.fsPath,
      settings,
      contextSnippets,
      planOnly,
      signal: abortController.signal,
    });

    const sections: string[] = [];

    if (finalState.plan) {
      const activeSession = orchestrator.getActiveSession();
      const verTag = activeSession?.currentPlanVersion
        ? ` · v${activeSession.currentPlanVersion}`
        : '';
      sections.push(
        [
          `### Execution Plan (${finalState.plan.subtasks.length} Parallel Workers${verTag})`,
          activeSession ? `_Session_: **${activeSession.title}** (\`${activeSession.sessionId}\`)` : '',
          finalState.plan.summary,
          '',
          ...finalState.plan.subtasks.map(
            (s) => `- **${s.id}** (${s.role}): \`${s.ownedPaths.join(', ')}\``
          ),
          activeSession?.planFilePath ? `\nSaved plan artifact: \`${activeSession.planFilePath}\`` : '',
        ]
          .filter((line) => line !== undefined)
          .join('\n')
      );
    }

    if (planOnly) {
      return textResult(sections.join('\n\n') || 'Plan generation completed with no subtasks.');
    }

    if (finalState.phase === 'awaiting_review') {
      const t = finalState.telemetry;
      sections.push(
        [
          `### Evaluator Approved (Score: ${(finalState.lastVerdict?.score ?? 1).toFixed(2)})`,
          finalState.lastVerdict?.summary ?? '',
          '',
          `**Changed Files (${finalState.changedFiles.length})**:`,
          ...finalState.changedFiles.map((f) => `- \`[${f.status}]\` \`${f.path}\``),
          '',
          `**Tier Telemetry**: ${t.offloadPercent}% offloaded to low-tier workers (${t.lowTierTokens.toLocaleString()} low-tier vs ${t.highTierTokens.toLocaleString()} high-tier tokens).`,
          '',
          settings.autoMerge
            ? 'Auto-merge is enabled: staging changes are being merged into the current branch.'
            : 'Changes are staged in an isolated worktree. Use the Agent Fleet sidebar or run `Agent Fleet: Inspect Staged Diff` / `#fleetReview` to review, merge, apply, or discard.',
        ].join('\n')
      );

      if (settings.autoMerge) {
        await diffReview.mergeStagingToCurrentBranch();
      }
    } else if (finalState.phase === 'halted') {
      sections.push(
        `### Fleet Halted After ${finalState.maxIterations} Iterations\nYour workspace was left untouched. Last Evaluator summary:\n> ${finalState.lastVerdict?.summary ?? 'No verdict.'}`
      );
    } else if (finalState.phase === 'error') {
      sections.push(`### Fleet Error\n\`${finalState.errorMessage}\``);
    } else if (finalState.phase === 'cancelled') {
      sections.push('Run cancelled and ephemeral worktrees cleaned up.');
    }

    return textResult(sections.join('\n\n'));
  } finally {
    cancelSub.dispose();
  }
}

export function registerFleetLanguageModelTools(options: {
  orchestrator: FleetOrchestrator;
  catalog: VsCodeModelCatalog;
  diffReview: DiffReviewController;
}): vscode.Disposable {
  const { orchestrator, catalog, diffReview } = options;

  const runTool = vscode.lm.registerTool<FleetTaskInput>('agentFleet_run', {
    prepareInvocation(opts) {
      const preview = (opts.input.task ?? '').trim().slice(0, 140);
      return {
        invocationMessage: `Running Agent Fleet pipeline: ${preview}`,
        confirmationMessages: {
          title: 'Run Agent Fleet',
          message: new vscode.MarkdownString(
            `Plan, execute in isolated parallel Git worktrees, test, and evaluate:\n\n> ${preview}`
          ),
        },
      };
    },
    invoke(opts, token) {
      return executeFleetTask({
        input: opts.input,
        planOnly: false,
        token,
        orchestrator,
        diffReview,
      });
    },
  });

  const planTool = vscode.lm.registerTool<FleetTaskInput>('agentFleet_plan', {
    prepareInvocation(opts) {
      const preview = (opts.input.task ?? '').trim().slice(0, 140);
      return {
        invocationMessage: `Planning Agent Fleet subtasks: ${preview}`,
      };
    },
    invoke(opts, token) {
      return executeFleetTask({
        input: opts.input,
        planOnly: true,
        token,
        orchestrator,
        diffReview,
      });
    },
  });

  const reviewTool = vscode.lm.registerTool<EmptyInput>('agentFleet_review', {
    prepareInvocation() {
      return {
        invocationMessage: 'Opening native diff review for staged Agent Fleet changes...',
      };
    },
    async invoke() {
      await diffReview.openAllDiffs();
      const state = orchestrator.getState();
      if (state.changedFiles.length === 0) {
        return textResult('No staged Agent Fleet changes are currently available to review.');
      }
      return textResult(
        [
          `Opened native diff review for ${state.changedFiles.length} staged file(s):`,
          ...state.changedFiles.map((f) => `- \`[${f.status}]\` \`${f.path}\``),
          '',
          'Use the Agent Fleet sidebar commands to Merge, Apply to Working Tree, or Discard.',
        ].join('\n')
      );
    },
  });

  const modelsTool = vscode.lm.registerTool<EmptyInput>('agentFleet_models', {
    prepareInvocation() {
      return {
        invocationMessage: 'Checking configured Agent Fleet tier models...',
      };
    },
    async invoke() {
      const models = await catalog.listModels();
      const settings = readFleetSettings();
      const planner = selectDefaultModelForRole(models, 'planner', settings.plannerModelId);
      const evaluator = selectDefaultModelForRole(models, 'evaluator', settings.evaluatorModelId);
      const worker = selectDefaultModelForRole(models, 'worker', settings.workerModelId);

      return textResult(
        [
          '### Agent Fleet Tiered Models (`vscode.lm`)',
          `- **Planner (High Tier)**: \`${planner?.name ?? 'None'}\` (${planner?.id ?? 'unconfigured'})`,
          `- **Evaluator (High Tier)**: \`${evaluator?.name ?? 'None'}\` (${evaluator?.id ?? 'unconfigured'})`,
          `- **Workers (Low Tier)**: \`${worker?.name ?? 'None'}\` (${worker?.id ?? 'unconfigured'})`,
          '',
          `Available models discovered: **${models.length}**. Run \`Agent Fleet: Configure Tier Models\` or use the **Agent Fleet** sidebar panel to change models for any tier.`,
        ].join('\n')
      );
    },
  });

  return vscode.Disposable.from(runTool, planTool, reviewTool, modelsTool);
}
