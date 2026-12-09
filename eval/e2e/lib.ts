/**
 * Pure helpers for the end-to-end review eval: marker stripping, diff rendering, finding parsing and scoring.
 * No model calls here, so all of it is unit-tested (test/e2e-lib.test.ts).
 */

export interface CaseFile {
  path: string;
  before: string;
  after: string;
}

export interface CaseBug {
  id: string;
  summary: string;
  /** true if the bug is an instance of a pattern in the library, false if no lesson covers it. */
  covered: boolean;
}

export interface E2ECase {
  id: string;
  title: string;
  files: CaseFile[];
  bugs: CaseBug[];
}

/** A bug location: file path plus the 1-based line numbers (in the after file) marked with `@bug:<id>`. */
export interface BugSite {
  path: string;
  lines: number[];
}

export interface PreparedFile {
  path: string;
  before: string;
  after: string;
}

export interface PreparedCase {
  id: string;
  title: string;
  files: PreparedFile[];
  bugs: (CaseBug & { sites: BugSite[] })[];
}

const MARKER = /\s*(?:\/\/|#|--)\s*@bug:([a-z0-9-]+)\s*$/i;

/** Removes `@bug:<id>` markers from the after files and records where each bug sits. */
export function prepareCase(c: E2ECase): PreparedCase {
  const sites = new Map<string, BugSite[]>();
  const files = c.files.map((f) => {
    const lines = f.after.split("\n").map((line, i) => {
      const m = MARKER.exec(line);
      if (!m) return line;
      const id = m[1]!;
      const list = sites.get(id) ?? [];
      let site = list.find((s) => s.path === f.path);
      if (!site) list.push((site = { path: f.path, lines: [] }));
      site.lines.push(i + 1);
      sites.set(id, list);
      return line.slice(0, m.index);
    });
    return { path: f.path, before: f.before, after: lines.join("\n") };
  });
  for (const id of sites.keys()) {
    if (!c.bugs.some((b) => b.id === id)) throw new Error(`${c.id}: marker @bug:${id} has no bug entry`);
  }
  const bugs = c.bugs.map((b) => {
    const s = sites.get(b.id);
    if (!s?.length) throw new Error(`${c.id}: bug ${b.id} has no @bug marker`);
    return { ...b, sites: s };
  });
  return { id: c.id, title: c.title, files, bugs };
}

type Op = { kind: " " | "-" | "+"; text: string; oldNo?: number; newNo?: number };

/** Line diff via LCS. Files in this eval are under a few hundred lines, so O(n·m) is fine. */
export function diffLines(before: string, after: string): Op[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push({ kind: " ", text: a[i]!, oldNo: ++i, newNo: ++j });
    else if (j < m && (i >= n || dp[i]![j + 1]! > dp[i + 1]![j]!)) ops.push({ kind: "+", text: b[j]!, newNo: ++j });
    else ops.push({ kind: "-", text: a[i]!, oldNo: ++i });
  }
  return ops;
}

/** Groups ops into hunks with `context` unchanged lines around each change. */
function hunks(ops: Op[], context = 3): Op[][] {
  const changed = ops.map((o, k) => (o.kind === " " ? -1 : k)).filter((k) => k >= 0);
  if (!changed.length) return [];
  const out: Op[][] = [];
  let start = Math.max(0, changed[0]! - context), end = Math.min(ops.length, changed[0]! + context + 1);
  for (const k of changed.slice(1)) {
    if (k - context <= end) end = Math.min(ops.length, k + context + 1);
    else {
      out.push(ops.slice(start, end));
      start = Math.max(0, k - context);
      end = Math.min(ops.length, k + context + 1);
    }
  }
  out.push(ops.slice(start, end));
  return out;
}

/** Standard unified diff (what search_lessons receives, as `git diff` would produce). */
export function unifiedDiff(files: PreparedFile[]): string {
  const parts: string[] = [];
  for (const f of files) {
    const hs = hunks(diffLines(f.before, f.after));
    if (!hs.length) continue;
    parts.push(`diff --git a/${f.path} b/${f.path}`, f.before === "" ? "--- /dev/null" : `--- a/${f.path}`, `+++ b/${f.path}`);
    for (const h of hs) {
      const olds = h.filter((o) => o.kind !== "+"), news = h.filter((o) => o.kind !== "-");
      const oStart = olds[0]?.oldNo ?? (h.find((o) => o.oldNo)?.oldNo ?? 1) - 1;
      const nStart = news[0]?.newNo ?? 0;
      parts.push(`@@ -${oStart},${olds.length} +${nStart},${news.length} @@`);
      for (const o of h) parts.push(o.kind + o.text);
    }
  }
  return parts.join("\n") + "\n";
}

