import { describe, expect, test } from "vitest";
import {
  type UsageBalanceReading,
  type UsageDisplay,
  type UsagePillDisplay,
  UsagePillDisplaySchema,
  type UsageProviderSnapshot,
  type UsageQuotaReading,
  type UsageRateReading,
} from "./limits.shared";
import {
  composerPillId,
  getDefaultPillMatchRules,
  isDashboardVisible,
  matchesPillSelection,
  pillMetrics,
  pillRingCells,
  pillRingPair,
  type ResolvedPillSettings,
  resolvePillSettings,
  selectComposerPills,
  selectPillReading,
  usageWindowRows,
  withPairedReadout,
} from "./pills.shared";

const FIVE_HOURS_MS = 18_000_000;
const SEVEN_DAYS_MS = 604_800_000;

function pill(overrides: Partial<UsagePillDisplay> = {}): UsagePillDisplay {
  return {
    enabled: true,
    visibility: "always",
    label: "provider",
    readout: "percent",
    ...overrides,
  };
}

describe("pill defaults", () => {
  test("existing enabled config keeps its manual visibility with no match rules", () => {
    const existing = UsagePillDisplaySchema.parse({ enabled: true });
    expect(matchesPillSelection(existing, { provider: "omp", model: null })).toBe(true);
    expect(
      matchesPillSelection(UsagePillDisplaySchema.parse({}), {
        provider: "claude",
        model: null,
      }),
    ).toBe(false);
  });

  test("a provider keeps its dashboard card unless it says otherwise", () => {
    expect(isDashboardVisible(undefined)).toBe(true);
    expect(isDashboardVisible({})).toBe(true);
    expect(isDashboardVisible({ dashboard: true })).toBe(true);
    expect(isDashboardVisible({ dashboard: false })).toBe(false);
  });
});

