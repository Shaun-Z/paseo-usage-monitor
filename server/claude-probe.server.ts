import { execFile, spawn } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { UsageCredentialSource } from "../shared/limits.shared";
import {
  UsageCredentialMissingError,
  UsageRateLimitedError,
  UsageSourceError,
} from "./errors.server";
import type { UsageProbeContext } from "./source.server";

export const CLAUDE_L1_FRESH_MS = 60_000;
export const CLAUDE_L2_TIMEOUT_MS = 9_000;
export const CLAUDE_L2_KILL_GRACE_MS = 2_000;
export const CLAUDE_REMOTE_COOLDOWN_MS = 300_000;
export const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";

const CLAUDE_CLI_ARGS: readonly string[] = [
  "--print",
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--tools",
  "",
  "--setting-sources",
  "",
];

const SECRETS_FILE_NAME = "usage-limits.secrets.json";
const MAX_CAPTURED_STDERR = 2_048;

export type ClaudeProbeSourceLayer = "l1-cache" | "l2-cli" | "l3-http";

export interface ClaudeUsageMetadata {
  oauthAccount?: Record<string, unknown> | null;
  subscriptionType?: string | null;
  plan?: string | null;
  email?: string | null;
  accountUuid?: string | null;
  sourceLayer?: ClaudeProbeSourceLayer;
}

export type ClaudeLocalCacheResult =
  | {
      kind: "hit";
      filePath: string;
      fetchedAtMs: number;
      ageMs: number;
      oauthAccount: Record<string, unknown> | null;
      email: string | null;
      accountUuid: string | null;
      plan: string | null;
      document: Record<string, unknown>;
    }
  | {
      kind: "stale";
      reason: "expired" | "reset_crossed" | "account_mismatch";
      filePath: string;
      fetchedAtMs: number | null;
      ageMs: number | null;
      oauthAccount: Record<string, unknown> | null;
      email: string | null;
      accountUuid: string | null;
      plan: string | null;
      document: Record<string, unknown> | null;
    }
  | {
      kind: "miss";
      reason: "missing_file" | "invalid_json" | "missing_cache";
      filePath: string | null;
      fetchedAtMs: null;
      ageMs: null;
      oauthAccount: Record<string, unknown> | null;
      email: string | null;
      accountUuid: string | null;
      plan: string | null;
      document: null;
    };

export type ClaudeCliProbeResult =
  | {
      kind: "ok";
      rateLimits: Record<string, unknown>;
      subscriptionType: string | null;
    }
  | {
      kind: "rate_limited";
      retryAfterMs: number | null;
      message: string;
    }
  | {
      kind: "unsupported";
      message: string;
    }
  | {
      kind: "timeout";
      message: string;
    }
  | {
      kind: "transient";
      message: string;
    };

