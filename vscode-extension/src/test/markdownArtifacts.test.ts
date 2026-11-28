import { describe, expect, it } from 'vitest';
import {
  parsePlanFromMarkdown,
  serializeEvalReportsToMarkdown,
  serializePlanToMarkdown,
} from '../sessions/markdownArtifacts';
import type { EvalReportRecord, ExecutionPlan } from '../types';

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
});
