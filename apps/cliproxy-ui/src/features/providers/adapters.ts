import type { GeminiKeyConfig, OpenAIProviderConfig, ProviderKeyConfig } from '@/types';
import { hasDisableAllModelsRule, stripDisableAllModelsRule } from '@/components/providers/utils';
import { maskApiKey } from '@/utils/format';
import { getSponsorProtocolUrls, getSponsorProviderDefinition } from './sponsorDefinitions';
import type {
  ProviderBrand,
  ProviderResource,
  ProviderResourceSelector,
  SponsorProviderBrand,
  SponsorProviderRaw,
} from './types';

const countHeaders = (headers?: Record<string, string>): number =>
  headers ? Object.keys(headers).length : 0;

const collectModelNames = (models?: Array<{ name?: string }>): string[] => {
  const seen = new Set<string>();
  (models ?? []).forEach((model) => {
    const name = (model?.name ?? '').trim();
    if (name) seen.add(name);
  });
  return Array.from(seen);
};

const normalizePriority = (priority?: number): number =>
  typeof priority === 'number' && Number.isFinite(priority) ? priority : 0;

const buildId = (brand: ProviderBrand, index: number, fragment: string) =>
  `${brand}:${index}:${fragment || 'item'}`;

const truncateForId = (value: string | undefined | null): string => {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 12) return trimmed;
  return trimmed.slice(0, 8);
};

export function providerKeyToResource(
  brand: 'gemini' | 'interactions' | 'codex' | 'meta' | 'xai' | 'claude' | 'vertex',
  config: GeminiKeyConfig | ProviderKeyConfig,
  index: number
): ProviderResource {
  const apiKey = config.apiKey ?? '';
  const disabled = hasDisableAllModelsRule(config.excludedModels);
  const flags: ProviderResource['flags'] = {};
  if (brand === 'codex' || brand === 'xai') {
    flags.websockets = (config as ProviderKeyConfig).websockets === true;
  }
  if (brand === 'claude') {
    const claudeConfig = config as ProviderKeyConfig;
    flags.cloakEnabled = Boolean(claudeConfig.cloak?.mode?.trim());
    flags.claudeCodeCliProfile = claudeConfig.fingerprintProfile === 'claude-code-cli';
  }

  const selector: ProviderResourceSelector = {
    brand,
    apiKey,
    baseUrl: config.baseUrl,
    index,
  } as ProviderResourceSelector;

  return {
    id: buildId(brand, index, truncateForId(apiKey)),
    brand,
    originalIndex: index,
    name: typeof config.source?.group.name === 'string' ? config.source.group.name : null,
    identifier: maskApiKey(apiKey) || `#${index + 1}`,
    apiKeyPreview: apiKey ? maskApiKey(apiKey) : null,
    apiKey: apiKey || null,
    authIndex: config.authIndex ?? null,
    baseUrl: config.baseUrl ?? null,
    proxyUrl: config.proxyUrl ?? null,
    prefix: config.prefix ?? null,
    modelCount: config.models?.length ?? 0,
    models: collectModelNames(config.models),
    priority: normalizePriority(config.priority),
    headerCount: countHeaders(config.headers),
    excludedModelCount: stripDisableAllModelsRule(config.excludedModels).length,
    apiKeyEntryCount: 0,
    disabled,
    flags,
    selector,
    raw: config,
  };
}

export function openaiToResource(config: OpenAIProviderConfig, index: number): ProviderResource {
  const sourceIndex = config.sourceIndex ?? index;
  const name = (config.name ?? '').trim();
  const firstEntry = config.apiKeyEntries?.[0];
  const previewApiKey = firstEntry?.apiKey ? maskApiKey(firstEntry.apiKey) : null;
  return {
    id: buildId('openaiCompatibility', sourceIndex, truncateForId(name) || `#${sourceIndex}`),
    brand: 'openaiCompatibility',
    originalIndex: sourceIndex,
    name: name || null,
    identifier: name || `#${sourceIndex + 1}`,
    apiKeyPreview: previewApiKey,
    apiKey: null,
    authIndex: config.authIndex ?? null,
    baseUrl: config.baseUrl ?? null,
    proxyUrl: null,
    prefix: config.prefix ?? null,
    modelCount: config.models?.length ?? 0,
    models: collectModelNames(config.models),
    priority: normalizePriority(config.priority),
    headerCount: countHeaders(config.headers),
    excludedModelCount: 0,
    apiKeyEntryCount: config.apiKeyEntries?.length ?? 0,
    disabled: config.disabled === true,
    flags: {},
    selector: { brand: 'openaiCompatibility', name, index: sourceIndex },
    raw: config,
  };
}

export function sponsorToResource(
  brand: SponsorProviderBrand,
  raw: SponsorProviderRaw
): ProviderResource | null {
  const { displayName, protocolLabels } = getSponsorProviderDefinition(brand);
  // In this order, the first config that has a value supplies the summary's fields.
  const openai = raw.openai.map((item) => item.config);
  const keys = [...raw.codex, ...raw.claude, ...raw.gemini].map((item) => item.config);
  const all = [...openai, ...keys];
  if (all.length === 0) return null;

  const openaiEntries = openai.flatMap((config) => config.apiKeyEntries ?? []);
  const firstOpenAIEntry = openaiEntries.find((entry) => entry.apiKey?.trim());
  const apiKey =
    firstOpenAIEntry?.apiKey ?? keys.find((config) => config.apiKey?.trim())?.apiKey ?? '';
  const models = [...new Set(all.flatMap((config) => collectModelNames(config.models)))];
  const urls = getSponsorProtocolUrls(brand, all.find((config) => config.baseUrl != null)?.baseUrl);

  return {
    id: buildId(brand, 0, 'sponsor'),
    brand,
    originalIndex: 0,
    name: displayName,
    identifier: displayName,
    apiKeyPreview: apiKey ? maskApiKey(apiKey) : null,
    apiKey: apiKey || null,
    authIndex: null,
    baseUrl: [urls.openai, urls.claude, urls.gemini].filter(Boolean).join(' / '),
    proxyUrl:
      firstOpenAIEntry?.proxyUrl ?? keys.find((config) => config.proxyUrl)?.proxyUrl ?? null,
    prefix:
      [raw.openai, raw.codex, raw.claude, raw.gemini]
        .map((items) => items[0]?.config.prefix)
        .find((prefix) => prefix != null) ?? null,
    modelCount: models.length,
    models,
    priority: Math.max(0, ...all.map((config) => normalizePriority(config.priority))),
    headerCount: all.reduce((count, config) => count + countHeaders(config.headers), 0),
    excludedModelCount: keys.reduce(
      (count, config) => count + stripDisableAllModelsRule(config.excludedModels).length,
      0
    ),
    apiKeyEntryCount: openaiEntries.length + keys.length,
    disabled:
      openai.every((config) => config.disabled === true) &&
      keys.every((config) => hasDisableAllModelsRule(config.excludedModels)),
    flags: { protocols: [...protocolLabels] },
    selector: {
      brand,
      openaiIndices: raw.openai.map((item) => item.index),
      claudeIndices: raw.claude.map((item) => item.index),
      codexIndices: raw.codex.map((item) => item.index),
      geminiIndices: raw.gemini.map((item) => item.index),
    } as ProviderResourceSelector,
    raw,
  };
}
