# Agent Fleet — Tiered Multi-Agent Coding Fleet for VS Code

A pure TypeScript **VS Code extension** that orchestrates a **tiered multi-agent coding pipeline** using VS Code's native Language Model API (`vscode.lm`) and isolated **Git worktrees** — keeping your active editor, working tree, and Source Control untouched while parallel agents build, merge, test, and evaluate changes across independent sessions.

---

## Key Capabilities

- **Tiered Model Routing (`vscode.lm`)**: Pairs **High-Capability** frontier models for architectural planning & diff evaluation with **Lower-Capability / Fast** models for parallel code execution — offloading the bulk of coding tokens to fast, low-cost models while tracking exact token offload telemetry.
- **Dynamic Task-Based Worker Allocation (`1..N`)**: Instead of a fixed worker split, the Planner inspects your repository and allocates **1 to `maxWorkers` specialized workers** sized to the task's real boundaries (e.g. 1 worker for a surgical single-file fix, or multiple domain-assigned workers such as `api-routes`, `ui-state`, and `integration-tests`) with strictly disjoint `ownedPaths` and explicit cross-worker contracts.
- **Project-Aware Verification & Merge Gate (0 LLM Tokens)**: Auto-detects test and verification commands from your actual project and monorepo subdirectories (Node/`npm`/`pnpm`/`yarn`/`bun`, Vitest/Jest/Mocha/`tsc`, Rust `cargo test`, Go `go test`, JVM Maven/Gradle, `.NET` `dotnet test`, Python `pytest`/`unittest`/Django, Ruby, PHP, Elixir, Swift, Dart/Flutter, `Makefile`) — or skips shell tests cleanly when a task has no test suite.
- **Multi-Session Pipeline Management**: Create, switch, rename, and delete independent sessions stored in VS Code extension metadata (`workspaceState`). Each session preserves its own versioned `plan.md` (`plan-v1.md`, `plan-v2.md`, ..., `plan-history.md`), multi-round `eval-report.md`, telemetry, activity log, and isolated Git staging worktree across VS Code restarts.
- **Iteration-Aware Plan Versioning, Diffing & Editable `plan.md`**:
  - Every initial plan, mid-loop iterative Planner refinement, post-evaluation replan, manual edit, and version restore is recorded as an immutable `PlanVersionRecord` (`v1`, `v2`, ...) tracking the exact `(runNumber, iteration)` rounds that executed it.
  - Browse historical plan versions per iteration, compare any two versions side-by-side (`plan-v1.md ↔ plan-v2.md`) in VS Code's diff editor, restore earlier versions, or edit `<sessionDir>/plan.md` inline / in VS Code (`Cmd/Ctrl+S` validates disjoint file ownership and creates a new version).
  - After **any** evaluation outcome (`Review Ready` or `Halted`), **Edit Plan & Execute** (0 Planner tokens), **Re-run Planning** with new guidance, or **Refine Staged Changes** with custom feedback directly on top of the session's staged worktree.
- **Per-Session File Diffs & Granular Discard**: Inspect changed files side-by-side in VS Code's native diff editor, **discard individual files** (`✕`) or **discard all session changes**, promote a session's changes to a **new local Git branch**, **apply uncommitted** to your working tree, or **merge** into your base branch.

---

## Architecture & Pipeline Flow

