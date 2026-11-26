import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { z } from "zod";

/** Categories are failure modes, not incidents. A new lesson must fit one, or the category list grows on purpose. */
export const CATEGORIES = [
  "money-and-idempotency",
  "concurrency",
  "tests-that-pin-nothing",
  "auth-and-permissions",
  "migrations-and-data",
  "stale-verification",
  "alerts-and-observability",
  "untrusted-input",
] as const;

export const Category = z.enum(CATEGORIES);
export type Category = z.infer<typeof Category>;

export const LessonSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "id must be kebab-case"),
  title: z.string().min(10),
  category: Category,
  /** The general pattern, written so it applies beyond the bug that taught it. */
  pattern: z.string().min(40),
  /** The concrete next action for a reviewer. A lesson without one is an anecdote, and is rejected. */
  whereToLook: z.string().min(20),
  triggers: z.object({
    keywords: z.array(z.string().min(2)).min(1),
    filePatterns: z.array(z.string()).default([]),
  }),
  severity: z.enum(["high", "medium", "low"]).default("medium"),
  /** Always surfaced in the checklist resource. Keep this list short. */
  alwaysCheck: z.boolean().default(false),
});

export type Lesson = z.infer<typeof LessonSchema>;
export type LessonInput = z.input<typeof LessonSchema>;

const FileSchema = z.object({ lessons: z.array(LessonSchema) });

export class LessonStore {
  private lessons: Lesson[];

  constructor(
    lessons: Lesson[],
    private readonly filePath?: string,
  ) {
    const ids = new Set<string>();
    for (const l of lessons) {
      if (ids.has(l.id)) throw new Error(`duplicate lesson id: ${l.id}`);
      ids.add(l.id);
    }
    this.lessons = lessons;
  }

  static fromFile(filePath: string): LessonStore {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    const parsed = FileSchema.parse(raw);
    return new LessonStore(parsed.lessons, filePath);
  }

  all(): readonly Lesson[] {
    return this.lessons;
  }

  get(id: string): Lesson | undefined {
    return this.lessons.find((l) => l.id === id);
  }

  checklist(): Lesson[] {
    return this.lessons.filter((l) => l.alwaysCheck);
  }

  /** Validates the filing rule, rejects duplicates, persists, and writes an audit line. */
  add(input: LessonInput, audit?: { path: string; actor: string }): Lesson {
    const lesson = LessonSchema.parse(input);
    if (this.get(lesson.id)) throw new Error(`lesson already exists: ${lesson.id}`);
    this.lessons = [...this.lessons, lesson];
    if (this.filePath) {
      writeFileSync(this.filePath, JSON.stringify({ lessons: this.lessons }, null, 2) + "\n");
    }
    if (audit) {
      appendFileSync(
        audit.path,
        JSON.stringify({ at: new Date().toISOString(), actor: audit.actor, action: "add_lesson", id: lesson.id }) + "\n",
      );
    }
    return lesson;
  }
}
