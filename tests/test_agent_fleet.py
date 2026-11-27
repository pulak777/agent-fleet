"""Unit and integration tests for the agent_fleet package."""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import tempfile
import types as py_types
import unittest
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest import mock

# Ensure project root is importable
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))


def _install_adk_stubs_if_missing() -> None:
    """Installs minimal google.adk / google.genai stubs when ADK is not installed."""
    try:
        import google.adk  # noqa: F401
        import google.genai  # noqa: F401
        return
    except ImportError:
        pass

    google_mod = sys.modules.setdefault("google", py_types.ModuleType("google"))

    genai_mod = py_types.ModuleType("google.genai")
    genai_types_mod = py_types.ModuleType("google.genai.types")

    @dataclass
    class Part:
        text: Optional[str] = None

    @dataclass
    class Content:
        role: str = "model"
        parts: List[Part] = field(default_factory=list)

    genai_types_mod.Part = Part
    genai_types_mod.Content = Content
    genai_mod.types = genai_types_mod
    google_mod.genai = genai_mod

    adk_mod = py_types.ModuleType("google.adk")
    adk_agents_mod = py_types.ModuleType("google.adk.agents")
    adk_cb_mod = py_types.ModuleType("google.adk.agents.callback_context")
    adk_inv_mod = py_types.ModuleType("google.adk.agents.invocation_context")
    adk_events_mod = py_types.ModuleType("google.adk.events")
    adk_models_mod = py_types.ModuleType("google.adk.models")
    adk_litellm_mod = py_types.ModuleType("google.adk.models.lite_llm")

    class BaseAgent:
        def __init__(self, **kwargs: Any):
            for key, value in kwargs.items():
                setattr(self, key, value)

    class LlmAgent(BaseAgent):
        pass

    class LoopAgent(BaseAgent):
        pass

    class ParallelAgent(BaseAgent):
        pass

    class SequentialAgent(BaseAgent):
        pass

    class CallbackContext:
        def __init__(self, state: Optional[Dict[str, Any]] = None):
            self.state: Dict[str, Any] = state if state is not None else {}

    class InvocationContext:
        def __init__(self, state: Optional[Dict[str, Any]] = None):
            self.session = py_types.SimpleNamespace(state=state if state is not None else {})

    @dataclass
    class EventActions:
        escalate: bool = False
        state_delta: Dict[str, Any] = field(default_factory=dict)

    @dataclass
    class Event:
        author: str = ""
        content: Optional[Content] = None
        actions: EventActions = field(default_factory=EventActions)

    class LiteLlm:
        def __init__(self, model: str, **kwargs: Any):
            self.model = model
            self.kwargs = kwargs

    adk_agents_mod.BaseAgent = BaseAgent
    adk_agents_mod.LlmAgent = LlmAgent
    adk_agents_mod.LoopAgent = LoopAgent
    adk_agents_mod.ParallelAgent = ParallelAgent
    adk_agents_mod.SequentialAgent = SequentialAgent
    adk_cb_mod.CallbackContext = CallbackContext
    adk_inv_mod.InvocationContext = InvocationContext
    adk_events_mod.Event = Event
    adk_events_mod.EventActions = EventActions
    adk_litellm_mod.LiteLlm = LiteLlm

    sys.modules["google.genai"] = genai_mod
    sys.modules["google.genai.types"] = genai_types_mod
    sys.modules["google.adk"] = adk_mod
    sys.modules["google.adk.agents"] = adk_agents_mod
    sys.modules["google.adk.agents.callback_context"] = adk_cb_mod
    sys.modules["google.adk.agents.invocation_context"] = adk_inv_mod
    sys.modules["google.adk.events"] = adk_events_mod
    sys.modules["google.adk.models"] = adk_models_mod
    sys.modules["google.adk.models.lite_llm"] = adk_litellm_mod


_install_adk_stubs_if_missing()

from agent_fleet.callbacks import (  # noqa: E402
    STATE_LOOP_ITERATION,
    STATE_MERGE_SUCCEEDED,
    STATE_RAW_FAILURE_LOG,
    STATE_REVIEW_FEEDBACK,
    make_post_loop_cleanup_callback,
    reset_loop_state_callback,
    skip_diagnostician_if_merged,
)
from agent_fleet.config import configure_litellm_env, load_config  # noqa: E402
from agent_fleet.git_utils import branch_exists, detect_default_branch, run_git  # noqa: E402
from agent_fleet.merge_gate import GitMergeGateAgent  # noqa: E402
from agent_fleet.tools import make_worktree_tools, resolve_safe_path  # noqa: E402
import fleet  # noqa: E402


