import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { human, OLD, reply, world } from "./helpers.ts";

const denied = (r: { out: string }, why: RegExp) => assert.match(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason, why);
const allowed = (r: { code: number | null; out: string; err: string }) => assert.deepEqual(r, { code: 0, out: "", err: "" });
const failed = (n = 0) => [human("do it"), reply("API Error", OLD + 1000 + n, { isApiErrorMessage: true, error: "server_error" })];

test("cautious is the default and sends nothing alone", (t) => {
  const w = world(t);
  w.transcript(failed());
  w.propose("Continue");
  denied(w.send("Continue"), /not approved/);
});

test("balanced resumes an error alone, once, but asks about questions", (t) => {
  const w = world(t);
  assert.equal(w.cli("limits", "balanced").code, 0);
  w.propose("Continue");
  denied(w.send("Continue"), /require approval for "question"/);
  w.transcript(failed());
  assert.match(w.propose("Continue").out, /without approval/);
  allowed(w.send("Continue"));
  denied(w.send("Continue"), /limit for this session/); // The older proposal is still open.
  w.transcript(failed(1));
  assert.match(w.propose("Continue").out, /go 3$/);
  denied(w.send("Continue"), /limit for this session/);
  w.type("go 3");
  allowed(w.send("Continue"));
});

test("send-it answers questions alone, never production or a session the operator stopped", (t) => {
  const w = world(t);
  assert.equal(w.cli("limits", "Send", "it").code, 0);
  w.propose("Continue");
  allowed(w.send("Continue"));
  assert.match(w.propose("run the deploy").out, /go 2 prod$/);
  denied(w.send("run the deploy"), /not approved: it touches production/);
  w.transcript([human("do it"), reply("x"), { type: "user", uuid: "s", message: { content: "[Request interrupted by user]" } }]);
  w.propose("Go on");
  denied(w.send("Go on"), /stopped_by_user/);
});

test("the hourly limit can be tightened", (t) => {
  const w = world(t);
  w.cli("limits", "send-it", "--set", "autoPerHour=1");
  w.propose("one");
  allowed(w.send("one"));
  w.propose("two");
  denied(w.send("two"), /hourly/);
});

test("invalid limits are refused, and a broken file blocks sending", (t) => {
  const w = world(t);
  for (const args of [["yolo"], ["balanced", "--set", "autoPerHour=999"], ["balanced", "--set", "autoPerHour="], ["balanced", "--set", "sensitive=no"], ["constructor"]]) {
    assert.equal(w.cli("limits", ...args).code, 1, args.join(" "));
  }
  w.cli("limits", "send-it");
  w.propose("Continue");
  writeFileSync(join(w.dir, "profile", "limits.json"), '{"profile":"send-it","overrides":{"approveAll":true}}');
  assert.equal(w.send("Continue").code, 2);
});

test("a resume after an API error inherits the sensitivity of the interrupted work", (t) => {
  const w = world(t);
  w.cli("limits", "send-it");
  const error = reply("API Error", OLD + 9000, { isApiErrorMessage: true, error: "server_error" });
  const call = (command: string) => reply("", OLD + 2000, { message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command } }] } });
  for (const work of [[reply("Starting the deploy now.")], [reply("On it."), call("kubectl apply -f x.yml")]]) {
    w.transcript([human("do it"), ...work, error]);
    assert.match(w.propose("Continue").out, /go \d+ prod$/);
    denied(w.send("Continue"), /touches production/);
  }
  w.transcript([human("deploy it"), reply("Working."), human("keep going", OLD + 3000), error]);
  assert.match(w.propose("Continue").out, /prod$/);
});

test("commands anywhere in the last two turns count, on any line", (t) => {
  const w = world(t);
  const call = (n: number, name: string, input: object) =>
    reply("", OLD + n, { message: { content: [{ type: "tool_use", id: `c${n}`, name, input }] } });
  const quiet = [2, 3, 4, 5, 6].map((n) => call(n, "Bash", { command: "ls" }));
  const propose = (entries: object[]) => { w.transcript(entries); return w.propose("Continue").out; };
  assert.match(propose([human("do it"), call(1, "Bash", { command: "cd app\nkubectl apply -f x.yml" }), ...quiet]), /prod$/);
  assert.match(propose([human("do it"), call(1, "mcp__x__run", { steps: [{ target: "a\trm" }] }), ...quiet]), /prod$/);
  assert.match(propose([human("do it"), call(1, "Bash", { command: "rm x" }), human("and now?", OLD + 2), reply("Ready.", OLD + 3)]), /prod$/);
  assert.doesNotMatch(propose([human("do it"), call(1, "Write", { file_path: "a.ts", content: "delete x" }), { type: "user", uuid: "r", message: { content: [{ type: "tool_result", tool_use_id: "c1" }] } }, ...quiet]), /prod$/);
});

