# Agent Fleet — Full Sequence Diagram

This document illustrates the complete runtime sequence of the autonomous hybrid agent fleet, from user prompt through planning, parallel local coding in Git worktrees, deterministic merging and testing, conditional cloud diagnosis, and post-loop cleanup.

---
## 1. End-to-End Fleet Execution Sequence

```mermaid
sequenceDiagram
    autonumber
    actor User as User / CLI (fleet.py or adk web)
    participant ADK as ADK Runner & Session State
    participant Planner as orchestrator_planner
    participant Proxy as LiteLLM Proxy (:4000)
    participant Cloud as Gemini Cloud Models
    participant MLX as Local MLX Server (:8080)
    participant WorkerA as worker_a (worktrees/worker-a)
    participant WorkerB as worker_b (worktrees/worker-b)
    participant Gate as git_merge_gate (BaseAgent)
    participant Diag as orchestrator_diagnostician

    %% Startup
    User->>ADK: Submit prompt (run_fleet / adk web)
    ADK->>ADK: Load FleetConfig & create session

    %% Phase 1: Planning
    Note over ADK,Cloud: Phase 1 — Architecture & Task Splitting (Cloud LLM)
    ADK->>Planner: Invoke with user prompt
    Planner->>Proxy: POST /v1/chat/completions (model: orchestrator)
    Proxy->>Cloud: Forward to gemini/gemini-4-carbon
    Cloud-->>Proxy: Non-overlapping Task A & Task B spec
    Proxy-->>Planner: Plan response
    Planner-->>ADK: Store state["execution_plan"]

    %% Phase 2: Refinement Loop
    Note over ADK,Diag: Phase 2 — self_improvement_loop (LoopAgent, max_iterations=3)
    ADK->>ADK: before_agent_callback: reset_loop_state_callback()
    Note right of ADK: Resets loop_iteration=0, merge_succeeded=False,<br/>raw_failure_log="", review_feedback=""

    loop Up to max_iterations (exits early on escalate=True)
        %% Parallel Workers
        Note over ADK,WorkerB: ParallelAgent: local_coding_fleet
        par Worker A (Implementation on agent/worker-a)
            ADK->>WorkerA: Prompt with {execution_plan} + {review_feedback?}
            WorkerA->>Proxy: Chat completion (model: coder-local)
            alt Local MLX available (serialized: max_parallel_requests=1)
                Proxy->>MLX: Forward to Qwen2.5-Coder-7B-Instruct-4bit
                MLX-->>Proxy: Tool calls / response
            else Local MLX fails or times out
                Proxy->>Cloud: Fallback to coder-cloud-fallback (gemini-4-hydrogen)
                Cloud-->>Proxy: Tool calls / response
            end
            Proxy-->>WorkerA: Assistant tool calls
            WorkerA->>WorkerA: list_files / read_file / write_file (sandboxed)
            WorkerA->>WorkerA: run_tests (syntax check, PYTHONDONTWRITEBYTECODE=1)
            WorkerA->>WorkerA: commit_worktree (excludes __pycache__ & .pytest_cache)
            WorkerA-->>ADK: Store state["worker_a_report"]
        and Worker B (Tests on agent/worker-b)
            ADK->>WorkerB: Prompt with {execution_plan} + {review_feedback?}
            WorkerB->>Proxy: Chat completion (model: coder-local)
            alt Local MLX available (queued behind Worker A)
                Proxy->>MLX: Forward to Qwen2.5-Coder-7B-Instruct-4bit
                MLX-->>Proxy: Tool calls / response
            else Local MLX fails or times out
                Proxy->>Cloud: Fallback to coder-cloud-fallback (gemini-4-hydrogen)
                Cloud-->>Proxy: Tool calls / response
            end
            Proxy-->>WorkerB: Assistant tool calls
            WorkerB->>WorkerB: list_files / read_file / write_file (sandboxed)
            WorkerB->>WorkerB: commit_worktree (excludes __pycache__ & .pytest_cache)
            WorkerB-->>ADK: Store state["worker_b_report"]
        end

        %% Deterministic Merge & Test Gate
        Note over ADK,Gate: Zero-LLM-Token Integration Gate (offloaded via asyncio.to_thread)
        ADK->>Gate: _run_async_impl(ctx)
        Gate->>Gate: Merge worker-a & worker-b into staging + run pytest

        alt Green build (clean merges + tests pass + ff-merge promoted)
            Gate-->>ADK: Event(actions=EventActions(escalate=True, state_delta={merge_succeeded: True, ...}))
            Note over ADK: LoopAgent catches escalate=True and breaks out immediately
        else Merge conflict, test failure, or timeout
            Gate-->>ADK: Event(actions=EventActions(escalate=False, state_delta={merge_succeeded: False, raw_failure_log: ...}))

            %% Cloud Diagnostician
            ADK->>Diag: Invoke diagnostician
            Diag->>Diag: before_agent_callback: skip_diagnostician_if_merged()
            Note right of Diag: merge_succeeded is False -> proceed with diagnosis
            Diag->>Proxy: Chat completion with {raw_failure_log?} (model: orchestrator)
            Proxy->>Cloud: Forward to gemini/gemini-4-carbon
            Cloud-->>Proxy: File-specific fix instructions for Worker A & Worker B
            Proxy-->>Diag: Fix instructions
            Diag-->>ADK: Store state["review_feedback"]
            Note over ADK: Loop repeats with review_feedback injected into both workers
        end
    end

    %% Phase 3: Post-Loop Cleanup
    Note over ADK,User: Phase 3 — Post-Loop Cleanup & Output
    ADK->>ADK: after_agent_callback: post_loop_cleanup_callback()
    ADK->>ADK: Ensure workspace/ is on base branch & staging branch is deleted
    alt merge_succeeded is True
        ADK-->>User: Stream final [Gate] auto-merged event
    else max_iterations exhausted without clean merge
        ADK-->>User: Emit halt report with last raw_failure_log (base branch untouched)
    end
```

