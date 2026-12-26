/** Operator-chosen limits. Sensitive messages always need a typed approval; no profile or setting changes that. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { home } from "./store.ts";
import type { Signal } from "./transcript.ts";

export type Limits = {
  /** Signals whose non-sensitive proposals go out without approval. */
  auto: "never" | "resume" | "routine";
  approvalTtlMin: number;
  recentHumanMin: number;
  cooldownMin: number;
  /** Automatic messages to one session since the operator last wrote in it. */
  autoPerSession: number;
  autoPerHour: number;
};

export const PROFILES = {
  cautious: { auto: "never", approvalTtlMin: 10, recentHumanMin: 3, cooldownMin: 60, autoPerSession: 0, autoPerHour: 0 },
  balanced: { auto: "resume", approvalTtlMin: 15, recentHumanMin: 3, cooldownMin: 30, autoPerSession: 1, autoPerHour: 6 },
  "send-it": { auto: "routine", approvalTtlMin: 30, recentHumanMin: 1, cooldownMin: 10, autoPerSession: 5, autoPerHour: 30 },
} as const satisfies Record<string, Limits>;
export type ProfileName = keyof typeof PROFILES;

// A session the operator interrupted, or one waiting on a prompt, is never automatic.
const AUTO_SIGNALS: Record<Limits["auto"], Signal[]> = {
  never: [], resume: ["error", "interrupted"], routine: ["error", "interrupted", "question", "idle"],
};
const RANGE: Record<Exclude<keyof Limits, "auto">, [number, number]> = {
  approvalTtlMin: [1, 60], recentHumanMin: [1, 120], cooldownMin: [0, 1440], autoPerSession: [0, 20], autoPerHour: [0, 60],
};

export const autoAllows = (limits: Limits, signal: Signal) => AUTO_SIGNALS[limits.auto].includes(signal);

export function parseProfile(value: string): ProfileName {
  const name = value.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, "-");
  if (!Object.hasOwn(PROFILES, name)) throw new Error(`unknown profile "${value}"; use ${Object.keys(PROFILES).join(", ")}`);
  return name as ProfileName;
}

function validate(overrides: Record<string, unknown>): Partial<Limits> {
  for (const [key, value] of Object.entries(overrides)) {
    if (key === "auto") {
      if (typeof value !== "string" || !Object.hasOwn(AUTO_SIGNALS, value)) throw new Error("auto must be never, resume or routine");
    } else {
      if (!Object.hasOwn(RANGE, key)) throw new Error(`unknown limit "${key}"; use auto, ${Object.keys(RANGE).join(", ")}`);
      const [min, max] = RANGE[key as keyof typeof RANGE];
      if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
        throw new Error(`${key} must be an integer from ${min} to ${max}`);
      }
    }
  }
  return overrides as Partial<Limits>;
}

const file = () => join(home(), "profile", "limits.json");

/** Missing file means the strictest profile; a broken one throws, which blocks every send. */
export function readLimits(): Limits & { profile: ProfileName } {
  if (!existsSync(file())) return { profile: "cautious", ...PROFILES.cautious };
  const saved = JSON.parse(readFileSync(file(), "utf8")) as { profile?: unknown; overrides?: Record<string, unknown> };
  const profile = parseProfile(String(saved.profile));
  return { profile, ...PROFILES[profile], ...validate(saved.overrides ?? {}) };
}

export function saveLimits(name: string, settings: string[]): void {
  const profile = parseProfile(name);
  const overrides = validate(Object.fromEntries(settings.map((setting) => {
    const [key = "", value = ""] = setting.split("=", 2);
    return [key, key === "auto" || value.trim() === "" ? value : Number(value)];
  })));
  mkdirSync(dirname(file()), { recursive: true, mode: 0o700 });
  const temporary = `${file()}.${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify({ profile, overrides }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file());
}
