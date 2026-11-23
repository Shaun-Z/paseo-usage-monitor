import { describe, expect, test } from "vitest";
import type { UsageQuotaReading } from "./limits.shared";
import { pairQuotaRings } from "./quota-rings.shared";

function quota(
  id: string,
  window: "5h" | "weekly",
  overrides: Partial<UsageQuotaReading> = {},
): UsageQuotaReading {
  return {
    id,
    kind: "quota",
    label: window === "5h" ? "Session" : "Weekly",
    group: null,
    unit: "percent",
    percent: 20,
    used: null,
    limit: null,
    remaining: null,
    window: {
      label: window,
      durationMs: window === "5h" ? 18_000_000 : 604_800_000,
      resetsAt: null,
    },
    ...overrides,
  };
}

describe("quota ring pairing", () => {
  test("places 5h outside even when weekly arrives first, without moving other readings", () => {
    const short = quota("session", "5h");
    const weekly = quota("weekly", "weekly");
    const extra = quota("review", "5h", { label: "Code review" });
    expect(pairQuotaRings([weekly, extra, short])).toEqual([
      { kind: "pair", outer: short, inner: weekly },
      { kind: "single", reading: extra },
    ]);
  });

  test("keeps model pools, shared windows and weekly-only pools separate", () => {
    const gemini = quota("gemini-5h", "5h", { group: "Gemini" });
    const geminiWeek = quota("gemini-week", "weekly", { group: "Gemini" });
    const claude = quota("claude-5h", "5h", { group: "Claude/GPT" });
    const claudeWeek = quota("claude-week", "weekly", { group: "Claude/GPT" });
    const argon = quota("argon", "weekly", { group: "Argon" });
    const scoped = quota("scoped", "weekly", { models: ["Sonnet"] });
    expect(pairQuotaRings([gemini, claude, argon, scoped, claudeWeek, geminiWeek])).toEqual([
      { kind: "pair", outer: gemini, inner: geminiWeek },
      { kind: "pair", outer: claude, inner: claudeWeek },
      { kind: "single", reading: argon },
      { kind: "single", reading: scoped },
    ]);
  });

  test("recognizes window labels when duration is unavailable and model list order differs", () => {
    const short = quota("short", "5h", {
      label: "Gemini 5h",
      window: { label: "Session", durationMs: null, resetsAt: null },
      models: ["Flash", "Pro"],
    });
    const weekly = quota("long", "weekly", {
      label: "Gemini Weekly",
      models: ["Pro", "Flash"],
    });
    expect(pairQuotaRings([short, weekly])).toEqual([
      { kind: "pair", outer: short, inner: weekly },
    ]);
  });

  test("pairs common session and weekly-limit labels", () => {
    const short = quota("short", "5h", { label: "5-Hour Session" });
    const weekly = quota("long", "weekly", { label: "Weekly Limit" });
    expect(pairQuotaRings([short, weekly])).toEqual([
      { kind: "pair", outer: short, inner: weekly },
    ]);
  });

  test.each([
    { percent: null },
    { window: { label: "Session", durationMs: 86_400_000, resetsAt: null } },
    { models: ["Other model"] },
    { unit: "requests" as const },
  ])("leaves incompatible or unavailable values alone: %j", (override) => {
    const readings = [quota("short", "5h", override), quota("long", "weekly")];
    expect(pairQuotaRings(readings)).toEqual(
      readings.map((reading) => ({ kind: "single", reading })),
    );
  });

  test("does not guess between duplicate windows", () => {
    const readings = [quota("a", "5h"), quota("b", "5h"), quota("week", "weekly")];
    expect(pairQuotaRings(readings)).toEqual(
      readings.map((reading) => ({ kind: "single", reading })),
    );
  });
});
