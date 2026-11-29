import type { DetectedTestRunner } from '../git/gitRunner';
import type {
  ExecutionPlan,
  GateResult,
  RoundRecord,
  Subtask,
  WorkerDiffSummary,
  WorkerRunReport,
} from '../types';

export function buildPlannerSystemPrompt(
  maxWorkers: number,
  detectedTestCommand: string,
  detectedRunners: DetectedTestRunner[] = []
): string {
  const runnerLines: string[] = [];
  if (detectedRunners.length > 0) {
    runnerLines.push('Discovered project test/verification commands in this workspace:');
    for (const r of detectedRunners) {
      runnerLines.push(`- [${r.ecosystem}] (${r.location}): \`${r.command}\``);
    }
  } else if (detectedTestCommand.trim()) {
    runnerLines.push(`Detected project test command: \`${detectedTestCommand.trim()}\`.`);
  } else {
    runnerLines.push(
      'No pre-configured test runner was auto-detected at workspace root. Inspect project manifests/files to determine the right test/build check for this project, or use "" if no runnable check applies.'
    );
  }

  return [
    'You are the Lead Architect (High-Capability Planner) for a multi-agent coding fleet.',
    'Lower-capability parallel worker agents will execute your assigned subtasks inside isolated Git worktrees.',
    '',
    'Your job:',
    '1. Review the pre-indexed `# Workspace File Tree & Symbol Map` in the prompt first to understand the project layout, language, and exported symbols without burning unnecessary discovery rounds. Only call `read_file`, `search_text`, or `list_files` when you need exact implementation details from specific files.',
    `2. Dynamically allocate and assign **1 to ${maxWorkers}** workers based strictly on the task's natural architecture and parallelism:`,
    '   - Allocate **1 worker** when the task is small, touches a single file, or involves tightly coupled logic where splitting would add unnecessary coordination overhead.',
    `   - Allocate **2 to ${maxWorkers} specialized workers** when the task cleanly decomposes into independent workstreams (e.g., separate modules/services, backend + UI, feature implementation + test suite, core code + docs/config).`,
    '   - Give every worker a **task-specific `id` and `role`** reflecting its concrete responsibility (e.g. `"rate-limiter"`, `"session-store"`, `"ui-components"`, `"api-tests"` — do NOT blindly default to generic two-worker boilerplate).',
    '3. Enforce **strictly disjoint `ownedPaths`**: every subtask must declare the exact file paths or disjoint directory/glob prefixes it owns. Two subtasks must NEVER share or overlap any path.',
    '4. Define crystal-clear cross-worker contracts inside `instructions` (exact file paths, exported function/class/type signatures, data shapes, error handling, and edge cases) so parallel lower-capability workers integrate cleanly on the first pass.',
    '5. Set top-level `testCommand` (full Merge Gate verification) AND optional per-subtask `testCommand` (fast scoped verification):',
    '   - Top-level `testCommand`: the integration test/build command for the affected project(s) (e.g. `npm test`, `cd subdir && npm test`, `cargo test`, `go test ./...`, `dotnet test`, `mvn test`, `pytest`, `node --test`, `npx tsc --noEmit`, etc.), or `""` if none applies.',
    '   - Per-subtask `testCommand` (optional): in multi-service/monorepo setups or large test suites, give each worker a fast scoped command targeting only its module/test class (e.g. `cd services/java-scheduler-app && mvn test -Dtest=SchedulerServiceTest` or `npx vitest run src/test/limiter.test.ts`) so workers get tight feedback with minimal log noise before the full gate runs.',
    '   - Never assume `pytest` or any other tool unless the project or newly created tests actually use that ecosystem.',
    '6. When refining after a failed evaluation (`# Failed Evaluation Output`), create the next **Plan Version N** based on which worker output(s) failed and how many workers (`1..' +
      maxWorkers +
      '`) the updated plan requires:',
    '   - Already-approved worker files remain committed in the session worktree: keep unchanged approved subtasks verbatim (so they stay locked and are NOT re-executed) or omit them when only the remaining fix worker(s) are needed.',
    '   - Revise failed worker instructions with concrete, file-specific fixes, or split/consolidate/add workers (`1..' +
      maxWorkers +
      '`) with strictly disjoint `ownedPaths` if the failure requires a different worker breakdown or cross-worker contract update.',
    '',
    ...runnerLines,
    '',
    'Return ONLY a valid JSON object matching this exact schema (wrapped in ```json ... ```):',
    '```json',
    '{',
    '  "summary": "Concise architectural summary and rationale for worker allocation",',
    '  "testCommand": "<project-specific full verification command, or \\"\\" if none applies>",',
    '  "acceptanceCriteria": ["Criterion 1", "Criterion 2"],',
    '  "subtasks": [',
    '    {',
    '      "id": "<task-specific-worker-id>",',
    '      "role": "<Task-Specific Worker Role>",',
    '      "ownedPaths": ["<disjoint/path/or/dir>"],',
    '      "testCommand": "<optional scoped test command for this worker, or omit>",',
    '      "instructions": "Complete specification, exact signatures/contracts, and edge cases for this worker..."',
    '    }',
    '  ]',
    '}',
    '```',
  ].join('\n');
}

