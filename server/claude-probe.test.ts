import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, test, vi } from "vitest";
import type { UsageCredentialSource } from "../shared/limits.shared";
import {
  CLAUDE_L1_FRESH_MS,
  CLAUDE_REMOTE_COOLDOWN_MS,
  createClaudeUsageProbe,
  deriveClaudePlanLabel,
  findClaudeBinary,
  hasCrossedActiveReset,
  isMacScreenLocked,
  isManualTokenSource,
  normalizeClaudeUsageDocument,
  readClaudeLocalCache,
  resolveClaudeConfigJsonPaths,
  runClaudeCliUsageProbe,
  type ClaudeCliProbeResult,
  type ClaudeProbeAdapters,
} from "./claude-probe.server";
import {
  UsageCredentialMissingError,
  UsageRateLimitedError,
  UsageSourceError,
} from "./errors.server";
import type { UsageProbeContext } from "./source.server";

const NOW_MS = Date.parse("2026-12-03T12:00:00Z");

const SAMPLE_OAUTH_ACCOUNT = {
  accountUuid: "acct-uuid-1",
  emailAddress: "dev@example.com",
  organizationType: "claude_pro",
  organizationRateLimitTier: "default_claude_ai",
  userRateLimitTier: null,
  seatTier: null,
  billingType: "stripe_subscription",
};

const SAMPLE_UTILIZATION = {
  five_hour: { utilization: 25, resets_at: "2026-12-03T15:00:00Z" },
  seven_day: { utilization: 10, resets_at: "2026-12-09T00:00:00Z" },
  limits: [
    {
      kind: "weekly_scoped",
      percent: 14,
      resets_at: "2026-12-09T00:00:00Z",
      scope: { model: { display_name: "Opus" } },
    },
  ],
  extra_usage: {
    is_enabled: false,
    monthly_limit: 10000,
    used_credits: 0,
    decimal_places: 2,
    currency: "USD",
  },
  spend: {
    enabled: false,
    used: { amount_minor: 0, currency: "USD", exponent: 2 },
    limit: { amount_minor: 10000, currency: "USD", exponent: 2 },
  },
};

function makeAdapters(
  files: Record<string, string> = {},
  overrides: Partial<ClaudeProbeAdapters> = {},
): ClaudeProbeAdapters {
  return {
    env: {},
    homeDir: "/Users/tester",
    platform: "darwin",
    now: () => NOW_MS,
    readTextFile: (filePath) => files[filePath] ?? null,
    fileExists: (filePath) => filePath === "/Users/tester/.local/bin/claude",
    isScreenLocked: async () => false,
    runCliProbe: async () => ({
      kind: "ok",
      subscriptionType: "pro",
      rateLimits: SAMPLE_UTILIZATION,
    }),
    ...overrides,
  };
}

function makeContext(overrides: Partial<UsageProbeContext> = {}): UsageProbeContext {
  return {
    resolve: () => "oauth-token-123",
    fetchJson: async () => SAMPLE_UTILIZATION,
    configuredSources: () => [
      {
        kind: "keychain",
        service: "Claude Code-credentials",
        path: "claudeAiOauth.accessToken",
      },
      {
        kind: "jsonFile",
        file: "~/.claude/.credentials.json",
        path: "claudeAiOauth.accessToken",
      },
    ],
    ...overrides,
  };
}

interface MockChildHandle {
  child: ChildProcess;
  stdinChunks: string[];
  signals: string[];
  emitStdoutLine(payload: unknown): void;
  emitStderr(text: string): void;
  emitExit(code: number | null, signal: NodeJS.Signals | null): void;
  emitError(procError: NodeJS.ErrnoException): void;
}