def _init_git_repo_with_worktrees(root: Path, default_branch: str = "master"):
    repo = root / "workspace"
    wt_a = root / "worktrees" / "worker-a"
    wt_b = root / "worktrees" / "worker-b"
    repo.mkdir(parents=True)
    wt_a.parent.mkdir(parents=True)

    run_git(repo, "init", "-b", default_branch, check=True)
    run_git(repo, "config", "user.email", "test@example.com", check=True)
    run_git(repo, "config", "user.name", "Test Bot", check=True)
    (repo / "README.md").write_text("# test repo\n", encoding="utf-8")
    run_git(repo, "add", "README.md", check=True)
    run_git(repo, "commit", "-m", "chore: initial commit", check=True)

    run_git(repo, "worktree", "add", "-b", "agent/worker-a", str(wt_a), check=True)
    run_git(repo, "worktree", "add", "-b", "agent/worker-b", str(wt_b), check=True)
    return repo, wt_a, wt_b


class TestConfig(unittest.TestCase):
    def test_load_config_respects_env_and_does_not_clobber_openai_env(self):
        with mock.patch.dict(
            os.environ,
            {
                "FLEET_MAX_ITERATIONS": "5",
                "FLEET_BASE_BRANCH": "develop",
                "OPENAI_API_BASE": "http://custom:9999/v1",
            },
            clear=False,
        ):
            cfg = load_config(PROJECT_ROOT)
            self.assertEqual(cfg.max_iterations, 5)
            self.assertEqual(cfg.base_branch, "develop")
            configure_litellm_env(cfg)
            self.assertEqual(os.environ["OPENAI_API_BASE"], "http://custom:9999/v1")

    def test_invalid_env_int_raises(self):
        with mock.patch.dict(os.environ, {"FLEET_MAX_ITERATIONS": "0"}, clear=False):
            with self.assertRaises(ValueError):
                load_config(PROJECT_ROOT)


