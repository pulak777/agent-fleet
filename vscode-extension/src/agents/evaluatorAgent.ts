import type {
  EvalVerdict,
  ExecutionPlan,
  GateResult,
  LmClient,
  LmResponse,
  RoundRecord,
  WorkerRunReport,
} from '../types';
import { parseEvalVerdict } from './jsonParser';
import { buildEvaluatorSystemPrompt, buildEvaluatorUserPrompt } from './prompts';

export interface EvaluatorRunOptions {
  lmClient: LmClient;
  userPrompt: string;
  plan: ExecutionPlan;
  workers: WorkerRunReport[];
  gateResult: GateResult;
  roundHistory: RoundRecord[];
  modelId?: string;
  signal?: AbortSignal;
}

export interface EvaluatorRunResult {
  verdict: EvalVerdict;
  response: LmResponse;
}

/**
 * High-Capability Evaluator agent.
 * Runs on both failed gates (diagnosing root causes & emitting targeted worker feedback)
 * and passing gates (verifying diff & test quality against the plan before approval).
 */
export async function runEvaluatorAgent(options: EvaluatorRunOptions): Promise<EvaluatorRunResult> {
  const response = await options.lmClient.sendRequest({
    role: 'evaluator',
    tier: 'high',
    modelId: options.modelId,
    systemPrompt: buildEvaluatorSystemPrompt(),
    userPrompt: buildEvaluatorUserPrompt({
      userPrompt: options.userPrompt,
      plan: options.plan,
      workers: options.workers,
      gateResult: options.gateResult,
      roundHistory: options.roundHistory,
    }),
    maxToolRounds: 0,
    signal: options.signal,
  });

  try {
    const verdict = parseEvalVerdict(response.text, options.gateResult.succeeded);
    return { verdict, response };
  } catch (err) {
    // Graceful fallback if model returned non-JSON text
    const fallbackVerdict: EvalVerdict = {
      approved: false,
      score: 0,
      summary: `Evaluator response could not be parsed as JSON (${err instanceof Error ? err.message : String(err)}).`,
      issues: [response.text.slice(0, 500)],
      feedbackByWorker: Object.fromEntries(
        options.workers.map((w) => [w.workerId, response.text.slice(0, 1500)])
      ),
    };
    return { verdict: fallbackVerdict, response };
  }
}
