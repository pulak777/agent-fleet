"""Worktree-scoped tool definitions for coding worker agents."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from typing import Callable, List

from .git_utils import IGNORED_COMMIT_PATHSPECS, run_git

_SKIPPED_LIST_DIRS = {".git", "__pycache__", ".pytest_cache"}


def resolve_safe_path(worktree_dir: Path, rel_path: str) -> Path:
    """Resolves `rel_path` strictly inside `worktree_dir` and blocks `.git` access."""
    if not rel_path or not rel_path.strip():
        raise ValueError("Path must be non-empty.")

    root = worktree_dir.resolve()
    target = (root / rel_path).resolve()

    try:
        relative = target.relative_to(root)
    except ValueError as exc:
        raise ValueError(f"Path escape blocked: {rel_path}") from exc

    if ".git" in relative.parts:
        raise ValueError(f"Access to .git metadata is blocked: {rel_path}")

    return target


def _no_bytecode_env() -> dict:
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def make_worktree_tools(
    worktree_dir: Path,
    branch_name: str,
    test_timeout: int = 30,
) -> List[Callable]:
    """Creates file I/O, test runner, and git commit tools locked to a single worktree."""
    root = worktree_dir.resolve()

    def write_file(rel_path: str, content: str) -> dict:
        """Writes UTF-8 content to a file inside the worker's isolated Git worktree."""
        try:
            target = resolve_safe_path(root, rel_path)
            if target.exists() and target.is_dir():
                return {"status": "error", "message": f"Target is a directory: {rel_path}"}
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
            return {"status": "success", "path": rel_path}
        except Exception as exc:
            return {"status": "error", "message": str(exc)}

    def read_file(rel_path: str) -> dict:
        """Reads a UTF-8 text file inside the worker's isolated Git worktree."""
        try:
            target = resolve_safe_path(root, rel_path)
            if not target.exists():
                return {"status": "error", "message": f"File not found: {rel_path}"}
            if not target.is_file():
                return {"status": "error", "message": f"Not a regular file: {rel_path}"}
            return {"status": "success", "content": target.read_text(encoding="utf-8")}
        except Exception as exc:
            return {"status": "error", "message": str(exc)}

    def list_files(rel_dir: str = ".") -> dict:
        """Lists relative file paths inside the worker's isolated Git worktree."""
        try:
            base = resolve_safe_path(root, rel_dir)
            if not base.exists() or not base.is_dir():
                return {"status": "error", "message": f"Directory not found: {rel_dir}"}

            files: List[str] = []
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = sorted(d for d in dirnames if d not in _SKIPPED_LIST_DIRS)
                for filename in sorted(filenames):
                    full = Path(dirpath) / filename
                    files.append(full.relative_to(root).as_posix())
            return {"status": "success", "files": files}
        except Exception as exc:
            return {"status": "error", "message": str(exc)}

    def run_tests(command: str = "pytest") -> dict:
        """Runs tests or syntax checks inside the worker's isolated Git worktree."""
        if not command or not command.strip():
            return {
                "status": "error",
                "returncode": -1,
                "stdout": "",
                "stderr": "Command must be non-empty.",
            }
        try:
            res = subprocess.run(
                command,
                cwd=root,
                shell=True,
                capture_output=True,
                text=True,
                timeout=test_timeout,
                env=_no_bytecode_env(),
            )
            return {
                "status": "passed" if res.returncode == 0 else "failed",
                "returncode": res.returncode,
                "stdout": res.stdout[-2000:],
                "stderr": res.stderr[-2000:],
            }
        except subprocess.TimeoutExpired as exc:
            stdout = (
                exc.stdout.decode("utf-8", errors="replace")
                if isinstance(exc.stdout, bytes)
                else (exc.stdout or "")
            )
            stderr = (
                exc.stderr.decode("utf-8", errors="replace")
                if isinstance(exc.stderr, bytes)
                else (exc.stderr or "")
            )
            return {
                "status": "timeout",
                "returncode": -1,
                "stdout": stdout[-2000:],
                "stderr": f"Command timed out after {test_timeout}s.\n{stderr[-1800:]}".strip(),
            }
        except OSError as exc:
            return {
                "status": "error",
                "returncode": -1,
                "stdout": "",
                "stderr": str(exc),
            }

    def commit_worktree(message: str) -> dict:
        """Stages and commits all non-cache changes on the worker's branch."""
        commit_msg = (message or "").strip() or f"chore({branch_name}): update files"
        add_res = run_git(root, "add", "-A", "--", ".", *IGNORED_COMMIT_PATHSPECS)
        if add_res.returncode != 0:
            return {
                "status": "error",
                "branch": branch_name,
                "output": (add_res.stdout + add_res.stderr).strip(),
            }

        diff_check = run_git(root, "diff", "--cached", "--stat")
        if diff_check.returncode != 0:
            return {
                "status": "error",
                "branch": branch_name,
                "output": (diff_check.stdout + diff_check.stderr).strip(),
            }
        if not diff_check.stdout.strip():
            return {"status": "no_changes", "branch": branch_name}

        res = run_git(root, "commit", "-m", commit_msg)
        return {
            "status": "committed" if res.returncode == 0 else "error",
            "branch": branch_name,
            "output": (res.stdout + res.stderr).strip(),
        }

    return [write_file, read_file, list_files, run_tests, commit_worktree]
