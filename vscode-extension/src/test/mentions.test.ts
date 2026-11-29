import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FleetOrchestrator } from '../agents/fleetOrchestrator';
import {
  applyMentionSelection,
  collectEffectiveMentions,
  detectMentionTrigger,
  extractDroppedPaths,
  extractInlineMentionTokens,
  filterAndRankMentions,
  removeMentionEverywhere,
} from '../context/mentionLogic';
import {
  buildMentionCatalog,
  invalidateWorkspaceMentionCache,
  resolvePromptContextSnippets,
} from '../context/workspaceContext';
import { runGit } from '../git/gitRunner';
import { WorktreeManager } from '../git/worktreeManager';
import type { LmClient, LmRequestOptions, LmResponse, MentionItem } from '../types';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  invalidateWorkspaceMentionCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('mentionLogic (trigger detection, fuzzy ranking, chip sync, and drag-and-drop)', () => {
  const sampleCatalog: MentionItem[] = [
    { id: 'selection', kind: 'selection', label: 'Current Selection', description: 'src/app.ts:10-20', token: 'selection', relPath: 'src/app.ts', startLine: 10, endLine: 20 },
    { id: 'active_file', kind: 'active_file', label: 'Active File (app.ts)', description: 'src/app.ts', token: 'activeFile', relPath: 'src/app.ts' },
    { id: 'problems', kind: 'problems', label: 'Problems', description: '2 error(s), 0 warning(s)', token: 'problems' },
    { id: 'git_changes', kind: 'git_changes', label: 'Git Changes', description: 'Uncommitted diff', token: 'changes' },
    { id: 'folder:src', kind: 'folder', label: 'src/', description: 'src/', token: 'src/', relPath: 'src' },
    { id: 'folder:src/agents', kind: 'folder', label: 'agents/', description: 'src/agents/', token: 'src/agents/', relPath: 'src/agents' },
    { id: 'file:src/agents/plannerAgent.ts', kind: 'file', label: 'plannerAgent.ts', description: 'src/agents', token: 'src/agents/plannerAgent.ts', relPath: 'src/agents/plannerAgent.ts' },
    { id: 'file:src/ui/webviewProvider.ts', kind: 'file', label: 'webviewProvider.ts', description: 'src/ui', token: 'src/ui/webviewProvider.ts', relPath: 'src/ui/webviewProvider.ts', isRecent: true },
    { id: 'file:src/types.ts', kind: 'file', label: 'types.ts', description: 'src', token: 'src/types.ts', relPath: 'src/types.ts' },
  ];

  it('detects @ and # triggers accurately while ignoring emails and markdown headings', () => {
    expect(detectMentionTrigger('@', 1)).toEqual({
      triggerChar: '@',
      startOffset: 0,
      endOffset: 1,
      query: '',
    });

    expect(detectMentionTrigger('Refactor @src/ui/web', 20)).toEqual({
      triggerChar: '@',
      startOffset: 9,
      endOffset: 20,
      query: 'src/ui/web',
    });

    // Supports #L10-20 inside an @file mention without splitting on #
    expect(detectMentionTrigger('Check @src/types.ts#L10-L25', 27)).toEqual({
      triggerChar: '@',
      startOffset: 6,
      endOffset: 27,
      query: 'src/types.ts#L10-L25',
    });

    // Supports Copilot-style #problems / #file
    expect(detectMentionTrigger('Fix #prob', 9)).toEqual({
      triggerChar: '#',
      startOffset: 4,
      endOffset: 9,
      query: 'prob',
    });

    // Ignores email addresses and markdown headings
    expect(detectMentionTrigger('Contact dev@example.com', 23)).toBeNull();
    expect(detectMentionTrigger('# Section Title', 15)).toBeNull();
  });

  it('prioritizes special context & recent files on empty query, supports fuzzy subsequence, folder drilldown, and line ranges', () => {
    const emptyRanked = filterAndRankMentions(sampleCatalog, '');
    expect(emptyRanked[0].id).toBe('selection');
    expect(emptyRanked[1].id).toBe('active_file');
    // Recent file surfaces ahead of non-recent files
    const webviewIdx = emptyRanked.findIndex((i) => i.id === 'file:src/ui/webviewProvider.ts');
    const typesIdx = emptyRanked.findIndex((i) => i.id === 'file:src/types.ts');
    expect(webviewIdx).toBeLessThan(typesIdx);

    // CamelCase / subsequence fuzzy match `wvp` -> `webviewProvider.ts`
    const fuzzy = filterAndRankMentions(sampleCatalog, 'wvp');
    expect(fuzzy[0].relPath).toBe('src/ui/webviewProvider.ts');

    // Folder drilldown `src/agents/` ranks folder first and its child file second
    const drilldown = filterAndRankMentions(sampleCatalog, 'src/agents/');
    expect(drilldown[0].id).toBe('folder:src/agents');
    expect(drilldown[1].id).toBe('file:src/agents/plannerAgent.ts');

    // Line range suffix `:15-40` attaches range to file item and filters out folders
    const ranged = filterAndRankMentions(sampleCatalog, 'types.ts:15-40');
    expect(ranged).toHaveLength(1);
    expect(ranged[0]).toMatchObject({
      id: 'file:src/types.ts:15-40',
      token: 'src/types.ts:15-40',
      startLine: 15,
      endLine: 40,
    });
  });

  it('inserts selected mentions cleanly, syncs inline + pinned chips, and removes mentions without double spaces', () => {
    const initial = 'Please update @plan for folders';
    const trigger = detectMentionTrigger(initial, 19)!; // right after `@plan`
    const chosen = sampleCatalog.find((c) => c.id === 'file:src/agents/plannerAgent.ts')!;
    const applied = applyMentionSelection(initial, trigger, chosen);
    expect(applied.text).toBe('Please update @src/agents/plannerAgent.ts for folders');

    // Inline token + pinned item deduplicate cleanly
    const pinnedOnly: MentionItem[] = [
      sampleCatalog.find((c) => c.id === 'folder:src/agents')!,
    ];
    const effective = collectEffectiveMentions(
      `${applied.text} and fix #problems`,
      pinnedOnly,
      sampleCatalog
    );
    expect(effective.map((m) => m.id)).toEqual([
      'folder:src/agents',
      'file:src/agents/plannerAgent.ts',
      'problems',
    ]);

    // Removing an inline mention strips it cleanly without double spaces
    const afterRemove = removeMentionEverywhere(
      applied.text,
      pinnedOnly,
      chosen
    );
    expect(afterRemove.text).toBe('Please update for folders');
    expect(afterRemove.pinnedMentions).toHaveLength(1);
  });

  it('ignores numeric issue references (#42) while extracting valid #changes and @folder/ tokens', () => {
    const tokens = extractInlineMentionTokens(
      'Resolve issue #42 in @src/agents/ and verify #changes.'
    );
    expect(tokens.map((t) => t.token)).toEqual(['src/agents/', 'changes']);
  });

  it('extracts workspace-relative paths from dropped file:// URIs and rejects external paths', () => {
    const dropPayload = [
      'file:///Users/demo/repo/src/agents/plannerAgent.ts',
      'file:///Users/demo/repo/src/ui',
      'file:///etc/passwd',
    ].join('\r\n');
    const rels = extractDroppedPaths(dropPayload, '/Users/demo/repo');
    expect(rels).toEqual(['src/agents/plannerAgent.ts', 'src/ui']);
  });
});