```mermaid
flowchart TD
    User["User Task / Session"] --> SessionStore["SessionStore\n(VS Code workspaceState + session artifacts)"]
    SessionStore --> Planner["1. High-Capability Planner (vscode.lm)\nInspects repo, detects project test runner,\nallocates 1..N task-specific workers"]
    Planner -->|"Saves & validates plan.md"| Worktrees["WorktreeManager\nCreates isolated worker + session staging worktrees"]

    subgraph Loop["Iterative Execution & Verification Loop (1..maxIterations)"]
        Worktrees --> Workers["2. Parallel Low-Tier Workers (vscode.lm)\nSandboxed in session worktree + strict ownedPaths guard"]
        Workers --> Gate["3. Deterministic Merge & Test Gate (0 LLM Tokens)\nVerifies staged branch & runs project testCommand"]
        Gate --> Eval["4. High-Capability Evaluator (vscode.lm)\nReviews per-worker diffs, acceptance criteria & test logs"]
        Eval -->|"Eval failed:\neval output -> Planner creates Plan vN\n& dispatches required worker(s)"| Planner
    end

    Eval -->|"Saves eval-report.md"| Review["Post-Evaluation Session State\n(Review Ready or Halted — staging worktree preserved)"]
    Review -->|"Inspect diffs / Discard file(s) / Merge / Apply / Create Branch"| GitRepo["User Repository"]
    Review -->|"Edit plan.md / Re-run Planner / Refine Changes"| Loop
```

---

## Repository Structure

```text
agent-fleet/
├── README.md                                           # Project documentation
└── vscode-extension/
    ├── package.json                                    # Extension manifest, commands, LM tools & settings
    ├── esbuild.config.mjs                              # Bundles extension host (Node) & webview UI (Browser)
    ├── tsconfig.json                                   # Strict TypeScript configuration
    ├── vitest.config.ts                                # Vitest test runner configuration
    ├── media/
    │   └── fleet-icon.svg                              # Activity Bar icon
    ├── webview-ui/
    │   └── main.ts                                     # Multi-session sidebar UI (Pipeline, Plan.md, Eval, Changes)
    └── src/
        ├── extension.ts                                # Extension activation, commands & plan.md save sync
        ├── types.ts                                    # Shared domain, session, plan, eval & telemetry types
        ├── settings.ts                                 # Workspace configuration helpers
        ├── agents/
        │   ├── fleetOrchestrator.ts                    # Multi-session pipeline, replan, manual plan & refine engine
        │   ├── plannerAgent.ts                         # High-tier Planner loop + disjoint path validation
        │   ├── workerAgent.ts                          # Low-tier sandboxed Worker loop + auto-commit safety net
        │   ├── evaluatorAgent.ts                       # High-tier Evaluator & failure diagnostician
        │   ├── prompts.ts                              # System & user prompts for Planner, Workers & Evaluator
        │   └── jsonParser.ts                           # Structured JSON extraction & schema validation
        ├── sessions/
        │   ├── sessionStore.ts                         # workspaceState persistence & markdown artifact writer
        │   └── markdownArtifacts.ts                    # plan.md & eval-report.md serializer and round-trip parser
        ├── git/
        │   ├── gitRunner.ts                            # Checked Git runner & multi-ecosystem project test detector
        │   ├── worktreeManager.ts                      # Per-session & per-worker Git worktrees + per-file discard
        │   └── mergeGate.ts                            # Zero-token deterministic merge & project verification gate
        ├── models/
        │   ├── lmClient.ts                             # vscode.lm tool-calling client & token accounting
        │   └── modelRegistry.ts                        # High-tier vs Low-tier model classification & selection
        ├── tools/
        │   ├── pathGuard.ts                            # Symlink-safe path sandbox & disjoint ownedPaths matcher
        │   ├── plannerTools.ts                         # Read-only repo inspection tools (list, read, search)
        │   ├── workerTools.ts                          # Worktree-locked write/read/list/run_tests/commit tools
        │   └── fleetLmTools.ts                         # Chat tools (#fleetRun, #fleetPlan, #fleetReview, #fleetModels)
        ├── ui/
        │   ├── webviewProvider.ts                      # Sidebar WebviewViewProvider & message bridge
        │   ├── diffReview.ts                           # Native vscode.diff virtual git provider, merge/apply/discard
        │   ├── statusBar.ts                            # Live status bar item & offload tooltip
        │   └── outputLogger.ts                         # Dedicated VS Code Output Channel logger
        └── test/
            ├── gitRunner.test.ts                       # Git base-branch & multi-ecosystem test detection tests
            ├── markdownArtifacts.test.ts               # plan.md round-trip, overlap guard & eval-report.md tests
            ├── modelRegistry.test.ts                   # Model tier classification & override tests
            ├── pathGuard.test.ts                       # Path escape & worker file-ownership tests
            ├── orchestrator.integration.test.ts        # End-to-end real Git worktree pipeline integration test
            └── sessionsAndPostEval.integration.test.ts # Multi-session reload, file discard & post-eval workflow tests
```

