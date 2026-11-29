# Agent Fleet — VS Code Extension

A pure TypeScript VS Code extension that orchestrates a **tiered multi-agent coding fleet** using VS Code's native Language Model API (`vscode.lm`) and isolated Git worktrees:

- **Multi-Session Pipeline Management**: Create, switch, rename, and delete independent sessions persisted in VS Code extension metadata (`workspaceState`), each maintaining its own task history, telemetry, artifacts, and isolated Git staging worktree across VS Code restarts.
- **Dynamic Task-Based Worker Allocation (`1..N`), Plan Versioning & Editable `plan.md`**: The High-Capability Planner inspects your repository and allocates `1..maxWorkers` specialized workers tailored to the task's real boundaries (with task-specific IDs, roles, contracts, and strictly disjoint `ownedPaths`), persisting versioned plan snapshots (`plan-v1.md`, `plan-v2.md`, ..., `plan-history.md`) across iterations alongside the live `plan.md`. Browse, diff, restore, or edit plans inline or directly in VS Code.
- **Lower-Capability Parallel Workers (`vscode.lm`)**: Execute concurrently in isolated ephemeral Git worktrees (stored outside your repo under VS Code global storage) with strict path-escape and file-ownership guards.
- **Project-Aware Deterministic Merge & Test Gate (0 LLM Tokens)**: Merges worker branches into the session's staging worktree and runs your project's actual verification command (auto-detected across workspace root and monorepo subdirectories for Node/`npm`/`pnpm`/`yarn`/`bun`, Vitest/Jest/Mocha/`tsc`, Rust, Go, JVM Maven/Gradle, `.NET`, Python, Ruby, PHP, Elixir, Swift, Dart/Flutter, `Makefile`, or skipped cleanly when no test runner applies).
- **Always-On High-Capability Evaluator (`vscode.lm`) & Per-Session `eval-report.md`**:
  - On **failure**: diagnoses test failures, contract mismatches, or per-worker gaps, records structured evaluation reports (`eval-report.md`), and routes the evaluation output back to the High-Capability Planner to create **Plan Version N** (`plan-vN.md`) and dispatch only the worker(s) required (locking unchanged approved workers, revising failed workers, or re-allocating `1..N` workers).
  - On **pass**: reviews per-worker diffs and test quality against acceptance criteria before approving (configurable via `agentFleet.evaluator.reviewOnPass`).
- **Post-Evaluation Iteration (Passing & Failing Scenarios)**: After any evaluation (approved or halted), re-run planning with new guidance, manually edit `plan.md` and re-execute without spending Planner tokens, or run targeted refinement rounds on top of the session's staged changes.
- **Per-Session File Changes & Granular Discard**: Inspect all changed files per session via native side-by-side `vscode.diff`, discard individual files (`✕`) or entire session worktrees, promote staged changes to a local Git branch, apply uncommitted to your working tree, or merge cleanly into your base branch.

---

## Development & Packaging

```bash
cd vscode-extension
npm install
npm run typecheck
npm run build
npm test
npm run package
```

Press **F5** in VS Code with `vscode-extension/` open to launch an Extension Development Host.
