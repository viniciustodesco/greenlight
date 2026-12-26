import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string };

export type Entry = {
  type?: string;
  subtype?: string;
  uuid?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  error?: string;
  origin?: { kind?: string } | null;
  promptSource?: string;
  content?: unknown;
  message?: { role?: string; content?: string | Block[] };
};

export type Signal = "waiting" | "error" | "decision" | "question" | "interrupted" | "stopped_by_user" | "idle";

export type Context = { kind: "request" | "reply" | "call"; text: string };

export type Summary = {
  lastId: string | null;
  signal: Signal;
  error: string | null;
  lastHumanAt: number | null;
  humans: { at: number; text: string; typed: boolean }[];
  replies: { at: number; text: string }[];
  recap: string | null;
  /** What a reply would act on: everything since the last earlier turn in which the agent did real work. */
  context: Context[];
  /** False when that earlier turn may lie before the part that was read. */
  contextComplete: boolean;
  /** The agent said it needs the operator's own yes, even without a question mark. */
  awaitsOperator: boolean;
};

const AWAITS = new RegExp([
  /\b(?:your|seus?|teu)\s+["“'*]*(?:yes|ok|sim|approval|go-ahead|decision|aprova[cç][aã]o|aval|decis[aã]o)(?![\p{L}])/u,
  /\b(?:decis[aã]o|a[cç][aã]o)\s+(?:[eé]\s+)?sua(?![\p{L}])/u, /\bdecis[aã]o para voc[eê]/u,
  /\bme (?:diga|confirme|d[eê]) (?:o |um )?["“'*]*(?:sim|ok)(?![\p{L}])/u,
  /\b(?:waiting (?:for|on) you(?:r)?|up to you|needs? your|your (?:call|move))\b/u,
].map((r) => r.source).join("|"), "iu");

const CHUNKS = [1, 8, 32].map((mb) => mb * 1024 * 1024);

export function findTranscript(projectsDir: string, sessionId: string): string | null {
  if (!/^[\w-]+$/.test(sessionId) || !existsSync(projectsDir)) return null;
  for (const dir of readdirSync(projectsDir)) {
    const path = join(projectsDir, dir, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

function readTail(path: string, bytes: number): { entries: Entry[]; whole: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, size - length + read);
      if (count === 0) break;
      read += count;
    }
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (size > length) lines.shift(); // The first line is probably cut.
    const entries: Entry[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as Entry);
      } catch {
        // The last line may still be being written.
      }
    }
    return { entries, whole: size <= length };
  } finally {
    closeSync(fd);
  }
}

/** Transcripts can exceed 100 MB: read the tail and grow only until enough human input is found. */
export function readTranscript(path: string, humans = 1): Summary {
  for (const bytes of CHUNKS) {
    const { entries, whole } = readTail(path, bytes);
    const summary = summarize(entries);
    summary.contextComplete ||= whole;
    if (whole || (summary.humans.length >= humans && (humans < 2 || summary.contextComplete)) || bytes === CHUNKS.at(-1)) return summary;
  }
  throw new Error("unreachable");
}

function textOf(entry: Entry): string {
  const content = entry.message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
}

function isHuman(entry: Entry): boolean {
  if (entry.type !== "user" || entry.isMeta) return false;
  return entry.origin?.kind === "human" || (!entry.origin && ["typed", "queued"].includes(entry.promptSource ?? ""));
}

/** Raw strings, not JSON: an escaped newline would glue "n" to the next command. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]);
}

// Text written to or searched in local files is not an action, and would flag nearly every coding session.
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "NotebookEdit", "Grep", "Glob"]);

function describeCall(block: Block): string {
  const name = block.name ?? "";
  if (!FILE_TOOLS.has(name)) return [name, ...strings(block.input)].join("\n");
  const input = block.input as { file_path?: unknown; notebook_path?: unknown } | undefined;
  return /Edit|Write/.test(name) ? `${name} ${String(input?.file_path ?? input?.notebook_path ?? "")}` : name;
}

export function summarize(entries: Entry[]): Summary {
  const out: Summary = {
    lastId: null, signal: "idle", error: null, lastHumanAt: null, humans: [], replies: [], recap: null, context: [], contextComplete: false, awaitsOperator: false,
  };
  const pending = new Map<string, string>();
  const turns: Context[][] = [[]];
  const calls = new Map<string, Block>();
  let stopped = false;
  let last: Entry | null = null;
  let lastReply: Entry | null = null;
  for (const entry of entries) {
    if (entry.isSidechain) continue;
    const at = Date.parse(entry.timestamp ?? "");
    if (entry.type === "system" && entry.subtype === "away_summary" && typeof entry.content === "string") {
      out.recap = entry.content;
    }
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    if (!entry.isMeta) last = entry;
    if (entry.type === "assistant") lastReply = entry;
    const text = textOf(entry);
    if (entry.type === "user" && text.startsWith("[Request interrupted by user")) {
      stopped = true; // Holds until the operator writes again, whatever lands in between.
    } else if (isHuman(entry)) {
      stopped = false;
      turns.push([{ kind: "request", text }]);
      out.recap = null; // An older recap no longer describes the session.
      pending.clear();
      lastReply = null;
      out.humans.push({ at, text, typed: entry.promptSource === "typed" || entry.promptSource === "queued" });
      if (Number.isFinite(at)) out.lastHumanAt = at;
    } else if (entry.type === "assistant" && text) {
      out.replies.push({ at, text });
      if (!entry.isApiErrorMessage) turns.at(-1)!.push({ kind: "reply", text });
    }
    if (Array.isArray(entry.message?.content)) {
      for (const block of entry.message.content) {
        if (block.type === "tool_use" && block.id) {
          pending.set(block.id, block.name ?? "");
          calls.set(block.id, block);
          turns.at(-1)!.push({ kind: "call", text: describeCall(block) });
        }
        if (block.type === "tool_result" && block.tool_use_id) pending.delete(block.tool_use_id);
      }
    }
  }
  // Repeated "go on" prompts that only met errors must not push the real work out of view.
  const earlier = turns.slice(0, -1).findLastIndex((turn) => turn.some((item) => item.kind !== "request"));
  out.contextComplete = earlier >= 1; // turns[0] has no request: it may be the end of a turn cut by the tail read.
  out.context = turns.slice(Math.max(0, earlier)).flat();
  const call = (text: string) => out.context.push({ kind: "call", text });
  for (const block of [...calls.values()].slice(-3)) call(describeCall(block));
  for (const id of pending.keys()) call(strings(calls.get(id)?.input).join("\n")); // A reply resumes these.
  const lastSaid = turns.at(-1)!.findLast((item) => item.kind === "reply")?.text ?? "";
  out.awaitsOperator = AWAITS.test(lastSaid) || AWAITS.test(out.recap ?? "");
  if (!last) return out;
  out.lastId = last.uuid ?? null;
  const text = textOf(last);
  // Automatic notifications can land after an API error without the agent ever recovering.
  if (stopped) out.signal = "stopped_by_user";
  else if (lastReply?.isApiErrorMessage) {
    out.signal = "error";
    out.error = lastReply.error ?? "unknown";
  } else if ([...pending.values()].some((name) => name === "AskUserQuestion" || name === "ExitPlanMode")) out.signal = "question";
  else if (pending.size > 0 || last.type === "user") out.signal = "interrupted";
  else if (out.awaitsOperator) out.signal = "decision";
  else if (/\?[\s*_)"'`]*$/.test(text)) out.signal = "question";
  return out;
}
