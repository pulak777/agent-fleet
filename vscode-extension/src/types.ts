/**
 * Core domain types shared across the Agent Fleet extension host and webview UI.
 */

export type ModelRole = 'planner' | 'evaluator' | 'worker';
export type ModelTier = 'high' | 'low';

export type MentionKind =
  | 'file'
  | 'folder'
  | 'selection'
  | 'active_file'
  | 'open_editors'
  | 'git_changes'
  | 'problems';

export interface MentionItem {
  /** Stable identifier, e.g. `file:src/types.ts`, `folder:src/ui`, `selection`, `problems`. */
  id: string;
  kind: MentionKind;
  /** Short display name shown on pills and autocomplete rows, e.g. `types.ts` or `ui/`. */
  label: string;
  /** Secondary hint/path, e.g. `src/types.ts`, `main.ts:40-58`, `2 errors, 1 warning`. */
  description?: string;
  /** Token inserted after `@` in the textbox, e.g. `src/types.ts`, `src/ui/`, `problems`. */
  token: string;
  /** Normalized workspace-relative POSIX path for `file` and `folder` items. */
  relPath?: string;
  /** Optional 1-based start line for file/selection slices. */
  startLine?: number;
  /** Optional 1-based inclusive end line for file/selection slices. */
  endLine?: number;
  /** True when currently open or recently visited in VS Code tabs. */
  isRecent?: boolean;
}

export interface ActiveEditorSnapshot {
  relPath: string;
  fileName: string;
  languageId?: string;
  hasSelection: boolean;
  selectionStartLine?: number;
  selectionEndLine?: number;
}

export interface ModelDescriptor {
  id: string;
  name: string;
  vendor: string;
  family: string;
  version: string;
  maxInputTokens: number;
  suggestedTier: ModelTier;
}

export interface TierModelSelection {
  plannerModelId: string;
  evaluatorModelId: string;
  workerModelId: string;
}

export interface Subtask {
  id: string;
  role: string;
  ownedPaths: string[];
  instructions: string;
  /** Optional scoped verification/test command for this worker's module/service. */
  testCommand?: string;
}

export interface ExecutionPlan {
  summary: string;
  testCommand: string;
  acceptanceCriteria: string[];
  subtasks: Subtask[];
}

export type PlanVersionSource =
  | 'initial'
  | 'iteration_refinement'
  | 'replan'
  | 'manual'
  | 'restored';

export interface PlanIterationRef {
  runNumber: number;
  iteration: number;
}

