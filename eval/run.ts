/**
 * Retrieval eval: for each labelled case, does each strategy return the expected lessons in its top k?
 * Usage: npm run eval            (prints a table)
 *        npm run eval:gate       (exits 1 if the default strategy drops below the threshold; used in CI)
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LessonStore } from "../src/lessons.js";
import { search, STRATEGIES, type Strategy } from "../src/search.js";

const K = 3;
const GATE_STRATEGY: Strategy = "indexed";
const GATE_MIN_RECALL = 0.9;

interface Case {
  id: string;
  description: string;
  diff?: string;
  query?: string;
  expected: string[];
}

const root = resolve(import.meta.dirname, "..");
const store = LessonStore.fromFile(resolve(root, "data/lessons.json"));
const { cases } = JSON.parse(readFileSync(resolve(root, "eval/cases.json"), "utf8")) as { cases: Case[] };

for (const c of cases) for (const id of c.expected) if (!store.get(id)) throw new Error(`case ${c.id} expects unknown lesson ${id}`);

const results = STRATEGIES.map((strategy) => {
  let found = 0;
  let expectedTotal = 0;
  let returnedTotal = 0;
  let relevantReturned = 0;
  const misses: string[] = [];
  for (const c of cases) {
    const hits = search(store.all(), { query: c.query ?? c.description, diff: c.diff }, K, strategy).map((h) => h.lesson.id);
    expectedTotal += c.expected.length;
    returnedTotal += hits.length;
    for (const id of c.expected) {
      if (hits.includes(id)) found++;
      else misses.push(`${c.id} → ${id}`);
    }
    relevantReturned += hits.filter((h) => c.expected.includes(h)).length;
  }
  return {
    strategy,
    recall: found / expectedTotal,
    precision: returnedTotal ? relevantReturned / returnedTotal : 0,
    misses,
  };
});

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
console.log(`\nRetrieval eval: ${cases.length} cases, ${store.all().length} lessons, k=${K}\n`);
console.log(`| strategy | recall@${K} | precision@${K} |`);
console.log(`|---|---|---|`);
for (const r of results) console.log(`| ${r.strategy} | ${pct(r.recall)} | ${pct(r.precision)} |`);
for (const r of results) if (r.misses.length) console.log(`\n${r.strategy} missed: ${r.misses.join(", ")}`);

if (process.argv.includes("--gate")) {
  const gated = results.find((r) => r.strategy === GATE_STRATEGY)!;
  if (gated.recall < GATE_MIN_RECALL) {
    console.error(`\nGATE FAILED: ${GATE_STRATEGY} recall@${K} ${pct(gated.recall)} < ${pct(GATE_MIN_RECALL)}`);
    process.exit(1);
  }
  console.log(`\nGate passed: ${GATE_STRATEGY} recall@${K} ${pct(gated.recall)} >= ${pct(GATE_MIN_RECALL)}`);
}
