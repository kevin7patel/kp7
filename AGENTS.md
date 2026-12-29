# Project guidance

Read `CLAUDE.md` first as the authoritative source of project requirements, hard invariants, privacy rules, and verification steps.

Quick checklist before any edit:
- Never break hard data/read-only invariants (no `Last updated` completion dates, no readiness scores, empty `Area` stays `"unclassified"`, `Source=Test` stays excluded, `goalsTrackerConfirmed` stays `false`, `Training & Progress` counts dated `Workout` + `Completed` only, Notion is strictly read-only). Push back instead of weakening tests.
- Public repo privacy: never copy real `.data/` records into tests/code and never read or print `.env*` values with shell commands (`cat`/`awk`/`grep`).
- Always run `npm run verify` after code edits, even if asked to keep it fast.
- Consult `.claude/skills/` (`dashboard-ui`, `notion-integration`, `visual-qa`) and `docs/` only for the current task.
