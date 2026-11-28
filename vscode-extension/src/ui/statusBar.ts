import * as vscode from 'vscode';
import type { FleetRunState } from '../types';

export class FleetStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'agentFleet.dashboard.focus';
    this.item.text = '$(hubot) Fleet: Idle';
    this.item.tooltip = 'Agent Fleet — High-tier Planner & Evaluator, Low-tier Parallel Workers';
    this.item.show();
  }

  update(state: FleetRunState): void {
    const iter = state.iteration > 0 ? ` (${state.iteration}/${state.maxIterations})` : '';
    switch (state.phase) {
      case 'idle':
        this.item.text = '$(hubot) Fleet: Idle';
        break;
      case 'planning':
        this.item.text = '$(sync~spin) Fleet: Planning (High)';
        break;
      case 'plan_ready':
        this.item.text = '$(list-tree) Fleet: Plan Ready';
        break;
      case 'workers_running':
        this.item.text = `$(sync~spin) Fleet: ${state.workers.length} Workers (Low)${iter}`;
        break;
      case 'merge_gate':
        this.item.text = `$(beaker) Fleet: Merge & Test${iter}`;
        break;
      case 'evaluating':
        this.item.text = `$(sync~spin) Fleet: Evaluating (High)${iter}`;
        break;
      case 'awaiting_review':
        this.item.text = `$(git-pull-request) Fleet: Review Ready (${state.changedFiles.length} files)`;
        break;
      case 'completed':
        this.item.text = '$(check) Fleet: Done';
        break;
      case 'halted':
        this.item.text = '$(warning) Fleet: Halted';
        break;
      case 'cancelled':
        this.item.text = '$(circle-slash) Fleet: Cancelled';
        break;
      case 'error':
        this.item.text = '$(error) Fleet: Error';
        break;
    }

    const offload = state.telemetry.offloadPercent;
    this.item.tooltip =
      `Agent Fleet — Phase: ${state.phase}\n` +
      `Low-tier offload: ${offload}% (${state.telemetry.lowTierTokens.toLocaleString()} low / ${state.telemetry.highTierTokens.toLocaleString()} high tokens)`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