export interface ClaudeProbeAdapters {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  platform: NodeJS.Platform;
  now: () => number;
  readTextFile: (filePath: string) => string | null;
  fileExists: (filePath: string) => boolean;
  isScreenLocked: () => Promise<boolean>;
  runCliProbe: (
    binaryPath: string,
    options: { env: NodeJS.ProcessEnv; homeDir: string; timeoutMs: number },
  ) => Promise<ClaudeCliProbeResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function expandHome(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function scaleToMinorCents(value: number, decimalPlaces: number): number {
  if (!Number.isFinite(decimalPlaces) || decimalPlaces < 0) return value;
  const factor = 100 / 10 ** decimalPlaces;
  return Math.round(value * factor * 1_000_000) / 1_000_000;
}

function normalizeMoney(
  rawMoney: unknown,
  fallbackRawAmount: number | null,
  fallbackDecimalPlaces: number,
  fallbackCurrency: string,
): Record<string, unknown> | null {
  if (isRecord(rawMoney)) {
    const amountMinor = readFiniteNumber(rawMoney.amount_minor);
    if (amountMinor !== null) {
      const exponent = readFiniteNumber(rawMoney.exponent) ?? fallbackDecimalPlaces;
      const currency = readNonEmptyString(rawMoney.currency) ?? fallbackCurrency;
      return {
        ...rawMoney,
        amount_minor: scaleToMinorCents(amountMinor, exponent),
        currency,
        exponent: 2,
      };
    }
  }
  if (fallbackRawAmount !== null) {
    return {
      amount_minor: scaleToMinorCents(fallbackRawAmount, fallbackDecimalPlaces),
      currency: fallbackCurrency,
      exponent: 2,
    };
  }
  return null;
}

function matchMaxMultiplier(candidate: string): string | null {
  const normalized = candidate.toLowerCase();
  if (normalized.includes("20x")) return "Claude Max 20x";
  if (normalized.includes("5x")) return "Claude Max 5x";
  if (normalized.includes("max")) return "Claude Max";
  return null;
}

function matchPlanKeyword(candidate: string): string | null {
  const normalized = candidate.toLowerCase();
  const maxLabel = matchMaxMultiplier(normalized);
  if (maxLabel !== null) return maxLabel;
  if (normalized === "pro" || normalized === "claude_pro" || normalized.includes("_pro")) {
    return "Claude Pro";
  }
  if (
    normalized === "team" ||
    normalized.startsWith("team_") ||
    normalized.includes("claude_team")
  ) {
    return "Claude Team";
  }
  if (
    normalized === "enterprise" ||
    normalized.startsWith("enterprise_") ||
    normalized.includes("claude_enterprise")
  ) {
    return "Claude Enterprise";
  }
  if (normalized === "free" || normalized === "claude_free") return "Claude Free";
  return null;
}

/**
 * Derives a human-readable Claude plan label (such as `"Claude Pro"` or
 * `"Claude Max 20x"`) from `~/.claude.json` `oauthAccount` and an optional
 * `subscription_type` returned by the CLI `get_usage` response.
 */
export function deriveClaudePlanLabel(
  oauthAccount: Record<string, unknown> | null | undefined,
  subscriptionType?: string | null,
): string | null {
  const tierCandidates = [
    readNonEmptyString(oauthAccount?.userRateLimitTier),
    readNonEmptyString(oauthAccount?.rateLimitTier),
    readNonEmptyString(oauthAccount?.organizationRateLimitTier),
    readNonEmptyString(oauthAccount?.seatTier),
  ].filter((candidate): candidate is string => candidate !== null);

  for (const tier of tierCandidates) {
    const maxLabel = matchMaxMultiplier(tier);
    if (maxLabel !== null) return maxLabel;
  }

  const subscriptionCandidates = [
    readNonEmptyString(subscriptionType),
    readNonEmptyString(oauthAccount?.subscriptionType),
    readNonEmptyString(oauthAccount?.organizationType),
    readNonEmptyString(oauthAccount?.seatTier),
  ].filter((candidate): candidate is string => candidate !== null);

  for (const candidate of subscriptionCandidates) {
    const matched = matchPlanKeyword(candidate);
    if (matched !== null) return matched;
  }

  for (const tier of tierCandidates) {
    if (tier.toLowerCase().includes("default_claude_ai")) continue;
    const matched = matchPlanKeyword(tier);
    if (matched !== null) return matched;
  }

  return null;
}

/**
 * Checks whether any active `resets_at` timestamp in a Claude usage document has
 * already elapsed at or before `nowMs`. Missing or `null` reset fields are not
 * considered crossed.
 */
export function hasCrossedActiveReset(document: unknown, nowMs: number): boolean {
  if (!isRecord(document)) return false;
  const resetValues: unknown[] = [
    isRecord(document.five_hour) ? document.five_hour.resets_at : undefined,
    isRecord(document.seven_day) ? document.seven_day.resets_at : undefined,
    isRecord(document.seven_day_sonnet) ? document.seven_day_sonnet.resets_at : undefined,
    isRecord(document.seven_day_opus) ? document.seven_day_opus.resets_at : undefined,
    isRecord(document.seven_day_oauth_apps) ? document.seven_day_oauth_apps.resets_at : undefined,
    isRecord(document.seven_day_cowork) ? document.seven_day_cowork.resets_at : undefined,
  ];
  if (Array.isArray(document.limits)) {
    for (const item of document.limits) {
      if (isRecord(item)) resetValues.push(item.resets_at);
    }
  }
  for (const value of resetValues) {
    const text = readNonEmptyString(value);
    if (text === null) continue;
    const parsedMs = Date.parse(text);
    if (Number.isFinite(parsedMs) && parsedMs <= nowMs) return true;
  }
  return false;
}

/**
 * Normalizes a Claude usage payload (from `~/.claude.json`, CLI `get_usage`, or
 * Anthropic's `/api/oauth/usage` HTTP endpoint) into the shape consumed by the
 * `claude` preset while suppressing disabled `extra_usage` ceilings and
 * converting credit amounts by `10^decimal_places`.
 */
export function normalizeClaudeUsageDocument(
  rawDocument: unknown,
  metadata: ClaudeUsageMetadata = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(rawDocument) ? { ...rawDocument } : {};

  if (Array.isArray(base.limits)) {
    base.limits = base.limits.map((item) => {
      if (!isRecord(item)) return item;
      if (readFiniteNumber(item.percent) === null && readFiniteNumber(item.utilization) !== null) {
        return { ...item, percent: item.utilization };
      }
      return item;
    });
  }

  const rawSpend = isRecord(base.spend) ? base.spend : null;
  const rawExtra = isRecord(base.extra_usage) ? base.extra_usage : null;
  if (rawSpend !== null || rawExtra !== null) {
    const extraEnabled = rawSpend?.enabled === true || rawExtra?.is_enabled === true;
    const decimalPlaces = readFiniteNumber(rawExtra?.decimal_places) ?? 2;
    const currency =
      readNonEmptyString(isRecord(rawSpend?.used) ? rawSpend.used.currency : undefined) ??
      readNonEmptyString(isRecord(rawSpend?.limit) ? rawSpend.limit.currency : undefined) ??
      readNonEmptyString(rawExtra?.currency) ??
      "USD";

    const normalizedUsed = normalizeMoney(
      rawSpend?.used,
      readFiniteNumber(rawExtra?.used_credits),
      decimalPlaces,
      currency,
    );
    const normalizedLimit = extraEnabled
      ? normalizeMoney(
          rawSpend?.limit,
          readFiniteNumber(rawExtra?.monthly_limit),
          decimalPlaces,
          currency,
        )
      : null;

    base.spend = {
      ...rawSpend,
      enabled: extraEnabled,
      used: normalizedUsed,
      limit: normalizedLimit,
    };
  }

  const plan =
    readNonEmptyString(metadata.plan) ??
    deriveClaudePlanLabel(metadata.oauthAccount, metadata.subscriptionType) ??
    readNonEmptyString(base.plan);
  if (plan !== null) base.plan = plan;

  const email = readNonEmptyString(metadata.email);
  const accountUuid = readNonEmptyString(metadata.accountUuid);
  if (email !== null || accountUuid !== null || plan !== null) {
    base.account = {
      email,
      accountUuid,
      plan,
    };
  }

  if (metadata.sourceLayer !== undefined) {
    base.sourceLayer = metadata.sourceLayer;
  }

  return base;
}

/**
 * Returns ordered candidate paths for Claude Code's config file:
 * `${CLAUDE_CONFIG_DIR}/.claude.json` (when `CLAUDE_CONFIG_DIR` is set)
 * followed by `~/.claude.json`.
 */
export function resolveClaudeConfigJsonPaths(input: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
}): string[] {
  const paths: string[] = [];
  const configDir = readNonEmptyString(input.env.CLAUDE_CONFIG_DIR);
  if (configDir !== null) {
    paths.push(path.join(expandHome(configDir, input.homeDir), ".claude.json"));
  }
  const defaultPath = path.join(input.homeDir, ".claude.json");
  if (!paths.includes(defaultPath)) {
    paths.push(defaultPath);
  }
  return paths;
}

/**
 * Reads `~/.claude.json` (`cachedUsageUtilization` + `oauthAccount`) without
 * spawning any process or making any network call. Hits when `accountUuid`
 * matches, age is within `0..60s`, and no active `resets_at` has crossed.
 */
export function readClaudeLocalCache(
  adapters: Pick<ClaudeProbeAdapters, "env" | "homeDir" | "readTextFile">,
  nowMs: number,
): ClaudeLocalCacheResult {
  const candidates = resolveClaudeConfigJsonPaths(adapters);
  let lastInvalidPath: string | null = null;
  let sawInvalidJson = false;

  for (const filePath of candidates) {
    const rawText = adapters.readTextFile(filePath);
    if (rawText === null) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      lastInvalidPath = filePath;
      sawInvalidJson = true;
      continue;
    }
    if (!isRecord(parsed)) {
      lastInvalidPath = filePath;
      sawInvalidJson = true;
      continue;
    }

    const oauthAccount = isRecord(parsed.oauthAccount) ? parsed.oauthAccount : null;
    const email = readNonEmptyString(oauthAccount?.emailAddress);
    const oauthAccountUuid = readNonEmptyString(oauthAccount?.accountUuid);
    const plan = deriveClaudePlanLabel(oauthAccount, null);

    const cached = isRecord(parsed.cachedUsageUtilization) ? parsed.cachedUsageUtilization : null;
    if (cached === null || !isRecord(cached.utilization)) {
      return {
        kind: "miss",
        reason: "missing_cache",
        filePath,
        fetchedAtMs: null,
        ageMs: null,
        oauthAccount,
        email,
        accountUuid: oauthAccountUuid,
        plan,
        document: null,
      };
    }

    const cacheAccountUuid = readNonEmptyString(cached.accountUuid);
    if (oauthAccountUuid !== null && cacheAccountUuid !== oauthAccountUuid) {
      return {
        kind: "stale",
        reason: "account_mismatch",
        filePath,
        fetchedAtMs: null,
        ageMs: null,
        oauthAccount,
        email,
        accountUuid: oauthAccountUuid,
        plan,
        document: null,
      };
    }

    const accountUuid = oauthAccountUuid ?? cacheAccountUuid;
    const document = normalizeClaudeUsageDocument(cached.utilization, {
      oauthAccount,
      plan,
      email,
      accountUuid,
      sourceLayer: "l1-cache",
    });

    const fetchedAtMs = readFiniteNumber(cached.fetchedAtMs);
    if (fetchedAtMs === null) {
      return {
        kind: "stale",
        reason: "expired",
        filePath,
        fetchedAtMs: null,
        ageMs: null,
        oauthAccount,
        email,
        accountUuid,
        plan,
        document,
      };
    }

    const ageMs = nowMs - fetchedAtMs;
    const withinWindow = ageMs >= 0 && ageMs <= CLAUDE_L1_FRESH_MS;
    if (!withinWindow) {
      return {
        kind: "stale",
        reason: "expired",
        filePath,
        fetchedAtMs,
        ageMs,
        oauthAccount,
        email,
        accountUuid,
        plan,
        document,
      };
    }

    if (hasCrossedActiveReset(document, nowMs)) {
      return {
        kind: "stale",
        reason: "reset_crossed",
        filePath,
        fetchedAtMs,
        ageMs,
        oauthAccount,
        email,
        accountUuid,
        plan,
        document,
      };
    }

    return {
      kind: "hit",
      filePath,
      fetchedAtMs,
      ageMs,
      oauthAccount,
      email,
      accountUuid,
      plan,
      document,
    };
  }

