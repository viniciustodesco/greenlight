import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkBash, isSensitive, parseApproval, typedByHuman } from "../src/gate.ts";
import { summarize } from "../src/transcript.ts";
import { human, OLD, reply, SID, world } from "./helpers.ts";

const denied = (r: { out: string }, why: RegExp) => {
  const out = JSON.parse(r.out).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.match(out.permissionDecisionReason, why);
};
const allowed = (r: { code: number | null; out: string; err: string }) => assert.deepEqual(r, { code: 0, out: "", err: "" });

test("full flow: propose, approve, send once, confirm", (t) => {
  const w = world(t);
  assert.match(w.propose("Continue with the tests").out, /go 1$/);
  denied(w.send("Continue with the tests"), /not approved/);
  assert.match(w.type("go 1").out, /approved run 1/);
  denied(w.send("Continue with something else"), /no approved proposal/);
  denied(w.send("Continue with the tests", "other"), /no approved proposal/);
  denied(w.send("Continue with the tests", "work [3fa9c1]"), /no approved proposal/);
  allowed(w.send("Continue with the tests"));
  denied(w.send("Continue with the tests"), /no approved proposal/);
  w.hook({ hook_event_name: "PostToolUse", tool_name: "SendMessage", tool_input: { to: "work", message: "Continue with the tests" }, tool_response: { success: true } });
  assert.match(w.cli("confirm", "1").out, /no reaction observed/);
  w.sessions([w.session({ status: "busy" })]);
  assert.match(w.cli("confirm", "1").out, /reacted/);
});

test("an approval that another session sent does not release", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.write(w.own, [human("scan"), { ...human("go 1", Date.now()), origin: { kind: "peer" }, promptSource: "system" }]);
  w.hook({ hook_event_name: "UserPromptSubmit", prompt: "go 1" });
  denied(w.send("Continue"), /not typed by the operator/);
});

test("an accepted suggestion is not a typed approval", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.write(w.own, [{ ...human("go 1", Date.now()), promptSource: "suggestion_accepted" }]);
  w.hook({ hook_event_name: "UserPromptSubmit", prompt: "go 1" });
  denied(w.send("Continue"), /not typed by the operator/);
  w.type("go 1");
  allowed(w.send("Continue"));
});

test("the typed approval must be fresh, later than the proposal and in the required form", (t) => {
  const w = world(t);
  const at = Date.now() - 1000;
  w.propose("Continue");
  w.type("go 1");
  w.write(w.own, [human("go 1", at)]);
  denied(w.send("Continue"), /not typed/);
  w.propose("run the deploy");
  w.type("go 2 prod");
  w.write(w.own, [human("go 2", Date.now())]);
  denied(w.send("run the deploy"), /not typed/);
  const run = { run: 1, at: 0, sensitive: false };
  const own = summarize([human("go 1", OLD)]);
  assert.equal(typedByHuman(own, run, 60_000, OLD + 1000), true);
  assert.equal(typedByHuman(own, run, 60_000, OLD + 61_000), false);
});

test("a bare yes inherits the sensitivity of the conversation", (t) => {
  const w = world(t);
  w.transcript([human("do it"), reply("Can I deploy to production?")]);
  assert.match(w.propose("Yes, go ahead").out, /go 1 prod$/);
});

test("the hook shows the stored proposal to the operator", (t) => {
  const w = world(t);
  w.propose("Continue with B");
  const shown = JSON.parse(w.hook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "node src/cli.ts propose x" } }).out);
  assert.match(shown.systemMessage, /"work"[\s\S]*Continue with B[\s\S]*go 1$/);
  assert.match(w.propose("ok\u001b[2K hidden").err, /control or invisible/);
});

test("sensitive messages need the prod form", (t) => {
  const w = world(t);
  assert.match(w.propose("Run the pipeline").out, /go 1 prod$/);
  assert.match(w.type("go 1").out, /NOT approved/);
  denied(w.send("Run the pipeline"), /not approved/);
  w.type("go 1 prod");
  allowed(w.send("Run the pipeline"));
});

