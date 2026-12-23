import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { providersApi } from '@/services/api';
import { getErrorMessage } from '@/utils/helpers';
import { useAuthStore, useConfigStore } from '@/stores';
import {
  stripDisableAllModelsRule,
  withDisableAllModelsRule,
  withoutDisableAllModelsRule,
} from '@/components/providers/utils';
import type {
  Config,
  GeminiKeyConfig,
  ModelAlias,
  OpenAIProviderConfig,
  ProviderKeyConfig,
} from '@/types';
import { openaiToResource, providerKeyToResource, sponsorToResource } from './adapters';
import { PROVIDER_BRAND_ORDER, PROVIDER_DESCRIPTORS } from './descriptors';
import { buildRuntimePolicy } from './runtimePolicy';
import { buildModelOptions } from './modelOptions';
import { pickProviderBehavior } from './providerBehavior';
import type {
  ProviderBrand,
  ProviderEntryFormInput,
  ProviderGroup,
  ProviderResource,
  ProviderResourceSelector,
  ProviderSnapshot,
  SponsorKeyEntryInput,
  SponsorProtocol,
  SponsorProviderBrand,
  SponsorProviderRaw,
} from './types';
import {
  buildSponsorRaw,
  getSponsorProtocolUrls,
  getSponsorProviderDefinition,
  isMultiProtocolSponsorBrand,
  isSponsorConfig,
} from './sponsorDefinitions';
import { runSponsorMutationWithRecovery } from './sponsorMutationRecovery';

export interface UseProviderWorkbenchResult {
  connected: boolean;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  errorMessage: string | null;
  snapshot: ProviderSnapshot | null;
  refetch: () => Promise<void>;

  createProvider: (brand: ProviderBrand, input: ProviderEntryFormInput) => Promise<void>;
  updateProvider: (resource: ProviderResource, input: ProviderEntryFormInput) => Promise<void>;
  deleteProvider: (resource: ProviderResource) => Promise<void>;
  toggleDisabled: (resource: ProviderResource, disabled: boolean) => Promise<void>;
  mutating: boolean;
  refreshSnapshot: () => void;
}

/* -------------------------------------------------------------------------- */
/* form -> backend config 转换                                                 */
/* -------------------------------------------------------------------------- */

type KeyConfig = ProviderKeyConfig | GeminiKeyConfig;

/** Brands configured as one key per row; each is also the backend's family name. */
const KEY_BRANDS = {
  gemini: ['geminiApiKeys', 'gemini-api-key'],
  interactions: ['interactionsApiKeys', 'interactions-api-key'],
  codex: ['codexApiKeys', 'codex-api-key'],
  meta: ['metaApiKeys', 'meta-api-key'],
  xai: ['xaiApiKeys', 'xai-api-key'],
  claude: ['claudeApiKeys', 'claude-api-key'],
  vertex: ['vertexApiKeys', 'vertex-api-key'],
} as const;
type KeyBrand = keyof typeof KEY_BRANDS;
type KeySelector = Extract<ProviderResourceSelector, { brand: KeyBrand }>;
const isKeyBrand = (brand: ProviderBrand): brand is KeyBrand => brand in KEY_BRANDS;
const isKeySelector = (selector: ProviderResourceSelector): selector is KeySelector =>
  isKeyBrand(selector.brand);

const withDisabled = <T extends KeyConfig>(config: T, disabled: boolean): T => ({
  ...config,
  excludedModels: disabled
    ? withDisableAllModelsRule(config.excludedModels)
    : withoutDisableAllModelsRule(config.excludedModels),
});

const parseTextList = (text: string): string[] =>
  text
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

const headersFromEntries = (
  entries: Array<{ key: string; value: string }>
): Record<string, string> => {
  const out: Record<string, string> = {};
  entries.forEach((entry) => {
    const key = entry.key.trim();
    if (!key) return;
    out[key] = entry.value;
  });
  return out;
};

/**
 * `'*'` 是「该 provider 已停用」的编码，其唯一所有者是 `form.disabled`：
 * 载入时 `stripDisableAllModelsRule` 把它剥进该 flag，保存时仅凭该 flag 重新追加。
 * 因此这里必须过滤掉用户在文本里手打的 `'*'`——排除模型的编辑面永远不该能开关停用。
 * 导出仅为让 tests/providerExcludedModelsDisableRule.test.ts 钉住这个不变量。
 */
