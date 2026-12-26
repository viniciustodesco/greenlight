/** Approval rules. The operator's typed prompt, or the chosen limits, release one exact message, once. */
import { autoAllows, readLimits, type Limits } from "./limits.ts";
import { inScope, listSessions, observe, type Observed, type Session } from "./sessions.ts";
import { addEvent, locked, readRuns, type Run } from "./store.ts";
import { readTranscript, type Context, type Summary } from "./transcript.ts";

const MINUTE = 60_000;

// Stems, matched after accents, underscores, digits and camelCase are normalized. English and Portuguese.
const SENSITIVE = new RegExp("\\b(?:" +
  "(?:re|un|auto)?(?:deploy|pipeline|merg|publi[cq]|aprov|approv|apag|delet|remov|revo[gk]|exclu|destr|migra|reinici|restart|releas|" +
  "push|drop|truncat|purg|forc|reset|wip[ei]|kill|cancel|disabl|desativ|derrub)[a-z]*|" +
  "roll(?:ed|ing)?[ -]?back[a-z]*|prod|prd|producao|production|sobe|subir|suba|subindo|go live|kubectl|helm|terraform|rm|hard)\\b");

export function isSensitive(message: string): boolean {
  return SENSITIVE.test(message.replace(/([a-z])([A-Z])/g, "$1 $2").normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[_\d]+/g, " ").toLowerCase());
}

