"""Configuration and environment helpers for the autonomous agent fleet."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

DEFAULT_PROMPT = (
    "Create `math_utils.py` implementing `fibonacci(n)` and `is_prime(n)` with "
    "input validation, and `test_math_utils.py` covering edge cases."
)


@dataclass(frozen=True)
class FleetConfig:
    """Centralized configuration for paths, branches, models, and runtime limits."""

    base_dir: Path
    main_repo: Path
    worktree_a: Path
    worktree_b: Path
    base_branch: Optional[str] = None
    staging_branch: str = "agent/integration-staging"
    worker_a_branch: str = "agent/worker-a"
    worker_b_branch: str = "agent/worker-b"
    orchestrator_model: str = "openai/orchestrator"
    worker_model: str = "openai/coder-local"
    openai_api_base: str = "http://127.0.0.1:4000/v1"
    openai_api_key: str = "sk-local-fleet-key"
    test_command: str = "pytest"
    worker_test_timeout: int = 30
    gate_test_timeout: int = 60
    max_iterations: int = 3
    app_name: str = "hybrid_fleet"
    default_user_id: str = "dev"
    traces_dir: Optional[Path] = None
    capture_traces: bool = True


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"Environment variable {name} must be an integer, got {raw!r}") from exc
    if value <= 0:
        raise ValueError(f"Environment variable {name} must be positive, got {value}")
    return value


def load_config(base_dir: Optional[Path] = None) -> FleetConfig:
    """Builds a FleetConfig from defaults and optional FLEET_* environment variables."""
    root = (base_dir or Path(__file__).resolve().parent.parent).resolve()
    return FleetConfig(
        base_dir=root,
        main_repo=Path(os.environ.get("FLEET_MAIN_REPO", root / "workspace")).resolve(),
        worktree_a=Path(
            os.environ.get("FLEET_WORKTREE_A", root / "worktrees" / "worker-a")
        ).resolve(),
        worktree_b=Path(
            os.environ.get("FLEET_WORKTREE_B", root / "worktrees" / "worker-b")
        ).resolve(),
        base_branch=os.environ.get("FLEET_BASE_BRANCH") or None,
        staging_branch=os.environ.get("FLEET_STAGING_BRANCH", "agent/integration-staging"),
        worker_a_branch=os.environ.get("FLEET_WORKER_A_BRANCH", "agent/worker-a"),
        worker_b_branch=os.environ.get("FLEET_WORKER_B_BRANCH", "agent/worker-b"),
        orchestrator_model=os.environ.get("FLEET_ORCHESTRATOR_MODEL", "openai/orchestrator"),
        worker_model=os.environ.get("FLEET_WORKER_MODEL", "openai/coder-local"),
        openai_api_base=os.environ.get("FLEET_API_BASE", "http://127.0.0.1:4000/v1"),
        openai_api_key=os.environ.get("FLEET_API_KEY", "sk-local-fleet-key"),
        test_command=os.environ.get("FLEET_TEST_COMMAND", "pytest"),
        worker_test_timeout=_env_int("FLEET_WORKER_TEST_TIMEOUT", 30),
        gate_test_timeout=_env_int("FLEET_GATE_TEST_TIMEOUT", 60),
        max_iterations=_env_int("FLEET_MAX_ITERATIONS", 3),
        traces_dir=Path(
            os.environ.get("FLEET_TRACES_DIR", root / "eval_runs" / "traces")
        ).resolve(),
        capture_traces=_env_bool("FLEET_CAPTURE_TRACES", True),
    )


def configure_litellm_env(config: FleetConfig) -> None:
    """Sets LiteLLM proxy defaults without clobbering explicit user environment variables."""
    os.environ.setdefault("OPENAI_API_BASE", config.openai_api_base)
    os.environ.setdefault("OPENAI_API_KEY", config.openai_api_key)
