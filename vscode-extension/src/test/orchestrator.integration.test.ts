import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FleetOrchestrator } from '../agents/fleetOrchestrator';
import { runGit } from '../git/gitRunner';
import { WorktreeManager } from '../git/worktreeManager';
import type { FleetSettings, LmClient, LmRequestOptions, LmResponse } from '../types';

async function initTempGitRepo(dir: string): Promise<void> {
  await runGit(dir, ['init', '-b', 'main'], { check: true });
  await runGit(dir, ['config', 'user.email', 'test@agent-fleet.local'], { check: true });
  await runGit(dir, ['config', 'user.name', 'Agent Fleet Test'], { check: true });
  await fs.writeFile(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  await runGit(dir, ['add', '.'], { check: true });
  await runGit(dir, ['commit', '-m', 'chore: initial commit'], { check: true });
}

describe('FleetOrchestrator integration (real Git worktrees + mocked tiered models)', () => {
  let tmpRoot: string;
  let repoDir: string;
  let storageDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-orch-'));
    repoDir = path.join(tmpRoot, 'repo');
    storageDir = path.join(tmpRoot, 'storage');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(storageDir, { recursive: true });
    await initTempGitRepo(repoDir);
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('runs High Planner -> 2 Low Parallel Workers -> Deterministic Gate -> High Evaluator reject/fix/approve while keeping main working tree untouched', async () => {
    let plannerCalls = 0;
    const evalCallsByWorker: Record<string, number> = {};
    let sawEvalReportInPlannerRefine = false;
    const workerCallsById: Record<string, number> = {};

    const mockLmClient: LmClient = {
      async sendRequest(options: LmRequestOptions): Promise<LmResponse> {
        if (options.role === 'planner') {
          expect(options.tier).toBe('high');
          plannerCalls += 1;
          if (options.userPrompt.includes('# Latest Per-Worker Evaluation Report')) {
            sawEvalReportInPlannerRefine = true;
            expect(options.userPrompt).toContain('missing TypeError validation');
            expect(options.userPrompt).toContain('ALREADY APPROVED workers');
            expect(options.userPrompt).toContain('worker-test');
          }
          // Attempt 1 intentionally returns overlapping paths to verify disjoint validation retry
          if (plannerCalls === 1) {
            return {
              modelId: 'high-opus',
              modelName: 'High Opus',
              inputTokens: 100,
              outputTokens: 80,
              toolCallsExecuted: 0,
              text: JSON.stringify({
                summary: 'Bad overlapping plan',
                testCommand: 'node test_math.mjs',
                acceptanceCriteria: ['add works'],
                subtasks: [
                  { id: 'worker-impl', role: 'Impl', ownedPaths: ['math.mjs'], instructions: 'write math' },
                  { id: 'worker-test', role: 'Tests', ownedPaths: ['math.mjs'], instructions: 'write tests' },
                ],
              }),
            };
          }
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 120,
            outputTokens: 100,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary: 'Implement add(a,b) in math.mjs and tests in test_math.mjs',
              testCommand: 'node test_math.mjs',
              acceptanceCriteria: ['add(a, b) returns a + b', 'throws TypeError on non-numbers'],
              subtasks: [
                {
                  id: 'worker-impl',
                  role: 'Implementation',
                  ownedPaths: ['math.mjs'],
                  instructions: 'Export add(a, b) with numeric type validation.',
                },
                {
                  id: 'worker-test',
                  role: 'Unit Tests',
                  ownedPaths: ['test_math.mjs'],
                  instructions: 'Test add(a, b) including invalid input TypeError.',
                },
              ],
            }),
          };
        }

        if (options.role === 'worker') {
          expect(options.tier).toBe('low');
          const writeTool = options.tools!.find((t) => t.name === 'write_file')!;
          const commitTool = options.tools!.find((t) => t.name === 'commit_worktree')!;

          const isImpl = options.systemPrompt.includes('"worker-impl"');
          const wid = isImpl ? 'worker-impl' : 'worker-test';
          workerCallsById[wid] = (workerCallsById[wid] ?? 0) + 1;

          if (isImpl) {
            // Verify ownership guard blocks writing to test_math.mjs
            const blocked = await writeTool.execute({
              rel_path: 'test_math.mjs',
              content: '// should fail',
            });
            expect(blocked.status).toBe('error');

            // Round 1 forgets TypeError validation; Round 2 fixes it after Evaluator feedback
            const code =
              workerCallsById[wid] === 1
                ? 'export function add(a, b) { return a + b; }\n'
                : 'export function add(a, b) { if (typeof a !== "number" || typeof b !== "number") throw new TypeError("numbers required"); return a + b; }\n';
            const wRes = await writeTool.execute({ rel_path: 'math.mjs', content: code });
            expect(wRes.status).toBe('success');
            options.onToolCall?.('write_file', { rel_path: 'math.mjs' });
            await commitTool.execute({ message: `feat: impl iter ${workerCallsById[wid]}` });
            options.onToolCall?.('commit_worktree', {});
          } else {
            const testCode = [
              "import assert from 'node:assert/strict';",
              "import { add } from './math.mjs';",
              'assert.equal(add(2, 3), 5);',
              "console.log('tests passed');",
            ].join('\n');
            const wRes = await writeTool.execute({ rel_path: 'test_math.mjs', content: testCode });
            expect(wRes.status).toBe('success');
            options.onToolCall?.('write_file', { rel_path: 'test_math.mjs' });
            await commitTool.execute({ message: 'test: add unit test' });
            options.onToolCall?.('commit_worktree', {});
          }

          return {
            modelId: 'low-flash',
            modelName: 'Low Flash',
            inputTokens: 400,
            outputTokens: 300,
            toolCallsExecuted: 2,
            text: `Worker ${wid} completed.`,
          };
        }

        // Per-Worker Evaluator (high tier)
        expect(options.role).toBe('evaluator');
        expect(options.tier).toBe('high');
        const isImplEval = options.userPrompt.includes('# Target Worker Under Review: worker-impl');
        const evalWid = isImplEval ? 'worker-impl' : 'worker-test';
        evalCallsByWorker[evalWid] = (evalCallsByWorker[evalWid] ?? 0) + 1;

        if (isImplEval && evalCallsByWorker[evalWid] === 1) {
          // Round 1: worker-impl is rejected individually due to missing TypeError validation
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 120,
            outputTokens: 70,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              approved: false,
              score: 0.6,
              summary: 'math.mjs is missing TypeError validation required by acceptance criteria.',
              issues: ['add(a, b) does not throw TypeError for non-number inputs'],
              feedback: 'Add TypeError check when a or b is not a number in math.mjs.',
            }),
          };
        }

        return {
          modelId: 'high-opus',
          modelName: 'High Opus',
          inputTokens: 110,
          outputTokens: 50,
          toolCallsExecuted: 0,
          text: JSON.stringify({
            approved: true,
            score: 0.98,
            summary: `${evalWid} satisfies all acceptance criteria.`,
            issues: [],
            feedback: '',
          }),
        };
      },
    };

    const wtManager = new WorktreeManager(storageDir);
    const orchestrator = new FleetOrchestrator(mockLmClient, wtManager);

    const settings: FleetSettings = {
      plannerModelId: '',
      evaluatorModelId: '',
      workerModelId: '',
      maxWorkers: 4,
      maxIterations: 3,
      reviewOnPass: true,
      testCommand: '',
      testTimeoutSeconds: 30,
      autoMerge: false,
    };

    const state = await orchestrator.run({
      prompt: 'Create math.mjs with add(a,b) validation and test_math.mjs',
      workspaceRoot: repoDir,
      settings,
    });

    expect(plannerCalls).toBe(3); // Attempt 1 overlapping retry + initial valid plan + post-eval selective refinement before Round 2
    expect(sawEvalReportInPlannerRefine).toBe(true);
    // Individual per-worker evaluation + 0-token carry-forward of unchanged approved worker on Round 2:
    expect(evalCallsByWorker['worker-impl']).toBe(2); // Round 1 rejected, Round 2 approved
    expect(evalCallsByWorker['worker-test']).toBe(1); // Approved on Round 1, carried forward with 0 tokens on Round 2!
    // Selective re-execution:
    expect(workerCallsById['worker-impl']).toBe(2); // Re-ran on Round 2 due to individual rejection
    expect(workerCallsById['worker-test']).toBe(1); // Skipped on Round 2 because it was already approved!

    expect(state.phase).toBe('awaiting_review');
    expect(state.lastVerdict?.approved).toBe(true);
    expect(state.lastVerdict?.workerVerdicts?.find((v) => v.workerId === 'worker-test')?.carriedForward).toBe(true);
    expect(state.changedFiles.map((f) => f.path).sort()).toEqual(['math.mjs', 'test_math.mjs']);

    // Verify telemetry tracks High-Tier vs Low-Tier offload
    expect(state.telemetry.lowTierTokens).toBeGreaterThan(state.telemetry.highTierTokens);
    expect(state.telemetry.offloadPercent).toBeGreaterThan(50);

    // Verify user's main working tree was NEVER mutated during the run
    const mainFiles = await fs.readdir(repoDir);
    expect(mainFiles).not.toContain('math.mjs');
    expect(mainFiles).not.toContain('test_math.mjs');

    // Clean up staging
    await orchestrator.discardActiveStaging();
    expect(orchestrator.getActiveWorktreeContext()).toBeNull();
  });
});
