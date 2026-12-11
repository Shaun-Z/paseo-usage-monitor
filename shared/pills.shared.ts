import { formatUsageAmount } from "./amount.shared";
import type {
  UsageBalanceReading,
  UsageDisplay,
  UsagePillMatchRule,
  UsageProviderSnapshot,
  UsageQuotaReading,
  UsageReading,
  UsageWindow,
} from "./limits.shared";
import { pairQuotaRings } from "./quota-rings.shared";

/**
 * The composer rail is a glance, not a screen. Everything here answers one
 * question per provider — how much of one window is gone — and leaves the
 * card surfaces to answer the rest. The logic lives apart from the component
 * so the rules that decide which reading a pill tracks are testable without a
 * renderer.
 */

/** Pill ids are plugin-local and must match the host's `^[a-z][a-z0-9-]*$`. */
export const PILL_ID_PREFIX = "usage-";

export function composerPillId(providerId: string): string {
  return `${PILL_ID_PREFIX}${providerId}`;
}

/**
 * A provider is on the dashboard unless it says otherwise, so a config written
 * before the rail existed keeps every card it had.
 */
export function isDashboardVisible(display: UsageDisplay | undefined): boolean {
  return display?.dashboard !== false;
}

/**
 * Which agents a preset's pill belongs above, as `harness` or `harness:vendor`.
 *
 * A harness reports itself as the agent's provider and its models as
 * `vendor/model`, so one vendor is one entry here. The vendor namespaces are
 * per harness and do not agree with each other: the same Kimi subscription is
 * `kimi` under omp, `kimi-coding` under pi and `kimi-for-coding` under
 * opencode. Every entry below was read off a real catalog — omp's
 * `~/.omp/agent/models.db` and its binary, pi's bundled `models.generated.js`,
 * opencode's models.dev cache — rather than guessed from a vendor's name.
 *
 * A vendor whose usage no endpoint reports (cloud-billed accounts, header-only
 * rate limits, console-only plans) has no preset, so it appears nowhere here.
 * Presets that exist only as reading ids inside a probe (`gemini-5h`,
 * `premium`) name no provider and get no rules either.
 */