  return {
    kind: "miss",
    reason: sawInvalidJson ? "invalid_json" : "missing_file",
    filePath: lastInvalidPath,
    fetchedAtMs: null,
    ageMs: null,
    oauthAccount: null,
    email: null,
    accountUuid: null,
    plan: null,
    document: null,
  };
}

/**
 * Returns true when a configured credential source is an explicit user-supplied
 * token (`env` variable or Paseo's `usage-limits.secrets.json`) rather than
 * Claude CLI's own Keychain or `.credentials.json` storage.
 */
export function isManualTokenSource(source: UsageCredentialSource): boolean {
  if (source.kind === "env") return true;
  if (source.kind === "jsonFile") {
    return path.basename(source.file) === SECRETS_FILE_NAME;
  }
  return false;
}

/**
 * Looks up the `claude` CLI executable at fixed absolute locations instead of
 * relying on a login shell `PATH`.
 */
export function findClaudeBinary(
  adapters: Pick<ClaudeProbeAdapters, "env" | "homeDir" | "fileExists">,
): string | null {
  const candidates: string[] = [];
  const configured = readNonEmptyString(adapters.env.CLAUDE_CLI_PATH);
  if (configured !== null) {
    candidates.push(expandHome(configured, adapters.homeDir));
  }
  candidates.push(
    path.join(adapters.homeDir, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    path.join(adapters.homeDir, ".claude", "local", "claude"),
  );
  for (const candidate of candidates) {
    if (adapters.fileExists(candidate)) return candidate;
  }
  return null;
}

function runIoregNode(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/sbin/ioreg",
      ["-n", "Root", "-d1"],
      { encoding: "utf8", timeout: 2_000 },
      (error, stdout) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Detects whether the macOS GUI session is currently locked so the probe skips
 * spawning L2 (avoiding Keychain prompts while locked).
 */
export async function isMacScreenLocked(adapters?: {
  platform?: NodeJS.Platform;
  runIoreg?: () => Promise<string>;
}): Promise<boolean> {
  const platform = adapters?.platform ?? process.platform;
  if (platform !== "darwin") return false;
  try {
    const stdout = await (adapters?.runIoreg ?? runIoregNode)();
    return /["']?CGSSessionScreenIsLocked["']?\s*=\s*Yes\b/i.test(stdout);
  } catch {
    return false;
  }
}

function classifyControlError(message: string): ClaudeCliProbeResult {
  const lower = message.toLowerCase();
  if (
    lower.includes("429") ||
    lower.includes("rate_limit") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    return { kind: "rate_limited", retryAfterMs: null, message };
  }
  if (
    lower.includes("unsupported") ||
    lower.includes("unknown control request") ||
    lower.includes("unknown subtype") ||
    lower.includes("invalid subtype") ||
    lower.includes("not supported") ||
    lower.includes("unknown option") ||
    lower.includes("unrecognized option") ||
    lower.includes("invalid option")
  ) {
    return { kind: "unsupported", message };
  }
  return { kind: "transient", message };
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle: unknown = timer;
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref?: () => void }).unref?.();
  }
}

function buildChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.CLAUDECODE;
  delete childEnv.CLAUDE_CODE_ENTRYPOINT;
  return childEnv;
}

function hasRateLimitFields(document: Record<string, unknown>): boolean {
  return (
    "five_hour" in document ||
    "seven_day" in document ||
    "limits" in document ||
    "extra_usage" in document ||
    "spend" in document
  );
}

/**
 * Spawns `claude --print` in `stream-json` mode, sends `initialize` and
 * `get_usage (skip_behaviors: true)`, resolves immediately when the matching
 * `control_response` arrives, and terminates cleanly so `~/.claude.json` can
 * finish flushing.
 */
export function runClaudeCliUsageProbe(
  binaryPath: string,
  options: {
    env: NodeJS.ProcessEnv;
    homeDir: string;
    timeoutMs?: number;
    spawnProcess?: typeof spawn;
  },
): Promise<ClaudeCliProbeResult> {
  const timeoutMs = options.timeoutMs ?? CLAUDE_L2_TIMEOUT_MS;
  const spawnFn = options.spawnProcess ?? spawn;
  const initRequestId = "paseo-init-1";
  const usageRequestId = "paseo-usage-1";

  let spawnedChild: ReturnType<typeof spawn>;
  try {
    spawnedChild = spawnFn(binaryPath, [...CLAUDE_CLI_ARGS], {
      cwd: options.homeDir,
      env: buildChildEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (spawnError) {
    const detail = spawnError instanceof Error ? spawnError.message : String(spawnError);
    return Promise.resolve({
      kind: "unsupported",
      message: `Failed to launch Claude CLI: ${detail}`,
    });
  }
  const child = spawnedChild;

  return new Promise((resolve) => {
    let settled = false;
    let usageSent = false;
    let stdoutBuffer = "";
    let stderrText = "";

    function shutdownChild(forceImmediate: boolean): void {
      try {
        child.stdin?.end();
      } catch {
        // Ignore broken pipe when closing stdin on an exited child.
      }
      if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill(forceImmediate ? "SIGKILL" : "SIGTERM");
      } catch {
        return;
      }
      if (!forceImmediate) {
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Child exited before SIGKILL fired.
            }
          }
        }, CLAUDE_L2_KILL_GRACE_MS);
        unrefTimer(killTimer);
        child.once("exit", () => clearTimeout(killTimer));
      }
    }

    function finish(outcome: ClaudeCliProbeResult, stopChild: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (stopChild) shutdownChild(false);
      // eslint-disable-next-line promise/no-multiple-resolved -- the settled guard above makes every later call a no-op.
      resolve(outcome);
    }

    const overallTimer = setTimeout(() => {
      finish(
        {
          kind: "timeout",
          message: `Claude CLI get_usage probe timed out after ${timeoutMs}ms`,
        },
        true,
      );
    }, timeoutMs);
    unrefTimer(overallTimer);

    function sendControlRequest(requestId: string, request: Record<string, unknown>): void {
      const payload = JSON.stringify({
        type: "control_request",
        request_id: requestId,
        request,
      });
      try {
        child.stdin?.write(`${payload}\n`);
      } catch {
        // Exit or error listener will handle a closed pipe.
      }
    }

    function handleControlResponse(lineObj: Record<string, unknown>): void {
      const control = isRecord(lineObj.response) ? lineObj.response : null;
      if (control === null) return;
      const requestId = readNonEmptyString(control.request_id);
      const subtype = readNonEmptyString(control.subtype);

      if (requestId === initRequestId) {
        if (subtype === "success") {
          if (!usageSent) {
            usageSent = true;
            sendControlRequest(usageRequestId, { subtype: "get_usage", skip_behaviors: true });
          }
          return;
        }
        const errMsg = readNonEmptyString(control.error) ?? "Claude CLI initialize failed";
        finish(classifyControlError(errMsg), true);
        return;
      }

      if (requestId === usageRequestId) {
        if (subtype !== "success") {
          const errMsg = readNonEmptyString(control.error) ?? "Claude CLI get_usage failed";
          finish(classifyControlError(errMsg), true);
          return;
        }
        const body = isRecord(control.response) ? control.response : control;
        if (body.rate_limits_available === false) {
          finish(
            {
              kind: "transient",
              message: "Claude CLI reported rate limits unavailable",
            },
            true,
          );
          return;
        }
        const rawRates = isRecord(body.rate_limits) ? body.rate_limits : body;
        if (!isRecord(rawRates) || !hasRateLimitFields(rawRates)) {
          finish(
            {
              kind: "unsupported",
              message: "Claude CLI get_usage response did not include rate_limits fields",
            },
            true,
          );
          return;
        }
        const subscriptionType =
          readNonEmptyString(body.subscription_type) ??
          readNonEmptyString(rawRates.subscription_type);
        finish(
          {
            kind: "ok",
            rateLimits: rawRates,
            subscriptionType,
          },
          true,
        );
      }
    }

    child.stdin?.on("error", () => {
      // Handled by process error/exit listeners.
    });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      stdoutBuffer += chunk.toString("utf8");
      for (;;) {
        const newlineIndex = stdoutBuffer.indexOf("\n");
        if (newlineIndex === -1) break;
        const rawLine = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (rawLine === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawLine);
        } catch {
          continue;
        }
        if (isRecord(parsed) && parsed.type === "control_response") {
          handleControlResponse(parsed);
          if (settled) break;
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrText.length >= MAX_CAPTURED_STDERR) return;
      const text = chunk.toString("utf8");
      stderrText = (stderrText + text).slice(0, MAX_CAPTURED_STDERR);
    });

    child.once("error", (procError: NodeJS.ErrnoException) => {
      const code = procError.code;
      const detail = procError.message || String(procError);
      if (code === "ENOENT" || code === "EACCES") {
        finish(
          {
            kind: "unsupported",
            message: `Claude CLI executable error (${code}): ${detail}`,
          },
          true,
        );
        return;
      }
      finish({ kind: "transient", message: detail }, true);
    });

    child.once("exit", (exitCode, signal) => {
      const trimmedStderr = stderrText.trim();
      const suffix = trimmedStderr === "" ? "" : `: ${trimmedStderr}`;
      if (trimmedStderr !== "") {
        const classified = classifyControlError(trimmedStderr);
        if (classified.kind !== "transient") {
          finish(classified, false);
          return;
        }
      }
      finish(
        {
          kind: "transient",
          message: `Claude CLI exited before get_usage response (code=${String(exitCode)}, signal=${String(signal)})${suffix}`,
        },
        false,
      );
    });

    sendControlRequest(initRequestId, { subtype: "initialize" });
  });
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createNodeClaudeProbeAdapters(): ClaudeProbeAdapters {
  return {
    env: process.env,
    homeDir: homedir(),
    platform: process.platform,
    now: () => Date.now(),
    readTextFile(filePath: string): string | null {
      try {
        return readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    fileExists: isExecutableFile,
    isScreenLocked: () => isMacScreenLocked(),
    runCliProbe: (binaryPath, options) => runClaudeCliUsageProbe(binaryPath, options),
  };
}

function isAuthStatus(status: number | null): boolean {
  return status === 401 || status === 403;
}

/**
 * Builds the stateful L1 -> L2 -> L3 Claude usage probe function.
 * - L1: reads `~/.claude.json` (`cachedUsageUtilization`, zero process/network)
 * - L2: spawns `claude --print` `get_usage` probe when L1 is missing/stale
 * - L3: falls back to `/api/oauth/usage` HTTP on missing/unsupported CLI,
 *       transient CLI failures, or explicit manual token configuration
 */
export function createClaudeUsageProbe(
  overrides?: Partial<ClaudeProbeAdapters>,
): (context: UsageProbeContext) => Promise<unknown> {
  const adapters: ClaudeProbeAdapters = {
    ...createNodeClaudeProbeAdapters(),
    ...overrides,
  };

  let l2Disabled = false;
  let remoteNextAllowedMs = 0;
  let lastGoodDocument: Record<string, unknown> | null = null;
  let lastGoodFetchedAtMs = Number.NEGATIVE_INFINITY;
  let lastGoodAccountUuid: string | null = null;

  function resetAccountState(accountUuid: string | null): void {
    if (
      accountUuid !== null &&
      lastGoodAccountUuid !== null &&
      accountUuid !== lastGoodAccountUuid
    ) {
      lastGoodDocument = null;
      lastGoodFetchedAtMs = Number.NEGATIVE_INFINITY;
      l2Disabled = false;
      remoteNextAllowedMs = 0;
    }
    if (accountUuid !== null) {
      lastGoodAccountUuid = accountUuid;
    }
  }

  function recordGoodDocument(
    doc: Record<string, unknown>,
    fetchedAtMs: number,
    accountUuid: string | null,
  ): void {
    if (fetchedAtMs >= lastGoodFetchedAtMs || lastGoodDocument === null) {
      lastGoodDocument = doc;
      lastGoodFetchedAtMs = fetchedAtMs;
    }
    if (accountUuid !== null) lastGoodAccountUuid = accountUuid;
  }

  function bestCachedDocument(l1: ClaudeLocalCacheResult): Record<string, unknown> | null {
    if (l1.kind !== "miss" && l1.document !== null) {
      const l1FetchedAt = l1.fetchedAtMs ?? 0;
      if (lastGoodDocument === null || l1FetchedAt >= lastGoodFetchedAtMs) {
        return l1.document;
      }
    }
    return lastGoodDocument;
  }

  async function runL3Http(
    context: UsageProbeContext,
    metadata: ClaudeUsageMetadata,
    nowMs: number,
    bestCached: Record<string, unknown> | null,
  ): Promise<unknown> {
    if (nowMs < remoteNextAllowedMs) {
      if (bestCached !== null) return bestCached;
      throw new UsageRateLimitedError(
        "Claude OAuth usage endpoint is cooling down after HTTP 429",
        remoteNextAllowedMs - nowMs,
      );
    }

    const token = context.resolve("token");
    try {
      const rawDoc = await context.fetchJson({
        url: CLAUDE_OAUTH_USAGE_URL,
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
        },
      });
      const normalized = normalizeClaudeUsageDocument(rawDoc, {
        ...metadata,
        sourceLayer: "l3-http",
      });
      recordGoodDocument(normalized, nowMs, metadata.accountUuid ?? null);
      return normalized;
    } catch (error) {
      if (error instanceof UsageRateLimitedError) {
        const cooldownMs =
          error.retryAfterMs !== null && error.retryAfterMs > 0
            ? error.retryAfterMs
            : CLAUDE_REMOTE_COOLDOWN_MS;
        remoteNextAllowedMs = nowMs + cooldownMs;
        if (bestCached !== null) return bestCached;
        throw new UsageRateLimitedError(error.message, cooldownMs, { cause: error });
      }
      if (error instanceof UsageCredentialMissingError) {
        throw error;
      }
      if (error instanceof UsageSourceError && isAuthStatus(error.status)) {
        throw error;
      }
      throw error;
    }
  }

  let lastWasManual: boolean | null = null;

  return async function claudeUsageProbe(context: UsageProbeContext): Promise<unknown> {
    const nowMs = adapters.now();
    const tokenSources = context.configuredSources?.("token") ?? [];
    const manualTokenConfigured = tokenSources.some(isManualTokenSource);

    if (lastWasManual !== null && lastWasManual !== manualTokenConfigured) {
      lastGoodDocument = null;
      lastGoodFetchedAtMs = Number.NEGATIVE_INFINITY;
      remoteNextAllowedMs = 0;
    }
    lastWasManual = manualTokenConfigured;

    if (manualTokenConfigured) {
      return runL3Http(context, {}, nowMs, lastGoodDocument);
    }

    const l1 = readClaudeLocalCache(adapters, nowMs);
    resetAccountState(l1.accountUuid);
    if (l1.kind === "stale" && l1.reason === "account_mismatch") {
      lastGoodDocument = null;
      lastGoodFetchedAtMs = Number.NEGATIVE_INFINITY;
    }

    if (l1.kind === "hit") {
      recordGoodDocument(l1.document, l1.fetchedAtMs, l1.accountUuid);
      return l1.document;
    }

    const bestCached = bestCachedDocument(l1);

    if (nowMs < remoteNextAllowedMs) {
      if (bestCached !== null) return bestCached;
      throw new UsageRateLimitedError(
        "Claude usage probe is cooling down after HTTP 429",
        remoteNextAllowedMs - nowMs,
      );
    }

    if (await adapters.isScreenLocked()) {
      if (bestCached !== null) return bestCached;
      throw new UsageSourceError("Claude usage unavailable while macOS screen is locked");
    }

    if (!l2Disabled) {
      const binaryPath = findClaudeBinary(adapters);
      if (binaryPath === null) {
        l2Disabled = true;
      } else {
        const cliOutcome = await adapters.runCliProbe(binaryPath, {
          env: adapters.env,
          homeDir: adapters.homeDir,
          timeoutMs: CLAUDE_L2_TIMEOUT_MS,
        });

        if (cliOutcome.kind === "ok") {
          const plan =
            deriveClaudePlanLabel(l1.oauthAccount, cliOutcome.subscriptionType) ?? l1.plan;
          const normalized = normalizeClaudeUsageDocument(cliOutcome.rateLimits, {
            oauthAccount: l1.oauthAccount,
            subscriptionType: cliOutcome.subscriptionType,
            plan,
            email: l1.email,
            accountUuid: l1.accountUuid,
            sourceLayer: "l2-cli",
          });
          recordGoodDocument(normalized, nowMs, l1.accountUuid);
          return normalized;
        }

        if (cliOutcome.kind === "rate_limited") {
          const cooldownMs =
            cliOutcome.retryAfterMs !== null && cliOutcome.retryAfterMs > 0
              ? cliOutcome.retryAfterMs
              : CLAUDE_REMOTE_COOLDOWN_MS;
          remoteNextAllowedMs = nowMs + cooldownMs;
          if (bestCached !== null) return bestCached;
          throw new UsageRateLimitedError(cliOutcome.message, cooldownMs);
        }

        if (cliOutcome.kind === "unsupported") {
          l2Disabled = true;
        }
      }
    }

    return runL3Http(
      context,
      {
        oauthAccount: l1.oauthAccount,
        plan: l1.plan,
        email: l1.email,
        accountUuid: l1.accountUuid,
      },
      nowMs,
      bestCached,
    );
  };
}

let defaultProbe: ((context: UsageProbeContext) => Promise<unknown>) | null = null;

export function probeClaudeUsage(
  context: UsageProbeContext,
  overrides?: Partial<ClaudeProbeAdapters>,
): Promise<unknown> {
  if (overrides !== undefined) {
    return createClaudeUsageProbe(overrides)(context);
  }
  defaultProbe ??= createClaudeUsageProbe();
  return defaultProbe(context);
}
