import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FleetOrchestrator } from '../agents/fleetOrchestrator';
import type { VsCodeModelCatalog } from '../models/lmClient';
import { selectDefaultModelForRole } from '../models/modelRegistry';
import { readFleetSettings } from '../settings';
import type { DiffReviewController } from './diffReview';

async function extractChatContextSnippets(
  request: vscode.ChatRequest,
  workspaceRoot: string
): Promise<string[]> {
  const snippets: string[] = [];

  for (const ref of request.references) {
    if (ref.value instanceof vscode.Uri) {
      try {
        const doc = await vscode.workspace.openTextDocument(ref.value);
        const rel = path.relative(workspaceRoot, ref.value.fsPath).replace(/\\/g, '/');
        snippets.push(`File: ${rel}\n\`\`\`\n${doc.getText().slice(0, 6000)}\n\`\`\``);
      } catch {
        // ignore unreadable references
      }
    } else if (ref.value instanceof vscode.Location) {
      try {
        const doc = await vscode.workspace.openTextDocument(ref.value.uri);
        const rel = path.relative(workspaceRoot, ref.value.uri.fsPath).replace(/\\/g, '/');
        const text = doc.getText(ref.value.range);
        snippets.push(
          `Selection in ${rel} (lines ${ref.value.range.start.line + 1}-${ref.value.range.end.line + 1}):\n\`\`\`\n${text.slice(0, 4000)}\n\`\`\``
        );
      } catch {
        // ignore unreadable locations
      }
    }
  }

  // Also include active editor selection if no explicit references were attached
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

export function registerFleetChatParticipant(options: {
  context: vscode.ExtensionContext;
  orchestrator: FleetOrchestrator;
  catalog: VsCodeModelCatalog;
  diffReview: DiffReviewController;
}): vscode.Disposable {
  const { orchestrator, catalog, diffReview } = options;

  const handler: vscode.ChatRequestHandler = async (
    request,
    _chatContext,
    stream,
    token
  ): Promise<vscode.ChatResult> => {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      stream.markdown('Please open a Git workspace folder before running `@fleet`.');
      return {};
    }

    if (request.command === 'models') {
      const models = await catalog.listModels();
      const settings = readFleetSettings();
      const planner = selectDefaultModelForRole(models, 'planner', settings.plannerModelId);
      const evaluator = selectDefaultModelForRole(models, 'evaluator', settings.evaluatorModelId);
      const worker = selectDefaultModelForRole(models, 'worker', settings.workerModelId);

      stream.markdown(
        [
          '### Agent Fleet Tiered Models (`vscode.lm`)',
          `- **Planner (High Tier)**: \`${planner?.name ?? 'None'}\` (${planner?.id ?? 'unconfigured'})`,
          `- **Evaluator (High Tier)**: \`${evaluator?.name ?? 'None'}\` (${evaluator?.id ?? 'unconfigured'})`,
          `- **Workers (Low Tier)**: \`${worker?.name ?? 'None'}\` (${worker?.id ?? 'unconfigured'})`,
          '',
          `Available models discovered: **${models.length}**. Use the **Agent Fleet** sidebar panel to switch models for any tier.`,
        ].join('\n')
      );
      stream.button({
        command: 'agentFleet.selectModels',
        title: 'Configure Tier Models',
      });
      return {};
    }

    if (request.command === 'review') {
      await diffReview.openAllDiffs();
      stream.markdown('Opened native diff review for staged fleet changes.');
      return {};
    }

    const prompt = request.prompt.trim();
    if (!prompt) {
      stream.markdown(
        'Provide a coding task, e.g. `@fleet Add input validation to auth.ts and unit tests`.'
      );
      return {};
    }

    const settings = readFleetSettings();
    const planOnly = request.command === 'plan';
    const contextSnippets = await extractChatContextSnippets(request, workspaceFolder.uri.fsPath);

    const abortController = new AbortController();
    const cancelSub = token.onCancellationRequested(() => abortController.abort());

    let lastPhase = '';
    const stateSub = orchestrator.onDidChangeState((s) => {
      if (s.phase !== lastPhase) {
        lastPhase = s.phase;
        if (s.phase === 'planning') {
          stream.progress('High-tier Planner inspecting workspace & partitioning subtasks...');
        } else if (s.phase === 'workers_running') {
          stream.progress(
            `Iteration ${s.iteration}/${s.maxIterations}: Running ${s.workers.length} low-tier worker(s) in parallel worktrees...`
          );
        } else if (s.phase === 'merge_gate') {
          stream.progress('Deterministic Merge & Test Gate running in staging worktree...');
        } else if (s.phase === 'evaluating') {
          stream.progress('High-tier Evaluator reviewing staged diff & test quality...');
        }
      }
    });

    try {
      const finalState = await orchestrator.run({
        prompt,
        workspaceRoot: workspaceFolder.uri.fsPath,
        settings,
        contextSnippets,
        planOnly,
        signal: abortController.signal,
      });

      if (finalState.plan) {
        stream.markdown(
          [
            `### Execution Plan (${finalState.plan.subtasks.length} Parallel Workers)`,
            finalState.plan.summary,
            '',
            ...finalState.plan.subtasks.map(
              (s) => `- **${s.id}** (${s.role}): \`${s.ownedPaths.join(', ')}\``
            ),
            '',
          ].join('\n')
        );
      }

      if (planOnly) {
        return {};
      }

      if (finalState.phase === 'awaiting_review') {
        const t = finalState.telemetry;
        stream.markdown(
          [
            `### Evaluator Approved (Score: ${(finalState.lastVerdict?.score ?? 1).toFixed(2)})`,
            finalState.lastVerdict?.summary ?? '',
            '',
            `**Changed Files (${finalState.changedFiles.length})**:`,
            ...finalState.changedFiles.map((f) => `- \`[${f.status}]\` \`${f.path}\``),
            '',
            `**Tier Telemetry**: ${t.offloadPercent}% offloaded to low-tier workers (${t.lowTierTokens.toLocaleString()} low-tier vs ${t.highTierTokens.toLocaleString()} high-tier tokens).`,
          ].join('\n')
        );

        stream.button({ command: 'agentFleet.openDiff', title: 'Inspect Diff' });
        stream.button({ command: 'agentFleet.mergeStaging', title: 'Merge to Current Branch' });
        stream.button({
          command: 'agentFleet.applyToWorkingTree',
          title: 'Apply to Working Tree',
        });
        stream.button({ command: 'agentFleet.discardStaging', title: 'Discard' });

        if (settings.autoMerge) {
          await diffReview.mergeStagingToCurrentBranch();
        }
      } else if (finalState.phase === 'halted') {
        stream.markdown(
          `### Fleet Halted After ${finalState.maxIterations} Iterations\nYour workspace was left untouched. Last Evaluator summary:\n> ${finalState.lastVerdict?.summary ?? 'No verdict.'}`
        );
      } else if (finalState.phase === 'error') {
        stream.markdown(`### Fleet Error\n\`${finalState.errorMessage}\``);
      } else if (finalState.phase === 'cancelled') {
        stream.markdown('Run cancelled and ephemeral worktrees cleaned up.');
      }

      return {};
    } finally {
      stateSub();
      cancelSub.dispose();
    }
  };

  const participant = vscode.chat.createChatParticipant('agent-fleet.fleet', handler);
  participant.iconPath = vscode.Uri.joinPath(options.context.extensionUri, 'media', 'fleet-icon.svg');
  return participant;
}
