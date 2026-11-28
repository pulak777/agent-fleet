import type { ExecutionPlan, GateResult, RoundRecord, Subtask, WorkerRunReport } from '../types';

export function buildPlannerSystemPrompt(maxWorkers: number, detectedTestCommand: string): string {
  return [
    'You are the Lead Architect (High-Capability Planner) for a multi-agent coding fleet.',
    'Lower-capability parallel worker agents will execute each subtask independently in isolated Git worktrees.',
    '',
    'Your job:',
    '1. Inspect the repository using your read-only tools (list_files, read_file, search_text) to understand existing conventions, imports, and structure.',
    `2. Partition the user's request into 1 to ${maxWorkers} strictly NON-OVERLAPPING subtasks (for example: implementation worker(s) and a dedicated test worker).`,
    '3. Every subtask MUST declare exact `ownedPaths` (file paths or disjoint directories). Two subtasks must NEVER share or overlap any file path.',
    '4. Give crystal-clear, unambiguous contracts (exact file paths, exported symbols, function/class signatures, input validation, error types, and edge cases) so lower-capability workers can implement them without guessing.',
    '',
    `Detected project test command: "${detectedTestCommand}". Keep or refine it in \`testCommand\`.`,
    '',
    'Return ONLY a valid JSON object matching this exact schema (wrapped in ```json ... ```):',
    '```json',
    '{',
    '  "summary": "Concise architectural summary of the plan",',
    '  "testCommand": "pytest",',
    '  "acceptanceCriteria": ["Criterion 1", "Criterion 2"],',
    '  "subtasks": [',
    '    {',
    '      "id": "worker-1",',
    '      "role": "Core Implementation",',
    '      "ownedPaths": ["path/to/impl.py"],',
    '      "instructions": "Exact requirements, signatures, edge cases..."',
    '    },',
    '    {',
    '      "id": "worker-2",',
    '      "role": "Unit Tests",',
    '      "ownedPaths": ["tests/test_impl.py"],',
    '      "instructions": "Exact test cases and assertions..."',
    '    }',
    '  ]',
    '}',
    '```',
  ].join('\n');
}

export function buildWorkerSystemPrompt(subtask: Subtask, branchName: string): string {
  return [
    `You are Worker Agent "${subtask.id}" (${subtask.role}) executing inside an isolated Git worktree on branch "${branchName}".`,
    '',
    'Strict Rules:',
    `- You may ONLY create or edit files matching your owned paths: ${JSON.stringify(subtask.ownedPaths)}.`,
    '- Use `list_files` and `read_file` to inspect existing files before editing.',
    '- Use `write_file` to write complete, clean, working code.',
    '- Run syntax checks or targeted tests with `run_tests` when helpful.',
    '- ALWAYS call `commit_worktree` with a concise commit message before finishing so your changes are merged by the gate.',
    '- Finish with a short summary of the files you created/modified and any checks you ran.',
  ].join('\n');
}

export function buildWorkerUserPrompt(options: {
  plan: ExecutionPlan;
  subtask: Subtask;
  iteration: number;
  evaluatorFeedback?: string;
}): string {
  const parts = [
    `# Overall Plan`,
    options.plan.summary,
    '',
    `# Your Assigned Subtask (${options.subtask.id}: ${options.subtask.role})`,
    `Owned paths: ${options.subtask.ownedPaths.join(', ')}`,
    '',
    options.subtask.instructions,
    '',
    `# Acceptance Criteria`,
    ...options.plan.acceptanceCriteria.map((c) => `- ${c}`),
  ];

  if (options.iteration > 1 && options.evaluatorFeedback) {
    parts.push(
      '',
      `# Evaluator Feedback from Previous Round (MUST FIX)`,
      options.evaluatorFeedback
    );
  }

  return parts.join('\n');
}

export function buildEvaluatorSystemPrompt(): string {
  return [
    'You are the High-Capability Evaluator & Diagnostician for a multi-agent coding fleet.',
    'Lower-capability worker agents wrote the code and tests in parallel worktrees, and a deterministic merge-and-test gate merged them into an ephemeral staging branch.',
    '',
    'Your job:',
    '- If the merge/test gate FAILED: analyze the failure log, worker reports, and round history to produce surgical, file-specific fix instructions keyed by workerId in `feedbackByWorker`. Set `approved: false`.',
    '- If the merge/test gate PASSED: critically review the unified `git diff` against the user prompt, Execution Plan, and Acceptance Criteria.',
    '  * Catch missing requirements, subtle edge-case bugs, security regressions, or weak/tautological tests written by lower-capability workers.',
    '  * Only set `approved: true` if the implementation and tests genuinely satisfy the prompt and acceptance criteria.',
    '  * If rejecting, provide concrete, file-specific `feedbackByWorker` instructions for only the worker(s) that need to make fixes.',
    '',
    'Return ONLY a valid JSON object matching this exact schema (wrapped in ```json ... ```):',
    '```json',
    '{',
    '  "approved": true,',
    '  "score": 0.95,',
    '  "summary": "Concise verdict summary",',
    '  "issues": ["Issue 1 (empty array if approved)"],',
    '  "feedbackByWorker": {',
    '    "worker-1": "Specific fix instructions (omit workers that need no changes)"',
    '  }',
    '}',
    '```',
  ].join('\n');
}

export function buildEvaluatorUserPrompt(options: {
  userPrompt: string;
  plan: ExecutionPlan;
  workers: WorkerRunReport[];
  gateResult: GateResult;
  roundHistory: RoundRecord[];
}): string {
  const workerSummaries = options.workers
    .map(
      (w) =>
        `### ${w.workerId} (${w.role}) — status: ${w.status}\nOwned paths: ${w.ownedPaths.join(', ')}\nReport: ${w.summary || w.error || '(none)'}`
    )
    .join('\n\n');

  const historyText =
    options.roundHistory.length > 0
      ? options.roundHistory
          .map(
            (r) =>
              `- Round ${r.iteration}: gate=${r.gateSucceeded ? 'PASS' : 'FAIL'} (${r.gateSummary}) | eval=${r.evalApproved ? 'APPROVED' : 'REJECTED'} (score ${r.evalScore.toFixed(2)}): ${r.evalSummary}`
          )
          .join('\n')
      : '(none — first round)';

  return [
    `# Original User Prompt`,
    options.userPrompt,
    '',
    `# Execution Plan`,
    JSON.stringify(options.plan, null, 2),
    '',
    `# Worker Reports (Iteration ${options.gateResult.iteration})`,
    workerSummaries,
    '',
    `# Prior Round History`,
    historyText,
    '',
    `# Merge & Test Gate Outcome`,
    `Status: ${options.gateResult.succeeded ? 'PASSED' : 'FAILED'}`,
    `Summary: ${options.gateResult.summary}`,
    options.gateResult.failureLog ? `\nFailure Log:\n\`\`\`\n${options.gateResult.failureLog}\n\`\`\`` : '',
    '',
    `# Staged Unified Git Diff (${options.gateResult.baseBranch}..${options.gateResult.stagingBranch})`,
    options.gateResult.stagedDiff
      ? `\`\`\`diff\n${options.gateResult.stagedDiff}\n\`\`\``
      : '(no diff available)',
  ]
    .filter(Boolean)
    .join('\n');
}