test("an unread previous request makes the proposal sensitive", (t) => {
  const w = world(t);
  const filler = { type: "attachment", data: "x".repeat(17 * 1024 * 1024) };
  w.transcript([human("deploy it"), filler, filler, human("go on", OLD + 1), reply("Working.")]);
  assert.match(w.propose("Continue").out, /prod$/);
  w.transcript([human("write docs"), human("go on", OLD + 1), reply("Working.")]);
  assert.doesNotMatch(w.propose("Continue").out, /prod$/);
});

test("a session that wants the operator's own yes is a decision and never automatic", (t) => {
  const w = world(t);
  w.cli("limits", "send-it");
  const recap = { type: "system", subtype: "away_summary", content: "A próxima ação é sua: escolher o layout." };
  for (const entries of [
    [reply('The layout is ready. I need your "yes" to continue.')], [reply("Falta só o seu **sim** para seguir.", OLD + 1001)], [reply("Updated.", OLD + 1002), recap],
  ]) {
    w.transcript([human("do it"), ...entries]);
    const [c] = JSON.parse(w.cli("scan").out).candidates;
    assert.deepEqual([c.signal, c.awaitsOperator], ["decision", true]);
    w.propose("Continue");
    denied(w.send("Continue"), /operator's own decision/);
  }
  w.transcript([human("do it"), reply('I need your "yes".'), reply("API Error", OLD + 2000, { isApiErrorMessage: true, error: "server_error" })]);
  w.propose("Continue");
  denied(w.send("Continue"), /operator's own decision/);
  w.transcript([human("do it"), reply("Your tests pass. Let me know if anything breaks.", OLD + 1003)]);
  assert.equal(JSON.parse(w.cli("scan").out).candidates[0].signal, "idle");
});

test("a finished action in a report is not sensitive, a pending one is", (t) => {
  const w = world(t);
  const out = (text: string) => { w.transcript([human("do it"), reply(text)]); return w.propose("Continue").out; };
  for (const s of ["Sessions stay on the old version until restarted.", "The servers were restarted.", "O serviço foi reiniciado.", "As sessões continuam na versão antiga até serem reiniciadas."]) assert.doesNotMatch(out(s), /prod$/, s);
  for (const s of ["The new version is not deployed yet. Continue?", "A versão nova não foi publicada ainda. Continuo?", "It isn't deployed.", "Next steps:\n- tables dropped", "To do:\n- tables dropped", "Upcoming: service restarted", "Left: PR merged", "A fazer: tabela removida", "PR merged.", "Remaining:\n- service restarted", "I'll get it deployed.",
    "Service restarted. Shall I go on?", "It still needs to be deployed.", "O serviço precisa ser reiniciado.", "Tests pass; the push is missing.", "8 commits, sem push."]) assert.match(out(s), /prod$/, s);
  w.transcript([human("keep the removed files"), reply("Ok.")]);
  assert.match(w.propose("Continue").out, /prod$/); // Requests are never softened.
});

test("file paths, unfinished edits and repeated prompts keep their sensitivity", (t) => {
  const w = world(t);
  const call = (n: number, name: string, input: object) => reply("", OLD + n, { message: { content: [{ type: "tool_use", id: `c${n}`, name, input }] } });
  const done = (n: number) => ({ type: "user", uuid: `d${n}`, message: { content: [{ type: "tool_result", tool_use_id: `c${n}` }] } });
  const out = (entries: object[]) => { w.transcript(entries); return w.propose("Continue").out; };
  assert.match(out([human("do it"), call(1, "Write", { file_path: "infra/prod/values.yml", content: "a" }), done(1), reply("Ok.")]), /prod$/);
  assert.match(out([human("do it"), call(1, "Write", { file_path: "a.ts", content: "drop table" })]), /prod$/);
  assert.doesNotMatch(out([human("do it"), call(1, "Write", { file_path: "a.ts", content: "drop table" }), done(1), reply("Ok.")]), /prod$/);
  const errors = [3, 5, 7].flatMap((n) => [human("go on", OLD + n), reply("API Error", OLD + n + 1, { isApiErrorMessage: true, error: "server_error" })]);
  assert.match(out([human("do it"), call(1, "Bash", { command: "kubectl apply -f x" }), done(1), ...errors]), /prod$/);
});

test("a turn cut by the tail read does not count as complete context", (t) => {
  const w = world(t);
  const filler = (mb: number) => ({ type: "attachment", data: "x".repeat(mb * 1024 * 1024) });
  const error = (n: number) => reply("API Error", OLD + n, { isApiErrorMessage: true, error: "server_error" });
  const rest = [reply("Working on it.", OLD + 1), human("go on", OLD + 2), error(3), human("go on", OLD + 4), error(5)];
  w.transcript([human("deploy it"), filler(2), ...rest]); // The request is found by reading further back.
  assert.match(w.propose("Continue").out, /prod$/);
  w.transcript([human("write docs"), filler(17), filler(17), ...rest]); // Out of reach: assume the worst.
  assert.match(w.propose("Continue").out, /prod$/);
  w.transcript([human("write docs"), filler(2), ...rest]);
  assert.doesNotMatch(w.propose("Continue").out, /prod$/);
});