describe('workspaceContext & FleetOrchestrator end-to-end mention resolution', () => {
  it('indexes files/folders and resolves @file:line-range, @folder/, @selection, @problems, and @changes safely', async () => {
    const repoDir = await makeTempDir('fleet-mentions-repo-');
    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.email', 'test@example.com']);
    await runGit(repoDir, ['config', 'user.name', 'Test User']);

    await fs.mkdir(path.join(repoDir, 'src', 'services'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'node_modules', 'ignored-pkg'), { recursive: true });

    await fs.writeFile(
      path.join(repoDir, 'src', 'services', 'math.ts'),
      [
        'export function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
        '',
        'export function multiply(a: number, b: number): number {',
        '  return a * b;',
        '}',
      ].join('\n'),
      'utf8'
    );
    await fs.writeFile(
      path.join(repoDir, 'node_modules', 'ignored-pkg', 'index.js'),
      'module.exports = {};\n',
      'utf8'
    );

    await runGit(repoDir, ['add', '.']);
    await runGit(repoDir, ['commit', '-m', 'Initial commit']);

    // Create an uncommitted working tree modification for @changes
    await fs.writeFile(
      path.join(repoDir, 'src', 'services', 'math.ts'),
      [
        'export function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
        '',
        'export function multiply(a: number, b: number): number {',
        '  // updated comment',
        '  return a * b;',
        '}',
      ].join('\n'),
      'utf8'
    );

    const catalog = await buildMentionCatalog(repoDir, {
      activeEditor: {
        relPath: 'src/services/math.ts',
        fileName: 'math.ts',
        hasSelection: true,
        selectionStartLine: 1,
        selectionEndLine: 3,
        selectedText: 'export function add(a: number, b: number): number {\n  return a + b;\n}',
      },
      diagnostics: [
        {
          relPath: 'src/services/math.ts',
          line: 6,
          column: 3,
          severity: 'warning',
          message: 'Unexpected placeholder comment',
          source: 'eslint',
        },
      ],
    });

    expect(catalog.some((c) => c.id === 'folder:src/services')).toBe(true);
    expect(catalog.some((c) => c.id === 'file:src/services/math.ts')).toBe(true);
    expect(catalog.some((c) => c.relPath?.includes('node_modules'))).toBe(false);

    const resolved = await resolvePromptContextSnippets({
      workspaceRoot: repoDir,
      prompt:
        'Inspect @src/services/math.ts:5-8 and @src/services/ plus @selection, @problems, @changes, and ignore @../../etc/passwd',
      runtime: {
        activeEditor: {
          relPath: 'src/services/math.ts',
          fileName: 'math.ts',
          hasSelection: true,
          selectionStartLine: 1,
          selectionEndLine: 3,
          selectedText: 'export function add(a: number, b: number): number {\n  return a + b;\n}',
        },
        diagnostics: [
          {
            relPath: 'src/services/math.ts',
            line: 6,
            column: 3,
            severity: 'warning',
            message: 'Unexpected placeholder comment',
            source: 'eslint',
          },
        ],
      },
    });

    const combined = resolved.snippets.join('\n\n');
    expect(combined).toContain('Referenced File: `src/services/math.ts` (lines 5–8 of 8)');
    expect(combined).toContain('Referenced Folder: `src/services/` (1 file(s))');
    expect(combined).toContain('export function multiply');
    expect(combined).toContain('Active Editor Selection: `src/services/math.ts` (lines 1–3)');
    expect(combined).toContain('Workspace Problems (`@problems` — 1 total)');
    expect(combined).toContain('Unexpected placeholder comment');
    expect(combined).toContain('Workspace Git Changes (`@changes`)');
    expect(combined).toContain('+  // updated comment');
    expect(combined).not.toContain('/etc/passwd');
  });

  it('passes resolved @file and @folder mentions into Planner prompt during FleetOrchestrator.run (planOnly) and persists attachedMentions', async () => {
    const repoDir = await makeTempDir('fleet-orch-mentions-');
    const storageDir = await makeTempDir('fleet-orch-storage-');
    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.email', 'test@example.com']);
    await runGit(repoDir, ['config', 'user.name', 'Test User']);

    await fs.mkdir(path.join(repoDir, 'src', 'auth'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'src', 'auth', 'token.ts'),
      'export interface AuthToken { sub: string; exp: number; }\n',
      'utf8'
    );
    await runGit(repoDir, ['add', '.']);
    await runGit(repoDir, ['commit', '-m', 'init']);

    let capturedPlannerPrompt = '';
    const mockLm: LmClient = {
      async sendRequest(opts: LmRequestOptions): Promise<LmResponse> {
        if (opts.role === 'planner') {
          capturedPlannerPrompt = opts.userPrompt;
        }
        return {
          text: JSON.stringify({
            summary: 'Add refresh helper to auth module',
            testCommand: '',
            acceptanceCriteria: ['AuthToken refresh works'],
            subtasks: [
              {
                id: 'auth-refresh',
                role: 'Auth Token Refresh',
                ownedPaths: ['src/auth/token.ts'],
                instructions: 'Add isExpired helper.',
              },
            ],
          }),
          modelId: 'mock-high',
          modelName: 'Mock High',
          inputTokens: 100,
          outputTokens: 80,
          toolCallsExecuted: 0,
        };
      },
    };

    const orchestrator = new FleetOrchestrator(mockLm, new WorktreeManager(storageDir));
    await orchestrator.initializeSessions(repoDir);

    const pinnedFolder: MentionItem = {
      id: 'folder:src/auth',
      kind: 'folder',
      label: 'auth/',
      description: 'src/auth/',
      token: 'src/auth/',
      relPath: 'src/auth',
    };

    const state = await orchestrator.run({
      prompt: 'Add token expiration helper to @src/auth/token.ts',
      workspaceRoot: repoDir,
      attachedMentions: [pinnedFolder],
      planOnly: true,
      settings: {
        plannerModelId: '',
        evaluatorModelId: '',
        workerModelId: '',
        maxWorkers: 4,
        maxIterations: 2,
        reviewOnPass: true,
        testCommand: '',
        testTimeoutSeconds: 30,
        autoMerge: false,
      },
    });

    expect(state.phase).toBe('plan_ready');
    expect(state.attachedMentions).toEqual([pinnedFolder]);
    expect(capturedPlannerPrompt).toContain('# Attached Editor Context');
    expect(capturedPlannerPrompt).toContain('Referenced Folder: `src/auth/`');
    expect(capturedPlannerPrompt).toContain('Referenced File: `src/auth/token.ts`');
    expect(capturedPlannerPrompt).toContain('export interface AuthToken');
  });
});
