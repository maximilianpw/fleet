import type { ProviderBrand } from './types';

export interface ProviderDescriptor {
  id: ProviderBrand;
  supportsName: boolean;
  supportsApiKey: boolean;
  supportsDisabled: boolean;
  supportsBaseUrl: boolean;
  baseUrlRequired: boolean;
  supportsProxyUrl: boolean;
  supportsPrefix: boolean;
  supportsModels: boolean;
  supportsHeaders: boolean;
  supportsExcludedModels: boolean;
  supportsPriority: boolean;
  supportsRequestScopedErrors: boolean;
  supportsTestModel: boolean;
  supportsWebsockets: boolean;
  supportsCloak: boolean;
  supportsApiKeyEntries: boolean;
  /** Sheet 默认宽度 */
  sheetSize: 'md' | 'lg' | 'xl';
}

const describe = (
  id: ProviderBrand,
  overrides: Partial<ProviderDescriptor> = {}
): ProviderDescriptor => ({
  id,
  supportsName: false,
  supportsApiKey: true,
  supportsDisabled: true,
  supportsBaseUrl: true,
  baseUrlRequired: false,
  supportsProxyUrl: true,
  supportsPrefix: true,
  supportsModels: true,
  supportsHeaders: true,
  supportsExcludedModels: true,
  supportsPriority: true,
  supportsRequestScopedErrors: true,
  supportsTestModel: true,
  supportsWebsockets: false,
  supportsCloak: false,
  supportsApiKeyEntries: false,
  sheetSize: 'md',
  ...overrides,
});

/** The brand decides the endpoint and models, so the form asks for neither. */
const FIXED_ENDPOINT: Partial<ProviderDescriptor> = {
  supportsBaseUrl: false,
  supportsModels: false,
  supportsHeaders: false,
  supportsExcludedModels: false,
  supportsTestModel: false,
};

export const PROVIDER_DESCRIPTORS: Record<ProviderBrand, ProviderDescriptor> = {
  gemini: describe('gemini'),
  interactions: describe('interactions'),
  codex: describe('codex', { baseUrlRequired: true, supportsWebsockets: true }),
  meta: describe('meta'),
  xai: describe('xai', { baseUrlRequired: true, supportsWebsockets: true }),
  claude: describe('claude', { supportsCloak: true }),
  vertex: describe('vertex', { supportsRequestScopedErrors: false, supportsTestModel: false }),
  openaiCompatibility: describe('openaiCompatibility', {
    supportsName: true,
    supportsApiKey: false,
    baseUrlRequired: true,
    supportsProxyUrl: false,
    supportsExcludedModels: false,
    supportsApiKeyEntries: true,
    sheetSize: 'lg',
  }),
  apikeyFun: describe('apikeyFun', FIXED_ENDPOINT),
  fennoAI: describe('fennoAI', FIXED_ENDPOINT),
  qiniuCloud: describe('qiniuCloud', FIXED_ENDPOINT),
  kimi: describe('kimi', FIXED_ENDPOINT),
};

export const getProviderBehaviorCapabilities = (brand: ProviderBrand) => ({
  alphaSearch: brand === 'codex',
  disableCodexCloaking: brand === 'codex',
  rebuildMidSystemMessage: brand === 'claude',
  supportPromptCacheKey: brand === 'openaiCompatibility',
});

export interface ProviderModelCapabilities {
  maxContextLength: boolean;
  isCompat: boolean;
  configurationUpdate: boolean;
  modalities: boolean;
}

/** API-key model capabilities; aliases of CodexModel do not imply runtime support. */
export const getProviderModelCapabilities = (brand: ProviderBrand): ProviderModelCapabilities => ({
  maxContextLength: brand !== 'vertex',
  isCompat: brand !== 'vertex',
  configurationUpdate: brand === 'codex',
  modalities: brand === 'openaiCompatibility',
});

export const PROVIDER_BRAND_ORDER: ProviderBrand[] = [
  'kimi',
  'gemini',
  'interactions',
  'codex',
  'meta',
  'xai',
  'claude',
  'vertex',
  'openaiCompatibility',
  'apikeyFun',
  'fennoAI',
  'qiniuCloud',
];
