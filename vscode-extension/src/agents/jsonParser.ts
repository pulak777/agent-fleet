import type {
  ChangedFileSummary,
  EvalVerdict,
  ExecutionPlan,
  Subtask,
  WorkerEvalVerdict,
} from '../types';

function asObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not valid JSON
  }
  return undefined;
}

// Returns the index of the `}` closing the object opened at `start`, ignoring braces inside strings.
function findBalancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}' && --depth === 0) {
      return i;
    }
  }
  return -1;
}

export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = (rawText ?? '').trim();

  const whole = asObject(trimmed);
  if (whole) {
    return whole;
  }

  // Scan every top-level `{` so code fences embedded in string values or prose
  // around the JSON cannot truncate or hide the object.
  let from = trimmed.indexOf('{');
  while (from !== -1) {
    const end = findBalancedEnd(trimmed, from);
    if (end === -1) {
      break;
    }
    const obj = asObject(trimmed.slice(from, end + 1));
    if (obj) {
      return obj;
    }
    from = trimmed.indexOf('{', from + 1);
  }

  throw new Error(
    from === -1 && !trimmed.includes('{')
      ? 'Model response did not contain a valid JSON object.'
      : 'Model response did not contain a complete, valid JSON object (it may be truncated or malformed).'
  );
}

export function parseExecutionPlan(
  rawText: string,
  fallbackTestCommand: string,
  maxWorkers: number
): ExecutionPlan {
  const data = extractJsonObject(rawText);
  const rawSubtasks = data.subtasks;
  if (!Array.isArray(rawSubtasks) || rawSubtasks.length === 0) {
    throw new Error('ExecutionPlan must include a non-empty `subtasks` array.');
  }

  const subtasks: Subtask[] = rawSubtasks.slice(0, maxWorkers).map((item, idx) => {
    const obj = (item ?? {}) as Record<string, unknown>;
    const id = String(obj.id || `worker-${idx + 1}`).trim();
    const role = String(obj.role || `Worker ${idx + 1}`).trim();
    const ownedPaths = Array.isArray(obj.ownedPaths)
      ? obj.ownedPaths.map((p) => String(p).trim()).filter(Boolean)
      : [];
    const instructions = String(obj.instructions || '').trim();
    if (!instructions) {
      throw new Error(`Subtask "${id}" is missing \`instructions\`.`);
    }
    if (ownedPaths.length === 0) {
      throw new Error(`Subtask "${id}" must declare at least one ownedPath.`);
    }
    let subtaskTestCmd: string | undefined;
    if (typeof obj.testCommand === 'string') {
      const rawSubCmd = obj.testCommand.trim();
      if (rawSubCmd && !/^(none|n\/a|null)$/i.test(rawSubCmd)) {
        subtaskTestCmd = rawSubCmd;
      }
    }
    return subtaskTestCmd
      ? { id, role, ownedPaths, instructions, testCommand: subtaskTestCmd }
      : { id, role, ownedPaths, instructions };
  });

  const acceptanceCriteria = Array.isArray(data.acceptanceCriteria)
    ? data.acceptanceCriteria.map((c) => String(c).trim()).filter(Boolean)
    : [];

  let testCommand = fallbackTestCommand.trim();
  if (typeof data.testCommand === 'string') {
    const rawCmd = data.testCommand.trim();
    testCommand = /^(none|n\/a|null)$/i.test(rawCmd) ? '' : rawCmd;
  }

  return {
    summary: String(data.summary || 'Parallel execution plan').trim(),
    testCommand,
    acceptanceCriteria,
    subtasks,
  };
}

export function parseEvalVerdict(rawText: string, gateSucceeded: boolean): EvalVerdict {
  const data = extractJsonObject(rawText);
  const approved = gateSucceeded && Boolean(data.approved);
  const rawScore = Number(data.score);
  const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(1, rawScore)) : approved ? 1 : 0;
  const summary = String(data.summary || (approved ? 'Approved by Evaluator.' : 'Changes requested by Evaluator.')).trim();
  const issues = Array.isArray(data.issues)
    ? data.issues.map((i) => String(i).trim()).filter(Boolean)
    : [];

  const feedbackByWorker: Record<string, string> = {};
  if (data.feedbackByWorker && typeof data.feedbackByWorker === 'object' && !Array.isArray(data.feedbackByWorker)) {
    for (const [k, v] of Object.entries(data.feedbackByWorker as Record<string, unknown>)) {
      const text = String(v ?? '').trim();
      if (text) {
        feedbackByWorker[k] = text;
      }
    }
  }

  return {
    approved,
    score,
    summary,
    issues,
    feedbackByWorker,
    needsReplan: Boolean(data.needsReplan),
  };
}

export function parseWorkerEvalVerdict(
  rawText: string,
  meta: { workerId: string; role: string; changedFiles: ChangedFileSummary[] }
): WorkerEvalVerdict {
  const data = extractJsonObject(rawText);
  const approved = Boolean(data.approved);
  const rawScore = Number(data.score);
  const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(1, rawScore)) : approved ? 1 : 0;
  const summary = String(
    data.summary || (approved ? `Approved ${meta.workerId}.` : `Changes requested for ${meta.workerId}.`)
  ).trim();
  const issues = Array.isArray(data.issues)
    ? data.issues.map((i) => String(i).trim()).filter(Boolean)
    : [];

  let feedback = typeof data.feedback === 'string' ? data.feedback.trim() : '';
  if (
    !feedback &&
    data.feedbackByWorker &&
    typeof data.feedbackByWorker === 'object' &&
    !Array.isArray(data.feedbackByWorker)
  ) {
    const fbMap = data.feedbackByWorker as Record<string, unknown>;
    const matched = fbMap[meta.workerId] ?? Object.values(fbMap)[0];
    if (typeof matched === 'string') {
      feedback = matched.trim();
    }
  }
  if (!approved && !feedback) {
    feedback = issues.length > 0 ? issues.join('\n') : summary;
  }

  return {
    workerId: meta.workerId,
    role: meta.role,
    approved,
    score,
    summary,
    issues,
    feedback: approved ? '' : feedback,
    changedFiles: meta.changedFiles,
    needsReplan: approved ? false : Boolean(data.needsReplan),
  };
}
