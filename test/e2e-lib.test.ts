import { describe, expect, it } from "vitest";
import { bundleCases, catches, numberedDiff, parseFindings, prepareCase, score, unifiedDiff } from "../eval/e2e/lib.js";

const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
const after = ["a", "b", "c", "d", "X // @bug:one", "f", "g", "h", "i", "j", "k # @bug:two"].join("\n");
const c = prepareCase({
  id: "t",
  title: "t",
  files: [{ path: "src/x.ts", before, after }],
  bugs: [
    { id: "one", summary: "s", covered: true },
    { id: "two", summary: "s", covered: false },
  ],
});

describe("prepareCase", () => {
  it("strips markers and records their lines", () => {
    expect(c.files[0]!.after).not.toContain("@bug");
    expect(c.files[0]!.after.split("\n")[4]).toBe("X");
    expect(c.bugs[0]!.sites).toEqual([{ path: "src/x.ts", lines: [5] }]);
    expect(c.bugs[1]!.sites).toEqual([{ path: "src/x.ts", lines: [11] }]);
  });

  it("rejects a bug without a marker and a marker without a bug", () => {
    expect(() => prepareCase({ id: "t", title: "t", files: [{ path: "a", before: "", after: "x" }], bugs: [{ id: "q", summary: "", covered: true }] })).toThrow(/no @bug marker/);
    expect(() => prepareCase({ id: "t", title: "t", files: [{ path: "a", before: "", after: "x // @bug:q" }], bugs: [] })).toThrow(/no bug entry/);
  });
});

describe("diffs", () => {
  it("renders a unified diff with correct hunk headers", () => {
    const d = unifiedDiff(c.files);
    expect(d).toContain("diff --git a/src/x.ts b/src/x.ts");
    expect(d).toContain("@@ -2,9 +2,10 @@");
    expect(d).toContain("-e\n+X");
    expect(d).toContain("+k");
  });

  it("numbers new-file lines so findings can cite them", () => {
    const d = numberedDiff(c.files);
    expect(d).toContain("   5 + X");
    expect(d).toContain("     - e");
    expect(d).toContain("  11 + k");
  });

  it("marks new files", () => {
    const d = unifiedDiff([{ path: "n.ts", before: "", after: "one\ntwo" }]);
    expect(d).toContain("--- /dev/null");
    expect(d).toContain("@@ -0,0 +1,2 @@");
  });
});

describe("findings", () => {
  it("parses JSON wrapped in fences and prose", () => {
    const f = parseFindings('Here:\n```json\n{"findings":[{"file":"src/x.ts","line":"6","severity":"HIGH","issue":"i"}]}\n```');
    expect(f).toEqual([{ file: "src/x.ts", line: 6, severity: "high", issue: "i" }]);
    expect(parseFindings("no json")).toBeNull();
    expect(parseFindings('{"findings":[]}')).toEqual([]);
  });

  it("matches within 2 lines and on path suffixes", () => {
    const sites = c.bugs[0]!.sites;
    expect(catches({ file: "src/x.ts", line: 7 }, sites)).toBe(true);
    expect(catches({ file: "b/src/x.ts", line: 5 }, sites)).toBe(true);
    expect(catches({ file: "x.ts", line: 5 }, sites)).toBe(true);
    expect(catches({ file: "src/x.ts", line: 8 }, sites)).toBe(false);
    expect(catches({ file: "src/y.ts", line: 5 }, sites)).toBe(false);
  });

  it("scores caught, missed and unmatched findings", () => {
    const s = score(c, [{ file: "src/x.ts", line: 4 }, { file: "src/x.ts", line: 1, severity: "low" }]);
    expect(s.caught).toEqual(["one"]);
    expect(s.missed).toEqual(["two"]);
    expect(s.unmatched).toHaveLength(1);
  });
});

describe("bundleCases", () => {
  const mk = (id: string, path: string) =>
    prepareCase({ id, title: id, files: [{ path, before: "a", after: "a\nb // @bug:x" }], bugs: [{ id: "x", summary: "s", covered: true }] });

  it("merges cases, keeps every bug and renames clashing paths", () => {
    const all = [mk("c1", "src/a.ts"), mk("c2", "src/a.ts"), mk("c3", "src/b.ts"), mk("c4", "src/c.ts"), mk("c5", "src/d.ts")];
    const bundles = bundleCases(all, 2, 7);
    expect(bundles).toHaveLength(3);
    const bugs = bundles.flatMap((b) => b.bugs.map((x) => x.id)).sort();
    expect(bugs).toEqual(["c1/x", "c2/x", "c3/x", "c4/x", "c5/x"]);
    for (const b of bundles) {
      const paths = b.files.map((f) => f.path);
      expect(new Set(paths).size).toBe(paths.length);
      for (const bug of b.bugs) expect(paths).toContain(bug.sites[0]!.path);
    }
    expect(bundleCases(all, 2, 7)).toEqual(bundles);
  });
});