export const buildExcludedModels = (
  textValue: string,
  disabled: boolean,
  brand: ProviderBrand
): string[] | undefined => {
  const list = parseTextList(textValue);
  const filtered = list.filter((v) => v !== '*');
  if (brand === 'openaiCompatibility') {
    return filtered.length ? filtered : undefined;
  }
  if (disabled) {
    return withDisableAllModelsRule(filtered);
  }
  return filtered.length ? filtered : undefined;
};

const buildModelAliases = (
  models: ProviderEntryFormInput['models'] | undefined,
  includeImage = false
): ModelAlias[] =>
  (models ?? [])
    .map((m) => {
      const entry: ModelAlias = {
        sourceIndex: m.sourceIndex ?? null,
        name: m.name.trim(),
        alias: m.alias?.trim() || undefined,
        priority: m.priority,
        testModel: m.testModel,
        ...buildModelOptions(m),
      };
      if (includeImage) {
        entry.image = m.image === true;
      }
      return entry;
    })
    .filter((m) => m.name);

const buildProviderKeyConfig = (
  brand: KeyBrand,
  input: ProviderEntryFormInput,
  existing?: KeyConfig | null
): KeyConfig => {
  const headers = headersFromEntries(input.headers);
  const models = buildModelAliases(input.models);
  const excluded = buildExcludedModels(input.excludedModelsText, input.disabled, brand);
  const apiKeyChanged = input.apiKey.trim().length > 0;
  const next: ProviderKeyConfig = {
    source: existing?.source,
    apiKey: apiKeyChanged ? input.apiKey.trim() : (existing?.apiKey ?? ''),
    priority: input.priority,
    weight: input.weight,
    prefix: input.prefix.trim() || undefined,
    baseUrl: input.baseUrl.trim() || undefined,
    proxyUrl: input.proxyUrl.trim() || undefined,
    models: models.length ? models : undefined,
    headers: Object.keys(headers).length ? headers : undefined,
    excludedModels: excluded,
    disableCooling: input.disableCooling,
    ...(input.runtimePolicy
      ? buildRuntimePolicy(
          input.runtimePolicy,
          PROVIDER_DESCRIPTORS[brand].supportsRequestScopedErrors
        )
      : {}),
    authIndex: existing?.authIndex,
    ...pickProviderBehavior(input, brand),
  };
  if ((brand === 'codex' || brand === 'xai') && input.websockets !== undefined) {
    next.websockets = input.websockets;
  }
  if (brand === 'claude' && input.cloak) {
    next.cloak = {
      mode: input.cloak.mode.trim() || undefined,
      strictMode: input.cloak.strictMode,
      sensitiveWords: parseTextList(input.cloak.sensitiveWordsText),
      cacheUserId: input.cloak.cacheUserId === true,
    };
  }
  if (brand === 'claude') {
    next.fingerprintProfile = input.fingerprintProfile?.trim() || undefined;
  }
  return next;
};

const buildOpenAIConfig = (
  input: ProviderEntryFormInput,
  existing?: OpenAIProviderConfig | null
): OpenAIProviderConfig => {
  const headers = headersFromEntries(input.headers);
  const models = buildModelAliases(input.models, true);
  const apiKeyEntries =
    input.apiKeyEntries
      ?.map((entry, index) => {
        const fallbackApiKey =
          entry.existingApiKey?.trim() || existing?.apiKeyEntries?.[index]?.apiKey?.trim() || '';
        return {
          apiKey: entry.apiKey.trim() || fallbackApiKey,
          sourceIndex: entry.sourceIndex,
          proxyUrl: entry.proxyUrl.trim() || undefined,
          weight: entry.weight,
          authIndex: entry.authIndex?.trim() || undefined,
        };
      })
      .filter((entry) => entry.apiKey) ?? [];

  return {
    ...(existing ?? {}),
    name: input.name.trim(),
    baseUrl: input.baseUrl.trim(),
    prefix: input.prefix.trim() || undefined,
    apiKeyEntries,
    disabled: input.disabled,
    ...pickProviderBehavior(input, 'openaiCompatibility'),
    disableCooling: input.disableCooling,
    ...(input.runtimePolicy ? buildRuntimePolicy(input.runtimePolicy) : {}),
    headers: Object.keys(headers).length ? headers : undefined,
    models: models.length ? models : undefined,
    priority: input.priority,
    testModel: input.testModel?.trim() || undefined,
  };
};