const SUGGESTED_MATCH_SPECS: Record<string, readonly string[]> = {
  claude: ["claude", "omp:anthropic", "pi:anthropic", "opencode:anthropic"],
  "claude-statusline": ["claude", "omp:anthropic", "pi:anthropic", "opencode:anthropic"],
  codex: [
    "codex",
    "omp:openai-codex",
    "omp:openai",
    "pi:openai-codex",
    "pi:openai",
    "opencode:openai",
  ],
  "github-copilot": [
    "copilot",
    "omp:github-copilot",
    "pi:github-copilot",
    "opencode:github-copilot",
  ],
  // Paseo's own Antigravity provider is the harness `antigravity`, and its CLI
  // sibling reports `antigravity-cli`; both serve the same quota this preset
  // reads, so matching has to name them as well as the vendor namespaces.
  antigravity: ["antigravity", "antigravity-cli", "omp:google-antigravity", "opencode:google-agy"],
  cursor: ["cursor", "omp:cursor"],
  grok: ["omp:grok"],
  xai: ["omp:xai", "pi:xai", "opencode:xai"],
  deepseek: ["omp:deepseek", "pi:deepseek", "opencode:deepseek"],
  "deepseek-rate": ["omp:deepseek", "pi:deepseek", "opencode:deepseek"],
  // No public agent catalog lists a MiMo vendor namespace yet. The plain
  // harness id keeps the pill opt-in and editable; a compatible harness can
  // match on its own provider or model instead.
  mimo: ["mimo"],
  kimi: ["omp:kimi", "pi:kimi-coding", "opencode:kimi-for-coding"],
  moonshot: ["omp:moonshot", "pi:moonshotai", "opencode:moonshotai"],
  "moonshot-cn": ["pi:moonshotai-cn", "opencode:moonshotai-cn"],
  minimax: [
    "omp:minimax",
    "omp:minimax-code",
    "pi:minimax",
    "opencode:minimax",
    "opencode:minimax-coding-plan",
  ],
  "minimax-cn": [
    "omp:minimax-cn",
    "omp:minimax-code-cn",
    "pi:minimax-cn",
    "opencode:minimax-cn",
    "opencode:minimax-cn-coding-plan",
  ],
  // `zai` is this catalogue's alias for the same Coding Plan preset.
  "zai-coding-plan": [
    "omp:zai",
    "omp:zai-coding-plan",
    "pi:zai",
    "opencode:zai",
    "opencode:zai-coding-plan",
  ],
  zai: ["omp:zai", "omp:zai-coding-plan", "pi:zai", "opencode:zai", "opencode:zai-coding-plan"],
  "zhipuai-coding-plan": [
    "omp:zhipuai-coding-plan",
    "opencode:zhipuai",
    "opencode:zhipuai-coding-plan",
  ],
  "opencode-go": ["omp:opencode-go", "pi:opencode-go", "opencode:opencode-go"],
  "opencode-zen": ["omp:opencode-zen", "pi:opencode", "opencode:opencode"],
  openrouter: ["omp:openrouter", "pi:openrouter", "opencode:openrouter"],
  "openrouter-credits": ["omp:openrouter", "pi:openrouter", "opencode:openrouter"],
  vercel: ["omp:vercel-ai-gateway", "pi:vercel-ai-gateway", "opencode:vercel"],
  siliconflow: ["omp:siliconflow", "opencode:siliconflow"],
  "siliconflow-cn": ["omp:siliconflow-cn", "opencode:siliconflow-cn"],
  stepfun: ["omp:stepfun", "opencode:stepfun"],
  "stepfun-ai": ["opencode:stepfun-ai"],
  novita: ["omp:novita", "opencode:novita-ai"],
  deepinfra: ["omp:deepinfra", "opencode:deepinfra"],
  chutes: ["omp:chutes", "opencode:chutes"],
  synthetic: ["omp:synthetic", "opencode:synthetic"],
  zenmux: ["omp:zenmux", "opencode:zenmux"],
  venice: ["omp:venice", "opencode:venice"],
  "nano-gpt": ["omp:nanogpt", "omp:nano-gpt", "opencode:nano-gpt"],
  poe: ["opencode:poe"],
};

/** Suggested mappings become explicit config only when the user selects matching. */
export function getDefaultPillMatchRules(presetOrProviderId: string): UsagePillMatchRule[] {
  const specs = SUGGESTED_MATCH_SPECS[presetOrProviderId.trim().toLowerCase()] ?? [];
  return specs.map((spec) => {
    const separator = spec.indexOf(":");
    if (separator < 0) return { harness: spec };
    return { harness: spec.slice(0, separator), provider: spec.slice(separator + 1) };
  });
}

/**
 * `|` splits a pattern into alternatives, tried in order; any one matching is
 * enough. Within an alternative `*` matches any run of characters and every
 * other regex-special character is literal, so a vendor id with a `.` or `+`
 * in it never needs escaping by the person typing the rule.
 */
