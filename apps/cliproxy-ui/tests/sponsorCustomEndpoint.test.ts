import { describe, expect, test } from 'bun:test';
import { openaiToResource } from '../src/features/providers/adapters';
import {
  buildSponsorRaw,
  getSponsorProtocolUrls,
} from '../src/features/providers/sponsorDefinitions';
import { normalizeConfigResponse } from '../src/services/api/transformers';

const openAIConfig = (name: string, baseUrl: string) => ({
  openaiCompatibility: [
    {
      name,
      baseUrl,
      apiKeyEntries: [{ apiKey: 'test-key' }],
    },
  ],
});

const customOpenAIConfig = (name: string) => openAIConfig(name, 'https://gateway.example.com/v1');

const mixedOpenAIConfig = (name: string, officialBaseUrl: string) => ({
  openaiCompatibility: [
    {
      name,
      baseUrl: officialBaseUrl,
      apiKeyEntries: [{ apiKey: 'official-key' }],
    },
    {
      name,
      baseUrl: 'https://gateway.example.com/v1',
      apiKeyEntries: [{ apiKey: 'custom-key' }],
    },
  ],
});

describe('sponsor custom endpoint isolation', () => {
  test('keeps APIKEY.FUN-named custom endpoints in the generic OpenAI group', () => {
    expect(buildSponsorRaw('apikeyFun', customOpenAIConfig('apikeyFun')).openai).toEqual([]);
  });

  test('keeps Qiniu-named custom endpoints in the generic OpenAI group', () => {
    expect(buildSponsorRaw('qiniuCloud', customOpenAIConfig('qiniuCloud')).openai).toEqual([]);
  });

  test('keeps same-name custom entries outside sponsor delete targets', () => {
    expect(
      buildSponsorRaw(
        'apikeyFun',
        mixedOpenAIConfig('apikeyFun', 'https://api.apikey.fan/v1')
      ).openai.map((item) => item.index)
    ).toEqual([0]);
    expect(
      buildSponsorRaw(
        'qiniuCloud',
        mixedOpenAIConfig('qiniuCloud', getSponsorProtocolUrls('qiniuCloud', undefined).openai)
      ).openai.map((item) => item.index)
    ).toEqual([0]);
  });

  test('keeps backend indexes when normalization filters an unnamed item', () => {
    const config = normalizeConfigResponse({
      'api-keys': {
        'openai-compatibility': [
          { 'base-url': 'https://invalid.example.com/v1', keys: [] },
          {
            name: 'apikeyFun',
            'base-url': 'https://api.apikey.fan/v1',
            keys: [{ 'api-key': 'official-a' }],
          },
          {
            name: 'apikeyFun',
            'base-url': 'https://gateway.example.com/v1',
            keys: [{ 'api-key': 'custom-key' }],
          },
          {
            name: 'apikeyFun',
            'base-url': 'https://api.apikey.fan/v1',
            keys: [{ 'api-key': 'official-b' }],
          },
        ],
      },
    });

    expect(config.openaiCompatibility?.map((item) => item.sourceIndex)).toEqual([1, 2, 3]);
    expect(buildSponsorRaw('apikeyFun', config).openai.map((item) => item.index)).toEqual([1, 3]);
    expect(openaiToResource(config.openaiCompatibility![1], 1).originalIndex).toBe(2);
  });

  test('still aggregates each sponsor official OpenAI endpoint', () => {
    expect(
      buildSponsorRaw('apikeyFun', openAIConfig('custom-name', 'https://api.apikey.fan/v1')).openai
        .length
    ).toBe(1);
    expect(
      buildSponsorRaw(
        'qiniuCloud',
        openAIConfig('custom-name', getSponsorProtocolUrls('qiniuCloud', undefined).openai)
      ).openai.length
    ).toBe(1);
  });
});