const sponsorEntryApiKey = (entry: SponsorKeyEntryInput): string =>
  entry.apiKey.trim() || entry.existingApiKey?.trim() || '';

const buildSponsorOpenAIConfig = (
  entry: SponsorKeyEntryInput,
  brand: SponsorProviderBrand,
  existing?: OpenAIProviderConfig
): OpenAIProviderConfig => {
  const models = buildModelAliases(entry.models, true);
  const apiKey = sponsorEntryApiKey(entry);
  const firstExistingEntry = existing?.apiKeyEntries?.[0];
  const apiKeyEntries = apiKey
    ? [
        {
          ...(firstExistingEntry ?? {}),
          apiKey,
          proxyUrl: entry.proxyUrl.trim() || undefined,
          weight: entry.weight,
        },
      ]
    : [];

  return {
    ...(existing ?? {}),
    name: brand,
    baseUrl: getSponsorProtocolUrls(brand, entry.baseUrl).openai,
    ...pickProviderBehavior(entry, 'openaiCompatibility'),
    prefix: entry.prefix.trim() || undefined,
    disabled: entry.disabled,
    disableCooling: entry.disableCooling,
    ...(entry.runtimePolicy ? buildRuntimePolicy(entry.runtimePolicy) : {}),
    priority: entry.priority,
    apiKeyEntries,
    models: models.length ? models : undefined,
  };
};

const buildSponsorKeyConfig = (
  entry: SponsorKeyEntryInput,
  protocol: 'claude' | 'codex' | 'gemini',
  brand: SponsorProviderBrand,
  existing?: KeyConfig
): KeyConfig => {
  const models = buildModelAliases(entry.models);
  return {
    ...(existing ?? {}),
    apiKey: sponsorEntryApiKey(entry),
    baseUrl: getSponsorProtocolUrls(brand, entry.baseUrl)[protocol],
    ...pickProviderBehavior(entry, protocol),
    proxyUrl: entry.proxyUrl.trim() || undefined,
    prefix: entry.prefix.trim() || undefined,
    priority: entry.priority,
    weight: entry.weight,
    disableCooling: entry.disableCooling,
    ...(entry.runtimePolicy ? buildRuntimePolicy(entry.runtimePolicy) : {}),
    excludedModels: entry.disabled
      ? withDisableAllModelsRule(stripDisableAllModelsRule(existing?.excludedModels))
      : withoutDisableAllModelsRule(existing?.excludedModels),
    models: models.length ? models : undefined,
  };
};

const SPONSOR_KEY_PROTOCOLS = ['gemini', 'codex', 'claude'] as const;

const saveSponsor = async (
  brand: SponsorProviderBrand,
  raw: SponsorProviderRaw,
  input: ProviderEntryFormInput
) => {
  const entryFor = (protocol: SponsorProtocol) =>
    input.sponsorKeyEntries?.find(
      (entry) => sponsorEntryApiKey(entry) && entry.protocol === protocol
    );
  for (const protocol of SPONSOR_KEY_PROTOCOLS) {
    if (!getSponsorProviderDefinition(brand).protocols.includes(protocol)) continue;
    const entry = entryFor(protocol);
    const current = raw[protocol][0]?.config;
    if (!entry) await deleteSponsorKeys(raw, protocol);
    else {
      const next = buildSponsorKeyConfig(entry, protocol, brand, current);
      if (current) await providersApi.updateKey(protocol, current.apiKey, current.baseUrl, next);
      else await providersApi.createKey(protocol, next);
    }
  }

  const entry = entryFor('openai');
  const current = raw.openai[0];
  if (entry) {
    const next = buildSponsorOpenAIConfig(entry, brand, current?.config);
    if (current) await providersApi.updateOpenAIProvider(next);
    else await providersApi.createOpenAIProvider(next);
  } else if (current) {
    await providersApi.deleteOpenAIProvider(current.config.source);
  }
};