function createMockChild(): MockChildHandle {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (sig?: NodeJS.Signals | number) => boolean;
  };
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.killed = false;
  emitter.exitCode = null;
  emitter.signalCode = null;

  const stdinChunks: string[] = [];
  const signals: string[] = [];

  emitter.stdin.on("data", (chunk: Buffer | string) => {
    stdinChunks.push(chunk.toString("utf8"));
  });

  emitter.kill = (sig?: NodeJS.Signals | number) => {
    emitter.killed = true;
    signals.push(String(sig ?? "SIGTERM"));
    return true;
  };

  return {
    child: emitter as unknown as ChildProcess,
    stdinChunks,
    signals,
    emitStdoutLine(payload: unknown) {
      emitter.stdout.write(`${JSON.stringify(payload)}\n`);
    },
    emitStderr(text: string) {
      emitter.stderr.write(text);
    },
    emitExit(code: number | null, signal: NodeJS.Signals | null) {
      emitter.exitCode = code;
      emitter.signalCode = signal;
      emitter.emit("exit", code, signal);
    },
    emitError(procError: NodeJS.ErrnoException) {
      emitter.emit("error", procError);
    },
  };
}

describe("deriveClaudePlanLabel", () => {
  test("recognizes claude_pro alongside default_claude_ai", () => {
    expect(deriveClaudePlanLabel(SAMPLE_OAUTH_ACCOUNT, null)).toBe("Claude Pro");
  });

  test("prioritizes 20x and 5x Max multipliers over generic subscription type", () => {
    expect(
      deriveClaudePlanLabel(
        {
          organizationType: "claude_max",
          organizationRateLimitTier: "default_claude_max_20x",
        },
        "max",
      ),
    ).toBe("Claude Max 20x");
    expect(
      deriveClaudePlanLabel(
        {
          userRateLimitTier: "claude_max_5x",
          organizationType: "claude_max",
        },
        "max",
      ),
    ).toBe("Claude Max 5x");
    expect(deriveClaudePlanLabel({ organizationType: "claude_max" }, null)).toBe("Claude Max");
  });

  test("handles team, enterprise, free, and subscription_type fallbacks", () => {
    expect(deriveClaudePlanLabel({ organizationType: "claude_team" }, null)).toBe("Claude Team");
    expect(deriveClaudePlanLabel({ seatTier: "enterprise_standard" }, null)).toBe(
      "Claude Enterprise",
    );
    expect(deriveClaudePlanLabel(null, "free")).toBe("Claude Free");
    expect(deriveClaudePlanLabel({ organizationRateLimitTier: "default_claude_ai" }, null)).toBe(
      null,
    );
  });
});

