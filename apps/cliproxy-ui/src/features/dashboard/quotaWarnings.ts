import type { QuotaStatsPool } from '@/services/api/quotaStats';

export interface QuotaWarning {
  provider: string;
  /** null when the pool is already empty. */
  emptyAt: number | null;
  resetAt: number | null;
}

/**
 * Pools that are empty, or will be before all their accounts have reset once.
 * Later forecasts only repeat the current rate, so they are not worth an alert.
 */
export function quotaWarnings(pools: QuotaStatsPool[], now: number): QuotaWarning[] {
  return pools.flatMap(
    ({ provider, capacity, remaining, accounts, projection }): QuotaWarning[] => {
      if (capacity <= 0) return [];
      const resets = accounts
        .map((account) => account.resetAt)
        .filter((at): at is number => at !== null && at > now)
        .sort((a, b) => a - b);
      if (remaining <= 0) return [{ provider, emptyAt: null, resetAt: resets[0] ?? null }];

      const { available, emptyAt, refills } = projection;
      if (!available || emptyAt === null || emptyAt <= now) return [];
      const resetAt = refills.find((refill) => refill.at >= emptyAt)?.at ?? null;
      if (emptyAt >= (resets[resets.length - 1] ?? 0) || resetAt === emptyAt) return [];
      return [{ provider, emptyAt, resetAt }];
    }
  );
}
