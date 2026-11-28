import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { branchExists } from '../git/gitRunner';
import {
  createInitialRunState,
  type EvalReportRecord,
  type ExecutionPlan,
  type FleetPhase,
  type FleetSession,
  type FleetSessionSummary,
  type PlanVersionRecord,
  type PlanVersionSource,
} from '../types';
import {
  parsePlanFromMarkdown,
  serializeEvalReportsToMarkdown,
  serializePlanHistoryToMarkdown,
  serializePlanToMarkdown,
  serializeSingleEvalReportToMarkdown,
  stampPlanVersionInMarkdown,
} from './markdownArtifacts';

export interface WritePlanVersionMeta {
  source?: PlanVersionSource;
  reason?: string;
  runNumber?: number;
  iteration?: number;
  plannerModelId?: string;
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * Minimal persistence contract satisfied directly by `vscode.Memento` (`context.workspaceState`)
 * as well as `InMemoryMetadataStore` in Node/Vitest tests.
 */
export interface MetadataStore {
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export class InMemoryMetadataStore implements MetadataStore {
  private readonly data = new Map<string, unknown>();

  get<T>(key: string, defaultValue?: T): T | undefined {
    if (this.data.has(key)) {
      return structuredClone(this.data.get(key)) as T;
    }
    return defaultValue;
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.data.delete(key);
    } else {
      this.data.set(key, structuredClone(value));
    }
  }
}

export const SESSIONS_METADATA_KEY = 'agentFleet.sessions.v1';
export const ACTIVE_SESSION_METADATA_KEY = 'agentFleet.activeSessionId.v1';

const TRANSIENT_RUNNING_PHASES: ReadonlySet<FleetPhase> = new Set([
  'planning',
  'workers_running',
  'merge_gate',
  'evaluating',
]);

export function deriveSessionTitle(prompt: string, fallback = 'New Session'): string {
  const clean = (prompt ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return fallback;
  }
  return clean.length > 52 ? `${clean.slice(0, 49).trimEnd()}...` : clean;
}

export function toSessionSummary(session: FleetSession): FleetSessionSummary {
  const latestEval =
    session.evalReports.length > 0
      ? session.evalReports[session.evalReports.length - 1]
      : null;
  const planVersions = session.planVersions ?? [];
  const currentPlanVersion =
    session.currentPlanVersion ??
    (planVersions.length > 0 ? planVersions[planVersions.length - 1].version : 0);

  return {
    sessionId: session.sessionId,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    phase: session.runState.phase,
    prompt: session.runState.prompt,
    changedFilesCount: session.runState.changedFiles.length,
    changesStatus: session.changesStatus,
    hasPlan: Boolean(session.runState.plan || session.planMarkdown.trim()),
    currentPlanVersion,
    planVersionCount: planVersions.length,
    evalCount: session.evalReports.length,
    lastScore: latestEval ? latestEval.verdict.score : null,
    lastApproved: latestEval ? latestEval.verdict.approved : null,
  };
}

/**
 * Persists multi-session metadata into VS Code's extension metadata (`workspaceState`)
 * and writes per-session `plan.md` & `eval-report.md` Markdown artifacts to extension storage.
 */
export class SessionStore {
  private sessions: FleetSession[] = [];
  private activeSessionId: string | null = null;
  private initialized = false;

  constructor(
    private readonly metadata: MetadataStore,
    private readonly storageRootDir: string
  ) {}

  private getRepoHash(workspaceRoot: string): string {
    const key = workspaceRoot ? path.resolve(workspaceRoot) : 'default';
    return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
  }

  getSessionArtifactDir(workspaceRoot: string, sessionId: string): string {
    return path.join(this.storageRootDir, 'sessions', this.getRepoHash(workspaceRoot), sessionId);
  }

