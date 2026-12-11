import { describe, expect, test, vi } from "vitest";
import {
  composerPillLabel,
  composerRailPills,
  contributeComposerPills,
  TERMINAL_REFRESH_IDLE,
  terminalRefreshReducer,
} from "./pills.client";
import { pillMetrics, resolvePillSettings } from "../shared/pills.shared";
import { LIMITS_POLL_MS } from "./limits.client";
import { createMockClientContext } from "../test-stubs/plugin-client";
import type {
  UsageBalanceReading,
  UsagePillDisplay,
  UsageProviderSnapshot,
  UsageQuotaReading,
} from "../shared/limits.shared";

function pill(overrides: Partial<UsagePillDisplay> = {}): UsagePillDisplay {
  return {
    enabled: true,
    visibility: "always",
    label: "provider",
    readout: "percent",
    ...overrides,
  };
}

/** A quota reading whose consumption is the whole story. */
function quota(used: number): UsageQuotaReading {
  return {
    kind: "quota",
    id: "session",
    label: "Session",
    group: null,
    unit: "tokens",
    window: { label: "Session", resetsAt: null, durationMs: 18_000_000 },
    used,
    limit: 100,
    remaining: 100 - used,
    percent: null,
  };
}

function mockSnapshot(providers: Partial<UsageProviderSnapshot>[]): unknown[] {
  return providers.map((p) => ({
    providerId: "test-provider",
    label: "Test Provider",
    status: "ok",
    unverified: false,
    readings: [],
    error: null,
    notice: null,
    authRefreshCommand: null,
    fetchedAt: null,
    display: { pill: pill() },
    icon: null,
    ...p,
  }));
}

describe("contributeComposerPills on a host with composer pill items", () => {
  test("registers one item and publishes each agent's pills for it to draw", async () => {
    const providers = mockSnapshot([
      {
        providerId: "openai-pill",
        label: "OpenAI Usage",
        display: {
          pill: pill({
            enabled: true,
            visibility: "matching",
            matchRules: [{ harness: "omp", provider: "openai" }],
          }),
        },
      },
      {
        providerId: "always-pill",
        label: "Always Usage",
        display: { pill: pill({ enabled: true, visibility: "always" }) },
      },
    ]);
    const client = createMockClientContext(providers, false, true);
    client.simulateAgentAdded({
      id: "agent-matching",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-5",
    });
    client.simulateAgentAdded({
      id: "agent-other",
      workspaceId: "wks-2",
      provider: "omp",
      model: "anthropic/claude-3-5-sonnet",
    });

    const stop = contributeComposerPills(client);
    expect(client.registeredPillItems.map((item) => item.id)).toEqual(["usage"]);

    await vi.waitFor(() => expect(composerRailPills("agent-matching")).toHaveLength(2));
    // The plugin draws the pills itself, so it registers no host buttons.
    expect(client.registeredPills).toHaveLength(0);
    expect(
      composerRailPills("agent-matching").map((entry) => [entry.entry.providerId, entry.label]),
    ).toEqual([
      ["always-pill", "Always Usage · —"],
      ["openai-pill", "OpenAI Usage · —"],
    ]);
    expect(composerRailPills("agent-other").map((entry) => entry.entry.providerId)).toEqual([
      "always-pill",
    ]);

    // An unchanged refresh keeps the same array, so the rail does not re-render.
    const before = composerRailPills("agent-matching");
    client.simulateAgentAdded({
      id: "agent-other",
      workspaceId: "wks-2",
      provider: "omp",
      model: "anthropic/claude-3-5-sonnet",
    });
    expect(composerRailPills("agent-matching")).toBe(before);

    client.simulateAgentRemoved("agent-other");
    await vi.waitFor(() => expect(composerRailPills("agent-other")).toHaveLength(0));

    stop();
    expect(client.registeredPillItems).toHaveLength(0);
    expect(composerRailPills("agent-matching")).toHaveLength(0);
  });
});

