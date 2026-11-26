import type { Lesson } from "./lessons.js";

/**
 * Retrieval strategies, kept side by side so the eval can compare them.
 * - "flat": keyword overlap against the whole lesson text, ignoring structure (how a growing notes file behaves).
 * - "indexed": uses each lesson's declared triggers (keywords + file patterns) with weights.
 * TODO: add "bm25" and "embeddings" and compare them in the eval.
 */
export const STRATEGIES = ["flat", "indexed"] as const;
export type Strategy = (typeof STRATEGIES)[number];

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

const STOPWORDS = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "it", "be", "with", "as", "at", "by", "this", "that", "from", "if", "not"]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Pulls changed file paths out of a unified diff. */
export function pathsFromDiff(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const git = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
    if (git) paths.add(git[2]);
    const plus = /^\+\+\+ b\/(\S+)/.exec(line);
    if (plus) paths.add(plus[1]);
  }
  return [...paths];
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`(^|/)${escaped}$`, "i");
}

function scoreFlat(lesson: Lesson, tokens: Set<string>): SearchHit {
  const text = tokenize(`${lesson.title} ${lesson.pattern} ${lesson.whereToLook}`);
  let score = 0;
  for (const t of new Set(text)) if (tokens.has(t)) score += 1;
  return { lesson, score, reasons: score ? [`${score} shared words`] : [] };
}

/**
 * Multi-word keywords match as a phrase in the raw text (so "for update" never matches a lone "update").
 * Single words match a token by prefix (so "log" matches "logged" and "logger").
 */
function keywordMatches(kw: string, rawText: string, tokens: Set<string>): boolean {
  const k = kw.toLowerCase().trim();
  if (/\s/.test(k)) return rawText.includes(k);
  for (const t of tokens) if (t === k || (k.length >= 3 && t.startsWith(k))) return true;
  return false;
}

function scoreIndexed(lesson: Lesson, rawText: string, tokens: Set<string>, paths: string[]): SearchHit {
  let score = 0;
  const reasons: string[] = [];
  for (const kw of lesson.triggers.keywords) {
    if (keywordMatches(kw, rawText, tokens)) {
      score += 3;
      reasons.push(`keyword "${kw}"`);
    }
  }
  for (const fp of lesson.triggers.filePatterns) {
    const re = globToRegExp(fp);
    const hit = paths.find((p) => re.test(p));
    if (hit) {
      score += 4;
      reasons.push(`file ${hit} matches ${fp}`);
    }
  }
  if (score > 0 && lesson.severity === "high") score += 1;
  return { lesson, score, reasons };
}

export function search(
  lessons: readonly Lesson[],
  input: SearchInput,
  k = 5,
  strategy: Strategy = "indexed",
): SearchHit[] {
  const text = [input.query ?? "", input.diff ?? ""].join("\n");
  const tokens = new Set(tokenize(text));
  const paths = [...new Set([...(input.paths ?? []), ...(input.diff ? pathsFromDiff(input.diff) : [])])];
  for (const p of paths) for (const t of tokenize(p)) tokens.add(t);

  const rawText = text.toLowerCase().replace(/\s+/g, " ");
  const hits = lessons.map((l) => (strategy === "flat" ? scoreFlat(l, tokens) : scoreIndexed(l, rawText, tokens, paths)));
  return hits
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || a.lesson.id.localeCompare(b.lesson.id))
    .slice(0, k);
}
