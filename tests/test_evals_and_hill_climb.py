"""Tests for prompt bundles, eval scoring, golden tests, round history, and hill climbing."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import tempfile
import types as py_types
import unittest
from pathlib import Path
from typing import Any, Dict, List, Sequence

from agent_fleet.callbacks import STATE_ROUND_HISTORY
from agent_fleet.evals import (
    DEFAULT_EVAL_CASES,
    EvalCase,
    EvalCaseResult,
    EvalSuiteResult,
    HillClimbConfig,
    PromptProposal,
    aggregate_suite_results,
    get_eval_cases,
    get_train_val_cases,
    parse_optimizer_json,
    parse_pytest_counts,
    run_golden_tests,
    run_hill_climbing,
    score_case,
    setup_isolated_eval_repo,
)
from agent_fleet.merge_gate import GitMergeGateAgent
from agent_fleet.plugins import TraceCapturePlugin, load_captured_traces
from agent_fleet.prompts import (
    PromptBundle,
    load_current_prompts,
    validate_prompt_bundle,
    write_prompts_to_files,
)
from agent_fleet.tools import make_worktree_tools
import eval_cli


class TestPromptBundle(unittest.TestCase):
    def test_current_prompts_are_valid_and_round_trip_to_files(self):
        bundle = load_current_prompts()
        self.assertEqual(validate_prompt_bundle(bundle), [])

        updated = bundle.with_updates(
            {"planner_instruction": bundle.planner_instruction + "\nBe extra explicit about types."}
        )
        with tempfile.TemporaryDirectory() as tmp:
            prompts_dir = Path(tmp)
            written = write_prompts_to_files(updated, prompts_dir=prompts_dir)
            self.assertEqual(len(written), 4)

            # Verify generated Python modules are valid syntax and expose updated constants
            spec = importlib.util.spec_from_file_location("tmp_planner", prompts_dir / "planner.py")
            mod = importlib.util.module_from_spec(spec)
            assert spec.loader is not None
            spec.loader.exec_module(mod)
            self.assertIn("Be extra explicit about types.", mod.PLANNER_INSTRUCTION)

            spec_a = importlib.util.spec_from_file_location("tmp_wa", prompts_dir / "worker_a.py")
            mod_a = importlib.util.module_from_spec(spec_a)
            assert spec_a.loader is not None
            spec_a.loader.exec_module(mod_a)
            rendered = mod_a.get_worker_a_instruction("agent/worker-a")
            self.assertIn("agent/worker-a", rendered)
            self.assertIn("{execution_plan}", rendered)

    def test_validation_blocks_missing_placeholders(self):
        bundle = load_current_prompts()
        broken = bundle.with_updates(
            {
                "worker_a_instruction_template": "Missing branch and state placeholders",
                "diagnostician_instruction": "Missing log placeholder",
            }
        )
        errors = validate_prompt_bundle(broken)
        self.assertTrue(any("$branch" in e for e in errors))
        self.assertTrue(any("{execution_plan}" in e for e in errors))
        self.assertTrue(any("{raw_failure_log?}" in e for e in errors))
        with self.assertRaises(ValueError):
            write_prompts_to_files(broken, prompts_dir=Path(tempfile.gettempdir()))


class TestEvalScoringAndGoldenTests(unittest.TestCase):
    def test_dataset_filtering(self):
        all_cases = get_eval_cases()
        self.assertEqual(len(all_cases), len(DEFAULT_EVAL_CASES))
        self.assertEqual(len(all_cases), 6)
        subset = get_eval_cases(["math_utils", "lru_cache"])
        self.assertEqual([c.name for c in subset], ["math_utils", "lru_cache"])

        train_cases, val_cases = get_train_val_cases()
        self.assertEqual(len(train_cases), 4)
        self.assertEqual(len(val_cases), 2)
        self.assertEqual({c.name for c in val_cases}, {"rate_limiter", "graph_topo"})

        with self.assertRaises(ValueError):
            get_train_val_cases(train_names=["math_utils"], val_names=["math_utils"])
        with self.assertRaises(ValueError):
            get_eval_cases(["nonexistent_case"])
        with self.assertRaises(ValueError):
            get_eval_cases(split="bogus")

    def test_parse_pytest_counts_and_score_case(self):
        self.assertEqual(parse_pytest_counts("4 passed in 0.05s"), (4, 4))
        self.assertEqual(parse_pytest_counts("2 failed, 3 passed in 0.12s"), (3, 5))

        perfect = score_case(
            merge_succeeded=True,
            expected_files_present=2,
            expected_files_total=2,
            golden_passed=4,
            golden_total=4,
            golden_returncode=0,
            iterations_used=1,
            max_iterations=3,
        )
        self.assertAlmostEqual(perfect, 1.0)

        slower = score_case(
            merge_succeeded=True,
            expected_files_present=2,
            expected_files_total=2,
            golden_passed=4,
            golden_total=4,
            golden_returncode=0,
            iterations_used=3,
            max_iterations=3,
        )
        self.assertLess(slower, perfect)

        failed = score_case(
            merge_succeeded=False,
            expected_files_present=0,
            expected_files_total=2,
            golden_passed=0,
            golden_total=4,
            golden_returncode=1,
            iterations_used=3,
            max_iterations=3,
        )
        self.assertEqual(failed, 0.0)

    def test_run_golden_tests_on_isolated_repo(self):
        case = get_eval_cases(["math_utils"])[0]
        with tempfile.TemporaryDirectory() as tmp:
            repo, _, _ = setup_isolated_eval_repo(Path(tmp))
            (repo / "math_utils.py").write_text(
                "def fibonacci(n):\n"
                "    if isinstance(n, bool) or not isinstance(n, int):\n"
                "        raise TypeError('int required')\n"
                "    if n < 0:\n"
                "        raise ValueError('non-negative required')\n"
                "    a, b = 0, 1\n"
                "    for _ in range(n):\n"
                "        a, b = b, a + b\n"
                "    return a\n\n"
                "def is_prime(n):\n"
                "    if isinstance(n, bool) or not isinstance(n, int):\n"
                "        raise TypeError('int required')\n"
                "    if n < 2:\n"
                "        return False\n"
                "    for i in range(2, int(n**0.5) + 1):\n"
                "        if n % i == 0:\n"
                "            return False\n"
                "    return True\n",
                encoding="utf-8",
            )
            passed, total, rc, out = run_golden_tests(repo, case.golden_tests, timeout=15)
            self.assertEqual(rc, 0, msg=out)
            self.assertEqual(passed, 4)
            self.assertEqual(total, 4)
            # Hidden golden file must be cleaned up
            self.assertFalse((repo / "_eval_golden_test.py").exists())


class TestRoundHistoryAccumulation(unittest.TestCase):
    def test_merge_gate_accumulates_round_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, wt_a, wt_b = setup_isolated_eval_repo(Path(tmp))
            tools_a = {fn.__name__: fn for fn in make_worktree_tools(wt_a, "agent/worker-a")}
            tools_a["write_file"]("x.py", "VAL = 1\n")
            tools_a["commit_worktree"]("feat: x")

            gate = GitMergeGateAgent(
                name="git_merge_gate",
                repo_dir=repo,
                worktrees=(wt_a, wt_b),
                worker_branches=("agent/worker-a", "agent/worker-b"),
                test_command="python3 -c 'import sys; sys.exit(1)'",
            )

            state: Dict[str, Any] = {}

            async def _step():
                ctx = py_types.SimpleNamespace(session=py_types.SimpleNamespace(state=state))
                async for ev in gate._run_async_impl(ctx):
                    state.update(ev.actions.state_delta)

            asyncio.run(_step())
            asyncio.run(_step())
            self.assertIn("Round 1 [FAILED]", state[STATE_ROUND_HISTORY])
            self.assertIn("Round 2 [FAILED]", state[STATE_ROUND_HISTORY])


class TestOptimizerAndHillClimbing(unittest.TestCase):
    def test_parse_optimizer_json_handles_fenced_response(self):
        raw = (
            "Here is my proposal:\n"
            "```json\n"
            '{"target_agents": ["planner_instruction"], '
            '"hypothesis": "Specify bool validation explicitly.", '
            '"updated_prompts": {"planner_instruction": "New planner prompt."}}\n'
            "```"
        )
        proposal = parse_optimizer_json(raw)
        self.assertEqual(proposal.target_agents, ("planner_instruction",))
        self.assertEqual(proposal.updated_prompts["planner_instruction"], "New planner prompt.")

    def test_hill_climbing_accepts_improvements_rejects_regressions_and_applies_best(self):
        cases = get_eval_cases(["math_utils"])
        initial = load_current_prompts()

        def _make_suite(score: float, iters: int, failure_log: str = "") -> EvalSuiteResult:
            return aggregate_suite_results(
                [
                    EvalCaseResult(
                        case_name="math_utils",
                        score=score,
                        merge_succeeded=score >= 0.5,
                        iterations_used=iters,
                        max_iterations=3,
                        expected_files_present=["math_utils.py", "test_math_utils.py"],
                        expected_files_missing=[],
                        golden_passed=4 if score >= 0.8 else 2,
                        golden_total=4,
                        golden_returncode=0 if score >= 0.8 else 1,
                        golden_output="golden failure detail" if score < 0.8 else "4 passed",
                        duration_seconds=1.0,
                        raw_failure_log=failure_log,
                    )
                ]
            )

        # Evaluator scores based on marker tags in planner_instruction
        async def fake_evaluator(_cases: Sequence[EvalCase], bundle: PromptBundle) -> EvalSuiteResult:
            txt = bundle.planner_instruction
            if "V3_FAST" in txt:
                return _make_suite(score=0.95, iters=1)
            if "V2_BETTER" in txt:
                return _make_suite(score=0.95, iters=2)
            if "V1_REGRESSION" in txt:
                return _make_suite(score=0.40, iters=3, failure_log="Merge conflict on math_utils.py")
            return _make_suite(score=0.60, iters=2, failure_log="Bool validation failed")

        seen_eval_summaries: List[Dict[str, Any]] = []
        seen_history_lengths: List[int] = []

        class ScriptedImprover:
            def __init__(self):
                self.calls = 0

            async def propose_improvement(self, *, current_prompts, best_eval, history):
                self.calls += 1
                seen_eval_summaries.append(best_eval.to_optimizer_summary())
                seen_history_lengths.append(len(history))
                if self.calls == 1:
                    # Round 1: regression -> should be rejected
                    return PromptProposal(
                        target_agents=("planner_instruction",),
                        hypothesis="Try V1_REGRESSION",
                        updated_prompts={"planner_instruction": current_prompts.planner_instruction + "\nV1_REGRESSION"},
                    )
                if self.calls == 2:
                    # Round 2: invalid placeholder mutation -> rejected without wasting eval
                    return PromptProposal(
                        target_agents=("worker_a_instruction_template",),
                        hypothesis="Broken placeholder removal",
                        updated_prompts={"worker_a_instruction_template": "NO PLACEHOLDERS HERE"},
                    )
                if self.calls == 3:
                    # Round 3: genuine improvement (0.60 -> 0.95) -> accepted
                    return PromptProposal(
                        target_agents=("planner_instruction",),
                        hypothesis="Add explicit bool validation guidance (V2_BETTER)",
                        updated_prompts={"planner_instruction": current_prompts.planner_instruction + "\nV2_BETTER"},
                    )
                # Round 4: same score 0.95 but faster (1 iter vs 2 iters) -> accepted via tie-breaker
                return PromptProposal(
                    target_agents=("planner_instruction",),
                    hypothesis="Tighten plan to converge in 1 iteration (V3_FAST)",
                    updated_prompts={"planner_instruction": current_prompts.planner_instruction + "\nV3_FAST"},
                )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            prompts_out_dir = tmp_path / "prompts_out"
            artifacts_dir = tmp_path / "eval_runs"

            report = asyncio.run(
                run_hill_climbing(
                    cases,
                    hill_config=HillClimbConfig(
                        rounds=4,
                        patience=3,
                        target_score=0.99,
                        apply_best=True,
                        output_dir=artifacts_dir,
                        prompts_dir=prompts_out_dir,
                    ),
                    initial_prompts=initial,
                    evaluator=fake_evaluator,
                    improver=ScriptedImprover(),
                )
            )

            self.assertAlmostEqual(report.baseline_score, 0.60)
            self.assertAlmostEqual(report.best_score, 0.95)
            self.assertAlmostEqual(report.improvement, 0.35)
            self.assertTrue(report.applied_to_files)
            self.assertIn("V3_FAST", report.best_prompts.planner_instruction)
            self.assertNotIn("V1_REGRESSION", report.best_prompts.planner_instruction)

            # Verify acceptance pattern: R0(base)=T, R1(reg)=F, R2(invalid)=F, R3(0.95,2it)=T, R4(0.95,1it)=T
            self.assertEqual([r.accepted for r in report.rounds], [True, False, False, True, True])
            self.assertEqual(seen_history_lengths, [1, 2, 3, 4])
            # Round 1 saw the baseline failure log from round 0 output
            self.assertIn("Bool validation failed", seen_eval_summaries[0]["cases"][0]["raw_failure_log_tail"])

            # Verify JSON artifacts and written prompt files
            assert report.artifact_dir is not None
            summary_path = Path(report.artifact_dir) / "summary.json"
            self.assertTrue(summary_path.is_file())
            summary_data = json.loads(summary_path.read_text(encoding="utf-8"))
            self.assertAlmostEqual(summary_data["best_score"], 0.95)
            self.assertTrue((prompts_out_dir / "planner.py").is_file())
            self.assertIn("V3_FAST", (prompts_out_dir / "planner.py").read_text(encoding="utf-8"))

    def test_eval_cli_arg_parsing(self):
        args_eval = eval_cli.parse_args(
            ["eval", "--cases", "math_utils,lru_cache", "--max-iterations", "2"]
        )
        self.assertEqual(args_eval.command, "eval")
        self.assertEqual(args_eval.cases, "math_utils,lru_cache")

        args_split = eval_cli.parse_args(["eval", "--split", "val"])
        self.assertEqual(args_split.split, "val")

        args_climb = eval_cli.parse_args(
            [
                "climb",
                "--rounds",
                "4",
                "--patience",
                "2",
                "--target-score",
                "0.98",
                "--train-cases",
                "math_utils,lru_cache",
                "--val-cases",
                "rate_limiter",
                "--apply-best",
            ]
        )
        self.assertEqual(args_climb.command, "climb")
        self.assertEqual(args_climb.rounds, 4)
        self.assertTrue(args_climb.apply_best)
        self.assertEqual(args_climb.val_cases, "rate_limiter")

        args_traces = eval_cli.parse_args(["traces", "--failed-only", "--limit", "5"])
        self.assertEqual(args_traces.command, "traces")
        self.assertTrue(args_traces.failed_only)
        self.assertEqual(args_traces.limit, 5)

    def test_train_val_split_rejects_overfitting_and_prevents_val_leakage(self):
        train_cases, val_cases = get_train_val_cases(
            train_names=["math_utils"], val_names=["rate_limiter"]
        )
        initial = load_current_prompts()

        def _make_suite(case_name: str, score: float, iters: int = 1, log: str = "") -> EvalSuiteResult:
            return aggregate_suite_results(
                [
                    EvalCaseResult(
                        case_name=case_name,
                        score=score,
                        merge_succeeded=score >= 0.5,
                        iterations_used=iters,
                        max_iterations=3,
                        expected_files_present=[],
                        expected_files_missing=[],
                        golden_passed=4 if score >= 0.8 else 2,
                        golden_total=4,
                        golden_returncode=0 if score >= 0.8 else 1,
                        golden_output="",
                        duration_seconds=0.5,
                        raw_failure_log=log,
                    )
                ]
            )

        async def fake_evaluator(cases: Sequence[EvalCase], bundle: PromptBundle) -> EvalSuiteResult:
            txt = bundle.planner_instruction
            is_val = cases[0].name == "rate_limiter"
            if "OVERFIT_TRAIN" in txt:
                # Great on train (0.98), terrible on held-out validation (0.40)
                return _make_suite(
                    cases[0].name,
                    0.40 if is_val else 0.98,
                    log="VAL_SECRET_TOKEN" if is_val else "train ok",
                )
            if "GENERALIZES" in txt:
                # Improves both train (0.90) and held-out validation (0.92)
                return _make_suite(
                    cases[0].name,
                    0.92 if is_val else 0.90,
                    log="VAL_SECRET_TOKEN" if is_val else "train good",
                )
            # Baseline: train 0.60, val 0.70
            return _make_suite(
                cases[0].name,
                0.70 if is_val else 0.60,
                log="VAL_SECRET_TOKEN" if is_val else "baseline train failure",
            )

        leaked_val_seen = False

        class TrainValImprover:
            def __init__(self):
                self.calls = 0

            async def propose_improvement(self, *, current_prompts, best_eval, history):
                nonlocal leaked_val_seen
                self.calls += 1
                summary_str = json.dumps(best_eval.to_optimizer_summary())
                if "rate_limiter" in summary_str or "VAL_SECRET_TOKEN" in summary_str:
                    leaked_val_seen = True

                if self.calls == 1:
                    return PromptProposal(
                        target_agents=("planner_instruction",),
                        hypothesis="Overfit to math_utils (OVERFIT_TRAIN)",
                        updated_prompts={
                            "planner_instruction": current_prompts.planner_instruction + "\nOVERFIT_TRAIN"
                        },
                    )
                return PromptProposal(
                    target_agents=("planner_instruction",),
                    hypothesis="Generalize input validation rules (GENERALIZES)",
                    updated_prompts={
                        "planner_instruction": current_prompts.planner_instruction + "\nGENERALIZES"
                    },
                )

        report = asyncio.run(
            run_hill_climbing(
                train_cases,
                val_cases=val_cases,
                hill_config=HillClimbConfig(rounds=2, patience=2, target_score=0.99),
                initial_prompts=initial,
                evaluator=fake_evaluator,
                improver=TrainValImprover(),
            )
        )

        self.assertFalse(leaked_val_seen, "Validation traces leaked into the optimizer!")
        self.assertTrue(report.used_validation_split)
        self.assertAlmostEqual(report.baseline_val_score or 0.0, 0.70)
        self.assertAlmostEqual(report.best_val_score or 0.0, 0.92)
        self.assertAlmostEqual(report.best_train_score or 0.0, 0.90)
        # Round 0 accepted, Round 1 (overfit) REJECTED, Round 2 (generalizes) ACCEPTED
        self.assertEqual([r.accepted for r in report.rounds], [True, False, True])
        self.assertIn("Overfit detected", report.rounds[1].rejection_reason)
        self.assertIn("GENERALIZES", report.best_prompts.planner_instruction)
        self.assertNotIn("OVERFIT_TRAIN", report.best_prompts.planner_instruction)


class TestTraceCapturePlugin(unittest.TestCase):
    def test_plugin_captures_pass_and_fail_traces_and_filters_failed(self):
        with tempfile.TemporaryDirectory() as tmp:
            traces_dir = Path(tmp) / "traces"
            plugin = TraceCapturePlugin(traces_dir=traces_dir)

            ctx_ok = py_types.SimpleNamespace(
                invocation_id="inv_1",
                user_content=py_types.SimpleNamespace(
                    parts=[py_types.SimpleNamespace(text="Build math_utils")]
                ),
                session=py_types.SimpleNamespace(
                    id="sess_ok",
                    state={
                        "merge_succeeded": True,
                        "loop_iteration": 1,
                        "execution_plan": "Task A / Task B",
                    },
                ),
            )
            ctx_fail = py_types.SimpleNamespace(
                invocation_id="inv_2",
                user_content=py_types.SimpleNamespace(
                    parts=[py_types.SimpleNamespace(text="Build broken parser")]
                ),
                session=py_types.SimpleNamespace(
                    id="sess_fail",
                    state={
                        "merge_succeeded": False,
                        "loop_iteration": 3,
                        "raw_failure_log": "AssertionError in test_parser.py",
                    },
                ),
            )

            async def _run():
                await plugin.before_run_callback(invocation_context=ctx_ok)
                await plugin.after_run_callback(invocation_context=ctx_ok)
                await plugin.before_run_callback(invocation_context=ctx_fail)
                await plugin.on_run_error_callback(
                    invocation_context=ctx_fail, error=RuntimeError("boom")
                )
                await plugin.after_run_callback(invocation_context=ctx_fail)

            asyncio.run(_run())

            all_traces = load_captured_traces(traces_dir)
            failed_traces = load_captured_traces(traces_dir, failed_only=True)
            self.assertEqual(len(all_traces), 2)
            self.assertEqual(len(failed_traces), 1)
            self.assertEqual(failed_traces[0]["session_id"], "sess_fail")
            self.assertEqual(failed_traces[0]["prompt"], "Build broken parser")
            self.assertIn("RuntimeError: boom", failed_traces[0]["error"])


if __name__ == "__main__":
    unittest.main()