describe("hasCrossedActiveReset", () => {
  test("ignores null or missing resets_at timestamps", () => {
    expect(
      hasCrossedActiveReset(
        {
          five_hour: { utilization: 0, resets_at: null },
          seven_day: { utilization: 5, resets_at: "2026-12-09T00:00:00Z" },
        },
        NOW_MS,
      ),
    ).toBe(false);
  });

  test("returns true when five_hour, seven_day, or limits[] resets_at is at or before nowMs", () => {
    expect(
      hasCrossedActiveReset(
        { five_hour: { utilization: 80, resets_at: "2026-12-03T12:00:00Z" } },
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      hasCrossedActiveReset(
        {
          five_hour: { utilization: 10, resets_at: "2026-12-03T15:00:00Z" },
          limits: [{ kind: "weekly_scoped", percent: 50, resets_at: "2026-12-03T11:59:59Z" }],
        },
        NOW_MS,
      ),
    ).toBe(true);
  });
});

describe("normalizeClaudeUsageDocument", () => {
  test("suppresses nominal ceiling when extra usage is disabled", () => {
    const normalized = normalizeClaudeUsageDocument(SAMPLE_UTILIZATION, {
      oauthAccount: SAMPLE_OAUTH_ACCOUNT,
      email: "dev@example.com",
      accountUuid: "acct-uuid-1",
      sourceLayer: "l1-cache",
    });

    expect(normalized.spend).toEqual({
      enabled: false,
      used: { amount_minor: 0, currency: "USD", exponent: 2 },
      limit: null,
    });
    expect(normalized.plan).toBe("Claude Pro");
    expect(normalized.account).toEqual({
      email: "dev@example.com",
      accountUuid: "acct-uuid-1",
      plan: "Claude Pro",
    });
    expect(normalized.limits).toEqual(SAMPLE_UTILIZATION.limits);
  });

  test("scales extra_usage credits by 10^decimal_places for decimal_places 2, 3, and 0", () => {
    const decimals2 = normalizeClaudeUsageDocument({
      extra_usage: {
        is_enabled: true,
        used_credits: 1234,
        monthly_limit: 10000,
        decimal_places: 2,
        currency: "USD",
      },
    });
    expect(decimals2.spend).toEqual({
      enabled: true,
      used: { amount_minor: 1234, currency: "USD", exponent: 2 },
      limit: { amount_minor: 10000, currency: "USD", exponent: 2 },
    });

    const decimals3 = normalizeClaudeUsageDocument({
      extra_usage: {
        is_enabled: true,
        used_credits: 12500,
        monthly_limit: 100000,
        decimal_places: 3,
        currency: "USD",
      },
    });
    expect(decimals3.spend).toEqual({
      enabled: true,
      used: { amount_minor: 1250, currency: "USD", exponent: 2 },
      limit: { amount_minor: 10000, currency: "USD", exponent: 2 },
    });

    const decimals0 = normalizeClaudeUsageDocument({
      extra_usage: {
        is_enabled: true,
        used_credits: 15,
        monthly_limit: 50,
        decimal_places: 0,
        currency: "USD",
      },
    });
    expect(decimals0.spend).toEqual({
      enabled: true,
      used: { amount_minor: 1500, currency: "USD", exponent: 2 },
      limit: { amount_minor: 5000, currency: "USD", exponent: 2 },
    });
  });
});

describe("resolveClaudeConfigJsonPaths & readClaudeLocalCache", () => {
  test("resolves CLAUDE_CONFIG_DIR before ~/.claude.json", () => {
    expect(resolveClaudeConfigJsonPaths({ env: {}, homeDir: "/Users/tester" })).toEqual([
      "/Users/tester/.claude.json",
    ]);
    expect(
      resolveClaudeConfigJsonPaths({
        env: { CLAUDE_CONFIG_DIR: "~/custom-claude" },
        homeDir: "/Users/tester",
      }),
    ).toEqual(["/Users/tester/custom-claude/.claude.json", "/Users/tester/.claude.json"]);
  });

  test("returns hit when cachedUtilization is fresh, UUID matches, and resets have not crossed", () => {
    const filePath = "/Users/tester/.claude.json";
    const adapters = makeAdapters({
      [filePath]: JSON.stringify({
        oauthAccount: SAMPLE_OAUTH_ACCOUNT,
        cachedUsageUtilization: {
          fetchedAtMs: NOW_MS - 30_000,
          accountUuid: "acct-uuid-1",
          utilization: SAMPLE_UTILIZATION,
        },
      }),
    });

    const cache = readClaudeLocalCache(adapters, NOW_MS);
    expect(cache.kind).toBe("hit");
    if (cache.kind !== "hit") throw new Error("expected cache hit");
    expect(cache.ageMs).toBe(30_000);
    expect(cache.plan).toBe("Claude Pro");
    expect(cache.email).toBe("dev@example.com");
    expect(cache.document.sourceLayer).toBe("l1-cache");
  });

  test("marks cache stale on >60s expiry, crossed reset, or account mismatch", () => {
    const filePath = "/Users/tester/.claude.json";

    const expired = readClaudeLocalCache(
      makeAdapters({
        [filePath]: JSON.stringify({
          oauthAccount: SAMPLE_OAUTH_ACCOUNT,
          cachedUsageUtilization: {
            fetchedAtMs: NOW_MS - (CLAUDE_L1_FRESH_MS + 1),
            accountUuid: "acct-uuid-1",
            utilization: SAMPLE_UTILIZATION,
          },
        }),
      }),
      NOW_MS,
    );
    expect(expired.kind).toBe("stale");
    if (expired.kind === "stale") {
      expect(expired.reason).toBe("expired");
      expect(expired.document).not.toBeNull();
    }

    const resetCrossed = readClaudeLocalCache(
      makeAdapters({
        [filePath]: JSON.stringify({
          oauthAccount: SAMPLE_OAUTH_ACCOUNT,
          cachedUsageUtilization: {
            fetchedAtMs: NOW_MS - 10_000,
            accountUuid: "acct-uuid-1",
            utilization: {
              five_hour: { utilization: 95, resets_at: "2026-12-03T11:59:59Z" },
            },
          },
        }),
      }),
      NOW_MS,
    );
    expect(resetCrossed.kind).toBe("stale");
    if (resetCrossed.kind === "stale") {
      expect(resetCrossed.reason).toBe("reset_crossed");
      expect(resetCrossed.document).not.toBeNull();
    }

    const mismatch = readClaudeLocalCache(
      makeAdapters({
        [filePath]: JSON.stringify({
          oauthAccount: SAMPLE_OAUTH_ACCOUNT,
          cachedUsageUtilization: {
            fetchedAtMs: NOW_MS - 5_000,
            accountUuid: "other-account",
            utilization: SAMPLE_UTILIZATION,
          },
        }),
      }),
      NOW_MS,
    );
    expect(mismatch.kind).toBe("stale");
    if (mismatch.kind === "stale") {
      expect(mismatch.reason).toBe("account_mismatch");
      expect(mismatch.document).toBeNull();
    }
  });

  test("returns miss when config file is absent or cachedUsageUtilization is missing", () => {
    expect(readClaudeLocalCache(makeAdapters({}), NOW_MS).kind).toBe("miss");
    const noCache = readClaudeLocalCache(
      makeAdapters({
        "/Users/tester/.claude.json": JSON.stringify({ oauthAccount: SAMPLE_OAUTH_ACCOUNT }),
      }),
      NOW_MS,
    );
    expect(noCache.kind).toBe("miss");
    expect(noCache.email).toBe("dev@example.com");
  });
});

describe("credential classification, binary lookup, and screen lock", () => {
  test("detects manual token sources vs CLI-owned stores", () => {
    const envSource: UsageCredentialSource = { kind: "env", variable: "CLAUDE_TOKEN" };
    const secretsSource: UsageCredentialSource = {
      kind: "jsonFile",
      file: "/Users/tester/.paseo/usage-limits.secrets.json",
      path: "claude.token",
    };
    const cliCredSource: UsageCredentialSource = {
      kind: "jsonFile",
      file: "~/.claude/.credentials.json",
      path: "claudeAiOauth.accessToken",
    };
    const keychainSource: UsageCredentialSource = {
      kind: "keychain",
      service: "Claude Code-credentials",
      path: "claudeAiOauth.accessToken",
    };

    expect(isManualTokenSource(envSource)).toBe(true);
    expect(isManualTokenSource(secretsSource)).toBe(true);
    expect(isManualTokenSource(cliCredSource)).toBe(false);
    expect(isManualTokenSource(keychainSource)).toBe(false);
  });

  test("resolves Claude binary in fixed priority order", () => {
    const existing = new Set([
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      "/Users/tester/.claude/local/claude",
    ]);
    expect(
      findClaudeBinary({
        env: {},
        homeDir: "/Users/tester",
        fileExists: (candidate) => existing.has(candidate),
      }),
    ).toBe("/opt/homebrew/bin/claude");

    expect(
      findClaudeBinary({
        env: { CLAUDE_CLI_PATH: "~/bin/custom-claude" },
        homeDir: "/Users/tester",
        fileExists: (candidate) =>
          candidate === "/Users/tester/bin/custom-claude" || existing.has(candidate),
      }),
    ).toBe("/Users/tester/bin/custom-claude");

    expect(
      findClaudeBinary({
        env: {},
        homeDir: "/Users/tester",
        fileExists: () => false,
      }),
    ).toBeNull();
  });

  test("detects macOS screen lock from ioreg output", async () => {
    expect(
      await isMacScreenLocked({
        platform: "darwin",
        runIoreg: async () =>
          '  |   "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=Yes})',
      }),
    ).toBe(true);

    expect(
      await isMacScreenLocked({
        platform: "darwin",
        runIoreg: async () => '  |   "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes})',
      }),
    ).toBe(false);

    expect(
      await isMacScreenLocked({
        platform: "linux",
        runIoreg: async () => {
          throw new Error("should not run ioreg on linux");
        },
      }),
    ).toBe(false);

    expect(
      await isMacScreenLocked({
        platform: "darwin",
        runIoreg: async () => {
          throw new Error("ioreg failed");
        },
      }),
    ).toBe(false);
  });
});

describe("runClaudeCliUsageProbe", () => {
  test("sends initialize then get_usage, resolves on control_response, and sends SIGTERM", async () => {
    const mock = createMockChild();
    let capturedEnv: NodeJS.ProcessEnv | undefined;

    const promise = runClaudeCliUsageProbe("/Users/tester/.local/bin/claude", {
      env: { HOME: "/Users/tester", CLAUDECODE: "1" },
      homeDir: "/Users/tester",
      timeoutMs: 5_000,
      spawnProcess: ((
        _cmd: string,
        _args: readonly string[],
        spawnOpts: { env?: NodeJS.ProcessEnv },
      ) => {
        capturedEnv = spawnOpts.env;
        return mock.child;
      }) as unknown as typeof spawn,
    });

    await vi.waitFor(() => expect(mock.stdinChunks.join("")).toContain('"initialize"'));
    expect(capturedEnv?.CLAUDECODE).toBeUndefined();

    mock.emitStdoutLine({ type: "system", subtype: "init" });
    mock.emitStdoutLine({
      type: "control_response",
      response: { subtype: "success", request_id: "paseo-init-1" },
    });

    await vi.waitFor(() => expect(mock.stdinChunks.join("")).toContain('"get_usage"'));
    expect(mock.stdinChunks.join("")).toContain('"skip_behaviors":true');

    mock.emitStdoutLine({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "paseo-usage-1",
        response: {
          subscription_type: "pro",
          rate_limits_available: true,
          rate_limits: SAMPLE_UTILIZATION,
        },
      },
    });

    const outcome = await promise;
    expect(outcome).toEqual({
      kind: "ok",
      subscriptionType: "pro",
      rateLimits: SAMPLE_UTILIZATION,
    });
    expect(mock.signals).toEqual(["SIGTERM"]);
    mock.emitExit(0, "SIGTERM");
  });

  test("classifies unsupported get_usage, 429, rate_limits_available=false, and timeouts", async () => {
    const unsupportedMock = createMockChild();
    const unsupportedPromise = runClaudeCliUsageProbe("/Users/tester/.local/bin/claude", {
      env: {},
      homeDir: "/Users/tester",
      spawnProcess: (() => unsupportedMock.child) as unknown as typeof spawn,
    });
    unsupportedMock.emitStdoutLine({
      type: "control_response",
      response: { subtype: "success", request_id: "paseo-init-1" },
    });
    await vi.waitFor(() => expect(unsupportedMock.stdinChunks.join("")).toContain("get_usage"));
    unsupportedMock.emitStdoutLine({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: "paseo-usage-1",
        error: "Unsupported control request subtype: get_usage",
      },
    });
    expect((await unsupportedPromise).kind).toBe("unsupported");
    unsupportedMock.emitExit(0, "SIGTERM");

    const rateMock = createMockChild();
    const ratePromise = runClaudeCliUsageProbe("/Users/tester/.local/bin/claude", {
      env: {},
      homeDir: "/Users/tester",
      spawnProcess: (() => rateMock.child) as unknown as typeof spawn,
    });
    rateMock.emitStdoutLine({
      type: "control_response",
      response: { subtype: "success", request_id: "paseo-init-1" },
    });
    await vi.waitFor(() => expect(rateMock.stdinChunks.join("")).toContain("get_usage"));
    rateMock.emitStdoutLine({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: "paseo-usage-1",
        error: "HTTP 429 rate_limit_error",
      },
    });
    expect((await ratePromise).kind).toBe("rate_limited");
    rateMock.emitExit(0, "SIGTERM");

    const unavailMock = createMockChild();
    const unavailPromise = runClaudeCliUsageProbe("/Users/tester/.local/bin/claude", {
      env: {},
      homeDir: "/Users/tester",
      spawnProcess: (() => unavailMock.child) as unknown as typeof spawn,
    });
    unavailMock.emitStdoutLine({
      type: "control_response",
      response: { subtype: "success", request_id: "paseo-init-1" },
    });
    await vi.waitFor(() => expect(unavailMock.stdinChunks.join("")).toContain("get_usage"));
    unavailMock.emitStdoutLine({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "paseo-usage-1",
        response: { rate_limits_available: false },
      },
    });
    expect((await unavailPromise).kind).toBe("transient");
    unavailMock.emitExit(0, "SIGTERM");

    const timeoutMock = createMockChild();
    const timeoutOutcome = await runClaudeCliUsageProbe("/Users/tester/.local/bin/claude", {
      env: {},
      homeDir: "/Users/tester",
      timeoutMs: 25,
      spawnProcess: (() => timeoutMock.child) as unknown as typeof spawn,
    });
    expect(timeoutOutcome.kind).toBe("timeout");
    expect(timeoutMock.signals).toEqual(["SIGTERM"]);
    timeoutMock.emitExit(null, "SIGTERM");
  });
});

