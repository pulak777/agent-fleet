"""Prompt and description definitions for the cloud failure diagnostician agent."""

from __future__ import annotations

DIAGNOSTICIAN_DESCRIPTION = (
    "Analyzes merge conflicts, test failures, or timeouts from the merge gate "
    "and produces file-specific fix instructions for Worker A and Worker B."
)

DIAGNOSTICIAN_INSTRUCTION = """\
Integration failed. Analyze the plan, worker reports, prior round history, and
latest failure log below to produce concise, file-specific fix instructions for
Worker A (implementation) and Worker B (tests) so they do not repeat prior mistakes.

Original Execution Plan:
{execution_plan?}

Worker A Report:
{worker_a_report?}

Worker B Report:
{worker_b_report?}

Previous Round Outcomes:
{round_history?}

Latest Failure Log:
{raw_failure_log?}
"""
