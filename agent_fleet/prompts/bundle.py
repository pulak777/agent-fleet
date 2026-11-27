"""Prompt bundle representation, validation, loading, and persistence helpers."""

from __future__ import annotations

from dataclasses import dataclass, replace
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from .diagnostician import DIAGNOSTICIAN_DESCRIPTION, DIAGNOSTICIAN_INSTRUCTION
from .planner import PLANNER_DESCRIPTION, PLANNER_INSTRUCTION
from .worker_a import WORKER_A_DESCRIPTION, WORKER_A_INSTRUCTION_TEMPLATE
from .worker_b import WORKER_B_DESCRIPTION, WORKER_B_INSTRUCTION_TEMPLATE

REQUIRED_PLACEHOLDERS: Dict[str, Tuple[str, ...]] = {
    "planner_instruction": (),
    "worker_a_instruction_template": ("$branch", "{execution_plan}", "{review_feedback?}"),
    "worker_b_instruction_template": ("$branch", "{execution_plan}", "{review_feedback?}"),
    "diagnostician_instruction": ("{raw_failure_log?}",),
}


@dataclass(frozen=True)
class PromptBundle:
    """Immutable snapshot of all LLM agent prompt templates in the fleet."""

    planner_instruction: str
    worker_a_instruction_template: str
    worker_b_instruction_template: str
    diagnostician_instruction: str

    def to_dict(self) -> Dict[str, str]:
        return {
            "planner_instruction": self.planner_instruction,
            "worker_a_instruction_template": self.worker_a_instruction_template,
            "worker_b_instruction_template": self.worker_b_instruction_template,
            "diagnostician_instruction": self.diagnostician_instruction,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, str]) -> "PromptBundle":
        return cls(
            planner_instruction=data["planner_instruction"],
            worker_a_instruction_template=data["worker_a_instruction_template"],
            worker_b_instruction_template=data["worker_b_instruction_template"],
            diagnostician_instruction=data["diagnostician_instruction"],
        )

    def with_updates(self, updates: Dict[str, str]) -> "PromptBundle":
        valid_keys = set(REQUIRED_PLACEHOLDERS.keys())
        filtered = {k: v for k, v in updates.items() if k in valid_keys and isinstance(v, str)}
        return replace(self, **filtered)


def load_current_prompts() -> PromptBundle:
    """Loads the active prompts from the `agent_fleet.prompts` package."""
    return PromptBundle(
        planner_instruction=PLANNER_INSTRUCTION,
        worker_a_instruction_template=WORKER_A_INSTRUCTION_TEMPLATE,
        worker_b_instruction_template=WORKER_B_INSTRUCTION_TEMPLATE,
        diagnostician_instruction=DIAGNOSTICIAN_INSTRUCTION,
    )


def validate_prompt_bundle(bundle: PromptBundle) -> List[str]:
    """Returns a list of validation errors (empty list means valid)."""
    errors: List[str] = []
    values = bundle.to_dict()
    for field_name, required_tokens in REQUIRED_PLACEHOLDERS.items():
        text = values[field_name]
        if not text or not text.strip():
            errors.append(f"{field_name} must be non-empty.")
            continue
        for token in required_tokens:
            if token not in text:
                errors.append(f"{field_name} is missing required placeholder {token!r}.")
    return errors


def _format_python_string(text: str) -> str:
    """Formats a prompt as a valid Python literal safe for module source code."""
    return repr(text)


def write_prompts_to_files(
    bundle: PromptBundle,
    prompts_dir: Optional[Path] = None,
) -> List[Path]:
    """Persists a validated PromptBundle back into the individual ADK prompt modules."""
    errors = validate_prompt_bundle(bundle)
    if errors:
        raise ValueError("Refusing to write invalid PromptBundle: " + "; ".join(errors))

    target_dir = (prompts_dir or Path(__file__).resolve().parent).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)

    files: Dict[str, str] = {
        "planner.py": (
            '"""Prompt and description definitions for the Lead Architect planner agent."""\n\n'
            "from __future__ import annotations\n\n"
            f"PLANNER_DESCRIPTION = {_format_python_string(PLANNER_DESCRIPTION)}\n\n"
            f"PLANNER_INSTRUCTION = {_format_python_string(bundle.planner_instruction)}\n"
        ),
        "worker_a.py": (
            '"""Prompt and description definitions for Worker A (implementation worker)."""\n\n'
            "from __future__ import annotations\n\n"
            "from string import Template\n\n"
            f"WORKER_A_DESCRIPTION = {_format_python_string(WORKER_A_DESCRIPTION)}\n\n"
            f"WORKER_A_INSTRUCTION_TEMPLATE = {_format_python_string(bundle.worker_a_instruction_template)}\n\n\n"
            "def get_worker_a_instruction(branch: str, template: str = WORKER_A_INSTRUCTION_TEMPLATE) -> str:\n"
            '    """Renders Worker A\'s instruction while preserving ADK `{state_key}` placeholders."""\n'
            "    return Template(template).substitute(branch=branch)\n"
        ),
        "worker_b.py": (
            '"""Prompt and description definitions for Worker B (test suite worker)."""\n\n'
            "from __future__ import annotations\n\n"
            "from string import Template\n\n"
            f"WORKER_B_DESCRIPTION = {_format_python_string(WORKER_B_DESCRIPTION)}\n\n"
            f"WORKER_B_INSTRUCTION_TEMPLATE = {_format_python_string(bundle.worker_b_instruction_template)}\n\n\n"
            "def get_worker_b_instruction(branch: str, template: str = WORKER_B_INSTRUCTION_TEMPLATE) -> str:\n"
            '    """Renders Worker B\'s instruction while preserving ADK `{state_key}` placeholders."""\n'
            "    return Template(template).substitute(branch=branch)\n"
        ),
        "diagnostician.py": (
            '"""Prompt and description definitions for the cloud failure diagnostician agent."""\n\n'
            "from __future__ import annotations\n\n"
            f"DIAGNOSTICIAN_DESCRIPTION = {_format_python_string(DIAGNOSTICIAN_DESCRIPTION)}\n\n"
            f"DIAGNOSTICIAN_INSTRUCTION = {_format_python_string(bundle.diagnostician_instruction)}\n"
        ),
    }

    written: List[Path] = []
    for filename, content in files.items():
        path = target_dir / filename
        path.write_text(content, encoding="utf-8")
        written.append(path)
    return written
