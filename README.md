# Autonomous Hybrid Agent Fleet

![Agent Fleet — Hybrid Local + Cloud Coding Agents](assets/social-preview.jpg)

A local-first, hybrid multi-agent coding system built with **Google ADK**, **LiteLLM Proxy**, **MLX**, and isolated **Git worktrees**.

A cloud architect plans non-overlapping implementation and test tasks, two local coding workers execute in parallel inside separate Git worktrees, a deterministic (zero-LLM-token) merge-and-test gate merges and runs `pytest`, and a cloud diagnostician intervenes only when integration fails.

---

## Architecture & How It Works

> For the offline prompt-optimization loop, see the [Train / Validation Hill-Climbing Flowchart](#run-train--validation-hill-climbing-optimization) below, and [SEQUENCE.md](SEQUENCE.md) for the full step-by-step sequence diagrams.

```mermaid
flowchart TD
    User["User Prompt"] --> Planner["orchestrator_planner (Cloud LLM)"]
    Planner -->|"execution_plan"| LoopStart["self_improvement_loop (LoopAgent, max N iters)"]

    subgraph Loop["Refinement Loop"]
        LoopStart --> Parallel["local_coding_fleet (ParallelAgent)"]
        Parallel --> WorkerA["worker_a (Local MLX)\nbranch: agent/worker-a\nworktree: worktrees/worker-a"]
        Parallel --> WorkerB["worker_b (Local MLX)\nbranch: agent/worker-b\nworktree: worktrees/worker-b"]
        WorkerA --> Gate["git_merge_gate (Deterministic BaseAgent)"]
        WorkerB --> Gate
        Gate -->|"Green build:\nff-merge base branch,\nsync worktrees, escalate=True"| Done["Merged to Base Branch"]
        Gate -->|"Merge conflict or\ntest failure/timeout"| Diag["orchestrator_diagnostician (Cloud LLM)"]
        Diag -->|"review_feedback"| Parallel
    end

    Loop -->|"After loop cleanup"| Cleanup["post_loop_cleanup_callback\n(restore base branch, remove staging)"]
```

### Execution Flow

1. **Planning (`orchestrator_planner`)**
   - Uses the cloud `orchestrator` model (`gemini/gemini-4-carbon` via LiteLLM) to split the user's request into two non-overlapping subtasks:
     - **Task A**: implementation files (`worker_a`)
     - **Task B**: `pytest` test files (`worker_b`)
   - Saves the specification into session state under `execution_plan`.

2. **Loop State Reset (`reset_loop_state_callback`)**
   - Runs before `self_improvement_loop` starts, resetting `loop_iteration`, `merge_succeeded`, `raw_failure_log`, and `review_feedback` so multi-turn sessions (such as `adk web`) never leak stale state.

3. **Parallel Coding (`local_coding_fleet`)**
   - Runs `worker_a` and `worker_b` concurrently via `ParallelAgent`.
   - Both workers use the local `coder-local` model (`Qwen2.5-Coder-7B-Instruct-4bit` via MLX, serialized with `max_parallel_requests: 1` in LiteLLM and backed by `coder-cloud-fallback`).
   - Each worker is locked to its own Git worktree (`worktrees/worker-a` and `worktrees/worker-b`) and commits to its own branch (`agent/worker-a` and `agent/worker-b`).

4. **Deterministic Merge & Test Gate (`git_merge_gate`)**
   - Uses **zero LLM tokens** and runs blocking Git/test subprocesses off the event loop via `asyncio.to_thread`.
   - Auto-detects the repository's base branch (`main`, `master`, or current `HEAD`, unless overridden via `--base-branch` or `FLEET_BASE_BRANCH`).
   - Creates a fresh `agent/integration-staging` branch from the base branch and merges both worker branches (`--no-ff`).
   - Runs the integration test command (`pytest` by default).
   - **On success**: fast-forwards the base branch, deletes `agent/integration-staging`, syncs both worker worktrees with the updated base branch, and emits `EventActions(escalate=True, state_delta=...)` to exit the loop.
   - **On failure** (merge conflict, non-zero test exit, or timeout): aborts any conflict, restores the base branch, deletes `agent/integration-staging`, and records the error details in `raw_failure_log`.

5. **Conditional Diagnosis (`orchestrator_diagnostician`)**
   - Runs **only** when `merge_succeeded` is `False` (guarded by `skip_diagnostician_if_merged`).
   - Reads `raw_failure_log` and writes targeted, file-specific fix instructions to `review_feedback` for the next loop iteration.

6. **Post-Loop Cleanup (`post_loop_cleanup_callback`)**
   - Ensures `workspace/` is checked out on the base branch and `agent/integration-staging` is removed.
   - If `max_iterations` is exhausted without a green build, outputs a halt summary with the last failure log while leaving the base branch untouched.

---

## Project Structure

```text
agent-fleet/
├── fleet.py                    # CLI entrypoint & lazy `root_agent` export
├── eval_cli.py                 # CLI for running benchmark evals & hill-climbing prompt optimization
├── litellm_config.yaml         # LiteLLM proxy model routing, serialization & fallback config
├── pyproject.toml              # Project metadata and Python >=3.10 dependencies
├── README.md                   # This documentation
├── SEQUENCE.md                 # Full Mermaid sequence diagrams & state lifecycle
├── .vscode/
│   └── settings.json           # Points editor Python interpreter to .venv
├── agent_fleet/
│   ├── __init__.py             # Package exports (`FleetConfig`, `load_config`, lazy `build_fleet` / `root_agent`)
│   ├── config.py               # `FleetConfig` dataclass, `FLEET_*` env var loading, LiteLLM env defaults
│   ├── git_utils.py            # Checked Git runner (`GitError`), base-branch detection, staging cleanup
│   ├── tools.py                # Worktree-sandboxed tools for worker agents + path traversal guard
│   ├── callbacks.py            # ADK lifecycle callbacks (state reset, skip diagnostician, post-loop cleanup)
│   ├── plugins.py              # ADK `TraceCapturePlugin` logging live runs to `eval_runs/traces/`
│   ├── merge_gate.py           # `GitMergeGateAgent` deterministic merge, test & promotion ADK node
│   ├── agents.py               # Builders for planner, workers, diagnostician, and `build_fleet()`
│   ├── prompts/                # ADK-style dedicated prompt & description modules per agent
│   │   ├── __init__.py         # Re-exports all prompts, `PromptBundle`, and builders
│   │   ├── bundle.py           # `PromptBundle` validation, loading, and writing winning prompts to disk
│   │   ├── planner.py          # Lead Architect (`orchestrator_planner`) prompt & description
│   │   ├── worker_a.py         # Worker A (implementation) prompt template & description
│   │   ├── worker_b.py         # Worker B (pytest tests) prompt template & description
│   │   ├── diagnostician.py    # Cloud Diagnostician prompt (reads plan, worker reports, round history & logs)
│   │   └── optimizer.py        # Meta-optimizer prompt for hill-climbing prompt evolution
│   └── evals/                  # Benchmark eval suite & hill-climbing optimizer
│       ├── __init__.py         # Public eval & hill-climb exports
│       ├── models.py           # Dataclasses for cases, round telemetry, proposals & reports
│       ├── dataset.py          # 4 built-in benchmark tasks with hidden golden pytest suites
│       ├── scoring.py          # Isolated temp Git repos, hidden golden pytest runner & composite scoring
│       ├── runner.py           # Executes `build_fleet(..., prompts=bundle)` and captures full round outputs
│       ├── optimizer.py        # `LiteLlmPromptImprover` proposing prompt edits from round outputs
│       └── hill_climb.py       # Greedy hill-climbing loop with placeholder guards, tie-breaking & persistence
├── tests/
│   ├── test_agent_fleet.py           # Unit & Git-worktree integration tests for the core fleet
│   └── test_evals_and_hill_climb.py  # Tests for PromptBundle, scoring, golden tests, round history & hill climb
├── workspace/                  # Main Git repository where green builds are promoted
└── worktrees/
    ├── worker-a/               # Isolated Git worktree on branch `agent/worker-a`
    └── worker-b/               # Isolated Git worktree on branch `agent/worker-b`
```

### What Each Module Does

| File | Responsibility |
| --- | --- |
| `fleet.py` | Parses CLI arguments, runs the ADK `Runner` with `InMemorySessionService`, extracts all text parts from streamed ADK events, and lazily exposes `root_agent` for `adk web`. |
| `agent_fleet/config.py` | Centralizes paths, branch names, model names, proxy URL/key, timeouts, and iteration limits in `FleetConfig`. Applies `OPENAI_API_BASE` / `OPENAI_API_KEY` via `os.environ.setdefault` so explicit user env vars are never overwritten. |
| `agent_fleet/git_utils.py` | Wraps `git` commands with timeout and exit-code handling (`GitError`), detects whether the repo uses `main` or `master`, checks branch existence, aborts failed merges safely, and defines cache-exclusion pathspecs. |
| `agent_fleet/tools.py` | Provides `resolve_safe_path()` and `make_worktree_tools()`, returning five tools locked to a worker's worktree: `write_file`, `read_file`, `list_files`, `run_tests`, and `commit_worktree`. |
| `agent_fleet/callbacks.py` | Defines session state key constants and ADK callbacks: `reset_loop_state_callback`, `skip_diagnostician_if_merged`, and `make_post_loop_cleanup_callback`. |
| `agent_fleet/merge_gate.py` | Implements `GitMergeGateAgent(BaseAgent)`: stages merges, runs the integration suite with timeout protection, promotes passing builds to the base branch, syncs worktrees, and publishes state updates via `EventActions(state_delta=...)`. |
| `agent_fleet/agents.py` | Wires together `orchestrator_planner`, `worker_a`, `worker_b`, `local_coding_fleet`, `git_merge_gate`, `orchestrator_diagnostician`, `self_improvement_loop`, and `autonomous_hybrid_fleet`. |
| `litellm_config.yaml` | Maps logical model aliases (`orchestrator`, `coder-local`, `coder-cloud-fallback`) to Gemini cloud models and the local MLX OpenAI-compatible server on port `8080`, with automatic fallback if local inference fails. |

---

## Setup

### 1. Create the Virtual Environment & Install Dependencies

Requires **Python 3.10+** (tested with Python 3.13) and `uv`:

```bash
uv venv .venv --python 3.13
uv pip install --python .venv/bin/python google-adk "litellm[proxy]" pytest mlx-lm
source .venv/bin/activate
```

### 2. Set Your Gemini API Key

LiteLLM uses `GEMINI_API_KEY` for `orchestrator` and `coder-cloud-fallback`:

```bash
export GEMINI_API_KEY="your-gemini-api-key"
```

### 3. Initialize `workspace/` and Worker Worktrees (First-Time Setup)

If `workspace/` and `worktrees/` are not already initialized:

```bash
mkdir -p workspace worktrees
git -C workspace init
git -C workspace commit --allow-empty -m "chore: initial commit"
git -C workspace worktree add -b agent/worker-a ../worktrees/worker-a
git -C workspace worktree add -b agent/worker-b ../worktrees/worker-b
```

Verify the worktree layout:

```bash
git -C workspace worktree list
```

---

## How to Run

Open three terminals with `.venv` activated (`source .venv/bin/activate`).

### Terminal 1 — Start the Local MLX Model Server

```bash
python -m mlx_lm.server \
  --model mlx-community/Qwen2.5-Coder-7B-Instruct-4bit \
  --host 127.0.0.1 \
  --port 8080 \
  --max-tokens 4096
```

### Terminal 2 — Start the LiteLLM Proxy

```bash
export GEMINI_API_KEY="your-gemini-api-key"
litellm --config litellm_config.yaml --host 127.0.0.1 --port 4000
```

### Terminal 3 — Run the Agent Fleet

**Default prompt** (creates `math_utils.py` + `test_math_utils.py`):

```bash
python fleet.py
```

**Custom prompt & CLI options:**

```bash
python fleet.py "Create a CLI CSV parser in csv_tool.py with tests in test_csv_tool.py" \
  --max-iterations 5 \
  --test-command "pytest -q" \
  --base-branch master
```

Available CLI flags:

| Flag | Default | Description |
| --- | --- | --- |
| `prompt` (positional) | Built-in `math_utils.py` task | Task instruction for the Lead Architect. |
| `--max-iterations` | `3` | Maximum refinement loop iterations. |
| `--test-command` | `pytest` | Integration test command run by `GitMergeGateAgent`. |
| `--base-branch` | Auto-detected (`main` / `master`) | Target Git base branch for merging and promotion. |
| `--session-id` | Random `run_<hex>` | Optional ADK session ID. |

**Or run with ADK Web UI:**

```bash
adk web
```

---

## Configuration (Environment Variables)

All defaults in `agent_fleet/config.py` can be overridden via environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `FLEET_API_BASE` | `http://127.0.0.1:4000/v1` | LiteLLM proxy base URL (also respects `OPENAI_API_BASE`). |
| `FLEET_API_KEY` | `sk-local-fleet-key` | LiteLLM proxy master key (also respects `OPENAI_API_KEY`). |
| `FLEET_ORCHESTRATOR_MODEL` | `openai/orchestrator` | Model alias for planner and diagnostician. |
| `FLEET_WORKER_MODEL` | `openai/coder-local` | Model alias for local coding workers. |
| `FLEET_MAIN_REPO` | `./workspace` | Path to the main Git repository. |
| `FLEET_WORKTREE_A` | `./worktrees/worker-a` | Path to Worker A's Git worktree. |
| `FLEET_WORKTREE_B` | `./worktrees/worker-b` | Path to Worker B's Git worktree. |
| `FLEET_BASE_BRANCH` | Auto-detected | Base branch name (e.g. `main` or `master`). |
| `FLEET_STAGING_BRANCH` | `agent/integration-staging` | Ephemeral integration staging branch name. |
| `FLEET_WORKER_A_BRANCH` | `agent/worker-a` | Worker A's Git branch. |
| `FLEET_WORKER_B_BRANCH` | `agent/worker-b` | Worker B's Git branch. |
| `FLEET_TEST_COMMAND` | `pytest` | Command run by the merge gate. |
| `FLEET_WORKER_TEST_TIMEOUT` | `30` | Timeout (seconds) for worker `run_tests` calls. |
| `FLEET_GATE_TEST_TIMEOUT` | `60` | Timeout (seconds) for merge gate test runs. |
| `FLEET_MAX_ITERATIONS` | `3` | Maximum loop iterations before halting. |

---

## Safety & Isolation Guarantees

- **Strict worktree sandboxing**: `resolve_safe_path()` resolves symlinks and checks `target.relative_to(root)`, blocking `..` escapes, sibling-prefix bypasses, absolute paths, and `.git` modifications.
- **No cache merge conflicts**: Subprocesses run with `PYTHONDONTWRITEBYTECODE=1`, and `commit_worktree` excludes `__pycache__`, `*.pyc`, `*.pyo`, and `.pytest_cache`.
- **Timeout resilience**: Infinite loops or stalled test commands return structured failure/timeout diagnostics to the diagnostician instead of crashing the fleet.
- **Atomic base branch**: The base branch is only fast-forwarded after both worker branches merge cleanly and the full test suite passes.

---

## Running Evals & Hill-Climbing Optimization

The `agent_fleet/evals/` package runs the fleet against isolated temporary Git repos + worktrees (leaving `./workspace` untouched) and grades each case using a composite score in `[0.0, 1.0]`:
- **30%** Clean merge & worker test promotion
- **10%** Required files created on the base branch
- **45%** Hidden **golden `pytest` suite** pass rate (prevents Worker B from gaming weak tests)
- **15%** Convergence efficiency (fewer loop iterations scores higher)

### Run Benchmark Evals Once

```bash
# Run all 6 built-in eval cases (4 train + 2 held-out validation)
.venv/bin/python eval_cli.py eval

# Run only the held-out validation split, or specific cases
.venv/bin/python eval_cli.py eval --split val
.venv/bin/python eval_cli.py eval --cases math_utils,lru_cache --output eval_runs/baseline.json
```

### Run Train / Validation Hill-Climbing Optimization

By default, `climb` separates the dataset into a **train split** (`math_utils`, `text_utils`, `lru_cache`, `intervals`) and a **held-out validation split** (`rate_limiter`, `graph_topo`):
- The optimizer LLM **only sees training round outputs** to propose generalizable prompt edits (zero validation leakage).
- Candidate prompts are **accepted or rejected strictly on the held-out validation score** so prompts that overfit training tasks are automatically rolled back.

```mermaid
flowchart TD
    Base["Round 0: Evaluate Current Prompts\n(Train + Held-Out Validation)"] --> Loop{"Rounds 1..N\n(Stop at target_score or patience)"}
    Loop --> Propose["LiteLlmPromptImprover\n(Sees Train Outputs Only)"]
    Propose --> Validate{"Validate ADK\nPlaceholders?"}
    Validate -->|"Invalid"| Reject["Reject & Log Round"]
    Validate -->|"Valid"| Eval["Evaluate Candidate in Temp Git Repos\n(Train + Validation + Golden pytest)"]
    Eval --> Gate{"Validation Score\nImproved?"}
    Gate -->|"Yes (or tie w/ fewer iters)"| Accept["Accept as best_prompts\nSave best_prompts.json"]
    Gate -->|"No / Overfit"| Reject
    Accept --> Loop
    Reject --> Loop
    Loop -->|"Done + --apply-best"| Persist["Write Winning Prompts\nto agent_fleet/prompts/*.py"]
```

*(See [SEQUENCE.md](SEQUENCE.md#3-train--validation-hill-climbing-sequence-agent_fleetevalshill_climbpy) for the full step-by-step hill-climbing sequence diagram.)*

```bash
# Run up to 5 rounds with train/val gating and write winning prompts back into agent_fleet/prompts/*.py
.venv/bin/python eval_cli.py climb --rounds 5 --patience 2 --target-score 0.99 --apply-best
```

Artifacts for every round (`round_00.json`, `round_01.json`, ..., `best_prompts.json`, `summary.json`) are saved under `eval_runs/<run_id>/`.

### Inspect Live Captured Traces (Online -> Offline Flywheel)

Every live `python fleet.py` run automatically logs a structured trace JSON file to `eval_runs/traces/` via `TraceCapturePlugin` (disable with `--no-trace` or `FLEET_CAPTURE_TRACES=0`). Review recent failures to turn real-world bugs into new eval cases:

```bash
.venv/bin/python eval_cli.py traces --failed-only
```

---

## Running Tests

Run the unit and Git-worktree integration test suite:

```bash
.venv/bin/pytest -v
```