describe("createClaudeUsageProbe orchestration (L1 -> L2 -> L3)", () => {
  test("L1 fresh hit runs zero CLI processes, zero HTTP requests, and never touches Keychain", async () => {
    const runCliProbe = vi.fn();
    const resolve = vi.fn(() => {
      throw new Error("should not resolve token on L1 hit");
    });
    const fetchJson = vi.fn();

    const probe = createClaudeUsageProbe(
      makeAdapters(
        {
          "/Users/tester/.claude.json": JSON.stringify({
            oauthAccount: SAMPLE_OAUTH_ACCOUNT,
            cachedUsageUtilization: {
              fetchedAtMs: NOW_MS - 15_000,
              accountUuid: "acct-uuid-1",
              utilization: SAMPLE_UTILIZATION,
            },
          }),
        },
        { runCliProbe },
      ),
    );

    const doc = (await probe(makeContext({ resolve, fetchJson }))) as Record<string, unknown>;
    expect(doc.sourceLayer).toBe("l1-cache");
    expect(doc.plan).toBe("Claude Pro");
    expect(runCliProbe).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  test("L1 stale invokes L2 without touching credentials or HTTP", async () => {
    const runCliProbe = vi.fn(
      async (): Promise<ClaudeCliProbeResult> => ({
        kind: "ok",
        subscriptionType: "max",
        rateLimits: SAMPLE_UTILIZATION,
      }),
    );
    const resolve = vi.fn(() => {
      throw new Error("should not resolve token when L2 succeeds");
    });
    const fetchJson = vi.fn();

    const probe = createClaudeUsageProbe(
      makeAdapters(
        {
          "/Users/tester/.claude.json": JSON.stringify({
            oauthAccount: {
              ...SAMPLE_OAUTH_ACCOUNT,
              organizationType: "claude_max",
              organizationRateLimitTier: "default_claude_max_20x",
            },
            cachedUsageUtilization: {
              fetchedAtMs: NOW_MS - 120_000,
              accountUuid: "acct-uuid-1",
              utilization: SAMPLE_UTILIZATION,
            },
          }),
        },
        { runCliProbe },
      ),
    );

    const doc = (await probe(makeContext({ resolve, fetchJson }))) as Record<string, unknown>;
    expect(doc.sourceLayer).toBe("l2-cli");
    expect(doc.plan).toBe("Claude Max 20x");
    expect(runCliProbe).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  test.each(["stale", "missing"])("macOS screen lock uses L3 with a %s L1 cache", async (cache) => {
    const runCliProbe = vi.fn();
    const resolve = vi.fn(() => "oauth-token-123");
    const fetchJson = vi.fn(async () => ({
      ...SAMPLE_UTILIZATION,
      five_hour: { ...SAMPLE_UTILIZATION.five_hour, utilization: 42 },
    }));
    const files: Record<string, string> = {};
    if (cache === "stale") {
      files["/Users/tester/.claude.json"] = JSON.stringify({
        oauthAccount: SAMPLE_OAUTH_ACCOUNT,
        cachedUsageUtilization: {
          fetchedAtMs: NOW_MS - 90_000,
          accountUuid: "acct-uuid-1",
          utilization: SAMPLE_UTILIZATION,
        },
      });
    }
    const probe = createClaudeUsageProbe(
      makeAdapters(files, { isScreenLocked: async () => true, runCliProbe }),
    );

    await expect(probe(makeContext({ resolve, fetchJson }))).resolves.toMatchObject({
      sourceLayer: "l3-http",
      five_hour: { utilization: 42 },
    });
    expect(runCliProbe).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith("token");
    expect(fetchJson).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer oauth-token-123" }),
      }),
    );
  });

  test("macOS screen lock reports missing credentials when L3 cannot authenticate", async () => {
    const runCliProbe = vi.fn();
    const fetchJson = vi.fn();
    const resolve = () => {
      throw new UsageCredentialMissingError("token", ['keychain "Claude Code-credentials"']);
    };
    const probe = createClaudeUsageProbe(
      makeAdapters({}, { isScreenLocked: async () => true, runCliProbe }),
    );

    await expect(probe(makeContext({ resolve, fetchJson }))).rejects.toBeInstanceOf(
      UsageCredentialMissingError,
    );
    expect(runCliProbe).not.toHaveBeenCalled();
    expect(fetchJson).not.toHaveBeenCalled();
  });

  test("disables L2 permanently on unsupported response and falls back to L3 on subsequent calls", async () => {
    const runCliProbe = vi.fn(
      async (): Promise<ClaudeCliProbeResult> => ({
        kind: "unsupported",
        message: "Unknown subtype: get_usage",
      }),
    );
    const fetchJson = vi.fn(async () => SAMPLE_UTILIZATION);
    let nowMs = NOW_MS;

    const probe = createClaudeUsageProbe(makeAdapters({}, { now: () => nowMs, runCliProbe }));

    const first = (await probe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect(first.sourceLayer).toBe("l3-http");
    expect(runCliProbe).toHaveBeenCalledTimes(1);

    nowMs += 120_000;
    const second = (await probe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect(second.sourceLayer).toBe("l3-http");
    expect(runCliProbe).toHaveBeenCalledTimes(1);
    expect(fetchJson).toHaveBeenCalledTimes(2);
  });

  test("keeps L2 enabled across transient/timeout failures and falls back to L3", async () => {
    let cliAttempt = 0;
    const runCliProbe = vi.fn(async (): Promise<ClaudeCliProbeResult> => {
      cliAttempt += 1;
      if (cliAttempt === 1) return { kind: "timeout", message: "timed out" };
      return { kind: "ok", subscriptionType: "pro", rateLimits: SAMPLE_UTILIZATION };
    });
    const fetchJson = vi.fn(async () => SAMPLE_UTILIZATION);

    const probe = createClaudeUsageProbe(makeAdapters({}, { runCliProbe }));

    const first = (await probe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect(first.sourceLayer).toBe("l3-http");
    expect(fetchJson).toHaveBeenCalledTimes(1);

    const second = (await probe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect(second.sourceLayer).toBe("l2-cli");
    expect(runCliProbe).toHaveBeenCalledTimes(2);
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });

  test("shares 429 cooldown across L2 and L3, preserving warm cache and letting fresh L1 bypass", async () => {
    let nowMs = NOW_MS;
    const files: Record<string, string> = {
      "/Users/tester/.claude.json": JSON.stringify({
        oauthAccount: SAMPLE_OAUTH_ACCOUNT,
        cachedUsageUtilization: {
          fetchedAtMs: NOW_MS - 120_000,
          accountUuid: "acct-uuid-1",
          utilization: SAMPLE_UTILIZATION,
        },
      }),
    };
    const runCliProbe = vi.fn(
      async (): Promise<ClaudeCliProbeResult> => ({
        kind: "rate_limited",
        retryAfterMs: null,
        message: "HTTP 429 from get_usage",
      }),
    );
    const fetchJson = vi.fn();

    const warmProbe = createClaudeUsageProbe(
      makeAdapters(files, { now: () => nowMs, runCliProbe }),
    );
    const warmDoc = (await warmProbe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect(warmDoc.sourceLayer).toBe("l1-cache");
    expect(runCliProbe).toHaveBeenCalledTimes(1);
    expect(fetchJson).not.toHaveBeenCalled();

    // Within 5-minute cooldown, remote probes are skipped even when L1 is stale.
    nowMs += 60_000;
    const duringCooldown = (await warmProbe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect(duringCooldown.sourceLayer).toBe("l1-cache");
    expect(runCliProbe).toHaveBeenCalledTimes(1);

    // If ~/.claude.json becomes fresh during cooldown, L1 still serves immediately.
    nowMs += 30_000;
    files["/Users/tester/.claude.json"] = JSON.stringify({
      oauthAccount: SAMPLE_OAUTH_ACCOUNT,
      cachedUsageUtilization: {
        fetchedAtMs: nowMs - 5_000,
        accountUuid: "acct-uuid-1",
        utilization: { ...SAMPLE_UTILIZATION, five_hour: { utilization: 42, resets_at: null } },
      },
    });
    const freshL1 = (await warmProbe(makeContext({ fetchJson }))) as Record<string, unknown>;
    expect((freshL1.five_hour as Record<string, unknown>).utilization).toBe(42);

    // Cold start 429 from L3 throws UsageRateLimitedError and stays cooled down.
    let coldNowMs = NOW_MS;
    const coldProbe = createClaudeUsageProbe(
      makeAdapters({}, { fileExists: () => false, now: () => coldNowMs }),
    );
    const coldFetch = vi.fn(async () => {
      throw new UsageRateLimitedError("HTTP 429", 180_000);
    });
    await expect(coldProbe(makeContext({ fetchJson: coldFetch }))).rejects.toBeInstanceOf(
      UsageRateLimitedError,
    );
    expect(coldFetch).toHaveBeenCalledTimes(1);
    coldNowMs += 30_000;
    await expect(coldProbe(makeContext({ fetchJson: coldFetch }))).rejects.toBeInstanceOf(
      UsageRateLimitedError,
    );
    expect(coldFetch).toHaveBeenCalledTimes(1);
    void CLAUDE_REMOTE_COOLDOWN_MS;
  });

  test("propagates L3 401/403 and UsageCredentialMissingError without masking behind stale L1", async () => {
    const staleFiles = {
      "/Users/tester/.claude.json": JSON.stringify({
        oauthAccount: SAMPLE_OAUTH_ACCOUNT,
        cachedUsageUtilization: {
          fetchedAtMs: NOW_MS - 120_000,
          accountUuid: "acct-uuid-1",
          utilization: SAMPLE_UTILIZATION,
        },
      }),
    };

    const unauthorizedProbe = createClaudeUsageProbe(
      makeAdapters(staleFiles, { fileExists: () => false }),
    );
    await expect(
      unauthorizedProbe(
        makeContext({
          fetchJson: async () => {
            throw new UsageSourceError("Unauthorized", { status: 401 });
          },
        }),
      ),
    ).rejects.toMatchObject({ status: 401 });

    const missingCredProbe = createClaudeUsageProbe(
      makeAdapters(staleFiles, { fileExists: () => false }),
    );
    await expect(
      missingCredProbe(
        makeContext({
          resolve: () => {
            throw new UsageCredentialMissingError("token", ["env CLAUDE_TOKEN"]);
          },
        }),
      ),
    ).rejects.toBeInstanceOf(UsageCredentialMissingError);
  });

  test("manual env or secrets token bypasses L1 and L2 without mixing local oauthAccount metadata", async () => {
    const runCliProbe = vi.fn();
    const fetchJson = vi.fn(async () => ({
      five_hour: { utilization: 77, resets_at: "2026-12-03T16:00:00Z" },
      seven_day: { utilization: 33, resets_at: "2026-12-09T00:00:00Z" },
    }));

    const probe = createClaudeUsageProbe(
      makeAdapters(
        {
          "/Users/tester/.claude.json": JSON.stringify({
            oauthAccount: SAMPLE_OAUTH_ACCOUNT,
            cachedUsageUtilization: {
              fetchedAtMs: NOW_MS - 5_000,
              accountUuid: "acct-uuid-1",
              utilization: SAMPLE_UTILIZATION,
            },
          }),
        },
        { runCliProbe },
      ),
    );

    const doc = (await probe(
      makeContext({
        configuredSources: () => [{ kind: "env", variable: "CLAUDE_TOKEN" }],
        resolve: () => "manual-token-xyz",
        fetchJson,
      }),
    )) as Record<string, unknown>;

    expect(doc.sourceLayer).toBe("l3-http");
    expect((doc.five_hour as Record<string, unknown>).utilization).toBe(77);
    expect(doc.account).toBeUndefined();
    expect(doc.plan).toBeUndefined();
    expect(runCliProbe).not.toHaveBeenCalled();
    expect(fetchJson).toHaveBeenCalledTimes(1);
  });
});
