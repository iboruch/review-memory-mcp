#!/usr/bin/env node
import { dirname, delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LessonStore } from "./lessons.js";
import { createServer } from "./server.js";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;

/**
 * Configuration (all optional):
 *   REVIEW_MEMORY_PACKS        extra lesson packs to load, separated by the OS path delimiter (":" or ";")
 *   REVIEW_MEMORY_NO_CORE=1    don't load the built-in core pack
 *   REVIEW_MEMORY_LESSONS      your team's own lessons file (loaded last; add_lesson writes here)
 *   REVIEW_MEMORY_ALLOW_WRITES=1  enable add_lesson (default team file: ./.review-memory/lessons.json)
 */
const allowWrites = env.REVIEW_MEMORY_ALLOW_WRITES === "1";
const packs = [
  ...(env.REVIEW_MEMORY_NO_CORE === "1" ? [] : [resolve(here, "../data/lessons.json")]),
  ...(env.REVIEW_MEMORY_PACKS ?? "").split(delimiter).filter(Boolean).map((p) => resolve(p)),
];
const writablePath = env.REVIEW_MEMORY_LESSONS
  ? resolve(env.REVIEW_MEMORY_LESSONS)
  : allowWrites
    ? resolve(process.cwd(), ".review-memory/lessons.json")
    : undefined;

if (allowWrites && writablePath) {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dirname(writablePath), { recursive: true });
}

const store = LessonStore.load({ packs, writablePath });
const server = createServer({
  store,
  allowWrites,
  auditPath: allowWrites && writablePath ? resolve(dirname(writablePath), "audit.log") : undefined,
});

await server.connect(new StdioServerTransport());
// stdout belongs to the MCP protocol; log to stderr only.
console.error(
  `review-memory-mcp: ${store.all().length} lessons from ${store.packs().map((p) => `${p.name}(${p.count})`).join(", ")}; writes ${allowWrites ? `on → ${writablePath}` : "off"}`,
);
