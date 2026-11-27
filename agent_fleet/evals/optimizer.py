"""LLM-powered prompt improver that analyzes round eval outputs to propose prompt edits."""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any, Dict, List, Optional, Protocol

from agent_fleet.config import FleetConfig, configure_litellm_env, load_config
from agent_fleet.prompts.bundle import REQUIRED_PLACEHOLDERS, PromptBundle
from agent_fleet.prompts.optimizer import OPTIMIZER_SYSTEM_PROMPT, build_optimizer_user_prompt

from .models import EvalSuiteResult, HillClimbRound, PromptProposal

_JSON_BLOCK_RE = re.compile(r"```(?:json)?\s*(\{.*?\})\s*```", re.DOTALL)


class PromptImprover(Protocol):
    """Protocol for proposing candidate prompt improvements from round outputs."""

    async def propose_improvement(
        self,
        *,
        current_prompts: PromptBundle,
        best_eval: EvalSuiteResult,
        history: List[HillClimbRound],
    ) -> PromptProposal: ...


def parse_optimizer_json(raw_text: str) -> PromptProposal:
    """Extracts and validates a PromptProposal from an LLM JSON response."""
    cleaned = (raw_text or "").strip()
    match = _JSON_BLOCK_RE.search(cleaned)
    if match:
        cleaned = match.group(1).strip()

    try:
        data: Dict[str, Any] = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        # Fallback: try slicing outermost JSON object
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start == -1 or end == -1 or end <= start:
            raise ValueError(f"Optimizer did not return valid JSON: {exc}") from exc
        data = json.loads(cleaned[start : end + 1])

    updated = data.get("updated_prompts")
    if not isinstance(updated, dict) or not updated:
        raise ValueError("Optimizer response missing non-empty `updated_prompts` object.")

    valid_keys = set(REQUIRED_PLACEHOLDERS.keys())
    filtered_updates = {
        k: v for k, v in updated.items() if k in valid_keys and isinstance(v, str) and v.strip()
    }
    if not filtered_updates:
        raise ValueError(
            f"Optimizer `updated_prompts` contained no valid prompt keys. Expected subset of {sorted(valid_keys)}."
        )

    targets = data.get("target_agents")
    if not isinstance(targets, list) or not targets:
        targets = list(filtered_updates.keys())

    hypothesis = str(data.get("hypothesis") or "Targeted prompt refinement based on round eval outputs.").strip()
    return PromptProposal(
        target_agents=tuple(str(t) for t in targets),
        hypothesis=hypothesis,
        updated_prompts=filtered_updates,
        raw_response=raw_text,
    )


class LiteLlmPromptImprover:
    """Calls the configured LiteLLM orchestrator model to evolve agent prompts between rounds."""

    def __init__(
        self,
        config: Optional[FleetConfig] = None,
        model: Optional[str] = None,
        temperature: float = 0.4,
    ):
        self.config = config or load_config()
        self.model = model or self.config.orchestrator_model
        self.temperature = temperature

    def _call_model_sync(self, user_prompt: str) -> str:
        import litellm

        configure_litellm_env(self.config)
        response = litellm.completion(
            model=self.model,
            api_base=self.config.openai_api_base,
            api_key=self.config.openai_api_key,
            temperature=self.temperature,
            messages=[
                {"role": "system", "content": OPTIMIZER_SYSTEM_PROMPT},
                {"role": "user", "content": user_prompt},
            ],
        )
        return response.choices[0].message.content or ""

    async def propose_improvement(
        self,
        *,
        current_prompts: PromptBundle,
        best_eval: EvalSuiteResult,
        history: List[HillClimbRound],
    ) -> PromptProposal:
        user_prompt = build_optimizer_user_prompt(
            current_prompts=current_prompts.to_dict(),
            best_eval_summary=best_eval.to_optimizer_summary(),
            round_history=[r.to_history_entry() for r in history],
        )
        raw = await asyncio.to_thread(self._call_model_sync, user_prompt)
        return parse_optimizer_json(raw)