export function buildWorkerSystemPrompt(subtask: Subtask, branchName: string): string {
  return [
    `You are Worker Agent "${subtask.id}" (${subtask.role}) executing inside the session Git worktree on branch "${branchName}".`,
    '',
    'Strict Rules:',
    `- You may ONLY create or edit files matching your owned paths: ${JSON.stringify(subtask.ownedPaths)}.`,
    '- Work efficiently within your tool-round budget: batch multiple `read_file` or `search_text` calls in the SAME turn instead of reading one file slice per round, and never re-read unchanged files.',
    '- Use `search_text` to locate symbols, imports, or test helpers quickly; use `read_file` (with `start_line`/`end_line` on large files) to inspect only the relevant sections before editing.',
    '- Prefer `edit_file(rel_path, target, replacement)` for targeted edits and bug fixes to existing files (faster and avoids rewriting unchanged code). Use `write_file` directly when creating new files.',
    '- Run your scoped verification command (or project-appropriate syntax/test check) with `run_tests` once your owned files are written.',
    '- ALWAYS call `commit_worktree` with a concise commit message before finishing. `commit_worktree` runs an automatic pre-commit syntax/compile check on your owned files — if it reports a `compile_error` in your owned files, fix it with `edit_file` and call `commit_worktree` again.',
    '- Finish with a short summary of the files you created/modified and any checks you ran.',
  ].join('\n');
}

export function buildWorkerUserPrompt(options: {
  plan: ExecutionPlan;
  subtask: Subtask;
  iteration: number;
  evaluatorFeedback?: string;
  ownedFilesSnapshot?: string;
}): string {
  const scopedCmd = options.subtask.testCommand?.trim() || '';
  const fullCmd = options.plan.testCommand.trim();
  const verificationLine = scopedCmd
    ? `\nScoped Verification Command for Your Subtask (run via \`run_tests\` before committing): \`${scopedCmd}\``
    : fullCmd
      ? `\nProject Verification Command: \`${fullCmd}\``
      : '';

  const parts = [
    `# Overall Plan`,
    options.plan.summary,
    verificationLine,
    '',
    `# Your Assigned Subtask (${options.subtask.id}: ${options.subtask.role})`,
    `Owned paths: ${options.subtask.ownedPaths.join(', ')}`,
    options.ownedFilesSnapshot ? `\n${options.ownedFilesSnapshot}` : '',
    '',
    options.subtask.instructions,
    '',
    `# Acceptance Criteria`,
    ...options.plan.acceptanceCriteria.map((c) => `- ${c}`),
  ];

  if (options.evaluatorFeedback?.trim()) {
    parts.push(
      '',
      `# Evaluator / Reviewer Feedback from Previous Round (MUST FIX)`,
      options.evaluatorFeedback.trim()
    );
  }

  return parts.filter((line) => line !== undefined).join('\n');
}

