#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LessonStore } from "./lessons.js";
import { createServer } from "./server.js";

const here = dirname(fileURLToPath(import.meta.url));
const lessonsPath = process.env.REVIEW_MEMORY_LESSONS ?? resolve(here, "../data/lessons.json");
const allowWrites = process.env.REVIEW_MEMORY_ALLOW_WRITES === "1";

const store = LessonStore.fromFile(lessonsPath);
const server = createServer({
  store,
  allowWrites,
  auditPath: allowWrites ? resolve(dirname(lessonsPath), "audit.log") : undefined,
});

await server.connect(new StdioServerTransport());
// stdout belongs to the MCP protocol; log to stderr only.
console.error(`review-memory-mcp: ${store.all().length} lessons from ${lessonsPath} (writes ${allowWrites ? "on" : "off"})`);