describe("pill selection rules", () => {
  test("requires every field within a rule and accepts any matching rule", () => {
    const matching = pill({
      visibility: "matching",
      matchRules: [{ harness: "claude" }, { harness: "omp", provider: "openai", model: "gpt-6*" }],
    });
    expect(matchesPillSelection(matching, { provider: "CLAUDE", model: null })).toBe(true);
    expect(matchesPillSelection(matching, { provider: "OMP", model: "OpenAI/GPT-6-mini" })).toBe(
      true,
    );
    expect(matchesPillSelection(matching, { provider: "codex", model: "openai/gpt-6" })).toBe(
      false,
    );
    expect(matchesPillSelection(matching, { provider: "omp", model: "openai/gpt-5" })).toBe(false);
    expect(matchesPillSelection(matching, { provider: "omp", model: "other/gpt-6" })).toBe(false);
  });

  // The reported defect: a Codex pill saved as "always" with its suggested
  // rules showed Codex usage above a pi/deepseek chat, because the manual mode
  // short-circuited the rules. Rules now decide whenever they are present.
  test("rules saved beside always still keep a pill off another model's chat", () => {
    const codex = pill({
      visibility: "always",
      matchRules: getDefaultPillMatchRules("codex"),
    });
    expect(matchesPillSelection(codex, { provider: "pi", model: "deepseek/deepseek-flash" })).toBe(
      false,
    );
    expect(matchesPillSelection(codex, { provider: "pi", model: "openai/gpt-6" })).toBe(true);
    expect(matchesPillSelection(codex, { provider: "codex", model: "gpt-6.1-sol" })).toBe(true);
  });

  test("does not confuse a GPT model name with an OpenAI vendor", () => {
    const matching = pill({
      visibility: "matching",
      matchRules: getDefaultPillMatchRules("codex"),
    });
    expect(matchesPillSelection(matching, { provider: "codex", model: null })).toBe(true);
    expect(matchesPillSelection(matching, { provider: "omp", model: "openai/gpt-6" })).toBe(true);
    expect(matchesPillSelection(matching, { provider: "omp", model: "openai-codex/gpt-6" })).toBe(
      true,
    );
    expect(matchesPillSelection(matching, { provider: "omp", model: "github-copilot/gpt-6" })).toBe(
      false,
    );
    expect(
      matchesPillSelection(matching, { provider: "omp", model: "openrouter/openai/gpt-6" }),
    ).toBe(false);
    expect(matchesPillSelection(matching, { provider: "omp", model: "gpt-6" })).toBe(false);
    expect(matchesPillSelection(matching, { provider: "omp", model: "openai-custom/gpt-6" })).toBe(
      false,
    );
  });

  test("treats regex punctuation literally and only asterisk as a wildcard", () => {
    const matching = pill({
      visibility: "matching",
      matchRules: [{ model: "gpt-6.0+(fast)[v2]?*" }],
    });
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "vendor/GPT-6.0+(FAST)[V2]?mini",
      }),
    ).toBe(true);
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "gpt-6.0+(fast)[v2]?",
      }),
    ).toBe(true);
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "gpt-6X000fastv2mini",
      }),
    ).toBe(false);
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "prefix-gpt-6.0+(fast)[v2]?mini",
      }),
    ).toBe(false);
  });

  test("harness and provider accept the same wildcard the model field always had", () => {
    const matching = pill({
      visibility: "matching",
      matchRules: [{ harness: "op*", provider: "*router" }],
    });
    expect(
      matchesPillSelection(matching, { provider: "opencode", model: "openrouter/gpt-6" }),
    ).toBe(true);
    expect(matchesPillSelection(matching, { provider: "omp", model: "openrouter/gpt-6" })).toBe(
      false,
    );
  });

  test("a pipe tries each alternative across every field", () => {
    const matching = pill({
      visibility: "matching",
      matchRules: [{ provider: "anthropic | claude", model: "gpt-6|gpt-6-mini" }],
    });
    expect(matchesPillSelection(matching, { provider: "omp", model: "claude/gpt-6" })).toBe(true);
    expect(matchesPillSelection(matching, { provider: "omp", model: "anthropic/gpt-6-mini" })).toBe(
      true,
    );
    expect(matchesPillSelection(matching, { provider: "omp", model: "claude/gpt-7" })).toBe(false);
    expect(matchesPillSelection(matching, { provider: "omp", model: "openai/gpt-6" })).toBe(false);
  });

  test("matches the entire model part, including segments after the first slash", () => {
    const matching = pill({
      visibility: "matching",
      matchRules: [{ provider: "openrouter", model: "openai/gpt-6" }],
    });
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "openrouter/openai/gpt-6",
      }),
    ).toBe(true);
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "openrouter/gpt-6",
      }),
    ).toBe(false);
    expect(
      matchesPillSelection(matching, {
        provider: "omp",
        model: "openrouter/openai/gpt-6-mini",
      }),
    ).toBe(false);
  });

  test("null models cannot satisfy a provider or model rule, including wildcard", () => {
    const selection = { provider: "omp", model: null };
    expect(
      matchesPillSelection(
        pill({
          visibility: "matching",
          matchRules: [{ provider: "openai" }, { model: "*" }],
        }),
        selection,
      ),
    ).toBe(false);
    expect(
      matchesPillSelection(
        pill({
          visibility: "matching",
          matchRules: [{ harness: "omp" }],
        }),
        selection,
      ),
    ).toBe(true);
  });

  test("missing and explicitly empty rules match nothing without preset fallback", () => {
    const selection = { provider: "claude", model: "claude-sonnet" };
    expect(matchesPillSelection(pill({ visibility: "matching" }), selection)).toBe(false);
    expect(
      matchesPillSelection(
        pill({
          visibility: "matching",
          matchRules: [],
        }),
        selection,
      ),
    ).toBe(false);
    expect(getDefaultPillMatchRules("custom-provider")).toEqual([]);
    expect(
      matchesPillSelection(
        pill({
          visibility: "matching",
          matchRules: getDefaultPillMatchRules("claude"),
        }),
        selection,
      ),
    ).toBe(true);
  });

  test("a suggestion follows one subscription across every harness that sells it", () => {
    const kimi = pill({ visibility: "matching", matchRules: getDefaultPillMatchRules("kimi") });
    expect(matchesPillSelection(kimi, { provider: "omp", model: "kimi/k2-thinking" })).toBe(true);
    expect(matchesPillSelection(kimi, { provider: "pi", model: "kimi-coding/k3" })).toBe(true);
    expect(
      matchesPillSelection(kimi, { provider: "opencode", model: "kimi-for-coding/k2.7-code" }),
    ).toBe(true);
    // Moonshot's pay-as-you-go API is a different account from a Kimi plan.
    expect(matchesPillSelection(kimi, { provider: "pi", model: "moonshotai/kimi-k2.6" })).toBe(
      false,
    );
    // Each harness spells the vendor its own way and only its own way.
    expect(matchesPillSelection(kimi, { provider: "omp", model: "kimi-coding/k3" })).toBe(false);
  });

  test("suggestions keep mainland and global gateways apart", () => {
    const global = pill({
      visibility: "matching",
      matchRules: getDefaultPillMatchRules("minimax"),
    });
    const mainland = pill({
      visibility: "matching",
      matchRules: getDefaultPillMatchRules("minimax-cn"),
    });
    const cnSelection = { provider: "opencode", model: "minimax-cn/MiniMax-M2.5" };
    const globalSelection = { provider: "omp", model: "minimax-code/MiniMax-M2.5" };
    expect(matchesPillSelection(mainland, cnSelection)).toBe(true);
    expect(matchesPillSelection(global, cnSelection)).toBe(false);
    expect(matchesPillSelection(global, globalSelection)).toBe(true);
    expect(matchesPillSelection(mainland, globalSelection)).toBe(false);
  });

  test("opencode's own two products are suggested apart, by vendor not model name", () => {
    const go = pill({
      visibility: "matching",
      matchRules: getDefaultPillMatchRules("opencode-go"),
    });
    const zen = pill({
      visibility: "matching",
      matchRules: getDefaultPillMatchRules("opencode-zen"),
    });
    // The same model id is sold under both, so only the vendor segment decides.
    const shared = "deepseek-v4-flash";
    expect(matchesPillSelection(go, { provider: "opencode", model: `opencode-go/${shared}` })).toBe(
      true,
    );
    expect(
      matchesPillSelection(zen, { provider: "opencode", model: `opencode-go/${shared}` }),
    ).toBe(false);
    expect(matchesPillSelection(zen, { provider: "opencode", model: `opencode/${shared}` })).toBe(
      true,
    );
    expect(matchesPillSelection(go, { provider: "opencode", model: `opencode/${shared}` })).toBe(
      false,
    );
  });

  test("a probe's reading ids are not providers and suggest nothing", () => {
    expect(getDefaultPillMatchRules("gemini-5h")).toEqual([]);
    expect(getDefaultPillMatchRules("premium")).toEqual([]);
    expect(getDefaultPillMatchRules("antigravity")).not.toEqual([]);
  });

  test("antigravity suggests Paseo's own harnesses beside the vendor namespaces", () => {
    expect(getDefaultPillMatchRules("antigravity")).toEqual([
      { harness: "antigravity" },
      { harness: "antigravity-cli" },
      { harness: "omp", provider: "google-antigravity" },
      { harness: "opencode", provider: "google-agy" },
    ]);
  });

  test("always is the absence of rules, and the master switch overrides both modes", () => {
    const selection = { provider: "claude", model: null };
    expect(matchesPillSelection(pill({ visibility: "always", matchRules: [] }), selection)).toBe(
      true,
    );
    // A config that saved both came from a build that kept the rules when the
    // mode switched back; the rules are the constraint the user wrote.
    expect(
      matchesPillSelection(
        pill({ visibility: "always", matchRules: [{ harness: "codex" }] }),
        selection,
      ),
    ).toBe(false);
    expect(
      matchesPillSelection(
        pill({ visibility: "always", matchRules: [{ harness: "claude" }] }),
        selection,
      ),
    ).toBe(true);
    expect(
      matchesPillSelection(
        pill({
          enabled: false,
          visibility: "always",
        }),
        selection,
      ),
    ).toBe(false);
    expect(
      matchesPillSelection(
        pill({
          enabled: false,
          visibility: "matching",
          matchRules: [{ harness: "claude" }],
        }),
        selection,
      ),
    ).toBe(false);
    expect(matchesPillSelection(undefined, selection)).toBe(false);
  });

  test("rejects empty rules and blank fields while normalizing surrounding whitespace", () => {
    expect(UsagePillDisplaySchema.safeParse({ matchRules: [{}] }).success).toBe(false);
    expect(
      UsagePillDisplaySchema.safeParse({
        matchRules: [{ harness: "omp", provider: "  " }],
      }).success,
    ).toBe(false);
    const matching = UsagePillDisplaySchema.parse({
      enabled: true,
      visibility: "matching",
      matchRules: [{ harness: " OMP ", provider: " OpenAI ", model: " GPT-6* " }],
    });
    expect(matchesPillSelection(matching, { provider: "omp", model: "openai/gpt-6" })).toBe(true);
  });
});