function matchesGlobPattern(pattern: string, value: string): boolean {
  return pattern
    .split("|")
    .map((alternative) => alternative.trim())
    .filter((alternative) => alternative.length > 0)
    .some((alternative) => {
      if (!alternative.includes("*")) {
        return alternative === value;
      }
      const escaped = alternative.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`).test(value);
    });
}

/** The host calls the harness `provider`; the model's first segment names its vendor. */
export function matchesPillSelection(
  pill: UsageDisplay["pill"],
  selection: { provider: string | null; model: string | null },
): boolean {
  if (!pill?.enabled) {
    return false;
  }
  const rules = pill.matchRules ?? [];
  // A rule is a constraint the user wrote, and it wins over the manual mode.
  // "always" only means "no rules were configured": an older settings surface
  // kept the rules when the mode was switched back, which left a config that
  // looked matched but rendered the pill on every composer. Treating that pair
  // as matching is what the rules say, and the surface now clears them when
  // "Always show" is chosen so the two cannot disagree again.
  if (rules.length === 0) {
    return pill.visibility !== "matching";
  }
  const harness = selection.provider?.toLowerCase() ?? null;
  const qualifiedModel = selection.model?.toLowerCase() ?? null;
  const separator = qualifiedModel?.indexOf("/") ?? -1;
  const provider =
    qualifiedModel !== null && separator >= 0 ? qualifiedModel.slice(0, separator) : null;
  const model =
    qualifiedModel !== null && separator >= 0
      ? qualifiedModel.slice(separator + 1)
      : qualifiedModel;
  return rules.some((rule) => {
    if (rule.harness === undefined && rule.provider === undefined && rule.model === undefined) {
      return false;
    }
    if (rule.harness !== undefined) {
      if (harness === null || !matchesGlobPattern(rule.harness.toLowerCase(), harness)) {
        return false;
      }
    }
    if (rule.provider !== undefined) {
      if (provider === null || !matchesGlobPattern(rule.provider.toLowerCase(), provider)) {
        return false;
      }
    }
    if (rule.model !== undefined) {
      if (model === null || !matchesGlobPattern(rule.model.toLowerCase(), model)) {
        return false;
      }
    }
    return true;
  });
}

export interface ResolvedPillSettings {
  /** Ascending along the rail; null sorts after every number. */
  order: number | null;
  style: "ring" | "bar" | "none";
  value: "used" | "remaining";
  /** Reading mapping id the user pinned, or null to let the window rule decide. */
  reading: string | null;
  label: "provider" | "reading" | "none";
  readout: "percent" | "amount" | "none";
}

export type UsagePillReading = UsageQuotaReading | UsageBalanceReading;

/**
 * A pill inherits the card's own style and direction so a provider set to a
 * ring reads as a ring in both places, and only diverges where the user says
 * so. Returns null for a provider that has not opted onto the rail.
 */
export function resolvePillSettings(
  display: UsageDisplay | undefined,
): ResolvedPillSettings | null {
  const pill = display?.pill;
  if (!pill?.enabled) {
    return null;
  }
  return {
    order: pill.order ?? display?.order ?? null,
    style: pill.style ?? (display?.style === "ring" ? "ring" : "bar"),
    value: pill.value ?? display?.value ?? "used",
    reading: pill.reading ?? null,
    label: pill.label,
    readout: pill.readout,
  };
}

function isPillReading(reading: UsageReading): reading is UsagePillReading {
  return reading.kind === "quota" || reading.kind === "balance";
}

function windowDuration(reading: UsagePillReading): number | null {
  if (reading.kind !== "quota" || reading.window === null) {
    return null;
  }
  const { durationMs } = reading.window;
  return durationMs !== null && durationMs > 0 ? durationMs : null;
}

/**
 * Which of two readings a rail should show. Shorter windows win, because the
 * five-hour session runs out mid-task while the weekly allowance rarely does.
 * A vendor that publishes no window duration leaves nothing to compare — every
 * Antigravity pool bar arrives that way — so those fall back to whichever is
 * closest to running out, which is also what a collapsed card shows.
 */
function preferredReading(left: UsagePillReading, right: UsagePillReading): UsagePillReading {
  const leftMs = windowDuration(left);
  const rightMs = windowDuration(right);
  if (leftMs !== rightMs) {
    if (leftMs === null) return right;
    if (rightMs === null) return left;
    return leftMs <= rightMs ? left : right;
  }
  const leftPercent = readingPercentUsed(left) ?? -1;
  const rightPercent = readingPercentUsed(right) ?? -1;
  if (leftPercent !== rightPercent) {
    return rightPercent > leftPercent ? right : left;
  }
  if ((left.remaining ?? 0) <= 0 && (right.remaining ?? 0) > 0) {
    return right;
  }
  return left;
}

/**
 * The tokens of a model or vendor model name, lowercased: `gemini-4-argon-high`
 * and `Gemini 4 Argon` both become their words, so a version or thinking suffix
 * on the model does not stop it matching the vendor's shorter group name.
 */
function modelTokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token !== "");
}

/**
 * Whether a bucket belongs to the model the agent is using. A reading that
 * names no models is a shared pool and stays eligible; one that names models is
 * eligible when every one of a name's tokens appears in the model id, so
 * `Gemini Flash` matches `gemini-3.8-flash-high` and `Gemini 4 Argon` does not.
 */
function readingServesModel(reading: UsagePillReading, model: string): boolean {
  if (reading.kind !== "quota" || reading.models === undefined || reading.models === null) {
    return true;
  }
  const tokens = modelTokens(model);
  return reading.models.some((name) => {
    const nameTokens = modelTokens(name);
    return nameTokens.length > 0 && nameTokens.every((token) => tokens.includes(token));
  });
}

/**
 * A harness can name a model by an id that says little about the pool it
 * bills — Antigravity's `gemini-pro-orchestrator-g1-pro` runs on Argon, and its
 * catalog label says `Orchestrator (Argon)`. The label's full words or the
 * variant in its parentheses are the pool hint; a shared pool without models
 * stays eligible either way.
 */
function readingServesLabel(reading: UsagePillReading, label: string): boolean {
  if (reading.kind !== "quota" || reading.models === undefined || reading.models === null) {
    return true;
  }
  const labelTokens = modelTokens(label);
  const variant = /\(([^)]+)\)/.exec(label)?.[1] ?? null;
  const variantTokens = variant === null ? [] : modelTokens(variant);
  return reading.models.some((name) => {
    const nameTokens = modelTokens(name);
    if (nameTokens.length === 0) return false;
    if (nameTokens.every((token) => labelTokens.includes(token))) return true;
    return variantTokens.length > 0 && variantTokens.every((token) => nameTokens.includes(token));
  });
}

function antigravityPool(id: string): "gemini" | "3p" | null {
  if (id === "bucket-gemini-5h" || id === "bucket-gemini-weekly") return "gemini";
  if (id === "bucket-3p-5h" || id === "bucket-3p-weekly") return "3p";
  return null;
}

function preferredAntigravityPool(readings: readonly UsageReading[]): "gemini" | "3p" | null {
  const weekly = readings.find(
    (reading): reading is UsageQuotaReading =>
      reading.kind === "quota" && reading.id === "bucket-gemini-weekly",
  );
  if (weekly === undefined) return null;
  return (quotaPercentUsed(weekly) ?? 0) >= 100 ? "3p" : "gemini";
}

/**
 * Without a pinned id the pill tracks the reading that answers "how close am I
 * to running out". A reading whose vendor publishes no ceiling can state an
 * amount but never a percentage, so it cannot fill a gauge and is only ever a
 * last resort: Antigravity reports request and token counts with no allowance
 * beside them, and picking one of those left the rail with nothing to draw.
 * A provider with no quota at all falls back to its balance, which is what an
 * API-credit account has instead.
 *
 * A vendor that meters models separately — Antigravity sells Gemini, Claude/GPT
 * and Gemini 4 Argon out of three pools — must not let a tight pool for another
 * model hijack the rail. When the agent's model is known, readings that name
 * their models are filtered to the ones that serve it; a model the vendor does
 * not list keeps every candidate, because guessing would be worse than the old
 * "closest to running out" rule.
 */
export function selectPillReading(
  readings: readonly UsageReading[],
  preferredId: string | null,
  model: string | null = null,
  fallbackModel: string | null = null,
  modelLabel: string | null = null,
): UsagePillReading | null {
  const candidates = readings.filter(isPillReading);
  if (candidates.length === 0) {
    return null;
  }
  if (preferredId !== null) {
    const pinned = candidates.find((reading) => reading.id === preferredId);
    if (pinned !== undefined) {
      return pinned;
    }
  }
  const measured = candidates.filter((reading) => readingPercentUsed(reading) !== null);
  const pool = measured.length > 0 ? measured : candidates;
  const preferredPool = preferredAntigravityPool(candidates);
  // With a shared-pool default, only a named model match overrides it.
  const modelPool =
    preferredPool === null
      ? pool
      : pool.filter((reading) => reading.kind === "quota" && (reading.models?.length ?? 0) > 0);
  const scopedFor = (candidateModel: string) =>
    modelPool.filter((reading) => readingServesModel(reading, candidateModel));
  // The catalog's display name is the better hint when the id names the
  // orchestrator rather than the pool it bills: try it before the id, which
  // can otherwise match a different pool through a shared word like "pro".
  const labelScoped =
    modelLabel === null
      ? []
      : modelPool.filter((reading) => readingServesLabel(reading, modelLabel));
  const scoped = labelScoped.length > 0 ? labelScoped : model === null ? [] : scopedFor(model);
  if (scoped.length === 0 && preferredPool !== null) {
    const preferred = pool.filter((reading) => antigravityPool(reading.id) === preferredPool);
    if (preferred.length > 0) return preferred.reduce(preferredReading);
  }

  const fallback = scoped.length === 0 && fallbackModel !== null ? scopedFor(fallbackModel) : [];
  const chosen = scoped.length > 0 ? scoped : fallback.length > 0 ? fallback : pool;
  const best = chosen.reduce(preferredReading);
  const quotas = chosen.filter(
    (reading): reading is UsageQuotaReading =>
      reading.kind === "quota" && readingPercentUsed(reading) !== null,
  );
  // Every metered window spent: another 0% gauge says nothing a reader can act
  // on. A provider that also publishes a balance — Codex's credits, prepaid
  // overage — has the number that answers "what can I still spend".
  const allQuotasExhausted =
    quotas.length > 0 && quotas.every((reading) => (readingPercentUsed(reading) ?? 0) >= 100);
  if (allQuotasExhausted) {
    const balances = chosen.filter(
      (reading) =>
        reading.kind === "balance" &&
        (reading.remaining !== null || reading.percentRemaining !== null),
    );
    if (balances.length > 0) return balances.reduce(preferredReading);
  }
  return best;
}

export interface PillMetrics {
  /** The exact reading this came from, so a duplicate label cannot mislead a skip. */
  readingId: string;
  /** A balance is a different promise from a subscription window; the pill says which. */
  readingKind: "quota" | "balance";
  /** Mapping label, e.g. "Plan pool · Session". */
  readingLabel: string;
  /** Group-qualified name, e.g. "Gemini Models · Session". */
  readingName: string;
  /** 0-100 consumed. Drives the threshold tone even when the gauge draws headroom. */
  percentUsed: number | null;
  /** 0-100 the gauge draws, already in the configured direction. */
  percentFilled: number | null;
  /** The number beside the gauge, already in the configured direction. */
  readout: string | null;
  /** "Session", "Weekly", and the like. Null for a balance. */
  windowLabel: string | null;
  resetsAt: string | null;
}

function ratioPercent(part: number | null, whole: number | null): number | null {
  if (part === null || whole === null || whole <= 0) {
    return null;
  }
  return (part / whole) * 100;
}

function quotaPercentUsed(reading: UsageQuotaReading): number | null {
  if (reading.percent !== null) {
    return reading.percent;
  }
  const fromUsed = ratioPercent(reading.used, reading.limit);
  if (fromUsed !== null) {
    return fromUsed;
  }
  const fromRemaining = ratioPercent(reading.remaining, reading.limit);
  return fromRemaining === null ? null : 100 - fromRemaining;
}

function balancePercentUsed(reading: UsageBalanceReading): number | null {
  if (reading.percentRemaining !== null) {
    return 100 - reading.percentRemaining;
  }
  const fromRemaining = ratioPercent(reading.remaining, reading.total);
  return fromRemaining === null ? null : 100 - fromRemaining;
}

function readingPercentUsed(reading: UsagePillReading): number | null {
  return reading.kind === "quota" ? quotaPercentUsed(reading) : balancePercentUsed(reading);
}

/** One side of a reading as text: what it consumed, or what is left. */
function amountText(reading: UsagePillReading, settings: ResolvedPillSettings): string | null {
  if (reading.kind === "quota") {
    const amount = settings.value === "used" ? reading.used : reading.remaining;
    return amount === null ? null : formatUsageAmount(amount, reading.unit);
  }
  if (settings.value === "remaining") {
    return reading.remaining === null
      ? null
      : formatUsageAmount(reading.remaining, reading.unit, reading.currency);
  }
  if (reading.total === null || reading.remaining === null) {
    return null;
  }
  return formatUsageAmount(reading.total - reading.remaining, reading.unit, reading.currency);
}

/**
 * The number beside the gauge, in the direction the pill is configured to
 * read. A quota states its own used and remaining sides; a balance publishes
 * only what is left, so spend is the difference against its starting total.
 *
 * A percentage needs a ceiling, and plenty of vendors publish none — an
 * Antigravity request count arrives with no allowance beside it. Falling back
 * to the amount keeps a real number on the rail instead of a dash.
 */
function readoutText(
  reading: UsagePillReading,
  settings: ResolvedPillSettings,
  percentFilled: number | null,
): string | null {
  if (settings.readout === "none") {
    return null;
  }
  if (settings.readout === "percent" && percentFilled !== null) {
    return `${Math.round(percentFilled)}%`;
  }
  return amountText(reading, settings);
}

/**
 * The name a row needs when two groups publish the same window label. The
 * vendor's group is the pool ("Gemini Models", "Claude and GPT models"), so
 * prefixing it is what tells two "Session" rows apart.
 */
function pillReadingName(reading: UsagePillReading, windowLabel: string | null): string {
  if (reading.group === null) return reading.label;
  const base = windowLabel === null || windowLabel === "" ? reading.label : windowLabel;
  return `${reading.group} · ${base}`;
}

export function pillMetrics(
  reading: UsagePillReading,
  settings: ResolvedPillSettings,
): PillMetrics {
  const percentUsed = readingPercentUsed(reading);
  let percentFilled: number | null = null;
  if (percentUsed !== null) {
    percentFilled = settings.value === "used" ? percentUsed : 100 - percentUsed;
  }
  const window = reading.kind === "quota" ? reading.window : null;
  const windowLabel = window?.label ?? null;
  return {
    readingId: reading.id,
    readingKind: reading.kind,
    readingLabel: reading.label,
    readingName: pillReadingName(reading, windowLabel),
    percentUsed,
    percentFilled,
    readout: readoutText(reading, settings, percentFilled),
    windowLabel,
    resetsAt: window?.resetsAt ?? null,
  };
}

export interface PillRing {
  readingId: string;
  /** 0-100 consumed: drives the ring's tone whichever way it is drawn. */
  percentUsed: number;
  /** 0-100 the ring draws, in the configured direction. */
  percentFilled: number;
}

/** The two windows of one pool, drawn concentric like the dashboard's pair. */
export interface PillRingPair {
  /** The 5-hour window. */
  outer: PillRing;
  /** The weekly window. */
  inner: PillRing;
}

/**
 * A ring pill tracking a 5h or weekly window draws its sibling window too,
 * with the rule the dashboard pairs by, so the rail and the card agree. Null
 * when the pill is not a ring or the tracked reading has no unambiguous
 * partner (a model-scoped weekly, a balance, a lone window).
 */
export function pillRingPair(
  readings: readonly UsageReading[],
  trackedReadingId: string | null,
  settings: ResolvedPillSettings,
): PillRingPair | null {
  if (settings.style !== "ring" || trackedReadingId === null) return null;
  const pair = pairQuotaRings(readings).find(
    (entry) =>
      entry.kind === "pair" &&
      (entry.outer.id === trackedReadingId || entry.inner.id === trackedReadingId),
  );
  if (pair === undefined || pair.kind !== "pair") return null;
  const ring = (reading: UsageQuotaReading & { percent: number }): PillRing => ({
    readingId: reading.id,
    percentUsed: reading.percent,
    percentFilled: settings.value === "used" ? reading.percent : 100 - reading.percent,
  });
  return { outer: ring(pair.outer), inner: ring(pair.inner) };
}

/** One ring a ring-style provider puts on the rail: a 5h/weekly pair or a lone gauge. */
export interface PillRingCell {
  /** The reading the pill pins; for a pair, its 5h window. */
  readingId: string;
  /** Every reading the ring draws, so a pinned id can find its cell. */
  readingIds: readonly string[];
  /** The short pool name the pill shows in place of a number: "Gemini", "Credits". */
  name: string;
}

/**
 * A vendor's group names the pool ("Gemini Models", "Claude/GPT"); the
 * trailing "Models" says nothing a pill has room for.
 */
function shortPoolName(group: string): string {
  return group.replace(/\s+models?$/i, "").trim() || group;
}

/**
 * The rings a ring-style provider draws, one pill each, in reading order: an
 * unambiguous 5h/weekly pair is one ring, and every other reading with a
 * percentage to draw is its own. A reading with no ceiling has no ring and no
 * pill. A pinned reading keeps only the ring that holds it.
 *
 * A grouped ring is named by its pool; an ungrouped pair is the provider's
 * general allowance, "All"; an ungrouped lone gauge keeps its own label.
 */
export function pillRingCells(
  readings: readonly UsageReading[],
  settings: ResolvedPillSettings,
): PillRingCell[] {
  if (settings.style !== "ring") return [];
  const cells: PillRingCell[] = [];
  for (const entry of pairQuotaRings(readings)) {
    if (entry.kind === "pair") {
      const { outer, inner } = entry;
      const group = outer.group ?? inner.group;
      cells.push({
        readingId: outer.id,
        readingIds: [outer.id, inner.id],
        name: group === null ? "All" : shortPoolName(group),
      });
      continue;
    }
    const reading = entry.reading;
    if (!isPillReading(reading) || readingPercentUsed(reading) === null) continue;
    cells.push({
      readingId: reading.id,
      readingIds: [reading.id],
      name: reading.group === null ? reading.label : shortPoolName(reading.group),
    });
  }
  const pinned = settings.reading;
  if (pinned === null) return cells;
  const held = cells.filter((cell) => cell.readingIds.includes(pinned));
  return held.length > 0 ? held : cells;
}

/**
 * A paired pill's text states both rings, outer first, as the dashboard does:
 * "34%/79%". Only a percent readout changes; an amount names one reading and
 * stays the tracked one's.
 */
export function withPairedReadout(
  metrics: PillMetrics,
  pair: PillRingPair | null,
  settings: ResolvedPillSettings,
): PillMetrics {
  if (pair === null || settings.readout !== "percent") return metrics;
  const outer = Math.round(pair.outer.percentFilled);
  const inner = Math.round(pair.inner.percentFilled);
  return { ...metrics, readout: `${outer}%/${inner}%` };
}

export interface UsageWindowRow {
  id: string;
  /** "Weekly", "Weekly · Fable", "Credits". */
  name: string;
  readout: string;
  percentUsed: number | null;
  percentFilled: number | null;
  window: UsageWindow | null;
}

const QUOTA_ROW_SETTINGS: ResolvedPillSettings = {
  order: null,
  style: "bar",
  value: "used",
  reading: null,
  label: "none",
  readout: "percent",
};

const QUOTA_REMAINING_ROW_SETTINGS: ResolvedPillSettings = {
  ...QUOTA_ROW_SETTINGS,
  value: "remaining",
};

const BALANCE_ROW_SETTINGS: ResolvedPillSettings = {
  ...QUOTA_ROW_SETTINGS,
  value: "remaining",
  readout: "amount",
};

/**
 * The windows a card lists beneath its headline, one row each, skipping the
 * one the headline already states. A quota follows the configured value
 * direction (`used` or `remaining`); a balance always reads as what is left,
 * because "75% used" of a credit account buries the number that matters.
 *
 * A row is named from its reading, not from its window. Claude scopes a second
 * weekly allowance to one model and calls both windows "Weekly", so naming by
 * window printed "Weekly" twice and hid which was which.
 */
export function usageWindowRows(
  readings: readonly UsageReading[],
  skipReadingId: string | null,
  value: ResolvedPillSettings["value"] = "used",
): UsageWindowRow[] {
  const rows: UsageWindowRow[] = [];
  for (const reading of readings) {
    if (reading.id === skipReadingId || !isPillReading(reading)) {
      continue;
    }
    const settings =
      reading.kind === "balance"
        ? BALANCE_ROW_SETTINGS
        : value === "remaining"
          ? QUOTA_REMAINING_ROW_SETTINGS
          : QUOTA_ROW_SETTINGS;
    const metrics = pillMetrics(reading, settings);
    if (metrics.readout === null) {
      continue;
    }
    const suffix =
      reading.kind === "balance"
        ? " left"
        : metrics.percentUsed === null
          ? ""
          : value === "remaining"
            ? " left"
            : " used";
    rows.push({
      id: reading.id,
      name:
        metrics.readingName.trim() === ""
          ? (metrics.windowLabel ?? reading.id)
          : metrics.readingName,
      readout: `${metrics.readout}${suffix}`,
      percentUsed: metrics.percentUsed,
      percentFilled: metrics.percentFilled,
      window: reading.kind === "quota" ? reading.window : null,
    });
  }
  const preferredPool = preferredAntigravityPool(readings);
  if (preferredPool === null) return rows;

  // Reorder the two shared pools within their existing slots.
  const poolRows = rows.filter((row) => antigravityPool(row.id) !== null);
  poolRows.sort(
    (left, right) =>
      Number(antigravityPool(right.id) === preferredPool) -
      Number(antigravityPool(left.id) === preferredPool),
  );
  return rows.map((row) => (antigravityPool(row.id) === null ? row : (poolRows.shift() ?? row)));
}

export interface ComposerPillEntry {
  providerId: string;
  providerLabel: string;
  settings: ResolvedPillSettings;
  pill: UsageDisplay["pill"];
}

/**
 * A provider that opted in keeps its slot even while its last fetch failed: a
 * quota you asked to watch must not vanish at the moment it stops reporting.
 * A provider switched off entirely has nothing to say and is dropped.
 */
export function selectComposerPills(
  providers: readonly UsageProviderSnapshot[],
): ComposerPillEntry[] {
  const entries: ComposerPillEntry[] = [];
  for (const provider of providers) {
    if (provider.status === "disabled") {
      continue;
    }
    const settings = resolvePillSettings(provider.display);
    if (settings === null) {
      continue;
    }
    entries.push({
      providerId: provider.providerId,
      providerLabel: provider.label,
      settings,
      pill: provider.display.pill,
    });
  }
  return entries.sort(comparePillEntries);
}

function comparePillEntries(left: ComposerPillEntry, right: ComposerPillEntry): number {
  const leftOrder = left.settings.order;
  const rightOrder = right.settings.order;
  if (leftOrder !== rightOrder) {
    if (leftOrder === null) {
      return 1;
    }
    if (rightOrder === null) {
      return -1;
    }
    return leftOrder - rightOrder;
  }
  return left.providerId.localeCompare(right.providerId);
}
