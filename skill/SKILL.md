---
name: review-memory
description: Check a code change against a library of 46 known bug patterns (money and idempotency, races, auth, migrations, untrusted input, tests that test nothing, and more) before reviewing, approving or finishing it. Use when reviewing a PR or diff, before saying a change is done, or when the user asks "what could go wrong with this change". Requires the review-memory MCP server.
---

# Review memory

You have access to a `review-memory` MCP server. It holds general bug patterns that slip past code review, each with a concrete **where to look** action. Use it to make reviews check for known failure modes instead of relying on what you happen to remember.

## Setup (once)

If the `search_lessons` tool is not available, tell the user to add the server:

```bash
claude mcp add review-memory -- npx -y review-memory-mcp
```

Other agents (Cursor, Windsurf, Copilot, Codex, Claude Desktop): add an MCP server with command `npx` and args `["-y", "review-memory-mcp"]`.

## When to use it

- Before reviewing a pull request, a diff or a commit.
- Before telling the user a change you made is finished.
- When a change touches money, auth, migrations, webhooks, background jobs, external calls, dates or public APIs; these are where the patterns are densest.

Skip it for changes that are purely docs, copy or styling.

## How to use it

1. Get the diff (`git diff`, `git diff main...HEAD`, or the PR diff).
2. Call `search_lessons` with the `diff` and a one-line `query` saying what the change does. Default `k` is 5.
3. Optionally call `lessons_for_files` with the changed paths to catch file-type patterns (migrations, tests, webhooks).
4. Read the always-check list once per review: resource `lessons://checklist`.
5. For **each returned lesson**, actually do its *Where to look* step against the diff. Then report one of:
   - **Found:** file, line, and the concrete scenario that breaks (inputs → wrong result).
   - **Checked, fine:** one line on why (e.g. "dedupe key is derived server-side from orderId, unique index exists").
   - **Can't tell:** what you'd need to see.
6. Don't list lessons you didn't check, and don't treat an empty result as proof the change is safe. It only means no known pattern matched.

## Writing a review with it

Put real findings first, ordered by severity, each with file:line and the failing scenario. Then a short "Checked against review memory" list with the lessons you verified as fine. Keep the lesson ids so the user can look them up (`lessons://index`).

## Adding lessons (only if enabled)

`add_lesson` is off unless the server runs with `REVIEW_MEMORY_ALLOW_WRITES=1`. When a bug escapes review, propose a lesson to the user first: a **general pattern** (not the incident), one of the existing categories, a concrete where-to-look action and trigger keywords. File it only after they agree. Team lessons are saved to `.review-memory/lessons.json` in the repo, so they can be reviewed in a PR like any other change.