  async initialize(workspaceRoot = ''): Promise<void> {
    const rawSessions = this.metadata.get<FleetSession[]>(SESSIONS_METADATA_KEY, []);
    const savedActiveId = this.metadata.get<string | null>(ACTIVE_SESSION_METADATA_KEY, null);

    const restored: FleetSession[] = [];
    for (const raw of Array.isArray(rawSessions) ? rawSessions : []) {
      if (!raw || typeof raw.sessionId !== 'string') {
        continue;
      }
      const session: FleetSession = structuredClone(raw);
      if (!Array.isArray(session.planVersions)) {
        session.planVersions = [];
      }
      if (typeof session.currentPlanVersion !== 'number') {
        session.currentPlanVersion = 0;
      }

      // Backfill v1 for pre-existing sessions loaded from older workspaceState schemas
      if (
        session.planVersions.length === 0 &&
        (session.runState.plan || session.planMarkdown?.trim())
      ) {
        const sessionDir = this.getSessionArtifactDir(
          session.workspaceRoot || workspaceRoot,
          session.sessionId
        );
        let recoveredPlan = session.runState.plan;
        if (!recoveredPlan && session.planMarkdown?.trim()) {
          try {
            recoveredPlan = parsePlanFromMarkdown(session.planMarkdown);
            session.runState.plan = recoveredPlan;
          } catch {
            recoveredPlan = null;
          }
        }
        if (recoveredPlan) {
          const markdown =
            session.planMarkdown?.trim()
              ? session.planMarkdown
              : serializePlanToMarkdown(recoveredPlan, {
                  prompt: session.runState.prompt,
                  sessionTitle: session.title,
                  version: 1,
                  source: 'initial',
                });
          const inferredIterations = (session.evalReports ?? []).map((er) => ({
            runNumber: er.runNumber,
            iteration: er.iteration,
          }));
          session.planVersions = [
            {
              version: 1,
              timestamp: session.updatedAt || session.createdAt || new Date().toISOString(),
              source: 'initial',
              reason: 'Initial plan',
              iterationsUsed: inferredIterations,
              plan: structuredClone(recoveredPlan),
              markdown,
              filePath: path.join(sessionDir, 'plan-v1.md'),
            },
          ];
          session.currentPlanVersion = 1;
        }
      } else if (session.planVersions.length > 0 && session.currentPlanVersion === 0) {
        session.currentPlanVersion =
          session.planVersions[session.planVersions.length - 1].version;
      }

      // Recover any run that was interrupted mid-flight when VS Code closed/reloaded
      if (TRANSIENT_RUNNING_PHASES.has(session.runState.phase)) {
        session.runState.phase = 'cancelled';
        session.runState.logs = [
          ...(session.runState.logs ?? []),
          {
            timestamp: new Date().toISOString(),
            author: 'Fleet',
            tier: 'deterministic',
            message: 'Session was interrupted when VS Code reloaded.',
          },
        ];
      }

      // Verify surviving staging worktree & branch if session claims staged changes
      if (session.worktree) {
        const branchAlive = await branchExists(
          session.worktree.repoDir,
          session.worktree.stagingBranch
        ).catch(() => false);
        const dirAlive = await fs
          .access(session.worktree.stagingWorktreePath)
          .then(() => true)
          .catch(() => false);

        if (!branchAlive || !dirAlive) {
          session.worktree = null;
          session.runState.stagingBranch = null;
          if (session.changesStatus === 'staged') {
            session.changesStatus = 'discarded';
            session.runState.changedFiles = [];
          }
        }
      }

      // Ensure markdown artifact files exist on disk so editor open/preview always works
      await this.ensureMarkdownFilesOnDisk(session).catch(() => undefined);
      restored.push(session);
    }

    this.sessions = restored;
    if (savedActiveId && this.sessions.some((s) => s.sessionId === savedActiveId)) {
      this.activeSessionId = savedActiveId;
    } else {
      this.activeSessionId = this.sessions[0]?.sessionId ?? null;
    }

    this.initialized = true;
    await this.persistMetadata();

    if (this.sessions.length === 0 && workspaceRoot) {
      await this.createSession({ workspaceRoot, title: 'Session 1', switchTo: true });
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  listSessions(): FleetSession[] {
    return this.sessions.map((s) => structuredClone(s));
  }

  listSummaries(): FleetSessionSummary[] {
    return this.sessions.map((s) => toSessionSummary(s));
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  getActiveSession(): FleetSession | null {
    if (!this.activeSessionId) {
      return this.sessions[0] ? structuredClone(this.sessions[0]) : null;
    }
    const found = this.sessions.find((s) => s.sessionId === this.activeSessionId);
    return found ? structuredClone(found) : null;
  }

  getSession(sessionId: string): FleetSession | null {
    const found = this.sessions.find((s) => s.sessionId === sessionId);
    return found ? structuredClone(found) : null;
  }

  listPlanVersions(sessionId: string): PlanVersionRecord[] {
    const found = this.sessions.find((s) => s.sessionId === sessionId);
    return found ? structuredClone(found.planVersions ?? []) : [];
  }

  getPlanVersion(sessionId: string, version: number): PlanVersionRecord | null {
    const found = this.sessions.find((s) => s.sessionId === sessionId);
    const pv = found?.planVersions?.find((v) => v.version === version);
    return pv ? structuredClone(pv) : null;
  }

  findSessionByPlanFilePath(filePath: string): FleetSession | null {
    const target = path.resolve(filePath);
    const found = this.sessions.find(
      (s) => s.planFilePath && path.resolve(s.planFilePath) === target
    );
    return found ? structuredClone(found) : null;
  }

  async createSession(options?: {
    title?: string;
    workspaceRoot?: string;
    maxIterations?: number;
    switchTo?: boolean;
  }): Promise<FleetSession> {
    const sessionId = crypto.randomBytes(5).toString('hex');
    const now = new Date().toISOString();
    const workspaceRoot = options?.workspaceRoot ?? '';
    const sessionDir = this.getSessionArtifactDir(workspaceRoot, sessionId);
    await fs.mkdir(sessionDir, { recursive: true }).catch(() => undefined);

    const sessionNumber = this.sessions.length + 1;
    const session: FleetSession = {
      sessionId,
      title: options?.title?.trim() || `Session ${sessionNumber}`,
      createdAt: now,
      updatedAt: now,
      workspaceRoot,
      runCount: 0,
      changesStatus: 'none',
      worktree: null,
      currentPlanVersion: 0,
      planVersions: [],
      planMarkdown: '',
      planFilePath: path.join(sessionDir, 'plan.md'),
      evalMarkdown: '',
      evalFilePath: path.join(sessionDir, 'eval-report.md'),
      evalReports: [],
      runState: createInitialRunState(options?.maxIterations ?? 3),
    };

    this.sessions.unshift(session);
    if (options?.switchTo !== false || !this.activeSessionId) {
      this.activeSessionId = sessionId;
    }

    await this.persistMetadata();
    return structuredClone(session);
  }

  async setActiveSession(sessionId: string): Promise<FleetSession | null> {
    const found = this.sessions.find((s) => s.sessionId === sessionId);
    if (!found) {
      return null;
    }
    this.activeSessionId = sessionId;
    await this.metadata.update(ACTIVE_SESSION_METADATA_KEY, this.activeSessionId);
    return structuredClone(found);
  }

  async saveSession(session: FleetSession): Promise<void> {
    const copy = structuredClone(session);
    copy.updatedAt = new Date().toISOString();
    const idx = this.sessions.findIndex((s) => s.sessionId === copy.sessionId);
    if (idx >= 0) {
      this.sessions[idx] = copy;
    } else {
      this.sessions.unshift(copy);
    }
    if (!this.activeSessionId) {
      this.activeSessionId = copy.sessionId;
    }
    await this.persistMetadata();
  }

  async writePlanArtifact(
    session: FleetSession,
    plan: ExecutionPlan,
    explicitMarkdown?: string,
    versionMeta?: WritePlanVersionMeta
  ): Promise<FleetSession> {
    const sessionDir = this.getSessionArtifactDir(session.workspaceRoot, session.sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    if (!Array.isArray(session.planVersions)) {
      session.planVersions = [];
    }
    const prevVersion =
      session.planVersions.length > 0
        ? session.planVersions[session.planVersions.length - 1].version
        : (session.currentPlanVersion || 0);
    const nextVersion = prevVersion + 1;
    const source: PlanVersionSource =
      versionMeta?.source ?? (nextVersion === 1 ? 'initial' : 'replan');

    const planPath = path.join(sessionDir, 'plan.md');
    const versionFilePath = path.join(sessionDir, `plan-v${nextVersion}.md`);
    const historyFilePath = path.join(sessionDir, 'plan-history.md');

    const markdown = explicitMarkdown
      ? stampPlanVersionInMarkdown(explicitMarkdown, {
          version: nextVersion,
          source,
          reason: versionMeta?.reason,
          runNumber: versionMeta?.runNumber,
          iteration: versionMeta?.iteration,
        })
      : serializePlanToMarkdown(plan, {
          prompt: session.runState.prompt,
          sessionTitle: session.title,
          version: nextVersion,
          source,
          reason: versionMeta?.reason,
          runNumber: versionMeta?.runNumber,
          iteration: versionMeta?.iteration,
        });

    const versionRecord: PlanVersionRecord = {
      version: nextVersion,
      timestamp: new Date().toISOString(),
      source,
      reason: versionMeta?.reason,
      runNumber: versionMeta?.runNumber,
      iteration: versionMeta?.iteration,
      iterationsUsed: [],
      plan: structuredClone(plan),
      markdown,
      filePath: versionFilePath,
      plannerModelId: versionMeta?.plannerModelId,
      inputTokens: versionMeta?.inputTokens,
      outputTokens: versionMeta?.outputTokens,
    };

    session.planVersions = [...session.planVersions, versionRecord];
    session.currentPlanVersion = nextVersion;
    session.runState.plan = structuredClone(plan);
    session.planMarkdown = markdown;
    session.planFilePath = planPath;

    const historyMd = serializePlanHistoryToMarkdown({
      sessionTitle: session.title,
      prompt: session.runState.prompt,
      versions: session.planVersions,
      currentVersion: session.currentPlanVersion,
    });

    await Promise.all([
      fs.writeFile(planPath, markdown, 'utf8'),
      fs.writeFile(versionFilePath, markdown, 'utf8'),
      fs.writeFile(historyFilePath, historyMd, 'utf8'),
    ]);

    await this.saveSession(session);
    return structuredClone(session);
  }

  async recordPlanIterationUsage(
    session: FleetSession,
    runNumber: number,
    iteration: number,
    version?: number
  ): Promise<FleetSession> {
    if (!Array.isArray(session.planVersions)) {
      session.planVersions = [];
    }
    if (session.planVersions.length === 0 && session.runState.plan) {
      session = await this.writePlanArtifact(
        session,
        session.runState.plan,
        session.planMarkdown?.trim() ? session.planMarkdown : undefined,
        {
          source: 'initial',
          runNumber,
          iteration,
          reason: `Initial plan for Run #${runNumber} · Iteration ${iteration}`,
        }
      );
    }

    const targetVer = version ?? session.currentPlanVersion;
    const targetRecord =
      session.planVersions.find((v) => v.version === targetVer) ??
      session.planVersions[session.planVersions.length - 1];

    if (!targetRecord) {
      return structuredClone(session);
    }

    const alreadyRecorded = targetRecord.iterationsUsed.some(
      (u) => u.runNumber === runNumber && u.iteration === iteration
    );
    if (!alreadyRecorded) {
      targetRecord.iterationsUsed.push({ runNumber, iteration });
      const sessionDir = this.getSessionArtifactDir(session.workspaceRoot, session.sessionId);
      await fs.mkdir(sessionDir, { recursive: true });
      const historyFilePath = path.join(sessionDir, 'plan-history.md');
      const historyMd = serializePlanHistoryToMarkdown({
        sessionTitle: session.title,
        prompt: session.runState.prompt,
        versions: session.planVersions,
        currentVersion: session.currentPlanVersion,
      });
      await fs.writeFile(historyFilePath, historyMd, 'utf8').catch(() => undefined);
      await this.saveSession(session);
    }

    return structuredClone(session);
  }

  async appendEvalArtifact(
    session: FleetSession,
    report: EvalReportRecord
  ): Promise<FleetSession> {
    const sessionDir = this.getSessionArtifactDir(session.workspaceRoot, session.sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    session.evalReports = [...session.evalReports, structuredClone(report)];
    const evalPath = path.join(sessionDir, 'eval-report.md');
    const roundPath = path.join(
      sessionDir,
      `eval-run-${report.runNumber}-iter-${report.iteration}.md`
    );

    const cumulativeMd = serializeEvalReportsToMarkdown({
      sessionTitle: session.title,
      prompt: session.runState.prompt,
      reports: session.evalReports,
      plan: session.runState.plan,
      currentPlanVersion: session.currentPlanVersion,
    });
    const singleMd = serializeSingleEvalReportToMarkdown(report);

    await Promise.all([
      fs.writeFile(evalPath, cumulativeMd, 'utf8'),
      fs.writeFile(roundPath, singleMd, 'utf8'),
    ]);

    session.evalMarkdown = cumulativeMd;
    session.evalFilePath = evalPath;
    await this.saveSession(session);
    return structuredClone(session);
  }

  async deleteSession(sessionId: string): Promise<FleetSession | null> {
    const idx = this.sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) {
      return null;
    }
    const [removed] = this.sessions.splice(idx, 1);
    const sessionDir = this.getSessionArtifactDir(removed.workspaceRoot, removed.sessionId);
    await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);

    if (this.activeSessionId === sessionId) {
      this.activeSessionId = this.sessions[0]?.sessionId ?? null;
    }
    await this.persistMetadata();
    return removed;
  }

  private async ensureMarkdownFilesOnDisk(session: FleetSession): Promise<void> {
    const sessionDir = this.getSessionArtifactDir(session.workspaceRoot, session.sessionId);
    if (!session.planMarkdown && !session.evalMarkdown && !session.runState.plan) {
      return;
    }
    await fs.mkdir(sessionDir, { recursive: true });

    if (session.planMarkdown || session.runState.plan) {
      const planPath = session.planFilePath || path.join(sessionDir, 'plan.md');
      const content =
        session.planMarkdown ||
        (session.runState.plan
          ? serializePlanToMarkdown(session.runState.plan, {
              prompt: session.runState.prompt,
              sessionTitle: session.title,
              version: session.currentPlanVersion || undefined,
            })
          : '');
      if (content) {
        await fs.writeFile(planPath, content, 'utf8');
        session.planFilePath = planPath;
        session.planMarkdown = content;
      }
    }

    if (Array.isArray(session.planVersions) && session.planVersions.length > 0) {
      for (const pv of session.planVersions) {
        const versionPath = path.join(sessionDir, `plan-v${pv.version}.md`);
        pv.filePath = versionPath;
        if (pv.markdown) {
          await fs.writeFile(versionPath, pv.markdown, 'utf8');
        }
      }
      const historyFilePath = path.join(sessionDir, 'plan-history.md');
      const historyMd = serializePlanHistoryToMarkdown({
        sessionTitle: session.title,
        prompt: session.runState.prompt,
        versions: session.planVersions,
        currentVersion: session.currentPlanVersion,
      });
      await fs.writeFile(historyFilePath, historyMd, 'utf8');
    }

    if (session.evalMarkdown || session.evalReports.length > 0) {
      const evalPath = session.evalFilePath || path.join(sessionDir, 'eval-report.md');
      const content =
        session.evalMarkdown ||
        serializeEvalReportsToMarkdown({
          sessionTitle: session.title,
          prompt: session.runState.prompt,
          reports: session.evalReports,
          plan: session.runState.plan,
          currentPlanVersion: session.currentPlanVersion,
        });
      if (content) {
        await fs.writeFile(evalPath, content, 'utf8');
        session.evalFilePath = evalPath;
        session.evalMarkdown = content;
      }
    }
  }

  private sanitizeForMetadata(session: FleetSession): FleetSession {
    const compact = structuredClone(session);
    compact.runState.logs = compact.runState.logs.slice(-120);
    if (Array.isArray(compact.planVersions) && compact.planVersions.length > 50) {
      compact.planVersions = compact.planVersions.slice(-50);
    }
    if (compact.runState.lastGateResult?.stagedDiff) {
      // Full diff lives in the session's Git staging branch; cap metadata preview to keep Memento fast
      compact.runState.lastGateResult.stagedDiff =
        compact.runState.lastGateResult.stagedDiff.slice(0, 4000);
    }
    if (compact.runState.lastGateResult?.workerDiffs) {
      for (const wd of Object.values(compact.runState.lastGateResult.workerDiffs)) {
        wd.diff = wd.diff.slice(0, 1500);
      }
    }
    return compact;
  }

  private async persistMetadata(): Promise<void> {
    const compacted = this.sessions.map((s) => this.sanitizeForMetadata(s));
    await this.metadata.update(SESSIONS_METADATA_KEY, compacted);
    await this.metadata.update(ACTIVE_SESSION_METADATA_KEY, this.activeSessionId);
  }
}
