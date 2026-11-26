import type { Lesson } from "./lessons.js";

/**
 * Retrieval strategies, kept side by side so the eval can compare them.
 * - "flat": word overlap against the whole lesson text, ignoring structure (how a growing notes file behaves).
 * - "indexed": each lesson's declared triggers (keywords + file patterns), weighted.
 * - "bm25": classic BM25 ranking over lesson text + keywords, no declared structure needed.
 * - "hybrid": reciprocal-rank fusion of indexed and bm25.
 */
export const STRATEGIES = ["flat", "indexed", "bm25", "hybrid"] as const;
export type Strategy = (typeof STRATEGIES)[number];
export const DEFAULT_STRATEGY: Strategy = "hybrid";

export interface SearchInput {
  query?: string;
  diff?: string;
  paths?: string[];
}

export interface SearchHit {
  lesson: Lesson;
  score: number;
  reasons: string[];
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "it", "be", "with", "as", "at", "by", "this", "that",
  "from", "if", "not", "are", "was", "were", "has", "have", "but", "so", "its", "into", "than", "then", "when", "which", "can",
  "const", "let", "var", "return", "function", "export", "import", "new", "true", "false", "null", "undefined", "src", "ts", "js",
  "diff", "git", "lib", "index",
]);

/** Lowercased tokens. camelCase and snake_case identifiers also yield their parts (idempotencyKey → idempotencykey, idempotency, key). */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[^A-Za-z0-9_]+/)) {
    if (!raw) continue;
    const whole = raw.toLowerCase();
    if (whole.length > 1 && !STOPWORDS.has(whole)) out.push(whole);
    const parts = raw.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).filter(Boolean);
    if (parts.length > 1) {
      for (const p of parts) {
        const lp = p.toLowerCase();
        if (lp.length > 1 && !STOPWORDS.has(lp)) out.push(lp);
      }
    }
  }
  return out;
}

/** Deliberately tiny stemmer: enough to join payout/payouts, retry/retries/retried, log/logged/logging. */
export function stem(t: string): string {
  if (t.length <= 4) return t;
  if (t.endsWith("ies")) return t.slice(0, -3) + "y";
  if (t.endsWith("ied")) return t.slice(0, -3) + "y";
  if (t.endsWith("ing") && t.length > 6) return undouble(t.slice(0, -3));
  if (t.endsWith("ed") && t.length > 5) return undouble(t.slice(0, -2));
  if (t.endsWith("es") && /(ss|sh|ch|x)es$/.test(t)) return t.slice(0, -2);
  if (t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}
function undouble(t: string): string {
  return /([b-df-hj-np-tv-z])\1$/.test(t) ? t.slice(0, -1) : t;
}

/** Pulls changed file paths out of a unified diff. */
export function pathsFromDiff(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const git = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
    if (git) paths.add(git[2]!);
    const plus = /^\+\+\+ b\/(\S+)/.exec(line);
    if (plus) paths.add(plus[1]!);
  }
  return [...paths];
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0001")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0001/g, "(.*/)?")
    .replace(/\u0000/g, ".*");
  return new RegExp(`(^|/)${escaped}$`, "i");
}

interface Prepared {
  text: string;
  tokens: Set<string>;
  stems: string[];
  paths: string[];
}

function prepare(input: SearchInput): Prepared {
  const text = [input.query ?? "", input.diff ?? ""].join("\n");
  const paths = [...new Set([...(input.paths ?? []), ...(input.diff ? pathsFromDiff(input.diff) : [])])];
  const toks = tokenize(text);
  for (const p of paths) toks.push(...tokenize(p));
  return {
    text: text.toLowerCase().replace(/\s+/g, " "),
    tokens: new Set(toks),
    stems: toks.map(stem),
    paths,
  };
}

// ---------- flat ----------

function scoreFlat(lesson: Lesson, q: Prepared): SearchHit {
  const words = new Set(tokenize(`${lesson.title} ${lesson.pattern} ${lesson.whereToLook}`));
  let score = 0;
  for (const t of words) if (q.tokens.has(t)) score += 1;
  return { lesson, score, reasons: score ? [`${score} shared words`] : [] };
}

// ---------- indexed ----------

/**
 * Multi-word keywords match as a phrase in the raw text (so "for update" never matches a lone "update").
 * Single words match a token by prefix (so "log" matches "logged" and "logger").
 */
function keywordMatches(kw: string, q: Prepared): boolean {
  const k = kw.toLowerCase().trim();
  if (/[\s.$[\]()]/.test(k)) return q.text.includes(k);
  for (const t of q.tokens) if (t === k || (k.length >= 3 && t.startsWith(k))) return true;
  return false;
}

