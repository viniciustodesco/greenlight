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
  assert.doesNotMatch(propose([human("do it"), call(1, "Write", { file_path: "a.ts", content: "delete x" }), ...quiet]), /prod$/);
});

test("an unread previous request makes the proposal sensitive", (t) => {
  const w = world(t);
  const filler = { type: "attachment", data: "x".repeat(17 * 1024 * 1024) };
  w.transcript([human("deploy it"), filler, filler, human("go on", OLD + 1), reply("Working.")]);
  assert.match(w.propose("Continue").out, /prod$/);
  w.transcript([human("write docs"), human("go on", OLD + 1), reply("Working.")]);
  assert.doesNotMatch(w.propose("Continue").out, /prod$/);
});
