"""CLI for running benchmark evals, train/val hill climbing, and inspecting live traces."""

from __future__ import annotations

import argparse
import asyncio
import json
from dataclasses import replace
from pathlib import Path
from typing import List, Optional, Sequence

from agent_fleet.config import load_config
from agent_fleet.evals import (
    DEFAULT_EVAL_CASES,
    HillClimbConfig,
    HillClimbRound,
    get_eval_cases,
    get_train_val_cases,
    run_eval_suite,
    run_hill_climbing,
)
from agent_fleet.plugins import load_captured_traces


def _split_csv(value: Optional[str]) -> Optional[List[str]]:
    if not value:
        return None
    items = [part.strip() for part in value.split(",") if part.strip()]
    return items or None


def _print_round(r: HillClimbRound) -> None:
    tag = "BASELINE" if r.round_index == 0 else ("ACCEPTED" if r.accepted else "REJECTED")
    targets = ", ".join(r.target_agents) if r.target_agents else "-"
    if r.val_score is not None and r.train_score is not None:
        score_str = f"val={r.val_score:.4f} (delta={r.score_delta:+.4f}) | train={r.train_score:.4f}"
    else:
        score_str = f"score={r.score:.4f} (delta={r.score_delta:+.4f})"
    print(
        f"[Round {r.round_index:02d}] {tag:<8} | {score_str} "
        f"| avg_iters={r.avg_iterations:.2f} | targets={targets}"
    )
    print(f"  Hypothesis: {r.hypothesis}")
    if r.rejection_reason:
        print(f"  Reason:     {r.rejection_reason}")


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run agent fleet evaluations, train/val hill climbing, and trace inspection."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    # `eval` subcommand
    eval_p = subparsers.add_parser("eval", help="Run the benchmark eval suite once.")
    eval_p.add_argument(
        "--cases",
        type=str,
        default=None,
        help="Comma-separated case names (overrides --split). Available: "
        + ", ".join(f"{c.name}({c.split})" for c in DEFAULT_EVAL_CASES),
    )
    eval_p.add_argument(
        "--split",
        choices=("all", "train", "validation", "val"),
        default="all",
        help="Dataset split to evaluate when --cases is omitted (default: all).",
    )
    eval_p.add_argument("--max-iterations", type=int, default=None, help="Max loop iterations per case.")
    eval_p.add_argument("--output", type=Path, default=None, help="Optional path to save JSON results.")

    # `climb` subcommand
    climb_p = subparsers.add_parser(
        "climb",
        help="Run hill-climbing optimization (train split for reflection, held-out val split for gating).",
    )
    climb_p.add_argument(
        "--train-cases",
        type=str,
        default=None,
        help="Comma-separated train case names (default: built-in train split).",
    )
    climb_p.add_argument(
        "--val-cases",
        type=str,
        default=None,
        help="Comma-separated validation case names (default: built-in validation split).",
    )
    climb_p.add_argument(
        "--no-val-split",
        action="store_true",
        help="Disable held-out validation gating and optimize directly on train cases.",
    )
    climb_p.add_argument("--rounds", type=int, default=5, help="Max hill-climbing rounds (default: 5).")
    climb_p.add_argument(
        "--patience",
        type=int,
        default=3,
        help="Stop after N consecutive rounds without improvement (default: 3).",
    )
    climb_p.add_argument(
        "--target-score",
        type=float,
        default=0.99,
        help="Early-stop score threshold in [0, 1] (default: 0.99).",
    )
    climb_p.add_argument("--max-iterations", type=int, default=None, help="Max loop iterations per eval case.")
    climb_p.add_argument(
        "--output-dir",
        type=Path,
        default=Path("eval_runs"),
        help="Directory to save per-round artifacts and best prompts (default: eval_runs).",
    )
    climb_p.add_argument(
        "--apply-best",
        action="store_true",
        help="Write winning prompts back into agent_fleet/prompts/*.py if gating score improves.",
    )

    # `traces` subcommand
    traces_p = subparsers.add_parser(
        "traces",
        help="Inspect live run traces captured by TraceCapturePlugin (online -> offline flywheel).",
    )
    traces_p.add_argument(
        "--traces-dir",
        type=Path,
        default=None,
        help="Directory containing trace_*.json files (default: config.traces_dir).",
    )
    traces_p.add_argument(
        "--failed-only",
        action="store_true",
        help="Show only failed runs (candidates for turning into new eval cases).",
    )
    traces_p.add_argument(
        "--limit",
        type=int,
        default=20,
        help="Maximum number of recent traces to display (default: 20).",
    )

    return parser.parse_args(argv)