function scoreIndexed(lesson: Lesson, q: Prepared): SearchHit {
  let score = 0;
  const reasons: string[] = [];
  for (const kw of lesson.triggers.keywords) {
    if (keywordMatches(kw, q)) {
      score += 3;
      reasons.push(`keyword "${kw}"`);
    }
  }
  for (const fp of lesson.triggers.filePatterns) {
    const re = globToRegExp(fp);
    const hit = q.paths.find((p) => re.test(p));
    if (hit) {
      score += 4;
      reasons.push(`file ${hit} matches ${fp}`);
    }
  }
  if (score > 0 && lesson.severity === "high") score += 1;
  return { lesson, score, reasons };
}

// ---------- bm25 ----------

const K1 = 1.2;
const B = 0.75;
/** Below this, a BM25 match is treated as noise. Tuned on eval/cases.json (dev), checked on eval/holdout.json. */
export const BM25_MIN_SCORE = 8;

interface Bm25Index {
  docs: { lesson: Lesson; tf: Map<string, number>; len: number }[];
  idf: Map<string, number>;
  avgLen: number;
}

const bm25Cache = new WeakMap<readonly Lesson[], Bm25Index>();

function lessonTerms(l: Lesson): string[] {
  const kw = l.triggers.keywords.flatMap((k) => tokenize(k));
  const fp = l.triggers.filePatterns.flatMap((p) => tokenize(p.replace(/\*/g, " ")));
  // Keywords count twice: they are the author's own statement of what the lesson is about.
  return [...tokenize(`${l.title} ${l.pattern} ${l.whereToLook}`), ...kw, ...kw, ...fp].map(stem);
}

function bm25Index(lessons: readonly Lesson[]): Bm25Index {
  const cached = bm25Cache.get(lessons);
  if (cached) return cached;
  const docs = lessons.map((lesson) => {
    const terms = lessonTerms(lesson);
    const tf = new Map<string, number>();
    for (const t of terms) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { lesson, tf, len: terms.length };
  });
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const n = docs.length;
  const idf = new Map<string, number>();
  for (const [t, f] of df) idf.set(t, Math.log(1 + (n - f + 0.5) / (f + 0.5)));
  const index = { docs, idf, avgLen: docs.reduce((s, d) => s + d.len, 0) / Math.max(1, n) };
  bm25Cache.set(lessons, index);
  return index;
}

function scoreBm25(lessons: readonly Lesson[], q: Prepared): SearchHit[] {
  const { docs, idf, avgLen } = bm25Index(lessons);
  const qTerms = new Set(q.stems);
  return docs.map(({ lesson, tf, len }) => {
    let score = 0;
    const contrib: [string, number][] = [];
    for (const t of qTerms) {
      const f = tf.get(t);
      if (!f) continue;
      const s = (idf.get(t) ?? 0) * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * len) / avgLen)));
      score += s;
      contrib.push([t, s]);
    }
    contrib.sort((a, b) => b[1] - a[1]);
    return { lesson, score, reasons: contrib.length ? [`terms: ${contrib.slice(0, 4).map(([t]) => t).join(", ")}`] : [] };
  });
}

// ---------- hybrid ----------

const RRF_K = 10;

function fuse(lists: SearchHit[][]): SearchHit[] {
  const acc = new Map<string, SearchHit>();
  for (const list of lists) {
    list.forEach((h, rank) => {
      const prev = acc.get(h.lesson.id);
      const add = 1 / (RRF_K + rank + 1);
      if (prev) {
        prev.score += add;
        prev.reasons.push(...h.reasons);
      } else acc.set(h.lesson.id, { lesson: h.lesson, score: add, reasons: [...h.reasons] });
    });
  }
  return [...acc.values()];
}

// ---------- entry point ----------

const rank = (hits: SearchHit[]) =>
  hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score || a.lesson.id.localeCompare(b.lesson.id));

export function search(
  lessons: readonly Lesson[],
  input: SearchInput,
  k = 5,
  strategy: Strategy = DEFAULT_STRATEGY,
): SearchHit[] {
  const q = prepare(input);
  let hits: SearchHit[];
  switch (strategy) {
    case "flat":
      hits = rank(lessons.map((l) => scoreFlat(l, q)));
      break;
    case "indexed":
      hits = rank(lessons.map((l) => scoreIndexed(l, q)));
      break;
    case "bm25":
      hits = rank(scoreBm25(lessons, q).filter((h) => h.score >= BM25_MIN_SCORE));
      break;
    case "hybrid": {
      const idx = rank(lessons.map((l) => scoreIndexed(l, q)));
      const bm = rank(scoreBm25(lessons, q).filter((h) => h.score >= BM25_MIN_SCORE));
      hits = rank(fuse([idx, bm]));
      break;
    }
  }
  return hits.slice(0, k);
}
