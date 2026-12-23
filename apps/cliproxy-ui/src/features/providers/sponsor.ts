import { isRecord } from '@/utils/helpers';
import { resolveSponsorBaseUrl } from './sponsorDefinitions';

const buildApiKeyFunUsageEndpoint = (baseUrl: string): string =>
  `${baseUrl.replace(/\/+$/, '')}/v1/usage`;

export const getApiKeyFunUsageEndpoints = (value: string | undefined | null): string[] => {
  const baseUrl = resolveSponsorBaseUrl('apikeyFun', value);
  const primary = buildApiKeyFunUsageEndpoint(baseUrl);
  const standard = buildApiKeyFunUsageEndpoint(resolveSponsorBaseUrl('apikeyFun', undefined));
  return primary === standard ? [primary] : [primary, standard];
};

export interface ApiKeyFunUsageSummary {
  isValid: boolean;
  status?: string;
  mode?: string;
  remaining: number | string | null;
  unit: string;
  limit: number | string | null;
  used: number | string | null;
}

const normalizeUsageAmount = (value: unknown): number | string | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  return null;
};

const normalizeString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const normalizeBoolean = (value: unknown, fallback: boolean): boolean => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'active'].includes(normalized)) return true;
    if (['false', '0', 'no', 'inactive', 'disabled'].includes(normalized)) return false;
  }
  return fallback;
};

export const normalizeApiKeyFunUsagePayload = (payload: unknown): ApiKeyFunUsageSummary | null => {
  if (!isRecord(payload)) return null;

  const quota = isRecord(payload.quota) ? payload.quota : {};
  const remaining = normalizeUsageAmount(payload.remaining ?? quota.remaining ?? payload.balance);
  const unit = normalizeString(payload.unit ?? quota.unit) ?? 'USD';
  const limit = normalizeUsageAmount(quota.limit);
  const used = normalizeUsageAmount(quota.used);
  const status = normalizeString(payload.status);
  const mode = normalizeString(payload.mode);
  const isValid = normalizeBoolean(payload.is_active ?? payload.isValid, true);

  if (remaining === null && limit === null && used === null && !status && !mode) {
    return null;
  }

  return {
    isValid,
    status,
    mode,
    remaining,
    unit,
    limit,
    used,
  };
};