describe("ring pills on a host with composer pill items", () => {
  test("stacks a provider's rings in its one pill, named by pool; others keep their number", async () => {
    const week = { label: "Weekly", resetsAt: null, durationMs: 604_800_000 };
    const session = { label: "Session", resetsAt: null, durationMs: 18_000_000 };
    const pooled = (id: string, group: string, window: typeof week, percent: number) => ({
      ...quota(0),
      id,
      group,
      window,
      percent,
    });
    const providers = mockSnapshot([
      {
        providerId: "antigravity",
        label: "Antigravity",
        display: { style: "ring", pill: pill({ style: "ring" }) },
        readings: [
          pooled("gemini-5h", "Gemini Models", session, 0),
          pooled("gemini-week", "Gemini Models", week, 100),
          pooled("3p-5h", "Claude/GPT", session, 0),
          pooled("3p-week", "Claude/GPT", week, 0),
        ],
      },
      {
        providerId: "deepseek",
        label: "DeepSeek",
        display: { pill: pill({ style: "bar", label: "none", readout: "percent" }) },
        readings: [quota(25)],
      },
    ]);
    const client = createMockClientContext(providers, false, true);
    client.simulateAgentAdded({ id: "agent-1", workspaceId: "wks-1", provider: "omp" });

    const stop = contributeComposerPills(client);
    await vi.waitFor(() => expect(composerRailPills("agent-1")).toHaveLength(2));
    expect(
      composerRailPills("agent-1").map((entry) => [
        entry.entry.providerId,
        entry.rings.map((cell) => [cell.readingId, cell.name]),
        entry.label,
      ]),
    ).toEqual([
      [
        "antigravity",
        [
          ["gemini-5h", "Gemini"],
          ["3p-5h", "Claude/GPT"],
        ],
        "Antigravity · 0%/100%",
      ],
      ["deepseek", [], "25%"],
    ]);
    stop();
  });
});

describe("contributeComposerPills client lifecycle", () => {
  test("seeds pills from existing agent directory on startup", async () => {
    const providers = mockSnapshot([
      {
        providerId: "openai-pill",
        label: "OpenAI Usage",
        display: {
          pill: pill({
            enabled: true,
            visibility: "matching",
            matchRules: [{ harness: "omp", provider: "openai" }],
          }),
        },
      },
      {
        providerId: "always-pill",
        label: "Always Usage",
        display: {
          pill: pill({ enabled: true, visibility: "always" }),
        },
      },
    ]);

    const client = createMockClientContext(providers);

    // Pre-populate an existing matching agent and an existing non-matching agent
    client.simulateAgentAdded({
      id: "agent-matching",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-5",
    });
    client.simulateAgentAdded({
      id: "agent-other",
      workspaceId: "wks-2",
      provider: "omp",
      model: "anthropic/claude-3-5-sonnet",
    });

    const stop = contributeComposerPills(client);

    // Allow async refresh() (which calls agents.list() and rpc()) to resolve
    await vi.waitFor(() => {
      expect(client.registeredPills.length).toBe(3);
    });

    const matchingPills = client.registeredPills.filter((p) => p.agentId === "agent-matching");
    const otherPills = client.registeredPills.filter((p) => p.agentId === "agent-other");

    expect(matchingPills.map((p) => p.id).sort()).toEqual([
      "usage-always-pill",
      "usage-openai-pill",
    ]);
    expect(matchingPills[0]?.workspaceId).toBe("wks-1");

    // The host adds no chevron to action buttons.
    expect(matchingPills[0]?.button.title).toBe("Always Usage usage");
    expect(matchingPills[0]?.button.label).toBe("Always Usage · —");
    expect(matchingPills[0]?.button.behavior.kind).toBe("action");
    expect(matchingPills[1]?.button.title).toBe("OpenAI Usage usage");

    expect(otherPills.map((p) => p.id)).toEqual(["usage-always-pill"]);
    expect(otherPills[0]?.workspaceId).toBe("wks-2");

    stop();
    expect(client.registeredPills.length).toBe(0);
  });

  test("live agent subscription adds and removes matching pills when model changes", async () => {
    const providers = mockSnapshot([
      {
        providerId: "openai-pill",
        label: "OpenAI Usage",
        display: {
          pill: pill({
            enabled: true,
            visibility: "matching",
            matchRules: [{ harness: "omp", provider: "openai" }],
          }),
        },
      },
    ]);

    const client = createMockClientContext(providers);

    // 1. Add agent with matching model
    client.simulateAgentAdded({
      id: "agent-live",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-4o",
    });
    const stop = contributeComposerPills(client);

    await vi.waitFor(() => {
      expect(client.registeredPills.map((p) => p.id)).toEqual(["usage-openai-pill"]);
    });
    expect(client.registeredPills[0]?.button.title).toBe("OpenAI Usage usage");

    // 2. Switch agent model to non-matching vendor
    client.simulateAgentAdded({
      id: "agent-live",
      workspaceId: "wks-1",
      provider: "omp",
      model: "google/gemini-2.5",
    });

    expect(client.registeredPills.length).toBe(0);

    // 3. Switch back to matching model
    client.simulateAgentAdded({
      id: "agent-live",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-5-mini",
    });

    expect(client.registeredPills.map((p) => p.id)).toEqual(["usage-openai-pill"]);

    // 4. Remove agent entirely
    client.simulateAgentRemoved("agent-live");
    expect(client.registeredPills.length).toBe(0);

    stop();
  });

  test("a redelivered snapshot drops agents that vanished while disconnected", async () => {
    const providers = mockSnapshot([
      {
        providerId: "always-pill",
        label: "Always Usage",
        display: {
          pill: pill({ enabled: true, visibility: "always" }),
        },
      },
    ]);

    const client = createMockClientContext(providers);
    client.simulateAgentAdded({
      id: "agent-a",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-5",
    });
    client.simulateAgentAdded({
      id: "agent-b",
      workspaceId: "wks-2",
      provider: "omp",
      model: "openai/gpt-5",
    });

    const stop = contributeComposerPills(client);

    // The first snapshot carries both agents.
    await vi.waitFor(() => {
      expect(client.registeredPills.map((p) => p.agentId).sort()).toEqual(["agent-a", "agent-b"]);
    });
    // Hold until the observation's own observer is up, so the redelivery below
    // cannot race the subscribe-time snapshot.
    await vi.waitFor(() => {
      expect(client.simulateObservationSnapshot()).toBe(true);
    });

    // agent-b is gone while the subscription is down, so no update reaches us.
    client.simulateAgentLost("agent-b");

    // Reconnect: the subscription redelivers the whole directory, minus b.
    client.simulateObservationSnapshot();

    await vi.waitFor(() => {
      expect(client.registeredPills.map((p) => p.agentId)).toEqual(["agent-a"]);
    });

    stop();
    expect(client.registeredPills.length).toBe(0);
  });

  test("legacy hosts still switch pills from the agent update listener", async () => {
    const client = createMockClientContext(
      mockSnapshot([
        {
          display: {
            pill: pill({
              visibility: "matching",
              matchRules: [{ harness: "omp", provider: "openai" }],
            }),
          },
        },
      ]),
      true,
    );
    client.simulateAgentAdded({
      id: "agent-legacy",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-5",
    });
    const stop = contributeComposerPills(client);
    await vi.waitFor(() => expect(client.registeredPills.length).toBe(1));

    client.simulateAgentAdded({
      id: "agent-legacy",
      workspaceId: "wks-1",
      provider: "omp",
      model: "google/gemini-2.5",
    });
    expect(client.registeredPills.length).toBe(0);
    stop();
  });

  test("does not register pills for disabled providers", async () => {
    const providers = mockSnapshot([
      {
        providerId: "disabled-provider",
        label: "Disabled Usage",
        status: "disabled",
        display: {
          pill: pill({ enabled: true, visibility: "always" }),
        },
      },
    ]);

    const client = createMockClientContext(providers);
    client.simulateAgentAdded({
      id: "agent-1",
      workspaceId: "wks-1",
      provider: "omp",
      model: "openai/gpt-5",
    });

    const stop = contributeComposerPills(client);

    await vi.waitFor(() => {
      expect(client.registeredPills.length).toBe(0);
    });

    stop();
  });
});