test("a composer without a selected harness cannot satisfy a harness rule", () => {
  const selection = { provider: null, model: null };
  expect(
    matchesPillSelection(
      pill({
        visibility: "matching",
        matchRules: [{ harness: "claude" }],
      }),
      selection,
    ),
  ).toBe(false);
  expect(matchesPillSelection(pill({ visibility: "always" }), selection)).toBe(true);
});

/** Metrics only run for an opted-in pill, so the fixture proves that once here. */
function settings(
  overrides: Partial<UsagePillDisplay> = {},
  card: UsageDisplay = {},
): ResolvedPillSettings {
  const resolved = resolvePillSettings({ ...card, pill: pill(overrides) });
  if (resolved === null) {
    throw new Error("pill fixture must opt in");
  }
  return resolved;
}

function quota(overrides: Partial<UsageQuotaReading> = {}): UsageQuotaReading {
  return {
    kind: "quota",
    id: "session",
    label: "Session",
    group: null,
    unit: "tokens",
    window: { label: "Session", resetsAt: "2026-09-07T18:00:00.000Z", durationMs: FIVE_HOURS_MS },
    used: 2_500,
    limit: 10_000,
    remaining: 7_500,
    percent: 25,
    ...overrides,
  };
}

function balance(overrides: Partial<UsageBalanceReading> = {}): UsageBalanceReading {
  return {
    kind: "balance",
    id: "credits",
    label: "Credits",
    group: null,
    unit: "usd",
    remaining: 12.5,
    total: 50,
    percentRemaining: 25,
    currency: "USD",
    ...overrides,
  };
}

function rate(overrides: Partial<UsageRateReading> = {}): UsageRateReading {
  return {
    kind: "rate",
    id: "peak",
    label: "Peak",
    group: null,
    state: "off-peak",
    multiplier: 0.5,
    changesAt: null,
    detail: null,
    ...overrides,
  };
}

function snapshot(overrides: Partial<UsageProviderSnapshot> = {}): UsageProviderSnapshot {
  return {
    providerId: "claude",
    label: "Claude",
    description: null,
    unverified: false,
    fallbackModel: null,
    live: false,
    status: "ok",
    readings: [quota()],
    error: null,
    fetchedAt: "2026-09-07T13:00:00.000Z",
    notice: null,
    authRefreshCommand: null,
    display: {},
    icon: null,
    ...overrides,
  };
}