export interface PlanVersionRecord {
  /** Monotonically increasing 1-based version number within the session. */
  version: number;
  timestamp: string;
  source: PlanVersionSource;
  /** Optional human-readable description of why this plan version was created. */
  reason?: string;
  /** Run number this version was created for (when created during/before a run). */
  runNumber?: number;
  /** Iteration number this version was created for (e.g. 2 when refined before Iteration 2). */
  iteration?: number;
  /** All (runNumber, iteration) executions that ran using this plan version. */
  iterationsUsed: PlanIterationRef[];
  plan: ExecutionPlan;
  markdown: string;
  filePath: string;
  plannerModelId?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface WorkerRunReport {
  workerId: string;
  role: string;
  branch: string;
  worktreePath: string;
  ownedPaths: string[];
  status: 'idle' | 'running' | 'committed' | 'no_changes' | 'failed';
  summary: string;
  toolCalls: number;
  lastTool?: string;
  error?: string;
}

export interface ChangedFileSummary {
  path: string;
  status: 'A' | 'M' | 'D' | 'R' | string;
}

export interface WorkerDiffSummary {
  workerId: string;
  diff: string;
  changedFiles: ChangedFileSummary[];
  mergeConflict?: string;
}

export interface GateResult {
  iteration: number;
  succeeded: boolean;
  summary: string;
  failureLog: string;
  stagingBranch: string;
  baseBranch: string;
  stagedDiff: string;
  changedFiles: ChangedFileSummary[];
  workerDiffs?: Record<string, WorkerDiffSummary>;
}

export interface WorkerEvalVerdict {
  workerId: string;
  role: string;
  approved: boolean;
  score: number;
  summary: string;
  issues: string[];
  feedback: string;
  changedFiles: ChangedFileSummary[];
  /** True when carried forward from a previously approved iteration without re-running the Evaluator LLM. */
  carriedForward?: boolean;
  /** True when a contract/architecture/ownership/testCommand issue requires High-Tier Planner refinement. */
  needsReplan?: boolean;
}

export interface EvalVerdict {
  approved: boolean;
  score: number;
  summary: string;
  issues: string[];
  feedbackByWorker: Record<string, string>;
  workerVerdicts?: WorkerEvalVerdict[];
  /** True when mid-loop High-Tier Planner refinement is needed before the next worker iteration. */
  needsReplan?: boolean;
}

export interface RoundRecord {
  iteration: number;
  planVersion?: number;
  gateSucceeded: boolean;
  gateSummary: string;
  evalApproved: boolean;
  evalScore: number;
  evalSummary: string;
}

export interface TelemetrySnapshot {
  highTierTokens: number;
  lowTierTokens: number;
  plannerTokens: number;
  evaluatorTokens: number;
  workerTokens: number;
  highTierCalls: number;
  lowTierCalls: number;
  offloadPercent: number;
}

export type FleetPhase =
  | 'idle'
  | 'planning'
  | 'plan_ready'
  | 'workers_running'
  | 'merge_gate'
  | 'evaluating'
  | 'awaiting_review'
  | 'completed'
  | 'halted'
  | 'cancelled'
  | 'error';

export type SessionChangesStatus = 'none' | 'staged' | 'merged' | 'applied' | 'discarded';

export interface PersistedWorktreeInfo {
  runId: string;
  repoDir: string;
  baseBranch: string;
  baseCommit: string;
  runRootDir: string;
  stagingBranch: string;
  stagingWorktreePath: string;
}

export interface EvalReportRecord {
  id: string;
  runNumber: number;
  iteration: number;
  planVersion?: number;
  timestamp: string;
  gateSucceeded: boolean;
  gateSummary: string;
  failureLog: string;
  verdict: EvalVerdict;
  changedFiles: ChangedFileSummary[];
  evaluatorModelId?: string;
  inputTokens: number;
  outputTokens: number;
}

export interface FleetSession {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  workspaceRoot: string;
  runCount: number;
  changesStatus: SessionChangesStatus;
  worktree: PersistedWorktreeInfo | null;
  currentPlanVersion: number;
  planVersions: PlanVersionRecord[];
  planMarkdown: string;
  planFilePath: string | null;
  evalMarkdown: string;
  evalFilePath: string | null;
  evalReports: EvalReportRecord[];
  runState: FleetRunState;
}

export interface FleetSessionSummary {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  phase: FleetPhase;
  prompt: string;
  changedFilesCount: number;
  changesStatus: SessionChangesStatus;
  hasPlan: boolean;
  currentPlanVersion: number;
  planVersionCount: number;
  evalCount: number;
  lastScore: number | null;
  lastApproved: boolean | null;
}

export interface ActivityLogEntry {
  timestamp: string;
  author: string;
  tier: ModelTier | 'deterministic';
  message: string;
}

export interface FleetRunState {
  runId: string | null;
  phase: FleetPhase;
  prompt: string;
  attachedMentions?: MentionItem[];
  iteration: number;
  maxIterations: number;
  plan: ExecutionPlan | null;
  workers: WorkerRunReport[];
  lastGateResult: GateResult | null;
  lastVerdict: EvalVerdict | null;
  roundHistory: RoundRecord[];
  telemetry: TelemetrySnapshot;
  stagingBranch: string | null;
  baseBranch: string | null;
  changedFiles: ChangedFileSummary[];
  logs: ActivityLogEntry[];
  errorMessage?: string;
}

export interface FleetSettings {
  plannerModelId: string;
  evaluatorModelId: string;
  workerModelId: string;
  maxWorkers: number;
  maxIterations: number;
  maxWorkerToolRounds?: number;
  reviewOnPass: boolean;
  testCommand: string;
  testTimeoutSeconds: number;
  autoMerge: boolean;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface LmRequestOptions {
  role: ModelRole;
  tier: ModelTier;
  /** Optional identifier (e.g. worker subtask id) included in debug logs. */
  label?: string;
  modelId?: string;
  systemPrompt: string;
  userPrompt: string;
  tools?: AgentToolDefinition[];
  maxToolRounds?: number;
  /** Optional override in ms for stream inactivity timeout per LLM round (default 60_000ms). */
  streamIdleTimeoutMs?: number;
  /** Optional override in ms for initial response / first chunk timeout per LLM round (default 90_000ms). */
  firstChunkTimeoutMs?: number;
  onToolCall?: (toolName: string, input: Record<string, unknown>) => void;
  onTextChunk?: (chunk: string) => void;
  signal?: AbortSignal;
}

export interface LmResponse {
  text: string;
  modelId: string;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  toolCallsExecuted: number;
  hitToolRoundLimit?: boolean;
}

export interface LmClient {
  sendRequest(options: LmRequestOptions): Promise<LmResponse>;
}

export function createEmptyTelemetry(): TelemetrySnapshot {
  return {
    highTierTokens: 0,
    lowTierTokens: 0,
    plannerTokens: 0,
    evaluatorTokens: 0,
    workerTokens: 0,
    highTierCalls: 0,
    lowTierCalls: 0,
    offloadPercent: 0,
  };
}

export function createInitialRunState(maxIterations = 3): FleetRunState {
  return {
    runId: null,
    phase: 'idle',
    prompt: '',
    iteration: 0,
    maxIterations,
    plan: null,
    workers: [],
    lastGateResult: null,
    lastVerdict: null,
    roundHistory: [],
    telemetry: createEmptyTelemetry(),
    stagingBranch: null,
    baseBranch: null,
    changedFiles: [],
    logs: [],
  };
}
