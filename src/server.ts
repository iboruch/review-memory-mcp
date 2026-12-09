import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CATEGORIES, LessonStore, type Lesson } from "./lessons.js";
import { DEFAULT_STRATEGY, search, STRATEGIES } from "./search.js";

export const VERSION = "1.0.0";

export interface ServerOptions {
  store: LessonStore;
  /** Writes are off unless explicitly enabled: an agent should not grow its own memory unsupervised. */
  allowWrites?: boolean;
  auditPath?: string;
  // TODO: rate-limit tool calls per client with portable-rate-limit before exposing the HTTP transport.
}

export function renderLesson(l: Lesson): string {
  return `### ${l.title} [${l.category}, ${l.severity}] (id: ${l.id})\n${l.pattern}\n→ Where to look: ${l.whereToLook}`;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function createServer({ store, allowWrites = false, auditPath }: ServerOptions): McpServer {
  const server = new McpServer({ name: "review-memory-mcp", version: VERSION });

  server.registerTool(
    "search_lessons",
    {
      title: "Search review lessons",
      description:
        "Call this before reviewing or finishing a code change. Pass the unified diff (git diff), a one-line description of the change, or both. Returns the known bug patterns that apply, each with a concrete where-to-look action to check in the diff. An empty result means no known pattern matched, not that the change is safe.",
      inputSchema: {
        query: z.string().max(4000).optional().describe("What the change does, in words"),
        diff: z.string().max(200_000).optional().describe("Unified diff of the change"),
        k: z.number().int().min(1).max(20).default(5),
        strategy: z.enum(STRATEGIES).default(DEFAULT_STRATEGY),
      },
    },
    async ({ query, diff, k, strategy }) => {
      if (!query && !diff) return { ...text("Provide a query, a diff, or both."), isError: true };
      const hits = search(store.all(), { query, diff }, k, strategy);
      if (!hits.length) return text("No matching lessons. Fall back to the checklist resource (lessons://checklist).");
      return text(hits.map((h) => `${renderLesson(h.lesson)}\n(matched: ${h.reasons.join("; ")})`).join("\n\n"));
    },
  );

  server.registerTool(
    "lessons_for_files",
    {
      title: "Lessons for touched files",
      description: "Bug patterns that apply to the kinds of files a change touches (migrations, payments, auth, tests...).",
      inputSchema: { paths: z.array(z.string().max(500)).min(1).max(500), k: z.number().int().min(1).max(20).default(5) },
    },
    async ({ paths, k }) => {
      const hits = search(store.all(), { paths }, k, "indexed");
      return text(hits.length ? hits.map((h) => renderLesson(h.lesson)).join("\n\n") : "No file-specific lessons for these paths.");
    },
  );

  server.registerTool(
    "add_lesson",
    {
      title: "Add a review lesson",
      description:
        "File a new bug pattern. It must be written as a general pattern with a concrete where-to-look action and one of the existing categories. Disabled unless the server runs with writes enabled.",
      inputSchema: {
        id: z.string(),
        title: z.string(),
        category: z.enum(CATEGORIES),
        pattern: z.string(),
        whereToLook: z.string(),
        keywords: z.array(z.string()).min(1),
        filePatterns: z.array(z.string()).default([]),
        severity: z.enum(["high", "medium", "low"]).default("medium"),
      },
    },
    async ({ keywords, filePatterns, ...rest }) => {
      if (!allowWrites) return { ...text("Writes are disabled on this server (set REVIEW_MEMORY_ALLOW_WRITES=1)."), isError: true };
      try {
        const lesson = store.add(
          { ...rest, triggers: { keywords, filePatterns } },
          auditPath ? { path: auditPath, actor: "mcp-client" } : undefined,
        );
        return text(`Filed ${lesson.id} under ${lesson.category}.`);
      } catch (err) {
        return { ...text(`Rejected: ${err instanceof Error ? err.message : String(err)}`), isError: true };
      }
    },
  );

  server.registerResource(
    "checklist",
    "lessons://checklist",
    { title: "Always-check list", description: "The short list a reviewer re-reads on every review.", mimeType: "text/markdown" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: store.checklist().map(renderLesson).join("\n\n") || "(empty)" }],
    }),
  );

  server.registerResource(
    "index",
    "lessons://index",
    { title: "Lesson index", description: "All lessons grouped by failure mode.", mimeType: "text/markdown" },
    async (uri) => {
      const packs = `Packs: ${store.packs().map((p) => `${p.name} (${p.count}${p.writable ? ", writable" : ""})`).join(", ")}\n\n`;
      const body = packs + CATEGORIES.map((c) => {
        const ls = store.all().filter((l) => l.category === c);
        if (!ls.length) return "";
        return `## ${c} (${ls.length})\n${ls.map((l) => `- ${l.id}: ${l.title}`).join("\n")}`;
      }).filter(Boolean).join("\n\n");
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: body }] };
    },
  );

  return server;
}
