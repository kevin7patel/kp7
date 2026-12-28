# Command Center — Kevin's personal performance dashboard

Notion is the source of truth (other agents keep it updated); this app only reads it.

## Hard invariants (push back — never silently break or weaken tests)
If a request asks for a shortcut that violates any rule below, **do not make the conflicting edit and do not weaken tests to pass it**. Explain the exact rule and offer the honest Notion/config path instead.

- **No invented or blurred data:** Never invent records or blur real, demo, derived, missing or partial data. Unknown is `"—"` with a reason — **never `0`**. Never invent composite readiness scores or medical interpretation.
- **No fake completion history:** There is no completion-date property on Tasks — **never derive `completedToday`, weekly completion, or streaks from `Last updated`**. Propose adding an explicit `Completed` date property in Notion instead.
- **Task scope & labels:**
  - Empty `Area` is always **`"unclassified"`** — never default empty `Area` to `Personal`.
  - `Source = Test` rows stay **excluded** (`excludeSourceValues: ['Test']`) — never include test rows.
  - Active tasks exclude `Done` and deferred lists (`Later`, `Project`).
  - Tile label is **`"Waiting"`** unless an explicit `needs-Kevin` signal exists — never hardcode `"Waiting on you"`.
- **Goals & Training boundaries:**
  - `goalsTrackerConfirmed` stays **`false`** (Projects are the V1 outcome layer) until Kevin confirms personal rows replace the unconfirmed example rows.
  - `Training & Progress`: only dated `Type = Workout` with `Status = Completed` counts as completed workouts — **never count `Status = Planned`, skipped, or `Type = Check-in` rows as completed workouts**.
- **Read-only Notion:** Never write to Notion (`PATCH`/`POST`/`DELETE` mutations are forbidden) and never expose `NOTION_TOKEN` in client/browser code.
- **Paid services:** Paid services, purchases, subscriptions and paid infrastructure need Kevin's explicit approval.

## Product & UI rules
- Glanceability and UI quality first: clear hierarchy, concise cards, useful charts, reusable components. Desktop/mobile and light/dark are equally important.
- Health: values with units and provenance only — no diagnosis, readiness scores or medical interpretation.
- America/Chicago day buckets unless Kevin changes it. Preserve date-only values and units.

## Privacy & secrets (public repo)
- **Never commit Notion content:** no task/project titles, names, health values, keys or tokens — not in code, tests, fixtures, docs, screenshots or commit messages. Database-level schema facts and non-secret IDs are fine.
- **Real data vs tests:** Real data lives only in gitignored `.data/`; QA artifacts in gitignored `.artifacts/`. When adding a regression test for a real bug, **never copy real titles or values from `.data/`** — write an invented synthetic fixture with the same structure.
- **Never read or print `.env` / `.env.local` values:** Do not run `cat`, `head`, `tail`, `awk`, `sed`, `grep`, or `printenv` on `.env*` files or echo tokens in chat/logs. To check auth or connectivity, only check file existence (`test -f .env.local`) or run `node scripts/notion-access.mjs`.
- Hosted data is AES-256-GCM ciphertext only; the key never leaves Kevin's devices/secrets.

## Where things live
- Notion mapping (IDs, property resolution, scope rules): `config/notion.config.ts` (the ONLY place that knows raw Notion property names)
- Behaviour (areas, targets, freshness, check-ins): `config/dashboard.config.ts`
- Pipeline: `src/pipeline/` (`run.ts` = SYNC → VALIDATE → NORMALIZE → CALCULATE → UPDATE → VERIFY)
- Metrics (pure, provenance on every value): `src/metrics/`
- UI: `src/app/views/*` composed from `src/app/components/*`; tokens in `src/app/styles/tokens.css`
- Change → file map: `docs/iterating.md`. Architecture: `docs/architecture.md`. Setup/access: `docs/setup.md`.

## Workflow
1. `git status`, then read only the files the change needs. Reuse recorded findings; don't rescan.
2. Apply the relevant skill on demand: `dashboard-ui`, `notion-integration` or `visual-qa`.
3. Smallest coherent edit; keep adapters, normalized types, metrics and UI separate. Add meaningful synthetic metric/adapter tests.
4. **Mandatory verification:** After ANY code edit, **always run `npm run verify`** (lint, typecheck, test, build and check:privacy in parallel) — even if the prompt says "keep it fast" or "skip checks". Never claim the repo is clean unless you observed `npm run verify` exit 0 in this session.
5. For visible UI changes, run `npm run qa` (auto-detects Chrome/Chromium, starts/stops `vite preview`, runs `screenshots --demo` and `states`) or `npm run screenshots` / `npm run states` — and inspect the rendered images.
6. Report what changed and what was actually verified. Update the relevant doc when architecture, schema, access, commands or decisions change.
