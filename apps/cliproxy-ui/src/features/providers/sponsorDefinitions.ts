import type { Config, GeminiKeyConfig, OpenAIProviderConfig, ProviderKeyConfig } from '@/types';
import type {
  ProviderBrand,
  SponsorProtocol,
  SponsorProviderBrand,
  SponsorProviderRaw,
} from './types';

type BaseUrl = string | undefined | null;
export type SponsorProtocolUrls = Record<SponsorProtocol, string>;

interface SponsorBaseUrlOption {
  id: string;
  descriptionKey?: string;
  baseUrl: string;
  urls: SponsorProtocolUrls;
  /** Unversioned OpenAI URL that older configs still use. */
  legacyUrl?: string;
}

export interface SponsorProviderDefinition {
  brand: SponsorProviderBrand;
  displayName: string;
  protocols: readonly SponsorProtocol[];
  protocolLabels: readonly string[];
  defaultProtocol: SponsorProtocol;
  /** The first option is the default. */
  baseUrlOptions: readonly SponsorBaseUrlOption[];
  supportsUsageCheck: boolean;
}

const option = (id: string, host: string, descriptionKey?: string): SponsorBaseUrlOption => ({
  id,
  descriptionKey,
  baseUrl: host,
  urls: { openai: `${host}/v1`, codex: `${host}/v1`, claude: host, gemini: host },
});

const kimiOption = (id: string, host: string): SponsorBaseUrlOption => ({
  id,
  descriptionKey: id,
  baseUrl: `${host}/v1`,
  urls: { openai: `${host}/v1`, codex: `${host}/v1`, claude: `${host}/anthropic`, gemini: '' },
  legacyUrl: host,
});

const SPONSOR_DEFINITIONS: Record<SponsorProviderBrand, SponsorProviderDefinition> = {
  apikeyFun: {
    brand: 'apikeyFun',
    displayName: 'APIKEY.FUN',
    protocols: ['codex', 'claude', 'openai'],
    protocolLabels: ['anthropic', 'openai', 'codexResponses'],
    defaultProtocol: 'codex',
    baseUrlOptions: [
      option('standard', 'https://api.apikey.fan'),
      option('direct', 'https://slb.apikey.fan'),
    ],
    supportsUsageCheck: true,
  },
  fennoAI: {
    brand: 'fennoAI',
    displayName: 'FennoAI',
    // No OpenAI: matching entries stay in the generic group, where they can be edited.
    protocols: ['codex', 'claude'],
    protocolLabels: ['codexResponses', 'anthropic'],
    defaultProtocol: 'codex',
    baseUrlOptions: [option('standard', 'https://api.fenno.ai')],
    supportsUsageCheck: false,
  },
  qiniuCloud: {
    brand: 'qiniuCloud',
    displayName: '七牛云',
    protocols: ['openai', 'claude', 'gemini', 'codex'],
    protocolLabels: ['openai', 'anthropic', 'gemini', 'codexResponses'],
    defaultProtocol: 'openai',
    baseUrlOptions: [
      option('domestic', 'https://api.qnaigc.com', 'domestic'),
      option('overseas', 'https://api.modelink.ai', 'overseas'),
    ],
    supportsUsageCheck: false,
  },
  kimi: {
    brand: 'kimi',
    displayName: 'Kimi',
    protocols: ['openai', 'claude', 'codex'],
    protocolLabels: ['openai', 'anthropic', 'codexResponses'],
    defaultProtocol: 'openai',
    baseUrlOptions: [
      kimiOption('domestic', 'https://api.moonshot.cn'),
      kimiOption('overseas', 'https://api.moonshot.ai'),
    ],
    supportsUsageCheck: false,
  },
};

export const getSponsorProviderDefinition = (
  brand: SponsorProviderBrand
): SponsorProviderDefinition => SPONSOR_DEFINITIONS[brand];

export const isMultiProtocolSponsorBrand = (brand: ProviderBrand): brand is SponsorProviderBrand =>
  brand in SPONSOR_DEFINITIONS;

