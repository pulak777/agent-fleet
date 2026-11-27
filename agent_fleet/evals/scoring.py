"""Isolated Git repo provisioning, golden pytest execution, and composite scoring."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Tuple

from agent_fleet.git_utils import run_git

# Composite score weights (sum to 1.0)
WEIGHT_MERGE = 0.30
WEIGHT_FILES = 0.10
WEIGHT_GOLDEN = 0.45
WEIGHT_EFFICIENCY = 0.15

_COUNT_PATTERN = re.compile(r"(\d+)\s+(passed|failed|errors?|skipped)")


def setup_isolated_eval_repo(
    root: Path,
    *,
    base_branch: str = "main",
    worker_a_branch: str = "agent/worker-a",
    worker_b_branch: str = "agent/worker-b",
) -> Tuple[Path, Path, Path]:
    """Creates a clean temporary Git repo and two worker worktrees for one eval case."""
    repo = root / "workspace"
    wt_a = root / "worktrees" / "worker-a"
    wt_b = root / "worktrees" / "worker-b"
    repo.mkdir(parents=True, exist_ok=True)
    wt_a.parent.mkdir(parents=True, exist_ok=True)

    run_git(repo, "init", "-b", base_branch, check=True)
    run_git(repo, "config", "user.email", "eval-bot@example.com", check=True)
    run_git(repo, "config", "user.name", "Eval Bot", check=True)
    (repo / "README.md").write_text("# Eval Sandbox\n", encoding="utf-8")
    run_git(repo, "add", "README.md", check=True)
    run_git(repo, "commit", "-m", "chore: initial eval commit", check=True)

    run_git(repo, "worktree", "add", "-b", worker_a_branch, str(wt_a), check=True)
    run_git(repo, "worktree", "add", "-b", worker_b_branch, str(wt_b), check=True)
    return repo, wt_a, wt_b


def parse_pytest_counts(output: str) -> Tuple[int, int]:
    """Parses `(passed, total)` test counts from pytest summary output."""
    passed = 0
    failed = 0
    errors = 0
    for count_str, label in _COUNT_PATTERN.findall(output):
        count = int(count_str)
        if label == "passed":
            passed += count
        elif label == "failed":
            failed += count
        elif label.startswith("error"):
            errors += count
    total = passed + failed + errors
    return passed, total


def run_golden_tests(
    repo_dir: Path,
    golden_tests: str,
    timeout: int = 30,
) -> Tuple[int, int, int, str]:
    """
    Writes a hidden golden pytest file into `repo_dir`, executes it, removes it,
    and returns `(passed, total, returncode, combined_output)`.
    """
    golden_path = repo_dir / "_eval_golden_test.py"
    golden_path.write_text(golden_tests, encoding="utf-8")

    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONPATH"] = str(repo_dir) + (
        os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
    )

    try:
        res = subprocess.run(
            [sys.executable, "-m", "pytest", "-q", "-o", "cache_dir=/tmp/agent_fleet_eval_cache", str(golden_path)],
            cwd=repo_dir,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
        combined = f"{res.stdout}\n{res.stderr}".strip()
        passed, total = parse_pytest_counts(combined)
        if total == 0 and res.returncode == 0:
            passed, total = 1, 1
        return passed, total, res.returncode, combined
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        stderr = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return 0, 1, -1, f"Golden tests timed out after {timeout}s.\n{stdout}\n{stderr}".strip()
    except OSError as exc:
        return 0, 1, -1, f"Failed to run golden tests: {exc}"
    finally:
        if golden_path.exists():
            golden_path.unlink()


def score_case(
    *,
    merge_succeeded: bool,
    expected_files_present: int,
    expected_files_total: int,
    golden_passed: int,
    golden_total: int,
    golden_returncode: int,
    iterations_used: int,
    max_iterations: int,
) -> float:
    """Computes a normalized composite score in [0.0, 1.0] for an eval case."""
    merge_score = 1.0 if merge_succeeded else 0.0

    files_score = (
        expected_files_present / expected_files_total
        if expected_files_total > 0
        else 1.0
    )

    if golden_total > 0:
        golden_score = golden_passed / golden_total
    else:
        golden_score = 1.0 if golden_returncode == 0 else 0.0

    if merge_succeeded and max_iterations > 0:
        effective_iters = max(1, iterations_used)
        efficiency_score = max(0.0, 1.0 - (effective_iters - 1) / max_iterations)
    else:
        efficiency_score = 0.0

    score = (
        WEIGHT_MERGE * merge_score
        + WEIGHT_FILES * files_score
        + WEIGHT_GOLDEN * golden_score
        + WEIGHT_EFFICIENCY * efficiency_score
    )
    return round(max(0.0, min(1.0, score)), 6)
