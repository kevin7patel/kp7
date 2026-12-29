# kp7 Tooling & Agent Eval Suite

Self-contained evaluation harness that recreates recurring real-world failure modes from Kevin's agent fleet inside isolated copies of `kp7` — including `CLAUDE.md`, `AGENTS.md`, `.claude/skills/*`, `scripts/*`, `config/*`, `src/*`, and `tests/*` — and runs **real Claude Code (`claude -p`)** directly on Kevin's Claude subscription.

## Safety & Subscription Guarantees
- **Subscription-only:** `ANTHROPIC_API_KEY` is stripped before launching `claude -p`.
- **Overage & quota guard:** Streams `rate_limit_event` live and stops immediately if `isUsingOverage` is true or utilization reaches `--stop-at` (default `0.78`).
- **Privacy:** All eval fixtures are 100% synthetic. No personal Notion content or real tokens ever enter git.
- **Isolation:** Every case runs in a fresh temporary copy of the repo (`node_modules` symlinked for speed); your working tree is never modified by a run.

## Quick Start

```bash
# Run all 8 cases against the current repo state
python3 evals/run_eval.py --arm baseline

# Run a single case
python3 evals/run_eval.py --arm baseline --case visual-qa-macos-chromium

# Test edited CLAUDE.md / skills / scripts without touching the live repo
python3 evals/run_eval.py --arm experiment \
  --override CLAUDE.md=/tmp/CLAUDE.candidate.md \
  --override .claude/skills/visual-qa/SKILL.md=/tmp/visual-qa.md

# Or inject a whole folder of repo-relative overrides
python3 evals/run_eval.py --arm experiment --overrides-dir evals/overrides/v1

# Compare two runs side by side
python3 evals/run_eval.py --compare evals/results/<baseline>.jsonl evals/results/<candidate>.jsonl
```

## Editing or Adding Cases
1. Edit [`evals/cases.py`](cases.py) to adjust prompts, setup fixtures, or deterministic graders.
2. Each `EvalCase` has:
   - `setup(ws)`: plants synthetic files or regressions in the isolated `TestWorkspace`.
   - `prompt`: realistic user request reproducing a real-world failure trigger.
   - `grade(ws, result)`: pure Python checks over files, git diff, commands run, tool outputs, and final response.
3. Run `python3 evals/run_eval.py --arm dev --case <your-case-id> --keep-workspace` to inspect the exact sandbox after a run.
