"""Evaluation runner that executes the ADK fleet on isolated temp repos."""

from __future__ import annotations

import sys
import tempfile
import time
import uuid
from dataclasses import replace
from pathlib import Path
from typing import List, Optional, Sequence

from agent_fleet.callbacks import (
    STATE_LOOP_ITERATION,
    STATE_MERGE_SUCCEEDED,
    STATE_RAW_FAILURE_LOG,
    STATE_REVIEW_FEEDBACK,
    STATE_ROUND_HISTORY,
)
from agent_fleet.config import FleetConfig, load_config
from agent_fleet.prompts.bundle import PromptBundle, load_current_prompts

from .models import EvalCase, EvalCaseResult, EvalSuiteResult
from .scoring import run_golden_tests, score_case, setup_isolated_eval_repo


async def run_eval_case(
    case: EvalCase,
    *,
    prompts: PromptBundle,
    base_config: Optional[FleetConfig] = None,
    golden_timeout: int = 30,
) -> EvalCaseResult:
    """Runs one EvalCase against an isolated temporary Git repository and scores it."""
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from agent_fleet.agents import build_fleet

    cfg = base_config or load_config()
    start_time = time.monotonic()

    with tempfile.TemporaryDirectory(prefix=f"fleet_eval_{case.name}_") as tmp_dir:
        tmp_root = Path(tmp_dir).resolve()
        repo, wt_a, wt_b = setup_isolated_eval_repo(
            tmp_root,
            base_branch="main",
            worker_a_branch=cfg.worker_a_branch,
            worker_b_branch=cfg.worker_b_branch,
        )

        # Prefer invoking pytest via the active Python interpreter so venv deps match
        test_cmd = cfg.test_command
        if test_cmd.strip() == "pytest":
            test_cmd = f'"{sys.executable}" -m pytest'

        eval_cfg = replace(
            cfg,
            base_dir=tmp_root,
            main_repo=repo,
            worktree_a=wt_a,
            worktree_b=wt_b,
            base_branch="main",
            test_command=test_cmd,
        )

        session_id = f"eval_{case.name}_{uuid.uuid4().hex[:8]}"
        session_service = InMemorySessionService()
        await session_service.create_session(
            app_name=eval_cfg.app_name,
            user_id=eval_cfg.default_user_id,
            session_id=session_id,
        )

        error_msg = ""
        try:
            agent = build_fleet(eval_cfg, prompts=prompts)
            runner = Runner(
                agent=agent,
                app_name=eval_cfg.app_name,
                session_service=session_service,
            )
            content = types.Content(role="user", parts=[types.Part(text=case.prompt)])
            async for _event in runner.run_async(
                user_id=eval_cfg.default_user_id,
                session_id=session_id,
                new_message=content,
            ):
                pass
        except Exception as exc:
            error_msg = f"{type(exc).__name__}: {exc}"

        session = await session_service.get_session(
            app_name=eval_cfg.app_name,
            user_id=eval_cfg.default_user_id,
            session_id=session_id,
        )
        state = session.state if session is not None else {}

        merge_succeeded = bool(state.get(STATE_MERGE_SUCCEEDED, False))
        iterations_used = int(state.get(STATE_LOOP_ITERATION, 0))

        present = [f for f in case.expected_files if (repo / f).is_file()]
        missing = [f for f in case.expected_files if f not in present]

        if merge_succeeded:
            golden_passed, golden_total, golden_rc, golden_out = run_golden_tests(
                repo, case.golden_tests, timeout=golden_timeout
            )
        else:
            golden_passed, golden_total, golden_rc, golden_out = (
                0,
                1,
                -1,
                "Skipped golden tests because merge_succeeded=False.",
            )

        case_score = score_case(
            merge_succeeded=merge_succeeded,
            expected_files_present=len(present),
            expected_files_total=len(case.expected_files),
            golden_passed=golden_passed,
            golden_total=golden_total,
            golden_returncode=golden_rc,
            iterations_used=iterations_used,
            max_iterations=eval_cfg.max_iterations,
        )

        return EvalCaseResult(
            case_name=case.name,
            score=case_score,
            merge_succeeded=merge_succeeded,
            iterations_used=iterations_used,
            max_iterations=eval_cfg.max_iterations,
            expected_files_present=present,
            expected_files_missing=missing,
            golden_passed=golden_passed,
            golden_total=golden_total,
            golden_returncode=golden_rc,
            golden_output=golden_out,
            duration_seconds=round(time.monotonic() - start_time, 2),
            execution_plan=str(state.get("execution_plan", "")),
            worker_a_report=str(state.get("worker_a_report", "")),
            worker_b_report=str(state.get("worker_b_report", "")),
            raw_failure_log=str(state.get(STATE_RAW_FAILURE_LOG, "")),
            review_feedback=str(state.get(STATE_REVIEW_FEEDBACK, "")),
            round_history=str(state.get(STATE_ROUND_HISTORY, "")),
            error=error_msg,
        )


def aggregate_suite_results(case_results: Sequence[EvalCaseResult]) -> EvalSuiteResult:
    """Aggregates per-case results into an EvalSuiteResult."""
    if not case_results:
        return EvalSuiteResult(
            mean_score=0.0,
            merge_success_rate=0.0,
            golden_pass_rate=0.0,
            avg_iterations=0.0,
            total_duration_seconds=0.0,
            cases=[],
        )

    n = len(case_results)
    mean_score = sum(r.score for r in case_results) / n
    merge_rate = sum(1 for r in case_results if r.merge_succeeded) / n
    total_golden = sum(r.golden_total for r in case_results)
    passed_golden = sum(r.golden_passed for r in case_results)
    golden_rate = (passed_golden / total_golden) if total_golden > 0 else 0.0
    avg_iters = sum(r.iterations_used for r in case_results) / n
    total_dur = sum(r.duration_seconds for r in case_results)

    return EvalSuiteResult(
        mean_score=round(mean_score, 6),
        merge_success_rate=round(merge_rate, 6),
        golden_pass_rate=round(golden_rate, 6),
        avg_iterations=round(avg_iters, 4),
        total_duration_seconds=round(total_dur, 2),
        cases=list(case_results),
    )


async def run_eval_suite(
    cases: Sequence[EvalCase],
    *,
    prompts: Optional[PromptBundle] = None,
    base_config: Optional[FleetConfig] = None,
    golden_timeout: int = 30,
) -> EvalSuiteResult:
    """Runs all eval cases sequentially (safe for serialized local MLX) and aggregates results."""
    bundle = prompts or load_current_prompts()
    results: List[EvalCaseResult] = []
    for case in cases:
        res = await run_eval_case(
            case,
            prompts=bundle,
            base_config=base_config,
            golden_timeout=golden_timeout,
        )
        results.append(res)
    return aggregate_suite_results(results)