---

## 2. Detailed `GitMergeGateAgent` Sequence (`agent_fleet/merge_gate.py`)

This diagram zooms into what happens inside `GitMergeGateAgent._run_async_impl` and `_execute_gate` during each loop iteration.

```mermaid
sequenceDiagram
    autonumber
    participant ADK as ADK LoopAgent
    participant Gate as GitMergeGateAgent
    participant Thread as Worker Thread (asyncio.to_thread)
    participant Repo as workspace/ (Main Git Repo)
    participant Pytest as Test Runner (pytest)
    participant WTs as worktrees/worker-a & worker-b

    ADK->>Gate: _run_async_impl(ctx)
    Gate->>Gate: iteration = state.get("loop_iteration", 0) + 1
    Gate->>Thread: await asyncio.to_thread(_execute_gate, iteration)

    %% Step 1: Staging setup
    Thread->>Repo: detect_default_branch() -> target_base (main or master)
    Thread->>Repo: Abort any merge, checkout target_base, delete old staging
    Thread->>Repo: git checkout -b agent/integration-staging

    %% Step 2: Merge worker branches
    loop For each branch in (agent/worker-a, agent/worker-b)
        Thread->>Repo: git merge --no-ff <branch>
        alt Conflict (returncode != 0)
            Thread->>Repo: git diff (capture last 2000 chars)
            Thread->>Repo: git merge --abort && checkout target_base && branch -D staging
            Thread-->>Gate: GateResult(succeeded=False, failure_log=conflict_diff)
        end
    end

    %% Step 3: Unified test suite
    alt Both branches merged cleanly
        Thread->>Pytest: subprocess.run(test_command, cwd=workspace, timeout=60s, PYTHONDONTWRITEBYTECODE=1)
        alt Tests pass (returncode == 0)
            %% Step 4: Promote & Sync
            Thread->>Repo: git checkout target_base
            Thread->>Repo: git merge --ff-only agent/integration-staging
            Thread->>Repo: git branch -D agent/integration-staging
            loop For each worktree in (worker-a, worker-b)
                Thread->>WTs: git merge target_base
                Note right of WTs: Non-zero exit logged as warning<br/>without failing green build
            end
            Thread-->>Gate: GateResult(succeeded=True, summary="Auto-merged...")
        else TimeoutExpired, OSError, or returncode != 0
            Thread->>Repo: git checkout target_base && git branch -D agent/integration-staging
            Thread-->>Gate: GateResult(succeeded=False, failure_log=stdout/stderr/timeout)
        end
    end

    Gate-->>ADK: yield Event(actions=EventActions(escalate=result.succeeded, state_delta={loop_iteration, merge_succeeded, raw_failure_log}))
```

---

## 3. Train / Validation Hill-Climbing Sequence (`agent_fleet/evals/hill_climb.py`)

This diagram shows the offline prompt-optimization loop (`python eval_cli.py climb`): the optimizer reflects only on **training** eval traces while acceptance is gated on the **held-out validation** split to prevent overfitting.

