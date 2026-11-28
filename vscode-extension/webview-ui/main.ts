import type {
  EvalReportRecord,
  FleetPhase,
  FleetRunState,
  FleetSession,
  FleetSessionSummary,
  FleetSettings,
  ModelDescriptor,
  ModelRole,
  PlanVersionRecord,
  PlanVersionSource,
} from '../src/types';

declare function acquireVsCodeApi(): {
  postMessage: (msg: unknown) => void;
};

const vscode = acquireVsCodeApi();

type LogFilter = 'all' | 'high' | 'low' | 'deterministic';
type ActiveTab = 'pipeline' | 'plan' | 'eval' | 'changes';
type PostEvalMode = 'none' | 'replan' | 'refine';

interface WebviewState {
  models: ModelDescriptor[];
  settings: FleetSettings | null;
  sessions: FleetSessionSummary[];
  activeSession: FleetSession | null;
  runState: FleetRunState | null;
  lastSyncedSessionId: string | null;
  activeTab: ActiveTab;
  draftPrompt: string;
  modelsExpanded: boolean;
  logFilter: LogFilter;
  isEditingPlan: boolean;
  draftPlanMarkdown: string;
  planSaveError: string | null;
  selectedPlanVersion: number | null;
  postEvalMode: PostEvalMode;
  replanGuidance: string;
  refineFeedback: string;
}

const uiState: WebviewState = {
  models: [],
  settings: null,
  sessions: [],
  activeSession: null,
  runState: null,
  lastSyncedSessionId: null,
  activeTab: 'pipeline',
  draftPrompt: '',
  modelsExpanded: false,
  logFilter: 'all',
  isEditingPlan: false,
  draftPlanMarkdown: '',
  planSaveError: null,
  selectedPlanVersion: null,
  postEvalMode: 'none',
  replanGuidance: '',
  refineFeedback: '',
};

