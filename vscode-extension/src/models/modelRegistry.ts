import type { ModelDescriptor, ModelRole, ModelTier } from '../types';

/**
 * Patterns used to score available vscode.lm models into high-capability (Planner/Evaluator)
 * vs. lower-capability / fast (Worker) tiers when the user leaves model settings blank.
 */
const HIGH_CAPABILITY_PATTERNS: Array<{ pattern: RegExp; score: number }> = [
  { pattern: /opus/i, score: 100 },
  { pattern: /o3(?!-mini)/i, score: 96 },
  { pattern: /o1(?!-mini)/i, score: 92 },
  { pattern: /gpt-5(?!-mini|-nano)/i, score: 95 },
  { pattern: /sonnet/i, score: 90 },
  { pattern: /gemini-2\.5-pro|gemini-3|gemini-4-carbon|gemini-pro/i, score: 88 },
  { pattern: /gpt-4\.1(?!-mini|-nano)/i, score: 84 },
  { pattern: /gpt-4o(?!-mini)/i, score: 80 },
];

const LOW_CAPABILITY_PATTERNS: Array<{ pattern: RegExp; score: number }> = [
  { pattern: /\bnano\b/i, score: 100 },
  { pattern: /\bflash-lite\b|\bflash\b/i, score: 95 },
  { pattern: /\bhaiku\b/i, score: 92 },
  { pattern: /\bgpt-4o-mini\b|\bgpt-4\.1-mini\b|\bgpt-5-mini\b|\bo3-mini\b|\bo1-mini\b|(?<![a-z])mini\b/i, score: 90 },
  { pattern: /\bhydrogen\b|\bsmall\b|\bfast\b|\b7b\b|\b8b\b|\bcoder\b/i, score: 85 },
];

export function scoreHighCapability(model: Pick<ModelDescriptor, 'id' | 'family' | 'name'>): number {
  const haystack = `${model.id} ${model.family} ${model.name}`;
  for (const { pattern, score } of LOW_CAPABILITY_PATTERNS) {
    if (pattern.test(haystack)) {
      return Math.max(10, 40 - score * 0.2);
    }
  }
  for (const { pattern, score } of HIGH_CAPABILITY_PATTERNS) {
    if (pattern.test(haystack)) {
      return score;
    }
  }
  return 50;
}

export function scoreLowCapability(model: Pick<ModelDescriptor, 'id' | 'family' | 'name'>): number {
  const haystack = `${model.id} ${model.family} ${model.name}`;
  for (const { pattern, score } of LOW_CAPABILITY_PATTERNS) {
    if (pattern.test(haystack)) {
      return score;
    }
  }
  for (const { pattern, score } of HIGH_CAPABILITY_PATTERNS) {
    if (pattern.test(haystack)) {
      return Math.max(5, 35 - score * 0.25);
    }
  }
  return 45;
}

export function classifyModelTier(model: Pick<ModelDescriptor, 'id' | 'family' | 'name'>): ModelTier {
  return scoreLowCapability(model) > scoreHighCapability(model) ? 'low' : 'high';
}

export function selectDefaultModelForRole(
  models: ModelDescriptor[],
  role: ModelRole,
  configuredModelId?: string
): ModelDescriptor | undefined {
  if (models.length === 0) {
    return undefined;
  }

  if (configuredModelId && configuredModelId.trim()) {
    const exact = models.find(
      (m) => m.id === configuredModelId || m.family === configuredModelId || m.name === configuredModelId
    );
    if (exact) {
      return exact;
    }
  }

  const sorted = [...models].sort((a, b) => {
    if (role === 'worker') {
      return scoreLowCapability(b) - scoreLowCapability(a) || a.name.localeCompare(b.name);
    }
    return scoreHighCapability(b) - scoreHighCapability(a) || a.name.localeCompare(b.name);
  });

  return sorted[0];
}
