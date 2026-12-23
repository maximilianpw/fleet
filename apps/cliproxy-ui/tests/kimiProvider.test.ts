import { afterEach, describe, expect, test } from 'bun:test';
import {
  buildCodexResponsesEndpoint,
  buildOpenAIChatCompletionsEndpoint,
} from '../src/components/providers/utils';
import { PROVIDER_LOGOS } from '../src/features/providers/brandLogos';
import { PROVIDER_BRAND_ORDER } from '../src/features/providers/descriptors';
import {
  buildSponsorRaw,
  getSponsorProtocolUrls,
  getSponsorProviderDefinition,
  isSponsorConfig,
  resolveSponsorBaseUrl,
} from '../src/features/providers/sponsorDefinitions';
import { apiCallApi } from '../src/services/api/apiCall';
import { modelsApi } from '../src/services/api/models';

const KIMI_LEGACY_OPENAI_BASE_URL = 'https://api.moonshot.ai';
const KIMI_DOMESTIC_BASE_URL = 'https://api.moonshot.cn';
const KIMI_OPENAI_BASE_URL = 'https://api.moonshot.ai/v1';
const KIMI_DOMESTIC_OPENAI_BASE_URL = 'https://api.moonshot.cn/v1';
const KIMI_ANTHROPIC_BASE_URL = 'https://api.moonshot.ai/anthropic';
const KIMI_DOMESTIC_ANTHROPIC_BASE_URL = 'https://api.moonshot.cn/anthropic';

const originalApiCallRequest = apiCallApi.request;

afterEach(() => {
  apiCallApi.request = originalApiCallRequest;
});

