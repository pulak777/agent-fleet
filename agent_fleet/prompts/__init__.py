"""Centralized prompt package for all LLM agents in the fleet."""

from __future__ import annotations

from .bundle import (
    REQUIRED_PLACEHOLDERS,
    PromptBundle,
    load_current_prompts,
    validate_prompt_bundle,
    write_prompts_to_files,
)
from .diagnostician import DIAGNOSTICIAN_DESCRIPTION, DIAGNOSTICIAN_INSTRUCTION
from .optimizer import OPTIMIZER_SYSTEM_PROMPT, build_optimizer_user_prompt
from .planner import PLANNER_DESCRIPTION, PLANNER_INSTRUCTION
from .worker_a import (
    WORKER_A_DESCRIPTION,
    WORKER_A_INSTRUCTION_TEMPLATE,
    get_worker_a_instruction,
)
from .worker_b import (
    WORKER_B_DESCRIPTION,
    WORKER_B_INSTRUCTION_TEMPLATE,
    get_worker_b_instruction,
)

__all__ = [
    "REQUIRED_PLACEHOLDERS",
    "PromptBundle",
    "load_current_prompts",
    "validate_prompt_bundle",
    "write_prompts_to_files",
    "PLANNER_DESCRIPTION",
    "PLANNER_INSTRUCTION",
    "WORKER_A_DESCRIPTION",
    "WORKER_A_INSTRUCTION_TEMPLATE",
    "get_worker_a_instruction",
    "WORKER_B_DESCRIPTION",
    "WORKER_B_INSTRUCTION_TEMPLATE",
    "get_worker_b_instruction",
    "DIAGNOSTICIAN_DESCRIPTION",
    "DIAGNOSTICIAN_INSTRUCTION",
    "OPTIMIZER_SYSTEM_PROMPT",
    "build_optimizer_user_prompt",
]
