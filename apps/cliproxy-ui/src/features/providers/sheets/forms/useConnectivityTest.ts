import { useEffect, useMemo, useRef, useState } from 'react';
import { apiCallApi, getApiCallErrorMessage, type ApiCallRequest } from '@/services/api';
import {
  buildCodexResponsesEndpoint,
  buildClaudeMessagesEndpoint,
  buildGeminiGenerateContentEndpoint,
  buildInteractionsEndpoint,
  buildInteractionsProbePayload,
  INTERACTIONS_API_REVISION,
  buildOpenAIChatCompletionsEndpoint,
} from '@/components/providers/utils';
import { bearerToken, buildHeaderObject, hasHeader } from '@/utils/headers';
import { getErrorMessage } from '@/utils/helpers';
import type { ApiKeyEntryInput, ModelEntryInput, ProviderBrand } from '../../types';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

export type ConnectivityState = 'idle' | 'loading' | 'success' | 'error';

export interface ConnectivityStatus {
  state: ConnectivityState;
  message: string;
}

const IDLE: ConnectivityStatus = { state: 'idle', message: '' };

const requestFailureMessage = (err: unknown, messages: ConnectivityErrorMessages): string => {
  const raw = getErrorMessage(err);
  const isTimeout =
    (typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      String((err as { code?: string }).code) === 'ECONNABORTED') ||
    raw.toLowerCase().includes('timeout');

  return isTimeout ? messages.timeout(DEFAULT_TIMEOUT_MS / 1000) : raw || messages.requestFailed;
};

const pickModel = (testModel: string | undefined, models: ModelEntryInput[]): string => {
  const trimmed = (testModel ?? '').trim();
  if (trimmed) return trimmed;
  for (const m of models) {
    const name = (m.name ?? '').trim();
    if (name) return name;
  }
  return '';
};

export interface UseConnectivityTestArgs {
  brand: ProviderBrand;
  baseUrl: string;
  proxyUrl?: string;
  testModel?: string;
  models: ModelEntryInput[];
  formHeaders: Array<{ key: string; value: string }>;
  apiKeyEntries?: ApiKeyEntryInput[];
  apiKey?: string;
  fallbackApiKey?: string;
  authIndex?: string;
}

export interface ConnectivityErrorMessages {
  baseUrlRequired: string;
  endpointInvalid: string;
  apiKeyRequired: string;
  modelRequired: string;
  timeout: (seconds: number) => string;
  requestFailed: string;
}

export interface UseConnectivityTestResult {
  /** One status per API key entry of an OpenAI-compatible provider. */
  openaiStatuses: ConnectivityStatus[];
  /** Status of the single credential every other brand has. */
  status: ConnectivityStatus;
  isTestingAny: boolean;
  runOpenAIKey: (idx: number) => Promise<boolean>;
  runOpenAIAllKeys: () => Promise<void>;
  run: () => Promise<void>;
}

type Requirement = 'baseUrl' | 'endpoint' | 'model' | 'apiKey';

interface ProbeProtocol {
  /** Checked in this order; the first one missing is the error shown. */
  requires: Requirement[];
  endpoint: (baseUrl: string, model: string) => string;
  keyHeader: string;
  extraHeaders?: Record<string, string>;
  body: (model: string) => unknown;
}

const RESPONSES: ProbeProtocol = {
  requires: ['baseUrl', 'endpoint', 'model', 'apiKey'],
  endpoint: buildCodexResponsesEndpoint,
  keyHeader: 'Authorization',
  body: (model) => ({ model, input: 'Hi', stream: false }),
};

const PROTOCOLS: Partial<Record<ProviderBrand, ProbeProtocol>> = {
  codex: RESPONSES,
  meta: RESPONSES,
  xai: RESPONSES,
  openaiCompatibility: {
    requires: ['baseUrl', 'endpoint', 'apiKey', 'model'],
    endpoint: buildOpenAIChatCompletionsEndpoint,
    keyHeader: 'Authorization',
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'Hi' }],
      stream: false,
      max_tokens: 5,
    }),
  },
  gemini: {
    requires: ['model', 'endpoint', 'apiKey'],
    endpoint: buildGeminiGenerateContentEndpoint,
    keyHeader: 'x-goog-api-key',
    body: () => ({
      contents: [{ parts: [{ text: 'Hi' }] }],
      generationConfig: { maxOutputTokens: 8 },
    }),
  },
  interactions: {
    requires: ['model', 'endpoint', 'apiKey'],
    endpoint: buildInteractionsEndpoint,
    keyHeader: 'x-goog-api-key',
    extraHeaders: { 'Api-Revision': INTERACTIONS_API_REVISION },
    body: buildInteractionsProbePayload,
  },
  claude: {
    requires: ['endpoint', 'model', 'apiKey'],
    endpoint: buildClaudeMessagesEndpoint,
    keyHeader: 'x-api-key',
    extraHeaders: { 'anthropic-version': DEFAULT_ANTHROPIC_VERSION },
    body: (model) => ({ model, max_tokens: 8, messages: [{ role: 'user', content: 'Hi' }] }),
  },
};

const firstFilled = (...values: Array<string | undefined>): string =>
  values.map((value) => (value ?? '').trim()).find(Boolean) ?? '';

