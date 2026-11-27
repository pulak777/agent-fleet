"""ADK lifecycle callbacks for state hygiene, short-circuiting, and post-loop cleanup."""

from __future__ import annotations

from pathlib import Path
from typing import Callable, Optional

from google.adk.agents.callback_context import CallbackContext
from google.genai import types

from .git_utils import detect_default_branch, reset_to_base_and_delete_staging

STATE_LOOP_ITERATION = "loop_iteration"
STATE_MERGE_SUCCEEDED = "merge_succeeded"
STATE_RAW_FAILURE_LOG = "raw_failure_log"
STATE_REVIEW_FEEDBACK = "review_feedback"
STATE_ROUND_HISTORY = "round_history"


def reset_loop_state_callback(callback_context: CallbackContext) -> Optional[types.Content]:
    """Clears per-run loop state so repeated turns in the same session start cleanly."""
    callback_context.state[STATE_LOOP_ITERATION] = 0
    callback_context.state[STATE_MERGE_SUCCEEDED] = False
    callback_context.state[STATE_RAW_FAILURE_LOG] = ""
    callback_context.state[STATE_REVIEW_FEEDBACK] = ""
    callback_context.state[STATE_ROUND_HISTORY] = ""
    return None


def skip_diagnostician_if_merged(callback_context: CallbackContext) -> Optional[types.Content]:
    """Skips calling the cloud diagnostician when GitMergeGateAgent already merged cleanly."""
    if callback_context.state.get(STATE_MERGE_SUCCEEDED):
        return types.Content(
            role="model",
            parts=[types.Part(text="Merge complete; skipping failure diagnosis.")],
        )
    return None


def make_post_loop_cleanup_callback(
    repo_dir: Path,
    base_branch: Optional[str],
    staging_branch: str,
) -> Callable[[CallbackContext], Optional[types.Content]]:
    """Creates an after-loop callback that restores the base branch and reports halted runs."""

    def post_loop_cleanup_callback(callback_context: CallbackContext) -> Optional[types.Content]:
        resolved_base = detect_default_branch(repo_dir, base_branch)
        reset_to_base_and_delete_staging(repo_dir, resolved_base, staging_branch)

        if not callback_context.state.get(STATE_MERGE_SUCCEEDED):
            last_error = callback_context.state.get(STATE_RAW_FAILURE_LOG) or "Unknown error"
            return types.Content(
                role="model",
                parts=[
                    types.Part(
                        text=(
                            "### Fleet Halted: Max Iterations Reached Without Clean Merge\n"
                            f"`{resolved_base}` was left untouched. Last failure log:\n\n"
                            f"```text\n{last_error}\n```"
                        )
                    )
                ],
            )
        return None

    return post_loop_cleanup_callback