```mermaid
sequenceDiagram
    autonumber
    actor CLI as User (eval_cli.py climb)
    participant HC as Hill Climber (hill_climb.py)
    participant Prompts as PromptBundle and prompt files
    participant Runner as Eval Runner (Temp Git + pytest)
    participant Improver as LiteLlmPromptImprover (Cloud LLM)
    participant Disk as Artifacts (eval_runs)

    CLI->>HC: run_hill_climbing(train_cases, val_cases, rounds, patience, apply_best)
    HC->>Prompts: load_current_prompts() and validate_prompt_bundle()
    Prompts-->>HC: best_prompts (Round 0 baseline)

    Note over HC,Runner: Round 0 - Baseline Evaluation
    HC->>Runner: run_eval_suite(train_cases, best_prompts)
    Runner-->>HC: best_train_eval (plans, reports, failures, golden pytest scores)
    HC->>Runner: run_eval_suite(val_cases, best_prompts)
    Runner-->>HC: best_val_eval (baseline gating score)
    HC->>Disk: Save round_00.json and best_prompts.json

    loop Rounds 1..N (stops early at target_score or patience limit)
        Note over HC,Improver: Propose Improvement (Train Traces ONLY - Zero Val Leakage)
        HC->>Improver: propose_improvement(best_prompts, best_train_eval, scalar history)
        Improver-->>HC: PromptProposal(target_agents, hypothesis, updated_prompts)

        HC->>Prompts: candidate = best_prompts.with_updates(updated_prompts)
        HC->>Prompts: validate_prompt_bundle(candidate)

        alt Invalid placeholders or no effective change
            HC->>Disk: Save round_XX.json (REJECTED - validation failed, no eval run)
        else Valid candidate PromptBundle
            Note over HC,Runner: Evaluate Candidate in Isolated Temp Git Repos
            HC->>Runner: run_eval_suite(train_cases, candidate)
            Runner-->>HC: cand_train_eval (train_score)
            HC->>Runner: run_eval_suite(val_cases, candidate)
            Runner-->>HC: cand_val_eval (val_score, avg_iterations)

            alt Validation score improves (or ties with fewer iterations)
                HC->>HC: ACCEPT candidate as best_prompts, reset no_improve_streak
                HC->>Disk: Save round_XX.json (ACCEPTED) and update best_prompts.json
            else Validation score regresses or overfits train
                HC->>HC: REJECT candidate, keep best_prompts, increment no_improve_streak
                HC->>Disk: Save round_XX.json (REJECTED with Overfit/Delta reason)
            end
        end
    end

    alt apply_best is enabled and best_val_score exceeds baseline_val_score
        HC->>Prompts: write_prompts_to_files(best_prompts)
        Note right of Prompts: Writes planner.py, worker_a.py, worker_b.py, diagnostician.py
    end

    HC->>Disk: Save summary.json
    HC-->>CLI: HillClimbReport (baseline to best score, rounds, artifact_dir)
```

---

## 4. Session State Lifecycle

| State Key | Written By | Read By | Reset When |
| --- | --- | --- | --- |
| `execution_plan` | `orchestrator_planner` (`output_key`) | `worker_a`, `worker_b`, `orchestrator_diagnostician` | Overwritten on each new user prompt |
| `loop_iteration` | `reset_loop_state_callback` (`0`), `git_merge_gate` (`state_delta`) | `git_merge_gate`, `TraceCapturePlugin` | Start of `self_improvement_loop` |
| `merge_succeeded` | `reset_loop_state_callback` (`False`), `git_merge_gate` (`state_delta`) | `skip_diagnostician_if_merged`, `post_loop_cleanup_callback`, `TraceCapturePlugin` | Start of `self_improvement_loop` |
| `raw_failure_log` | `reset_loop_state_callback` (`""`), `git_merge_gate` (`state_delta`) | `orchestrator_diagnostician`, `post_loop_cleanup_callback`, `TraceCapturePlugin` | Start of `self_improvement_loop` |
| `round_history` | `reset_loop_state_callback` (`""`), `git_merge_gate` (`state_delta`) | `orchestrator_diagnostician`, `TraceCapturePlugin` | Start of `self_improvement_loop` |
| `review_feedback` | `reset_loop_state_callback` (`""`), `orchestrator_diagnostician` (`output_key`) | `worker_a`, `worker_b`, `TraceCapturePlugin` | Start of `self_improvement_loop` |
| `worker_a_report` | `worker_a` (`output_key`) | `orchestrator_diagnostician`, `TraceCapturePlugin`, event stream | Overwritten each iteration |
| `worker_b_report` | `worker_b` (`output_key`) | `orchestrator_diagnostician`, `TraceCapturePlugin`, event stream | Overwritten each iteration |