describe('Kimi provider', () => {
  test('defaults to the domestic OpenAI-compatible, Claude, and Responses endpoints', () => {
    expect(getSponsorProtocolUrls('kimi', undefined)).toEqual({
      openai: 'https://api.moonshot.cn/v1',
      claude: 'https://api.moonshot.cn/anthropic',
      codex: 'https://api.moonshot.cn/v1',
      gemini: '',
    });
    expect(getSponsorProtocolUrls('kimi', KIMI_OPENAI_BASE_URL)).toEqual({
      openai: 'https://api.moonshot.ai/v1',
      claude: 'https://api.moonshot.ai/anthropic',
      codex: 'https://api.moonshot.ai/v1',
      gemini: '',
    });
    expect(buildOpenAIChatCompletionsEndpoint(KIMI_OPENAI_BASE_URL)).toBe(
      'https://api.moonshot.ai/v1/chat/completions'
    );
    expect(buildCodexResponsesEndpoint(KIMI_OPENAI_BASE_URL)).toBe(
      'https://api.moonshot.ai/v1/responses'
    );
    expect(getSponsorProviderDefinition('kimi').protocols).toEqual(['openai', 'claude', 'codex']);
  });

  test('offers overseas and domestic URLs and maps the domestic protocol endpoints', () => {
    expect(
      getSponsorProviderDefinition('kimi').baseUrlOptions.map(({ id, baseUrl }) => ({
        id,
        baseUrl,
      }))
    ).toEqual([
      { id: 'domestic', baseUrl: KIMI_DOMESTIC_OPENAI_BASE_URL },
      { id: 'overseas', baseUrl: KIMI_OPENAI_BASE_URL },
    ]);
    expect(resolveSponsorBaseUrl('kimi', undefined)).toBe(KIMI_DOMESTIC_OPENAI_BASE_URL);
    expect(resolveSponsorBaseUrl('kimi', KIMI_DOMESTIC_BASE_URL)).toBe(
      KIMI_DOMESTIC_OPENAI_BASE_URL
    );
    expect(resolveSponsorBaseUrl('kimi', KIMI_LEGACY_OPENAI_BASE_URL)).toBe(KIMI_OPENAI_BASE_URL);
    expect(resolveSponsorBaseUrl('kimi', KIMI_DOMESTIC_ANTHROPIC_BASE_URL)).toBe(
      KIMI_DOMESTIC_OPENAI_BASE_URL
    );
    expect(getSponsorProtocolUrls('kimi', KIMI_DOMESTIC_OPENAI_BASE_URL)).toEqual({
      openai: 'https://api.moonshot.cn/v1',
      claude: 'https://api.moonshot.cn/anthropic',
      codex: 'https://api.moonshot.cn/v1',
      gemini: '',
    });
  });

  test('discovers models through the versioned OpenAI endpoint', async () => {
    let requestedUrl = '';
    apiCallApi.request = (async (payload) => {
      requestedUrl = payload.url;
      return { statusCode: 200, header: {}, bodyText: '', body: { data: [] } };
    }) as typeof apiCallApi.request;

    await modelsApi.fetchModelsViaApiCall(KIMI_OPENAI_BASE_URL, 'test-key');

    expect(requestedUrl).toBe('https://api.moonshot.ai/v1/models');
  });

  test('uses the OAuth-style theme surface for its provider icon', () => {
    expect(PROVIDER_LOGOS.kimi.themeSurface).toBeTrue();
  });

  test('is the first provider in the catalog', () => {
    expect(PROVIDER_BRAND_ORDER[0]).toBe('kimi');
  });

  test('recognizes Kimi configs only by supported protocol endpoint', () => {
    expect(
      isSponsorConfig('openai', {
        name: 'Kimi',
        baseUrl: 'https://custom.example.com',
      })
    ).toBeFalse();
    expect(
      isSponsorConfig('openai', {
        name: 'moonshot',
        baseUrl: `${KIMI_OPENAI_BASE_URL}/`,
      })
    ).toBeTrue();
    expect(
      isSponsorConfig('openai', {
        name: 'legacy-moonshot',
        baseUrl: KIMI_LEGACY_OPENAI_BASE_URL,
      })
    ).toBeTrue();
    expect(
      isSponsorConfig('openai', {
        name: 'domestic-moonshot',
        baseUrl: KIMI_DOMESTIC_OPENAI_BASE_URL,
      })
    ).toBeTrue();
    expect(
      isSponsorConfig('claude', { apiKey: 'sk-test', baseUrl: KIMI_ANTHROPIC_BASE_URL })
    ).toBeTrue();
    expect(
      isSponsorConfig('claude', { apiKey: 'sk-test', baseUrl: KIMI_DOMESTIC_ANTHROPIC_BASE_URL })
    ).toBeTrue();
    expect(
      isSponsorConfig('codex', { apiKey: 'sk-test', baseUrl: KIMI_OPENAI_BASE_URL })
    ).toBeTrue();
    expect(
      isSponsorConfig('codex', { apiKey: 'sk-test', baseUrl: KIMI_DOMESTIC_OPENAI_BASE_URL })
    ).toBeTrue();
  });

  test('aggregates only the Kimi OpenAI-compatible, Claude, and Responses configs', () => {
    const raw = buildSponsorRaw('kimi', {
      openaiCompatibility: [
        { name: 'kimi', baseUrl: KIMI_OPENAI_BASE_URL },
        { name: 'other', baseUrl: 'https://example.com' },
      ],
      claudeApiKeys: [
        { apiKey: 'kimi-key', baseUrl: KIMI_ANTHROPIC_BASE_URL },
        { apiKey: 'other-key', baseUrl: 'https://api.anthropic.com' },
      ],
      codexApiKeys: [
        { apiKey: 'kimi-response-key', baseUrl: KIMI_OPENAI_BASE_URL },
        { apiKey: 'other-response-key', baseUrl: 'https://example.com/v1' },
      ],
    });

    expect(raw.openai.map((item) => item.index)).toEqual([0]);
    expect(raw.claude.map((item) => item.index)).toEqual([0]);
    expect(raw.codex.map((item) => item.index)).toEqual([0]);
    expect(raw.gemini).toEqual([]);
  });
});
