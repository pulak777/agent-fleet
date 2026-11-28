import type {
  FleetPhase,
  FleetRunState,
  FleetSettings,
  ModelDescriptor,
  ModelRole,
} from '../src/types';

declare function acquireVsCodeApi(): {
  postMessage: (msg: unknown) => void;
};

const vscode = acquireVsCodeApi();

type LogFilter = 'all' | 'high' | 'low' | 'deterministic';

interface WebviewState {
  models: ModelDescriptor[];
  settings: FleetSettings | null;
  runState: FleetRunState | null;
  draftPrompt: string;
  modelsExpanded: boolean;
  logFilter: LogFilter;
}

const uiState: WebviewState = {
  models: [],
  settings: null,
  runState: null,
  draftPrompt: '',
  modelsExpanded: false,
  logFilter: 'all',
};

function escapeHtml(text: string): string {
  return text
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
    // Highlight the stage where the error occurred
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
    // Plan-only run
    return stage === 'planner' ? { cls: 'done', icon: '✓' } : { cls: '', icon: '○' };
  }

  const cur = order[r.phase] ?? 0;
  if (cur === stageIdx) {
    return { cls: 'active', icon: '◉' };
  }
  if (cur > stageIdx || (stage === 'planner' && r.plan)) {
    return { cls: 'done', icon: '✓' };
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

function renderStatusBanner(r: FleetRunState | null): string {
  if (!r) {
    return '';
  }
  if (r.phase === 'error') {
    return `
      <div class="alert err">
        <div class="alert-title">Pipeline Stopped With Error</div>
        <div class="alert-body">${escapeHtml(r.errorMessage || 'Unknown error occurred.')}</div>
        <div class="row">
          <button id="btn-open-output-err" class="secondary">Open Debug Output</button>
          ${r.prompt ? '<button id="btn-retry">Retry Run</button>' : ''}
        </div>
      </div>`;
  }
  if (r.phase === 'halted') {
    const issues = r.lastVerdict?.issues ?? [];
    return `
      <div class="alert warn">
        <div class="alert-title">Halted After ${r.maxIterations} Iteration(s)</div>
        <div>${escapeHtml(r.lastVerdict?.summary || 'Max iterations reached without Evaluator approval. Workspace untouched.')}</div>
        ${
          issues.length > 0
            ? `<ul class="compact">${issues.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
            : ''
        }
        <div class="row">
          <button id="btn-open-output-err" class="secondary">Inspect Output Log</button>
        </div>
      </div>`;
  }
  if (r.phase === 'completed' && r.plan && r.workers.length === 0) {
    return `
      <div class="alert ok">
        <div class="alert-title">Plan Ready (${r.plan.subtasks.length} Parallel Worker${r.plan.subtasks.length === 1 ? '' : 's'})</div>
        <div>${escapeHtml(r.plan.summary)}</div>
        <div class="row">
          <button id="btn-exec-plan">Execute Full Fleet Run</button>
        </div>
      </div>`;
  }
  return '';
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) {
    return;
  }

  // Preserve textarea focus & cursor if user is typing
  const activeEl = document.activeElement as HTMLTextAreaElement | null;
  const wasPromptFocused = activeEl?.id === 'prompt-input';
  const selStart = wasPromptFocused ? activeEl.selectionStart : null;
  const selEnd = wasPromptFocused ? activeEl.selectionEnd : null;

  const s = uiState.settings;
  const r = uiState.runState;
  const active = isRunning(r?.phase);
  const badge = phaseBadgeInfo(r?.phase);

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
        <div>${escapeHtml(r.plan.summary)}</div>
        <div style="margin-top:3px;">Test cmd: <code>${escapeHtml(r.plan.testCommand)}</code></div>
        ${
          r.plan.acceptanceCriteria.length > 0
            ? `<details style="margin-top:4px;"><summary>Acceptance criteria (${r.plan.acceptanceCriteria.length})</summary><ul class="compact">${r.plan.acceptanceCriteria.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul></details>`
            : ''
        }
      </div>`
    : '';

  const workerLanesHtml =
    r && r.workers.length > 0
      ? r.workers
          .map(
            (w) => `
        <div class="worker-lane ${escapeHtml(w.status)}">
          <div class="row" style="justify-content: space-between;">
            <strong>${escapeHtml(w.workerId)} · ${escapeHtml(w.role)}</strong>
            <span class="badge ${workerBadgeClass(w.status)}">${escapeHtml(w.status)}</span>
          </div>
          <div class="paths">${escapeHtml(w.ownedPaths.join(', '))}</div>
          <div class="muted">${
            w.lastTool
              ? `Last tool: ${escapeHtml(w.lastTool)} (${w.toolCalls} calls)`
              : `${w.toolCalls} tool call(s)`
          }</div>
          ${w.error ? `<div style="color:#f87171;font-size:11px;">${escapeHtml(w.error)}</div>` : ''}
          ${!w.error && w.summary ? `<div class="muted">${escapeHtml(w.summary.slice(0, 180))}</div>` : ''}
        </div>`
          )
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
        <div><strong>${r.lastVerdict.approved ? 'Approved' : 'Changes Requested'}</strong> · Score ${r.lastVerdict.score.toFixed(2)}</div>
        <div style="margin-top:2px;">${escapeHtml(r.lastVerdict.summary)}</div>
        ${
          r.lastVerdict.issues.length > 0
            ? `<ul class="compact">${r.lastVerdict.issues.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
            : ''
        }
      </div>`
    : '';

  const changedFilesHtml =
    r && r.changedFiles.length > 0
      ? r.changedFiles
          .map(
            (f) => `
        <div class="file-link" data-diff-path="${escapeHtml(f.path)}">
          <span><strong>[${escapeHtml(f.status)}]</strong> ${escapeHtml(f.path)}</span>
          <span class="muted">Diff →</span>
        </div>`
          )
          .join('')
      : '';

  const reviewCardHtml =
    r && r.phase === 'awaiting_review'
      ? `
    <div class="card">
      <div class="card-header">
        <h3>Staged Changes Ready</h3>
        ${r.lastVerdict ? `<span class="badge ok">Score ${r.lastVerdict.score.toFixed(2)}</span>` : ''}
      </div>
      <div class="muted">Branch: <code>${escapeHtml(r.stagingBranch ?? '')}</code></div>
      <div class="col">${changedFilesHtml}</div>
      <div class="row" style="flex-wrap: wrap; margin-top: 2px;">
        <button id="btn-merge">Merge to ${escapeHtml(r.baseBranch ?? 'Base')}</button>
        <button id="btn-apply" class="secondary">Apply Uncommitted</button>
        <button id="btn-discard" class="danger">Discard</button>
      </div>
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
      : '<div class="muted">No activity yet. Run a task above or reference <code>#fleetRun</code> in VS Code Chat.</div>';

  root.innerHTML = `
    <div class="header-bar">
      <span class="status-pill ${badge.cls}">
        <span class="status-dot"></span>
        ${escapeHtml(badge.label)}
      </span>
      <div class="icon-actions">
        <button id="btn-open-output" class="icon-btn" title="Open Agent Fleet Output Channel">Output Log</button>
        <button id="btn-open-settings" class="icon-btn" title="Open Agent Fleet Settings">Settings</button>
      </div>
    </div>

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
        <h3>Run Task</h3>
        <span class="muted">⌘/Ctrl+Enter</span>
      </div>
      <textarea id="prompt-input" placeholder="Describe a coding task (or use #fleetRun / #fleetPlan in Chat)...">${escapeHtml(uiState.draftPrompt)}</textarea>
      <div class="row">
        <button id="btn-run" ${active ? 'disabled' : ''}>Run Fleet</button>
        <button id="btn-plan" class="secondary" ${active ? 'disabled' : ''}>Plan Only</button>
        ${active ? '<button id="btn-cancel" class="danger">Cancel</button>' : ''}
      </div>
    </div>

    ${renderStatusBanner(r)}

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
            <span><span class="stage-icon">${gateSt.icon}</span>3. Merge & Test Gate</span>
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

    ${reviewCardHtml}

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
        <h3>Activity & Debug Log</h3>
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

  bindEvents();

  if (wasPromptFocused) {
    const newPrompt = document.getElementById('prompt-input') as HTMLTextAreaElement | null;
    if (newPrompt) {
      newPrompt.focus();
      if (selStart !== null && selEnd !== null) {
        newPrompt.setSelectionRange(selStart, selEnd);
      }
    }
  }
}

function bindEvents(): void {
  const promptEl = document.getElementById('prompt-input') as HTMLTextAreaElement | null;
  promptEl?.addEventListener('input', () => {
    uiState.draftPrompt = promptEl.value;
  });
  promptEl?.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isRunning(uiState.runState?.phase)) {
      if (uiState.draftPrompt.trim()) {
        vscode.postMessage({ type: 'runTask', prompt: uiState.draftPrompt.trim(), planOnly: false });
      }
    }
  });

  document.getElementById('btn-toggle-models')?.addEventListener('click', () => {
    uiState.modelsExpanded = !uiState.modelsExpanded;
    render();
  });

  document.getElementById('btn-open-output')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openOutput' });
  });
  document.getElementById('btn-open-output-err')?.addEventListener('click', () => {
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

  document.getElementById('btn-run')?.addEventListener('click', () => {
    if (uiState.draftPrompt.trim()) {
      vscode.postMessage({ type: 'runTask', prompt: uiState.draftPrompt.trim(), planOnly: false });
    }
  });

  document.getElementById('btn-plan')?.addEventListener('click', () => {
    if (uiState.draftPrompt.trim()) {
      vscode.postMessage({ type: 'runTask', prompt: uiState.draftPrompt.trim(), planOnly: true });
    }
  });

  document.getElementById('btn-exec-plan')?.addEventListener('click', () => {
    const prompt = uiState.runState?.prompt || uiState.draftPrompt.trim();
    if (prompt) {
      vscode.postMessage({ type: 'runTask', prompt, planOnly: false });
    }
  });

  document.getElementById('btn-retry')?.addEventListener('click', () => {
    const prompt = uiState.runState?.prompt || uiState.draftPrompt.trim();
    if (prompt) {
      vscode.postMessage({ type: 'runTask', prompt, planOnly: false });
    }
  });

  document.getElementById('btn-cancel')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'cancelTask' });
  });

  document.getElementById('btn-merge')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'mergeStaging' });
  });

  document.getElementById('btn-apply')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'applyWorkingTree' });
  });

  document.getElementById('btn-discard')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'discardStaging' });
  });

  document.querySelectorAll<HTMLElement>('[data-diff-path]').forEach((el) => {
    el.addEventListener('click', () => {
      const filePath = el.getAttribute('data-diff-path');
      if (filePath) {
        vscode.postMessage({ type: 'openDiff', path: filePath });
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
    uiState.runState = (msg.runState as FleetRunState) ?? null;
    render();
  }
});

vscode.postMessage({ type: 'ready' });
