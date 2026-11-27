"""CLI entrypoint and ADK `root_agent` export for the autonomous hybrid agent fleet."""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import replace
from typing import Any, Optional, Sequence
import uuid

from agent_fleet.config import DEFAULT_PROMPT, FleetConfig, load_config


def extract_event_text(event: Any) -> str:
    """Collects all non-empty text parts from an ADK event."""
    content = getattr(event, "content", None)
    parts = getattr(content, "parts", None) or []
    texts = [part.text for part in parts if getattr(part, "text", None)]
    return "\n".join(texts)


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the autonomous hybrid coding agent fleet.")
    parser.add_argument(
        "prompt",
        nargs="?",
        default=DEFAULT_PROMPT,
        help="Task prompt for the Lead Architect.",
    )
    parser.add_argument(
        "--max-iterations",
        type=int,
        default=None,
        help="Override max refinement loop iterations.",
    )
    parser.add_argument(
        "--test-command",
        type=str,
        default=None,
        help="Override the integration test command run by GitMergeGateAgent.",
    )
    parser.add_argument(
        "--base-branch",
        type=str,
        default=None,
        help="Override the Git base branch (auto-detected from workspace by default).",
    )
    parser.add_argument(
        "--session-id",
        type=str,
        default=None,
        help="Optional session identifier (defaults to a generated UUID).",
    )
    parser.add_argument(
        "--no-trace",
        action="store_true",
        help="Disable automatic live trace capture to eval_runs/traces/.",
    )
    return parser.parse_args(argv)


async def run_fleet(
    prompt: str,
    config: Optional[FleetConfig] = None,
    session_id: Optional[str] = None,
) -> None:
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from agent_fleet.agents import build_fleet
    from agent_fleet.plugins import TraceCapturePlugin

    cfg = config or load_config()
    agent = build_fleet(cfg)
    sid = session_id or f"run_{uuid.uuid4().hex[:8]}"

    plugins = []
    trace_plugin: Optional[TraceCapturePlugin] = None
    if cfg.capture_traces and cfg.traces_dir is not None:
        trace_plugin = TraceCapturePlugin(traces_dir=cfg.traces_dir)
        plugins.append(trace_plugin)

    session_service = InMemorySessionService()
    await session_service.create_session(
        app_name=cfg.app_name,
        user_id=cfg.default_user_id,
        session_id=sid,
    )
    runner = Runner(
        agent=agent,
        app_name=cfg.app_name,
        session_service=session_service,
        plugins=plugins or None,
    )

    content = types.Content(role="user", parts=[types.Part(text=prompt)])
    async for event in runner.run_async(
        user_id=cfg.default_user_id,
        session_id=sid,
        new_message=content,
    ):
        text = extract_event_text(event)
        if text:
            print(f"\n[{event.author}]:\n{text}")

    if trace_plugin and trace_plugin.last_trace_path:
        print(f"\n[TraceCapture]: Saved run trace to {trace_plugin.last_trace_path}")


def __getattr__(name: str) -> Any:
    """Lazily exposes `root_agent` for `adk web` and external imports."""
    if name == "root_agent":
        from agent_fleet.agents import build_fleet

        agent = build_fleet()
        globals()["root_agent"] = agent
        return agent
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


async def main(argv: Optional[Sequence[str]] = None) -> None:
    args = parse_args(argv)
    cfg = load_config()
    overrides = {}
    if args.max_iterations is not None:
        if args.max_iterations <= 0:
            raise SystemExit("--max-iterations must be a positive integer.")
        overrides["max_iterations"] = args.max_iterations
    if args.test_command is not None:
        overrides["test_command"] = args.test_command
    if args.base_branch is not None:
        overrides["base_branch"] = args.base_branch
    if args.no_trace:
        overrides["capture_traces"] = False
    if overrides:
        cfg = replace(cfg, **overrides)

    await run_fleet(prompt=args.prompt, config=cfg, session_id=args.session_id)


if __name__ == "__main__":
    asyncio.run(main())
