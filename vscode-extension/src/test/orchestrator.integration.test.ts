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

  it('routes failed eval output to High Planner -> creates Plan v2 -> dispatches ONLY the failed worker while keeping approved worker locked', async () => {
    let plannerCalls = 0;
    const evalCallsByWorker: Record<string, number> = {};
    let sawPreInjectedRepoMap = false;
    let sawEvalOutputInPlannerV2 = false;
    let sawStagedFilesInPlannerV2 = false;
    let sawScopedTestCmd = false;
    let sawPreCommitCompileError = false;
    const workerCallsById: Record<string, number> = {};

    const mockLmClient: LmClient = {
      async sendRequest(options: LmRequestOptions): Promise<LmResponse> {
        if (options.role === 'planner') {
          expect(options.tier).toBe('high');
          plannerCalls += 1;
          if (options.userPrompt.includes('# Workspace File Tree & Symbol Map (Pre-Indexed)')) {
            sawPreInjectedRepoMap = true;
            expect(options.userPrompt).toContain('README.md');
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
          if (plannerCalls === 3) {
            // Plan v2 creation after Iteration 1 evaluation failure (even though needsReplan was false!)
            expect(options.userPrompt).toContain('# Latest Per-Worker Evaluation Report');
            expect(options.userPrompt).toContain('missing TypeError validation');
            expect(options.userPrompt).toContain('ALREADY APPROVED worker(s) from the previous round: worker-test');
            expect(options.userPrompt).toContain('FAILED / REJECTED worker(s) from the previous round: worker-impl');
            sawEvalOutputInPlannerV2 = true;
            if (
              options.userPrompt.includes('math.mjs') &&
              options.userPrompt.includes('test_math.mjs')
            ) {
              sawStagedFilesInPlannerV2 = true;
            }
          }
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 120,
            outputTokens: 100,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary:
                plannerCalls >= 3
                  ? 'Plan v2: Fix TypeError validation in math.mjs while keeping test_math.mjs locked'
                  : 'Implement add(a,b) in math.mjs and tests in test_math.mjs',
              testCommand: 'node test_math.mjs',
              acceptanceCriteria: ['add(a, b) returns a + b', 'throws TypeError on non-numbers'],
              subtasks: [
                {
                  id: 'worker-impl',
                  role: 'Implementation',
                  ownedPaths: ['math.mjs'],
                  testCommand: 'node --check math.mjs',
                  instructions:
                    plannerCalls >= 3
                      ? 'Update add(a, b) in math.mjs to throw TypeError when a or b is not a number.'
                      : 'Export add(a, b) with numeric type validation.',
                },
                {
                  id: 'worker-test',
                  role: 'Unit Tests',
                  ownedPaths: ['test_math.mjs'],
                  testCommand: 'node test_math.mjs',
                  instructions: 'Test add(a, b) including invalid input TypeError.',
                },
              ],
            }),
          };
        }

        if (options.role === 'worker') {
          expect(options.tier).toBe('low');
          const writeTool = options.tools!.find((t) => t.name === 'write_file')!;
          const editTool = options.tools!.find((t) => t.name === 'edit_file')!;
          const commitTool = options.tools!.find((t) => t.name === 'commit_worktree')!;

          const isImpl = options.systemPrompt.includes('"worker-impl"');
          const wid = isImpl ? 'worker-impl' : 'worker-test';
          workerCallsById[wid] = (workerCallsById[wid] ?? 0) + 1;

          if (isImpl) {
            if (options.userPrompt.includes('node --check math.mjs')) {
              sawScopedTestCmd = true;
            }
            // Verify ownership guard blocks writing to test_math.mjs
            const blocked = await writeTool.execute({
              rel_path: 'test_math.mjs',
              content: '// should fail',
            });
            expect(blocked.status).toBe('error');

            if (workerCallsById[wid] === 1) {
              // First try writing broken JS syntax to verify 0-token pre-commit compile check catches it locally
              await writeTool.execute({
                rel_path: 'math.mjs',
                content: 'export function add(a, b) { return a + ; }\n',
              });
              const failedCommit = await commitTool.execute({ message: 'broken syntax' });
              expect(failedCommit.status).toBe('compile_error');
              sawPreCommitCompileError = true;

              // Fix syntax using surgical edit_file (still missing TypeError validation for Round 1 eval)
              const patchRes = await editTool.execute({
                rel_path: 'math.mjs',
                target: 'return a + ;',
                replacement: 'return a + b;',
              });
              expect(patchRes.status).toBe('success');
              options.onToolCall?.('edit_file', { rel_path: 'math.mjs' });
            } else {
              // Round 2: use surgical edit_file to add TypeError validation
              const patchRes = await editTool.execute({
                rel_path: 'math.mjs',
                target: 'export function add(a, b) { return a + b; }',
                replacement:
                  'export function add(a, b) { if (typeof a !== "number" || typeof b !== "number") throw new TypeError("numbers required"); return a + b; }',
              });
              expect(patchRes.status).toBe('success');
              options.onToolCall?.('edit_file', { rel_path: 'math.mjs' });
            }

            const commitRes = await commitTool.execute({
              message: `feat: impl iter ${workerCallsById[wid]}`,
            });
            expect(commitRes.status).toBe('committed');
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
            const commitRes = await commitTool.execute({ message: 'test: add unit test' });
            expect(commitRes.status).toBe('committed');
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
          // Round 1: routine local bug -> needsReplan: false (no High-Tier Planner call needed!)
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
              needsReplan: false,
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
            needsReplan: false,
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

    // Attempt 1 overlapping retry + Plan v1 (Iter 1) + Plan v2 after Iter 1 eval failure!
    expect(plannerCalls).toBe(3);
    expect(sawPreInjectedRepoMap).toBe(true);
    expect(sawEvalOutputInPlannerV2).toBe(true);
    expect(sawStagedFilesInPlannerV2).toBe(true);
    expect(sawScopedTestCmd).toBe(true);
    expect(sawPreCommitCompileError).toBe(true);
    // Individual per-worker evaluation + 0-token carry-forward of unchanged approved worker on Round 2:
    expect(evalCallsByWorker['worker-impl']).toBe(2); // Round 1 rejected, Round 2 approved
    expect(evalCallsByWorker['worker-test']).toBe(1); // Approved on Round 1, carried forward with 0 tokens on Round 2!
    // Selective re-execution under Plan v2:
    expect(workerCallsById['worker-impl']).toBe(2); // Re-ran on Round 2 under Plan v2
    expect(workerCallsById['worker-test']).toBe(1); // Skipped on Round 2 because Plan v2 preserved its approved spec!

    expect(state.phase).toBe('awaiting_review');
    expect(state.lastVerdict?.approved).toBe(true);
    expect(state.lastVerdict?.workerVerdicts?.find((v) => v.workerId === 'worker-test')?.carriedForward).toBe(true);
    expect(state.changedFiles.map((f) => f.path).sort()).toEqual(['math.mjs', 'test_math.mjs']);

    // Verify Plan v1 (Iter 1) and Plan v2 (Iter 2) were both recorded and linked to their iterations
    const activeSession = orchestrator.getActiveSession()!;
    expect(activeSession.currentPlanVersion).toBe(2);
    expect(activeSession.planVersions).toHaveLength(2);
    expect(activeSession.planVersions[0].source).toBe('initial');
    expect(activeSession.planVersions[0].iterationsUsed).toEqual([{ runNumber: 1, iteration: 1 }]);
    expect(activeSession.planVersions[1].source).toBe('iteration_refinement');
    expect(activeSession.planVersions[1].iterationsUsed).toEqual([{ runNumber: 1, iteration: 2 }]);
    expect(activeSession.evalReports.map((r) => r.planVersion)).toEqual([1, 2]);

    // Verify unified worktree produced clean linear commit history (zero merge commits!)
    const wtInfo = orchestrator.getSessionWorktreeInfo()!;
    const mergeCommits = await runGit(wtInfo.stagingWorktreePath, [
      'log',
      '--merges',
      `${wtInfo.baseCommit}..HEAD`,
      '--oneline',
    ]);
    expect(mergeCommits.stdout.trim()).toBe('');
    const linearCommits = await runGit(wtInfo.stagingWorktreePath, [
      'log',
      `${wtInfo.baseCommit}..HEAD`,
      '--oneline',
    ]);
    expect(linearCommits.stdout.trim().split('\n').length).toBe(3); // iter1 impl + iter1 test + iter2 impl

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

  it('triggers mid-loop High-Tier Planner refinement when Evaluator sets needsReplan=true', async () => {
    let plannerCalls = 0;
    let evalCalls = 0;
    let sawEvalReportInPlannerRefine = false;

    const mockLmClient: LmClient = {
      async sendRequest(options: LmRequestOptions): Promise<LmResponse> {
        if (options.role === 'planner') {
          plannerCalls += 1;
          if (options.userPrompt.includes('# Latest Per-Worker Evaluation Report')) {
            sawEvalReportInPlannerRefine = true;
            expect(options.userPrompt).toContain('contract mismatch');
          }
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 100,
            outputTokens: 80,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary: 'Build service module',
              testCommand: 'node -e "process.exit(0)"',
              acceptanceCriteria: ['service exports run()'],
              subtasks: [
                {
                  id: 'worker-svc',
                  role: 'Service',
                  ownedPaths: ['svc.mjs'],
                  instructions:
                    plannerCalls === 1 ? 'Export start()' : 'Export run() as required by contract',
                },
              ],
            }),
          };
        }

        if (options.role === 'worker') {
          const writeTool = options.tools!.find((t) => t.name === 'write_file')!;
          const commitTool = options.tools!.find((t) => t.name === 'commit_worktree')!;
          const code = options.userPrompt.includes('Export run()')
            ? 'export function run() { return true; }\n'
            : 'export function start() { return true; }\n';
          await writeTool.execute({ rel_path: 'svc.mjs', content: code });
          await commitTool.execute({ message: 'feat: update svc.mjs' });
          return {
            modelId: 'low-flash',
            modelName: 'Low Flash',
            inputTokens: 120,
            outputTokens: 90,
            toolCallsExecuted: 2,
            text: 'Done',
          };
        }

        evalCalls += 1;
        if (evalCalls === 1) {
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 100,
            outputTokens: 60,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              approved: false,
              score: 0.4,
              summary: 'Subtask instructions have a contract mismatch (start vs run).',
              issues: ['Plan specifies start() instead of run()'],
              feedback: 'Export run() instead of start().',
              needsReplan: true,
            }),
          };
        }
        return {
          modelId: 'high-opus',
          modelName: 'High Opus',
          inputTokens: 100,
          outputTokens: 50,
          toolCallsExecuted: 0,
          text: JSON.stringify({
            approved: true,
            score: 0.99,
            summary: 'Contract fixed and verified.',
            issues: [],
            feedback: '',
            needsReplan: false,
          }),
        };
      },
    };

    const wtManager = new WorktreeManager(storageDir);
    const orchestrator = new FleetOrchestrator(mockLmClient, wtManager);
    const state = await orchestrator.run({
      prompt: 'Build svc.mjs exporting run()',
      workspaceRoot: repoDir,
      settings: {
        plannerModelId: '',
        evaluatorModelId: '',
        workerModelId: '',
        maxWorkers: 4,
        maxIterations: 3,
        reviewOnPass: true,
        testCommand: '',
        testTimeoutSeconds: 30,
        autoMerge: false,
      },
    });

    expect(plannerCalls).toBe(2); // Initial plan + mid-loop replan triggered by needsReplan: true
    expect(sawEvalReportInPlannerRefine).toBe(true);
    expect(state.phase).toBe('awaiting_review');

    // Verify per-iteration plan versioning captured both v1 (Iter 1) and v2 (Iter 2) on disk & metadata
    const sessionAfterRefine = orchestrator.getActiveSession()!;
    expect(sessionAfterRefine.currentPlanVersion).toBe(2);
    expect(sessionAfterRefine.planVersions).toHaveLength(2);
    expect(sessionAfterRefine.planVersions[0].version).toBe(1);
    expect(sessionAfterRefine.planVersions[0].source).toBe('initial');
    expect(sessionAfterRefine.planVersions[0].iterationsUsed).toEqual([
      { runNumber: 1, iteration: 1 },
    ]);
    expect(sessionAfterRefine.planVersions[1].version).toBe(2);
    expect(sessionAfterRefine.planVersions[1].source).toBe('iteration_refinement');
    expect(sessionAfterRefine.planVersions[1].runNumber).toBe(1);
    expect(sessionAfterRefine.planVersions[1].iteration).toBe(2);
    expect(sessionAfterRefine.planVersions[1].iterationsUsed).toEqual([
      { runNumber: 1, iteration: 2 },
    ]);
    expect(sessionAfterRefine.evalReports.map((r) => r.planVersion)).toEqual([1, 2]);
    expect(state.roundHistory.map((r) => r.planVersion)).toEqual([1, 2]);

    const v1Disk = await fs.readFile(sessionAfterRefine.planVersions[0].filePath, 'utf8');
    const v2Disk = await fs.readFile(sessionAfterRefine.planVersions[1].filePath, 'utf8');
    const activePlanDisk = await fs.readFile(sessionAfterRefine.planFilePath!, 'utf8');
    expect(v1Disk).toContain('Export start()');
    expect(v2Disk).toContain('Export run() as required by contract');
    expect(activePlanDisk).toBe(v2Disk);

    await orchestrator.discardActiveStaging();
  });

  it('symlinks untracked subproject node_modules into worktrees without staging them, and recovers cleanly when a worker hits hitToolRoundLimit', async () => {
    // Create a subproject with `.gitignore` having `node_modules/` (trailing slash) and an untracked `node_modules` tool
    const subDir = path.join(repoDir, 'packages', 'session-pkg');
    await fs.mkdir(path.join(subDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'node_modules/\n**/node_modules/\n', 'utf8');
    await fs.writeFile(
      path.join(subDir, 'package.json'),
      JSON.stringify({ name: 'session-pkg', type: 'module' }, null, 2),
      'utf8'
    );
    await fs.writeFile(
      path.join(subDir, 'src', 'sessionStore.mjs'),
      'export function getSessionName() { return "alpha"; }\n',
      'utf8'
    );
    await runGit(repoDir, ['add', '.'], { check: true });
    await runGit(repoDir, ['commit', '-m', 'feat: add session-pkg'], { check: true });

    // Create untracked `node_modules/fake-test-helper/index.mjs` ONLY in main repo (not committed!)
    const untrackedHelperDir = path.join(subDir, 'node_modules', 'fake-test-helper');
    await fs.mkdir(untrackedHelperDir, { recursive: true });
    await fs.writeFile(
      path.join(untrackedHelperDir, 'package.json'),
      JSON.stringify({ name: 'fake-test-helper', type: 'module', main: 'index.mjs' }),
      'utf8'
    );
    await fs.writeFile(
      path.join(untrackedHelperDir, 'index.mjs'),
      'export function assertEqual(a, b) { if (a !== b) throw new Error(`${a} !== ${b}`); }\n',
      'utf8'
    );

    let workerAttempts = 0;
    let sawOwnedSnapshot = false;
    let searchMatchesFound = 0;

    const mockLmClient: LmClient = {
      async sendRequest(options: LmRequestOptions): Promise<LmResponse> {
        if (options.role === 'planner') {
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 100,
            outputTokens: 80,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary: 'Add session-store unit tests',
              testCommand: 'node packages/session-pkg/src/sessionStore.test.mjs',
              acceptanceCriteria: ['sessionStore.test.mjs verifies getSessionName()'],
              subtasks: [
                {
                  id: 'session-store-tests',
                  role: 'Session Store Tests',
                  ownedPaths: ['packages/session-pkg/src/sessionStore.test.mjs'],
                  testCommand: 'node packages/session-pkg/src/sessionStore.test.mjs',
                  instructions: 'Write unit tests for getSessionName() using fake-test-helper.',
                },
              ],
            }),
          };
        }

        if (options.role === 'worker') {
          workerAttempts += 1;
          if (options.userPrompt.includes('Existing files matching your ownedPaths')) {
            sawOwnedSnapshot = true;
          }

          const searchTool = options.tools!.find((t) => t.name === 'search_text')!;
          const writeTool = options.tools!.find((t) => t.name === 'write_file')!;
          const runTestsTool = options.tools!.find((t) => t.name === 'run_tests')!;

          const searchRes = await searchTool.execute({ query: 'getSessionName' });
          searchMatchesFound = Array.isArray(searchRes.matches) ? searchRes.matches.length : 0;
          options.onToolCall?.('search_text', { query: 'getSessionName' });

          if (workerAttempts === 1) {
            // Simulate worker hitting maxToolRounds with 0 file edits ("No final changes are being made...")
            return {
              modelId: 'low-flash',
              modelName: 'Low Flash',
              inputTokens: 300,
              outputTokens: 60,
              toolCallsExecuted: 10,
              hitToolRoundLimit: true,
              text: 'No final changes are being made. The session-store test work has reached its tool call limit.',
            };
          }

          // Attempt 2: writes test importing untracked `fake-test-helper` from symlinked `node_modules`,
          // runs test in worktree, and hits tool round limit BEFORE calling commit_worktree so auto-commit rescues it!
          const testSrc = [
            "import { assertEqual } from 'fake-test-helper';",
            "import { getSessionName } from './sessionStore.mjs';",
            'assertEqual(getSessionName(), "alpha");',
            "console.log('session-store tests passed');",
          ].join('\n');
          await writeTool.execute({
            rel_path: 'packages/session-pkg/src/sessionStore.test.mjs',
            content: testSrc,
          });
          options.onToolCall?.('write_file', {
            rel_path: 'packages/session-pkg/src/sessionStore.test.mjs',
          });

          const testRes = await runTestsTool.execute({
            command: 'node packages/session-pkg/src/sessionStore.test.mjs',
          });
          expect(testRes.status).toBe('passed');
          options.onToolCall?.('run_tests', {});

          return {
            modelId: 'low-flash',
            modelName: 'Low Flash',
            inputTokens: 350,
            outputTokens: 70,
            toolCallsExecuted: 10,
            hitToolRoundLimit: true,
            text: 'No final changes are being made. The session-store test work has reached its tool call limit.',
          };
        }

        // Evaluator only called on Round 2 (Round 1 deterministically rejected failed tool-limit worker for 0 LLM tokens!)
        return {
          modelId: 'high-opus',
          modelName: 'High Opus',
          inputTokens: 100,
          outputTokens: 50,
          toolCallsExecuted: 0,
          text: JSON.stringify({
            approved: true,
            score: 0.96,
            summary: 'Session store tests verified.',
            issues: [],
            feedback: '',
            needsReplan: false,
          }),
        };
      },
    };

    const wtManager = new WorktreeManager(storageDir);
    const orchestrator = new FleetOrchestrator(mockLmClient, wtManager);
    const state = await orchestrator.run({
      prompt: 'Add unit tests for sessionStore',
      workspaceRoot: repoDir,
      settings: {
        plannerModelId: '',
        evaluatorModelId: '',
        workerModelId: '',
        maxWorkers: 4,
        maxIterations: 3,
        maxWorkerToolRounds: 10,
        reviewOnPass: true,
        testCommand: '',
        testTimeoutSeconds: 30,
        autoMerge: false,
      },
    });

    expect(workerAttempts).toBe(2);
    expect(sawOwnedSnapshot).toBe(true);
    expect(searchMatchesFound).toBeGreaterThanOrEqual(1);
    expect(state.phase).toBe('awaiting_review');
    // Symlinked `node_modules` was NEVER staged; ONLY the owned test file was committed!
    expect(state.changedFiles.map((f) => f.path)).toEqual([
      'packages/session-pkg/src/sessionStore.test.mjs',
    ]);
    // Misleading "No final changes are being made..." text was sanitized after auto-commit rescued the file
    expect(state.workers[0].summary).not.toContain('No final changes are being made');
    expect(state.workers[0].summary).toContain('Auto-committed');

    // Clean up staging worktree and verify main repo's real `node_modules` directory is completely intact!
    await orchestrator.discardActiveStaging();
    const helperStillExists = await fs
      .stat(path.join(untrackedHelperDir, 'index.mjs'))
      .then(() => true)
      .catch(() => false);
    expect(helperStillExists).toBe(true);
  });

  it('dynamically adjusts worker count across Plan v1 -> v2 -> v3 based on eval failures (2 workers -> 3 workers splitting failed worker -> 1 worker targeting remaining fix)', async () => {
    let plannerRound = 0;
    const workerExecCounts: Record<string, number> = {};

    const mockLmClient: LmClient = {
      async sendRequest(options: LmRequestOptions): Promise<LmResponse> {
        if (options.role === 'planner') {
          plannerRound += 1;

          if (plannerRound === 1) {
            // Plan v1: 2 workers (worker-core + worker-cli)
            return {
              modelId: 'high-opus',
              modelName: 'High Opus',
              inputTokens: 120,
              outputTokens: 90,
              toolCallsExecuted: 0,
              text: JSON.stringify({
                summary: 'Plan v1: core logic and CLI wrapper',
                testCommand: '',
                acceptanceCriteria: ['core double(x)', 'cli formatDouble(x)', 'cli.test.mjs passes'],
                subtasks: [
                  {
                    id: 'worker-core',
                    role: 'Core Math',
                    ownedPaths: ['core.mjs'],
                    instructions: 'Export double(x) returning x * 2.',
                  },
                  {
                    id: 'worker-cli',
                    role: 'CLI & Tests',
                    ownedPaths: ['cli.mjs'],
                    instructions: 'Export formatDouble(x) using double(x).',
                  },
                ],
              }),
            };
          }

          if (plannerRound === 2) {
            // Eval 1 failed on worker-cli (missing cli.test.mjs & prefix).
            // Plan v2: 3 workers — keeps worker-core unchanged (locked!) and splits failed work into worker-cli + worker-cli-test!
            expect(options.userPrompt).toContain('# Latest Per-Worker Evaluation Report');
            expect(options.userPrompt).toContain('ALREADY APPROVED worker(s) from the previous round: worker-core');
            expect(options.userPrompt).toContain('FAILED / REJECTED worker(s) from the previous round: worker-cli');
            return {
              modelId: 'high-opus',
              modelName: 'High Opus',
              inputTokens: 140,
              outputTokens: 110,
              toolCallsExecuted: 0,
              text: JSON.stringify({
                summary: 'Plan v2: keep worker-core locked, revise worker-cli, and add dedicated worker-cli-test',
                testCommand: 'node cli.test.mjs',
                acceptanceCriteria: ['core double(x)', 'cli formatDouble(x)', 'cli.test.mjs passes'],
                subtasks: [
                  {
                    id: 'worker-core',
                    role: 'Core Math',
                    ownedPaths: ['core.mjs'],
                    instructions: 'Export double(x) returning x * 2.',
                  },
                  {
                    id: 'worker-cli',
                    role: 'CLI Formatter',
                    ownedPaths: ['cli.mjs'],
                    instructions: 'Export formatDouble(x) returning `Result: ${double(x)}`.',
                  },
                  {
                    id: 'worker-cli-test',
                    role: 'CLI Tests',
                    ownedPaths: ['cli.test.mjs'],
                    instructions: 'Write assertions for formatDouble(3) === "Result: 6".',
                  },
                ],
              }),
            };
          }

          // Eval 2 approved worker-core (carried forward) and worker-cli, but rejected worker-cli-test (missing edge case test).
          // Plan v3: 1 worker ONLY — omits already-finished worker-core & worker-cli and sends ONLY worker-cli-test!
          expect(options.userPrompt).toContain('ALREADY APPROVED worker(s) from the previous round: worker-core, worker-cli');
          expect(options.userPrompt).toContain('FAILED / REJECTED worker(s) from the previous round: worker-cli-test');
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 130,
            outputTokens: 90,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary: 'Plan v3: single worker-cli-test to add zero-input assertion while keeping core.mjs and cli.mjs intact',
              testCommand: 'node cli.test.mjs',
              acceptanceCriteria: ['core double(x)', 'cli formatDouble(x)', 'cli.test.mjs tests 3 and 0'],
              subtasks: [
                {
                  id: 'worker-cli-test',
                  role: 'CLI Tests',
                  ownedPaths: ['cli.test.mjs'],
                  instructions: 'Assert both formatDouble(3) === "Result: 6" and formatDouble(0) === "Result: 0".',
                },
              ],
            }),
          };
        }

        if (options.role === 'worker') {
          const writeTool = options.tools!.find((t) => t.name === 'write_file')!;
          const commitTool = options.tools!.find((t) => t.name === 'commit_worktree')!;
          const wid = options.label!;
          workerExecCounts[wid] = (workerExecCounts[wid] ?? 0) + 1;

          if (wid === 'worker-core') {
            await writeTool.execute({
              rel_path: 'core.mjs',
              content: 'export function double(x) { return x * 2; }\n',
            });
            await commitTool.execute({ message: 'feat: add core.mjs' });
          } else if (wid === 'worker-cli') {
            const content =
              workerExecCounts[wid] === 1
                ? "import { double } from './core.mjs';\nexport function formatDouble(x) { return String(double(x)); }\n"
                : "import { double } from './core.mjs';\nexport function formatDouble(x) { return `Result: ${double(x)}`; }\n";
            await writeTool.execute({ rel_path: 'cli.mjs', content });
            await commitTool.execute({ message: `feat: cli iter ${workerExecCounts[wid]}` });
          } else if (wid === 'worker-cli-test') {
            const includeZero = options.userPrompt.includes('formatDouble(0)');
            const lines = [
              "import assert from 'node:assert/strict';",
              "import { formatDouble } from './cli.mjs';",
              'assert.equal(formatDouble(3), "Result: 6");',
            ];
            if (includeZero) {
              lines.push('assert.equal(formatDouble(0), "Result: 0");');
            }
            await writeTool.execute({ rel_path: 'cli.test.mjs', content: `${lines.join('\n')}\n` });
            await commitTool.execute({ message: `test: cli.test.mjs iter ${workerExecCounts[wid]}` });
          }

          return {
            modelId: 'low-flash',
            modelName: 'Low Flash',
            inputTokens: 180,
            outputTokens: 120,
            toolCallsExecuted: 2,
            text: `Completed ${wid}`,
          };
        }

        // Per-worker Evaluator
        if (options.userPrompt.includes('# Target Worker Under Review: worker-core')) {
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 90,
            outputTokens: 40,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              approved: true,
              score: 0.98,
              summary: 'core.mjs is clean.',
              issues: [],
              feedback: '',
            }),
          };
        }

        if (options.userPrompt.includes('# Target Worker Under Review: worker-cli\n') || options.userPrompt.includes('# Target Worker Under Review: worker-cli (')) {
          const hasResultPrefix = options.userPrompt.includes('Result: ${double(x)}');
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 95,
            outputTokens: 50,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              approved: hasResultPrefix,
              score: hasResultPrefix ? 0.96 : 0.45,
              summary: hasResultPrefix
                ? 'cli.mjs formats output properly.'
                : 'cli.mjs is missing "Result: " prefix and CLI unit test file is missing.',
              issues: hasResultPrefix ? [] : ['Missing "Result: " prefix', 'No cli.test.mjs suite'],
              feedback: hasResultPrefix ? '' : 'Prefix output with "Result: " and add unit tests.',
            }),
          };
        }

        // worker-cli-test
        const hasZeroTest = options.userPrompt.includes('formatDouble(0)');
        return {
          modelId: 'high-opus',
          modelName: 'High Opus',
          inputTokens: 95,
          outputTokens: 50,
          toolCallsExecuted: 0,
          text: JSON.stringify({
            approved: hasZeroTest,
            score: hasZeroTest ? 0.99 : 0.65,
            summary: hasZeroTest
              ? 'cli.test.mjs covers both standard and zero inputs.'
              : 'cli.test.mjs is missing zero-input edge case assertion.',
            issues: hasZeroTest ? [] : ['Missing formatDouble(0) assertion'],
            feedback: hasZeroTest ? '' : 'Add assertion for formatDouble(0) === "Result: 0".',
          }),
        };
      },
    };

    const wtManager = new WorktreeManager(storageDir);
    const orchestrator = new FleetOrchestrator(mockLmClient, wtManager);
    const state = await orchestrator.run({
      prompt: 'Create core.mjs, cli.mjs, and cli.test.mjs',
      workspaceRoot: repoDir,
      settings: {
        plannerModelId: '',
        evaluatorModelId: '',
        workerModelId: '',
        maxWorkers: 4,
        maxIterations: 3,
        reviewOnPass: true,
        testCommand: '',
        testTimeoutSeconds: 30,
        autoMerge: false,
      },
    });

    expect(state.phase).toBe('awaiting_review');
    expect(plannerRound).toBe(3);
    // worker-core ran ONLY in Iter 1 (locked in Iter 2, omitted in Iter 3 while core.mjs stayed committed!)
    expect(workerExecCounts['worker-core']).toBe(1);
    // worker-cli ran in Iter 1 (failed) and Iter 2 (passed), omitted in Iter 3 while cli.mjs stayed committed!
    expect(workerExecCounts['worker-cli']).toBe(2);
    // worker-cli-test was added in Plan v2 (Iter 2, failed) and ran solo in Plan v3 (Iter 3, passed)!
    expect(workerExecCounts['worker-cli-test']).toBe(2);

    const session = orchestrator.getActiveSession()!;
    expect(session.currentPlanVersion).toBe(3);
    expect(session.planVersions.map((pv) => ({ v: pv.version, workers: pv.plan.subtasks.length }))).toEqual([
      { v: 1, workers: 2 },
      { v: 2, workers: 3 },
      { v: 3, workers: 1 },
    ]);
    expect(session.evalReports.map((r) => r.planVersion)).toEqual([1, 2, 3]);
    expect(state.changedFiles.map((f) => f.path).sort()).toEqual([
      'cli.mjs',
      'cli.test.mjs',
      'core.mjs',
    ]);

    await orchestrator.discardActiveStaging();
  });
});