describe("composer pill model catalog", () => {
  function poolReading(options: {
    id: string;
    group: string;
    percent: number;
    models: string[];
  }): UsageQuotaReading {
    return {
      kind: "quota",
      id: options.id,
      label: "Plan pool",
      group: options.group,
      unit: "percent",
      window: { label: "Window", resetsAt: null, durationMs: null },
      used: null,
      limit: null,
      remaining: null,
      percent: options.percent,
      models: options.models,
    };
  }

  test("uses the catalog label to find an orchestrator's primary pool", async () => {
    const providers = mockSnapshot([
      {
        label: "Test Provider",
        display: { pill: pill({ value: "remaining" }) },
        readings: [
          poolReading({
            id: "gemini-5h",
            group: "Gemini Models",
            percent: 2,
            models: ["Gemini Flash", "Gemini Pro"],
          }),
          poolReading({
            id: "argon-weekly",
            group: "Gemini 4 Argon",
            percent: 99.6,
            models: ["Gemini 4 Argon"],
          }),
        ],
      },
    ]);
    const client = createMockClientContext(providers);
    client.simulateModels("antigravity-cli", [
      { id: "gemini-pro-orchestrator-g1-pro", label: "Orchestrator (Argon)" },
    ]);
    client.simulateAgentAdded({
      id: "agent-1",
      workspaceId: "wks-1",
      provider: "antigravity-cli",
      model: "gemini-pro-orchestrator",
    });
    const stop = contributeComposerPills(client);
    try {
      await vi.waitFor(() => expect(client.registeredPills.length).toBe(1));
      // Without the label the id contains "gemini pro" and would track the
      // Gemini session at 98% left. The label says Argon, whose 99.6% used
      // reads 0% left.
      await vi.waitFor(() =>
        expect(client.registeredPills[0]?.button.label).toBe("Test Provider · 0%"),
      );
    } finally {
      stop();
    }
  });
});

