import * as vscode from 'vscode';
import type { FleetSettings, ModelRole } from './types';

export function readFleetSettings(): FleetSettings {
  const cfg = vscode.workspace.getConfiguration('agentFleet');
  return {
    plannerModelId: cfg.get<string>('models.planner', ''),
    evaluatorModelId: cfg.get<string>('models.evaluator', ''),
    workerModelId: cfg.get<string>('models.worker', ''),
    maxWorkers: cfg.get<number>('maxWorkers', 4),
    maxIterations: cfg.get<number>('maxIterations', 3),
    maxWorkerToolRounds: cfg.get<number>('maxWorkerToolRounds', 35),
    reviewOnPass: cfg.get<boolean>('evaluator.reviewOnPass', true),
    testCommand: cfg.get<string>('testCommand', ''),
    testTimeoutSeconds: cfg.get<number>('testTimeoutSeconds', 60),
    autoMerge: cfg.get<boolean>('autoMerge', false),
  };
}

export async function updateRoleModelSetting(role: ModelRole, modelId: string): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('agentFleet');
  await cfg.update(`models.${role}`, modelId, vscode.ConfigurationTarget.Workspace);
}

export async function updateReviewOnPassSetting(enabled: boolean): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('agentFleet');
  await cfg.update('evaluator.reviewOnPass', enabled, vscode.ConfigurationTarget.Workspace);
}
