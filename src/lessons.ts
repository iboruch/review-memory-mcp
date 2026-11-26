import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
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
  "error-handling",
  "time-and-dates",
  "performance",
  "secrets-and-config",
  "api-contracts",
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

const FileSchema = z.object({ name: z.string().optional(), version: z.string().optional(), lessons: z.array(LessonSchema) });

export interface PackInfo {
  name: string;
  path?: string;
  count: number;
  writable: boolean;
}

export function readPack(filePath: string): { name: string; lessons: Lesson[] } {
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid lesson pack ${filePath}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const ids = new Set<string>();
  for (const l of parsed.data.lessons) {
    if (ids.has(l.id)) throw new Error(`duplicate lesson id in ${filePath}: ${l.id}`);
    ids.add(l.id);
  }
  return { name: parsed.data.name ?? basename(filePath, ".json"), lessons: parsed.data.lessons };
}

export interface LoadOptions {
  /** Read-only packs, merged in order; a later pack overrides an earlier lesson with the same id. */
  packs: string[];
  /** Optional team file that add_lesson writes to. Created on first write if missing. Loaded last, so it overrides packs. */
  writablePath?: string;
}

export class LessonStore {
  private lessons: Lesson[];
  private own: Lesson[];
  private packInfo: PackInfo[];

  constructor(
    lessons: Lesson[],
    private readonly writablePath?: string,
    packInfo?: PackInfo[],
    own?: Lesson[],
  ) {
    const ids = new Set<string>();
    for (const l of lessons) {
      if (ids.has(l.id)) throw new Error(`duplicate lesson id: ${l.id}`);
      ids.add(l.id);
    }
    this.lessons = lessons;
    this.own = own ?? (writablePath ? lessons : []);
    this.packInfo = packInfo ?? [{ name: "inline", count: lessons.length, writable: false }];
  }

  /** Single-file store (the file is also where writes go). */
  static fromFile(filePath: string): LessonStore {
    const { name, lessons } = readPack(filePath);
    return new LessonStore(lessons, filePath, [{ name, path: filePath, count: lessons.length, writable: true }]);
  }

  static load({ packs, writablePath }: LoadOptions): LessonStore {
    const merged = new Map<string, Lesson>();
    const info: PackInfo[] = [];
    for (const p of packs) {
      const { name, lessons } = readPack(p);
      for (const l of lessons) merged.set(l.id, l);
      info.push({ name, path: p, count: lessons.length, writable: false });
    }
    let own: Lesson[] = [];
    if (writablePath) {
      if (existsSync(writablePath)) own = readPack(writablePath).lessons;
      for (const l of own) merged.set(l.id, l);
      info.push({ name: "team", path: writablePath, count: own.length, writable: true });
    }
    return new LessonStore([...merged.values()], writablePath, info, own);
  }

  all(): readonly Lesson[] {
    return this.lessons;
  }

  packs(): readonly PackInfo[] {
    return this.packInfo;
  }

  get(id: string): Lesson | undefined {
    return this.lessons.find((l) => l.id === id);
  }

  checklist(): Lesson[] {
    return this.lessons.filter((l) => l.alwaysCheck);
  }

  /** Validates the filing rule, rejects duplicates, persists to the writable file only, and writes an audit line. */
  add(input: LessonInput, audit?: { path: string; actor: string }): Lesson {
    const lesson = LessonSchema.parse(input);
    if (this.get(lesson.id)) throw new Error(`lesson already exists: ${lesson.id}`);
    this.lessons = [...this.lessons, lesson];
    this.own = [...this.own, lesson];
    if (this.writablePath) {
      writeFileSync(this.writablePath, JSON.stringify({ name: "team", lessons: this.own }, null, 2) + "\n");
      const team = this.packInfo.find((p) => p.writable);
      if (team) team.count = this.own.length;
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
