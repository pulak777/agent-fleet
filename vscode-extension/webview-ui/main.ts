import type { FleetRunState, FleetSettings, ModelDescriptor, ModelRole } from '../src/types';

declare function acquireVsCodeApi(): {
  postMessage: (msg: unknown) => void;
};

const vscode = acquireVsCodeApi();

interface WebviewState {
  models: ModelDescriptor[];
  settings: FleetSettings | null;
  runState: FleetRunState | null;
  draftPrompt: string;
}

const uiState: WebviewState = {
  models: [],
  settings: null,
  runState: null,
  draftPrompt: '',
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

function isRunning(phase?: string): boolean {
  return (
    phase === 'planning' ||
    phase === 'workers_running' ||
    phase === 'merge_gate' ||
    phase === 'evaluating'
  );
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) {
    return;
  }

  const s = uiState.settings;
  const r = uiState.runState;
  const active = isRunning(r?.phase);

  const plannerActive = r?.phase === 'planning' ? 'active' : '';
  const workersActive = r?.phase === 'workers_running' ? 'active' : '';
  const gateActive = r?.phase === 'merge_gate' ? 'active' : '';
  const evalActive = r?.phase === 'evaluating' ? 'active' : '';

  const t = r?.telemetry;
  const totalTokens = (t?.highTierTokens ?? 0) + (t?.lowTierTokens ?? 0);
  const lowPct = t?.offloadPercent ?? 0;
  const highPct = totalTokens > 0 ? 100 - lowPct : 0;

  const workerLanesHtml =
    r && r.workers.length > 0
      ? r.workers
          .map(
            (w) => `
        <div class="worker-lane">
          <div class="row" style="justify-content: space-between;">
            <strong>${escapeHtml(w.workerId)} · ${escapeHtml(w.role)}</strong>
            <span class="badge low">${escapeHtml(w.status)}</span>
          </div>
          <div class="paths">${escapeHtml(w.ownedPaths.join(', '))}</div>
          <div class="muted">${
            w.lastTool
              ? `Last tool: ${escapeHtml(w.lastTool)} (${w.toolCalls} calls)`
              : `${w.toolCalls} tool call(s)`
          }</div>
        </div>`
          )
          .join('')
      : `<div class="muted">Planner will partition the task into 1–${s?.maxWorkers ?? 4} parallel worker lanes.</div>`;

  const changedFilesHtml =
    r && r.changedFiles.length > 0
      ? r.changedFiles
          .map(
            (f) => `
        <div class="file-link" data-diff-path="${escapeHtml(f.path)}">
          <span>[${escapeHtml(f.status)}] ${escapeHtml(f.path)}</span>
          <span class="muted">Inspect Diff</span>
        </div>`
          )
          .join('')
      : '';

  const reviewCardHtml =
    r && r.phase === 'awaiting_review'
      ? `
    <div class="card col">
      <h3>Staged Changes Ready for Review</h3>
      <div class="muted">
        Branch: <code>${escapeHtml(r.stagingBranch ?? '')}</code>
        ${r.lastVerdict ? ` · Evaluator Score: <strong>${r.lastVerdict.score.toFixed(2)}</strong>` : ''}
      </div>
      ${r.lastVerdict ? `<div style="font-size:12px;">${escapeHtml(r.lastVerdict.summary)}</div>` : ''}
      <div class="col">${changedFilesHtml}</div>
      <div class="row" style="flex-wrap: wrap; margin-top: 4px;">
        <button id="btn-merge">Merge to ${escapeHtml(r.baseBranch ?? 'Base')}</button>
        <button id="btn-apply" class="secondary">Apply to Working Tree</button>
        <button id="btn-discard" class="secondary">Discard</button>
      </div>
    </div>`
      : '';

  const logsHtml =
    r && r.logs.length > 0
      ? [...r.logs]
          .reverse()
          .slice(0, 40)
          .map(
            (entry) => `
        <div class="log-line">
          <span class="badge ${entry.tier}">${escapeHtml(entry.author)}</span>
          ${escapeHtml(entry.message)}
        </div>`
          )
          .join('')
      : '<div class="muted">No activity yet. Run a task below or use <code>@fleet</code> in Chat.</div>';

  root.innerHTML = `
    <div class="card col">
      <h3>Tiered Models (vscode.lm)</h3>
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
    </div>

    <div class="card col">
      <h3>Run Task</h3>
      <textarea id="prompt-input" placeholder="Describe a task (or use @fleet in VS Code Chat)...">${escapeHtml(uiState.draftPrompt)}</textarea>
      <div class="row">
        <button id="btn-run" ${active ? 'disabled' : ''}>Run Fleet</button>
        <button id="btn-plan" class="secondary" ${active ? 'disabled' : ''}>Plan Only</button>
        ${active ? '<button id="btn-cancel" class="secondary">Cancel</button>' : ''}
      </div>
    </div>

    <div class="card col">
      <h3>Pipeline Graph ${r && r.iteration > 0 ? `(Iter ${r.iteration}/${r.maxIterations})` : ''}</h3>
      <div class="pipeline">
        <div class="stage ${plannerActive}">
          <span>1. Planner</span>
          <span class="badge high">HIGH</span>
        </div>
        <div class="stage ${workersActive}">
          <span>2. Parallel Workers (${r?.workers.length ?? 0})</span>
          <span class="badge low">LOW</span>
        </div>
        <div class="workers-grid">${workerLanesHtml}</div>
        <div class="stage ${gateActive}">
          <span>3. Merge & Test Gate</span>
          <span class="badge deterministic">0 TOKENS</span>
        </div>
        <div class="stage ${evalActive}">
          <span>4. Evaluator</span>
          <span class="badge high">HIGH</span>
        </div>
      </div>
    </div>

    <div class="card col">
      <h3>Model-Tier Telemetry</h3>
      <div class="row" style="justify-content: space-between; font-size: 11px;">
        <span>Low-Tier Offload: <strong>${lowPct}%</strong></span>
        <span class="muted">${totalTokens.toLocaleString()} total tokens</span>
      </div>
      <div class="meter-bar">
        <div class="meter-low" style="width: ${lowPct}%"></div>
        <div class="meter-high" style="width: ${highPct}%"></div>
      </div>
      <div class="row" style="justify-content: space-between;" class="muted">
        <span class="muted">Workers: ${(t?.workerTokens ?? 0).toLocaleString()}</span>
        <span class="muted">Planner: ${(t?.plannerTokens ?? 0).toLocaleString()} · Eval: ${(t?.evaluatorTokens ?? 0).toLocaleString()}</span>
      </div>
    </div>

    ${reviewCardHtml}

    <div class="card col">
      <h3>Activity Log</h3>
      <div class="logs">${logsHtml}</div>
    </div>
  `;

  bindEvents();
}

function bindEvents(): void {
  const promptEl = document.getElementById('prompt-input') as HTMLTextAreaElement | null;
  promptEl?.addEventListener('input', () => {
    uiState.draftPrompt = promptEl.value;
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
