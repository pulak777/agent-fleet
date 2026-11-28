import { describe, expect, it } from 'vitest';
import {
  parsePlanFromMarkdown,
  serializeEvalReportsToMarkdown,
  serializePlanHistoryToMarkdown,
  serializePlanToMarkdown,
  stampPlanVersionInMarkdown,
  stripPlanVersionHeader,
} from '../sessions/markdownArtifacts';
import type { EvalReportRecord, ExecutionPlan, PlanVersionRecord } from '../types';

describe('markdownArtifacts', () => {
  it('round-trips ExecutionPlan to plan.md and back, preserving code fences with # comments', () => {
    const original: ExecutionPlan = {
      summary: 'Implement token bucket rate limiter and tests.',
      testCommand: 'pytest -k "limiter and not slow"',
      acceptanceCriteria: [
        'Allows burst traffic up to capacity',
        'Rejects excess requests with false',
      ],
      subtasks: [
        {
          id: 'worker-limiter',
          role: 'Core Limiter',
          ownedPaths: ['src/limiter.ts', 'src/types.ts'],
          instructions: [
            'Create `TokenBucket` class.',
            '```python',
            '## Comment inside code block must not split markdown sections',
            '### Another comment inside fence',
            '```',
            'Export `createLimiter()`.',
          ].join('\n'),
        },
        {
          id: 'worker-tests',
          role: 'Unit Tests',
          ownedPaths: ['tests/limiter.test.ts'],
          testCommand: 'pytest tests/limiter.test.ts',
          instructions: 'Write unit tests covering refill and burst behavior.',
        },
      ],
    };

    const md = serializePlanToMarkdown(original, { prompt: 'Add rate limiter' });
    expect(md).toContain('# Execution Plan');
    expect(md).toContain('### worker-limiter: Core Limiter');

    const parsed = parsePlanFromMarkdown(md, '', 4);
    expect(parsed).toEqual(original);
  });

  it('round-trips plans with no testCommand cleanly without injecting a default test runner', () => {
    const docsPlan: ExecutionPlan = {
      summary: 'Update architecture docs in a single task-assigned worker.',
      testCommand: '',
      acceptanceCriteria: ['README includes architecture diagram'],
      subtasks: [
        {
          id: 'docs-writer',
          role: 'Documentation Author',
          ownedPaths: ['README.md'],
          instructions: 'Add Mermaid diagram and configuration reference.',
        },
      ],
    };

    const md = serializePlanToMarkdown(docsPlan);
    expect(md).toContain('_None (merge & evaluator review only)_');
    const parsed = parsePlanFromMarkdown(md);
    expect(parsed.testCommand).toBe('');
    expect(parsed.subtasks).toHaveLength(1);
    expect(parsed.subtasks[0].id).toBe('docs-writer');
  });

  it('rejects manually edited plan.md when ownedPaths overlap across workers', () => {
    const overlappingMd = `# Execution Plan

## Summary
Overlapping manual edit

## Test Command
\`npm test\`

## Acceptance Criteria
- Works

## Subtasks

### worker-1: Impl
- **Owned Paths**: \`src/shared\`

Edit shared files.

### worker-2: Tests
- **Owned Paths**: \`src/shared/helper.ts\`

Also edit helper inside shared.
`;

    expect(() => parsePlanFromMarkdown(overlappingMd, 'npm test', 4)).toThrow(
      /Overlapping ownedPaths detected/i
    );
  });

  it('renders cumulative eval-report.md with overview table, issues, and worker feedback', () => {
    const reports: EvalReportRecord[] = [
      {
        id: 'r1',
        runNumber: 1,
        iteration: 1,
        timestamp: '2026-11-28T19:00:00.000Z',
        gateSucceeded: false,
        gateSummary: '[Gate] Integration tests failed (exit 1).',
        failureLog: 'AssertionError: expected 429 got 200',
        verdict: {
          approved: false,
          score: 0.35,
          summary: 'Rate limit threshold check is off by one.',
          issues: ['Off-by-one comparison in consume()'],
          feedbackByWorker: {
            'worker-limiter': 'Use `tokens < 1` instead of `tokens < 0`.',
          },
        },
        changedFiles: [{ status: 'A', path: 'src/limiter.ts' }],
        evaluatorModelId: 'Claude Opus',
        inputTokens: 300,
        outputTokens: 120,
      },
      {
        id: 'r2',
        runNumber: 1,
        iteration: 2,
        timestamp: '2026-11-28T19:02:00.000Z',
        gateSucceeded: true,
        gateSummary: '[Gate] All 2 worker branch(es) merged and tests passed.',
        failureLog: '',
        verdict: {
          approved: true,
          score: 0.96,
          summary: 'All acceptance criteria met cleanly.',
          issues: [],
          feedbackByWorker: {},
        },
        changedFiles: [
          { status: 'A', path: 'src/limiter.ts' },
          { status: 'A', path: 'tests/limiter.test.ts' },
        ],
        evaluatorModelId: 'Claude Opus',
        inputTokens: 320,
        outputTokens: 90,
      },
    ];

    const md = serializeEvalReportsToMarkdown({
      sessionTitle: 'Rate Limiter Session',
      prompt: 'Build rate limiter',
      reports,
    });

    expect(md).toContain('# Evaluation Reports — Rate Limiter Session');
    expect(md).toContain('| #1 | 1 | FAIL | REJECTED | 0.35 |');
    expect(md).toContain('| #1 | 2 | PASS | APPROVED | 0.96 |');
    expect(md).toContain('Off-by-one comparison in consume()');
    expect(md).toContain('Use `tokens < 1` instead of `tokens < 0`.');
    expect(md).toContain('AssertionError: expected 429 got 200');
  });

  it('stamps, strips, round-trips, and renders versioned plans and plan-history.md across iterations', () => {
    const basePlan: ExecutionPlan = {
      summary: 'Build auth middleware',
      testCommand: 'npm test',
      acceptanceCriteria: ['Validates JWT signature'],
      subtasks: [
        {
          id: 'worker-auth',
          role: 'Auth Middleware',
          ownedPaths: ['src/auth.ts'],
          instructions: 'Verify HS256 token.',
        },
      ],
    };

    const v1Md = serializePlanToMarkdown(basePlan, {
      prompt: 'Implement JWT auth',
      version: 1,
      source: 'initial',
      runNumber: 1,
      iteration: 1,
      reason: 'Initial plan for Run #1 · Iteration 1',
    });
    expect(v1Md).toContain('> **Plan Version**: v1 — Run #1 · Iteration 1 — Initial plan');
    expect(parsePlanFromMarkdown(v1Md)).toEqual(basePlan);

    const restamped = stampPlanVersionInMarkdown(v1Md, {
      version: 2,
      source: 'manual',
      reason: 'Manual plan.md edit',
    });
    expect(restamped).toContain('> **Plan Version**: v2 — Manual plan.md edit');
    expect(restamped).not.toContain('v1 —');
    expect(stripPlanVersionHeader(v1Md)).toBe(stripPlanVersionHeader(restamped));

    const v2Plan: ExecutionPlan = {
      ...basePlan,
      subtasks: [
        {
          id: 'worker-auth',
          role: 'Auth Middleware',
          ownedPaths: ['src/auth.ts'],
          instructions: 'Verify RS256 and HS256 tokens.',
        },
      ],
    };
    const v2Md = serializePlanToMarkdown(v2Plan, {
      prompt: 'Implement JWT auth',
      version: 2,
      source: 'iteration_refinement',
      runNumber: 1,
      iteration: 2,
      reason: 'Refined for Run #1 · Iteration 2 (evaluator requested replan)',
    });

    const versions: PlanVersionRecord[] = [
      {
        version: 1,
        timestamp: '2026-11-28T20:00:00.000Z',
        source: 'initial',
        reason: 'Initial plan for Run #1 · Iteration 1',
        runNumber: 1,
        iteration: 1,
        iterationsUsed: [{ runNumber: 1, iteration: 1 }],
        plan: basePlan,
        markdown: v1Md,
        filePath: '/tmp/plan-v1.md',
        plannerModelId: 'High Opus',
        inputTokens: 120,
        outputTokens: 80,
      },
      {
        version: 2,
        timestamp: '2026-11-28T20:02:00.000Z',
        source: 'iteration_refinement',
        reason: 'Refined for Run #1 · Iteration 2 (evaluator requested replan)',
        runNumber: 1,
        iteration: 2,
        iterationsUsed: [
          { runNumber: 1, iteration: 2 },
          { runNumber: 1, iteration: 3 },
        ],
        plan: v2Plan,
        markdown: v2Md,
        filePath: '/tmp/plan-v2.md',
        plannerModelId: 'High Opus',
        inputTokens: 140,
        outputTokens: 90,
      },
    ];

    const historyMd = serializePlanHistoryToMarkdown({
      sessionTitle: 'JWT Auth Session',
      prompt: 'Implement JWT auth',
      versions,
      currentVersion: 2,
    });
    expect(historyMd).toContain('# Plan Version History — JWT Auth Session');
    expect(historyMd).toContain('**Active Plan Version**: `v2` (2 total versions)');
    expect(historyMd).toContain('| `v1` | Initial Plan | Run #1 · Iter 1 | Run #1 · Iter 1 |');
    expect(historyMd).toContain(
      '| `v2` **(active)** | Iteration Refinement | Run #1 · Iter 2 | Run #1 · Iter 2, Run #1 · Iter 3 |'
    );

    const evalWithPlanVer = serializeEvalReportsToMarkdown({
      sessionTitle: 'JWT Auth Session',
      prompt: 'Implement JWT auth',
      plan: v2Plan,
      currentPlanVersion: 2,
      reports: [
        {
          id: 'ev1',
          runNumber: 1,
          iteration: 1,
          planVersion: 1,
          timestamp: '2026-11-28T20:01:00.000Z',
          gateSucceeded: false,
          gateSummary: 'Tests failed',
          failureLog: '',
          verdict: {
            approved: false,
            score: 0.4,
            summary: 'Missing RS256',
            issues: ['RS256 missing'],
            feedbackByWorker: {},
          },
          changedFiles: [],
          inputTokens: 50,
          outputTokens: 30,
        },
        {
          id: 'ev2',
          runNumber: 1,
          iteration: 2,
          planVersion: 2,
          timestamp: '2026-11-28T20:03:00.000Z',
          gateSucceeded: true,
          gateSummary: 'Tests passed',
          failureLog: '',
          verdict: {
            approved: true,
            score: 0.98,
            summary: 'All good',
            issues: [],
            feedbackByWorker: {},
          },
          changedFiles: [{ status: 'M', path: 'src/auth.ts' }],
          inputTokens: 60,
          outputTokens: 30,
        },
      ],
    });
    expect(evalWithPlanVer).toContain('**Active Plan (v2)**: Build auth middleware');
    expect(evalWithPlanVer).toContain('- **Plan Version**: `v1`');
    expect(evalWithPlanVer).toContain('- **Plan Version**: `v2`');
    expect(evalWithPlanVer).toContain('| #1 | 2 | PASS | APPROVED | 0.98 | 1 | v2 |');
  });
});