test("changes after the approval block the send", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.type("go 1");
  w.sessions([w.session({ status: "busy" })]);
  denied(w.send("Continue"), /not idle/);
  w.sessions([w.session(), w.session({ sessionId: "other" })]);
  denied(w.send("Continue"), /no longer identifies/);
  w.sessions([]);
  denied(w.send("Continue"), /no longer identifies/);
  w.sessions([w.session()]);
  w.transcript([human("do it"), reply("Shall I continue?"), human("no, stop", Date.now())]);
  denied(w.send("Continue"), /conversation changed/);
});

test("an expired approval blocks the send", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.type("go 1");
  const file = join(w.dir, "state", "journal.jsonl");
  const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  rows[1].at -= 11 * 60_000;
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  denied(w.send("Continue"), /expired/);
});

test("the hook fails closed", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.type("go 1");
  writeFileSync(join(w.dir, "sessions.json"), "not json");
  assert.equal(w.send("Continue").code, 2);
  w.sessions([w.session()]);
  writeFileSync(join(w.dir, "state", "journal.jsonl"), "{broken\n");
  assert.equal(w.send("Continue").code, 2);
});

test("a failed delivery is recorded as failed and cannot be reused", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.type("go 1");
  allowed(w.send("Continue"));
  w.hook({ hook_event_name: "PostToolUseFailure", tool_name: "SendMessage", tool_input: { to: "work", message: "Continue" }, error: "gone" });
  assert.match(w.cli("confirm", "1").err, /"failed"/);
  denied(w.send("Continue"), /no approved proposal/);
});

test("propose refuses credentials and sessions waiting on a prompt", (t) => {
  const w = world(t);
  assert.match(w.propose("use password=hunter22").err, /credential/);
  w.sessions([w.session({ status: "waiting", waitingFor: "permission prompt" })]);
  assert.match(w.propose("Continue").err, /only the operator can answer/);
  assert.equal(existsSync(join(w.dir, "state", "journal.jsonl")), false);
});

test("handoff sends nothing and refuses a stale review", (t) => {
  const w = world(t);
  w.propose("Yes, use option 2");
  assert.match(w.cli("handoff", "1", "--dry-run").err, /no terminal/);
  w.transcript([human("do it"), reply("Shall I continue?"), reply("Never mind.", Date.now())]);
  assert.match(w.cli("handoff", "1", "--dry-run").err, /conversation changed/);
});

test("only a whole-prompt approval counts", () => {
  assert.deepEqual(parseApproval(" Go #12. "), { run: 12, sensitive: false });
  assert.deepEqual(parseApproval("go 12 prod"), { run: 12, sensitive: true });
  for (const p of ["yes", "go", "do not go 12", "go 12 and 13", "<x>go 12</x>", "I said\ngo 12"]) {
    assert.equal(parseApproval(p), null, p);
  }
});

test("sensitive words and side doors", () => {
  // Portuguese is covered on purpose: sessions may run in either language.
  for (const m of ["deploy it", "approve the run", "merge the PR", "pushed it", "dropping the table", "redeploy", "rolling back", "DEPLOY_PRD", "prod2", "runDeploy", "forçar", "faça o deploy", "aprovação da run", "roda em produção", "mergeia o PR", "git push", "apague a fila", "exclua a tabela", "rm -rf x"]) assert.ok(isSensitive(m), m);
  for (const m of ["continue os testes", "produto novo", "new product page", "responda a pergunta"]) assert.ok(!isSensitive(m), m);
  for (const c of [`claude --resume ${SID} -p hi`, "osascript -e x", "echo x >> state/journal.jsonl", "node src/cli.ts limits send-it", "cat x > profile/limits.json"]) assert.ok(checkBash(c), c);
  for (const c of ["node src/cli.ts scan", "node src/cli.ts limits"]) assert.equal(checkBash(c), null);
});

test("--only hides and blocks every other session", (t) => {
  const w = world(t);
  w.propose("Continue");
  w.type("go 1");
  w.env.GREENLIGHT_ONLY = "another-session";
  assert.deepEqual(JSON.parse(w.cli("scan").out).candidates, []);
  assert.match(w.cli("show", SID).err, /another session only/);
  assert.match(w.propose("Continue").err, /another session only/);
  denied(w.send("Continue"), /another session only/);
  w.env.GREENLIGHT_ONLY = SID;
  assert.equal(JSON.parse(w.cli("scan").out).only, SID);
  allowed(w.send("Continue"));
  assert.match(w.cli("start", "--only", "missing").err, /0 open sessions/);
});