/** The request that tests a credential, or which requirement the form does not meet yet. */
const planProbe = (
  protocol: ProbeProtocol,
  args: UseConnectivityTestArgs,
  entry?: ApiKeyEntryInput
): ApiCallRequest | Requirement => {
  const isOpenAI = args.brand === 'openaiCompatibility';
  const baseUrl = (args.baseUrl ?? '').trim();
  const model = pickModel(args.testModel, args.models);
  const custom = buildHeaderObject(args.formHeaders);
  const authIndex = firstFilled(entry?.authIndex, args.authIndex) || undefined;
  const key = isOpenAI
    ? firstFilled(entry?.apiKey, entry?.existingApiKey)
    : firstFilled(
        args.apiKey,
        args.fallbackApiKey,
        args.brand === 'claude' ? bearerToken(custom) : ''
      );
  const url = protocol.endpoint(baseUrl, model);
  const met: Record<Requirement, unknown> = {
    baseUrl,
    model,
    endpoint: url,
    apiKey: key || authIndex || (!isOpenAI && hasHeader(custom, protocol.keyHeader)),
  };
  const missing = protocol.requires.find((requirement) => !met[requirement]);
  if (missing) return missing;

  const credential = key || '$TOKEN$';
  const defaults = {
    ...protocol.extraHeaders,
    [protocol.keyHeader]:
      protocol.keyHeader === 'Authorization' ? `Bearer ${credential}` : credential,
  };
  const header: Record<string, string> = { 'Content-Type': 'application/json', ...custom };
  for (const [name, value] of Object.entries(defaults)) {
    if (!hasHeader(header, name)) header[name] = value;
  }
  return {
    authIndex,
    proxy_url: (isOpenAI ? entry?.proxyUrl : args.proxyUrl)?.trim() || undefined,
    method: 'POST',
    url,
    header,
    data: JSON.stringify(protocol.body(model)),
  };
};

export function useConnectivityTest(
  args: UseConnectivityTestArgs,
  messages: ConnectivityErrorMessages
): UseConnectivityTestResult {
  const {
    brand,
    baseUrl,
    proxyUrl,
    testModel,
    models,
    formHeaders,
    apiKeyEntries,
    apiKey,
    fallbackApiKey,
    authIndex,
  } = args;

  const entriesCount = apiKeyEntries?.length ?? 0;

  const [openaiStatuses, setOpenaiStatuses] = useState<ConnectivityStatus[]>(() =>
    Array.from({ length: entriesCount }, () => IDLE)
  );
  const [status, setStatus] = useState<ConnectivityStatus>(IDLE);
  const [inFlight, setInFlight] = useState(0);

  const entrySignatures = useMemo(
    () =>
      (apiKeyEntries ?? []).map((entry) =>
        [
          entry.apiKey ?? '',
          entry.existingApiKey ?? '',
          entry.authIndex ?? '',
          entry.proxyUrl ?? '',
        ].join('||')
      ),
    [apiKeyEntries]
  );

  const lastEntrySignaturesRef = useRef<string[]>(entrySignatures);
  useEffect(() => {
    const prev = lastEntrySignaturesRef.current;
    const curr = entrySignatures;
    lastEntrySignaturesRef.current = curr;

    setOpenaiStatuses((statuses) => {
      const nextLen = curr.length;
      let mutated = statuses.length !== nextLen;
      const next = statuses.slice(0, nextLen);
      while (next.length < nextLen) next.push(IDLE);
      for (let i = 0; i < nextLen; i++) {
        if (prev[i] !== undefined && prev[i] !== curr[i] && next[i].state !== 'idle') {
          next[i] = IDLE;
          mutated = true;
        }
      }
      return mutated ? next : statuses;
    });
  }, [entrySignatures]);

  const signature = useMemo(() => {
    const h = formHeaders.map((it) => `${it.key}:${it.value}`).join('|');
    const m = models.map((it) => `${it.name}:${it.alias ?? ''}`).join('|');
    return [
      baseUrl,
      proxyUrl ?? '',
      (testModel ?? '').trim(),
      apiKey ?? '',
      fallbackApiKey ?? '',
      authIndex ?? '',
      h,
      m,
    ].join('||');
  }, [apiKey, authIndex, baseUrl, proxyUrl, fallbackApiKey, testModel, formHeaders, models]);

  const lastSignatureRef = useRef(signature);
  useEffect(() => {
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;
    setOpenaiStatuses((prev) => prev.map(() => IDLE));
    setStatus(IDLE);
  }, [signature]);

  const probe = async (
    report: (status: ConnectivityStatus) => void,
    entry?: ApiKeyEntryInput
  ): Promise<boolean> => {
    const protocol = PROTOCOLS[brand];
    if (!protocol) return false;
    const request = planProbe(protocol, args, entry);
    if (typeof request === 'string') {
      report({
        state: 'error',
        message:
          messages[request === 'endpoint' ? 'endpointInvalid' : (`${request}Required` as const)],
      });
      return false;
    }

    report({ state: 'loading', message: '' });
    setInFlight((n) => n + 1);
    try {
      const result = await apiCallApi.request(request, { timeout: DEFAULT_TIMEOUT_MS });
      if (result.statusCode < 200 || result.statusCode >= 300) {
        throw new Error(getApiCallErrorMessage(result));
      }
      report({ state: 'success', message: '' });
      return true;
    } catch (err) {
      report({ state: 'error', message: requestFailureMessage(err, messages) });
      return false;
    } finally {
      setInFlight((n) => n - 1);
    }
  };

  const runOpenAIKey = async (idx: number) =>
    brand === 'openaiCompatibility' &&
    probe(
      (value) =>
        setOpenaiStatuses((prev) => {
          const next = [...prev];
          next[idx] = value;
          return next;
        }),
      apiKeyEntries?.[idx]
    );

  return {
    openaiStatuses,
    status,
    isTestingAny: inFlight > 0,
    runOpenAIKey,
    runOpenAIAllKeys: async () => {
      await Promise.all((apiKeyEntries ?? []).map((_, idx) => runOpenAIKey(idx)));
    },
    run: async () => {
      if (brand !== 'openaiCompatibility') await probe(setStatus);
    },
  };
}
