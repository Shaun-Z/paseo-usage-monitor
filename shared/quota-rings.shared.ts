import type { UsageQuotaReading, UsageReading } from "./limits.shared";

type RingQuota = UsageQuotaReading & { percent: number };

export interface QuotaRingPair {
  kind: "pair";
  outer: RingQuota;
  inner: RingQuota;
}

type RingReading = QuotaRingPair | { kind: "single"; reading: UsageReading };

function hasRingValue(reading: UsageReading): reading is RingQuota {
  return reading.kind === "quota" && reading.percent !== null;
}

function windowKind(reading: UsageQuotaReading): "5h" | "weekly" | null {
  const window = reading.window;
  if (!window) return null;
  // An explicit duration wins over a vendor's generic "Session" label.
  if (window.durationMs !== null) {
    if (window.durationMs === 18_000_000) return "5h";
    if (window.durationMs === 604_800_000) return "weekly";
    return null;
  }
  if (/^(session|5\s*h|5[- ]hours?|five[- ]hours?)$/i.test(window.label.trim())) return "5h";
  if (/^(weekly|week|7[- ]days?|seven[- ]days?)$/i.test(window.label.trim())) return "weekly";
  return null;
}

function poolKey(reading: UsageQuotaReading): string {
  const label = reading.label
    .toLowerCase()
    .replace(
      /\b(5\s*h|5[- ]hours?|five[- ]hours?|7[- ]days?|seven[- ]days?|weekly|week|session)\b/g,
      "",
    )
    .replace(/^[\s·:()-]+|[\s·:()-]+$/g, "")
    .trim()
    .replace(/^(limit|quota)$/, "");
  return JSON.stringify([reading.group, reading.unit, label, [...(reading.models ?? [])].sort()]);
}

/** Pair only unambiguous windows of the same pool; keep every other reading intact. */
export function pairQuotaRings(readings: readonly UsageReading[]): RingReading[] {
  const pools = new Map<string, { short: RingQuota[]; weekly: RingQuota[] }>();
  for (const reading of readings) {
    if (!hasRingValue(reading)) continue;
    const kind = windowKind(reading);
    if (kind === null) continue;
    const key = poolKey(reading);
    const pool = pools.get(key) ?? { short: [], weekly: [] };
    (kind === "5h" ? pool.short : pool.weekly).push(reading);
    pools.set(key, pool);
  }
  const pairs = new Map<UsageReading, QuotaRingPair>();
  for (const pool of pools.values()) {
    if (pool.short.length !== 1 || pool.weekly.length !== 1) continue;
    const outer = pool.short[0];
    const inner = pool.weekly[0];
    if (!outer || !inner) continue;
    const pair: QuotaRingPair = { kind: "pair", outer, inner };
    pairs.set(outer, pair);
    pairs.set(inner, pair);
  }
  const emitted = new Set<QuotaRingPair>();
  return readings.flatMap((reading): RingReading[] => {
    const pair = pairs.get(reading);
    if (!pair) return [{ kind: "single", reading }];
    if (emitted.has(pair)) return [];
    emitted.add(pair);
    return [pair];
  });
}
