import { parseExecutionPlan } from '../agents/jsonParser';
import { findOwnedPathOverlaps } from '../tools/pathGuard';
import type {
  EvalReportRecord,
  ExecutionPlan,
  PlanVersionRecord,
  PlanVersionSource,
  Subtask,
} from '../types';

export interface PlanMarkdownMeta {
  prompt?: string;
  sessionTitle?: string;
  version?: number;
  source?: PlanVersionSource;
  reason?: string;
  runNumber?: number;
  iteration?: number;
}

export function formatPlanSourceLabel(source: PlanVersionSource): string {
  switch (source) {
    case 'initial':
      return 'Initial Plan';
    case 'iteration_refinement':
      return 'Iteration Refinement';
    case 'replan':
      return 'Re-plan';
    case 'manual':
      return 'Manual Edit';
    case 'restored':
      return 'Restored';
  }
}

export function formatPlanVersionHeaderLine(meta: {
  version: number;
  source?: PlanVersionSource;
  reason?: string;
  runNumber?: number;
  iteration?: number;
}): string {
  const parts: string[] = [`v${meta.version}`];
  if (meta.runNumber !== undefined && meta.iteration !== undefined) {
    parts.push(`Run #${meta.runNumber} · Iteration ${meta.iteration}`);
  } else if (meta.iteration !== undefined) {
    parts.push(`Iteration ${meta.iteration}`);
  }
  if (meta.reason?.trim()) {
    parts.push(meta.reason.trim().replace(/\r?\n/g, ' '));
  } else if (meta.source) {
    parts.push(formatPlanSourceLabel(meta.source));
  }
  return `> **Plan Version**: ${parts.join(' — ')}`;
}

/**
 * Strips any `> **Plan Version**: ...` header line before the first `## ` section
 * so manual saves can be checked for real content edits without false version bumps.
 */
