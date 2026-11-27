"""Evaluations and hill-climbing prompt optimization for the agent fleet."""

from __future__ import annotations

from .dataset import DEFAULT_EVAL_CASES, get_eval_cases, get_train_val_cases
from .hill_climb import HillClimbConfig, run_hill_climbing
from .models import (
    EvalCase,
    EvalCaseResult,
    EvalSuiteResult,
    HillClimbReport,
    HillClimbRound,
    PromptProposal,
)
from .optimizer import LiteLlmPromptImprover, PromptImprover, parse_optimizer_json
from .runner import aggregate_suite_results, run_eval_case, run_eval_suite
from .scoring import parse_pytest_counts, run_golden_tests, score_case, setup_isolated_eval_repo

__all__ = [
    "DEFAULT_EVAL_CASES",
    "get_eval_cases",
    "get_train_val_cases",
    "EvalCase",
    "EvalCaseResult",
    "EvalSuiteResult",
    "PromptProposal",
    "HillClimbRound",
    "HillClimbReport",
    "HillClimbConfig",
    "run_hill_climbing",
    "PromptImprover",
    "LiteLlmPromptImprover",
    "parse_optimizer_json",
    "run_eval_case",
    "run_eval_suite",
    "aggregate_suite_results",
    "setup_isolated_eval_repo",
    "run_golden_tests",
    "parse_pytest_counts",
    "score_case",
]
