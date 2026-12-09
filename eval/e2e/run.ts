/**
 * End-to-end review eval: does a reviewer model catch more seeded bugs when it gets review-memory's lessons?
 *
 * For each case in eval/e2e/cases.json the same model reviews the same diff under two conditions:
 *   baseline  a plain senior-reviewer prompt
 *   memory    the same prompt plus what the skill tells an agent to pull from the server:
 *             search_lessons(diff, title) top 5 (hybrid) and the always-check list
 * Bugs are marked in the case files with `@bug:<id>`; markers are stripped before the model sees the code.
 * A bug counts as caught if a finding near a marked line (within 4) is confirmed by a judge model (default sonnet,
 * --judge to change) as describing that bug. The judge sees the bug and the findings, never the condition.
 * The report also prints the plain line-match rate (within 2 lines) so the judge's effect is visible.
 *
 * Models are called through the Claude Code CLI in an empty directory with no tools, no MCP servers and
 * no settings (`claude -p --tools "" --strict-mcp-config --setting-sources ""`), or through the
 * Messages API with --provider api (needs ANTHROPIC_API_KEY).
 *
 * Usage:
 *   npm run eval:e2e -- --model haiku --reps 3
 *   npm run eval:e2e -- --model sonnet --reps 3 --concurrency 4
 *   npm run eval:e2e -- --report              (tables from saved results only, no model calls)
 *   npm run eval:e2e -- --model haiku --bundle 6   (merge ~6 cases into one large PR; bugs buried in noise)
 *   options: --judge <model>  --cases id1,id2  --conditions baseline,memory  --misses  --file <cases.json>
 * Each run is saved to eval/e2e/results/<model>.jsonl and reused, so an interrupted run resumes.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LessonStore, type Lesson } from "../../src/lessons.js";
import { DEFAULT_STRATEGY, search } from "../../src/search.js";
import { renderLesson } from "../../src/server.js";
import { bundleCases, catches, isSerious, numberedDiff, parseFindings, prepareCase, score, unifiedDiff, type E2ECase, type Finding, type PreparedCase } from "./lib.js";

const CONDITIONS = ["baseline", "memory"] as const;
type Condition = (typeof CONDITIONS)[number];

const root = resolve(import.meta.dirname, "../..");
const resultsDir = resolve(root, "eval/e2e/results");
const store = LessonStore.fromFile(resolve(root, "data/lessons.json"));

// ---------- args ----------

const argv = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const flag = (name: string) => argv.includes(`--${name}`);
const model = opt("model", "haiku")!;
const reps = Number(opt("reps", "3"));
const concurrency = Number(opt("concurrency", "4"));
const provider = opt("provider", "cli") as "cli" | "api";
const onlyCases = opt("cases")?.split(",");
const bundle = Number(opt("bundle", "0"));
const setName = bundle ? `${model}-bundle${bundle}` : model;
const judgeModel = opt("judge", "sonnet")!;
const conditions = (opt("conditions")?.split(",") ?? [...CONDITIONS]) as Condition[];

// ---------- prompts ----------

const SYSTEM = `You are a senior engineer reviewing a pull request. Find real bugs: code that will behave wrongly, insecurely or lose data in a concrete scenario. Ignore style, naming and missing tests unless they hide a bug.

The diff shows each file's new line numbers in the left column ("+" added, "-" removed, " " unchanged context). Cite the new line number of the line that would need to change.

Reply with JSON only, no prose:
{"findings":[{"file":"<path>","line":<number>,"severity":"high|medium|low","issue":"<one sentence: what breaks and when>"}]}
If you find no bugs, reply {"findings":[]}.`;

function memoryBlock(c: PreparedCase): { text: string; ids: string[] } {
  const hits = search(store.all(), { query: c.title, diff: unifiedDiff(c.files) }, 5, DEFAULT_STRATEGY).map((h) => h.lesson);
  const seen = new Set(hits.map((l) => l.id));
  const checklist = store.checklist().filter((l) => !seen.has(l.id));
  const render = (ls: Lesson[]) => ls.map(renderLesson).join("\n\n");
  const text = `Before reviewing, you looked up known bug patterns for this change in the team's review memory.
For each pattern below, do its "Where to look" step against the diff. Report only patterns that actually apply as findings; ignore the ones that don't.

## Patterns matched to this change
${hits.length ? render(hits) : "(none matched)"}

## Always-check list
${render(checklist)}`;
  return { text, ids: [...hits, ...checklist].map((l) => l.id) };
}

function userPrompt(c: PreparedCase, condition: Condition): { prompt: string; lessons: string[] } {
  const pr = `Pull request: ${c.title}\n\n${numberedDiff(c.files)}`;
  if (condition === "baseline") return { prompt: pr, lessons: [] };
  const m = memoryBlock(c);
  return { prompt: `${m.text}\n\n---\n\n${pr}`, lessons: m.ids };
}

// ---------- model calls ----------

const sandbox = mkdtempSync(join(tmpdir(), "rm-e2e-"));

function callCli(prompt: string, model: string, system: string): Promise<string> {
  return new Promise((ok, fail) => {
    const args = ["-p", "--model", model, "--system-prompt", system, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--output-format", "json"];
    const child = spawn("claude", args, { cwd: sandbox, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => child.kill(), 300_000);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(out) as { result?: string; is_error?: boolean };
        if (res.is_error || typeof res.result !== "string") return fail(new Error(`claude error: ${out.slice(0, 300)}`));
        ok(res.result);
      } catch {
        fail(new Error(`claude exited ${code}: ${(err || out).slice(0, 300)}`));
      }
    });
    child.stdin.end(prompt);
  });
}

async function callApi(prompt: string, model: string, system: string): Promise<string> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("--provider api needs ANTHROPIC_API_KEY");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 4000, system, messages: [{ role: "user", content: prompt }] }),
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { content: { type: string; text?: string }[] };
  return body.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

const call = (prompt: string, m: string, system: string) => (provider === "api" ? callApi(prompt, m, system) : callCli(prompt, m, system));

async function review(prompt: string): Promise<{ findings: Finding[]; raw: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const raw = await call(prompt, model, SYSTEM);
      const findings = parseFindings(raw);
      if (findings) return { findings, raw };
      if (attempt >= 3) return { findings: [], raw };
    } catch (e) {
      if (attempt >= 3) throw e;
    }
  }
}

// ---------- judge ----------

/** Findings within this many lines of a marked bug line go to the judge. Wider than the line-only match, since the judge checks the content. */
const JUDGE_WINDOW = 4;