export function stripPlanVersionHeader(markdown: string): string {
  const lines = (markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let seenH2 = false;
  for (const line of lines) {
    if (!seenH2 && /^##\s+/.test(line)) {
      seenH2 = true;
    }
    if (!seenH2 && /^>\s*\*\*Plan Version\*\*\s*:/i.test(line)) {
      continue;
    }
    out.push(line);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Updates an existing `> **Plan Version**: ...` header line (or inserts one under `# ...` / `> **Task**: ...`)
 * when stamping a new Markdown plan version. Leaves raw JSON documents untouched.
 */
export function stampPlanVersionInMarkdown(
  markdown: string,
  meta: {
    version: number;
    source?: PlanVersionSource;
    reason?: string;
    runNumber?: number;
    iteration?: number;
  }
): string {
  const normalized = (markdown ?? '').replace(/\r\n/g, '\n').trimEnd();
  if (!normalized || normalized.trimStart().startsWith('{')) {
    return `${normalized}\n`;
  }

  const headerLine = formatPlanVersionHeaderLine(meta);
  const lines = normalized.split('\n');
  const h2Idx = lines.findIndex((l) => /^##\s+/.test(l));
  const searchLimit = h2Idx >= 0 ? h2Idx : lines.length;

  for (let i = 0; i < searchLimit; i++) {
    if (/^>\s*\*\*Plan Version\*\*\s*:/i.test(lines[i])) {
      lines[i] = headerLine;
      return `${lines.join('\n').trimEnd()}\n`;
    }
  }

  // Insert after `> **Task**: ...` if present before H2, otherwise after `# ...` H1 if present
  const taskIdx = lines.findIndex((l, idx) => idx < searchLimit && /^>\s*\*\*Task\*\*\s*:/i.test(l));
  if (taskIdx >= 0) {
    lines.splice(taskIdx + 1, 0, headerLine);
    return `${lines.join('\n').trimEnd()}\n`;
  }

  const h1Idx = lines.findIndex((l, idx) => idx < searchLimit && /^#\s+/.test(l));
  if (h1Idx >= 0) {
    const afterH1 = lines[h1Idx + 1]?.trim() === '' ? h1Idx + 2 : h1Idx + 1;
    lines.splice(afterH1, 0, headerLine, '');
    return `${lines.join('\n').trimEnd()}\n`;
  }

  return `${normalized}\n`;
}

/**
 * Renders an ExecutionPlan into clean, human-editable Markdown (`plan.md`)
 * that round-trips deterministically via `parsePlanFromMarkdown`.
 */
export function serializePlanToMarkdown(
  plan: ExecutionPlan,
  meta?: PlanMarkdownMeta
): string {
  const lines: string[] = ['# Execution Plan', ''];

  const hasTask = Boolean(meta?.prompt?.trim());
  const hasVersion = typeof meta?.version === 'number' && meta.version > 0;

  if (hasTask) {
    lines.push(`> **Task**: ${meta!.prompt!.trim().replace(/\r?\n/g, ' ')}`);
  }
  if (hasVersion) {
    lines.push(
      formatPlanVersionHeaderLine({
        version: meta!.version!,
        source: meta?.source,
        reason: meta?.reason,
        runNumber: meta?.runNumber,
        iteration: meta?.iteration,
      })
    );
  }
  if (hasTask || hasVersion) {
    lines.push('');
  }

  lines.push('## Summary', plan.summary.trim() || 'Parallel execution plan', '');
  const trimmedCmd = plan.testCommand.trim();
  lines.push(
    '## Test Command',
    trimmedCmd ? `\`${trimmedCmd}\`` : '_None (merge & evaluator review only)_',
    ''
  );

  lines.push('## Acceptance Criteria');
  if (plan.acceptanceCriteria.length > 0) {
    for (const criterion of plan.acceptanceCriteria) {
      lines.push(`- ${criterion.trim()}`);
    }
  } else {
    lines.push('_None specified._');
  }
  lines.push('');

  lines.push('## Subtasks', '');
  for (const subtask of plan.subtasks) {
    lines.push(`### ${subtask.id}: ${subtask.role}`);
    const formattedPaths = subtask.ownedPaths.map((p) => `\`${p}\``).join(', ');
    lines.push(`- **Owned Paths**: ${formattedPaths}`);
    if (subtask.testCommand?.trim()) {
      lines.push(`- **Test Command**: \`${subtask.testCommand.trim()}\``);
    }
    lines.push('', subtask.instructions.trim(), '');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function stripBackticks(raw: string): string {
  return raw.trim().replace(/^`+|`+$/g, '').trim();
}

function cleanPathToken(raw: string): string {
  const unbackticked = stripBackticks(raw);
  if (
    (unbackticked.startsWith('"') && unbackticked.endsWith('"')) ||
    (unbackticked.startsWith("'") && unbackticked.endsWith("'"))
  ) {
    return unbackticked.slice(1, -1).trim();
  }
  return unbackticked;
}

function parseOwnedPathsLine(rawValue: string): string[] {
  const stripped = rawValue.trim().replace(/^\[|\]$/g, '');
  if (!stripped) {
    return [];
  }
  return stripped
    .split(',')
    .map((part) => cleanPathToken(part))
    .filter(Boolean);
}

/**
 * Parses a `plan.md` Markdown document (or JSON fallback) into a validated,
 * strictly disjoint `ExecutionPlan`.
 */
export function parsePlanFromMarkdown(
  markdown: string,
  fallbackTestCommand = '',
  maxWorkers = 8
): ExecutionPlan {
  const trimmed = (markdown ?? '').trim();
  if (!trimmed) {
    throw new Error('Plan markdown cannot be empty.');
  }

  // Fallback to JSON parser if user provided raw JSON or a standalone JSON code fence without Markdown sections
  if (trimmed.startsWith('{') || (!/^##\s+Subtasks\b/im.test(trimmed) && trimmed.includes('"subtasks"'))) {
    const plan = parseExecutionPlan(trimmed, fallbackTestCommand, maxWorkers);
    const overlaps = findOwnedPathOverlaps(plan.subtasks);
    if (overlaps.length > 0) {
      throw new Error(`Overlapping ownedPaths detected: ${overlaps.join('; ')}`);
    }
    return plan;
  }

  const lines = trimmed.split(/\r?\n/);
  let currentH2 = '';
  let inFence = false;
  let fenceMarker = '';

  const h2Buffers: Record<string, string[]> = {};
  interface RawSubtaskBlock {
    heading: string;
    lines: string[];
  }
  const subtaskBlocks: RawSubtaskBlock[] = [];
  let activeSubtask: RawSubtaskBlock | null = null;

  for (const line of lines) {
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[2].charAt(0);
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
    }

    if (!inFence) {
      const h2Match = /^##\s+(.+?)\s*$/.exec(line);
      if (h2Match) {
        activeSubtask = null;
        currentH2 = h2Match[1].trim().toLowerCase();
        if (!h2Buffers[currentH2]) {
          h2Buffers[currentH2] = [];
        }
        continue;
      }

      if (currentH2 === 'subtasks') {
        const h3Match = /^###\s+(.+?)\s*$/.exec(line);
        if (h3Match) {
          activeSubtask = { heading: h3Match[1].trim(), lines: [] };
          subtaskBlocks.push(activeSubtask);
          continue;
        }
      }
    }

    if (currentH2 === 'subtasks' && activeSubtask) {
      activeSubtask.lines.push(line);
    } else if (currentH2) {
      h2Buffers[currentH2].push(line);
    }
  }

  if (subtaskBlocks.length === 0) {
    throw new Error(
      'Plan must include a `## Subtasks` section with at least one `### <worker-id>: <role>` heading.'
    );
  }
  if (subtaskBlocks.length > maxWorkers) {
    throw new Error(
      `Plan defines ${subtaskBlocks.length} subtasks, exceeding maxWorkers (${maxWorkers}).`
    );
  }

  const summary =
    (h2Buffers['summary'] ?? []).join('\n').trim() || 'Parallel execution plan';

  const rawTestSection = (h2Buffers['test command'] ?? []).join('\n').trim();
  let testCommand = fallbackTestCommand;
  if (rawTestSection) {
    const codeBlockMatch = /```(?:\w+)?\s*([\s\S]*?)```/.exec(rawTestSection);
    const candidate = codeBlockMatch
      ? codeBlockMatch[1].trim()
      : stripBackticks(rawTestSection.split(/\r?\n/)[0] ?? '');
    if (
      !candidate ||
      /^_none\b/i.test(candidate) ||
      /^(none|n\/a|null)$/i.test(candidate)
    ) {
      testCommand = '';
    } else {
      testCommand = candidate;
    }
  }

  const acceptanceCriteria: string[] = [];
  for (const rawLine of h2Buffers['acceptance criteria'] ?? []) {
    const bulletMatch = /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/.exec(rawLine);
    if (bulletMatch) {
      const text = bulletMatch[1].trim();
      if (text && text.toLowerCase() !== '_none specified._') {
        acceptanceCriteria.push(text);
      }
    }
  }

  const subtasks: Subtask[] = subtaskBlocks.map((block, idx) => {
    const sepMatch = /^(.+?)\s*(?::|—|·|\s-\s)\s*(.+)$/.exec(block.heading);
    const id = (sepMatch ? sepMatch[1] : block.heading).trim() || `worker-${idx + 1}`;
    const role = (sepMatch ? sepMatch[2] : `Worker ${idx + 1}`).trim();

    let ownedPaths: string[] = [];
    let subtaskTestCommand: string | undefined;
    const instructionLines: string[] = [];
    let collectingPathBullets = false;
    let foundOwnedPathsLine = false;

    for (const bLine of block.lines) {
      if (!foundOwnedPathsLine) {
        const ownedMatch =
          /^\s*(?:[-*]\s*)?(?:\*\*Owned Paths\*\*|Owned Paths)\s*:\s*(.*)$/i.exec(bLine);
        if (ownedMatch) {
          foundOwnedPathsLine = true;
          const inlinePaths = parseOwnedPathsLine(ownedMatch[1]);
          if (inlinePaths.length > 0) {
            ownedPaths.push(...inlinePaths);
          } else {
            collectingPathBullets = true;
          }
          continue;
        }
      } else if (collectingPathBullets) {
        const subBullet = /^\s+[-*]\s+(.+?)\s*$/.exec(bLine);
        if (subBullet) {
          const parsed = parseOwnedPathsLine(subBullet[1]);
          ownedPaths.push(...parsed);
          continue;
        }
        if (bLine.trim() !== '') {
          collectingPathBullets = false;
        }
      }

      if (!subtaskTestCommand) {
        const subTestMatch =
          /^\s*(?:[-*]\s*)?(?:\*\*Test Command\*\*|Test Command)\s*:\s*(.*)$/i.exec(bLine);
        if (subTestMatch) {
          const cleaned = stripBackticks(subTestMatch[1]);
          if (cleaned && !/^(_none\b|none|n\/a|null)$/i.test(cleaned)) {
            subtaskTestCommand = cleaned;
          }
          continue;
        }
      }

      instructionLines.push(bLine);
    }

    ownedPaths = Array.from(new Set(ownedPaths.filter(Boolean)));
    const instructions = instructionLines.join('\n').trim();

    if (ownedPaths.length === 0) {
      throw new Error(
        `Subtask "${id}" must specify \`- **Owned Paths**: \`path/to/file\`\` under its heading.`
      );
    }
    if (!instructions) {
      throw new Error(`Subtask "${id}" must include implementation instructions.`);
    }

    return subtaskTestCommand
      ? { id, role, ownedPaths, instructions, testCommand: subtaskTestCommand }
      : { id, role, ownedPaths, instructions };
  });

  const ids = new Set<string>();
  for (const st of subtasks) {
    if (ids.has(st.id)) {
      throw new Error(`Duplicate subtask id "${st.id}". Each subtask must have a unique id.`);
    }
    ids.add(st.id);
  }

  const overlaps = findOwnedPathOverlaps(subtasks);
  if (overlaps.length > 0) {
    throw new Error(`Overlapping ownedPaths detected: ${overlaps.join('; ')}`);
  }

  return {
    summary,
    testCommand,
    acceptanceCriteria,
    subtasks,
  };
}

export function serializePlanHistoryToMarkdown(options: {
  sessionTitle: string;
  prompt: string;
  versions: PlanVersionRecord[];
  currentVersion: number;
}): string {
  const { sessionTitle, prompt, versions, currentVersion } = options;
  const lines: string[] = [`# Plan Version History — ${sessionTitle}`, ''];

  if (prompt.trim()) {
    lines.push(`> **Task**: ${prompt.trim().replace(/\r?\n/g, ' ')}`, '');
  }

  if (versions.length === 0) {
    lines.push('_No plan versions recorded yet for this session._', '');
    return `${lines.join('\n').trimEnd()}\n`;
  }

  lines.push(
    `**Active Plan Version**: \`v${currentVersion}\` (${versions.length} total version${versions.length === 1 ? '' : 's'})`,
    '',
    '## Version Timeline',
    '',
    '| Version | Source | Created For | Iterations Executed | Workers | Timestamp |',
    '| --- | --- | --- | --- | --- | --- |'
  );

  for (const v of versions) {
    const activeMark = v.version === currentVersion ? ' **(active)**' : '';
    const createdFor =
      v.runNumber !== undefined && v.iteration !== undefined
        ? `Run #${v.runNumber} · Iter ${v.iteration}`
        : v.iteration !== undefined
          ? `Iter ${v.iteration}`
          : '—';
    const executedStr =
      v.iterationsUsed.length > 0
        ? v.iterationsUsed.map((it) => `Run #${it.runNumber} · Iter ${it.iteration}`).join(', ')
        : '_Not executed_';
    lines.push(
      `| \`v${v.version}\`${activeMark} | ${formatPlanSourceLabel(v.source)} | ${createdFor} | ${executedStr} | ${v.plan.subtasks.length} | ${v.timestamp.slice(0, 19).replace('T', ' ')} |`
    );
  }

  lines.push('', '---', '');

  for (const v of [...versions].reverse()) {
    const activeLabel = v.version === currentVersion ? ' (Active)' : '';
    const iterList =
      v.iterationsUsed.length > 0
        ? v.iterationsUsed.map((it) => `Run #${it.runNumber} · Iteration ${it.iteration}`).join(', ')
        : 'None yet';
    lines.push(
      `## Version v${v.version}${activeLabel} — ${formatPlanSourceLabel(v.source)}`,
      '',
      `- **Timestamp**: ${v.timestamp}`,
      `- **Reason**: ${v.reason?.trim() || formatPlanSourceLabel(v.source)}`,
      `- **Iterations Executed**: ${iterList}`,
      `- **Summary**: ${v.plan.summary}`,
      `- **Test Command**: ${v.plan.testCommand.trim() ? `\`${v.plan.testCommand.trim()}\`` : '_None_'}`
    );
    if (v.plannerModelId) {
      const tok = (v.inputTokens ?? 0) + (v.outputTokens ?? 0);
      lines.push(
        `- **Planner Model**: \`${v.plannerModelId}\`${tok > 0 ? ` (${tok.toLocaleString()} tokens)` : ''}`
      );
    }
    lines.push('', '### Subtasks');
    for (const st of v.plan.subtasks) {
      lines.push(
        `- **\`${st.id}\`** (${st.role}) — Owned Paths: ${st.ownedPaths.map((p) => `\`${p}\``).join(', ')}`
      );
    }
    lines.push('', '---', '');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export function serializeSingleEvalReportToMarkdown(report: EvalReportRecord): string {
  const verdictLabel = report.verdict.approved ? 'APPROVED' : 'CHANGES REQUESTED';
  const gateLabel = report.gateSucceeded ? 'PASSED' : 'FAILED';
  const lines: string[] = [
    `## Run ${report.runNumber} · Iteration ${report.iteration} — ${verdictLabel} (Score: ${report.verdict.score.toFixed(2)})`,
    '',
    `- **Timestamp**: ${report.timestamp}`,
  ];
  if (report.planVersion !== undefined) {
    lines.push(`- **Plan Version**: \`v${report.planVersion}\``);
  }
  lines.push(
    `- **Merge & Test Gate**: ${gateLabel} — ${report.gateSummary}`,
    `- **Evaluator Verdict**: **${verdictLabel}** (Score \`${report.verdict.score.toFixed(2)}\`)`
  );

  if (report.evaluatorModelId) {
    lines.push(
      `- **Evaluator Model**: \`${report.evaluatorModelId}\` (${(report.inputTokens + report.outputTokens).toLocaleString()} tokens)`
    );
  }

  lines.push('', '### Evaluator Summary', report.verdict.summary || '_No summary provided._', '');

  if (report.verdict.workerVerdicts && report.verdict.workerVerdicts.length > 0) {
    lines.push(
      '### Per-Worker Evaluation',
      '',
      '| Worker | Role | Status | Score | Summary |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const wv of report.verdict.workerVerdicts) {
      const st = wv.approved
        ? wv.carriedForward
          ? 'APPROVED (kept)'
          : 'APPROVED'
        : 'RETRY REQUIRED';
      const safeSummary = (wv.summary || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      lines.push(
        `| \`${wv.workerId}\` | ${wv.role.replace(/\|/g, '\\|')} | **${st}** | ${wv.score.toFixed(2)} | ${safeSummary} |`
      );
    }
    lines.push('');
  }

  if (report.verdict.issues.length > 0) {
    lines.push('### Identified Issues');
    for (const issue of report.verdict.issues) {
      lines.push(`- ${issue}`);
    }
    lines.push('');
  }

  const feedbackEntries = Object.entries(report.verdict.feedbackByWorker);
  if (feedbackEntries.length > 0) {
    lines.push('### Targeted Worker Feedback');
    for (const [workerId, fb] of feedbackEntries) {
      lines.push(`#### \`${workerId}\``, fb, '');
    }
  }

  if (report.changedFiles.length > 0) {
    lines.push(`### Changed Files (${report.changedFiles.length})`);
    for (const f of report.changedFiles) {
      lines.push(`- \`[${f.status}]\` \`${f.path}\``);
    }
    lines.push('');
  }

  if (report.failureLog) {
    lines.push('### Gate Failure Log', '```text', report.failureLog.trim(), '```', '');
  }

  return lines.join('\n');
}

/**
 * Renders all evaluation rounds for a session into a complete `eval-report.md` artifact.
 */
export function serializeEvalReportsToMarkdown(options: {
  sessionTitle: string;
  prompt: string;
  reports: EvalReportRecord[];
  plan?: ExecutionPlan | null;
  currentPlanVersion?: number;
}): string {
  const { sessionTitle, prompt, reports, plan, currentPlanVersion } = options;
  const lines: string[] = [`# Evaluation Reports — ${sessionTitle}`, ''];

  if (prompt.trim()) {
    lines.push(`> **Task**: ${prompt.trim().replace(/\r?\n/g, ' ')}`, '');
  }
  if (plan?.summary) {
    const verLabel = currentPlanVersion && currentPlanVersion > 0 ? ` (v${currentPlanVersion})` : '';
    lines.push(`**Active Plan${verLabel}**: ${plan.summary}`, '');
  }

  if (reports.length === 0) {
    lines.push('_No evaluation runs recorded yet for this session._', '');
    return `${lines.join('\n').trimEnd()}\n`;
  }

  const latest = reports[reports.length - 1];
  const hasPlanVersions = reports.some((r) => typeof r.planVersion === 'number');
  if (hasPlanVersions) {
    lines.push(
      '## Overview',
      '',
      `| Run | Iter | Merge Gate | Verdict | Score | Changed Files | Plan | Timestamp |`,
      `| --- | --- | --- | --- | --- | --- | --- | --- |`
    );
    for (const r of reports) {
      lines.push(
        `| #${r.runNumber} | ${r.iteration} | ${r.gateSucceeded ? 'PASS' : 'FAIL'} | ${r.verdict.approved ? 'APPROVED' : 'REJECTED'} | ${r.verdict.score.toFixed(2)} | ${r.changedFiles.length} | ${r.planVersion ? `v${r.planVersion}` : '—'} | ${r.timestamp.slice(0, 19).replace('T', ' ')} |`
      );
    }
  } else {
    lines.push(
      '## Overview',
      '',
      `| Run | Iter | Merge Gate | Verdict | Score | Changed Files | Timestamp |`,
      `| --- | --- | --- | --- | --- | --- | --- |`
    );
    for (const r of reports) {
      lines.push(
        `| #${r.runNumber} | ${r.iteration} | ${r.gateSucceeded ? 'PASS' : 'FAIL'} | ${r.verdict.approved ? 'APPROVED' : 'REJECTED'} | ${r.verdict.score.toFixed(2)} | ${r.changedFiles.length} | ${r.timestamp.slice(0, 19).replace('T', ' ')} |`
      );
    }
  }
  lines.push(
    '',
    `**Latest Outcome**: ${latest.verdict.approved ? 'APPROVED' : 'CHANGES REQUESTED'} (Score \`${latest.verdict.score.toFixed(2)}\`) — ${latest.verdict.summary}`,
    '',
    '---',
    ''
  );

  // Render most recent first so latest verdict details are immediately at top
  for (const r of [...reports].reverse()) {
    lines.push(serializeSingleEvalReportToMarkdown(r), '---', '');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}