const deleteSponsorKeys = async (
  raw: SponsorProviderRaw,
  protocol: (typeof SPONSOR_KEY_PROTOCOLS)[number]
) => {
  for (const { config } of raw[protocol]) {
    await providersApi.deleteKey(protocol, config.apiKey, config.baseUrl, config.source);
  }
};

const deleteSponsor = async (raw: SponsorProviderRaw) => {
  for (const protocol of SPONSOR_KEY_PROTOCOLS) await deleteSponsorKeys(raw, protocol);
  for (const { config } of [...raw.openai].sort((left, right) => right.index - left.index)) {
    await providersApi.deleteOpenAIProvider(config.source);
  }
};

const toggleSponsor = async (raw: SponsorProviderRaw, disabled: boolean) => {
  for (const protocol of SPONSOR_KEY_PROTOCOLS) {
    for (const { config } of raw[protocol]) {
      await providersApi.updateKey(
        protocol,
        config.apiKey,
        config.baseUrl,
        withDisabled(config, disabled)
      );
    }
  }
  for (const { config } of raw.openai) {
    await providersApi.updateOpenAIProviderDisabled(disabled, config.source);
  }
};

const buildResources = (brand: ProviderBrand, config: Config): ProviderResource[] => {
  if (isMultiProtocolSponsorBrand(brand)) {
    return [sponsorToResource(brand, buildSponsorRaw(brand, config)) ?? []].flat();
  }
  if (brand === 'openaiCompatibility') {
    return (config.openaiCompatibility ?? []).flatMap((item, index) =>
      isSponsorConfig('openai', item) ? [] : [openaiToResource(item, index)]
    );
  }
  const owned = brand === 'gemini' || brand === 'codex' || brand === 'claude';
  const items: KeyConfig[] = config[KEY_BRANDS[brand][0]] ?? [];
  return items.flatMap((item, index) =>
    owned && isSponsorConfig(brand, item) ? [] : [providerKeyToResource(brand, item, index)]
  );
};

export const buildProviderGroups = (config: Config): ProviderGroup[] =>
  PROVIDER_BRAND_ORDER.map((id) => ({ id, resources: buildResources(id, config) }));

/* -------------------------------------------------------------------------- */
/* hook                                                                       */
/* -------------------------------------------------------------------------- */

