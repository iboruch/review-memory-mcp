import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LessonStore } from "../src/lessons.js";
import { search, stem, tokenize } from "../src/search.js";

const core = resolve(import.meta.dirname, "../data/lessons.json");
const coreLessons = JSON.parse(readFileSync(core, "utf8")).lessons;

function tmpPack(lessons: unknown[], name = "extra") {
  const dir = mkdtempSync(join(tmpdir(), "rm-"));
  const p = join(dir, `${name}.json`);
  writeFileSync(p, JSON.stringify({ name, lessons }));
  return { dir, p };
}

const extra = {
  id: "extra-pattern",
  title: "An extra pattern from a second pack",
  category: "performance",
  pattern: "A pattern that only exists in an add-on pack, used to test merging.",
  whereToLook: "Look at the place where packs are merged together.",
  triggers: { keywords: ["zebrafish"] },
};

describe("lesson packs", () => {
  it("merges packs in order and later packs override by id", () => {
    const override = { ...coreLessons[0], title: "Overridden title for the first core lesson" };
    const { p } = tmpPack([extra, override]);
    const store = LessonStore.load({ packs: [core, p] });
    expect(store.all().length).toBe(coreLessons.length + 1);
    expect(store.get(coreLessons[0].id)?.title).toBe("Overridden title for the first core lesson");
    expect(store.packs().map((x) => x.name)).toEqual(["core", "extra"]);
  });

  it("rejects an invalid pack with a readable error", () => {
    const { p } = tmpPack([{ id: "Bad Id", title: "x" }]);
    expect(() => LessonStore.load({ packs: [p] })).toThrow(/invalid lesson pack/);
  });

  it("writes only the team's own lessons to the writable file", () => {
    const { dir } = tmpPack([]);
    const team = join(dir, "team.json");
    const store = LessonStore.load({ packs: [core], writablePath: team });
    expect(existsSync(team)).toBe(false);
    store.add({ ...extra, id: "team-pattern" });
    const written = JSON.parse(readFileSync(team, "utf8"));
    expect(written.lessons.map((l: { id: string }) => l.id)).toEqual(["team-pattern"]);
    const reloaded = LessonStore.load({ packs: [core], writablePath: team });
    expect(reloaded.get("team-pattern")).toBeDefined();
    expect(reloaded.all().length).toBe(coreLessons.length + 1);
  });
});

describe("tokenizer and stemmer", () => {
  it("splits camelCase and snake_case identifiers but keeps the whole token", () => {
    expect(tokenize("idempotencyKey user_id")).toEqual(expect.arrayContaining(["idempotencykey", "idempotency", "key", "user_id", "user"]));
  });
  it("joins common inflections", () => {
    expect(stem("retries")).toBe(stem("retry"));
    expect(stem("payouts")).toBe("payout");
    expect(stem("logged")).toBe("log");
  });
});

describe("bm25 and hybrid", () => {
  const store = LessonStore.fromFile(core);
  it("bm25 finds a lesson from wording alone", () => {
    const hits = search(store.all(), { query: "users get credited twice when two withdrawal requests race on the same balance" }, 3, "bm25");
    expect(hits.map((h) => h.lesson.id)).toContain("check-then-write-race");
  });
  it("hybrid stays quiet on a harmless change", () => {
    expect(search(store.all(), { query: "Fix typo in README installation section" }, 3, "hybrid")).toEqual([]);
  });
});
