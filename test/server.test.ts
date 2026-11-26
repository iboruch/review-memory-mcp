import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { LessonStore } from "../src/lessons.js";
import { createServer } from "../src/server.js";

async function connect(allowWrites = false) {
  const store = new LessonStore([...LessonStore.fromFile(resolve(import.meta.dirname, "../data/lessons.json")).all()]);
  const server = createServer({ store, allowWrites });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientT);
  return { client, store };
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

describe("MCP server", () => {
  it("lists the tools an agent can call", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["add_lesson", "lessons_for_files", "search_lessons"]);
  });

  it("search_lessons returns the relevant pattern with a where-to-look action", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "search_lessons", arguments: { query: "withdraw checks balance then updates it", k: 3 } });
    expect(textOf(r)).toContain("check-then-write-race");
    expect(textOf(r)).toContain("Where to look");
  });

  it("refuses writes unless enabled", async () => {
    const { client, store } = await connect(false);
    const before = store.all().length;
    const r = await client.callTool({
      name: "add_lesson",
      arguments: {
        id: "new-one",
        title: "A perfectly valid new lesson title",
        category: "concurrency",
        pattern: "A general pattern that is long enough to pass validation rules.",
        whereToLook: "Look at the place where the thing happens, concretely.",
        keywords: ["thing"],
      },
    });
    expect(r.isError).toBe(true);
    expect(store.all().length).toBe(before);
  });

  it("serves the always-check list as a resource", async () => {
    const { client } = await connect();
    const r = await client.readResource({ uri: "lessons://checklist" });
    const body = (r.contents[0] as { text: string }).text;
    expect(body).toContain("test-pins-nothing");
    expect(body).not.toContain("auth-present-not-enforced");
  });
});
