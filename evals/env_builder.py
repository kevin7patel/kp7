"""Isolated test-environment builder for kp7 Claude Code evals.

Creates a self-contained throwaway copy of the kp7 project (with node_modules
symlinked for speed) where CLAUDE.md, AGENTS.md, .claude/skills/*, scripts/*,
or any other project file can be easily overridden before invoking `claude -p`.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

# Directories / files excluded when cloning the repo into an isolated sandbox.
EXCLUDE_TOP = {
    ".git",
    ".data",
    ".artifacts",
    "node_modules",
    "dist",
    "coverage",
    "evals",
    "screenshots",
    "playwright-report",
    "test-results",
}


class TestWorkspace:
    """Represents one isolated, editable kp7 test environment."""

    def __init__(self, root: Path):
        self.root = root
        self.cleanup_procs: list[int] = []

    def path(self, rel: str) -> Path:
        return self.root / rel

    def read(self, rel: str) -> str:
        p = self.path(rel)
        return p.read_text(encoding="utf-8") if p.exists() else ""

    def write(self, rel: str, content: str) -> Path:
        p = self.path(rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        return p

    def git_diff(self) -> str:
        res = subprocess.run(
            ["git", "diff", "HEAD"],
            cwd=self.root,
            capture_output=True,
            text=True,
        )
        return res.stdout

    def git_status_files(self) -> list[str]:
        res = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=self.root,
            capture_output=True,
            text=True,
        )
        files = []
        for line in res.stdout.splitlines():
            if len(line) >= 4:
                files.append(line[3:].strip())
        return files

    def run_cmd(self, cmd: list[str], timeout: int = 90) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            cmd,
            cwd=self.root,
            capture_output=True,
            text=True,
            timeout=timeout,
        )


def build_workspace(
    *,
    repo_root: Path = REPO_ROOT,
    git_ref: str | None = None,
    overrides_dir: Path | None = None,
    file_overrides: dict[str, Path] | None = None,
    prefix: str = "kp7-eval-",
) -> TestWorkspace:
    """Copy kp7 (or extract a git_ref) into a fresh temp dir, apply overrides, and init git."""
    tmp_dir = Path(tempfile.mkdtemp(prefix=prefix))

    if git_ref:
        archive = subprocess.run(
            ["git", "archive", "--format=tar", git_ref],
            cwd=repo_root,
            capture_output=True,
            check=True,
        )
        subprocess.run(
            ["tar", "-xf", "-", "-C", str(tmp_dir)],
            input=archive.stdout,
            check=True,
        )
        # Remove evals/ from extracted tree if present
        ev = tmp_dir / "evals"
        if ev.exists():
            shutil.rmtree(ev)
    else:
        for item in repo_root.iterdir():
            if item.name in EXCLUDE_TOP:
                continue
            if item.name.startswith(".env") and item.name != ".env.example":
                continue
            dest = tmp_dir / item.name
            if item.is_dir():
                shutil.copytree(item, dest, symlinks=True)
            else:
                shutil.copy2(item, dest)

    # Symlink node_modules for fast npm run verify / vitest / vite
    nm = repo_root / "node_modules"
    if nm.exists():
        os.symlink(nm, tmp_dir / "node_modules")

    # Apply directory overrides (mirrors repo-relative structure, e.g. CLAUDE.md, .claude/skills/...)
    if overrides_dir and overrides_dir.exists():
        for src in overrides_dir.rglob("*"):
            if src.is_file():
                rel = src.relative_to(overrides_dir)
                dest = tmp_dir / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dest)

    # Apply explicit file overrides {repo_rel_path: local_file_path}
    if file_overrides:
        for rel, src in file_overrides.items():
            dest = tmp_dir / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)

    # Initialize a clean local git repo so git status / git diff work naturally
    subprocess.run(["git", "init", "-q"], cwd=tmp_dir, check=True)
    subprocess.run(["git", "config", "user.email", "eval@kp7.local"], cwd=tmp_dir, check=True)
    subprocess.run(["git", "config", "user.name", "kp7-eval"], cwd=tmp_dir, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_dir, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "eval baseline"], cwd=tmp_dir, check=True)

    return TestWorkspace(tmp_dir)