describe("composer pill text", () => {
  function settingsFor(
    label: "provider" | "reading" | "none",
    value: "used" | "remaining" = "used",
  ) {
    const settings = resolvePillSettings({ pill: pill({ label, value }) });
    if (settings === null) throw new Error("pill fixture must opt in");
    return settings;
  }

  function creditsReading(): UsageBalanceReading {
    return {
      kind: "balance",
      id: "credits",
      label: "Credits",
      group: null,
      unit: "credits",
      remaining: 3_261.7,
      total: 8_000,
      percentRemaining: 40.8,
      currency: null,
    };
  }

  function providerNamed(label: string): UsageProviderSnapshot {
    return mockSnapshot([{ label }])[0] as UsageProviderSnapshot;
  }

  test("leaves a balance readout plain when the label is none", () => {
    const settings = settingsFor("none", "remaining");
    const metrics = pillMetrics(creditsReading(), settings);

    expect(composerPillLabel(providerNamed("Codex"), settings, metrics)).toBe("41%");
  });

  test("keeps the provider label beside a balance readout", () => {
    const settings = settingsFor("provider", "remaining");
    const metrics = pillMetrics(creditsReading(), settings);

    expect(composerPillLabel(providerNamed("Codex"), settings, metrics)).toBe("Codex · 41%");
  });

  test("does not name a quota, which is already the subscription figure", () => {
    const settings = settingsFor("none");
    const metrics = pillMetrics(quota(10), settings);

    expect(composerPillLabel(providerNamed("Codex"), settings, metrics)).toBe("10%");
  });

  test("a poll that changes the reading updates the label in place", async () => {
    vi.useFakeTimers();
    try {
      const client = createMockClientContext(mockSnapshot([{ readings: [quota(10)] }]));
      client.simulateAgentAdded({ id: "agent-1", workspaceId: "wks-1", provider: "omp" });
      const stop = contributeComposerPills(client);

      await vi.waitFor(() => {
        expect(client.registeredPills.length).toBe(1);
      });
      const registered = client.registeredPills[0];
      expect(registered?.button.label).toBe("Test Provider · 10%");

      client.simulateLimitsUpdate(mockSnapshot([{ readings: [quota(40)] }]));
      await vi.advanceTimersByTimeAsync(LIMITS_POLL_MS);
      await vi.waitFor(() => {
        expect(client.registeredPills[0]?.button.label).toBe("Test Provider · 40%");
      });

      // Same contribution, same registration: the host updates the button in
      // place rather than being handed a new one.
      expect(client.registeredPills.length).toBe(1);
      expect(client.registeredPills[0]).toBe(registered);

      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("terminal refresh state machine", () => {
  test("start always resets to running with no lines, from idle or done", () => {
    expect(terminalRefreshReducer(TERMINAL_REFRESH_IDLE, { type: "start" })).toEqual({
      status: "running",
      lines: [],
    });
    const done = { status: "done" as const, lines: ["stale output"] };
    expect(terminalRefreshReducer(done, { type: "start" })).toEqual({
      status: "running",
      lines: [],
    });
  });

  test("output while running replaces lines, capped to the last six", () => {
    const running = { status: "running" as const, lines: [] };
    const many = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    const next = terminalRefreshReducer(running, { type: "output", lines: many });
    expect(next.status).toBe("running");
    expect(next.lines).toEqual(many.slice(-6));
  });

  test("output is a no-op once the run has already ended", () => {
    const idle = TERMINAL_REFRESH_IDLE;
    expect(terminalRefreshReducer(idle, { type: "output", lines: ["late"] })).toBe(idle);
    const done = { status: "done" as const, lines: ["final"] };
    expect(terminalRefreshReducer(done, { type: "output", lines: ["late"] })).toBe(done);
  });

  test("finish moves a running refresh to done, keeping its last lines", () => {
    const running = { status: "running" as const, lines: ["started claude"] };
    expect(terminalRefreshReducer(running, { type: "finish" })).toEqual({
      status: "done",
      lines: ["started claude"],
    });
  });

  test("finish is a no-op when nothing is running", () => {
    expect(terminalRefreshReducer(TERMINAL_REFRESH_IDLE, { type: "finish" })).toBe(
      TERMINAL_REFRESH_IDLE,
    );
  });

  test("failed always lands on done with the one explanatory line, from any state", () => {
    const running = { status: "running" as const, lines: ["partial output"] };
    expect(
      terminalRefreshReducer(running, { type: "failed", message: "Could not start `claude`" }),
    ).toEqual({ status: "done", lines: ["Could not start `claude`"] });
  });
});
