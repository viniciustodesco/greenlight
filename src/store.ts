import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const home = () => process.env["GREENLIGHT_HOME"] ?? ROOT;
const journal = () => join(home(), "state", "journal.jsonl");
const lessonsFile = () => join(home(), "profile", "lessons.jsonl");

export const DECISIONS = ["unblock", "leave", "needs_operator"] as const;
export type Decision = (typeof DECISIONS)[number];

export type Review = {
  kind: "review"; run: number; at: number; sessionId: string; name: string; cwd: string; state: string;
  decision: Decision; seen: string; reason: string; message: string | null; sensitive: boolean;
};
export type Event = { run: number; at: number } & (
  | { kind: "approved" } | { kind: "released"; auto?: boolean } | { kind: "sent"; detail: string }
  | { kind: "failed"; detail: string } | { kind: "reacted" } | { kind: "override"; words: string }
);
export type Run = Review & { status: "none" | "proposed" | Exclude<Event["kind"], "override">; approvedAt: number | null;
  sentAt: number | null; releasedAt: number | null; auto: boolean; overridden: boolean };

export type Lesson = {
  kind: "lesson"; id: number; at: number; scope: "general" | "project" | "session"; target: string | null;
  words: string; rule: string; hold: boolean; endsWhen: string | null; expiresAt: number | null;
};
type LessonEnd = { kind: "end"; id: number; at: number; evidence: string };

function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line, i) => {
    try {
      return JSON.parse(line) as T;
    } catch {
      throw new Error(`${path}:${i + 1} is not valid JSON; fix it before continuing`);
    }
  });
}

function append(path: string, row: object): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600, flush: true });
}

/** Serializes read-check-append across the CLI and the hooks. mkdir is atomic. */
export function locked<T>(work: () => T): T {
  const lock = join(home(), "state", ".lock");
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt >= 50) {
        const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
        throw new Error(`state is locked (${Math.round(age / 1000)}s); if no greenlight is running, remove ${lock}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function readRuns(): Run[] {
  const runs = new Map<number, Run>();
  for (const row of readLines<Review | Event>(journal())) {
    if (row.kind === "review") {
      runs.set(row.run, { ...row, status: row.message ? "proposed" : "none", approvedAt: null, sentAt: null, releasedAt: null, auto: false, overridden: false });
      continue;
    }
    const run = runs.get(row.run);
    if (!run) throw new Error(`event for unknown run ${row.run}`);
    if (row.kind === "override") run.overridden = true;
    else run.status = row.kind;
    if (row.kind === "approved") run.approvedAt = row.at;
    if (row.kind === "released") {
      run.releasedAt = row.at;
      run.auto = row.auto ?? false;
    }
    if (row.kind === "sent") run.sentAt = row.at;
  }
  return [...runs.values()];
}

export function getRun(number: number): Run {
  const run = readRuns().find((r) => r.run === number);
  if (!run) throw new Error(`no run ${number}`);
  return run;
}

export function addReview(review: Omit<Review, "kind" | "run" | "at">, now = Date.now()): number {
  return locked(() => {
    const run = Math.max(0, ...readRuns().map((r) => r.run)) + 1;
    append(journal(), { kind: "review", run, at: now, ...review } satisfies Review);
    return run;
  });
}

/** Call inside locked() when the event depends on the current status. */
export function addEvent(event: Event): void {
  append(journal(), event);
}

export function readLessons(now = Date.now()): Lesson[] {
  const active = new Map<number, Lesson>();
  for (const row of readLines<Lesson | LessonEnd>(lessonsFile())) {
    if (row.kind === "lesson") active.set(row.id, row);
    else active.delete(row.id);
  }
  return [...active.values()].filter((l) => l.expiresAt === null || l.expiresAt > now);
}

export function addLesson(lesson: Omit<Lesson, "kind" | "id" | "at">, now = Date.now()): number {
  return locked(() => {
    const id = Math.max(0, ...readLines<{ id: number }>(lessonsFile()).map((l) => l.id)) + 1;
    append(lessonsFile(), { kind: "lesson", id, at: now, ...lesson } satisfies Lesson);
    return id;
  });
}

export function endLesson(id: number, evidence: string, now = Date.now()): void {
  locked(() => {
    if (!readLessons(now).some((l) => l.id === id)) throw new Error(`no active lesson ${id}`);
    append(lessonsFile(), { kind: "end", id, at: now, evidence } satisfies LessonEnd);
  });
}

export function matches(lesson: Lesson, session: { sessionId: string; cwd: string }): boolean {
  if (lesson.scope === "general") return true;
  return lesson.target === (lesson.scope === "project" ? session.cwd : session.sessionId);
}
