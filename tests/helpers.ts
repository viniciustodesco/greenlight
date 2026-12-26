import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

const SRC = resolve(import.meta.dirname, "../src");
export const SID = "11111111-aaaa-4bbb-8ccc-000000000001";
export const OLD = Date.now() - 30 * 60_000;

export const human = (text: string, at = OLD, uuid = `h${at}`) =>
  ({ type: "user", uuid, timestamp: new Date(at).toISOString(), origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: text } });
export const reply = (text: string, at = OLD + 1000, extra: object = {}) =>
  ({ type: "assistant", uuid: `a${at}`, timestamp: new Date(at).toISOString(), message: { role: "assistant", content: [{ type: "text", text }] }, ...extra });

/** Isolated home with a fake `claude` that only lists sessions. */
export function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "greenlight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\n[ "$*" = "agents --json" ] || exit 9\ncat "${dir}/sessions.json"\n`);
  chmodSync(bin, 0o755);
  mkdirSync(join(dir, "projects", "p"), { recursive: true });
  const env = { ...process.env, GREENLIGHT_HOME: dir, GREENLIGHT_CLAUDE_BIN: bin,
    GREENLIGHT_PROJECTS_DIR: join(dir, "projects"), CLAUDE_CODE_SESSION_ID: "self", GREENLIGHT_ONLY: "", GREENLIGHT_NOTIFY: "0", GREENLIGHT_WATCH_MS: "50" };
  const run = (file: string, args: string[], input = "") => {
    const r = spawnSync(process.execPath, [join(SRC, file), ...args], { env, input, encoding: "utf8", timeout: 20_000 });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const own = join(dir, "own.jsonl");
  const write = (path: string, entries: object[]) => writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const w = {
    dir, own, write, env,
    sessions: (rows: object[]) => writeFileSync(join(dir, "sessions.json"), JSON.stringify(rows)),
    session: (extra: object = {}) => ({ sessionId: SID, cwd: "/tmp/app", name: "work", kind: "interactive", status: "idle", ...extra }),
    transcript: (entries: object[], id = SID) => write(join(dir, "projects", "p", `${id}.jsonl`), entries),
    cli: (...args: string[]) => run("cli.ts", args),
    hook: (event: object) => run("hook.ts", [], JSON.stringify({ transcript_path: own, ...event })),
    /** Operator types a prompt: the hook fires and the transcript records a human origin. */
    type: (prompt: string) => { write(own, [human(prompt, Date.now())]); return w.hook({ hook_event_name: "UserPromptSubmit", prompt }); },
    send: (message: string, to = "work") => w.hook({ hook_event_name: "PreToolUse", tool_name: "SendMessage", tool_input: { to, message } }),
    propose: (message: string) => w.cli("propose", SID, "--seen", "s", "--reason", "r", "--message", message),
  };
  w.sessions([w.session()]);
  w.transcript([human("do it"), reply("Shall I continue?")]);
  return w;
}
