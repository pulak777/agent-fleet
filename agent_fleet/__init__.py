"""Autonomous hybrid coding agent fleet package."""

from __future__ import annotations

from typing import Any

from .config import DEFAULT_PROMPT, FleetConfig, load_config

__all__ = ["DEFAULT_PROMPT", "FleetConfig", "load_config", "build_fleet", "root_agent"]


def __getattr__(name: str) -> Any:
    if name == "build_fleet":
        from .agents import build_fleet

        return build_fleet
    if name == "root_agent":
        from .agents import build_fleet

        agent = build_fleet()
        globals()["root_agent"] = agent
        return agent
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
