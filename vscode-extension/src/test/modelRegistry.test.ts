import { describe, expect, it } from 'vitest';
import {
  classifyModelTier,
  selectDefaultModelForRole,
} from '../models/modelRegistry';
import type { ModelDescriptor } from '../types';

const SAMPLE_MODELS: ModelDescriptor[] = [
  {
    id: 'copilot:claude-3.7-sonnet',
    name: 'Claude 3.7 Sonnet',
    vendor: 'copilot',
    family: 'claude-3.7-sonnet',
    version: '1',
    maxInputTokens: 200000,
    suggestedTier: 'high',
  },
  {
    id: 'copilot:claude-3.5-haiku',
    name: 'Claude 3.5 Haiku',
    vendor: 'copilot',
    family: 'claude-3.5-haiku',
    version: '1',
    maxInputTokens: 200000,
    suggestedTier: 'low',
  },
  {
    id: 'copilot:gpt-4o-mini',
    name: 'GPT-4o mini',
    vendor: 'copilot',
    family: 'gpt-4o-mini',
    version: '1',
    maxInputTokens: 128000,
    suggestedTier: 'low',
  },
  {
    id: 'copilot:gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    vendor: 'copilot',
    family: 'gemini-2.5-flash',
    version: '1',
    maxInputTokens: 1000000,
    suggestedTier: 'low',
  },
  {
    id: 'copilot:claude-opus-4',
    name: 'Claude Opus 4',
    vendor: 'copilot',
    family: 'claude-opus-4',
    version: '1',
    maxInputTokens: 200000,
    suggestedTier: 'high',
  },
];

describe('modelRegistry', () => {
  it('classifies frontier models as high tier and fast/mini models as low tier', () => {
    expect(classifyModelTier({ id: 'claude-opus-4', family: 'claude-opus', name: 'Claude Opus 4' })).toBe('high');
    expect(classifyModelTier({ id: 'gemini-2.5-pro', family: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' })).toBe('high');
    expect(classifyModelTier({ id: 'gpt-5', family: 'gpt-5', name: 'GPT-5' })).toBe('high');

    expect(classifyModelTier({ id: 'gpt-4o-mini', family: 'gpt-4o-mini', name: 'GPT-4o mini' })).toBe('low');
    expect(classifyModelTier({ id: 'claude-3.5-haiku', family: 'haiku', name: 'Claude Haiku' })).toBe('low');
    expect(classifyModelTier({ id: 'gemini-2.5-flash', family: 'flash', name: 'Gemini Flash' })).toBe('low');
  });

  it('auto-selects highest capability model for planner & evaluator and fast model for worker', () => {
    const planner = selectDefaultModelForRole(SAMPLE_MODELS, 'planner');
    const evaluator = selectDefaultModelForRole(SAMPLE_MODELS, 'evaluator');
    const worker = selectDefaultModelForRole(SAMPLE_MODELS, 'worker');

    expect(planner?.id).toBe('copilot:claude-opus-4');
    expect(evaluator?.id).toBe('copilot:claude-opus-4');
    expect(worker?.suggestedTier).toBe('low');
    expect(worker?.id).toBe('copilot:gemini-2.5-flash');
  });

  it('respects explicit user-configured model overrides', () => {
    const picked = selectDefaultModelForRole(
      SAMPLE_MODELS,
      'worker',
      'copilot:claude-3.5-haiku'
    );
    expect(picked?.id).toBe('copilot:claude-3.5-haiku');
  });
});
