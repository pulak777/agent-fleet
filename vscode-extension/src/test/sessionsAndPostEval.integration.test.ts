import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FleetOrchestrator } from '../agents/fleetOrchestrator';
import { runGit } from '../git/gitRunner';
import { WorktreeManager } from '../git/worktreeManager';
import { InMemoryMetadataStore, SessionStore } from '../sessions/sessionStore';
import type { FleetSettings, LmClient, LmRequestOptions, LmResponse } from '../types';

async function initTempGitRepo(dir: string): Promise<void> {
  await runGit(dir, ['init', '-b', 'main'], { check: true });
  await runGit(dir, ['config', 'user.email', 'test@agent-fleet.local'], { check: true });
  await runGit(dir, ['config', 'user.name', 'Agent Fleet Test'], { check: true });
  await fs.writeFile(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  await runGit(dir, ['add', '.'], { check: true });
  await runGit(dir, ['commit', '-m', 'chore: initial commit'], { check: true });
}

const DEFAULT_SETTINGS: FleetSettings = {
  plannerModelId: '',
  evaluatorModelId: '',
  workerModelId: '',
  maxWorkers: 4,
  maxIterations: 2,
  reviewOnPass: true,
  testCommand: '',
  testTimeoutSeconds: 30,
  autoMerge: false,
};

describe('Multi-session persistence, per-session worktree changes/discard, and post-eval workflows', () => {
  let tmpRoot: string;
  let repoDir: string;
  let storageDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-sessions-'));
    repoDir = path.join(tmpRoot, 'repo');
    storageDir = path.join(tmpRoot, 'storage');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(storageDir, { recursive: true });
    await initTempGitRepo(repoDir);
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('isolates multiple sessions, persists plan.md & eval-report.md in extension metadata across reloads, and supports single-file & full-session discard', async () => {
    const metadata = new InMemoryMetadataStore();

    const mockLm: LmClient = {
      async sendRequest(opts: LmRequestOptions): Promise<LmResponse> {
        if (opts.role === 'planner') {
          const isTaskB = opts.userPrompt.includes('Session B task');
          const prefix = isTaskB ? 'b' : 'a';
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 100,
            outputTokens: 80,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary: `Build ${prefix} module and tests`,
              testCommand: `node test_${prefix}.mjs`,
              acceptanceCriteria: [`${prefix} works`],
              subtasks: [
                {
                  id: 'worker-impl',
                  role: 'Impl',
                  ownedPaths: [`${prefix}.mjs`],
                  instructions: `Create ${prefix}.mjs`,
                },
                {
                  id: 'worker-test',
                  role: 'Tests',
                  ownedPaths: [`test_${prefix}.mjs`],
                  instructions: `Create test_${prefix}.mjs`,
                },
              ],
            }),
          };
        }

        if (opts.role === 'worker') {
          const writeTool = opts.tools!.find((t) => t.name === 'write_file')!;
          const commitTool = opts.tools!.find((t) => t.name === 'commit_worktree')!;
          const isTaskB = opts.userPrompt.includes('Build b module');
          const prefix = isTaskB ? 'b' : 'a';
          const isImpl = opts.systemPrompt.includes('"worker-impl"');

          if (isImpl) {
            await writeTool.execute({
              rel_path: `${prefix}.mjs`,
              content: `export const val = "${prefix}";\n`,
            });
          } else {
            await writeTool.execute({
              rel_path: `test_${prefix}.mjs`,
              content: `import assert from 'node:assert/strict';\nimport { val } from './${prefix}.mjs';\nassert.equal(val, "${prefix}");\n`,
            });
          }
          await commitTool.execute({ message: `feat: ${prefix}` });
          return {
            modelId: 'low-flash',
            modelName: 'Low Flash',
            inputTokens: 200,
            outputTokens: 150,
            toolCallsExecuted: 2,
            text: 'Done',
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
            score: 0.95,
            summary: 'Looks great.',
            issues: [],
            feedbackByWorker: {},
          }),
        };
      },
    };

    const wt1 = new WorktreeManager(storageDir);
    const store1 = new SessionStore(metadata, storageDir);
    await store1.initialize(repoDir);
    const orch1 = new FleetOrchestrator(mockLm, wt1, undefined, store1);

    // Run Session A (uses initial active session)
    const sessionAId = orch1.getActiveSession()!.sessionId;
    await orch1.run({
      prompt: 'Session A task',
      workspaceRoot: repoDir,
      settings: DEFAULT_SETTINGS,
      sessionId: sessionAId,
    });

    // Create & Run Session B
    const sessionB = await orch1.createSession({
      title: 'Session B',
      workspaceRoot: repoDir,
      switchTo: true,
    });
    await orch1.run({
      prompt: 'Session B task',
      workspaceRoot: repoDir,
      settings: DEFAULT_SETTINGS,
      sessionId: sessionB.sessionId,
    });

    // Both sessions have independent staged changes, plan.md, and eval-report.md!
    const loadedA = orch1.getSession(sessionAId)!;
    const loadedB = orch1.getSession(sessionB.sessionId)!;
    expect(loadedA.runState.changedFiles.map((f) => f.path).sort()).toEqual(['a.mjs', 'test_a.mjs']);
    expect(loadedB.runState.changedFiles.map((f) => f.path).sort()).toEqual(['b.mjs', 'test_b.mjs']);
    expect(loadedA.planFilePath).toBeTruthy();
    expect(loadedA.evalFilePath).toBeTruthy();
    expect(await fs.readFile(loadedA.planFilePath!, 'utf8')).toContain('Build a module and tests');
    expect(await fs.readFile(loadedA.evalFilePath!, 'utf8')).toContain('Looks great.');

    // Simulate VS Code window reload with a brand-new SessionStore & Orchestrator reading from metadata
    const wt2 = new WorktreeManager(storageDir);
    const store2 = new SessionStore(metadata, storageDir);
    const orch2 = new FleetOrchestrator(mockLm, wt2, undefined, store2);
    await orch2.initializeSessions(repoDir);

    expect(orch2.listSessions().length).toBe(2);
    expect(orch2.getSession(sessionAId)!.changesStatus).toBe('staged');
    expect(orch2.getSession(sessionB.sessionId)!.changesStatus).toBe('staged');

    // Discard ONLY `test_a.mjs` in Session A; `a.mjs` must remain staged!
    await orch2.discardSessionFile('test_a.mjs', sessionAId);
    expect(orch2.getSession(sessionAId)!.runState.changedFiles.map((f) => f.path)).toEqual([
      'a.mjs',
    ]);
    expect(orch2.getSession(sessionAId)!.changesStatus).toBe('staged');

    // Discard all of Session B; Session A's worktree must remain untouched!
    await orch2.discardSessionChanges(sessionB.sessionId);
    expect(orch2.getSession(sessionB.sessionId)!.changesStatus).toBe('discarded');
    expect(orch2.getSession(sessionB.sessionId)!.runState.changedFiles).toEqual([]);
    expect(orch2.getSession(sessionAId)!.changesStatus).toBe('staged');
    expect(orch2.getSession(sessionAId)!.runState.changedFiles.map((f) => f.path)).toEqual([
      'a.mjs',
    ]);

    // Clean up Session A
    await orch2.discardSessionChanges(sessionAId);
  });

  it('supports failing (halted) & passing post-eval actions: preserves halted file changes, manual plan.md edit + execute, replanning, and refinement', async () => {
    let plannerCount = 0;
    let evalShouldApprove = false;

    const mockLm: LmClient = {
      async sendRequest(opts: LmRequestOptions): Promise<LmResponse> {
        if (opts.role === 'planner') {
          plannerCount += 1;
          const includeExtra = opts.userPrompt.includes('Add subtract helper');
          return {
            modelId: 'high-opus',
            modelName: 'High Opus',
            inputTokens: 110,
            outputTokens: 90,
            toolCallsExecuted: 0,
            text: JSON.stringify({
              summary: includeExtra ? 'Calc with add and sub' : 'Initial calc plan',
              testCommand: 'node -e "process.exit(0)"',
              acceptanceCriteria: ['calc works'],
              subtasks: [
                {
                  id: 'worker-calc',
                  role: 'Calc Impl',
                  ownedPaths: ['calc.mjs'],
                  instructions: includeExtra ? 'Export add and sub' : 'Export add',
                },
              ],
            }),
          };
        }

        if (opts.role === 'worker') {
          const writeTool = opts.tools!.find((t) => t.name === 'write_file')!;
          const commitTool = opts.tools!.find((t) => t.name === 'commit_worktree')!;
          const wantsMultiply = opts.userPrompt.includes('multiply');
          const wantsComment = opts.userPrompt.includes('Add JSDoc header');
          const lines = ['export const add = (a, b) => a + b;'];
          if (wantsMultiply) {
            lines.push('export const multiply = (a, b) => a * b;');
          }
          if (wantsComment) {
            lines.unshift('/** Calculator module */');
          }
          await writeTool.execute({ rel_path: 'calc.mjs', content: `${lines.join('\n')}\n` });
          await commitTool.execute({ message: 'feat: update calc.mjs' });
          return {
            modelId: 'low-flash',
            modelName: 'Low Flash',
            inputTokens: 150,
            outputTokens: 100,
            toolCallsExecuted: 2,
            text: 'Updated calc.mjs',
          };
        }

        return {
          modelId: 'high-opus',
          modelName: 'High Opus',
          inputTokens: 90,
          outputTokens: 60,
          toolCallsExecuted: 0,
          text: JSON.stringify({
            approved: evalShouldApprove,
            score: evalShouldApprove ? 0.95 : 0.4,
            summary: evalShouldApprove ? 'Approved!' : 'Missing multiply function.',
            issues: evalShouldApprove ? [] : ['multiply() is missing'],
            feedbackByWorker: evalShouldApprove
              ? {}
              : { 'worker-calc': 'Also export multiply(a, b).' },
          }),
        };
      },
    };

    const wt = new WorktreeManager(storageDir);
    const orch = new FleetOrchestrator(mockLm, wt);
    const oneIterSettings: FleetSettings = { ...DEFAULT_SETTINGS, maxIterations: 1 };

    // 1. Failing evaluation scenario -> phase is `halted`, AND changedFiles + staging worktree are preserved!
    const haltedState = await orch.run({
      prompt: 'Build calculator module',
      workspaceRoot: repoDir,
      settings: oneIterSettings,
    });
    expect(haltedState.phase).toBe('halted');
    expect(haltedState.changedFiles.map((f) => f.path)).toEqual(['calc.mjs']);
    expect(orch.getActiveSession()!.changesStatus).toBe('staged');
    expect(orch.getActiveSession()!.evalReports.length).toBe(1);
    expect(plannerCount).toBe(1);

    // 2. Manually edit `plan.md` after failing evaluation and execute without calling Planner!
    const currentMd = orch.getActiveSession()!.planMarkdown;
    const editedMd = currentMd.replace('Export add', 'Export add and multiply(a, b)');
    await orch.updateSessionPlanFromMarkdown({ planMarkdown: editedMd });
    evalShouldApprove = true;

    const afterManualPlanState = await orch.executeSessionPlan({
      workspaceRoot: repoDir,
      settings: oneIterSettings,
    });
    expect(plannerCount).toBe(1); // Zero extra Planner calls!
    expect(afterManualPlanState.phase).toBe('awaiting_review');
    expect(orch.getActiveSession()!.evalReports.length).toBe(2);

    // 3. Passing evaluation scenario -> refine current staged changes with human feedback!
    const refinedState = await orch.refineSessionAfterEval({
      workspaceRoot: repoDir,
      settings: oneIterSettings,
      userFeedback: 'Add JSDoc header and keep multiply',
    });
    expect(refinedState.phase).toBe('awaiting_review');
    expect(orch.getActiveSession()!.evalReports.length).toBe(3);

    const stagedCalc = await fs.readFile(
      path.join(orch.getActiveSession()!.worktree!.stagingWorktreePath, 'calc.mjs'),
      'utf8'
    );
    expect(stagedCalc).toContain('/** Calculator module */');
    expect(stagedCalc).toContain('multiply');

    // 4. Passing evaluation scenario -> re-run Planner with new guidance!
    const replannedState = await orch.replanSession({
      workspaceRoot: repoDir,
      settings: oneIterSettings,
      additionalGuidance: 'Add subtract helper',
      autoExecute: false,
    });
    expect(plannerCount).toBe(2);
    expect(replannedState.phase).toBe('plan_ready');
    expect(replannedState.plan?.summary).toBe('Calc with add and sub');

    await orch.discardActiveStaging();
  });
});
