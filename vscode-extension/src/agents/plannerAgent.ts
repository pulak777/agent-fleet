import type { DetectedTestRunner } from '../git/gitRunner';
import { findOwnedPathOverlaps } from '../tools/pathGuard';
import { buildWorkspaceRepoMap, makePlannerTools } from '../tools/plannerTools';
import type { ExecutionPlan, LmClient, LmResponse } from '../types';
import { parseExecutionPlan } from './jsonParser';
import { buildPlannerSystemPrompt } from './prompts';

export interface PlannerRunOptions {
  lmClient: LmClient;
  workspaceRoot: string;
  userPrompt: string;
  contextSnippets?: string[];
  maxWorkers: number;
  detectedTestCommand: string;
  detectedRunners?: DetectedTestRunner[];
  modelId?: string;
  signal?: AbortSignal;
  onToolCall?: (toolName: string, input: Record<string, unknown>) => void;
  onLog?: (message: string) => void;
}

export interface PlannerRunResult {
  plan: ExecutionPlan;
  response: LmResponse;
  totalInputTokens: number;
  totalOutputTokens: number;
  calls: number;
}

/**
 * High-Capability Planner agent that inspects the workspace with read-only tools and
 * produces a validated, disjoint, task-allocated ExecutionPlan.
 */
export async function runPlannerAgent(options: PlannerRunOptions): Promise<PlannerRunResult> {
  const systemPrompt = buildPlannerSystemPrompt(
    options.maxWorkers,
    options.detectedTestCommand,
    options.detectedRunners
  );
  const tools = makePlannerTools(options.workspaceRoot);

  // Pre-inject a deterministic 0-LLM-token repo tree + symbol digest on Round 1
  // so the High-Tier Planner avoids burning discovery rounds on list_files/search_text.
  const repoMap = await buildWorkspaceRepoMap(options.workspaceRoot);
  const repoMapBlock = repoMap
    ? `\n\n# Workspace File Tree & Symbol Map (Pre-Indexed)\n${repoMap}`
    : '';

  const contextBlock =
    options.contextSnippets && options.contextSnippets.length > 0
      ? `\n\n# Attached Editor Context\n${options.contextSnippets.join('\n\n')}`
      : '';

  let userPrompt = `${options.userPrompt}${repoMapBlock}${contextBlock}`;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let calls = 0;
  let lastError = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await options.lmClient.sendRequest({
      role: 'planner',
      tier: 'high',
      modelId: options.modelId,
      systemPrompt,
      userPrompt,
      tools,
      maxToolRounds: 16,
      onToolCall: options.onToolCall,
      signal: options.signal,
    });

    totalInputTokens += response.inputTokens;
    totalOutputTokens += response.outputTokens;
    calls += 1;

    try {
      const plan = parseExecutionPlan(
        response.text,
        options.detectedTestCommand,
        options.maxWorkers
      );
      const overlaps = findOwnedPathOverlaps(plan.subtasks);
      if (overlaps.length > 0) {
        throw new Error(`Overlapping ownedPaths detected: ${overlaps.join('; ')}`);
      }
      return { plan, response, totalInputTokens, totalOutputTokens, calls };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      const preview = response.text.trim().slice(0, 220).replace(/\s+/g, ' ');
      options.onLog?.(
        `Attempt ${attempt}/2 rejected (${lastError}). Response length ${response.text.length} chars. Response preview: "${preview || '<empty>'}"`
      );
      userPrompt =
        `${options.userPrompt}${repoMapBlock}${contextBlock}\n\n` +
        `Your previous plan was rejected due to a schema or ownership error: ${lastError}\n` +
        `Please return ONLY a valid JSON ExecutionPlan with strictly disjoint ownedPaths.`;
    }
  }

  throw new Error(`Planner failed to produce a valid disjoint ExecutionPlan: ${lastError}`);
}
