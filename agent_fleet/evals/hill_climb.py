"""Hill-climbing optimization loop with train/validation splitting to prevent prompt overfitting."""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Awaitable, Callable, List, Optional, Sequence

from agent_fleet.config import FleetConfig, load_config
from agent_fleet.prompts.bundle import (
    PromptBundle,
    load_current_prompts,
    validate_prompt_bundle,
    write_prompts_to_files,
)

from .models import EvalCase, EvalSuiteResult, HillClimbReport, HillClimbRound
from .optimizer import LiteLlmPromptImprover, PromptImprover
from .runner import run_eval_suite

SuiteEvaluator = Callable[[Sequence[EvalCase], PromptBundle], Awaitable[EvalSuiteResult]]


@dataclass(frozen=True)
class HillClimbConfig:
    """Hyperparameters and persistence options for hill-climbing optimization."""

    rounds: int = 5
    patience: int = 3
    target_score: float = 0.99
    min_improvement: float = 1e-4
    apply_best: bool = False
    output_dir: Optional[Path] = None
    prompts_dir: Optional[Path] = None


def _is_better_candidate(
    candidate: EvalSuiteResult,
    best: EvalSuiteResult,
    min_improvement: float,
) -> bool:
    """
    Greedy hill-climbing acceptance on the gating split (validation when provided, else train):
    - Accept if mean_score strictly improves by more than `min_improvement`, OR
    - Tie-break equal scores in favor of strictly fewer average iterations when merges succeeded.
    """
    if candidate.mean_score > best.mean_score + min_improvement:
        return True
    if (
        abs(candidate.mean_score - best.mean_score) <= min_improvement
        and candidate.merge_success_rate >= best.merge_success_rate
        and candidate.avg_iterations > 0
        and best.avg_iterations > 0
        and candidate.avg_iterations < best.avg_iterations
    ):
        return True
    return False


def _save_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")


