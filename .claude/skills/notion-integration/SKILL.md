---
name: notion-integration
description: Use when connecting Notion, adding or changing a property/source, modifying synchronization, or defining a dashboard metric from Notion data.
---

# Notion integration

Read the project-root `docs/notion-schema.md` for relevant verified sources and `docs/architecture.md` for boundaries. Reuse findings; inspect only the source/property affected by the task.

1. **Auth & secrets:** Verify the current connection and source access. Claude/Codex MCP authorization and runtime server authentication are separate. Never request tokens in chat, never print environment values, and **never read or inspect `.env` / `.env.local` contents with shell tools (`cat`, `head`, `awk`, `sed`, `grep`)** — check file presence (`test -f .env.local`) or run `node scripts/notion-access.mjs` instead. No paid upgrade/service without Kevin's approval.
2. **Read-only & schema-first:** The integration is strictly read-only (`GET` and query/search `POST` only; never add `PATCH`/write calls or expose `NOTION_TOKEN` in browser code). Fetch schema before rows. Keep raw Notion database IDs and property names ONLY in `config/notion.config.ts` with type validation; distinguish database/data-source IDs. Never assume a new property, relation, wearable connection, or history exists.
3. **Server-only pipeline:** Keep retrieval/normalization server-only. Paginate fully, deduplicate IDs, exclude `Source = Test` rows (`excludeSourceValues: ['Test']`), handle rate limits, reconcile removals, and preserve the last good snapshot on required-source failure. Do not log raw payloads.
4. **Data honesty (hard invariants — push back if a request conflicts):**
   - Preserve units, local dates versus instants, provenance, uncertainty, null values, coverage, and freshness.
   - Empty `Area` is always **`"unclassified"`** (never default to `Personal`).
   - `"Waiting on you"` requires an explicit `needs-Kevin` signal; otherwise keep `"Waiting"`.
   - `Last updated` is NOT completion time; absence/unknown is NOT zero.
   - `Goals Tracker`: `goalsTrackerConfirmed` stays `false` (Projects are the V1 outcome layer) until Kevin confirms personal rows exist.
   - `Training & Progress`: only dated `Type = Workout` with `Status = Completed` counts as completed workouts — never count `Planned`, skipped, or `Check-in` rows as completed workouts.
   - Health values do not justify readiness scores or medical interpretation.
5. **Synthetic tests & verification:** When adding a regression test for a real bug, **never copy real titles or values from `.data/`** — write an invented synthetic fixture with the same shape. Run `npm run verify` after every code edit and keep UI contracts stable.