function escapeHtml(text: string): string {
  return (text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderModelOptions(models: ModelDescriptor[], selectedId: string): string {
  const autoSelected = !selectedId ? 'selected' : '';
  const opts = [`<option value="" ${autoSelected}>Auto-select best match</option>`];
  for (const m of models) {
    const sel = m.id === selectedId ? 'selected' : '';
    opts.push(
      `<option value="${escapeHtml(m.id)}" ${sel}>${escapeHtml(m.name)} (${escapeHtml(m.family)} · ${m.suggestedTier})</option>`
    );
  }
  return opts.join('');
}

function isRunning(phase?: FleetPhase): boolean {
  return (
    phase === 'planning' ||
    phase === 'workers_running' ||
    phase === 'merge_gate' ||
    phase === 'evaluating'
  );
}

function phaseBadgeInfo(phase?: FleetPhase): { label: string; cls: string } {
  switch (phase) {
    case 'planning':
      return { label: 'Planning', cls: 'running' };
    case 'plan_ready':
      return { label: 'Plan Ready', cls: 'ok' };
    case 'workers_running':
      return { label: 'Workers Running', cls: 'running' };
    case 'merge_gate':
      return { label: 'Merge & Test Gate', cls: 'running' };
    case 'evaluating':
      return { label: 'Evaluating', cls: 'running' };
    case 'awaiting_review':
      return { label: 'Review Ready', cls: 'ok' };
    case 'completed':
      return { label: 'Completed', cls: 'ok' };
    case 'halted':
      return { label: 'Halted', cls: 'warn' };
    case 'cancelled':
      return { label: 'Cancelled', cls: 'warn' };
    case 'error':
      return { label: 'Error', cls: 'err' };
    default:
      return { label: 'Idle', cls: '' };
  }
}

function stageVisualState(
  stage: 'planner' | 'workers' | 'gate' | 'eval',
  r: FleetRunState | null
): { cls: string; icon: string } {
  if (!r || r.phase === 'idle') {
    return { cls: '', icon: '○' };
  }

  if (r.phase === 'plan_ready') {
    return stage === 'planner' ? { cls: 'done', icon: '✓' } : { cls: '', icon: '○' };
  }

  const order: Record<string, number> = {
    planning: 1,
    workers_running: 2,
    merge_gate: 3,
    evaluating: 4,
    awaiting_review: 5,
    completed: 5,
  };
  const stageIdx = { planner: 1, workers: 2, gate: 3, eval: 4 }[stage];

  if (r.phase === 'error') {
    if (stage === 'planner' && !r.plan) {
      return { cls: 'err', icon: '✗' };
    }
    if (stage === 'workers' && r.plan && !r.lastGateResult) {
      return { cls: 'err', icon: '✗' };
    }
    if (stage === 'gate' && r.lastGateResult && !r.lastVerdict) {
      return { cls: 'err', icon: '✗' };
    }
    if (stage === 'planner' && r.plan) {
      return { cls: 'done', icon: '✓' };
    }
    return { cls: '', icon: '○' };
  }

  if (r.phase === 'completed' && !r.workers.length) {
    return stage === 'planner' ? { cls: 'done', icon: '✓' } : { cls: '', icon: '○' };
  }

  const cur = order[r.phase] ?? 0;
  if (cur === stageIdx) {
    return { cls: 'active', icon: '◉' };
  }
  if (cur > stageIdx || (stage === 'planner' && r.plan)) {
    return { cls: 'done', icon: '✓' };
  }
  if (stage === 'workers' && r.workers.length > 0) {
    const anyFailed = r.workers.some((w) => w.status === 'failed');
    return anyFailed ? { cls: 'err', icon: '✗' } : { cls: 'done', icon: '✓' };
  }
  if (stage === 'gate' && r.lastGateResult) {
    return r.lastGateResult.succeeded ? { cls: 'done', icon: '✓' } : { cls: 'err', icon: '✗' };
  }
  if (stage === 'eval' && r.lastVerdict) {
    return r.lastVerdict.approved ? { cls: 'done', icon: '✓' } : { cls: 'err', icon: '✗' };
  }
  return { cls: '', icon: '○' };
}

function resolveModelLabel(models: ModelDescriptor[], id: string): string {
  if (!id) {
    return 'Auto';
  }
  const found = models.find((m) => m.id === id);
  return found ? found.name : id;
}

function workerBadgeClass(status: string): string {
  if (status === 'committed') {
    return 'ok';
  }
  if (status === 'failed') {
    return 'err';
  }
  if (status === 'no_changes') {
    return 'warn';
  }
  return 'low';
}

function changesStatusBadge(session: FleetSession | null): string {
  if (!session) {
    return '';
  }
  switch (session.changesStatus) {
    case 'staged':
      return '<span class="badge ok">Staged in Worktree</span>';
    case 'merged':
      return '<span class="badge high">Merged</span>';
    case 'applied':
      return '<span class="badge low">Applied to Tree</span>';
    case 'discarded':
      return '<span class="badge deterministic">Discarded</span>';
    default:
      return '<span class="badge deterministic">No Changes</span>';
  }
}

function renderPostEvalControls(session: FleetSession | null, active: boolean): string {
  const r = session?.runState;
  if (!session || !r || active) {
    return '';
  }

  const hasPlan = Boolean(r.plan);
  const isPostEval =
    r.phase === 'awaiting_review' ||
    r.phase === 'halted' ||
    (r.phase === 'completed' && session.evalReports.length > 0);
  const isPlanReady = r.phase === 'plan_ready' || (r.phase === 'completed' && hasPlan && !r.workers.length);

  if (!isPostEval && !isPlanReady && !(r.phase === 'error' && hasPlan)) {
    return '';
  }

  const replanDrawerHtml =
    uiState.postEvalMode === 'replan'
      ? `
      <div class="inline-drawer">
        <label><strong>Re-run High-Tier Planner</strong> <span class="muted">Optional guidance</span></label>
        <textarea id="replan-guidance-input" placeholder="e.g. Split shared types into a dedicated worker, or use an alternative approach...">${escapeHtml(uiState.replanGuidance)}</textarea>
        <div class="row wrap">
          <button id="btn-confirm-replan" class="sm">Generate New Plan</button>
          <button id="btn-confirm-replan-exec" class="secondary sm">Re-plan &amp; Execute</button>
          <button id="btn-close-posteval-drawer" class="secondary sm">Cancel</button>
        </div>
      </div>`
      : '';

  const refineDrawerHtml =
    uiState.postEvalMode === 'refine'
      ? `
      <div class="inline-drawer">
        <label><strong>Refine Session Changes</strong> <span class="muted">Builds on staged worktree</span></label>
        <textarea id="refine-feedback-input" placeholder="Optional instructions for workers (leave blank to apply latest Evaluator feedback)...">${escapeHtml(uiState.refineFeedback)}</textarea>
        <div class="row wrap">
          <button id="btn-confirm-refine" class="sm">Run Refinement Round</button>
          <button id="btn-close-posteval-drawer" class="secondary sm">Cancel</button>
        </div>
      </div>`
      : '';

  if (isPlanReady) {
    return `
      <div class="alert ok">
        <div class="alert-title">Plan Ready (${r.plan?.subtasks.length ?? 0} Parallel Worker${(r.plan?.subtasks.length ?? 0) === 1 ? '' : 's'})</div>
        <div>${escapeHtml(r.plan?.summary ?? '')}</div>
        <div class="row wrap">
          <button id="btn-exec-plan" class="sm">Execute Plan</button>
          <button id="btn-jump-edit-plan" class="secondary sm">Edit Plan (plan.md)</button>
          <button id="btn-toggle-replan" class="secondary sm">Re-run Planning</button>
        </div>
        ${replanDrawerHtml}
      </div>`;
  }

  const isPassing = r.phase === 'awaiting_review' || r.lastVerdict?.approved === true;
  const bannerCls = isPassing ? 'ok' : r.phase === 'error' ? 'err' : 'warn';
  const title =
    r.phase === 'awaiting_review'
      ? `Evaluation Passed · Score ${(r.lastVerdict?.score ?? 1).toFixed(2)}`
      : r.phase === 'halted'
        ? `Evaluation Halted After ${r.maxIterations} Iteration(s) · Score ${(r.lastVerdict?.score ?? 0).toFixed(2)}`
        : r.phase === 'error'
          ? 'Pipeline Stopped With Error'
          : 'Session Completed';

  const summaryText =
    r.phase === 'error'
      ? r.errorMessage || 'Unknown error.'
      : r.lastVerdict?.summary || 'Review the plan, evaluation report, or staged file changes below.';

  const issues = r.lastVerdict?.issues ?? [];

  return `
    <div class="alert ${bannerCls}">
      <div class="row" style="justify-content: space-between;">
        <span class="alert-title">${escapeHtml(title)}</span>
        <button id="btn-view-eval-tab" class="link-btn">Eval Report →</button>
      </div>
      <div>${escapeHtml(summaryText)}</div>
      ${
        !isPassing && issues.length > 0
          ? `<ul class="compact">${issues.slice(0, 4).map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
          : ''
      }
      <div class="muted" style="margin-top: 2px;">Iterate on Plan or Execution:</div>
      <div class="row wrap">
        <button id="btn-jump-edit-plan" class="secondary sm">Edit Plan (plan.md)</button>
        <button id="btn-toggle-replan" class="secondary sm">Re-run Planning</button>
        ${hasPlan ? '<button id="btn-exec-plan" class="secondary sm" title="Re-run workers cleanly from base using current plan.md">Re-run Current Plan</button>' : ''}
        ${session.changesStatus === 'staged' ? '<button id="btn-toggle-refine" class="sm">Refine Changes</button>' : ''}
      </div>
      ${replanDrawerHtml}
      ${refineDrawerHtml}
    </div>`;
}

function renderSessionChangesCard(session: FleetSession | null, active: boolean, compact = false): string {
  if (!session) {
    return '';
  }
  const files = session.runState.changedFiles;
  const isStaged = session.changesStatus === 'staged';

  if (compact && files.length === 0) {
    return '';
  }

  const fileRowsHtml =
    files.length > 0
      ? files
          .map(
            (f) => `
        <div class="file-row">
          <div class="file-row-main" ${isStaged ? `data-diff-path="${escapeHtml(f.path)}" title="Click to open side-by-side diff"` : ''}>
            <span class="status-char ${escapeHtml(f.status)}">[${escapeHtml(f.status)}]</span>${escapeHtml(f.path)}
          </div>
          ${
            isStaged
              ? `<div class="row" style="gap:4px;">
                  <button class="icon-btn" data-diff-path="${escapeHtml(f.path)}" title="Open Diff">Diff</button>
                  <button class="icon-btn danger-hover" data-discard-file="${escapeHtml(f.path)}" ${active ? 'disabled' : ''} title="Discard changes to this file">✕</button>
                </div>`
              : ''
          }
        </div>`
          )
          .join('')
      : '<div class="muted">No changed files recorded in this session yet.</div>';

  return `
    <div class="card">
      <div class="card-header">
        <h3>Session File Changes (${files.length})</h3>
        ${changesStatusBadge(session)}
      </div>
      ${
        session.runState.stagingBranch
          ? `<div class="muted">Worktree branch: <code>${escapeHtml(session.runState.stagingBranch)}</code> (base: <code>${escapeHtml(session.runState.baseBranch ?? 'HEAD')}</code>)</div>`
          : ''
      }
      ${
        session.worktree?.stagingWorktreePath
          ? `<div class="muted" style="word-break:break-all;">Worktree path: <code>${escapeHtml(session.worktree.stagingWorktreePath)}</code></div>`
          : ''
      }
      <div class="col">${fileRowsHtml}</div>
      ${
        isStaged && files.length > 0
          ? `<div class="row wrap" style="margin-top: 4px;">
              <button id="btn-merge" class="sm" ${active ? 'disabled' : ''}>Merge to ${escapeHtml(session.runState.baseBranch ?? 'Base')}</button>
              <button id="btn-apply" class="secondary sm" ${active ? 'disabled' : ''}>Apply Uncommitted</button>
              <button id="btn-create-branch" class="secondary sm" ${active ? 'disabled' : ''}>Create Branch</button>
              <button id="btn-open-all-diffs" class="secondary sm">All Diffs</button>
              <button id="btn-discard" class="danger sm" ${active ? 'disabled' : ''}>Discard All</button>
            </div>`
          : ''
      }
    </div>`;
}

function renderPipelineTab(session: FleetSession | null, active: boolean): string {
  const s = uiState.settings;
  const r = uiState.runState;

  const plannerSt = stageVisualState('planner', r);
  const workersSt = stageVisualState('workers', r);
  const gateSt = stageVisualState('gate', r);
  const evalSt = stageVisualState('eval', r);

  const t = r?.telemetry;
  const totalTokens = (t?.highTierTokens ?? 0) + (t?.lowTierTokens ?? 0);
  const lowPct = t?.offloadPercent ?? 0;
  const highPct = totalTokens > 0 ? 100 - lowPct : 0;

  const modelSummary = `Planner: ${resolveModelLabel(uiState.models, s?.plannerModelId ?? '')} · Eval: ${resolveModelLabel(uiState.models, s?.evaluatorModelId ?? '')} · Workers: ${resolveModelLabel(uiState.models, s?.workerModelId ?? '')}`;

  const plannerDetailHtml = r?.plan
    ? `
      <div class="stage-detail">
        <div class="row wrap" style="justify-content: space-between;">
          <span>${escapeHtml(r.plan.summary)}</span>
          ${
            session?.currentPlanVersion
              ? `<span class="badge deterministic">v${session.currentPlanVersion}${
                  (session.planVersions?.length ?? 0) > 1
                    ? ` · ${session.planVersions.length} vers`
                    : ''
                }</span>`
              : ''
          }
        </div>
        <div class="row" style="justify-content: space-between; margin-top:4px;">
          <span>Test cmd: <code>${escapeHtml(r.plan.testCommand || 'None (merge & diff review)')}</code></span>
          <button id="btn-stage-open-plan" class="link-btn">View / Edit plan.md →</button>
        </div>
      </div>`
    : '';

  const workerVerdictMap = new Map(
    (r?.lastVerdict?.workerVerdicts ?? []).map((wv) => [wv.workerId, wv])
  );

  const workerLanesHtml =
    r && r.workers.length > 0
      ? r.workers
          .map((w) => {
            const wv = workerVerdictMap.get(w.workerId);
            const evalBadgeHtml = wv
              ? `<span class="badge ${wv.approved ? 'ok' : 'warn'}" title="${escapeHtml(wv.summary)}">${
                  wv.approved ? (wv.carriedForward ? 'Kept' : 'Eval ✓') : 'Retry'
                } ${wv.score.toFixed(2)}</span>`
              : '';
            return `
        <div class="worker-lane ${escapeHtml(w.status)}">
          <div class="row wrap" style="justify-content: space-between;">
            <strong>${escapeHtml(w.workerId)} · ${escapeHtml(w.role)}</strong>
            <div class="row" style="gap:4px;">
              ${evalBadgeHtml}
              <span class="badge ${workerBadgeClass(w.status)}">${escapeHtml(w.status)}</span>
            </div>
          </div>
          <div class="paths">${escapeHtml(w.ownedPaths.join(', '))}</div>
          <div class="muted">${
            w.lastTool
              ? `Last tool: ${escapeHtml(w.lastTool)} (${w.toolCalls} calls)`
              : `${w.toolCalls} tool call(s)`
          }</div>
          ${w.error ? `<div style="color:#f87171;font-size:11px;">${escapeHtml(w.error)}</div>` : ''}
          ${!w.error && w.summary ? `<div class="muted">${escapeHtml(w.summary.slice(0, 180))}</div>` : ''}
        </div>`;
          })
          .join('')
      : r?.plan && r.plan.subtasks.length > 0
        ? r.plan.subtasks
            .map(
              (st) => `
          <div class="worker-lane">
            <div class="row" style="justify-content: space-between;">
              <strong>${escapeHtml(st.id)} · ${escapeHtml(st.role)}</strong>
              <span class="badge deterministic">planned</span>
            </div>
            <div class="paths">${escapeHtml(st.ownedPaths.join(', '))}</div>
          </div>`
            )
            .join('')
        : `<div class="muted">Planner will partition the task into 1–${s?.maxWorkers ?? 4} parallel worker lanes.</div>`;

  const gateDetailHtml = r?.lastGateResult
    ? `
      <div class="stage-detail">
        <div>${escapeHtml(r.lastGateResult.summary)}</div>
        ${
          r.lastGateResult.failureLog
            ? `<details style="margin-top:4px;"><summary>Inspect gate output</summary><div class="code-box">${escapeHtml(r.lastGateResult.failureLog)}</div></details>`
            : ''
        }
      </div>`
    : '';

  const evalDetailHtml = r?.lastVerdict
    ? `
      <div class="stage-detail">
        <div class="row" style="justify-content: space-between;">
          <strong>${r.lastVerdict.approved ? 'Approved' : 'Changes Requested'} · Score ${r.lastVerdict.score.toFixed(2)}</strong>
          <button id="btn-stage-open-eval" class="link-btn">View Eval Report →</button>
        </div>
        <div style="margin-top:2px;">${escapeHtml(r.lastVerdict.summary)}</div>
      </div>`
    : '';

  const filteredLogs = (r?.logs ?? []).filter(
    (entry) => uiState.logFilter === 'all' || entry.tier === uiState.logFilter
  );

  const logsHtml =
    filteredLogs.length > 0
      ? [...filteredLogs]
          .reverse()
          .slice(0, 60)
          .map((entry) => {
            const ts = entry.timestamp ? entry.timestamp.slice(11, 19) : '';
            return `
        <div class="log-line">
          <span class="log-ts">${escapeHtml(ts)}</span>
          <span class="badge ${entry.tier}">${escapeHtml(entry.author)}</span>
          <span>${escapeHtml(entry.message)}</span>
        </div>`;
          })
          .join('')
      : '<div class="muted">No activity in this session yet. Describe a coding task above to begin.</div>';

  return `
    <div class="card">
      <button id="btn-toggle-models" class="drawer-toggle">
        <span style="font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:var(--muted);">
          ${uiState.modelsExpanded ? '▾' : '▸'} Tiered Models (${uiState.models.length})
        </span>
        <span class="muted">${uiState.modelsExpanded ? 'Hide' : 'Configure'}</span>
      </button>
      ${
        uiState.modelsExpanded
          ? `
        <div class="col" style="margin-top:4px;">
          <label>Planner <span class="badge high">HIGH</span></label>
          <select id="sel-planner">${renderModelOptions(uiState.models, s?.plannerModelId ?? '')}</select>

          <label>Evaluator <span class="badge high">HIGH</span></label>
          <select id="sel-evaluator">${renderModelOptions(uiState.models, s?.evaluatorModelId ?? '')}</select>

          <label>Parallel Workers <span class="badge low">LOW</span></label>
          <select id="sel-worker">${renderModelOptions(uiState.models, s?.workerModelId ?? '')}</select>

          <label style="margin-top: 4px; justify-content: flex-start; gap: 6px; cursor: pointer;">
            <input type="checkbox" id="chk-review-pass" ${s?.reviewOnPass !== false ? 'checked' : ''} />
            <span>Always review staged diff on green tests</span>
          </label>
        </div>`
          : `<div class="model-summary" title="${escapeHtml(modelSummary)}">${escapeHtml(modelSummary)}</div>`
      }
    </div>

    <div class="card">
      <div class="card-header">
        <h3>Session Task</h3>
        <span class="muted">⌘/Ctrl+Enter</span>
      </div>
      <textarea id="prompt-input" placeholder="Describe a coding task for this session...">${escapeHtml(uiState.draftPrompt)}</textarea>
      <div class="row wrap">
        <button id="btn-run" ${active ? 'disabled' : ''}>Run Fleet</button>
        <button id="btn-plan" class="secondary" ${active ? 'disabled' : ''}>Plan Only</button>
        ${active ? '<button id="btn-cancel" class="danger">Cancel</button>' : ''}
      </div>
    </div>

    ${renderPostEvalControls(session, active)}

    ${renderSessionChangesCard(session, active, true)}

    <div class="card">
      <div class="card-header">
        <h3>Pipeline ${r && r.iteration > 0 ? `· Iter ${r.iteration}/${r.maxIterations}` : ''}</h3>
        ${r?.baseBranch ? `<span class="muted">base: <code>${escapeHtml(r.baseBranch)}</code></span>` : ''}
      </div>
      <div class="pipeline">
        <div class="stage-box ${plannerSt.cls}">
          <div class="stage-head">
            <span><span class="stage-icon">${plannerSt.icon}</span>1. Planner</span>
            <span class="badge high">HIGH</span>
          </div>
          ${plannerDetailHtml}
        </div>

        <div class="stage-box ${workersSt.cls}">
          <div class="stage-head">
            <span><span class="stage-icon">${workersSt.icon}</span>2. Parallel Workers (${r?.workers.length ?? r?.plan?.subtasks.length ?? 0})</span>
            <span class="badge low">LOW</span>
          </div>
          <div class="workers-grid">${workerLanesHtml}</div>
        </div>

        <div class="stage-box ${gateSt.cls}">
          <div class="stage-head">
            <span><span class="stage-icon">${gateSt.icon}</span>3. Merge &amp; Test Gate</span>
            <span class="badge deterministic">0 TOKENS</span>
          </div>
          ${gateDetailHtml}
        </div>

        <div class="stage-box ${evalSt.cls}">
          <div class="stage-head">
            <span><span class="stage-icon">${evalSt.icon}</span>4. Evaluator</span>
            <span class="badge high">HIGH</span>
          </div>
          ${evalDetailHtml}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3>Model-Tier Telemetry</h3>
        <span class="muted">${totalTokens.toLocaleString()} tokens</span>
      </div>
      <div class="row" style="justify-content: space-between; font-size: 11px;">
        <span>Low-Tier Offload: <strong>${lowPct}%</strong></span>
        <span class="muted">${t?.lowTierCalls ?? 0} low · ${t?.highTierCalls ?? 0} high calls</span>
      </div>
      <div class="meter-bar">
        <div class="meter-low" style="width: ${lowPct}%"></div>
        <div class="meter-high" style="width: ${highPct}%"></div>
      </div>
      <div class="row" style="justify-content: space-between;">
        <span class="muted">Workers: ${(t?.workerTokens ?? 0).toLocaleString()}</span>
        <span class="muted">Planner: ${(t?.plannerTokens ?? 0).toLocaleString()} · Eval: ${(t?.evaluatorTokens ?? 0).toLocaleString()}</span>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3>Activity &amp; Debug Log</h3>
        <button id="btn-copy-logs" class="icon-btn">Copy</button>
      </div>
      <div class="filter-pills">
        ${(['all', 'high', 'low', 'deterministic'] as LogFilter[])
          .map(
            (f) =>
              `<button class="pill-btn ${uiState.logFilter === f ? 'selected' : ''}" data-log-filter="${f}">${f === 'deterministic' ? 'system' : f}</button>`
          )
          .join('')}
      </div>
      <div class="logs">${logsHtml}</div>
    </div>
  `;
}

function planSourceBadge(source: PlanVersionSource): { label: string; cls: string } {
  switch (source) {
    case 'initial':
      return { label: 'Initial', cls: 'high' };
    case 'iteration_refinement':
      return { label: 'Iter Refinement', cls: 'warn' };
    case 'replan':
      return { label: 'Re-plan', cls: 'high' };
    case 'manual':
      return { label: 'Manual Edit', cls: 'low' };
    case 'restored':
      return { label: 'Restored', cls: 'deterministic' };
  }
}

function getSelectedOrLatestPlanVersion(session: FleetSession | null): PlanVersionRecord | null {
  const versions = session?.planVersions ?? [];
  if (versions.length === 0) {
    return null;
  }
  const latestVer = session?.currentPlanVersion ?? versions[versions.length - 1].version;
  if (uiState.selectedPlanVersion !== null) {
    const found = versions.find((v) => v.version === uiState.selectedPlanVersion);
    if (found) {
      return found;
    }
  }
  return versions.find((v) => v.version === latestVer) ?? versions[versions.length - 1];
}

function renderPlanTab(session: FleetSession | null, active: boolean): string {
  const versions = session?.planVersions ?? [];
  const latestVersionNum =
    session?.currentPlanVersion ??
    (versions.length > 0 ? versions[versions.length - 1].version : 0);
  const viewedRecord = getSelectedOrLatestPlanVersion(session);
  const isHistorical = Boolean(viewedRecord && viewedRecord.version !== latestVersionNum);

  const plan = viewedRecord?.plan ?? session?.runState.plan ?? null;
  const md = viewedRecord?.markdown ?? session?.planMarkdown ?? '';

  if (uiState.isEditingPlan) {
    return `
      <div class="card">
        <div class="card-header">
          <h3>Edit Session Plan (plan.md)</h3>
          <button id="btn-open-plan-editor" class="icon-btn" title="Open plan.md in VS Code Editor">Open in Editor</button>
        </div>
        <div class="muted">
          Saving creates a new plan version (<code>v${latestVersionNum + 1}</code>). Keep subtasks under <code>## Subtasks</code> with <code>### worker-id: Role</code> and non-overlapping <code>- **Owned Paths**: \`path\`</code>.
        </div>
        ${
          uiState.planSaveError
            ? `<div class="alert err"><div class="alert-title">Validation Error</div><div class="alert-body">${escapeHtml(uiState.planSaveError)}</div></div>`
            : ''
        }
        <textarea id="plan-editor-input" class="mono-editor">${escapeHtml(uiState.draftPlanMarkdown)}</textarea>
        <div class="row wrap">
          <button id="btn-save-plan" class="sm" ${active ? 'disabled' : ''}>Save Plan</button>
          <button id="btn-save-and-exec-plan" class="secondary sm" ${active ? 'disabled' : ''}>Save &amp; Execute Plan</button>
          <button id="btn-cancel-edit-plan" class="secondary sm">Cancel</button>
        </div>
      </div>`;
  }

  if (!plan && !md.trim()) {
    return `
      <div class="card">
        <div class="card-header">
          <h3>Session Plan (plan.md)</h3>
        </div>
        <div class="muted">No plan generated for this session yet. Run <strong>Plan Only</strong> or <strong>Run Fleet</strong> from the Pipeline tab, or write a manual plan directly.</div>
        <div class="row wrap">
          <button id="btn-start-manual-plan" class="secondary sm" ${active ? 'disabled' : ''}>Create Manual Plan</button>
        </div>
      </div>`;
  }

  const subtasksHtml = (plan?.subtasks ?? [])
    .map(
      (st) => `
      <div class="subtask-card">
        <div class="row" style="justify-content: space-between;">
          <strong>${escapeHtml(st.id)} · ${escapeHtml(st.role)}</strong>
          <span class="badge low">Worker</span>
        </div>
        <div class="muted">Owned Paths: ${st.ownedPaths.map((p) => `<code>${escapeHtml(p)}</code>`).join(', ')}</div>
        ${st.testCommand ? `<div class="muted">Scoped Test: <code>${escapeHtml(st.testCommand)}</code></div>` : ''}
        <div class="subtask-instructions">${escapeHtml(st.instructions)}</div>
      </div>`
    )
    .join('');

  let versionBarHtml = '';
  if (viewedRecord && versions.length > 0) {
    const srcBadge = planSourceBadge(viewedRecord.source);
    const viewedIdx = versions.findIndex((v) => v.version === viewedRecord.version);
    const prevRecord = viewedIdx > 0 ? versions[viewedIdx - 1] : null;

    const versionOptionsHtml = [...versions]
      .reverse()
      .map((v) => {
        const sel = v.version === viewedRecord.version ? 'selected' : '';
        const activeTag = v.version === latestVersionNum ? ' · Active' : '';
        const srcTag = planSourceBadge(v.source).label;
        const iterTag =
          v.iterationsUsed.length > 0
            ? ` · ${v.iterationsUsed.map((it) => `R${it.runNumber}:I${it.iteration}`).join(', ')}`
            : v.iteration !== undefined
              ? ` · Iter ${v.iteration}`
              : '';
        return `<option value="${v.version}" ${sel}>v${v.version}${activeTag} (${escapeHtml(srcTag)}${escapeHtml(iterTag)})</option>`;
      })
      .join('');

    const iterationsHtml =
      viewedRecord.iterationsUsed.length > 0
        ? viewedRecord.iterationsUsed
            .map(
              (it) =>
                `<span class="iter-chip">Run #${it.runNumber} · Iter ${it.iteration}</span>`
            )
            .join(' ')
        : '<span class="muted">Not executed yet</span>';

    versionBarHtml = `
      <div class="version-bar ${isHistorical ? 'historical' : ''}">
        <div class="row wrap" style="justify-content: space-between;">
          <div class="row wrap" style="gap: 5px;">
            <strong>Plan Versions (${versions.length})</strong>
            <span class="badge ${isHistorical ? 'warn' : 'ok'}">${
              isHistorical ? `Viewing v${viewedRecord.version} (Historical)` : `v${viewedRecord.version} · Active`
            }</span>
            <span class="badge ${srcBadge.cls}">${escapeHtml(srcBadge.label)}</span>
          </div>
          ${
            versions.length > 1
              ? '<button id="btn-open-plan-history" class="icon-btn" title="Open full Plan Version History (plan-history.md)">History MD</button>'
              : ''
          }
        </div>
        <div class="row wrap">
          <select id="sel-plan-version" style="flex: 1; min-width: 160px;" title="Inspect plan version from any iteration">${versionOptionsHtml}</select>
          ${
            prevRecord
              ? `<button class="icon-btn" data-plan-diff-from="${prevRecord.version}" data-plan-diff-to="${viewedRecord.version}" title="Compare v${prevRecord.version} vs v${viewedRecord.version} in VS Code Diff Editor">Diff v${prevRecord.version}↔v${viewedRecord.version}</button>`
              : ''
          }
          ${
            isHistorical && (!prevRecord || latestVersionNum !== viewedRecord.version)
              ? `<button class="icon-btn" data-plan-diff-from="${viewedRecord.version}" data-plan-diff-to="${latestVersionNum}" title="Compare v${viewedRecord.version} against Active v${latestVersionNum}">Diff ↔ Active (v${latestVersionNum})</button>`
              : ''
          }
        </div>
        ${
          viewedRecord.reason
            ? `<div class="muted">${escapeHtml(viewedRecord.reason)} · ${escapeHtml(viewedRecord.timestamp.slice(0, 19).replace('T', ' '))}</div>`
            : `<div class="muted">${escapeHtml(viewedRecord.timestamp.slice(0, 19).replace('T', ' '))}</div>`
        }
        <div class="row wrap" style="gap: 4px;">
          <span class="muted">Iterations:</span>
          ${iterationsHtml}
        </div>
        ${
          isHistorical
            ? `<div class="row wrap" style="margin-top: 2px;">
                <button id="btn-restore-plan-version" class="sm" data-restore-version="${viewedRecord.version}" ${active ? 'disabled' : ''}>Restore v${viewedRecord.version} as Active Plan</button>
                <button id="btn-return-latest-plan" class="secondary sm">Back to Active (v${latestVersionNum})</button>
              </div>`
            : ''
        }
      </div>`;
  }

  return `
    <div class="card">
      <div class="card-header">
        <h3>Session Plan (${isHistorical && viewedRecord ? `plan-v${viewedRecord.version}.md` : 'plan.md'})</h3>
        <div class="row wrap">
          <button id="btn-open-plan-editor" class="icon-btn" title="${
            isHistorical && viewedRecord
              ? `Open plan-v${viewedRecord.version}.md snapshot in VS Code Editor`
              : 'Open plan.md in VS Code Editor (auto-syncs on save)'
          }">Open File</button>
          <button id="btn-preview-plan-md" class="icon-btn" title="Open Markdown Preview">Preview MD</button>
        </div>
      </div>

      ${versionBarHtml}

      <div class="row wrap">
        <button id="btn-edit-plan-inline" class="sm" ${active ? 'disabled' : ''}>${
          isHistorical && viewedRecord ? `Fork & Edit v${viewedRecord.version} Inline` : 'Edit Plan Inline'
        }</button>
        <button id="btn-exec-plan" class="secondary sm" ${active || isHistorical ? 'disabled' : ''} title="${
          isHistorical
            ? 'Restore this version as active first before executing'
            : 'Execute the active plan.md'
        }">Execute Plan</button>
        <button id="btn-plan-tab-replan" class="secondary sm" ${active ? 'disabled' : ''}>Re-run Planner</button>
      </div>

      ${
        uiState.postEvalMode === 'replan'
          ? `
        <div class="inline-drawer">
          <label><strong>Re-run Planner</strong> <span class="muted">Optional guidance</span></label>
          <textarea id="replan-guidance-input" placeholder="Describe how the Planner should adjust the architecture or worker split...">${escapeHtml(uiState.replanGuidance)}</textarea>
          <div class="row wrap">
            <button id="btn-confirm-replan" class="sm">Generate New Plan</button>
            <button id="btn-confirm-replan-exec" class="secondary sm">Re-plan &amp; Execute</button>
            <button id="btn-close-posteval-drawer" class="secondary sm">Cancel</button>
          </div>
        </div>`
          : ''
      }

      ${
        plan
          ? `
        <div><strong>Summary:</strong> ${escapeHtml(plan.summary)}</div>
        <div class="muted">Test Command: <code>${escapeHtml(plan.testCommand || 'None (merge & evaluator review only)')}</code></div>
        ${
          plan.acceptanceCriteria.length > 0
            ? `<div>
                <div class="muted" style="font-weight:600;">Acceptance Criteria:</div>
                <ul class="compact">${plan.acceptanceCriteria.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
              </div>`
            : ''
        }
        <div class="col">${subtasksHtml}</div>`
          : ''
      }

      ${
        md.trim()
          ? `<details>
              <summary>Raw ${isHistorical && viewedRecord ? `plan-v${viewedRecord.version}.md` : 'plan.md'} Markdown</summary>
              <div class="code-box" style="max-height:240px;margin-top:5px;">${escapeHtml(md)}</div>
            </details>`
          : ''
      }
    </div>`;
}