---

## Getting Started

### Prerequisites
- **Node.js** `>= 20` and `npm`
- **Git** installed on your `PATH`
- **VS Code** `>= 1.95.0` with at least one `vscode.lm` provider signed in (e.g. GitHub Copilot Chat)

### Install, Build & Run Tests

```bash
cd vscode-extension
npm install
npm run typecheck
npm run build
npm test
```

### Launch in Extension Development Host or Package `.vsix`

- **Development Host**: Open `vscode-extension/` in VS Code and press **F5**.
- **Build `.vsix` Package**:
  ```bash
  cd vscode-extension
  npm run package
  ```
  Then install the generated `.vsix` in VS Code via **Extensions → `...` → Install from VSIX...**.

---

## Using Agent Fleet in VS Code

### 1. Sidebar Dashboard (**Agent Fleet** icon in Activity Bar)
- **Sessions Bar**: Create (`+ New Session`), switch, rename (`✎`), or delete (`🗑`) sessions. Switching sessions switches the active pipeline state, `plan.md`, evaluation reports, and staged file changes immediately.
- **Four Session Views**:
  1. **`Pipeline`**: Configure High/Low tier models, submit tasks (`Run Fleet` or `Plan Only`), watch live worker lanes and token offload %, and trigger post-evaluation actions.
  2. **`Plan.md`**: View subtasks and `ownedPaths`, edit `plan.md` inline (or open `<sessionDir>/plan.md` in VS Code with auto-sync on save), re-run the Planner, or execute the current plan directly.
  3. **`Eval`**: Browse every round's evaluation report (`eval-report.md`) including Gate pass/fail logs, Evaluator score, identified issues, and per-worker fix instructions.
  4. **`Changes`**: Inspect every changed file in VS Code's native side-by-side diff view, discard individual files (`✕`) or all session changes, create a local Git branch, apply uncommitted to your working tree, or merge into your base branch.

### 2. VS Code Chat Language Model Tools
Reference Agent Fleet directly inside VS Code Chat:
- `#fleetRun <task>` — Plan, execute across dynamically allocated parallel worktrees, verify, and evaluate.
- `#fleetPlan <task>` — Generate and save `plan.md` without modifying files.
- `#fleetReview` — Open side-by-side diffs for the active session's staged changes.
- `#fleetModels` — Inspect configured High-tier and Low-tier `vscode.lm` models.

### 3. Extension Settings (`agentFleet.*`)

| Setting | Default | Description |
| --- | --- | --- |
| `agentFleet.models.planner` | `""` (Auto) | `vscode.lm` model ID for the High-Capability Planner. |
| `agentFleet.models.evaluator` | `""` (Auto) | `vscode.lm` model ID for the High-Capability Evaluator. |
| `agentFleet.models.worker` | `""` (Auto) | `vscode.lm` model ID for Parallel Workers. |
| `agentFleet.maxWorkers` | `4` | Upper bound (`1..8`) on parallel workers the Planner may allocate for a task. |
| `agentFleet.maxIterations` | `3` | Maximum automated refinement rounds per execution run (`1..10`). |
| `agentFleet.maxWorkerToolRounds` | `35` | Maximum tool-calling rounds allowed per Worker agent execution (`10..100`). |
| `agentFleet.evaluator.reviewOnPass` | `true` | Run High-Capability Evaluator diff review even when tests pass. |
| `agentFleet.testCommand` | `""` (Auto) | Override project verification command; leave blank for project-based detection. |
| `agentFleet.testTimeoutSeconds` | `60` | Timeout in seconds for worker and Merge Gate test commands. |
| `agentFleet.autoMerge` | `false` | Automatically merge Evaluator-approved changes when working tree is clean. |
