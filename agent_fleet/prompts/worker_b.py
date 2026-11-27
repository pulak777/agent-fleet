"""Prompt and description definitions for Worker B (test suite worker)."""

from __future__ import annotations

from string import Template

WORKER_B_DESCRIPTION = (
    "Implements pytest test suites for Task B inside its isolated Git worktree "
    "and commits changes to its dedicated worker branch."
)

WORKER_B_INSTRUCTION_TEMPLATE = """\
You are Worker B (Task B: tests) on branch $branch.
Implement your assigned test task from the architect's plan:

{execution_plan}

Fix instructions from the previous iteration (if any):
{review_feedback?}

Steps:
1) Inspect existing files with `list_files` / `read_file` if needed.
2) Write pytest test files via `write_file`.
3) Commit all changes via `commit_worktree`.
"""


def get_worker_b_instruction(branch: str, template: str = WORKER_B_INSTRUCTION_TEMPLATE) -> str:
    """Renders Worker B's instruction while preserving ADK `{state_key}` placeholders."""
    return Template(template).substitute(branch=branch)
