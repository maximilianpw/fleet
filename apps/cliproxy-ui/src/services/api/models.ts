/**
 * 可用模型获取
 */

import { apiClient } from './client';
import { guardConfigConnection } from './configValue';
import { normalizeModelList } from '@/utils/models';
import { normalizeApiBase } from '@/utils/connection';
import { apiCallApi, getApiCallErrorMessage, type ApiCallRequest } from './apiCall';
import { bearerToken, hasHeader } from '@/utils/headers';
import { isRecord } from '@/utils/helpers';

const DEFAULT_CLAUDE_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_MAX_PAGES = 20;

type Models = ReturnType<typeof normalizeModelList>;
const inFlight = new Map<string, Promise<Models>>();

/** Concurrent identical discoveries share one upstream request. */
const shareInFlight = async (request: ApiCallRequest, run: () => Promise<Models>) => {
  const headers = Object.entries(request.header ?? {})
    .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map(([key, value]) => `${key}:${value}`)
    .join('|');
  const signature = JSON.stringify([
    request.url,
    headers,
    request.authIndex ?? '',
    request.proxy_url ?? '',
  ]);
  const existing = inFlight.get(signature);
  if (existing) return existing;
  const pending = run();
  inFlight.set(signature, pending);
  try {
    return await pending;
  } finally {
    inFlight.delete(signature);
  }
};

const buildModelsEndpoint = (baseUrl: string): string => {
  const normalized = normalizeApiBase(baseUrl);
  if (!normalized) return '';
  const trimmed = normalized.replace(/\/+$/g, '');
  if (/\/models$/i.test(trimmed)) return trimmed;
  return `${trimmed}/models`;
};

const buildV1ModelsEndpoint = (baseUrl: string): string => {
  const normalized = normalizeApiBase(baseUrl);
  if (!normalized) return '';
  const trimmed = normalized.replace(/\/+$/g, '');
  if (/\/v1\/models$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/models`;
  return `${trimmed}/v1/models`;
};

/** Use the backend listener behind a gateway, without sending its key to that gateway. */
const buildManagementModelsEndpoint = (baseUrl: string, config: unknown): string => {
  const server = isRecord(config) && isRecord(config.server) ? config.server : null;
  const port = server?.port;
  // TLS listeners need their public hostname for certificate verification. Missing listener
  // settings also retain the public endpoint, but the request still uses management transport.
  if (
    !server ||
    (isRecord(server.tls) && server.tls.enable === true) ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return buildV1ModelsEndpoint(baseUrl);
  }
  let host = typeof server.host === 'string' ? server.host.trim() : '';
  if (!host || host === '0.0.0.0') host = '127.0.0.1';
  if (host === '::' || host === '[::]') host = '::1';
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  return new URL('/v1/models', `http://${host}:${port}`).href;
};

const buildVersionedModelsEndpoint = (baseUrl: string, fallback: string, version: string) => {
  const base = (normalizeApiBase(baseUrl) || fallback).replace(/\/+$/g, '');
  return `${base.replace(new RegExp(`/${version}(?:/.*)?$`, 'i'), '')}/${version}/models`;
};

type DiscoveryArgs = [
  baseUrl: string,
  apiKey?: string,
  headers?: Record<string, string>,
  authIndex?: string,
  proxyUrl?: string,
];

/** Sends the key in `keyHeader` unless the caller set that header; the proxy fills `$TOKEN$`. */
const buildRequest = (
  url: string,
  keyHeader: string,
  key: string | undefined,
  [, , headers = {}, rawAuthIndex, proxyUrl]: DiscoveryArgs
): ApiCallRequest => {
  if (!url) throw new Error('Invalid base url');
  const authIndex = rawAuthIndex?.trim() || undefined;
  const header = { ...headers };
  const credential = key || (authIndex && '$TOKEN$');
  if (credential && !hasHeader(header, keyHeader)) {
    header[keyHeader] = keyHeader === 'Authorization' ? `Bearer ${credential}` : credential;
  }
  return { authIndex, proxy_url: proxyUrl?.trim() || undefined, method: 'GET', url, header };
};

const send = async (request: ApiCallRequest, onResponse?: () => void): Promise<unknown> => {
  const { header } = request;
  const result = await apiCallApi.request({
    ...request,
    header: header && Object.keys(header).length ? header : undefined,
  });
  onResponse?.();
  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw new Error(getApiCallErrorMessage(result));
  }
  return result.body ?? result.bodyText;
};

const fetchList = async (request: ApiCallRequest, onResponse?: () => void) =>
  normalizeModelList(await send(request, onResponse), { dedupe: true });

const fetchGeminiPages = async (request: ApiCallRequest) => {
  const models = new Map<string, Models[number]>();
  let pageToken = '';
  for (let page = 0; page < GEMINI_MAX_PAGES; page += 1) {
    const url = new URL(request.url);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const payload = await send({ ...request, url: url.toString() });
    for (const model of normalizeModelList(payload, { dedupe: false })) {
      const name = String(model.name ?? '')
        .trim()
        .replace(/^\/?models\//i, '');
      const key = name.toLowerCase();
      if (!key || models.has(key)) continue;
      models.set(key, {
        ...model,
        name,
        ...(model.alias?.trim() === name ? { alias: undefined } : {}),
      });
    }
    pageToken =
      isRecord(payload) && typeof payload.nextPageToken === 'string' ? payload.nextPageToken : '';
    if (!pageToken) break;
  }
  return [...models.values()];
};

export const modelsApi = {
  /** Models served by this proxy, for the system page. */
  async fetchModels(baseUrl: string, apiKey?: string, headers: Record<string, string> = {}) {
    if (!buildV1ModelsEndpoint(baseUrl)) throw new Error('Invalid base url');
    const assertConnection = guardConfigConnection();
    const config = await apiClient.get<unknown>('/config');
    assertConnection();
    const url = buildManagementModelsEndpoint(baseUrl, config);
    return fetchList(
      buildRequest(url, 'Authorization', apiKey, [baseUrl, apiKey, headers, undefined, 'direct']),
      assertConnection
    );
  },

  /** For a base URL that is the upstream host root, such as https://api.example.com. */
  async fetchV1ModelsViaApiCall(...args: DiscoveryArgs) {
    return fetchList(buildRequest(buildV1ModelsEndpoint(args[0]), 'Authorization', args[1], args));
  },

  /** For OpenAI-compatible providers, whose base URL already includes the version. */
  async fetchModelsViaApiCall(...args: DiscoveryArgs) {
    return fetchList(buildRequest(buildModelsEndpoint(args[0]), 'Authorization', args[1], args));
  },

  async fetchClaudeModelsViaApiCall(...args: DiscoveryArgs) {
    const [baseUrl, apiKey, headers = {}] = args;
    const request = buildRequest(
      buildVersionedModelsEndpoint(baseUrl, DEFAULT_CLAUDE_BASE_URL, 'v1'),
      'x-api-key',
      String(apiKey ?? '').trim() || bearerToken(headers),
      args
    );
    if (!hasHeader(request.header, 'anthropic-version')) {
      request.header = { ...request.header, 'anthropic-version': DEFAULT_ANTHROPIC_VERSION };
    }
    return shareInFlight(request, () => fetchList(request));
  },

  async fetchGeminiModelsViaApiCall(...args: DiscoveryArgs) {
    const request = buildRequest(
      buildVersionedModelsEndpoint(args[0], DEFAULT_GEMINI_BASE_URL, 'v1beta'),
      'x-goog-api-key',
      String(args[1] ?? '').trim(),
      args
    );
    return shareInFlight(request, () => fetchGeminiPages(request));
  },
};
