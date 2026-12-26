import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { redact } from "../src/redact.ts";
import { summarize } from "../src/transcript.ts";
import { human, OLD, reply, SID, world } from "./helpers.ts";

const id = (n: number) => `2222222${n}-aaaa-4bbb-8ccc-00000000000${n}`;

test("ranks by urgency and excludes self, busy and recent input", (t) => {
  const w = world(t);
  const s = (n: number, extra = {}) => w.session({ sessionId: id(n), name: `s${n}`, ...extra });
  w.sessions([s(1), s(2), s(3, { status: "waiting", waitingFor: "permission prompt" }), s(4, { status: "busy" }), s(5), s(6),
    w.session({ sessionId: "self" }), s(7, { status: undefined, state: "blocked" })]);
  w.transcript([human("a"), reply("Done.")], id(1));
  w.transcript([human("a"), reply("API Error", OLD, { isApiErrorMessage: true, error: "server_error" }),
    { type: "user", uuid: "n", origin: { kind: "task-notification" }, message: { content: "<task-notification>" } }], id(2));
  w.transcript([human("a"), reply("x")], id(3));
  w.transcript([human("now", Date.now()), reply("x")], id(5));
  w.transcript([human("a"), reply("x")], id(7));
  const out = JSON.parse(w.cli("scan").out);
  assert.deepEqual(out.candidates.map((c: { name: string; signal: string }) => [c.name, c.signal]),
    [["s3", "waiting"], ["s7", "waiting"], ["s2", "error"], ["s1", "idle"]]);
  assert.equal(out.running, 1);
  assert.equal(out.skipped[0].why, "recent human input");
  assert.equal(out.coverage, "partial"); // s6 has no transcript
});

test("a review cools down until the conversation moves", (t) => {
  const w = world(t);
  w.cli("review", SID, "--decision", "leave", "--seen", "s", "--reason", "r");
  assert.equal(JSON.parse(w.cli("scan").out).candidates.length, 0);
  w.transcript([human("do it"), reply("Shall I continue?"), reply("Another thing?", OLD + 5000)]);
  assert.equal(JSON.parse(w.cli("scan").out).candidates.length, 1);
});

test("a hold leaves the queue until it ends", (t) => {
  const w = world(t);
  assert.match(w.cli("teach", "--session", SID, "--words", "hold on", "--rule", "wait", "--hold").err, /--ends-when/);
  w.cli("teach", "--session", SID, "--words", "hold on", "--rule", "wait", "--hold", "--ends-when", "PR merged password=hunter22");
  assert.equal(JSON.parse(w.cli("scan").out).held[0].endsWhen, "PR merged password=[REDACTED]");
  w.cli("end-lesson", "1", "--evidence", "merged");
  const out = JSON.parse(w.cli("scan").out);
  assert.deepEqual([out.held.length, out.candidates.length], [0, 1]);
  assert.match(w.cli("end-lesson", "1", "--evidence", "x").err, /no active lesson/);
});

test("scan never writes, and state is private", (t) => {
  const w = world(t);
  w.cli("scan");
  assert.equal(statSync(join(w.dir, "state"), { throwIfNoEntry: false }), undefined);
  w.propose("Continue");
  assert.equal(statSync(join(w.dir, "state", "journal.jsonl")).mode & 0o077, 0);
});

test("large transcripts and cut lines are read from the tail", (t) => {
  const w = world(t);
  const filler = { type: "attachment", data: "é".repeat(400_000) };
  w.transcript([human("old"), filler, filler, filler, reply("Finished.")]);
  const [candidate] = JSON.parse(w.cli("scan").out).candidates;
  assert.deepEqual([candidate.lastRequest, candidate.lastReply], ["old", "Finished."]);
});

test("signals", () => {
  const tool = (name: string) => reply("", OLD, { message: { content: [{ type: "tool_use", id: "t", name }] } });
  assert.equal(summarize([human("a"), tool("AskUserQuestion")]).signal, "question");
  assert.equal(summarize([human("a"), tool("Bash")]).signal, "interrupted");
  assert.equal(summarize([human("a"), reply("May I continue?**")]).signal, "question");
  assert.equal(summarize([human("a"), { type: "user", uuid: "x", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } }]).signal, "stopped_by_user");
  assert.equal(summarize([]).lastId, null);
});

test("redaction", () => {
  const fake = ["gh" + "p_" + "a1B2".repeat(9), "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-def", "AKIA" + "ABCDEFGH12345678", "sk" + "_live_" + "a1B2".repeat(6), "AI" + "za" + "a1B2".repeat(9),
    "mongodb://user:p@ss@host/db", 'export "Password": "hunter22"', "AWS_SECRET_ACCESS_KEY=abc/def+1", "123.456.789-00", "Bearer abcdefgh123"];
  for (const secret of fake) assert.match(redact(secret), /\[REDACTED\]/, secret);
  assert.equal(redact("mongodb://user:p@ss@host/db"), "mongodb://[REDACTED]@host/db");
  assert.doesNotMatch(redact('"Password": "hunter22"'), /hunter22/);
  for (const plain of ["commit 96f3f1e0aa96f3f1e0aa96f3f1e0aa96f3f1e0aa", SID, "/Users/x/projects/sample-app/src/index.ts"]) {
    assert.equal(redact(plain), plain);
  }
});

test("an operator stop survives notifications and API errors", () => {
  const stop = { type: "user", uuid: "s", message: { content: "[Request interrupted by user]" } };
  const notice = { type: "user", uuid: "n", origin: { kind: "task-notification" }, message: { content: "<task-notification>" } };
  const error = reply("API Error", OLD, { isApiErrorMessage: true, error: "server_error" });
  for (const rest of [[stop, notice], [error, stop], [stop, error], [stop, notice, reply("Noted.")]]) {
    assert.equal(summarize([human("a"), ...rest]).signal, "stopped_by_user");
  }
  assert.equal(summarize([human("a"), stop, human("go on"), reply("Done.")]).signal, "idle");
});
