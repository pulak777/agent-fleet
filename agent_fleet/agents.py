"""Agent assembly for the hybrid planner / parallel workers / merge gate / diagnostician fleet."""

from __future__ import annotations

from pathlib import Path
from typing import Optional

from google.adk.agents import LlmAgent, LoopAgent, ParallelAgent, SequentialAgent
from google.adk.models.lite_llm import LiteLlm

from .callbacks import (
    make_post_loop_cleanup_callback,
    reset_loop_state_callback,
    skip_diagnostician_if_merged,
)
from .config import FleetConfig, configure_litellm_env, load_config
from .merge_gate import GitMergeGateAgent
from .prompts import (
    DIAGNOSTICIAN_DESCRIPTION,
    PLANNER_DESCRIPTION,
    WORKER_A_DESCRIPTION,
    WORKER_B_DESCRIPTION,
    PromptBundle,
    get_worker_a_instruction,
    get_worker_b_instruction,
    load_current_prompts,
    validate_prompt_bundle,
)
from .tools import make_worktree_tools


def build_planner_agent(
    config: FleetConfig,
    instruction: Optional[str] = None,
) -> LlmAgent:
    """Builds the cloud architect agent that splits work into non-overlapping subtasks."""
    prompts = load_current_prompts()
    return LlmAgent(
        name="orchestrator_planner",
        description=PLANNER_DESCRIPTION,
        model=LiteLlm(model=config.orchestrator_model),
        instruction=instruction if instruction is not None else prompts.planner_instruction,
        output_key="execution_plan",
    )


def build_worker_agent(
    *,
    name: str,
    description: str,
    branch: str,
    worktree_dir: Path,
    instruction: str,
    output_key: str,
    config: FleetConfig,
) -> LlmAgent:
    """Builds a local coding worker locked to its own Git worktree."""
    return LlmAgent(
        name=name,
        description=description,
        model=LiteLlm(model=config.worker_model),
        instruction=instruction,
        tools=make_worktree_tools(
            worktree_dir=worktree_dir,
            branch_name=branch,
            test_timeout=config.worker_test_timeout,
        ),
        output_key=output_key,
    )


def build_diagnostician_agent(
    config: FleetConfig,
    instruction: Optional[str] = None,
) -> LlmAgent:
    """Builds the cloud diagnostician agent that runs only when the merge gate fails."""
    prompts = load_current_prompts()
    return LlmAgent(
        name="orchestrator_diagnostician",
        description=DIAGNOSTICIAN_DESCRIPTION,
        model=LiteLlm(model=config.orchestrator_model),
        before_agent_callback=skip_diagnostician_if_merged,
        instruction=instruction if instruction is not None else prompts.diagnostician_instruction,
        output_key="review_feedback",
    )


def build_fleet(
    config: Optional[FleetConfig] = None,
    prompts: Optional[PromptBundle] = None,
) -> SequentialAgent:
    """Constructs the complete autonomous hybrid fleet SequentialAgent."""
    cfg = config or load_config()
    bundle = prompts or load_current_prompts()
    errors = validate_prompt_bundle(bundle)
    if errors:
        raise ValueError("Invalid PromptBundle: " + "; ".join(errors))

    configure_litellm_env(cfg)

    planner_agent = build_planner_agent(cfg, instruction=bundle.planner_instruction)

    worker_a = build_worker_agent(
        name="worker_a",
        description=WORKER_A_DESCRIPTION,
        branch=cfg.worker_a_branch,
        worktree_dir=cfg.worktree_a,
        instruction=get_worker_a_instruction(
            cfg.worker_a_branch, template=bundle.worker_a_instruction_template
        ),
        output_key="worker_a_report",
        config=cfg,
    )

    worker_b = build_worker_agent(
        name="worker_b",
        description=WORKER_B_DESCRIPTION,
        branch=cfg.worker_b_branch,
        worktree_dir=cfg.worktree_b,
        instruction=get_worker_b_instruction(
            cfg.worker_b_branch, template=bundle.worker_b_instruction_template
        ),
        output_key="worker_b_report",
        config=cfg,
    )

    parallel_workers = ParallelAgent(
        name="local_coding_fleet",
        sub_agents=[worker_a, worker_b],
    )

    merge_gate = GitMergeGateAgent(
        name="git_merge_gate",
        repo_dir=cfg.main_repo,
        worktrees=(cfg.worktree_a, cfg.worktree_b),
        worker_branches=(cfg.worker_a_branch, cfg.worker_b_branch),
        base_branch=cfg.base_branch,
        staging_branch=cfg.staging_branch,
        test_command=cfg.test_command,
        test_timeout=cfg.gate_test_timeout,
    )

    diagnostician_agent = build_diagnostician_agent(
        cfg, instruction=bundle.diagnostician_instruction
    )

    refinement_loop = LoopAgent(
        name="self_improvement_loop",
        sub_agents=[parallel_workers, merge_gate, diagnostician_agent],
        max_iterations=cfg.max_iterations,
        before_agent_callback=reset_loop_state_callback,
        after_agent_callback=make_post_loop_cleanup_callback(
            repo_dir=cfg.main_repo,
            base_branch=cfg.base_branch,
            staging_branch=cfg.staging_branch,
        ),
    )

    return SequentialAgent(
        name="autonomous_hybrid_fleet",
        sub_agents=[planner_agent, refinement_loop],
    )