async def run_hill_climbing(
    train_cases: Sequence[EvalCase],
    *,
    val_cases: Optional[Sequence[EvalCase]] = None,
    hill_config: Optional[HillClimbConfig] = None,
    fleet_config: Optional[FleetConfig] = None,
    initial_prompts: Optional[PromptBundle] = None,
    evaluator: Optional[SuiteEvaluator] = None,
    improver: Optional[PromptImprover] = None,
    on_round_complete: Optional[Callable[[HillClimbRound], None]] = None,
) -> HillClimbReport:
    """
    Executes hill-climbing prompt optimization with optional Train / Validation splitting:
    1. Evaluates baseline prompts on `train_cases` (and held-out `val_cases` if provided).
    2. For rounds 1..N:
       - Feeds ONLY `train_cases` traces + scalar round history to `improver` (zero validation leakage).
       - Validates required ADK placeholders on the mutated `PromptBundle`.
       - Evaluates candidate prompts on `train_cases` and (if provided) `val_cases`.
       - Accepts or rejects greedily using `val_cases` (or `train_cases` when no val split is given),
         rejecting candidates that overfit training examples while degrading validation performance.
    3. Saves per-round JSON artifacts and optionally writes winning prompts to `agent_fleet/prompts/*.py`.
    """
    if not train_cases:
        raise ValueError("train_cases must contain at least one EvalCase.")

    hc_cfg = hill_config or HillClimbConfig()
    f_cfg = fleet_config or load_config()
    best_prompts = initial_prompts or load_current_prompts()

    errors = validate_prompt_bundle(best_prompts)
    if errors:
        raise ValueError("Initial PromptBundle is invalid: " + "; ".join(errors))

    use_val = bool(val_cases)
    if use_val:
        overlap = {c.name for c in train_cases} & {c.name for c in (val_cases or ())}
        if overlap:
            raise ValueError(
                f"train_cases and val_cases must be disjoint; overlap: {sorted(overlap)}"
            )

    eval_fn: SuiteEvaluator = evaluator or (
        lambda eval_cases, bundle: run_eval_suite(
            eval_cases, prompts=bundle, base_config=f_cfg
        )
    )
    prompt_improver: PromptImprover = improver or LiteLlmPromptImprover(config=f_cfg)

    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    run_id = f"hc_{ts}_{uuid.uuid4().hex[:6]}"
    run_dir: Optional[Path] = (hc_cfg.output_dir / run_id) if hc_cfg.output_dir else None

    # Round 0: Baseline evaluation
    best_train_eval = await eval_fn(train_cases, best_prompts)
    best_val_eval = await eval_fn(val_cases, best_prompts) if use_val and val_cases else None
    best_gate_eval = best_val_eval if best_val_eval is not None else best_train_eval

    baseline_score = best_gate_eval.mean_score
    baseline_train_score = best_train_eval.mean_score
    baseline_val_score = best_val_eval.mean_score if best_val_eval is not None else None

    baseline_round = HillClimbRound(
        round_index=0,
        accepted=True,
        score=best_gate_eval.mean_score,
        score_delta=0.0,
        avg_iterations=best_gate_eval.avg_iterations,
        hypothesis="Baseline prompts",
        target_agents=[],
        eval_result=best_gate_eval,
        train_score=best_train_eval.mean_score,
        val_score=baseline_val_score,
        train_eval=best_train_eval,
        val_eval=best_val_eval,
    )
    rounds: List[HillClimbRound] = [baseline_round]
    if run_dir:
        _save_json(run_dir / "round_00.json", baseline_round.to_dict())
        _save_json(run_dir / "best_prompts.json", best_prompts.to_dict())
    if on_round_complete:
        on_round_complete(baseline_round)

    no_improve_streak = 0

    for round_idx in range(1, hc_cfg.rounds + 1):
        if best_gate_eval.mean_score >= hc_cfg.target_score:
            break
        if hc_cfg.patience > 0 and no_improve_streak >= hc_cfg.patience:
            break

        # 1. Propose improvement using ONLY train outputs + scalar history (no val leakage)
        try:
            proposal = await prompt_improver.propose_improvement(
                current_prompts=best_prompts,
                best_eval=best_train_eval,
                history=rounds,
            )
        except Exception as exc:
            failed_round = HillClimbRound(
                round_index=round_idx,
                accepted=False,
                score=best_gate_eval.mean_score,
                score_delta=0.0,
                avg_iterations=best_gate_eval.avg_iterations,
                hypothesis="Optimizer proposal failed",
                target_agents=[],
                eval_result=None,
                train_score=best_train_eval.mean_score,
                val_score=best_val_eval.mean_score if best_val_eval is not None else None,
                rejection_reason=f"Proposal error: {exc}",
            )
            rounds.append(failed_round)
            no_improve_streak += 1
            if run_dir:
                _save_json(run_dir / f"round_{round_idx:02d}.json", failed_round.to_dict())
            if on_round_complete:
                on_round_complete(failed_round)
            continue

        candidate_prompts = best_prompts.with_updates(proposal.updated_prompts)
        validation_errors = validate_prompt_bundle(candidate_prompts)
        if validation_errors or candidate_prompts == best_prompts:
            reason = (
                "Validation failed: " + "; ".join(validation_errors)
                if validation_errors
                else "No effective prompt changes proposed."
            )
            rejected_round = HillClimbRound(
                round_index=round_idx,
                accepted=False,
                score=best_gate_eval.mean_score,
                score_delta=0.0,
                avg_iterations=best_gate_eval.avg_iterations,
                hypothesis=proposal.hypothesis,
                target_agents=list(proposal.target_agents),
                eval_result=None,
                train_score=best_train_eval.mean_score,
                val_score=best_val_eval.mean_score if best_val_eval is not None else None,
                rejection_reason=reason,
            )
            rounds.append(rejected_round)
            no_improve_streak += 1
            if run_dir:
                _save_json(run_dir / f"round_{round_idx:02d}.json", rejected_round.to_dict())
            if on_round_complete:
                on_round_complete(rejected_round)
            continue

        # 2. Evaluate candidate on train and (if configured) held-out validation split
        cand_train_eval = await eval_fn(train_cases, candidate_prompts)
        cand_val_eval = (
            await eval_fn(val_cases, candidate_prompts) if use_val and val_cases else None
        )
        cand_gate_eval = cand_val_eval if cand_val_eval is not None else cand_train_eval

        delta = cand_gate_eval.mean_score - best_gate_eval.mean_score
        accepted = _is_better_candidate(cand_gate_eval, best_gate_eval, hc_cfg.min_improvement)

        rejection_reason = ""
        if accepted:
            best_prompts = candidate_prompts
            best_train_eval = cand_train_eval
            best_val_eval = cand_val_eval
            best_gate_eval = cand_gate_eval
            no_improve_streak = 0
        else:
            no_improve_streak += 1
            split_label = "validation" if use_val else "train"
            if use_val and cand_train_eval.mean_score > best_train_eval.mean_score + hc_cfg.min_improvement:
                rejection_reason = (
                    f"Overfit detected: train improved ({best_train_eval.mean_score:.4f} -> "
                    f"{cand_train_eval.mean_score:.4f}) but held-out validation did not "
                    f"({cand_gate_eval.mean_score:.4f} vs best {best_gate_eval.mean_score:.4f}, "
                    f"delta {delta:+.4f})."
                )
            else:
                rejection_reason = (
                    f"Did not improve best {split_label} score ({cand_gate_eval.mean_score:.4f} vs "
                    f"best {best_gate_eval.mean_score:.4f}, delta {delta:+.4f})."
                )

        round_record = HillClimbRound(
            round_index=round_idx,
            accepted=accepted,
            score=cand_gate_eval.mean_score,
            score_delta=delta,
            avg_iterations=cand_gate_eval.avg_iterations,
            hypothesis=proposal.hypothesis,
            target_agents=list(proposal.target_agents),
            eval_result=cand_gate_eval,
            train_score=cand_train_eval.mean_score,
            val_score=cand_val_eval.mean_score if cand_val_eval is not None else None,
            train_eval=cand_train_eval,
            val_eval=cand_val_eval,
            rejection_reason=rejection_reason,
        )
        rounds.append(round_record)
        if run_dir:
            _save_json(run_dir / f"round_{round_idx:02d}.json", round_record.to_dict())
            if accepted:
                _save_json(run_dir / "best_prompts.json", best_prompts.to_dict())
        if on_round_complete:
            on_round_complete(round_record)

    applied = False
    if hc_cfg.apply_best and best_gate_eval.mean_score > baseline_score + hc_cfg.min_improvement:
        write_prompts_to_files(best_prompts, prompts_dir=hc_cfg.prompts_dir)
        applied = True

    report = HillClimbReport(
        run_id=run_id,
        baseline_score=baseline_score,
        best_score=best_gate_eval.mean_score,
        improvement=best_gate_eval.mean_score - baseline_score,
        best_prompts=best_prompts,
        best_eval=best_gate_eval,
        rounds=rounds,
        used_validation_split=use_val,
        baseline_train_score=baseline_train_score,
        best_train_score=best_train_eval.mean_score,
        baseline_val_score=baseline_val_score,
        best_val_score=best_val_eval.mean_score if best_val_eval is not None else None,
        best_train_eval=best_train_eval,
        best_val_eval=best_val_eval,
        applied_to_files=applied,
        artifact_dir=str(run_dir) if run_dir else None,
    )
    if run_dir:
        _save_json(run_dir / "summary.json", report.to_dict())
    return report
