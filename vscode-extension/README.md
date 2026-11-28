# Agent Fleet — VS Code Extension

A pure TypeScript VS Code extension that orchestrates a **tiered multi-agent coding fleet** using VS Code's native Language Model API (`vscode.lm`) and isolated Git worktrees:

- **High-Capability Planner (`vscode.lm`)**: Inspects the workspace with read-only tools and partitions tasks into `1..N` strictly disjoint subtasks with explicit file ownership (`ownedPaths`).
- **Lower-Capability Parallel Workers (`vscode.lm`)**: Execute concurrently in isolated ephemeral Git worktrees (stored outside your repo under VS Code global storage) with strict path-escape and file-ownership guards.
- **Deterministic Merge & Test Gate (0 LLM Tokens)**: Merges worker branches into an ephemeral staging worktree (`agent/fleet-staging-<runId>`) and runs your project's test suite (`pytest`, `npm test`, `cargo test`, `go test`, or custom override) without touching your active editor or working tree.
- **Always-On High-Capability Evaluator (`vscode.lm`)**:
  - On **failure**: diagnoses merge conflicts, test failures, or timeouts and sends targeted fix instructions only to the affected worker(s).
  - On **pass**: reviews the unified staged `git diff` and test quality against acceptance criteria before approving (configurable via `agentFleet.evaluator.reviewOnPass`).
- **Safe Native Diff Review**: Inspect every staged file side-by-side via `vscode.diff` and choose **Merge to Current Branch**, **Apply to Working Tree (uncommitted)**, or **Discard**.

---

## Development & Running Locally

```bash
cd vscode-extension
npm install
npm run typecheck
npm run build
npm test
```

Press **F5** in VS Code with `vscode-extension/` open to launch an Extension Development Host.

## Usage in VS Code

- **Language Model Tools (Chat / Copilot Agent)**: In VS Code Chat, reference `#fleetRun <your task>`, `#fleetPlan <your task>`, `#fleetReview`, or `#fleetModels` (or let the chat agent invoke the `agentFleet_*` tools automatically alongside `#file` / `#selection` context attachments).
- **Sidebar Panel**: Open **Agent Fleet** in the Activity Bar to:
  - Select your **Planner (High)**, **Evaluator (High)**, and **Workers (Low)** models directly from `vscode.lm`.
  - Watch the live pipeline graph, parallel worker lanes, and **Low-Tier Token Offload** meter.
  - Click staged files for native `vscode.diff` review and **Merge**, **Apply to Working Tree**, or **Discard**.