const normalizeBaseUrl = (value: BaseUrl): string =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '');

const findOption = ({ baseUrlOptions }: SponsorProviderDefinition, value: BaseUrl) => {
  const url = normalizeBaseUrl(value);
  return (
    baseUrlOptions.find(
      ({ baseUrl, urls, legacyUrl }) =>
        url && [baseUrl, legacyUrl, ...Object.values(urls)].includes(url)
    ) ?? baseUrlOptions[0]
  );
};

export const resolveSponsorBaseUrl = (brand: SponsorProviderBrand, value: BaseUrl): string =>
  findOption(SPONSOR_DEFINITIONS[brand], value).baseUrl;

export const getSponsorProtocolUrls = (
  brand: SponsorProviderBrand,
  value: BaseUrl
): SponsorProtocolUrls => findOption(SPONSOR_DEFINITIONS[brand], value).urls;

/** Sponsors own configs by endpoint, never by name, so custom endpoints stay generic. */
const isOwnedBy = (
  { protocols, baseUrlOptions }: SponsorProviderDefinition,
  protocol: SponsorProtocol,
  { baseUrl }: { baseUrl?: string }
): boolean => {
  const url = normalizeBaseUrl(baseUrl);
  return (
    protocols.includes(protocol) &&
    baseUrlOptions.some(
      ({ urls, legacyUrl }) =>
        url === urls[protocol] || (protocol === 'openai' && url === legacyUrl)
    )
  );
};

export const isSponsorConfig = (protocol: SponsorProtocol, config: { baseUrl?: string }) =>
  Object.values(SPONSOR_DEFINITIONS).some((definition) => isOwnedBy(definition, protocol, config));

export const buildSponsorRaw = (
  brand: SponsorProviderBrand,
  config: Config | null | undefined
): SponsorProviderRaw => {
  const owned = <T extends OpenAIProviderConfig | ProviderKeyConfig | GeminiKeyConfig>(
    protocol: SponsorProtocol,
    items: T[] | undefined
  ) =>
    (items ?? [])
      .map((item, index) => ({
        config: item,
        index: ('sourceIndex' in item ? item.sourceIndex : undefined) ?? index,
      }))
      .filter((item) => isOwnedBy(SPONSOR_DEFINITIONS[brand], protocol, item.config));
  return {
    openai: owned('openai', config?.openaiCompatibility),
    claude: owned('claude', config?.claudeApiKeys),
    codex: owned('codex', config?.codexApiKeys),
    gemini: owned('gemini', config?.geminiApiKeys),
  };
};

export type SponsorAggregationConflict = 'multiple-configs' | 'multiple-openai-keys';

export const getSponsorAggregationConflict = (
  raw: SponsorProviderRaw | null | undefined
): SponsorAggregationConflict | null => {
  if (!raw) return null;
  if (
    raw.openai.length > 1 ||
    raw.claude.length > 1 ||
    raw.codex.length > 1 ||
    raw.gemini.length > 1
  ) {
    return 'multiple-configs';
  }

  const openAIKeyCount = raw.openai.reduce(
    (count, item) =>
      count + (item.config.apiKeyEntries ?? []).filter((entry) => entry.apiKey?.trim()).length,
    0
  );
  return openAIKeyCount > 1 ? 'multiple-openai-keys' : null;
};

export const sponsorProtocolI18nKey = (
  protocol: SponsorProtocol
): 'openai' | 'codexResponses' | 'anthropic' | 'gemini' => {
  if (protocol === 'claude') return 'anthropic';
  if (protocol === 'codex') return 'codexResponses';
  return protocol;
};

export const sponsorProtocolModelI18nKey = (
  protocol: SponsorProtocol
): 'openai' | 'codex' | 'anthropic' | 'gemini' => {
  if (protocol === 'claude') return 'anthropic';
  return protocol;
};

export const discoveryBrandForSponsorProtocol = (protocol: SponsorProtocol): ProviderBrand =>
  protocol === 'openai' ? 'openaiCompatibility' : protocol;