export function useProviderWorkbench(): UseProviderWorkbenchResult {
  const connectionStatus = useAuthStore((s) => s.connectionStatus);
  const config = useConfigStore((s) => s.config);
  const fetchConfig = useConfigStore((s) => s.fetchConfig);
  const updateConfigValue = useConfigStore((s) => s.updateConfigValue);
  const isCacheValid = useConfigStore((s) => s.isCacheValid);

  const [isPending, setIsPending] = useState<boolean>(() => !isCacheValid());
  const [isFetching, setIsFetching] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [mutating, setMutating] = useState<boolean>(false);
  const [fetchedAt, setFetchedAt] = useState<string>(() => new Date().toISOString());

  const hasFetchedRef = useRef(false);

  const connected = connectionStatus === 'connected';

  const refetch = useCallback(async () => {
    setIsFetching(true);
    setErrorMessage(null);
    try {
      const [configResult, vertexResult, openaiResult] = await Promise.allSettled([
        fetchConfig(true),
        providersApi.getVertexConfigs(),
        providersApi.getOpenAIProviders(),
      ]);
      if (configResult.status !== 'fulfilled') {
        throw configResult.reason;
      }
      if (vertexResult.status === 'fulfilled') {
        updateConfigValue('vertex-api-key', vertexResult.value || []);
      }
      if (openaiResult.status === 'fulfilled') {
        updateConfigValue('openai-compatibility', openaiResult.value || []);
      }
      setFetchedAt(new Date().toISOString());
    } catch (err) {
      setErrorMessage(getErrorMessage(err) || 'Failed to load providers');
    } finally {
      setIsPending(false);
      setIsFetching(false);
    }
  }, [fetchConfig, updateConfigValue]);

  const refreshSnapshot = useCallback(() => {
    setFetchedAt(new Date().toISOString());
  }, []);

  useEffect(() => {
    if (hasFetchedRef.current) return;
    if (!connected) return;
    hasFetchedRef.current = true;
    refetch().catch(() => {});
  }, [connected, refetch]);

  /* ------------------- snapshot 计算 ------------------- */

  const snapshot = useMemo<ProviderSnapshot | null>(() => {
    if (!config) return null;
    return {
      fetchedAt,
      groups: buildProviderGroups(config),
    };
  }, [config, fetchedAt]);

  /* ------------------- mutations ------------------- */

  const mutate = useCallback(
    async (action: () => Promise<unknown>) => {
      setMutating(true);
      try {
        await action();
        await refetch();
      } finally {
        setMutating(false);
      }
    },
    [refetch]
  );

  const createProvider = useCallback(
    (brand: ProviderBrand, input: ProviderEntryFormInput) =>
      mutate(async () => {
        if (isKeyBrand(brand)) {
          await providersApi.createKey(brand, buildProviderKeyConfig(brand, input));
        } else if (brand === 'openaiCompatibility') {
          await providersApi.createOpenAIProvider(buildOpenAIConfig(input));
        } else {
          await runSponsorMutationWithRecovery(
            () => saveSponsor(brand, buildSponsorRaw(brand, config), input),
            refetch
          );
        }
      }),
    [config, mutate, refetch]
  );

  const updateProvider = useCallback(
    ({ selector, raw }: ProviderResource, input: ProviderEntryFormInput) =>
      mutate(async () => {
        if (isKeySelector(selector)) {
          const { brand, apiKey, baseUrl } = selector;
          const next = buildProviderKeyConfig(brand, input, raw as KeyConfig);
          await providersApi.updateKey(brand, apiKey, baseUrl, next);
        } else if (selector.brand === 'openaiCompatibility') {
          await providersApi.updateOpenAIProvider(
            buildOpenAIConfig(input, raw as OpenAIProviderConfig)
          );
        } else {
          const { brand } = selector;
          await runSponsorMutationWithRecovery(
            () => saveSponsor(brand, buildSponsorRaw(brand, config), input),
            refetch
          );
        }
      }),
    [config, mutate, refetch]
  );

  const deleteProvider = useCallback(
    ({ selector, raw }: ProviderResource) =>
      mutate(async () => {
        if (isKeySelector(selector)) {
          const { brand, apiKey, baseUrl, index } = selector;
          await providersApi.deleteKey(brand, apiKey, baseUrl, (raw as KeyConfig).source);
          const [field, section] = KEY_BRANDS[brand];
          const items: KeyConfig[] = config?.[field] ?? [];
          updateConfigValue(
            section,
            items.filter((_, i) => i !== index)
          );
        } else if (selector.brand === 'openaiCompatibility') {
          await providersApi.deleteOpenAIProvider((raw as OpenAIProviderConfig).source);
          const next = (config?.openaiCompatibility ?? []).filter(
            (item, index) => (item.sourceIndex ?? index) !== selector.index
          );
          updateConfigValue('openai-compatibility', next);
        } else {
          await runSponsorMutationWithRecovery(
            () => deleteSponsor(raw as SponsorProviderRaw),
            refetch
          );
        }
      }),
    [config, mutate, refetch, updateConfigValue]
  );

  const toggleDisabled = useCallback(
    ({ selector, raw }: ProviderResource, disabled: boolean) =>
      mutate(async () => {
        if (isKeySelector(selector)) {
          const { brand, apiKey, baseUrl } = selector;
          const next = withDisabled(raw as KeyConfig, disabled);
          await providersApi.updateKey(brand, apiKey, baseUrl, next);
        } else if (selector.brand === 'openaiCompatibility') {
          await providersApi.updateOpenAIProviderDisabled(
            disabled,
            (raw as OpenAIProviderConfig).source
          );
        } else {
          await runSponsorMutationWithRecovery(
            () => toggleSponsor(raw as SponsorProviderRaw, disabled),
            refetch
          );
        }
      }),
    [mutate, refetch]
  );

  return {
    connected,
    isPending,
    isFetching,
    isError: Boolean(errorMessage),
    errorMessage,
    snapshot,
    refetch,
    createProvider,
    updateProvider,
    deleteProvider,
    toggleDisabled,
    mutating,
    refreshSnapshot,
  };
}
