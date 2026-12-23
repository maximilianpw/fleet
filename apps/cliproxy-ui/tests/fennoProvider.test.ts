import { describe, expect, test } from 'bun:test';
import {
  buildSponsorRaw,
  getSponsorProviderDefinition,
} from '../src/features/providers/sponsorDefinitions';

describe('FennoAI provider aggregation', () => {
  test('does not claim OpenAI configs that its form cannot display', () => {
    const raw = buildSponsorRaw('fennoAI', {
      openaiCompatibility: [
        {
          name: 'fennoAI',
          baseUrl: 'https://api.fenno.ai/v1',
          apiKeyEntries: [{ apiKey: 'openai-key' }],
        },
      ],
      codexApiKeys: [{ apiKey: 'codex-key', baseUrl: 'https://api.fenno.ai/v1' }],
    });

    expect(getSponsorProviderDefinition('fennoAI').protocols).toEqual(['codex', 'claude']);
    expect(raw.openai).toEqual([]);
    expect(raw.codex.map((item) => item.index)).toEqual([0]);
  });
});