async def main(argv: Optional[Sequence[str]] = None) -> None:
    args = parse_args(argv)
    cfg = load_config()

    if args.command == "traces":
        traces_dir = args.traces_dir or cfg.traces_dir or Path("eval_runs/traces")
        traces = load_captured_traces(traces_dir, failed_only=args.failed_only)[: args.limit]
        if not traces:
            print(f"No matching traces found in {traces_dir}.")
            return
        print(f"Captured Traces in {traces_dir} (showing {len(traces)}):")
        for tr in traces:
            status = "PASS" if tr.get("merge_succeeded") and not tr.get("error") else "FAIL"
            prompt_preview = (tr.get("prompt") or "").replace("\n", " ")[:70]
            print(
                f"  [{status}] {tr.get('timestamp_utc', '?')} | session={tr.get('session_id', '?')} "
                f"| iters={tr.get('iterations_used', 0)} | {tr.get('duration_seconds', 0):.1f}s "
                f"| prompt={prompt_preview!r}"
            )
            if status == "FAIL":
                err = (tr.get("error") or tr.get("raw_failure_log") or "").strip().splitlines()
                if err:
                    print(f"         detail: {err[0][:120]}")
        return

    if getattr(args, "max_iterations", None) is not None:
        if args.max_iterations <= 0:
            raise SystemExit("--max-iterations must be positive.")
        cfg = replace(cfg, max_iterations=args.max_iterations)

    if args.command == "eval":
        cases = get_eval_cases(names=_split_csv(args.cases), split=args.split)
        suite_result = await run_eval_suite(cases, base_config=cfg)
        print(
            f"\nEval Suite Summary ({args.split}): mean_score={suite_result.mean_score:.4f} | "
            f"merge_rate={suite_result.merge_success_rate:.1%} | "
            f"golden_pass_rate={suite_result.golden_pass_rate:.1%} | "
            f"avg_iters={suite_result.avg_iterations:.2f} | "
            f"time={suite_result.total_duration_seconds:.1f}s"
        )
        for case_res in suite_result.cases:
            print(
                f"  - {case_res.case_name:<14} score={case_res.score:.4f} "
                f"merge={case_res.merge_succeeded} "
                f"golden={case_res.golden_passed}/{case_res.golden_total} "
                f"iters={case_res.iterations_used}/{case_res.max_iterations}"
            )
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(suite_result.to_dict(), indent=2), encoding="utf-8")
            print(f"\nSaved eval report to {args.output}")
        return

    if args.no_val_split:
        train_cases = get_eval_cases(names=_split_csv(args.train_cases), split="train")
        val_cases = None
    else:
        train_cases, val_cases = get_train_val_cases(
            train_names=_split_csv(args.train_cases),
            val_names=_split_csv(args.val_cases),
        )

    hc_cfg = HillClimbConfig(
        rounds=args.rounds,
        patience=args.patience,
        target_score=args.target_score,
        apply_best=args.apply_best,
        output_dir=args.output_dir,
    )
    report = await run_hill_climbing(
        train_cases,
        val_cases=val_cases,
        hill_config=hc_cfg,
        fleet_config=cfg,
        on_round_complete=_print_round,
    )
    split_note = "held-out validation" if report.used_validation_split else "train"
    print(
        f"\nHill-Climb Complete ({report.run_id}, gated on {split_note}): "
        f"baseline={report.baseline_score:.4f} -> best={report.best_score:.4f} "
        f"({report.improvement:+.4f})"
    )
    if report.used_validation_split:
        print(
            f"  Train score: {report.baseline_train_score:.4f} -> {report.best_train_score:.4f} | "
            f"Val score: {report.baseline_val_score:.4f} -> {report.best_val_score:.4f}"
        )
    if report.artifact_dir:
        print(f"Artifacts saved in: {report.artifact_dir}")
    if report.applied_to_files:
        print("Winning prompts applied to agent_fleet/prompts/*.py!")


if __name__ == "__main__":
    asyncio.run(main())
