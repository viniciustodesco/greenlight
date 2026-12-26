import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { human, OLD, reply, SID, world } from "./helpers.ts";

function start(t: TestContext, w: ReturnType<typeof world>) {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "../src/cli.ts"), "watch"], { env: w.env });
  t.after(() => child.kill());
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  return { running: () => child.exitCode === null, done: new Promise<{ code: number | null; out: string }>((r) => child.on("close", (code) => r({ code, out }))) };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("watch stays quiet while the session works and wakes when it stops", async (t) => {
  const w = world(t);
  w.sessions([w.session({ status: "busy" })]);
  const watcher = start(t, w);
  await pause(700);
  assert.equal(watcher.running(), true);
  w.sessions([w.session()]);
  const { code, out } = await watcher.done;
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).stopped[0].id, SID.slice(0, 8));
});

test("the same stop wakes only once; new activity wakes again", async (t) => {
  const w = world(t);
  await start(t, w).done;
  const second = start(t, w);
  await pause(700);
  assert.equal(second.running(), true);
  w.transcript([human("do it"), reply("Another question?", OLD + 5000)]);
  assert.equal((await second.done).code, 0);
});

test("a reviewed stop does not wake, and passing errors are tolerated", async (t) => {
  const w = world(t);
  w.cli("review", SID, "--decision", "leave", "--seen", "s", "--reason", "r");
  const watcher = start(t, w);
  await pause(400);
  writeFileSync(join(w.dir, "sessions.json"), "broken");
  await pause(200);
  w.sessions([w.session()]);
  await pause(300);
  assert.equal(watcher.running(), true);
  w.transcript([human("do it"), reply("Moved.", OLD + 5000)]);
  assert.equal((await watcher.done).code, 0);
});