const PENDING = /\?|n['’]t\b|\bat[eé](?![\p{L}])|\b(?:until|once|unless|not|yet|still|remain|todo|to-do|plan|let me|ll|without|wait|hold|block|n[aã]o|ainda|sem|nem|aguard|esper|bloque|falta|precis|dev[eo]|pr[oó]xim|vou|vamos|posso|quer|pode|quando|antes|depois|need|must|should|will|going to|next|can|want|before|after|then|to be|ready|pending|pendente)/iu;
const FINISHED = /(?<![\p{L}\w-])(?:was|were|been|foi|foram|sido)\s+\p{L}+(?:ad[oa]s?|id[oa]s?|ed)(?![\p{L}\w-])/giu;

/**
 * Requests, commands and proposed messages match on any sensitive word. In the agent's prose, a finished
 * action ("the servers were restarted") is a report only in an
 * explicit past form, and only when nothing in the whole reply is asked, negated or left to do. Anything else counts.
 */
export function isSensitiveContext({ kind, text }: Context): boolean {
  if (kind !== "reply") return isSensitive(text);
  return isSensitive(PENDING.test(text) ? text : text.replace(FINISHED, " "));
}

/** The whole prompt must be the approval, so quoted or wrapped text never approves anything. */
export function parseApproval(prompt: string): { run: number; sensitive: boolean } | null {
  const match = /^\s*go\s+#?(\d{1,6})(\s+prod)?\s*[.!]?\s*$/i.exec(prompt);
  return match ? { run: Number(match[1]), sensitive: Boolean(match[2]) } : null;
}

export function approve(prompt: string, now = Date.now()): string | null {
  const parsed = parseApproval(prompt);
  if (!parsed) return null;
  return locked(() => {
    const run = readRuns().find((r) => r.run === parsed.run);
    if (!run) return `Greenlight: run ${parsed.run} does not exist. Nothing was approved.`;
    if (run.status !== "proposed" && run.status !== "approved") {
      return `Greenlight: run ${run.run} is "${run.status}" and cannot be approved. Propose again.`;
    }
    if (run.sensitive && !parsed.sensitive) {
      return `Greenlight: run ${run.run} is NOT approved. It touches production or an irreversible action; ` +
        `tell the operator what runs, where and the impact, and that it needs "go ${run.run} prod".`;
    }
    addEvent({ kind: "approved", run: run.run, at: now });
    return `Greenlight: the operator approved run ${run.run}. Send exactly the proposed message to "${run.name}" now.`;
  });
}

/**
 * The prompt hook also fires for messages from other sessions; only the transcript records who typed.
 * Claude Code may suggest "go N" as the next prompt; accepting a suggestion is not a typed approval.
 */
export function typedByHuman(own: Summary, run: Pick<Run, "run" | "at" | "sensitive">, ttl: number, now: number): boolean {
  return own.humans.some((h) => {
    const approval = h.typed ? parseApproval(h.text) : null;
    return approval?.run === run.run && (approval.sensitive || !run.sensitive) &&
      h.at >= run.at && now - h.at <= ttl; // NaN fails both comparisons.
  });
}

/** Why a proposal needs the operator, or null when the limits let it go alone. */
export function needsApproval(run: Pick<Run, "sensitive" | "sessionId">, current: Observed, runs: Run[], limits: Limits, now: number): string | null {
  if (run.sensitive) return "it touches production or an irreversible action";
  if (current.summary.awaitsOperator) return "the session asked for the operator's own decision";
  if (!autoAllows(limits, current.summary.signal)) return `the limits require approval for "${current.summary.signal}"`;
  const auto = runs.filter((r) => r.auto && r.releasedAt !== null);
  if (auto.filter((r) => now - r.releasedAt! < 60 * MINUTE).length >= limits.autoPerHour) return "the hourly automatic limit was reached";
  const since = current.summary.lastHumanAt ?? Infinity;
  if (auto.filter((r) => r.sessionId === run.sessionId && r.releasedAt! > since).length >= limits.autoPerSession) {
    return "the automatic limit for this session was reached";
  }
  return null;
}

const printable = (text: string) => text.replace(/[^\P{C}\n\t]/gu, "\uFFFD");

/** Shown by the hook straight from the journal, so the operator never depends on the model's retelling. */
export function describe(run: Run): string {
  return printable(`Greenlight run ${run.run} -> "${run.name}" (${run.sessionId.slice(0, 8)}, ${run.cwd})\n${run.message}\n` +
    `${run.sensitive ? "Needs" : "If your limits ask for approval, type"}: go ${run.run}${run.sensitive ? " prod" : ""}`);
}

export const freshProposals = (now = Date.now()) =>
  readRuns().filter((r) => r.status === "proposed" && now - r.at < MINUTE);

export function checkSend(to: string, message: string, runs: Run[], sessions: Session[],
  look: (session: Session) => Observed, limits: Limits, now: number): { run: Run; auto: boolean } | { deny: string } {
  // A "name [ref]" cannot be checked against a session id here, so only the exact reviewed name passes.
  const same = runs.filter((r) => r.message === message && r.name === to);
  const run = same.findLast((r) => r.status === "approved") ?? same.findLast((r) => r.status === "proposed");
  if (!run) return { deny: "no approved proposal has this exact recipient and message. Use propose first." };
  if (now - (run.approvedAt ?? run.at) > limits.approvalTtlMin * MINUTE) return { deny: `run ${run.run} expired. Propose again.` };
  if (!inScope(run.sessionId)) return { deny: "this Greenlight was started for another session only." };
  const named = sessions.filter((s) => s.name === run.name);
  if (named.length !== 1 || named[0]!.sessionId !== run.sessionId) {
    return { deny: `"${run.name}" no longer identifies only the reviewed session. Ask the operator to /rename it.` };
  }
  if (named[0]!.status !== "idle") return { deny: `the session is ${named[0]!.status}, not idle.` };
  const current = look(named[0]!);
  if (current.state !== run.state) return { deny: "the conversation changed since the review. Scan again." };
  if (current.summary.lastHumanAt === null || now - current.summary.lastHumanAt < limits.recentHumanMin * MINUTE) {
    return { deny: "the operator was in that session moments ago, or that cannot be verified." };
  }
  if (run.status === "approved") return { run, auto: false };
  const why = needsApproval(run, current, runs, limits, now);
  return why ? { deny: `run ${run.run} is not approved: ${why}. Wait for the operator's "go ${run.run}${run.sensitive ? " prod" : ""}".` }
    : { run, auto: true };
}

/** Returns the reason to deny, or null to let the call through. Consumes the approval. */
export function release(input: { to?: unknown; message?: unknown }, transcript: string | undefined, now = Date.now()): string | null {
  const to = String(input.to ?? "");
  const message = String(input.message ?? "");
  if (!message) return null; // A pure idle subscription sends nothing.
  const limits = readLimits();
  const sessions = listSessions();
  return locked(() => {
    const result = checkSend(to, message, readRuns(), sessions, observe, limits, now);
    if ("deny" in result) return result.deny;
    const { run, auto } = result;
    if (!auto && (!transcript || !typedByHuman(readTranscript(transcript, 5), run, limits.approvalTtlMin * MINUTE, now))) {
      return `the approval of run ${run.run} was not typed by the operator in this session after the proposal, ` +
        "in the required form (an accepted suggestion does not count).";
    }
    addEvent({ kind: "released", run: run.run, at: now, auto });
    return null;
  });
}

/** Closes the obvious side doors. This prevents mistakes; it is not a sandbox. */
export function checkBash(command: string): string | null {
  if (/\bclaude\b[^|;&]*\s(-p|--print|-r|--resume|-c|--continue)\b/.test(command)) return "do not drive other sessions through the claude CLI";
  if (/osascript|cc-socks|tmux\s+send/.test(command)) return "do not type into other sessions";
  if (/journal\.jsonl|src\/hook\.ts|src\/gate\.ts|GREENLIGHT_(?:HOME|ONLY)/.test(command)) return "approvals are written only by the operator's prompt";
  if (/limits\.json|(?:cli\.ts|greenlight)["']?\s+["']?limits["']?\s+[^\s|;&]/.test(command)) return "only the operator changes the limits, in their own terminal";
  return null;
}
