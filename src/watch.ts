/** Blocks until a session stops with something new, then exits. Claude Code wakes the agent when it does. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scan } from "./scan.ts";
import { home } from "./store.ts";

const FAILURES = 20;
type Seen = { self: string; states: Record<string, string> };
const file = () => join(home(), "state", "watch.json");

function readSeen(self: string): Seen {
  try {
    const saved = existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) as Seen : null;
    if (saved?.self === self && saved.states) return saved; // A new Greenlight session starts fresh.
  } catch {
    // Losing this file only announces a session twice.
  }
  return { self, states: {} };
}

/** Each stop is announced once, even if the agent forgets to record it, so a wake-up can never loop. */
export function news(result: ReturnType<typeof scan>, self: string) {
  const seen = readSeen(self);
  const fresh = result.candidates.filter((c) => !c.reviewed && seen.states[c.id] !== c.state);
  if (fresh.length) {
    for (const c of fresh) seen.states[c.id] = c.state;
    mkdirSync(dirname(file()), { recursive: true, mode: 0o700 });
    writeFileSync(`${file()}.${process.pid}`, JSON.stringify(seen), { mode: 0o600 });
    renameSync(`${file()}.${process.pid}`, file());
  }
  return fresh;
}

export async function watch(intervalMs: number): Promise<object | null> {
  const self = process.env["CLAUDE_CODE_SESSION_ID"] ?? "manual";
  for (let failures = 0; ; ) {
    if (process.ppid === 1) return null; // The Greenlight session is gone.
    try {
      const fresh = news(scan(), self);
      if (fresh.length) return { stopped: fresh };
      failures = 0;
    } catch (error) {
      if (++failures >= FAILURES) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
