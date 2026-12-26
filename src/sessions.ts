import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { findTranscript, readTranscript, type Summary } from "./transcript.ts";

export type Status = "busy" | "waiting" | "idle" | "unknown";

export type Session = {
  sessionId: string;
  pid?: number;
  cwd: string;
  name: string;
  kind: string;
  status: Status;
  waitingFor: string | null;
};

export type Observed = Session & { summary: Summary; state: string };

const STATUS: Record<string, Status> = {
  busy: "busy", waiting: "waiting", idle: "idle",
  working: "busy", blocked: "waiting", done: "idle", failed: "idle", stopped: "idle", // background state
};

const projectsDir = () => process.env["GREENLIGHT_PROJECTS_DIR"] ?? join(homedir(), ".claude", "projects");

export function listSessions(): Session[] {
  const raw = execFileSync(process.env["GREENLIGHT_CLAUDE_BIN"] ?? "claude", ["agents", "--json"], {
    encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  });
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows)) throw new Error("claude agents --json did not return a list");
  return rows.map((row: Record<string, unknown>) => {
    if (typeof row["sessionId"] !== "string") throw new Error("session without sessionId");
    return {
      sessionId: row["sessionId"],
      ...(typeof row["pid"] === "number" ? { pid: row["pid"] } : {}),
      cwd: String(row["cwd"] ?? ""),
      name: String(row["name"] ?? row["sessionId"]),
      kind: String(row["kind"] ?? "unknown"),
      waitingFor: typeof row["waitingFor"] === "string" ? row["waitingFor"] : null,
      status: STATUS[String(row["status"] ?? row["state"])] ?? "unknown",
    };
  });
}

/** Changes whenever the conversation moves, so an approval cannot outlive what was reviewed. */
export function observe(session: Session, humans = 1): Observed {
  const path = findTranscript(projectsDir(), session.sessionId);
  if (!path) throw new Error("transcript not found");
  const summary = readTranscript(path, humans);
  if (!summary.lastId) throw new Error("transcript has no messages");
  if (session.status === "waiting") summary.signal = "waiting";
  const state = createHash("sha256").update(`${session.sessionId}:${summary.lastId}`).digest("hex").slice(0, 16);
  return { ...session, summary, state };
}

/** Set by `start --only`. The hooks inherit it from the Claude Code process, out of the agent's reach. */
export function inScope(sessionId: string): boolean {
  const only = process.env["GREENLIGHT_ONLY"];
  return !only || only === sessionId;
}

export function resolveSession(sessions: Session[], query: string): Session {
  const found = sessions.filter((s) => s.sessionId === query || s.name === query ||
    (query.length >= 6 && s.sessionId.startsWith(query)));
  if (found.length !== 1) throw new Error(`${found.length} open sessions match "${query}"; use the id from scan`);
  return found[0]!;
}