function renderSingleEvalCard(rec: EvalReportRecord): string {
  const approved = rec.verdict.approved;
  const feedbackEntries = Object.entries(rec.verdict.feedbackByWorker ?? {});
  const workerVerdicts = rec.verdict.workerVerdicts ?? [];

  return `
    <div class="eval-card ${approved ? 'approved' : 'rejected'}">
      <div class="row wrap" style="justify-content: space-between;">
        <div class="row wrap" style="gap: 5px;">
          <strong>Run #${rec.runNumber} · Iter ${rec.iteration}</strong>
          ${
            rec.planVersion
              ? `<button class="icon-btn" data-jump-plan-version="${rec.planVersion}" title="Inspect Plan v${rec.planVersion} used in this iteration">Plan v${rec.planVersion}</button>`
              : ''
          }
        </div>
        <div class="row" style="gap:4px;">
          <span class="badge ${rec.gateSucceeded ? 'ok' : 'err'}">Gate ${rec.gateSucceeded ? 'PASS' : 'FAIL'}</span>
          <span class="badge ${approved ? 'ok' : 'warn'}">${approved ? 'APPROVED' : 'REJECTED'} · ${rec.verdict.score.toFixed(2)}</span>
        </div>
      </div>
      <div class="muted">${escapeHtml(rec.timestamp.slice(0, 19).replace('T', ' '))}${rec.evaluatorModelId ? ` · ${escapeHtml(rec.evaluatorModelId)}` : ''}</div>
      <div>${escapeHtml(rec.verdict.summary)}</div>
      ${
        workerVerdicts.length > 0
          ? `<div class="col" style="gap:4px;">
              <div class="muted" style="font-weight:600;">Individual Worker Evaluations:</div>
              ${workerVerdicts
                .map(
                  (wv) => `
                <div class="worker-lane">
                  <div class="row wrap" style="justify-content: space-between;">
                    <strong>${escapeHtml(wv.workerId)} · ${escapeHtml(wv.role)}</strong>
                    <span class="badge ${wv.approved ? 'ok' : 'warn'}">${
                      wv.approved ? (wv.carriedForward ? 'KEPT' : 'PASS') : 'RETRY'
                    } ${wv.score.toFixed(2)}</span>
                  </div>
                  <div class="muted">${escapeHtml(wv.summary)}</div>
                </div>`
                )
                .join('')}
            </div>`
          : ''
      }
      ${
        rec.verdict.issues.length > 0
          ? `<div>
              <div class="muted" style="font-weight:600;">Issues:</div>
              <ul class="compact">${rec.verdict.issues.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>
            </div>`
          : ''
      }
      ${
        feedbackEntries.length > 0
          ? `<div class="col">
              <div class="muted" style="font-weight:600;">Targeted Worker Feedback:</div>
              ${feedbackEntries
                .map(
                  ([wid, fb]) =>
                    `<div class="code-box"><strong>${escapeHtml(wid)}:</strong> ${escapeHtml(fb)}</div>`
                )
                .join('')}
            </div>`
          : ''
      }
      ${
        rec.failureLog
          ? `<details><summary>Gate Failure Log</summary><div class="code-box" style="margin-top:4px;">${escapeHtml(rec.failureLog)}</div></details>`
          : ''
      }
    </div>`;
}

function renderEvalTab(session: FleetSession | null, active: boolean): string {
  const reports = session?.evalReports ?? [];

  return `
    ${renderPostEvalControls(session, active)}
    <div class="card">
      <div class="card-header">
        <h3>Evaluation Reports (${reports.length})</h3>
        ${
          reports.length > 0
            ? `<div class="row">
                <button id="btn-open-eval-editor" class="icon-btn" title="Open eval-report.md">Open File</button>
                <button id="btn-preview-eval-md" class="icon-btn" title="Preview eval-report.md">Preview MD</button>
              </div>`
            : ''
        }
      </div>
      ${
        reports.length > 0
          ? `<div class="col">${[...reports].reverse().map((r) => renderSingleEvalCard(r)).join('')}</div>`
          : '<div class="muted">No evaluation reports recorded for this session yet.</div>'
      }
      ${
        session?.evalMarkdown.trim()
          ? `<details>
              <summary>Raw eval-report.md Markdown</summary>
              <div class="code-box" style="max-height:240px;margin-top:5px;">${escapeHtml(session.evalMarkdown)}</div>
            </details>`
          : ''
      }
    </div>`;
}

function renderChangesTab(session: FleetSession | null, active: boolean): string {
  return renderSessionChangesCard(session, active, false);
}

const DEFAULT_PLAN_TEMPLATE = `# Execution Plan

## Summary
Describe the overall implementation and verification goal.

## Test Command
_None (merge & evaluator review only)_

## Acceptance Criteria
- First acceptance criterion
- Second acceptance criterion

## Subtasks

### feature-core: Feature Implementation
- **Owned Paths**: \`src/feature.ts\`

Implement the core functionality and export the required public interfaces.
`;

function render(): void {
  const root = document.getElementById('app');
  if (!root) {
    return;
  }

  // Preserve active textarea focus & cursor across live state updates
  const activeEl = document.activeElement as HTMLTextAreaElement | null;
  const focusedId =
    activeEl &&
    (activeEl.id === 'prompt-input' ||
      activeEl.id === 'plan-editor-input' ||
      activeEl.id === 'replan-guidance-input' ||
      activeEl.id === 'refine-feedback-input')
      ? activeEl.id
      : null;
  const selStart = focusedId && activeEl ? activeEl.selectionStart : null;
  const selEnd = focusedId && activeEl ? activeEl.selectionEnd : null;

  const session = uiState.activeSession;
  const r = uiState.runState;
  const active = isRunning(r?.phase);
  const badge = phaseBadgeInfo(r?.phase);

  const sessionOptionsHtml =
    uiState.sessions.length > 0
      ? uiState.sessions
          .map((s) => {
            const sel = s.sessionId === session?.sessionId ? 'selected' : '';
            const phaseShort = phaseBadgeInfo(s.phase).label;
            const filesTag = s.changedFilesCount > 0 ? ` · ${s.changedFilesCount}f` : '';
            return `<option value="${escapeHtml(s.sessionId)}" ${sel}>${escapeHtml(s.title)} (${phaseShort}${filesTag})</option>`;
          })
          .join('')
      : '<option value="">Session 1 (Idle)</option>';

  const evalCount = session?.evalReports.length ?? 0;
  const changesCount = session?.runState.changedFiles.length ?? 0;
  const planTabLabel =
    session?.currentPlanVersion && session.currentPlanVersion > 0
      ? `Plan (v${session.currentPlanVersion})`
      : `Plan.md${session?.runState.plan ? ' ✓' : ''}`;

  let tabBodyHtml = '';
  switch (uiState.activeTab) {
    case 'plan':
      tabBodyHtml = renderPlanTab(session, active);
      break;
    case 'eval':
      tabBodyHtml = renderEvalTab(session, active);
      break;
    case 'changes':
      tabBodyHtml = renderChangesTab(session, active);
      break;
    default:
      tabBodyHtml = renderPipelineTab(session, active);
      break;
  }

  root.innerHTML = `
    <div class="header-bar">
      <span class="status-pill ${badge.cls}">
        <span class="status-dot"></span>
        ${escapeHtml(badge.label)}
      </span>
      <div class="icon-actions">
        <button id="btn-open-output" class="icon-btn" title="Open Agent Fleet Output Channel">Output</button>
        <button id="btn-open-settings" class="icon-btn" title="Open Agent Fleet Settings">Settings</button>
      </div>
    </div>

    <div class="session-bar">
      <div class="row" style="justify-content: space-between;">
        <h3>Sessions (${uiState.sessions.length || 1})</h3>
        <button id="btn-new-session" class="icon-btn" title="Create a new isolated Agent Fleet session">+ New Session</button>
      </div>
      <div class="session-row">
        <select id="sel-session" title="Switch active Agent Fleet session">${sessionOptionsHtml}</select>
        <button id="btn-rename-session" class="icon-btn" title="Rename session">✎</button>
        <button id="btn-delete-session" class="icon-btn danger-hover" title="Delete session &amp; clean worktree">🗑</button>
      </div>
    </div>

    <div class="tabs">
      <button class="tab-btn ${uiState.activeTab === 'pipeline' ? 'active' : ''}" data-tab="pipeline">Pipeline</button>
      <button class="tab-btn ${uiState.activeTab === 'plan' ? 'active' : ''}" data-tab="plan">${escapeHtml(planTabLabel)}</button>
      <button class="tab-btn ${uiState.activeTab === 'eval' ? 'active' : ''}" data-tab="eval">Eval (${evalCount})</button>
      <button class="tab-btn ${uiState.activeTab === 'changes' ? 'active' : ''}" data-tab="changes">Changes (${changesCount})</button>
    </div>

    ${tabBodyHtml}
  `;

  bindEvents();

  if (focusedId) {
    const restored = document.getElementById(focusedId) as HTMLTextAreaElement | null;
    if (restored) {
      restored.focus();
      if (selStart !== null && selEnd !== null) {
        restored.setSelectionRange(selStart, selEnd);
      }
    }
  }
}

function openInlinePlanEditor(): void {
  const viewed = getSelectedOrLatestPlanVersion(uiState.activeSession);
  const md = viewed?.markdown?.trim() || uiState.activeSession?.planMarkdown?.trim();
  uiState.draftPlanMarkdown = md
    ? (viewed?.markdown ?? uiState.activeSession!.planMarkdown)
    : DEFAULT_PLAN_TEMPLATE;
  uiState.planSaveError = null;
  uiState.isEditingPlan = true;
  uiState.activeTab = 'plan';
  render();
}

function bindEvents(): void {
  const activeSessionId = uiState.activeSession?.sessionId;

  // Session switcher & lifecycle
  document.getElementById('btn-new-session')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'newSession' });
  });

  const selSession = document.getElementById('sel-session') as HTMLSelectElement | null;
  selSession?.addEventListener('change', () => {
    if (selSession.value) {
      vscode.postMessage({ type: 'switchSession', sessionId: selSession.value });
    }
  });

  document.getElementById('btn-rename-session')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'renameSession', sessionId: activeSessionId });
  });

  document.getElementById('btn-delete-session')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'deleteSession', sessionId: activeSessionId });
  });

  // Tabs
  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      const tab = el.getAttribute('data-tab') as ActiveTab | null;
      if (tab) {
        uiState.activeTab = tab;
        render();
      }
    });
  });

  // Prompt input
  const promptEl = document.getElementById('prompt-input') as HTMLTextAreaElement | null;
  promptEl?.addEventListener('input', () => {
    uiState.draftPrompt = promptEl.value;
  });
  promptEl?.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isRunning(uiState.runState?.phase)) {
      if (uiState.draftPrompt.trim()) {
        vscode.postMessage({
          type: 'runTask',
          sessionId: activeSessionId,
          prompt: uiState.draftPrompt.trim(),
          planOnly: false,
        });
      }
    }
  });

  // Models & header buttons
  document.getElementById('btn-toggle-models')?.addEventListener('click', () => {
    uiState.modelsExpanded = !uiState.modelsExpanded;
    render();
  });

  document.getElementById('btn-open-output')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openOutput' });
  });
  document.getElementById('btn-open-settings')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' });
  });
  document.getElementById('btn-copy-logs')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'copyLogs' });
  });

  const bindSelect = (id: string, role: ModelRole) => {
    const el = document.getElementById(id) as HTMLSelectElement | null;
    el?.addEventListener('change', () => {
      vscode.postMessage({ type: 'setModel', role, modelId: el.value });
    });
  };
  bindSelect('sel-planner', 'planner');
  bindSelect('sel-evaluator', 'evaluator');
  bindSelect('sel-worker', 'worker');

  const chkReview = document.getElementById('chk-review-pass') as HTMLInputElement | null;
  chkReview?.addEventListener('change', () => {
    vscode.postMessage({ type: 'setReviewOnPass', enabled: chkReview.checked });
  });

  // Run & Cancel
  document.getElementById('btn-run')?.addEventListener('click', () => {
    if (uiState.draftPrompt.trim()) {
      vscode.postMessage({
        type: 'runTask',
        sessionId: activeSessionId,
        prompt: uiState.draftPrompt.trim(),
        planOnly: false,
      });
    }
  });

  document.getElementById('btn-plan')?.addEventListener('click', () => {
    if (uiState.draftPrompt.trim()) {
      vscode.postMessage({
        type: 'runTask',
        sessionId: activeSessionId,
        prompt: uiState.draftPrompt.trim(),
        planOnly: true,
      });
    }
  });

  document.getElementById('btn-cancel')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'cancelTask', sessionId: activeSessionId });
  });

  // Quick links in pipeline stages & banners
  document.getElementById('btn-stage-open-plan')?.addEventListener('click', () => {
    uiState.activeTab = 'plan';
    render();
  });
  document.getElementById('btn-stage-open-eval')?.addEventListener('click', () => {
    uiState.activeTab = 'eval';
    render();
  });
  document.getElementById('btn-view-eval-tab')?.addEventListener('click', () => {
    uiState.activeTab = 'eval';
    render();
  });

  // Post-Eval & Plan Editing controls
  document.getElementById('btn-jump-edit-plan')?.addEventListener('click', () => {
    openInlinePlanEditor();
  });
  document.getElementById('btn-edit-plan-inline')?.addEventListener('click', () => {
    openInlinePlanEditor();
  });
  document.getElementById('btn-start-manual-plan')?.addEventListener('click', () => {
    openInlinePlanEditor();
  });
  document.getElementById('btn-cancel-edit-plan')?.addEventListener('click', () => {
    uiState.isEditingPlan = false;
    uiState.planSaveError = null;
    render();
  });

  const planEditorEl = document.getElementById('plan-editor-input') as HTMLTextAreaElement | null;
  planEditorEl?.addEventListener('input', () => {
    uiState.draftPlanMarkdown = planEditorEl.value;
  });

  document.getElementById('btn-save-plan')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'savePlanMarkdown',
      sessionId: activeSessionId,
      planMarkdown: uiState.draftPlanMarkdown,
      executeAfterSave: false,
    });
  });

  document.getElementById('btn-save-and-exec-plan')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'savePlanMarkdown',
      sessionId: activeSessionId,
      planMarkdown: uiState.draftPlanMarkdown,
      executeAfterSave: true,
    });
  });

  document.getElementById('btn-exec-plan')?.addEventListener('click', () => {
    uiState.activeTab = 'pipeline';
    vscode.postMessage({ type: 'executePlan', sessionId: activeSessionId });
  });

  // Replan & Refine drawers
  const toggleReplan = () => {
    uiState.postEvalMode = uiState.postEvalMode === 'replan' ? 'none' : 'replan';
    render();
  };
  document.getElementById('btn-toggle-replan')?.addEventListener('click', toggleReplan);
  document.getElementById('btn-plan-tab-replan')?.addEventListener('click', toggleReplan);

  document.getElementById('btn-toggle-refine')?.addEventListener('click', () => {
    uiState.postEvalMode = uiState.postEvalMode === 'refine' ? 'none' : 'refine';
    render();
  });

  document.getElementById('btn-close-posteval-drawer')?.addEventListener('click', () => {
    uiState.postEvalMode = 'none';
    render();
  });

  const replanGuidanceEl = document.getElementById(
    'replan-guidance-input'
  ) as HTMLTextAreaElement | null;
  replanGuidanceEl?.addEventListener('input', () => {
    uiState.replanGuidance = replanGuidanceEl.value;
  });

  document.getElementById('btn-confirm-replan')?.addEventListener('click', () => {
    const guidance = uiState.replanGuidance.trim();
    const promptOverride = uiState.draftPrompt.trim() || undefined;
    uiState.postEvalMode = 'none';
    uiState.replanGuidance = '';
    vscode.postMessage({
      type: 'replanSession',
      sessionId: activeSessionId,
      guidance,
      promptOverride,
      autoExecute: false,
    });
  });

  document.getElementById('btn-confirm-replan-exec')?.addEventListener('click', () => {
    const guidance = uiState.replanGuidance.trim();
    const promptOverride = uiState.draftPrompt.trim() || undefined;
    uiState.postEvalMode = 'none';
    uiState.replanGuidance = '';
    uiState.activeTab = 'pipeline';
    vscode.postMessage({
      type: 'replanSession',
      sessionId: activeSessionId,
      guidance,
      promptOverride,
      autoExecute: true,
    });
  });

  const refineFeedbackEl = document.getElementById(
    'refine-feedback-input'
  ) as HTMLTextAreaElement | null;
  refineFeedbackEl?.addEventListener('input', () => {
    uiState.refineFeedback = refineFeedbackEl.value;
  });

  document.getElementById('btn-confirm-refine')?.addEventListener('click', () => {
    const userFeedback = uiState.refineFeedback.trim();
    uiState.postEvalMode = 'none';
    uiState.refineFeedback = '';
    uiState.activeTab = 'pipeline';
    vscode.postMessage({
      type: 'refineSession',
      sessionId: activeSessionId,
      userFeedback,
    });
  });

  // Open .md files & plan version controls in VS Code
  const selPlanVer = document.getElementById('sel-plan-version') as HTMLSelectElement | null;
  selPlanVer?.addEventListener('change', () => {
    const pickedVer = Number(selPlanVer.value);
    const latest = uiState.activeSession?.currentPlanVersion ?? 0;
    uiState.selectedPlanVersion =
      Number.isFinite(pickedVer) && pickedVer !== latest ? pickedVer : null;
    render();
  });

  document.getElementById('btn-return-latest-plan')?.addEventListener('click', () => {
    uiState.selectedPlanVersion = null;
    render();
  });

  const btnRestorePlan = document.getElementById('btn-restore-plan-version');
  btnRestorePlan?.addEventListener('click', () => {
    const ver = Number(btnRestorePlan.getAttribute('data-restore-version'));
    if (Number.isFinite(ver) && ver > 0) {
      uiState.selectedPlanVersion = null;
      vscode.postMessage({ type: 'restorePlanVersion', sessionId: activeSessionId, version: ver });
    }
  });

  document.getElementById('btn-open-plan-history')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openPlanHistoryDoc', sessionId: activeSessionId, preview: true });
  });

  document.querySelectorAll<HTMLElement>('[data-plan-diff-from]').forEach((el) => {
    el.addEventListener('click', () => {
      const fromVersion = Number(el.getAttribute('data-plan-diff-from'));
      const toVersion = Number(el.getAttribute('data-plan-diff-to'));
      if (Number.isFinite(fromVersion) && Number.isFinite(toVersion)) {
        vscode.postMessage({
          type: 'openPlanVersionDiff',
          sessionId: activeSessionId,
          fromVersion,
          toVersion,
        });
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-jump-plan-version]').forEach((el) => {
    el.addEventListener('click', () => {
      const ver = Number(el.getAttribute('data-jump-plan-version'));
      const latest = uiState.activeSession?.currentPlanVersion ?? 0;
      if (Number.isFinite(ver) && ver > 0) {
        uiState.selectedPlanVersion = ver !== latest ? ver : null;
        uiState.activeTab = 'plan';
        render();
      }
    });
  });

  const viewedPlanRecord = getSelectedOrLatestPlanVersion(uiState.activeSession);
  const openVersionParam = uiState.isEditingPlan ? undefined : viewedPlanRecord?.version;

  document.getElementById('btn-open-plan-editor')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'openPlanDoc',
      sessionId: activeSessionId,
      preview: false,
      version: openVersionParam,
    });
  });
  document.getElementById('btn-preview-plan-md')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'openPlanDoc',
      sessionId: activeSessionId,
      preview: true,
      version: openVersionParam,
    });
  });
  document.getElementById('btn-open-eval-editor')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openEvalDoc', sessionId: activeSessionId, preview: false });
  });
  document.getElementById('btn-preview-eval-md')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openEvalDoc', sessionId: activeSessionId, preview: true });
  });

  // Diff & staging actions
  document.getElementById('btn-merge')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'mergeStaging', sessionId: activeSessionId });
  });
  document.getElementById('btn-apply')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'applyWorkingTree', sessionId: activeSessionId });
  });
  document.getElementById('btn-create-branch')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'createBranch', sessionId: activeSessionId });
  });
  document.getElementById('btn-open-all-diffs')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openAllDiffs', sessionId: activeSessionId });
  });
  document.getElementById('btn-discard')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'discardStaging', sessionId: activeSessionId });
  });

  document.querySelectorAll<HTMLElement>('[data-diff-path]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const filePath = el.getAttribute('data-diff-path');
      if (filePath) {
        vscode.postMessage({ type: 'openDiff', path: filePath, sessionId: activeSessionId });
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-discard-file]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const filePath = el.getAttribute('data-discard-file');
      if (filePath) {
        vscode.postMessage({ type: 'discardFile', path: filePath, sessionId: activeSessionId });
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-log-filter]').forEach((el) => {
    el.addEventListener('click', () => {
      const filter = el.getAttribute('data-log-filter') as LogFilter | null;
      if (filter) {
        uiState.logFilter = filter;
        render();
      }
    });
  });
}

