/**
 * Retrieval eval: for each labelled case, does each strategy put the expected lessons in its top k,
 * and does it stay quiet on harmless changes?
 *
 * Two sets:
 *   eval/cases.json    dev set, written alongside the lessons. Tune against this one.
 *   eval/holdout.json  held-out set, written by a separate agent that saw only lesson titles and descriptions,
 *                      never the trigger keywords. Don't tune against it; it is the number to report.
 *
 * Usage: npm run eval            (prints tables)
 *        npm run eval:gate       (exits 1 if the default strategy drops below the gates; used in CI)
 *        npm run eval -- --misses (also lists every miss)
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LessonStore } from "../src/lessons.js";
import { DEFAULT_STRATEGY, search, STRATEGIES, type Strategy } from "../src/search.js";

const K = 3;
const GATES: Record<string, { recall: number; quiet: number }> = {
  dev: { recall: 0.9, quiet: 0.75 },
  holdout: { recall: 0.75, quiet: 0.6 },
};

interface Case {
  id: string;
  description?: string;
  diff?: string;
  query?: string;
  expected: string[];
}

interface Result {
  strategy: Strategy;
  recall: number;
  mrr: number;
  precision: number;
  quiet: number;
  misses: string[];
  noise: string[];
}

const root = resolve(import.meta.dirname, "..");
const store = LessonStore.fromFile(resolve(root, "data/lessons.json"));

function load(name: string): Case[] {
  const { cases } = JSON.parse(readFileSync(resolve(root, `eval/${name}.json`), "utf8")) as { cases: Case[] };
  for (const c of cases) for (const id of c.expected) if (!store.get(id)) throw new Error(`${name}/${c.id} expects unknown lesson ${id}`);
  return cases;
}

function evaluate(cases: Case[], strategy: Strategy): Result {
  let found = 0, expectedTotal = 0, returned = 0, relevant = 0, rrSum = 0, positives = 0, negatives = 0, quietNeg = 0;
  const misses: string[] = [];
  const noise: string[] = [];
  for (const c of cases) {
    const query = [c.description, c.query].filter(Boolean).join("\n");
    const hits = search(store.all(), { query, diff: c.diff }, K, strategy).map((h) => h.lesson.id);
    if (!c.expected.length) {
      negatives++;
      if (!hits.length) quietNeg++;
      else noise.push(`${c.id} → ${hits.join(",")}`);
      continue;
    }
    positives++;
    expectedTotal += c.expected.length;
    returned += hits.length;
    for (const id of c.expected) {
      if (hits.includes(id)) found++;
      else misses.push(`${c.id} → ${id}`);
    }
    relevant += hits.filter((h) => c.expected.includes(h)).length;
    const first = hits.findIndex((h) => c.expected.includes(h));
    rrSum += first >= 0 ? 1 / (first + 1) : 0;
  }
  return {
    strategy,
    recall: found / Math.max(1, expectedTotal),
    mrr: rrSum / Math.max(1, positives),
    precision: returned ? relevant / returned : 0,
    quiet: negatives ? quietNeg / negatives : 1,
    misses,
    noise,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
const showMisses = process.argv.includes("--misses");
let failed = false;

for (const set of ["dev", "holdout"] as const) {
  const cases = load(set === "dev" ? "cases" : "holdout");
  const neg = cases.filter((c) => !c.expected.length).length;
  console.log(`\n${set}: ${cases.length} cases (${neg} harmless), ${store.all().length} lessons, k=${K}\n`);
  console.log(`| strategy | recall@${K} | MRR | precision@${K} | quiet on harmless |`);
  console.log(`|---|---|---|---|---|`);
  const results = STRATEGIES.map((s) => evaluate(cases, s));
  for (const r of results) {
    const mark = r.strategy === DEFAULT_STRATEGY ? " (default)" : "";
    console.log(`| ${r.strategy}${mark} | ${pct(r.recall)} | ${r.mrr.toFixed(2)} | ${pct(r.precision)} | ${pct(r.quiet)} |`);
  }
  if (showMisses)
    for (const r of results) {
      if (r.misses.length) console.log(`\n${set}/${r.strategy} missed: ${r.misses.join(", ")}`);
      if (r.noise.length) console.log(`${set}/${r.strategy} noisy on: ${r.noise.join("; ")}`);
    }

  if (process.argv.includes("--gate")) {
    const g = GATES[set]!;
    const r = results.find((x) => x.strategy === DEFAULT_STRATEGY)!;
    const ok = r.recall >= g.recall && r.quiet >= g.quiet;
    console.log(
      `${ok ? "Gate passed" : "GATE FAILED"} (${set}): ${DEFAULT_STRATEGY} recall@${K} ${pct(r.recall)} (min ${pct(g.recall)}), quiet ${pct(r.quiet)} (min ${pct(g.quiet)})`,
    );
    if (!ok) failed = true;
  }
}

if (failed) process.exit(1);
