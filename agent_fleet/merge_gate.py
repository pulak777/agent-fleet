"""Deterministic ADK merge & integration test gate agent."""

from __future__ import annotations

import asyncio
import os
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import AsyncGenerator, List, Optional, Tuple

from google.adk.agents import BaseAgent
from google.adk.agents.invocation_context import InvocationContext
from google.adk.events import Event, EventActions
from google.genai import types

from .callbacks import (
    STATE_LOOP_ITERATION,
    STATE_MERGE_SUCCEEDED,
    STATE_RAW_FAILURE_LOG,
    STATE_ROUND_HISTORY,
)
from .git_utils import (
    GitError,
    detect_default_branch,
    reset_to_base_and_delete_staging,
    run_git,
)


@dataclass
class GateResult:
    """Outcome of a single merge-and-test gate execution."""

    succeeded: bool
    summary: str
    failure_log: str = ""
    warnings: List[str] = field(default_factory=list)


class GitMergeGateAgent(BaseAgent):
    """
    Deterministic ADK node: merges worker branches into staging, runs tests,
    promotes to the base branch + escalates out of LoopAgent on green, or records failure state.
    """

    repo_dir: Path
    worktrees: Tuple[Path, ...] = ()
    worker_branches: Tuple[str, ...] = ("agent/worker-a", "agent/worker-b")
    base_branch: Optional[str] = None
    staging_branch: str = "agent/integration-staging"
    test_command: str = "pytest"
    test_timeout: int = 60

    def _run_test_suite(self) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        return subprocess.run(
            self.test_command,
            cwd=self.repo_dir,
            shell=True,
            capture_output=True,
            text=True,
            timeout=self.test_timeout,
            env=env,
        )

    def _execute_gate(self, iteration: int) -> GateResult:
        target_base = detect_default_branch(self.repo_dir, self.base_branch)

        # 1. Clean reset of staging branch from base branch
        try:
            reset_to_base_and_delete_staging(
                self.repo_dir, target_base, self.staging_branch, check_checkout=True
            )
            run_git(self.repo_dir, "checkout", "-b", self.staging_branch, check=True)
        except GitError as exc:
            reset_to_base_and_delete_staging(self.repo_dir, target_base, self.staging_branch)
            return GateResult(
                succeeded=False,
                summary=f"[Gate] Failed to prepare staging branch (iter {iteration}).",
                failure_log=f"Iteration {iteration} Git staging setup failed:\n{exc}",
            )

        # 2. Merge all worker branches into staging
        for branch in self.worker_branches:
            merge_res = run_git(
                self.repo_dir, "merge", "--no-ff", branch, "-m", f"merge {branch}"
            )
            if merge_res.returncode != 0:
                conflict_diff = run_git(self.repo_dir, "diff").stdout[-2000:]
                reset_to_base_and_delete_staging(self.repo_dir, target_base, self.staging_branch)
                return GateResult(
                    succeeded=False,
                    summary=f"[Gate] Merge conflict on {branch} (iter {iteration}).",
                    failure_log=(
                        f"Iteration {iteration} Git merge conflict on {branch}:\n"
                        f"{merge_res.stdout}\n{merge_res.stderr}\nDiff:\n{conflict_diff}"
                    ),
                )

        # 3. Run unified test suite on merged staging branch
        try:
            test_res = self._run_test_suite()
        except subprocess.TimeoutExpired as exc:
            reset_to_base_and_delete_staging(self.repo_dir, target_base, self.staging_branch)
            stdout = (
                exc.stdout.decode("utf-8", errors="replace")
                if isinstance(exc.stdout, bytes)
                else (exc.stdout or "")
            )
            stderr = (
                exc.stderr.decode("utf-8", errors="replace")
                if isinstance(exc.stderr, bytes)
                else (exc.stderr or "")
            )
            return GateResult(
                succeeded=False,
                summary=f"[Gate] Integration tests timed out after {self.test_timeout}s (iter {iteration}).",
                failure_log=(
                    f"Iteration {iteration} test command `{self.test_command}` timed out after "
                    f"{self.test_timeout}s:\nSTDOUT:\n{stdout[-2500:]}\nSTDERR:\n{stderr[-2500:]}"
                ),
            )
        except OSError as exc:
            reset_to_base_and_delete_staging(self.repo_dir, target_base, self.staging_branch)
            return GateResult(
                succeeded=False,
                summary=f"[Gate] Failed to execute test command (iter {iteration}).",
                failure_log=(
                    f"Iteration {iteration} failed to run `{self.test_command}`: {exc}"
                ),
            )

        if test_res.returncode != 0:
            reset_to_base_and_delete_staging(self.repo_dir, target_base, self.staging_branch)
            return GateResult(
                succeeded=False,
                summary=f"[Gate] Integration tests failed (iter {iteration}).",
                failure_log=(
                    f"Iteration {iteration} `{self.test_command}` failed (exit {test_res.returncode}):\n"
                    f"STDOUT:\n{test_res.stdout[-2500:]}\nSTDERR:\n{test_res.stderr[-2500:]}"
                ),
            )

        # 4. Green build: fast-forward base branch and sync worktrees
        try:
            run_git(self.repo_dir, "checkout", target_base, check=True)
            run_git(self.repo_dir, "merge", "--ff-only", self.staging_branch, check=True)
            run_git(self.repo_dir, "branch", "-D", self.staging_branch, check=True)
        except GitError as exc:
            reset_to_base_and_delete_staging(self.repo_dir, target_base, self.staging_branch)
            return GateResult(
                succeeded=False,
                summary=f"[Gate] Tests passed but promotion to `{target_base}` failed (iter {iteration}).",
                failure_log=f"Iteration {iteration} failed to promote `{self.staging_branch}` to `{target_base}`:\n{exc}",
            )

        warnings: List[str] = []
        for wt in self.worktrees:
            sync_res = run_git(wt, "merge", target_base)
            if sync_res.returncode != 0:
                warnings.append(
                    f"Warning: failed to sync worktree {wt.name} with `{target_base}`: "
                    f"{(sync_res.stderr or sync_res.stdout).strip()}"
                )

        summary = f"[Gate] All tests passed on iteration {iteration}. Auto-merged to `{target_base}`."
        if warnings:
            summary = f"{summary}\n" + "\n".join(warnings)
        return GateResult(succeeded=True, summary=summary, warnings=warnings)

    async def _run_async_impl(
        self, ctx: InvocationContext
    ) -> AsyncGenerator[Event, None]:
        iteration = ctx.session.state.get(STATE_LOOP_ITERATION, 0) + 1
        result = await asyncio.to_thread(self._execute_gate, iteration)

        prev_history = ctx.session.state.get(STATE_ROUND_HISTORY, "")
        status_label = "PASSED" if result.succeeded else "FAILED"
        round_entry = f"- Round {iteration} [{status_label}]: {result.summary}"
        if result.failure_log:
            first_error_line = result.failure_log.strip().splitlines()[0][:240]
            round_entry = f"{round_entry} | {first_error_line}"
        updated_history = f"{prev_history}\n{round_entry}".strip() if prev_history else round_entry

        state_delta = {
            STATE_LOOP_ITERATION: iteration,
            STATE_MERGE_SUCCEEDED: result.succeeded,
            STATE_RAW_FAILURE_LOG: result.failure_log,
            STATE_ROUND_HISTORY: updated_history,
        }
        yield Event(
            author=self.name,
            actions=EventActions(
                escalate=result.succeeded,
                state_delta=state_delta,
            ),
            content=types.Content(
                role="model",
                parts=[types.Part(text=result.summary)],
            ),
        )
