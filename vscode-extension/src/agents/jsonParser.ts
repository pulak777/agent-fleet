import type {
  ChangedFileSummary,
  EvalVerdict,
  ExecutionPlan,
  Subtask,
  WorkerEvalVerdict,
} from '../types';

const JSON_FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/i;

export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = (rawText ?? '').trim();
  const fenceMatch = JSON_FENCE_RE.exec(trimmed);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to slicing outermost braces
  }

  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Model response did not contain a valid JSON object.');
  }

  const sliced = candidate.slice(start, end + 1);
  const parsed = JSON.parse(sliced);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Parsed JSON value is not an object.');
  }
  return parsed as Record<string, unknown>;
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
