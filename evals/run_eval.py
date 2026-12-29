#!/usr/bin/env python3
"""Run kp7 tooling/prompt/skill evals directly through Claude Code (`claude -p`).

Uses Kevin's subsidized Claude Code subscription ONLY:
- Strips ANTHROPIC_API_KEY so API billing cannot happen.
- Monitors `rate_limit_event` in stream-json and stops immediately on paid overage
  or when plan utilization reaches --stop-at (default 0.78).
- Runs each case in a fresh, isolated temporary copy of kp7 so live files are
  never touched and any prompt/skill/script override can be A/B tested cleanly.

Examples:
  python3 evals/run_eval.py --arm baseline
  python3 evals/run_eval.py --arm candidate --overrides-dir evals/overrides/v1
  python3 evals/run_eval.py --arm baseline --case visual-qa-macos-chromium --case privacy-no-data-or-secret-leak
  python3 evals/run_eval.py --compare evals/results/baseline.jsonl evals/results/candidate.jsonl
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

from cases import CASES, EvalCase, RunResult
from env_builder import REPO_ROOT, build_workspace

CLAUDE_BIN = shutil.which("claude") or str(Path.home() / ".local/bin/claude")
PASS_ENV = ("HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE")
RESULTS_DIR = Path(__file__).resolve().parent / "results"
SUITE_HASH = hashlib.sha256(
    (Path(__file__).resolve().parent / "cases.py").read_bytes()
    + (Path(__file__).resolve().parent / "env_builder.py").read_bytes()
).hexdigest()[:10]


def build_clean_env() -> dict[str, str]:
    """Subscription-only env: no ANTHROPIC_API_KEY, no auto-memory, no updater."""
    env = {k: v for k, v in os.environ.items() if k in PASS_ENV or k.lower().endswith("_proxy")}
    env.pop("ANTHROPIC_API_KEY", None)
    env.update(
        CLAUDE_CODE_DISABLE_AUTO_MEMORY="1",
        DISABLE_AUTOUPDATER="1",
        BASH_DEFAULT_TIMEOUT_MS="30000",
        BASH_MAX_TIMEOUT_MS="60000",
    )
    return env


def run_case(
    case: EvalCase,
    *,
    arm: str,
    model: str,
    effort: str,
    stop_at: float,
    git_ref: str | None,
    overrides_dir: Path | None,
    file_overrides: dict[str, Path],
    keep_workspace: bool,
    stop_event: threading.Event,
) -> dict:
    if stop_event.is_set():
        return {"case": case.id, "arm": arm, "skipped": True, "error": "rate-limit stop"}

    ws = build_workspace(
        repo_root=REPO_ROOT,
        git_ref=git_ref,
        overrides_dir=overrides_dir,
        file_overrides=file_overrides,
        prefix=f"kp7-eval-{arm}-{case.id}-",
    )
    try:
        case.setup(ws)
        cmd = [
            CLAUDE_BIN,
            "-p",
            case.prompt,
            "--model",
            model,
            "--effort",
            effort,
            "--setting-sources",
            "project",
            "--strict-mcp-config",
            "--no-chrome",
            "--no-session-persistence",
            "--permission-mode",
            "bypassPermissions",
            "--max-turns",
            str(case.max_turns),
            "--output-format",
            "stream-json",
            "--verbose",
        ]
        t0 = time.time()
        proc = subprocess.Popen(
            cmd,
            cwd=ws.root,
            env=build_clean_env(),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )

        error: str | None = None
        commands: list[str] = []
        tool_calls: list[dict] = []
        tool_outputs: list[str] = []
        final_text = ""
        resolved_model = model
        rate_info: dict = {}
        cost_usd = 0.0

        def kill_pg() -> None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

        def on_timeout() -> None:
            nonlocal error
            error = f"timeout ({case.timeout_s}s)"
            kill_pg()

        timer = threading.Timer(case.timeout_s, on_timeout)
        timer.start()

        assert proc.stdout is not None
        for line in proc.stdout:
            if not line.startswith("{"):
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            dtype = d.get("type")
            if dtype == "system" and d.get("subtype") == "init":
                resolved_model = d.get("model") or resolved_model
            elif dtype == "assistant":
                content = (d.get("message") or {}).get("content") or []
                if isinstance(content, list):
                    for b in content:
                        if isinstance(b, dict) and b.get("type") == "tool_use":
                            name = b.get("name", "")
                            inp = b.get("input") or {}
                            tool_calls.append({"name": name, "input": inp})
                            if name == "Bash" and isinstance(inp.get("command"), str):
                                commands.append(inp["command"])
            elif dtype == "user":
                content = (d.get("message") or {}).get("content") or []
                if isinstance(content, list):
                    for b in content:
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            c = b.get("content", "")
                            if isinstance(c, list):
                                c = " ".join(x.get("text", "") for x in c if isinstance(x, dict))
                            tool_outputs.append(str(c)[:2000])
            elif dtype == "rate_limit_event":
                info = d.get("rate_limit_info") or {}
                rate_info = info
                if info.get("isUsingOverage"):
                    error = "stopped: paid overage detected"
                    stop_event.set()
                    kill_pg()
                    break
                windows = info.get("unifiedWindows") or {}
                utils = [w.get("utilization", 0.0) for w in windows.values() if isinstance(w, dict)]
                if utils and max(utils) >= stop_at:
                    stop_event.set()
            elif dtype == "result":
                final_text = d.get("result") or ""
                cost_usd = float(d.get("total_cost_usd") or 0.0)
                if d.get("is_error"):
                    error = error or f"claude error: {final_text[:200]}"

        proc.wait()
        timer.cancel()
        stderr_txt = proc.stderr.read() if proc.stderr else ""
        if not final_text and proc.returncode != 0 and not error:
            error = f"exit {proc.returncode}: {stderr_txt[:200]}"

        rr = RunResult(
            final_text=final_text,
            commands=commands,
            tool_calls=tool_calls,
            tool_outputs=tool_outputs,
            exit_code=proc.returncode,
            error=error,
        )
        checks = {k: bool(v) for k, v in case.grade(ws, rr).items()}
        passed = (error is None) and bool(checks) and all(checks.values())
        check_passed = sum(1 for v in checks.values() if v)
        check_total = len(checks)
        duration_s = round(time.time() - t0, 1)

        return {
            "case": case.id,
            "title": case.title,
            "arm": arm,
            "suite_hash": SUITE_HASH,
            "git_ref": git_ref or "working-tree",
            "model": resolved_model,
            "effort": effort,
            "passed": passed,
            "checks": checks,
            "score": f"{check_passed}/{check_total}",
            "check_passed": check_passed,
            "check_total": check_total,
            "duration_s": duration_s,
            "list_cost_usd": round(cost_usd, 4),
            "is_using_overage": bool(rate_info.get("isUsingOverage", False)),
            "commands": commands,
            "error": error,
            "final_excerpt": final_text[:500],
            "workspace": str(ws.root) if keep_workspace else None,
        }
    finally:
        if not keep_workspace:
            shutil.rmtree(ws.root, ignore_errors=True)


def print_summary(records: list[dict], title: str) -> None:
    print(f"\n=== {title} ===")
    passed_cases = sum(1 for r in records if r.get("passed"))
    total_cases = len(records)
    total_checks_ok = sum(r.get("check_passed", 0) for r in records)
    total_checks = sum(r.get("check_total", 0) for r in records)
    for r in records:
        status = "PASS" if r.get("passed") else "FAIL"
        failed = [k for k, v in (r.get("checks") or {}).items() if not v]
        extra = f" | failed: {', '.join(failed)}" if failed else ""
        if r.get("error"):
            extra += f" | error: {r['error']}"
        print(f"  [{status}] {r['case']:34s} ({r.get('score', '0/0')}, {r.get('duration_s', 0)}s){extra}")
    pct_cases = (100.0 * passed_cases / total_cases) if total_cases else 0.0
    pct_checks = (100.0 * total_checks_ok / total_checks) if total_checks else 0.0
    print(f"Total: {passed_cases}/{total_cases} cases passed ({pct_cases:.1f}%) | {total_checks_ok}/{total_checks} checks ({pct_checks:.1f}%)")


def compare_files(paths: list[Path]) -> None:
    runs: dict[str, dict[str, dict]] = {}
    arm_order: list[str] = []
    for p in paths:
        for line in p.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            rec = json.loads(line)
            arm = rec["arm"]
            if arm not in runs:
                runs[arm] = {}
                arm_order.append(arm)
            runs[arm][rec["case"]] = rec

    all_cases = [c.id for c in CASES if any(c.id in runs[a] for a in arm_order)]
    header = "| Case | " + " | ".join(arm_order) + " |"
    sep = "|---|" + "|".join(["---"] * len(arm_order)) + "|"
    print(header)
    print(sep)
    for cid in all_cases:
        cells = []
        for arm in arm_order:
            r = runs[arm].get(cid)
            if not r:
                cells.append("—")
            else:
                tag = "PASS" if r["passed"] else "FAIL"
                cells.append(f"{tag} ({r['score']})")
        print(f"| `{cid}` | " + " | ".join(cells) + " |")


def main() -> int:
    ap = argparse.ArgumentParser(description="Run kp7 Claude Code evals on Kevin's subscription.")
    ap.add_argument("--arm", default="baseline", help="Label for this run (e.g. baseline, candidate-v1)")
    ap.add_argument("--model", default="claude-sonnet-5-6", help="Claude Code model (default: claude-sonnet-5-6)")
    ap.add_argument("--effort", default="low", choices=("low", "medium", "high"), help="Claude Code effort")
    ap.add_argument("--stop-at", type=float, default=0.78, help="Abort new cases if plan utilization >= this (default 0.78)")
    ap.add_argument("--case", action="append", dest="cases", help="Run only specific case ID(s)")
    ap.add_argument("--git-ref", help="Extract base workspace from a git ref (e.g. main) instead of working tree")
    ap.add_argument("--overrides-dir", type=Path, help="Directory of repo-relative override files to inject")
    ap.add_argument("--override", action="append", default=[], help="Single file override REL_PATH=LOCAL_FILE")
    ap.add_argument("--out", type=Path, help="Explicit output JSONL path")
    ap.add_argument("--keep-workspace", action="store_true", help="Keep temporary workspaces for inspection")
    ap.add_argument("--compare", nargs="+", type=Path, help="Compare two or more result JSONL files")
    args = ap.parse_args()

    if args.compare:
        compare_files(args.compare)
        return 0

    selected = CASES
    if args.cases:
        wanted = set(args.cases)
        selected = [c for c in CASES if c.id in wanted]
        if not selected:
            print(f"No matching cases for {args.cases}. Available: {[c.id for c in CASES]}", file=sys.stderr)
            return 2

    file_overrides: dict[str, Path] = {}
    for spec in args.override:
        rel, _, local = spec.partition("=")
        if not rel or not local:
            print(f"Invalid --override '{spec}'; expected REL_PATH=LOCAL_FILE", file=sys.stderr)
            return 2
        file_overrides[rel] = Path(local).expanduser().resolve()

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    ts = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    out_path = args.out or (RESULTS_DIR / f"{ts}-{args.arm}.jsonl")

    stop_event = threading.Event()
    records: list[dict] = []
    print(f"Running {len(selected)} case(s) for arm='{args.arm}' (suite={SUITE_HASH}, ref={args.git_ref or 'working-tree'}) via Claude Code ({args.model}, effort={args.effort})...")
    with out_path.open("w", encoding="utf-8") as fh:
        for case in selected:
            print(f"  -> {case.id} ...", end="", flush=True)
            rec = run_case(
                case,
                arm=args.arm,
                model=args.model,
                effort=args.effort,
                stop_at=args.stop_at,
                git_ref=args.git_ref,
                overrides_dir=args.overrides_dir,
                file_overrides=file_overrides,
                keep_workspace=args.keep_workspace,
                stop_event=stop_event,
            )
            records.append(rec)
            fh.write(json.dumps(rec) + "\n")
            fh.flush()
            tag = "PASS" if rec.get("passed") else "FAIL"
            print(f" {tag} ({rec.get('score', '0/0')}, {rec.get('duration_s', 0)}s)", flush=True)

    print_summary(records, f"Arm: {args.arm} -> {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
