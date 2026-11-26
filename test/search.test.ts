import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LessonStore } from "../src/lessons.js";
import { pathsFromDiff, search } from "../src/search.js";

const store = LessonStore.fromFile(resolve(import.meta.dirname, "../data/lessons.json"));

describe("pathsFromDiff", () => {
  it("extracts changed paths from a unified diff", () => {
    const diff = "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+x\ndiff --git a/lib/b.ts b/lib/b.ts\n+++ b/lib/b.ts";
    expect(pathsFromDiff(diff)).toEqual(["src/a.ts", "lib/b.ts"]);
  });
});

describe("search (indexed)", () => {
  it("finds the idempotency lesson for a payout diff by file path and keywords", () => {
    const hits = search(store.all(), { diff: "diff --git a/src/payments/payout.ts b/src/payments/payout.ts\n+ const key = req.body.idempotencyKey" });
    expect(hits[0]?.lesson.id).toBe("idempotency-key-from-client");
    expect(hits[0]?.reasons.some((r) => r.includes("payments"))).toBe(true);
  });

  it("returns nothing for unrelated input instead of guessing", () => {
    expect(search(store.all(), { query: "update README typo" })).toEqual([]);
  });

  it("matches multi-word keywords only as a phrase", () => {
    // "for update" is a race-condition trigger; a lone "update" must not trip it.
    expect(search(store.all(), { query: "update the onboarding copy" }).map((h) => h.lesson.id)).not.toContain("check-then-write-race");
    expect(search(store.all(), { query: "select ... for update on the wallet row" }).map((h) => h.lesson.id)).toContain("check-then-write-race");
  });

  it("matches single-word keywords by prefix", () => {
    expect(search(store.all(), { query: "refund mismatch is logged at info level" }).map((h) => h.lesson.id)).toContain(
      "alert-indistinguishable-from-happy-path",
    );
  });

  it("respects k", () => {
    expect(search(store.all(), { query: "payout credit balance transaction test mock alert" }, 2)).toHaveLength(2);
  });
});

describe("LessonStore filing rule", () => {
  it("rejects a lesson without a where-to-look action", () => {
    const s = new LessonStore([...store.all()]);
    expect(() =>
      s.add({
        id: "no-action",
        title: "A lesson with no action at all",
        category: "concurrency",
        pattern: "Something went wrong once and we should remember it somehow.",
        whereToLook: "",
        triggers: { keywords: ["x1"] },
      }),
    ).toThrow();
  });

  it("rejects duplicate ids", () => {
    const s = new LessonStore([...store.all()]);
    const existing = store.all()[0]!;
    expect(() => s.add({ ...existing })).toThrow(/already exists/);
  });
});