describe("resolvePillSettings", () => {
  test("keeps a provider off the rail until it opts in", () => {
    expect(resolvePillSettings(undefined)).toBeNull();
    expect(resolvePillSettings({})).toBeNull();
    expect(resolvePillSettings({ pill: pill({ enabled: false }) })).toBeNull();
  });

  test("inherits the card's style, direction, and order", () => {
    const display: UsageDisplay = {
      order: 3,
      style: "ring",
      value: "remaining",
      pill: pill(),
    };

    expect(resolvePillSettings(display)).toEqual({
      order: 3,
      style: "ring",
      value: "remaining",
      reading: null,
      label: "provider",
      readout: "percent",
    });
  });

  test("pill fields override the card they would otherwise inherit", () => {
    const display: UsageDisplay = {
      order: 3,
      style: "ring",
      value: "remaining",
      pill: pill({ order: 1, style: "none", value: "used", reading: "weekly", readout: "amount" }),
    };

    expect(resolvePillSettings(display)).toMatchObject({
      order: 1,
      style: "none",
      value: "used",
      reading: "weekly",
      readout: "amount",
    });
  });

  test("a card with no style of its own draws a bar, and consumption is the default direction", () => {
    expect(resolvePillSettings({ pill: pill() })).toMatchObject({
      style: "bar",
      value: "used",
      order: null,
    });
  });
});

