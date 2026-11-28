import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { extractCodeSignatures } from '../models/contextCompactor';
import { isPathOwnedByWorker } from '../tools/pathGuard';
import { listWorktreeFiles, makeWorkerTools } from '../tools/workerTools';
import type { ExecutionPlan, LmClient, LmResponse, Subtask, WorkerRunReport } from '../types';
import { buildWorkerSystemPrompt, buildWorkerUserPrompt } from './prompts';

export interface WorkerAgentRunOptions {
  lmClient: LmClient;
  plan: ExecutionPlan;
  subtask: Subtask;
  branch: string;
  worktreePath: string;
  iteration: number;
  evaluatorFeedback?: string;
  testTimeoutMs: number;
  maxToolRounds?: number;
  modelId?: string;
  signal?: AbortSignal;
  onToolCall?: (workerId: string, toolName: string, input: Record<string, unknown>) => void;
}

export interface WorkerAgentResult {
  report: WorkerRunReport;
  response?: LmResponse;
}

/**
 * Deterministically inspects existing files inside the worktree matching `ownedPaths` (0 LLM tokens)
 * so workers start Round 1 knowing whether their owned files already exist (with line counts and
 * top-level signatures) or are brand-new files to create directly with `write_file`.
 */
async function buildWorkerOwnedSnapshot(
  worktreePath: string,
  ownedPaths: string[]
): Promise<string> {
  try {
    const root = path.resolve(worktreePath);
    const allFiles = await listWorktreeFiles(root, root, 300);
    const matching = allFiles.filter((f) => isPathOwnedByWorker(f, ownedPaths));
    if (matching.length === 0) {
      return `Existing files matching your ownedPaths: (none on disk yet — create your target file(s) directly with \`write_file\`; no need to call \`read_file\` on non-existent target paths).`;
    }

    const lines: string[] = ['Existing files matching your ownedPaths (pre-indexed):'];
    for (const rel of matching.slice(0, 8)) {
      try {
        const content = await fs.readFile(path.join(root, rel), 'utf8');
        const lineCount = content.split(/\r?\n/).length;
        const sigs = extractCodeSignatures(content, 6);
        const sigPart = sigs.length > 0 ? ` | ${sigs.join('; ')}` : '';
        lines.push(`- ${rel} (${lineCount} lines${sigPart})`);
      } catch {
        lines.push(`- ${rel}`);
      }
    }
    if (matching.length > 8) {
      lines.push(`- ... (+${matching.length - 8} more owned file(s))`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * Lower-Capability Worker agent locked to its own isolated Git worktree and `ownedPaths`.
 */
export async function runWorkerAgent(options: WorkerAgentRunOptions): Promise<WorkerAgentResult> {
  const { subtask, branch, worktreePath } = options;
  const maxToolRounds = options.maxToolRounds ?? 35;
  let committed = false;
  let autoCommitted = false;
  const tools = makeWorkerTools({
    worktreeDir: worktreePath,
    branchName: branch,
    ownedPaths: subtask.ownedPaths,
    testTimeoutMs: options.testTimeoutMs,
    onCommitted: () => {
      committed = true;
    },
  });

  let lastTool: string | undefined;
  let toolCalls = 0;

  try {
    const ownedFilesSnapshot = await buildWorkerOwnedSnapshot(worktreePath, subtask.ownedPaths);
    const response = await options.lmClient.sendRequest({
      role: 'worker',
      tier: 'low',
      label: subtask.id,
      modelId: options.modelId,
      systemPrompt: buildWorkerSystemPrompt(subtask, branch),
      userPrompt: buildWorkerUserPrompt({
        plan: options.plan,
        subtask,
        iteration: options.iteration,
        evaluatorFeedback: options.evaluatorFeedback,
        ownedFilesSnapshot,
      }),
      tools,
      maxToolRounds,
      signal: options.signal,
      onToolCall: (toolName, input) => {
        toolCalls += 1;
        lastTool = toolName;
        options.onToolCall?.(subtask.id, toolName, input);
      },
    });

    // Safety net: if the worker forgot to call commit_worktree (or exited after hitting tool round limit),
    // auto-commit any remaining owned changes so partial/completed work is preserved for the Gate/Evaluator.
    if (!committed) {
      const commitTool = tools.find((t) => t.name === 'commit_worktree');
      if (commitTool) {
        const res = await commitTool.execute({
          message: `chore(${subtask.id}): auto-commit worker changes (iter ${options.iteration})`,
          _skipCompileCheck: true,
        });
        if (res.status === 'committed') {
          committed = true;
          autoCommitted = true;
        }
      }
    }

    // If the worker burned through its entire tool-round budget without modifying ANY owned files,
    // surface an explicit failure so the Gate & Evaluator trigger targeted recovery instead of
    // silently treating 0 changes as a completed run.
    if (!committed && response.hitToolRoundLimit) {
      return {
        response,
        report: {
          workerId: subtask.id,
          role: subtask.role,
          branch,
          worktreePath,
          ownedPaths: subtask.ownedPaths,
          status: 'failed',
          summary: '',
          toolCalls,
          lastTool,
          error:
            `Worker "${subtask.id}" exhausted its tool-round budget (${maxToolRounds} rounds, ${toolCalls} tool calls) without modifying any owned files [${subtask.ownedPaths.join(', ')}]. ` +
            `Avoid broad read-only exploration; write/edit your owned files directly and call commit_worktree.`,
        },
      };
    }

    let summary = response.text.trim();
    if (committed && response.hitToolRoundLimit) {
      if (!summary || /no final changes|tool call limit/i.test(summary)) {
        summary = autoCommitted
          ? `Auto-committed owned file edits after reaching tool-round limit (${maxToolRounds} rounds).`
          : `Committed owned file changes before reaching tool-round limit (${maxToolRounds} rounds).`;
      } else if (autoCommitted) {
        summary = `${summary} (Owned edits on disk were auto-committed.)`;
      }
    }

    return {
      response,
      report: {
        workerId: subtask.id,
        role: subtask.role,
        branch,
        worktreePath,
        ownedPaths: subtask.ownedPaths,
        status: committed ? 'committed' : 'no_changes',
        summary: summary || 'Completed subtask.',
        toolCalls,
        lastTool,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      report: {
        workerId: subtask.id,
        role: subtask.role,
        branch,
        worktreePath,
        ownedPaths: subtask.ownedPaths,
        status: 'failed',
        summary: '',
        toolCalls,
        lastTool,
        error: message,
      },
    };
  }
}
