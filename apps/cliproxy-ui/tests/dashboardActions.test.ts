import { afterEach, describe, expect, test } from 'bun:test';
import { loginProviderFor } from '../src/features/authFiles/oauthProvider';
import { quotaWarnings } from '../src/features/dashboard/quotaWarnings';
import { apiClient } from '../src/services/api/client';
import { quotaStatsApi, type QuotaStatsPool } from '../src/services/api/quotaStats';

const HOUR = 3_600_000;
const now = 1_800_000_000_000;

const pool = (
  resets: (number | null)[],
  projection: Partial<QuotaStatsPool['projection']> = {},
  overrides: Partial<QuotaStatsPool> = {}
): QuotaStatsPool => ({
  provider: 'codex',
  accountCount: resets.length,
  capacity: resets.length * 100,
  remaining: 40,
  burn: 5,
  drain: 5,
  points: [],
  accounts: resets.map((resetAt, index) => ({
    provider: 'codex',
    account: String(index),
    name: `codex:${index}`,
    at: now,
    remaining: 40,
    resetAt,
    window: '7d',
    periodHours: 168,
    burn: 5,
  })),
  projection: {
    available: true,
    points: [],
    refills: [],
    emptyAt: null,
    emptyAccounts: [],
    ...projection,
  },
  ...overrides,
});

describe('quotaWarnings', () => {
  const at = (hours: number) => now + hours * HOUR;
  const refill = (hours: number) => ({ at: at(hours), value: 100 });

  test('warns when the pool empties before its reset', () => {
    expect(
      quotaWarnings([pool([at(20)], { emptyAt: at(8), refills: [refill(20)] })], now)
    ).toEqual([{ provider: 'codex', emptyAt: at(8), resetAt: at(20) }]);
  });

  test('warns about an outage between two accounts resetting', () => {
    const refills = [refill(2), refill(50)];
    expect(quotaWarnings([pool([at(50), at(2)], { emptyAt: at(20), refills })], now)).toEqual([
      { provider: 'codex', emptyAt: at(20), resetAt: at(50) },
    ]);
  });

  test('stays quiet when the pool lasts, refills in time or cannot be forecast', () => {
    const quiet = [
      pool([at(20)]),
      pool([at(20)], { emptyAt: at(20), refills: [refill(20)] }),
      pool([at(20)], { emptyAt: at(100), refills: [refill(20), refill(188)] }),
      pool([at(20)], { available: false, emptyAt: at(8) }),
      pool([at(20)], {}, { capacity: 0, remaining: 0 }),
    ];
    expect(quotaWarnings(quiet, now)).toEqual([]);
  });

  test('reports an empty pool without a forecast', () => {
    const empty = { remaining: 0 };
    expect(
      quotaWarnings(
        [pool([at(30), at(9)], { available: false }, empty), pool([null], {}, empty)],
        now
      )
    ).toEqual([
      { provider: 'codex', emptyAt: null, resetAt: at(9) },
      { provider: 'codex', emptyAt: null, resetAt: null },
    ]);
  });
});

describe('loginProviderFor', () => {
  test('maps an account to the login that replaces it', () => {
    expect(loginProviderFor({ name: 'a', type: 'claude' })).toBe('anthropic');
    expect(loginProviderFor({ name: 'a', type: 'kimi_ai' })).toBe('kimi-ai');
    expect(loginProviderFor({ name: 'a', provider: 'grok' })).toBe('xai');
  });

  test('offers no login for API keys, runtime accounts or unknown providers', () => {
    expect(loginProviderFor({ name: 'a', type: 'codex', account_type: 'api_key' })).toBeNull();
    expect(loginProviderFor({ name: 'a', type: 'codex', runtimeOnly: true })).toBeNull();
    expect(loginProviderFor({ name: 'a', type: 'vertex' })).toBeNull();
  });
});

describe('quota history replies without data', () => {
  const originalGet = apiClient.get;
  afterEach(() => {
    apiClient.get = originalGet;
  });
  const query = { from: 0, to: now, rateHours: 3, usageMultiplier: 1 } as const;

  test.each([{}, { pools: [] }, { history: {} }, ''])('rejects %p', async (reply) => {
    apiClient.get = (async () => reply) as typeof apiClient.get;
    await expect(quotaStatsApi.read(query)).rejects.toThrow('Unexpected quota history reply');
  });
});
