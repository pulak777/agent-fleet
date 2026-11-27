"""Prompt and description definitions for Worker A (implementation worker)."""

from __future__ import annotations

from string import Template

WORKER_A_DESCRIPTION = (
    "Implements production code for Task A inside its isolated Git worktree "
    "and commits changes to its dedicated worker branch."
)

WORKER_A_INSTRUCTION_TEMPLATE = """\
You are Worker A (Task A: implementation) on branch $branch.
Implement your assigned task from the architect's plan:

{execution_plan}

Fix instructions from the previous iteration (if any):
{review_feedback?}

Steps:
1) Inspect existing files with `list_files` / `read_file` if needed.
2) Write implementation files via `write_file`.
3) Run syntax or unit checks via `run_tests`.
4) Commit all changes via `commit_worktree`.
"""


def get_worker_a_instruction(branch: str, template: str = WORKER_A_INSTRUCTION_TEMPLATE) -> str:
    """Renders Worker A's instruction while preserving ADK `{state_key}` placeholders."""
    return Template(template).substitute(branch=branch)
