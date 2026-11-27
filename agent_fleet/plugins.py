"""ADK plugins for capturing live fleet execution traces for offline evals."""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from google.adk.agents.invocation_context import InvocationContext
from google.adk.plugins.base_plugin import BasePlugin
from google.genai import types

from .callbacks import (
    STATE_LOOP_ITERATION,
    STATE_MERGE_SUCCEEDED,
    STATE_RAW_FAILURE_LOG,
    STATE_REVIEW_FEEDBACK,
    STATE_ROUND_HISTORY,
)


def _extract_content_text(content: Optional[types.Content]) -> str:
    if not content or not getattr(content, "parts", None):
        return ""
    return "\n".join(part.text for part in content.parts if getattr(part, "text", None))


class TraceCapturePlugin(BasePlugin):
    """
    ADK BasePlugin that logs live fleet runs (prompt, plan, worker reports,
    merge outcome, failure logs, and round history) to JSON trace files.

    Traces feed the offline eval & hill-climbing flywheel without mutating
    production prompts during live runs.
    """

    def __init__(self, traces_dir: Path, name: str = "trace_capture_plugin"):
        super().__init__(name=name)
        self.traces_dir = traces_dir.resolve()
        self._start_times: Dict[str, float] = {}
        self._prompts: Dict[str, str] = {}
        self._errors: Dict[str, str] = {}
        self.last_trace_path: Optional[Path] = None

    async def before_run_callback(
        self, *, invocation_context: InvocationContext
    ) -> Optional[types.Content]:
        inv_id = invocation_context.invocation_id
        self._start_times[inv_id] = time.monotonic()
        self._prompts[inv_id] = _extract_content_text(
            getattr(invocation_context, "user_content", None)
        )
        return None

    async def on_run_error_callback(
        self, *, invocation_context: InvocationContext, error: Exception
    ) -> Optional[types.Content]:
        inv_id = invocation_context.invocation_id
        self._errors[inv_id] = f"{type(error).__name__}: {error}"
        return None

    async def after_run_callback(
        self, *, invocation_context: InvocationContext
    ) -> None:
        inv_id = invocation_context.invocation_id
        started = self._start_times.pop(inv_id, None)
        duration = round(time.monotonic() - started, 2) if started is not None else 0.0
        prompt = self._prompts.pop(inv_id, "")
        error = self._errors.pop(inv_id, "")

        session = getattr(invocation_context, "session", None)
        session_id = getattr(session, "id", "unknown")
        state = getattr(session, "state", {}) or {}

        ts = datetime.now(timezone.utc)
        record: Dict[str, Any] = {
            "timestamp_utc": ts.isoformat(),
            "invocation_id": inv_id,
            "session_id": session_id,
            "duration_seconds": duration,
            "prompt": prompt,
            "merge_succeeded": bool(state.get(STATE_MERGE_SUCCEEDED, False)),
            "iterations_used": int(state.get(STATE_LOOP_ITERATION, 0)),
            "execution_plan": str(state.get("execution_plan", "")),
            "worker_a_report": str(state.get("worker_a_report", "")),
            "worker_b_report": str(state.get("worker_b_report", "")),
            "raw_failure_log": str(state.get(STATE_RAW_FAILURE_LOG, "")),
            "review_feedback": str(state.get(STATE_REVIEW_FEEDBACK, "")),
            "round_history": str(state.get(STATE_ROUND_HISTORY, "")),
            "error": error,
        }

        self.traces_dir.mkdir(parents=True, exist_ok=True)
        filename = f"trace_{ts.strftime('%Y%m%dT%H%M%SZ')}_{session_id}.json"
        out_path = self.traces_dir / filename
        out_path.write_text(json.dumps(record, indent=2), encoding="utf-8")
        self.last_trace_path = out_path


def load_captured_traces(
    traces_dir: Path,
    *,
    failed_only: bool = False,
) -> List[Dict[str, Any]]:
    """Loads saved live trace JSON files sorted newest-first."""
    if not traces_dir.exists():
        return []
    traces: List[Dict[str, Any]] = []
    for path in sorted(traces_dir.glob("trace_*.json"), reverse=True):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        data["_trace_file"] = str(path)
        if failed_only and data.get("merge_succeeded") and not data.get("error"):
            continue
        traces.append(data)
    return traces