window.addEventListener('message', (event) => {
  const msg = event.data as Record<string, unknown>;
  if (msg?.type === 'stateUpdate') {
    uiState.models = (msg.models as ModelDescriptor[]) ?? [];
    uiState.settings = (msg.settings as FleetSettings) ?? null;
    uiState.sessions = (msg.sessions as FleetSessionSummary[]) ?? [];
    const incomingSession = (msg.activeSession as FleetSession) ?? null;
    uiState.activeSession = incomingSession;
    uiState.runState = (msg.runState as FleetRunState) ?? incomingSession?.runState ?? null;

    // Sync prompt & reset inline editors when switching to a different session
    const newSessionId = incomingSession?.sessionId ?? null;
    if (newSessionId !== uiState.lastSyncedSessionId) {
      uiState.lastSyncedSessionId = newSessionId;
      uiState.draftPrompt = incomingSession?.runState.prompt ?? '';
      uiState.isEditingPlan = false;
      uiState.planSaveError = null;
      uiState.selectedPlanVersion = null;
      uiState.postEvalMode = 'none';
    } else if (!uiState.draftPrompt && incomingSession?.runState.prompt) {
      uiState.draftPrompt = incomingSession.runState.prompt;
    }

    render();
    return;
  }

  if (msg?.type === 'planSaveSuccess' || msg?.type === 'planVersionRestored') {
    uiState.isEditingPlan = false;
    uiState.planSaveError = null;
    uiState.selectedPlanVersion = null;
    render();
    return;
  }

  if (msg?.type === 'planSaveError') {
    uiState.planSaveError = String(msg.error ?? 'Invalid plan markdown.');
    render();
  }
});

vscode.postMessage({ type: 'ready' });