/**
 * The diff the reviewer model sees: unified, but each kept or added line carries its new-file line number,
 * so findings can cite a line without the model doing hunk arithmetic. Same view for both conditions.
 */
export function numberedDiff(files: PreparedFile[]): string {
  const parts: string[] = [];
  for (const f of files) {
    const hs = hunks(diffLines(f.before, f.after));
    if (!hs.length) continue;
    parts.push(`=== ${f.path}${f.before === "" ? " (new file)" : ""}`);
    hs.forEach((h, idx) => {
      if (idx > 0) parts.push("     ...");
      for (const o of h) parts.push(`${o.newNo ? String(o.newNo).padStart(4) : "    "} ${o.kind} ${o.text}`);
    });
    parts.push("");
  }
  return parts.join("\n");
}

export interface Finding {
  file: string;
  line: number;
  severity?: string;
  issue?: string;
}

/** Pulls the findings array out of a model reply; tolerates code fences and prose around the JSON. */
export function parseFindings(reply: string): Finding[] | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(reply);
  const body = fenced ? fenced[1]! : reply;
  const start = body.indexOf("{"), end = body.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const obj = JSON.parse(body.slice(start, end + 1)) as { findings?: unknown };
    if (!Array.isArray(obj.findings)) return null;
    return obj.findings
      .filter((f): f is Record<string, unknown> => !!f && typeof f === "object")
      .map((f) => ({
        file: String(f.file ?? ""),
        line: Number(f.line),
        severity: f.severity === undefined ? undefined : String(f.severity).toLowerCase(),
        issue: f.issue === undefined ? undefined : String(f.issue),
      }))
      .filter((f) => f.file && Number.isFinite(f.line));
  } catch {
    return null;
  }
}

const samePath = (a: string, b: string) => {
  const x = a.replace(/^[ab]\//, "").replace(/\\/g, "/"), y = b.replace(/\\/g, "/");
  return x === y || x.endsWith("/" + y) || y.endsWith("/" + x);
};

/** A finding catches a bug if it names the bug's file and a line within `tolerance` of a marked line. */
export function catches(f: Finding, sites: BugSite[], tolerance = 2): boolean {
  return sites.some((s) => samePath(f.file, s.path) && s.lines.some((l) => Math.abs(l - f.line) <= tolerance));
}

export interface RunScore {
  caught: string[];
  missed: string[];
  /** Findings that matched no seeded bug. On a clean case every serious one is a false alarm. */
  unmatched: Finding[];
}

export function score(c: PreparedCase, findings: Finding[]): RunScore {
  const caught: string[] = [], missed: string[] = [];
  for (const b of c.bugs) (findings.some((f) => catches(f, b.sites)) ? caught : missed).push(b.id);
  const unmatched = findings.filter((f) => !c.bugs.some((b) => catches(f, b.sites)));
  return { caught, missed, unmatched };
}

export const isSerious = (f: Finding) => f.severity !== "low";

/** Deterministic shuffle (mulberry32), so a bundle run is reproducible. */
function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Merges cases into large PRs of about `size` cases each, so the bugs sit among a lot of unrelated change,
 * the way they do in a real release branch. Bug ids are prefixed with their case id; clashing paths get a
 * package prefix so two cases never edit the same file.
 */
export function bundleCases(cases: PreparedCase[], size: number, seed = 1): PreparedCase[] {
  const order = shuffled(cases, seed);
  const groups = Math.ceil(order.length / size);
  const bundles: PreparedCase[][] = Array.from({ length: groups }, () => []);
  order.forEach((c, i) => bundles[i % groups]!.push(c));
  return bundles.map((group, n) => {
    const used = new Set<string>();
    const files: PreparedFile[] = [];
    const bugs: PreparedCase["bugs"] = [];
    group.forEach((c, k) => {
      const rename = new Map<string, string>();
      for (const f of c.files) {
        const path = used.has(f.path) ? `packages/p${k + 1}/${f.path}` : f.path;
        used.add(path);
        rename.set(f.path, path);
        files.push({ ...f, path });
      }
      for (const b of c.bugs) bugs.push({ ...b, id: `${c.id}/${b.id}`, sites: b.sites.map((s) => ({ ...s, path: rename.get(s.path)! })) });
    });
    return { id: `bundle-${size}-${n + 1}`, title: `Release batch: ${group.map((c) => c.title).join("; ")}`, files, bugs };
  });
}