describe("selectPillReading", () => {
  test("tracks the shortest quota window, so the session figure wins over the weekly one", () => {
    const session = quota({
      id: "session",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
    });
    const weekly = quota({
      id: "weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
    });

    expect(selectPillReading([weekly, session], null)).toBe(session);
  });

  test("a pinned reading id beats the window rule", () => {
    const session = quota({ id: "session" });
    const weekly = quota({
      id: "weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
    });

    expect(selectPillReading([session, weekly], "weekly")).toBe(weekly);
  });

  test("an id that names no reading falls back to the window rule instead of showing nothing", () => {
    const session = quota({ id: "session" });

    expect(selectPillReading([session], "gone")).toBe(session);
  });

  test("a windowless quota still qualifies", () => {
    const windowless = quota({ id: "requests", window: null });

    expect(selectPillReading([windowless], null)).toBe(windowless);
  });

  test("skips a reading whose vendor publishes no ceiling when another can be measured", () => {
    const uncapped = quota({ id: "requests", window: null, percent: null, used: 106, limit: null });
    const pool = quota({
      id: "bucket-weekly",
      window: { label: "Window", resetsAt: null, durationMs: null },
      used: null,
      limit: null,
      remaining: null,
      percent: 23.7,
    });

    expect(selectPillReading([uncapped, pool], null)).toBe(pool);
  });

  test("without published window durations it shows whichever pool is closest to running out", () => {
    const idle = quota({
      id: "bucket-gemini-5h",
      window: { label: "Window", resetsAt: null, durationMs: null },
      used: null,
      limit: null,
      remaining: null,
      percent: 0,
    });
    const burning = quota({
      id: "bucket-gemini-weekly",
      window: { label: "Window", resetsAt: null, durationMs: null },
      used: null,
      limit: null,
      remaining: null,
      percent: 23.7,
    });

    expect(selectPillReading([idle, burning], null)).toBe(burning);
  });

  test("a published window still beats a higher percentage with no duration", () => {
    const session = quota({
      id: "session",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 4,
    });
    const pool = quota({
      id: "pool",
      window: { label: "Window", resetsAt: null, durationMs: null },
      percent: 60,
    });

    expect(selectPillReading([pool, session], null)).toBe(session);
  });

  test("an unmeasurable reading is still shown when it is all the provider has", () => {
    const uncapped = quota({ id: "requests", window: null, percent: null, used: 106, limit: null });

    expect(selectPillReading([uncapped], null)).toBe(uncapped);
  });

  test("a provider with no quota falls back to its balance", () => {
    const credits = balance();

    expect(selectPillReading([rate(), credits], null)).toBe(credits);
  });

  test("prefers a funded unmeasured balance over an empty one", () => {
    const emptyUsd = balance({
      id: "usd",
      remaining: 0,
      total: null,
      percentRemaining: null,
      currency: "USD",
    });
    const fundedCny = balance({
      id: "cny",
      remaining: 8.49,
      total: null,
      percentRemaining: null,
      currency: "CNY",
    });

    expect(selectPillReading([emptyUsd, fundedCny], null)).toBe(fundedCny);
  });

  // A Codex week that is spent also blocks the five-hour session, so another
  // 0% quota gauge is the wrong number; the credits balance is what is left.
  test("switches to a balance when every metered window is spent", () => {
    const session = quota({
      id: "session",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 100,
    });
    const weekly = quota({
      id: "weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 100,
    });
    const credits = balance({
      id: "credits",
      remaining: 7_795.6,
      total: 8_000,
      percentRemaining: 97.4,
    });

    expect(selectPillReading([session, weekly, credits], null)).toBe(credits);
    expect(selectPillReading([session, weekly], null)).toBe(session);
  });

  test("keeps the quota while another window still has headroom", () => {
    const session = quota({
      id: "session",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 100,
    });
    const weekly = quota({
      id: "weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 50,
    });
    const credits = balance({
      id: "credits",
      remaining: 7_795.6,
      total: 8_000,
      percentRemaining: 97.4,
    });

    expect(selectPillReading([session, weekly, credits], null)).toBe(session);
  });

  test("a schedule-only provider has nothing a pill can draw", () => {
    expect(selectPillReading([rate()], null)).toBeNull();
    expect(selectPillReading([], null)).toBeNull();
  });

  // The reported defect: Antigravity meters Gemini, Claude/GPT and Gemini 4
  // Argon separately, and Argon at 99% hijacked the rail for a Gemini Flash
  // agent because it was the pool closest to running out.
  test("the agent's model scopes the pool the rail tracks", () => {
    const argon = quota({
      id: "bucket-gemini-argon-wtu-weekly",
      label: "Plan pool · Gemini 4 Argon Weekly Limit",
      group: "Gemini 4 Argon",
      window: { label: "Window", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 99.6,
      models: ["Gemini 4 Argon"],
    });
    const flashSession = quota({
      id: "bucket-gemini-5h",
      label: "Plan pool · Session",
      group: "Gemini Models",
      window: { label: "Window", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 0,
      models: ["Gemini Flash", "Gemini Pro"],
    });
    const flashWeekly = quota({
      id: "bucket-gemini-weekly",
      label: "Plan pool · Weekly",
      group: "Gemini Models",
      window: { label: "Window", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 1.3,
      models: ["Gemini Flash", "Gemini Pro"],
    });
    const claude = quota({
      id: "bucket-3p-5h",
      label: "Plan pool · Session",
      group: "Claude and GPT models",
      window: { label: "Window", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 100,
      models: ["Claude Opus", "Claude Sonnet", "GPT-OSS"],
    });
    const readings = [argon, flashSession, flashWeekly, claude];

    expect(selectPillReading(readings, null, "gemini-3.8-flash-high")).toBe(flashSession);
    expect(selectPillReading(readings, null, "gemini-4-argon-high")).toBe(argon);
    expect(selectPillReading(readings, null, "claude-opus-5-5")).toBe(claude);
    expect(selectPillReading(readings, null, "gpt-oss-120b")).toBe(claude);
  });

  // A model the vendor lists nowhere keeps the unscoped rule. Guessing which
  // pool an unlisted model bills to would be worse than the old behaviour.
  test("a model the vendor does not list falls back to the unscoped rule", () => {
    const argon = quota({
      id: "bucket-argon",
      window: { label: "Window", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 99.6,
      models: ["Gemini 4 Argon"],
    });
    const flash = quota({
      id: "bucket-gemini-5h",
      window: { label: "Window", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 0,
      models: ["Gemini Flash", "Gemini Pro"],
    });

    expect(selectPillReading([flash, argon], null, "gemini-5-ultra")).toBe(flash);
  });

  test("defaults to Gemini until its weekly allowance is exhausted", () => {
    const gemini = quota({ id: "bucket-gemini-5h", percent: 100, models: ["Gemini Flash"] });
    const weekly = quota({
      id: "bucket-gemini-weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      used: null,
      limit: null,
      remaining: null,
      percent: 99.9,
      models: ["Gemini Flash"],
    });
    const claude = quota({ id: "bucket-3p-5h", percent: 50, models: ["Claude Opus"] });
    const readings = [claude, gemini, weekly];

    expect(selectPillReading(readings, null, null, "Claude Opus 5.5")).toBe(gemini);
    expect(selectPillReading(readings, null, "unknown", "Claude Opus 5.5", "Unknown")).toBe(gemini);
    expect(selectPillReading(readings, null, "claude-opus-5-5")).toBe(claude);
    expect(selectPillReading(readings, claude.id)).toBe(claude);

    const exhausted = [claude, gemini, { ...weekly, percent: 100 }];
    expect(selectPillReading(exhausted, null, null, "Gemini Flash")).toBe(claude);
    expect(selectPillReading(exhausted, null, "gemini-3.8-flash")).toBe(gemini);
    expect(selectPillReading([claude, gemini, { ...weekly, percent: null }], null)).toBe(gemini);
  });

  test("a session on another harness falls back to the latest model's pool", () => {
    const gemini = quota({
      id: "gemini-5h",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 2,
      models: ["Gemini Flash", "Gemini Pro"],
    });
    const claude = quota({
      id: "3p-5h",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 100,
      models: ["Claude Opus", "Claude Sonnet", "GPT-OSS"],
    });
    const argon = quota({
      id: "argon-weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 99.6,
      models: ["Gemini 4 Argon"],
    });
    const readings = [gemini, claude, argon];

    // A deepseek session matches no pool; the CLI's last model picks the pool.
    expect(selectPillReading(readings, null, "deepseek-flash", "Claude Opus 5.5 (Medium)")).toBe(
      claude,
    );
    // No model selected yet: the same fallback applies.
    expect(selectPillReading(readings, null, null, "Gemini 3.8 Flash (High)")).toBe(gemini);
    // A matching model still wins over the fallback.
    expect(selectPillReading(readings, null, "gemini-3.8-flash", "Claude Opus 5.5")).toBe(gemini);
    // A fallback that names no pool either keeps the unscoped rule, which
    // picks the shortest window rather than the Argon weekly one.
    expect(selectPillReading(readings, null, "deepseek-flash", "muse-1")).toBe(claude);
  });

  // Antigravity names an orchestrator by its id but puts the primary model in
  // the catalog label. The id's "gemini pro" would otherwise track the Gemini
  // pool; the label's "(Argon)" is what says which pool actually bills.
  test("a catalog label's parenthetical names the primary pool", () => {
    const gemini = quota({
      id: "gemini-5h",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 2,
      models: ["Gemini Flash", "Gemini Pro"],
    });
    const argon = quota({
      id: "argon-weekly",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 99.6,
      models: ["Gemini 4 Argon"],
    });

    expect(selectPillReading([gemini, argon], null, "gemini-pro-orchestrator")).toBe(gemini);
    expect(
      selectPillReading(
        [gemini, argon],
        null,
        "gemini-pro-orchestrator",
        null,
        "Orchestrator (Argon)",
      ),
    ).toBe(argon);
    expect(selectPillReading([gemini], null, "gemini-3.8-flash", null, "Gemini 3.8 Flash")).toBe(
      gemini,
    );
  });

  test("a pinned reading stays pinned whatever model is selected", () => {
    const argon = quota({
      id: "bucket-argon",
      percent: 99.6,
      models: ["Gemini 4 Argon"],
    });
    const flash = quota({ id: "bucket-gemini", percent: 0, models: ["Gemini Flash"] });

    expect(selectPillReading([flash, argon], "bucket-argon", "gemini-3.8-flash")).toBe(argon);
  });

  test("a reading that names no models is a shared pool and stays eligible", () => {
    const shared = quota({
      id: "shared",
      window: { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS },
      percent: 10,
    });
    const otherModel = quota({
      id: "other",
      window: { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS },
      percent: 90,
      models: ["Gemini 4 Argon"],
    });

    expect(selectPillReading([otherModel, shared], null, "gemini-3.8-flash")).toBe(shared);
  });
});

describe("pillMetrics quota", () => {
  test("reports consumption and draws it when the pill counts what is used", () => {
    expect(pillMetrics(quota(), settings())).toMatchObject({
      percentUsed: 25,
      percentFilled: 25,
      readout: "25%",
      windowLabel: "Session",
      resetsAt: "2026-09-07T18:00:00.000Z",
    });
  });

  test("inverts only the geometry and the number, never the tone input", () => {
    expect(pillMetrics(quota(), settings({ value: "remaining" }))).toMatchObject({
      percentUsed: 25,
      percentFilled: 75,
      readout: "75%",
    });
  });

  test("derives a missing percent from used against the limit", () => {
    const reading = quota({ percent: null, used: 3_500, remaining: null });

    expect(pillMetrics(reading, settings())).toMatchObject({
      percentUsed: 35,
      percentFilled: 35,
      readout: "35%",
    });
  });

  test("derives a missing percent from what is left when nothing reports consumption", () => {
    const reading = quota({ percent: null, used: null, remaining: 2_000 });

    expect(pillMetrics(reading, settings())).toMatchObject({ percentUsed: 80, readout: "80%" });
  });

  test("no ceiling means no gauge, and the amount stands in for the percentage", () => {
    const metrics = pillMetrics(quota({ percent: null, limit: 0, remaining: null }), settings());

    expect(metrics.percentUsed).toBeNull();
    expect(metrics.percentFilled).toBeNull();
    expect(metrics.readout).toBe("2,500");
  });

  test("a reading with neither a ceiling nor an amount has nothing to say", () => {
    const blank = quota({ percent: null, used: null, limit: null, remaining: null });

    expect(pillMetrics(blank, settings()).readout).toBeNull();
  });

  test("an amount readout shows the side the pill counts", () => {
    expect(pillMetrics(quota(), settings({ readout: "amount" })).readout).toBe("2,500");
    expect(pillMetrics(quota(), settings({ readout: "amount", value: "remaining" })).readout).toBe(
      "7,500",
    );
  });

  test("a suppressed readout leaves the gauge to speak alone", () => {
    expect(pillMetrics(quota(), settings({ readout: "none" }))).toMatchObject({
      percentFilled: 25,
      readout: null,
    });
  });
});

describe("pillMetrics balance", () => {
  test("turns a remaining balance into consumption so the tone matches a quota's", () => {
    expect(pillMetrics(balance(), settings())).toMatchObject({
      percentUsed: 75,
      percentFilled: 75,
      readout: "75%",
    });
  });

  test("carries no window, because a balance does not reset", () => {
    expect(pillMetrics(balance(), settings())).toMatchObject({
      readingKind: "balance",
      windowLabel: null,
      resetsAt: null,
    });
  });

  test("an amount readout keeps the currency and spends against the starting total", () => {
    const left = settings({ readout: "amount", value: "remaining" });
    const spent = settings({ readout: "amount" });

    expect(pillMetrics(balance(), left).readout).toBe("$12.50");
    expect(pillMetrics(balance(), spent).readout).toBe("$37.50");
  });

  test("spend is unknowable without a starting total", () => {
    const spent = settings({ readout: "amount" });

    expect(pillMetrics(balance({ total: null }), spent).readout).toBeNull();
  });

  test("derives consumption from the amounts when no percentage is published", () => {
    const reading = balance({ percentRemaining: null, remaining: 10, total: 40 });

    expect(pillMetrics(reading, settings({ value: "remaining" }))).toMatchObject({
      percentUsed: 75,
      percentFilled: 25,
    });
  });
});

describe("selectComposerPills", () => {
  test("returns only providers that opted in", () => {
    const entries = selectComposerPills([
      snapshot({ providerId: "claude", display: { pill: pill() } }),
      snapshot({ providerId: "codex", display: {} }),
    ]);

    expect(entries.map((entry) => entry.providerId)).toEqual(["claude"]);
  });

  test("drops a provider switched off entirely", () => {
    const entries = selectComposerPills([
      snapshot({ providerId: "claude", status: "disabled", display: { pill: pill() } }),
    ]);

    expect(entries).toEqual([]);
  });

  test("keeps a failing provider on the rail, because a watched quota must not vanish", () => {
    const entries = selectComposerPills([
      snapshot({
        providerId: "claude",
        status: "error",
        readings: [],
        error: "401 Unauthorized",
        display: { pill: pill() },
      }),
    ]);

    expect(entries).toHaveLength(1);
  });

  test("orders by the configured position, then by id, with unordered pills last", () => {
    const entries = selectComposerPills([
      snapshot({ providerId: "zai", display: { pill: pill() } }),
      snapshot({ providerId: "codex", display: { pill: pill({ order: 2 }) } }),
      snapshot({ providerId: "claude", display: { pill: pill({ order: 1 }) } }),
      snapshot({ providerId: "grok", display: { pill: pill() } }),
    ]);

    expect(entries.map((entry) => entry.providerId)).toEqual(["claude", "codex", "grok", "zai"]);
  });

  test("carries the provider's label so a pill can name itself without a second lookup", () => {
    const entries = selectComposerPills([
      snapshot({ providerId: "claude", label: "Claude", display: { pill: pill() } }),
    ]);

    expect(entries[0]).toMatchObject({ providerId: "claude", providerLabel: "Claude" });
  });
});

describe("composerPillId", () => {
  test("namespaces a provider id into the host's contribution id grammar", () => {
    expect(composerPillId("zai-coding-plan")).toBe("usage-zai-coding-plan");
    expect(composerPillId("claude")).toMatch(/^[a-z][a-z0-9-]*$/);
  });
});

describe("usageWindowRows", () => {
  test.each([
    [99.9, ["bucket-gemini-weekly", "bucket-3p-5h", "bucket-3p-weekly"]],
    [100, ["bucket-3p-5h", "bucket-3p-weekly", "bucket-gemini-weekly"]],
  ])("orders the shared pool rows with Gemini weekly at %s%% used", (weeklyPercent, ids) => {
    const readings = [
      quota({ id: "bucket-gemini-5h" }),
      quota({ id: "bucket-gemini-weekly", percent: weeklyPercent }),
      quota({ id: "bucket-3p-5h" }),
      quota({ id: "bucket-3p-weekly" }),
      quota({ id: "bucket-gemini-argon-wtu-weekly" }),
    ];

    expect(usageWindowRows(readings, "bucket-gemini-5h").map((row) => row.id)).toEqual([
      ...ids,
      "bucket-gemini-argon-wtu-weekly",
    ]);
  });

  test("tells two same-window readings apart by their own labels", () => {
    const rows = usageWindowRows(
      [
        quota({ id: "weekly", label: "Weekly", percent: 39 }),
        quota({ id: "scoped-weekly-scoped", label: "Weekly · Fable", percent: 60 }),
      ],
      null,
    );

    expect(rows.map((row) => `${row.name} ${row.readout}`)).toEqual([
      "Weekly 39% used",
      "Weekly · Fable 60% used",
    ]);
  });

  test("skips the reading the headline already states", () => {
    const rows = usageWindowRows([quota({ id: "session" }), quota({ id: "weekly" })], "session");

    expect(rows.map((row) => row.id)).toEqual(["weekly"]);
  });

  // The reported defect: two pools publish a reading labelled "Plan pool ·
  // Session", and the skip matched by label, so removing the tracked 3p row
  // actually removed the Gemini one and left the tracked row in the list.
  test("skips by reading id, not by a label two pools share", () => {
    const readings = [
      quota({ id: "gemini-session", label: "Plan pool · Session", group: "Gemini Models" }),
      quota({
        id: "3p-session",
        label: "Plan pool · Session",
        group: "Claude and GPT models",
      }),
    ];

    const rows = usageWindowRows(readings, "3p-session");

    expect(rows.map((row) => row.id)).toEqual(["gemini-session"]);
  });

  test("qualifies a row with the pool when the window name is shared", () => {
    const rows = usageWindowRows(
      [
        quota({ id: "gemini-session", label: "Plan pool · Session", group: "Gemini Models" }),
        quota({
          id: "3p-session",
          label: "Plan pool · Session",
          group: "Claude and GPT models",
        }),
      ],
      null,
    );

    expect(rows.map((row) => row.name)).toEqual([
      "Gemini Models · Session",
      "Claude and GPT models · Session",
    ]);
  });

  test("carries the geometry each row needs to draw its own bar", () => {
    const [row] = usageWindowRows([quota({ id: "weekly", percent: 39 })], null);

    expect(row).toMatchObject({ percentUsed: 39, percentFilled: 39 });
    expect(row?.window).toMatchObject({ label: "Session" });
  });

  test("inverts quota rows to left when configured for remaining", () => {
    const [row] = usageWindowRows(
      [quota({ id: "weekly", label: "Weekly", percent: 39 })],
      null,
      "remaining",
    );

    expect(row).toMatchObject({
      name: "Weekly",
      readout: "61% left",
      percentUsed: 39,
      percentFilled: 61,
    });
  });

  test("a balance states what is left, not what is spent", () => {
    const rows = usageWindowRows([balance()], null);

    expect(rows[0]?.readout).toBe("$12.50 left");
  });

  test("a schedule has no window to draw and is left out", () => {
    expect(usageWindowRows([rate()], null)).toEqual([]);
  });

  test("a reading with no number at all is left out rather than shown empty", () => {
    const blank = quota({ id: "blank", percent: null, used: null, limit: null, remaining: null });

    expect(usageWindowRows([blank], null)).toEqual([]);
  });
});

describe("pillRingPair", () => {
  const session = quota({ id: "session", percent: 34 });
  const weekly = quota({
    id: "weekly",
    label: "Weekly",
    percent: 79,
    window: { label: "Weekly", resetsAt: "2026-09-10T00:00:00.000Z", durationMs: SEVEN_DAYS_MS },
  });
  const scopedWeekly = quota({
    id: "weekly-fable",
    label: "Weekly",
    models: ["fable"],
    percent: 6,
    window: { label: "Weekly", resetsAt: "2026-09-10T00:00:00.000Z", durationMs: SEVEN_DAYS_MS },
  });
  const readings = [session, weekly, scopedWeekly];

  test("pairs a ring pill's window with its pool sibling, 5h outside", () => {
    const ring = settings({ style: "ring" });
    const expected = {
      outer: { readingId: "session", percentUsed: 34, percentFilled: 34 },
      inner: { readingId: "weekly", percentUsed: 79, percentFilled: 79 },
    };
    expect(pillRingPair(readings, "session", ring)).toEqual(expected);
    expect(pillRingPair(readings, "weekly", ring)).toEqual(expected);
  });

  test("draws headroom when the pill counts what is left", () => {
    const pair = pillRingPair(readings, "session", settings({ style: "ring", value: "remaining" }));
    expect(pair?.outer.percentFilled).toBe(66);
    expect(pair?.inner.percentFilled).toBe(21);
    expect(pair?.inner.percentUsed).toBe(79);
  });

  test("stays single for a bar pill, an unpaired window, or no tracked reading", () => {
    expect(pillRingPair(readings, "session", settings({ style: "bar" }))).toBeNull();
    expect(pillRingPair(readings, "weekly-fable", settings({ style: "ring" }))).toBeNull();
    expect(pillRingPair(readings, null, settings({ style: "ring" }))).toBeNull();
  });

  test("states both rings in a percent readout and leaves an amount alone", () => {
    const ring = settings({ style: "ring", readout: "percent" });
    const pair = pillRingPair(readings, "session", ring);
    expect(withPairedReadout(pillMetrics(session, ring), pair, ring).readout).toBe("34%/79%");

    const amount = settings({ style: "ring", readout: "amount" });
    const metrics = pillMetrics(session, amount);
    expect(withPairedReadout(metrics, pillRingPair(readings, "session", amount), amount)).toBe(
      metrics,
    );
  });
});

describe("pillRingCells", () => {
  const week = { label: "Weekly", resetsAt: null, durationMs: SEVEN_DAYS_MS };
  const session = { label: "Session", resetsAt: null, durationMs: FIVE_HOURS_MS };
  const ring = settings({ style: "ring" });

  test("splits each pool into its own ring, named by the pool", () => {
    const readings = [
      quota({ id: "requests", group: "Every client", percent: null, used: 3, limit: null }),
      quota({ id: "gemini-5h", group: "Gemini Models", window: session, percent: 0 }),
      quota({ id: "gemini-week", group: "Gemini Models", window: week, percent: 100 }),
      quota({ id: "3p-5h", group: "Claude/GPT", window: session, percent: 0 }),
      quota({ id: "3p-week", group: "Claude/GPT", window: week, percent: 0 }),
    ];
    expect(pillRingCells(readings, ring)).toEqual([
      { readingId: "gemini-5h", readingIds: ["gemini-5h", "gemini-week"], name: "Gemini" },
      { readingId: "3p-5h", readingIds: ["3p-5h", "3p-week"], name: "Claude/GPT" },
    ]);
  });

  test("names an ungrouped pair All and a lone gauge by its group or label", () => {
    const readings = [
      quota({ id: "session", window: session, percent: 45 }),
      quota({ id: "weekly", label: "Weekly", window: week, percent: 41 }),
      quota({ id: "fable", label: "Weekly · Fable", group: "Fable", window: week, percent: 11 }),
      balance({ id: "credits", label: "Credits" }),
      balance({ id: "banked", label: "Banked", total: null, percentRemaining: null }),
    ];
    expect(pillRingCells(readings, ring).map((cell) => [cell.readingId, cell.name])).toEqual([
      ["session", "All"],
      ["fable", "Fable"],
      ["credits", "Credits"],
    ]);
  });

  test("keeps only the pinned ring, and draws none for a bar pill", () => {
    const readings = [
      quota({ id: "session", window: session, percent: 45 }),
      quota({ id: "weekly", label: "Weekly", window: week, percent: 41 }),
      balance({ id: "credits" }),
    ];
    expect(
      pillRingCells(readings, settings({ style: "ring", reading: "weekly" })).map(
        (cell) => cell.readingId,
      ),
    ).toEqual(["session"]);
    expect(pillRingCells(readings, settings({ style: "bar" }))).toEqual([]);
  });
});
