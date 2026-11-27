"""Data models for evaluations and hill-climbing optimization rounds."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from agent_fleet.prompts.bundle import PromptBundle


@dataclass(frozen=True)
class EvalCase:
    """Single benchmark task with expected files, split label, and hidden golden pytest checks."""

    name: str
    prompt: str
    expected_files: Tuple[str, ...]
    golden_tests: str
    description: str = ""
    split: str = "train"


@dataclass
class EvalCaseResult:
    """Captured telemetry, outputs, and scores for one EvalCase execution."""

    case_name: str
    score: float
    merge_succeeded: bool
    iterations_used: int
    max_iterations: int
    expected_files_present: List[str]
    expected_files_missing: List[str]
    golden_passed: int
    golden_total: int
    golden_returncode: int
    golden_output: str
    duration_seconds: float
    execution_plan: str = ""
    worker_a_report: str = ""
    worker_b_report: str = ""
    raw_failure_log: str = ""
    review_feedback: str = ""
    round_history: str = ""
    error: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    def to_optimizer_summary(self) -> Dict[str, Any]:
        """Compact round-output summary tailored for the prompt optimizer LLM."""
        return {
            "case_name": self.case_name,
            "score": round(self.score, 4),
            "merge_succeeded": self.merge_succeeded,
            "iterations_used": self.iterations_used,
            "max_iterations": self.max_iterations,
            "expected_files_missing": self.expected_files_missing,
            "golden_passed": self.golden_passed,
            "golden_total": self.golden_total,
            "golden_output_tail": self.golden_output[-1500:],
            "execution_plan_excerpt": self.execution_plan[:1200],
            "worker_a_report_excerpt": self.worker_a_report[:800],
            "worker_b_report_excerpt": self.worker_b_report[:800],
            "raw_failure_log_tail": self.raw_failure_log[-1500:],
            "review_feedback_excerpt": self.review_feedback[:1000],
            "round_history": self.round_history[-800:],
            "error": self.error,
        }


@dataclass
class EvalSuiteResult:
    """Aggregate evaluation metrics and per-case traces across a suite."""

    mean_score: float
    merge_success_rate: float
    golden_pass_rate: float
    avg_iterations: float
    total_duration_seconds: float
    cases: List[EvalCaseResult] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "mean_score": round(self.mean_score, 4),
            "merge_success_rate": round(self.merge_success_rate, 4),
            "golden_pass_rate": round(self.golden_pass_rate, 4),
            "avg_iterations": round(self.avg_iterations, 4),
            "total_duration_seconds": round(self.total_duration_seconds, 2),
            "cases": [c.to_dict() for c in self.cases],
        }

    def to_optimizer_summary(self) -> Dict[str, Any]:
        return {
            "mean_score": round(self.mean_score, 4),
            "merge_success_rate": round(self.merge_success_rate, 4),
            "golden_pass_rate": round(self.golden_pass_rate, 4),
            "avg_iterations": round(self.avg_iterations, 4),
            "cases": [c.to_optimizer_summary() for c in self.cases],
        }


@dataclass(frozen=True)
class PromptProposal:
    """Candidate prompt mutation returned by a PromptImprover."""

    target_agents: Tuple[str, ...]
    hypothesis: str
    updated_prompts: Dict[str, str]
    raw_response: str = ""


@dataclass
class HillClimbRound:
    """Record of one hill-climbing round (0 = baseline, 1..N = candidate mutations)."""

    round_index: int
    accepted: bool
    score: float
    score_delta: float
    avg_iterations: float
    hypothesis: str
    target_agents: List[str]
    eval_result: Optional[EvalSuiteResult]
    train_score: Optional[float] = None
    val_score: Optional[float] = None
    train_eval: Optional[EvalSuiteResult] = None
    val_eval: Optional[EvalSuiteResult] = None
    rejection_reason: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "round_index": self.round_index,
            "accepted": self.accepted,
            "score": round(self.score, 4),
            "score_delta": round(self.score_delta, 4),
            "train_score": round(self.train_score, 4) if self.train_score is not None else None,
            "val_score": round(self.val_score, 4) if self.val_score is not None else None,
            "avg_iterations": round(self.avg_iterations, 4),
            "hypothesis": self.hypothesis,
            "target_agents": self.target_agents,
            "rejection_reason": self.rejection_reason,
            "train_eval": self.train_eval.to_dict() if self.train_eval else None,
            "val_eval": self.val_eval.to_dict() if self.val_eval else None,
        }

    def to_history_entry(self) -> Dict[str, Any]:
        """History summary shared with the optimizer (includes scalar val_score, never val traces)."""
        entry: Dict[str, Any] = {
            "round_index": self.round_index,
            "accepted": self.accepted,
            "gating_score": round(self.score, 4),
            "score_delta": round(self.score_delta, 4),
            "avg_iterations": round(self.avg_iterations, 4),
            "target_agents": self.target_agents,
            "hypothesis": self.hypothesis,
            "rejection_reason": self.rejection_reason,
        }
        if self.train_score is not None:
            entry["train_score"] = round(self.train_score, 4)
        if self.val_score is not None:
            entry["val_score"] = round(self.val_score, 4)
        return entry


@dataclass
class HillClimbReport:
    """Final output of a full hill-climbing optimization run."""

    run_id: str
    baseline_score: float
    best_score: float
    improvement: float
    best_prompts: PromptBundle
    best_eval: EvalSuiteResult
    rounds: List[HillClimbRound]
    used_validation_split: bool = False
    baseline_train_score: Optional[float] = None
    best_train_score: Optional[float] = None
    baseline_val_score: Optional[float] = None
    best_val_score: Optional[float] = None
    best_train_eval: Optional[EvalSuiteResult] = None
    best_val_eval: Optional[EvalSuiteResult] = None
    applied_to_files: bool = False
    artifact_dir: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "run_id": self.run_id,
            "used_validation_split": self.used_validation_split,
            "baseline_score": round(self.baseline_score, 4),
            "best_score": round(self.best_score, 4),
            "improvement": round(self.improvement, 4),
            "baseline_train_score": (
                round(self.baseline_train_score, 4)
                if self.baseline_train_score is not None
                else None
            ),
            "best_train_score": (
                round(self.best_train_score, 4) if self.best_train_score is not None else None
            ),
            "baseline_val_score": (
                round(self.baseline_val_score, 4) if self.baseline_val_score is not None else None
            ),
            "best_val_score": (
                round(self.best_val_score, 4) if self.best_val_score is not None else None
            ),
            "applied_to_files": self.applied_to_files,
            "artifact_dir": self.artifact_dir,
            "best_prompts": self.best_prompts.to_dict(),
            "rounds": [r.to_dict() for r in self.rounds],
        }
