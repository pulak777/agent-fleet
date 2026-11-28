import { makeWorkerTools } from '../tools/workerTools';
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
  modelId?: string;
  signal?: AbortSignal;
  onToolCall?: (workerId: string, toolName: string, input: Record<string, unknown>) => void;
}

export interface WorkerAgentResult {
  report: WorkerRunReport;
  response?: LmResponse;
}

/**
 * Lower-Capability Worker agent locked to its own isolated Git worktree and `ownedPaths`.
 */
export async function runWorkerAgent(options: WorkerAgentRunOptions): Promise<WorkerAgentResult> {
  const { subtask, branch, worktreePath } = options;
  let committed = false;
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
    const response = await options.lmClient.sendRequest({
      role: 'worker',
      tier: 'low',
      modelId: options.modelId,
      systemPrompt: buildWorkerSystemPrompt(subtask, branch),
      userPrompt: buildWorkerUserPrompt({
        plan: options.plan,
        subtask,
        iteration: options.iteration,
        evaluatorFeedback: options.evaluatorFeedback,
      }),
      tools,
      maxToolRounds: 20,
      signal: options.signal,
      onToolCall: (toolName, input) => {
        toolCalls += 1;
        lastTool = toolName;
        options.onToolCall?.(subtask.id, toolName, input);
      },
    });

    // Safety net: if the worker forgot to call commit_worktree (or exited after a compile error),
    // auto-commit any remaining owned changes so partial work is preserved for the Gate/Evaluator.
    if (!committed) {
      const commitTool = tools.find((t) => t.name === 'commit_worktree');
      if (commitTool) {
        const res = await commitTool.execute({
          message: `chore(${subtask.id}): auto-commit worker changes (iter ${options.iteration})`,
          _skipCompileCheck: true,
        });
        if (res.status === 'committed') {
          committed = true;
        }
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
        summary: response.text.trim() || 'Completed subtask.',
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
