"""Git helper utilities with explicit error checking and safe branch handling."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Optional

# Excluded when workers stage changes so generated Python/pytest caches never cause merge conflicts.
IGNORED_COMMIT_PATHSPECS = (
    ":(exclude)__pycache__",
    ":(exclude,glob)**/__pycache__/**",
    ":(exclude)*.pyc",
    ":(exclude,glob)**/*.pyc",
    ":(exclude)*.pyo",
    ":(exclude,glob)**/*.pyo",
    ":(exclude).pytest_cache",
    ":(exclude,glob)**/.pytest_cache/**",
)


class GitError(RuntimeError):
    """Raised when a required git command fails or times out."""

    def __init__(self, message: str, returncode: int = -1, stdout: str = "", stderr: str = ""):
        super().__init__(message)
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def run_git(
    cwd: Path,
    *args: str,
    timeout: int = 30,
    check: bool = False,
) -> subprocess.CompletedProcess:
    """Runs a git command in `cwd`, optionally raising GitError on failure or timeout."""
    cmd = ["git", *args]
    try:
        res = subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        stderr = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        if check:
            raise GitError(
                f"git {' '.join(args)} timed out after {timeout}s",
                returncode=-1,
                stdout=stdout,
                stderr=stderr,
            ) from exc
        return subprocess.CompletedProcess(
            args=cmd,
            returncode=-1,
            stdout=stdout,
            stderr=f"{stderr}\nCommand timed out after {timeout}s".strip(),
        )
    except OSError as exc:
        if check:
            raise GitError(f"git {' '.join(args)} failed to launch: {exc}") from exc
        return subprocess.CompletedProcess(args=cmd, returncode=-1, stdout="", stderr=str(exc))

    if check and res.returncode != 0:
        detail = (res.stderr or res.stdout).strip()
        raise GitError(
            f"git {' '.join(args)} failed (exit {res.returncode}): {detail}",
            returncode=res.returncode,
            stdout=res.stdout,
            stderr=res.stderr,
        )
    return res


def branch_exists(repo_dir: Path, branch: str) -> bool:
    """Returns True if a local branch `branch` exists in `repo_dir`."""
    res = run_git(repo_dir, "show-ref", "--verify", "--quiet", f"refs/heads/{branch}")
    return res.returncode == 0


def detect_default_branch(repo_dir: Path, preferred: Optional[str] = None) -> str:
    """Detects the repository's base branch (`main`, `master`, or current HEAD)."""
    if preferred:
        return preferred
    for candidate in ("main", "master"):
        if branch_exists(repo_dir, candidate):
            return candidate
    head = run_git(repo_dir, "rev-parse", "--abbrev-ref", "HEAD")
    branch = head.stdout.strip()
    if head.returncode == 0 and branch and branch != "HEAD":
        return branch
    return "main"


def abort_merge_if_in_progress(repo_dir: Path) -> None:
    """Aborts an in-progress merge only when MERGE_HEAD is present."""
    check = run_git(repo_dir, "rev-parse", "-q", "--verify", "MERGE_HEAD")
    if check.returncode == 0:
        run_git(repo_dir, "merge", "--abort")


def reset_to_base_and_delete_staging(
    repo_dir: Path,
    base_branch: str,
    staging_branch: str,
    *,
    check_checkout: bool = False,
) -> None:
    """Aborts any active merge, switches to `base_branch`, and deletes `staging_branch` if present."""
    abort_merge_if_in_progress(repo_dir)
    run_git(repo_dir, "checkout", base_branch, check=check_checkout)
    if branch_exists(repo_dir, staging_branch):
        run_git(repo_dir, "branch", "-D", staging_branch, check=check_checkout)
