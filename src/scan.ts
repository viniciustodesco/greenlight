import { readLimits, type Limits } from "./limits.ts";
import { redact } from "./redact.ts";
import { inScope, listSessions, observe, type Observed } from "./sessions.ts";
import { matches, readLessons, readRuns, type Lesson, type Run } from "./store.ts";
import type { Signal } from "./transcript.ts";

const URGENCY: Signal[] = ["waiting", "error", "decision", "question", "interrupted", "idle", "stopped_by_user"];

export function tail(text: string, limit = 500): string {
  const clean = redact(text); // Redact first: a cut credential would escape the patterns.
  return clean.length > limit ? `…${clean.slice(-limit)}` : clean;
}

export function classify(all: Observed[], runs: Run[], lessons: Lesson[], limits: Limits, now: number) {
  const candidates = [], held = [], skipped = [];
  for (const session of all) {
    const { sessionId, name, cwd, kind, summary, state } = session;
    const id = sessionId.slice(0, 8);
    const own = lessons.filter((l) => matches(l, session));
    const hold = own.find((l) => l.hold);
    if (hold) {
      held.push({ id, name, lesson: hold.id, rule: hold.rule, endsWhen: hold.endsWhen });
      continue;
    }
    if (summary.lastHumanAt === null) {
      skipped.push({ id, name, why: "last human input unknown" });
      continue;
    }
    if (now - summary.lastHumanAt < limits.recentHumanMin * 60_000) {
      skipped.push({ id, name, why: "recent human input" });
      continue;
    }
    const previous = runs.findLast((r) => r.sessionId === sessionId);
    if (previous && previous.state === state && now - previous.at < limits.cooldownMin * 60_000) {
      skipped.push({ id, name, why: `reviewed in run ${previous.run}, unchanged` });
      continue;
    }
    const last = summary.replies.at(-1);
    candidates.push({
      id, state, reviewed: previous?.state === state, name, cwd, kind, signal: summary.signal, waitingFor: session.waitingFor, error: summary.error,
      awaitsOperator: summary.awaitsOperator,
      idleMin: last ? Math.round((now - last.at) / 60_000) : null,
      lastRequest: tail(summary.humans.at(-1)?.text ?? "", 300),
      lastReply: tail(last?.text ?? ""),
      recap: summary.recap ? tail(summary.recap) : null,
      previousRun: previous ? { run: previous.run, decision: previous.decision, status: previous.status } : null,
      lessons: own.map((l) => ({ id: l.id, scope: l.scope, rule: l.rule, endsWhen: l.endsWhen })),
    });
  }
  candidates.sort((a, b) => URGENCY.indexOf(a.signal) - URGENCY.indexOf(b.signal) ||
    (a.idleMin ?? Infinity) - (b.idleMin ?? Infinity));
  return { candidates, held, skipped };
}

export function scan(now = Date.now()) {
  const limits = readLimits();
  const self = process.env["CLAUDE_CODE_SESSION_ID"];
  const sessions = listSessions();
  const errors: { id: string; error: string }[] = [];
  const observed: Observed[] = [];
  let running = 0;
  for (const session of sessions) {
    if (session.sessionId === self || !inScope(session.sessionId)) continue;
    if (session.status === "busy") {
      running++;
      continue;
    }
    try {
      if (session.status === "unknown") throw new Error("unknown session status");
      observed.push(observe(session));
    } catch (error) {
      errors.push({ id: session.sessionId.slice(0, 8), error: (error as Error).message });
    }
  }
  return { profile: limits.profile, only: process.env["GREENLIGHT_ONLY"] || null, coverage: errors.length ? "partial" : "full", running,
    ...classify(observed, readRuns(), readLessons(now), limits, now), errors };
}