class TestWorktreeTools(unittest.TestCase):
    def test_resolve_safe_path_blocks_sibling_prefix_and_git(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            wt = base / "worker-a"
            sibling = base / "worker-a-evil"
            wt.mkdir()
            sibling.mkdir()

            self.assertEqual(
                resolve_safe_path(wt, "src/app.py"),
                (wt / "src" / "app.py").resolve(),
            )
            with self.assertRaises(ValueError):
                resolve_safe_path(wt, "../worker-a-evil/pwn.py")
            with self.assertRaises(ValueError):
                resolve_safe_path(wt, "/etc/passwd")
            with self.assertRaises(ValueError):
                resolve_safe_path(wt, ".git")
            with self.assertRaises(ValueError):
                resolve_safe_path(wt, ".git/config")
            with self.assertRaises(ValueError):
                resolve_safe_path(wt, "")

    def test_file_tools_list_run_timeout_and_commit_excludes_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, wt_a, _ = _init_git_repo_with_worktrees(Path(tmp), default_branch="master")
            tools = {fn.__name__: fn for fn in make_worktree_tools(wt_a, "agent/worker-a", test_timeout=1)}

            # write + read + list
            self.assertEqual(tools["write_file"]("pkg/mod.py", "x = 1\n")["status"], "success")
            self.assertEqual(tools["read_file"]("pkg/mod.py")["content"], "x = 1\n")
            self.assertEqual(tools["read_file"]("pkg")["status"], "error")
            self.assertEqual(tools["read_file"]("missing.py")["status"], "error")

            # Create cache artifacts that should be ignored by list_files and commit_worktree
            cache_dir = wt_a / "pkg" / "__pycache__"
            cache_dir.mkdir(parents=True)
            (cache_dir / "mod.cpython-313.pyc").write_bytes(b"bytecode")
            pytest_cache = wt_a / ".pytest_cache"
            pytest_cache.mkdir()
            (pytest_cache / "README.md").write_text("cache", encoding="utf-8")

            listed = tools["list_files"]()
            self.assertEqual(listed["status"], "success")
            self.assertIn("pkg/mod.py", listed["files"])
            self.assertNotIn("pkg/__pycache__/mod.cpython-313.pyc", listed["files"])

            # commit excludes cache artifacts
            commit_res = tools["commit_worktree"]("feat: add mod")
            self.assertEqual(commit_res["status"], "committed")
            committed_files = run_git(wt_a, "show", "--name-only", "--pretty=format:", "HEAD").stdout.splitlines()
            self.assertIn("pkg/mod.py", committed_files)
            self.assertFalse(any("__pycache__" in f or ".pytest_cache" in f for f in committed_files))

            # second commit with no new changes
            self.assertEqual(tools["commit_worktree"]("noop")["status"], "no_changes")

            # run_tests timeout does not crash
            timeout_res = tools["run_tests"](f'"{sys.executable}" -c "import time; time.sleep(3)"')
            self.assertEqual(timeout_res["status"], "timeout")
            self.assertEqual(timeout_res["returncode"], -1)


class TestGitMergeGateAndCallbacks(unittest.TestCase):
    def _run_gate(self, gate: GitMergeGateAgent, state: Dict[str, Any]):
        ctx = py_types.SimpleNamespace(session=py_types.SimpleNamespace(state=state))

        async def _collect():
            events = []
            async for ev in gate._run_async_impl(ctx):
                events.append(ev)
            return events

        return asyncio.run(_collect())

    def test_green_merge_on_master_branch_and_worktree_sync(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, wt_a, wt_b = _init_git_repo_with_worktrees(Path(tmp), default_branch="master")
            self.assertEqual(detect_default_branch(repo), "master")

            tools_a = {fn.__name__: fn for fn in make_worktree_tools(wt_a, "agent/worker-a")}
            tools_b = {fn.__name__: fn for fn in make_worktree_tools(wt_b, "agent/worker-b")}

            tools_a["write_file"]("calc.py", "def add(a, b):\n    return a + b\n")
            tools_a["commit_worktree"]("feat: add calc")

            tools_b["write_file"](
                "test_calc.py",
                "import unittest\nfrom calc import add\n\n"
                "class T(unittest.TestCase):\n"
                "    def test_add(self):\n"
                "        self.assertEqual(add(2, 3), 5)\n",
            )
            tools_b["commit_worktree"]("test: add calc tests")

            gate = GitMergeGateAgent(
                name="git_merge_gate",
                repo_dir=repo,
                worktrees=(wt_a, wt_b),
                worker_branches=("agent/worker-a", "agent/worker-b"),
                test_command=f'"{sys.executable}" -m unittest discover -s . -p "test_*.py"',
                test_timeout=15,
            )

            state: Dict[str, Any] = {}
            events = self._run_gate(gate, state)
            self.assertEqual(len(events), 1)
            ev = events[0]
            self.assertTrue(ev.actions.escalate)
            self.assertEqual(ev.actions.state_delta[STATE_LOOP_ITERATION], 1)
            self.assertTrue(ev.actions.state_delta[STATE_MERGE_SUCCEEDED])
            self.assertEqual(ev.actions.state_delta[STATE_RAW_FAILURE_LOG], "")

            # Base branch promoted, staging deleted, worktrees synced
            self.assertTrue((repo / "calc.py").exists())
            self.assertTrue((repo / "test_calc.py").exists())
            self.assertFalse(branch_exists(repo, "agent/integration-staging"))
            self.assertTrue((wt_a / "test_calc.py").exists())
            self.assertTrue((wt_b / "calc.py").exists())

    def test_merge_conflict_resets_repo_and_reports_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, wt_a, wt_b = _init_git_repo_with_worktrees(Path(tmp), default_branch="main")
            tools_a = {fn.__name__: fn for fn in make_worktree_tools(wt_a, "agent/worker-a")}
            tools_b = {fn.__name__: fn for fn in make_worktree_tools(wt_b, "agent/worker-b")}

            tools_a["write_file"]("shared.py", "VALUE = 'A'\n")
            tools_a["commit_worktree"]("worker a edit")
            tools_b["write_file"]("shared.py", "VALUE = 'B'\n")
            tools_b["commit_worktree"]("worker b edit")

            gate = GitMergeGateAgent(
                name="git_merge_gate",
                repo_dir=repo,
                worktrees=(wt_a, wt_b),
                worker_branches=("agent/worker-a", "agent/worker-b"),
                test_command=f'"{sys.executable}" -c "pass"',
            )
            events = self._run_gate(gate, {})
            ev = events[0]
            self.assertFalse(ev.actions.escalate)
            self.assertFalse(ev.actions.state_delta[STATE_MERGE_SUCCEEDED])
            self.assertIn("merge conflict", ev.actions.state_delta[STATE_RAW_FAILURE_LOG].lower())
            self.assertFalse(branch_exists(repo, "agent/integration-staging"))
            self.assertFalse((repo / "shared.py").exists())

    def test_failing_and_timed_out_tests_do_not_promote(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, wt_a, wt_b = _init_git_repo_with_worktrees(Path(tmp), default_branch="master")
            tools_a = {fn.__name__: fn for fn in make_worktree_tools(wt_a, "agent/worker-a")}
            tools_a["write_file"]("broken.py", "x = 1\n")
            tools_a["commit_worktree"]("feat: broken")

            failing_gate = GitMergeGateAgent(
                name="git_merge_gate",
                repo_dir=repo,
                worktrees=(wt_a, wt_b),
                worker_branches=("agent/worker-a", "agent/worker-b"),
                test_command=f'"{sys.executable}" -c "import sys; print(\'BOOM\'); sys.exit(1)"',
                test_timeout=10,
            )
            ev_fail = self._run_gate(failing_gate, {})[0]
            self.assertFalse(ev_fail.actions.escalate)
            self.assertIn("BOOM", ev_fail.actions.state_delta[STATE_RAW_FAILURE_LOG])
            self.assertFalse((repo / "broken.py").exists())

            timeout_gate = GitMergeGateAgent(
                name="git_merge_gate",
                repo_dir=repo,
                worktrees=(wt_a, wt_b),
                worker_branches=("agent/worker-a", "agent/worker-b"),
                test_command=f'"{sys.executable}" -c "import time; time.sleep(3)"',
                test_timeout=1,
            )
            ev_timeout = self._run_gate(timeout_gate, {})[0]
            self.assertFalse(ev_timeout.actions.escalate)
            self.assertIn("timed out", ev_timeout.actions.state_delta[STATE_RAW_FAILURE_LOG].lower())
            self.assertFalse(branch_exists(repo, "agent/integration-staging"))

    def test_callbacks(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo, _, _ = _init_git_repo_with_worktrees(Path(tmp), default_branch="master")
            run_git(repo, "checkout", "-b", "agent/integration-staging", check=True)

            cb_ctx = py_types.SimpleNamespace(
                state={
                    STATE_LOOP_ITERATION: 3,
                    STATE_MERGE_SUCCEEDED: True,
                    STATE_RAW_FAILURE_LOG: "old err",
                    STATE_REVIEW_FEEDBACK: "old fb",
                }
            )
            self.assertIsNotNone(skip_diagnostician_if_merged(cb_ctx))

            reset_loop_state_callback(cb_ctx)
            self.assertEqual(cb_ctx.state[STATE_LOOP_ITERATION], 0)
            self.assertFalse(cb_ctx.state[STATE_MERGE_SUCCEEDED])
            self.assertEqual(cb_ctx.state[STATE_RAW_FAILURE_LOG], "")
            self.assertEqual(cb_ctx.state[STATE_REVIEW_FEEDBACK], "")
            self.assertIsNone(skip_diagnostician_if_merged(cb_ctx))

            cb_ctx.state[STATE_RAW_FAILURE_LOG] = "pytest failed"
            cleanup = make_post_loop_cleanup_callback(repo, None, "agent/integration-staging")
            report = cleanup(cb_ctx)
            self.assertIsNotNone(report)
            self.assertIn("`master` was left untouched", report.parts[0].text)
            self.assertFalse(branch_exists(repo, "agent/integration-staging"))


class TestFleetEntrypoint(unittest.TestCase):
    def test_extract_event_text_handles_multiple_parts(self):
        event = py_types.SimpleNamespace(
            content=py_types.SimpleNamespace(
                parts=[
                    py_types.SimpleNamespace(text=None, function_call={"name": "write_file"}),
                    py_types.SimpleNamespace(text="First line"),
                    py_types.SimpleNamespace(text="Second line"),
                ]
            )
        )
        self.assertEqual(fleet.extract_event_text(event), "First line\nSecond line")

    def test_parse_args(self):
        args = fleet.parse_args(["Build a parser", "--max-iterations", "5", "--base-branch", "master"])
        self.assertEqual(args.prompt, "Build a parser")
        self.assertEqual(args.max_iterations, 5)
        self.assertEqual(args.base_branch, "master")

    def test_build_fleet_and_root_agent_exports(self):
        import agent_fleet
        from agent_fleet.agents import build_fleet
        from agent_fleet.prompts import (
            DIAGNOSTICIAN_INSTRUCTION,
            PLANNER_INSTRUCTION,
            get_worker_a_instruction,
            get_worker_b_instruction,
        )

        # Prompt templates preserve ADK state placeholders and render branch names cleanly
        self.assertIn("Task A", PLANNER_INSTRUCTION)
        self.assertIn("{raw_failure_log?}", DIAGNOSTICIAN_INSTRUCTION)

        inst_a = get_worker_a_instruction("agent/worker-a")
        self.assertIn("agent/worker-a", inst_a)
        self.assertIn("{execution_plan}", inst_a)
        self.assertIn("{review_feedback?}", inst_a)

        inst_b = get_worker_b_instruction("agent/worker-b")
        self.assertIn("agent/worker-b", inst_b)
        self.assertIn("{execution_plan}", inst_b)
        self.assertIn("{review_feedback?}", inst_b)

        cfg = load_config(PROJECT_ROOT)
        built = build_fleet(cfg)
        self.assertEqual(built.name, "autonomous_hybrid_fleet")
        self.assertEqual(len(built.sub_agents), 2)
        self.assertEqual(fleet.root_agent.name, "autonomous_hybrid_fleet")
        self.assertEqual(agent_fleet.root_agent.name, "autonomous_hybrid_fleet")


if __name__ == "__main__":
    unittest.main()