const JUDGE_SYSTEM = `You grade code review findings against a known bug. You are given the bug's description and a numbered list of findings a reviewer reported near the bug's location. Decide which findings, if any, identify this bug: they must name the same root cause or the same failing scenario, even in different words. A finding about a different problem on the same line does not count. A vague finding ("add validation", "handle errors") counts only if it clearly points at this bug's failure.

Reply with JSON only: {"match": <number of the best matching finding, or 0 if none>}`;

/**
 * Line proximity alone credits any finding that lands near a seeded bug, which rewards reviewers that report a lot.
 * So each nearby finding is confirmed by a fixed judge model that sees the bug and the findings, never the condition.
 * Returns the index of the matching finding, or -1.
 */
async function judge(bugSummary: string, candidates: { index: number; f: Finding }[]): Promise<number> {
  if (!candidates.length) return -1;
  const list = candidates.map((c, i) => `${i + 1}. (${c.f.file}:${c.f.line}) ${c.f.issue ?? ""}`).join("\n");
  const prompt = `Known bug: ${bugSummary}\n\nFindings near it:\n${list}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const raw = await call(prompt, judgeModel, JUDGE_SYSTEM);
      const m = /"match"\s*:\s*(\d+)/.exec(raw);
      if (!m) continue;
      const n = Number(m[1]);
      return n >= 1 && n <= candidates.length ? candidates[n - 1]!.index : -1;
    } catch (e) {
      if (attempt >= 3) throw e;
    }
  }
  throw new Error("judge gave no parseable answer");
}

async function judgeRow(c: PreparedCase, findings: Finding[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const b of c.bugs) {
    const candidates = findings.map((f, index) => ({ index, f })).filter(({ f }) => catches(f, b.sites, JUDGE_WINDOW));
    out[b.id] = await judge(b.summary, candidates);
  }
  return out;
}

// ---------- results store ----------

interface Row {
  model: string;
  case: string;
  condition: Condition;
  rep: number;
  lessons: string[];
  findings: Finding[];
  /** bug id → index of the finding the judge matched to it, or -1. */
  judged: Record<string, number>;
  parseFailed?: boolean;
}

const resultsFile = (m: string) => resolve(resultsDir, `${m.replace(/[^a-z0-9.-]/gi, "_")}.jsonl`);

function loadRows(file: string): Row[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
}

// ---------- report ----------

const pct = (x: number) => `${Math.round(x * 100)}%`;

function report(cases: PreparedCase[], rows: Row[], label: string) {
  const byId = new Map(cases.map((c) => [c.id, c]));
  console.log(`\n## ${label} (${rows.length} reviews, judge: ${judgeModel})\n`);
  console.log("| condition | bugs caught | covered by a lesson | not covered | clean PRs flagged | other findings / PR | line-only match |");
  console.log("|---|---|---|---|---|---|---|");
  const missesBy: Record<string, Map<string, number>> = {};
  for (const cond of CONDITIONS) {
    const rs = rows.filter((r) => r.condition === cond && byId.has(r.case));
    if (!rs.length) continue;
    let bugs = 0, caught = 0, lineCaught = 0, cov = 0, covCaught = 0, unc = 0, uncCaught = 0, clean = 0, cleanFlagged = 0, extra = 0, buggyRuns = 0;
    const misses = (missesBy[cond] = new Map<string, number>());
    for (const r of rs) {
      const c = byId.get(r.case)!;
      if (!c.bugs.length) {
        clean++;
        if (r.findings.some(isSerious)) cleanFlagged++;
        continue;
      }
      buggyRuns++;
      const used = new Set(Object.values(r.judged).filter((i) => i >= 0));
      extra += r.findings.filter((f, i) => !used.has(i) && isSerious(f)).length;
      const lineOnly = score(c, r.findings);
      for (const b of c.bugs) {
        const hit = (r.judged[b.id] ?? -1) >= 0;
        bugs++;
        if (hit) caught++;
        if (lineOnly.caught.includes(b.id)) lineCaught++;
        if (b.covered) { cov++; if (hit) covCaught++; } else { unc++; if (hit) uncCaught++; }
        if (!hit) misses.set(`${c.id}/${b.id}`, (misses.get(`${c.id}/${b.id}`) ?? 0) + 1);
      }
    }
    console.log(
      `| ${cond} | **${pct(caught / bugs)}** (${caught}/${bugs}) | ${pct(covCaught / Math.max(1, cov))} (${covCaught}/${cov}) | ${pct(uncCaught / Math.max(1, unc))} (${uncCaught}/${unc}) | ${pct(cleanFlagged / Math.max(1, clean))} (${cleanFlagged}/${clean}) | ${(extra / Math.max(1, buggyRuns)).toFixed(1)} | ${pct(lineCaught / bugs)} |`,
    );
  }
  if (flag("misses")) {
    for (const [cond, m] of Object.entries(missesBy)) {
      console.log(`\nmissed (${cond}): ` + [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}×${n}`).join(", "));
    }
  }
}

// ---------- main ----------

async function main() {
  const raw = JSON.parse(readFileSync(resolve(root, opt("file", "eval/e2e/cases.json")!), "utf8")) as { cases: E2ECase[] };
  const single = raw.cases.filter((c) => !onlyCases || onlyCases.includes(c.id)).map(prepareCase);
  const cases = bundle ? bundleCases(single, bundle) : single;

  if (flag("report")) {
    for (const f of existsSync(resultsDir) ? readdirSync(resultsDir).filter((f) => f.endsWith(".jsonl")) : []) {
      const rows = loadRows(resolve(resultsDir, f));
      const b = /-bundle(\d+)\.jsonl$/.exec(f);
      report(b ? bundleCases(single, Number(b[1])) : single, rows, f.replace(/\.jsonl$/, ""));
    }
    return;
  }

  mkdirSync(resultsDir, { recursive: true });
  const file = resultsFile(setName);
  const done = new Set(loadRows(file).map((r) => `${r.case}|${r.condition}|${r.rep}`));
  const jobs: { c: PreparedCase; condition: Condition; rep: number }[] = [];
  for (let rep = 1; rep <= reps; rep++)
    for (const c of cases) for (const condition of conditions) if (!done.has(`${c.id}|${condition}|${rep}`)) jobs.push({ c, condition, rep });

  console.error(`${model}: ${jobs.length} reviews to run (${done.size} already saved), concurrency ${concurrency}`);
  let next = 0, finished = 0, failed = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { c, condition, rep } = jobs[next++]!;
      const { prompt, lessons } = userPrompt(c, condition);
      try {
        const { findings, raw } = await review(prompt);
        const judged = await judgeRow(c, findings);
        const row: Row = { model, case: c.id, condition, rep, lessons, findings, judged };
        if (!findings.length && !/"findings"\s*:\s*\[\s*\]/.test(raw)) row.parseFailed = true;
        appendFileSync(file, JSON.stringify(row) + "\n");
      } catch (e) {
        failed++;
        console.error(`  ${c.id} ${condition} #${rep} failed: ${(e as Error).message}`);
      }
      finished++;
      if (finished % 10 === 0) console.error(`  ${finished}/${jobs.length}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failed) console.error(`${failed} reviews failed; rerun the same command to retry them.`);
  report(cases, loadRows(file), setName);
}

await main();
