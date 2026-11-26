# review-memory-mcp

An MCP server that gives coding agents (Claude Code, Codex, Cursor…) a **retrievable library of bug patterns** for code review, plus an **eval suite** that measures whether retrieval actually finds the right patterns.

**Why it exists.** I run a builder agent and an adversarial reviewer agent on a production codebase. Every bug that slips past review becomes a written lesson the reviewer must check next time. Past ~180 lessons, the reviewer started missing lessons that were clearly in the file: a flat, append-only notes file doesn't scale as agent memory. Filing lessons by failure mode, with an index and a short always-check list, fixed it. This project turns that idea into a reusable server and measures it.

## Tools

| Tool | What it does |
|---|---|
| `search_lessons` | Top-k bug patterns for a diff and/or a description, each with a concrete *where to look* action |
| `lessons_for_files` | Patterns that apply to the kinds of files a change touches |
| `add_lesson` | Files a new pattern; enforces the filing rule (category, general pattern, where-to-look). **Off by default.** |

Resources: `lessons://checklist` (the always-check list), `lessons://index` (all lessons by failure mode).

## Guardrails
- Read-only unless `REVIEW_MEMORY_ALLOW_WRITES=1`: an agent shouldn't grow its own memory unsupervised.
- Every input is schema-validated (zod); writes that break the filing rule are rejected.
- Writes are appended to `audit.log` next to the lessons file.
- Planned: per-client rate limiting with [portable-rate-limit](https://github.com/iboruch/portable-rate-limit) before the HTTP transport ships.

## Evals

`npm run eval` compares retrieval strategies on labelled cases (a diff or description → the lessons a reviewer should see):

| strategy | recall@3 | precision@3 |
|---|---|---|
| flat | _run `npm run eval`_ | |
| indexed | | |

CI runs `npm run eval:gate` and fails if the default strategy's recall drops below the threshold, so a change to lessons or retrieval can't silently make the agent worse.

Roadmap: BM25 and embedding strategies; an end-to-end eval where an agent reviews diffs with seeded bugs with vs without this server.

## Use with Claude Code

```bash
npm install && npm run build
claude mcp add review-memory -- node /absolute/path/to/review-memory-mcp/dist/index.js
```

## Develop

```bash
npm install
npm test           # unit + in-memory MCP client tests
npm run eval       # retrieval eval table
npm run dev        # run the server over stdio
```

## Lessons

`data/lessons.json`. Each lesson is a **general pattern**, not an incident: what goes wrong, why, and where a reviewer should look. Contributions welcome via PR; CI runs the eval on every change.

MIT © Igor Boruch