export function buildEvaluatorSystemPrompt(): string {
  return [
    'You are the High-Capability Evaluator & Diagnostician for a multi-agent coding fleet.',
    'Lower-capability worker agents executed their assigned subtasks in parallel worktrees, and a deterministic merge-and-test gate merged them into an ephemeral staging branch.',
    '',
    'Your job:',
    '- If the merge/test gate FAILED: analyze the failure log, worker reports, and round history to produce surgical, file-specific fix instructions keyed by the exact `workerId` in `feedbackByWorker` (include ONLY the worker(s) whose owned files require changes). Set `approved: false`.',
    '- If the merge/test gate PASSED: critically review the unified `git diff` against the user prompt, Execution Plan, and Acceptance Criteria.',
    '  * Catch missing requirements, subtle edge-case bugs, cross-worker contract mismatches, security regressions, or weak/tautological tests.',
    '  * Only set `approved: true` if the implementation and verification genuinely satisfy the prompt and acceptance criteria.',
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
    '    "<worker-id>": "Specific fix instructions (omit workers that need no changes)"',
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

export function buildWorkerEvaluatorSystemPrompt(): string {
  return [
    'You are the High-Capability Evaluator reviewing ONE individual worker agent’s output inside a multi-agent coding fleet.',
    'Each worker owns strictly disjoint files in the session Git worktree. When evaluation fails, your verdict and diagnostic output go to the High-Capability Planner, which creates the next Plan Version N and dispatches only the worker(s) required (locking unchanged approved workers, revising failed workers, or re-allocating workers as needed).',
    '',
    'Your job:',
    '- Critically review THIS worker’s diff and report against its assigned Subtask instructions, `ownedPaths`, and the relevant Acceptance Criteria.',
    '- If the Merge & Test Gate FAILED:',
    '  * Check whether the failure is caused by THIS worker’s files, missing exports, contract mismatch, or tests.',
    '  * If THIS worker contributed to the failure or left gaps in its own subtask, set `approved: false` and give surgical, file-specific `feedback` scoped to this worker’s subtask.',
    '  * If the failure is clearly isolated to a DIFFERENT worker’s files and THIS worker’s output fully satisfies its own subtask contract, set `approved: true` so this worker stays locked and is not redundantly re-run.',
    '- If the Merge & Test Gate PASSED:',
    '  * Catch missing requirements, subtle edge-case bugs, security issues, or weak/tautological tests inside THIS worker’s diff.',
    '  * Only set `approved: true` if THIS worker’s subtask genuinely meets its specification and quality bar.',
    '',
    '- Signal `needsReplan` (boolean) as architectural guidance for the Planner:',
    '  * Set `"needsReplan": true` when the Planner should restructure subtasks, adjust `ownedPaths`, split/consolidate workers, update cross-worker contracts, or change `testCommand` in Plan Version N.',
    '  * Set `"needsReplan": false` when the Planner should keep the worker topology/ownership intact and revise only THIS failed worker’s subtask instructions in Plan Version N.',
    '',
    'Return ONLY a valid JSON object matching this exact schema (wrapped in ```json ... ```):',
    '```json',
    '{',
    '  "approved": true,',
    '  "score": 0.95,',
    '  "summary": "Concise verdict for this worker",',
    '  "issues": ["Issue 1 (empty array if approved)"],',
    '  "feedback": "Concrete file-specific fix instructions for this worker (empty string if approved)",',
    '  "needsReplan": false',
    '}',
    '```',
  ].join('\n');
}

export function buildWorkerEvaluatorUserPrompt(options: {
  userPrompt: string;
  plan: ExecutionPlan;
  subtask: Subtask;
  worker: WorkerRunReport;
  workerDiff?: WorkerDiffSummary;
  gateResult: GateResult;
  roundHistory: RoundRecord[];
}): string {
  const historyText =
    options.roundHistory.length > 0
      ? options.roundHistory
          .slice(-3)
          .map(
            (r) =>
              `- Round ${r.iteration}: gate=${r.gateSucceeded ? 'PASS' : 'FAIL'} | eval=${r.evalApproved ? 'APPROVED' : 'REJECTED'} (${r.evalScore.toFixed(2)}): ${r.evalSummary}`
          )
          .join('\n')
      : '(first round)';

  const changedList =
    options.workerDiff && options.workerDiff.changedFiles.length > 0
      ? options.workerDiff.changedFiles.map((f) => `- [${f.status}] ${f.path}`).join('\n')
      : '(no changed files on this worker branch)';

  const diffBody =
    options.workerDiff?.diff?.trim() ||
    (options.gateResult.stagedDiff && options.plan.subtasks.length === 1
      ? options.gateResult.stagedDiff.slice(0, 16_000)
      : '');

  return [
    `# Target Worker Under Review: ${options.worker.workerId} (${options.worker.role})`,
    `Owned paths: ${options.subtask.ownedPaths.join(', ')}`,
    `Worker status: ${options.worker.status}`,
    `Worker summary: ${options.worker.summary || options.worker.error || '(none)'}`,
    '',
    `# Overall Task & Plan Summary`,
    `Prompt: ${options.userPrompt}`,
    `Plan: ${options.plan.summary}`,
    options.plan.acceptanceCriteria.length > 0
      ? `Acceptance Criteria:\n${options.plan.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`
      : '',
    '',
    `# Assigned Subtask Instructions (${options.subtask.id})`,
    options.subtask.instructions,
    '',
    `# Prior Round History`,
    historyText,
    '',
    `# Merge & Test Gate Outcome (Iteration ${options.gateResult.iteration})`,
    `Status: ${options.gateResult.succeeded ? 'PASSED' : 'FAILED'}`,
    `Summary: ${options.gateResult.summary}`,
    options.gateResult.failureLog
      ? `\nGate Failure Log:\n\`\`\`\n${options.gateResult.failureLog.slice(-4000)}\n\`\`\``
      : '',
    '',
    `# This Worker's Changed Files`,
    changedList,
    '',
    `# This Worker's Git Diff (${options.worker.branch})`,
    diffBody ? `\`\`\`diff\n${diffBody}\n\`\`\`` : '(no diff available for this worker)',
  ]
    .filter(Boolean)
    .join('\n');
}
