/** Claude Code hook entry point. Any failure exits 2, which blocks the call. */
import { readFileSync } from "node:fs";
import { approve, checkBash, describe, freshProposals, release } from "./gate.ts";
import { redact } from "./redact.ts";
import { addEvent, locked, readRuns } from "./store.ts";

type Hook = {
  hook_event_name?: string; tool_name?: string; prompt?: string;
  transcript_path?: string; tool_input?: Record<string, unknown>; tool_response?: unknown; error?: unknown;
};

function deny(reason: string): void {
  console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Greenlight: ${reason}`,
  } }));
}

function recordDelivery(hook: Hook): void {
  const message = String(hook.tool_input?.["message"] ?? "");
  if (!message) return;
  locked(() => {
    const run = readRuns().findLast((r) => r.status === "released" && r.message === message);
    if (!run) return;
    const response = hook.tool_response as { success?: unknown } | undefined;
    const failed = hook.hook_event_name === "PostToolUseFailure" || response?.success === false;
    const raw = hook.error ?? hook.tool_response ?? "";
    const detail = redact(typeof raw === "string" ? raw : JSON.stringify(raw)).slice(0, 400);
    addEvent({ kind: failed ? "failed" : "sent", run: run.run, at: Date.now(), detail });
  });
}

try {
  const hook = JSON.parse(readFileSync(0, "utf8")) as Hook;
  if (hook.hook_event_name === "UserPromptSubmit") {
    const context = approve(hook.prompt ?? "");
    if (context) console.log(context);
  } else if (hook.hook_event_name === "PreToolUse") {
    const reason = hook.tool_name === "SendMessage" ? release(hook.tool_input ?? {}, hook.transcript_path)
      : hook.tool_name === "Bash" ? checkBash(String(hook.tool_input?.["command"] ?? "")) : null;
    if (reason) deny(reason);
  } else if (hook.tool_name === "Bash") {
    const runs = /\bpropose\b/.test(String(hook.tool_input?.["command"] ?? "")) ? freshProposals() : [];
    if (runs.length) console.log(JSON.stringify({ systemMessage: runs.map(describe).join("\n\n") }));
  } else {
    recordDelivery(hook);
  }
} catch (error) {
  console.error(`Greenlight hook failed: ${(error as Error).message}`);
  process.exitCode = 2;
}
