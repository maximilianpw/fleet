/**
 * Server-side quota reader. Reads CLIProxyAPI's provider credential files and
 * asks each provider for that account's usage. Only parsed summaries leave
 * this module; tokens never do.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	isQuotaProvider,
	isRecord,
	parseClaudeQuota,
	parseCodexQuota,
	parseXAIQuota,
	type AccountQuota,
	type ProviderQuota,
	type QuotaProvider,
} from "./providers.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const XAI_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
// Provider usage endpoints rate-limit far below what a per-request refresh
// needs (Anthropic answers 429 with `retry-after: 0`), while the windows they
// report span hours or days. So each account is asked at most once per TTL,
// shared by every caller and by /metrics, and a failure backs off.
export const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_STALE_MS = 60 * 60_000;
export const DEFAULT_MIN_BACKOFF_MS = 60_000;
export const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;

/** The subset of `fetch` this service uses; injectable for tests. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

interface StoredCredential {
	provider: QuotaProvider;
	account: string;
	accessToken: string;
	accountId: string | null;
}

export interface QuotaReaderOptions {
	credentialDirectory: string;
	cacheTtlMs?: number;
	requestTimeoutMs?: number;
	maxStaleMs?: number;
	minBackoffMs?: number;
	maxBackoffMs?: number;
	fetch?: Fetch;
	now?: () => number;
}

export interface GetQuotaOptions {
	signal?: AbortSignal;
}

export interface AccountQuotaResult {
	provider: QuotaProvider;
	account: string;
	/** Whether the account's latest upstream request succeeded. */
	up: boolean;
	/** The latest answer no older than the stale limit. */
	quota: AccountQuota | null;
}

export interface QuotaReader {
	/** `null` when no enabled credential exists for the provider. */
	getQuota(provider: QuotaProvider, options?: GetQuotaOptions): Promise<ProviderQuota | null>;
	getAccountQuotas(options?: GetQuotaOptions): Promise<AccountQuotaResult[]>;
}

async function readStoredCredentials(directory: string): Promise<StoredCredential[]> {
	let names: string[];
	try {
		names = await readdir(directory);
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return [];
		throw error;
	}

	const records = await Promise.all(
		names
			.filter((name) => name.endsWith(".json"))
			.map(async (name): Promise<StoredCredential | null> => {
				try {
					const payload: unknown = JSON.parse(await readFile(join(directory, name), "utf8"));
					if (!isRecord(payload) || payload.disabled === true) return null;
					if (!isQuotaProvider(payload.type)) return null;
					if (typeof payload.access_token !== "string" || payload.access_token.length === 0) {
						return null;
					}
					return {
						provider: payload.type,
						account: name.slice(0, -".json".length),
						accessToken: payload.access_token,
						accountId:
							typeof payload.account_id === "string" && payload.account_id.length > 0
								? payload.account_id
								: null,
					};
				} catch {
					return null;
				}
			}),
	);
	return records.filter((record): record is StoredCredential => record !== null);
}

class UpstreamError extends Error {
	constructor(
		message: string,
		readonly retryAfterMs: number | null,
	) {
		super(message);
	}
}

/** Retry-After in delta seconds; these providers do not send HTTP dates. */
function retryAfterMs(value: string | null): number | null {
	const trimmed = value?.trim();
	return trimmed !== undefined && /^\d+$/.test(trimmed) ? Number(trimmed) * 1_000 : null;
}

/** Wait for a shared refresh; a caller's abort ends only its own wait. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

export function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	return signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
}

async function fetchAccountQuota(
	fetchImplementation: Fetch,
	credential: StoredCredential,
	signal: AbortSignal,
): Promise<AccountQuota> {
	const headers: Record<string, string> = {
		authorization: `Bearer ${credential.accessToken}`,
	};
	let url: string;
	if (credential.provider === "claude") {
		url = CLAUDE_USAGE_URL;
		headers["anthropic-beta"] = "oauth-2025-04-20";
		headers["content-type"] = "application/json";
	} else if (credential.provider === "codex") {
		url = CODEX_USAGE_URL;
		headers["content-type"] = "application/json";
		headers["user-agent"] = "codex-tui/0.149.1";
		if (credential.accountId !== null) headers["chatgpt-account-id"] = credential.accountId;
	} else {
		url = XAI_USAGE_URL;
		headers.accept = "*/*";
		headers["user-agent"] = "grok-pager/0.2.91 grok-shell/0.2.91";
		headers["x-grok-client-version"] = "0.2.91";
		headers["x-xai-token-auth"] = "xai-grok-cli";
	}

	const response = await fetchImplementation(url, { headers, signal });
	if (!response.ok) {
		throw new UpstreamError(
			`${credential.provider} quota request failed with HTTP ${response.status}`,
			retryAfterMs(response.headers.get("retry-after")),
		);
	}
	const payload: unknown = await response.json();
	if (credential.provider === "claude") return parseClaudeQuota(payload);
	return credential.provider === "codex" ? parseCodexQuota(payload) : parseXAIQuota(payload);
}

function highestUsage(quota: AccountQuota): number {
	return Math.max(...quota.windows.map((window) => window.usedPercent));
}

/** Report the least-used ready account, or the least-used account if none is ready. */
function selectAccountQuota(quotas: readonly AccountQuota[]): AccountQuota {
	const ready = quotas.filter((quota) => quota.ready);
	const candidates = ready.length > 0 ? ready : quotas;
	const selected = [...candidates].sort((left, right) => highestUsage(left) - highestUsage(right))[0];
	if (selected === undefined) {
		throw new Error("quota selection requires at least one account");
	}
	return selected;
}

interface AccountState {
	last: { quota: AccountQuota; fetchedAtMs: number } | null;
	up: boolean;
	failures: number;
	retryAtMs: number;
	refreshing: Promise<void> | null;
}

interface AccountReading {
	credential: StoredCredential;
	up: boolean;
	/** The last answer, if no older than the stale limit. */
	last: AccountState["last"];
}

export function createQuotaReader(options: QuotaReaderOptions): QuotaReader {
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
	const minBackoffMs = options.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
	const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
	const fetchImplementation = options.fetch ?? globalThis.fetch;
	const now = options.now ?? Date.now;
	// Keyed by credential file, so a refreshed token keeps the account's state.
	const accounts = new Map<string, AccountState>();

	function stateOf(credential: StoredCredential): AccountState {
		const key = `${credential.provider}/${credential.account}`;
		let state = accounts.get(key);
		if (state === undefined) {
			state = { last: null, up: false, failures: 0, retryAtMs: 0, refreshing: null };
			accounts.set(key, state);
		}
		return state;
	}

	/** Ask upstream unless the answer is fresh, the account is backing off, or a request is running. */
	function refresh(credential: StoredCredential, state: AccountState): Promise<void> {
		if (state.refreshing !== null) return state.refreshing;
		const current = now();
		if (state.last !== null && current - state.last.fetchedAtMs < cacheTtlMs) return Promise.resolve();
		if (current < state.retryAtMs) return Promise.resolve();

		state.refreshing = fetchAccountQuota(fetchImplementation, credential, AbortSignal.timeout(requestTimeoutMs))
			.then(
				(quota) => {
					state.last = { quota, fetchedAtMs: now() };
					state.up = true;
					state.failures = 0;
					state.retryAtMs = 0;
				},
				(error: unknown) => {
					state.up = false;
					state.failures += 1;
					const backoff = Math.min(maxBackoffMs, minBackoffMs * 2 ** (state.failures - 1));
					const requested = error instanceof UpstreamError ? (error.retryAfterMs ?? 0) : 0;
					state.retryAtMs = now() + Math.max(backoff, requested);
				},
			)
			.finally(() => {
				state.refreshing = null;
			});
		return state.refreshing;
	}

	async function readAccounts(
		credentials: readonly StoredCredential[],
		signal: AbortSignal | undefined,
	): Promise<AccountReading[]> {
		const entries = credentials.map((credential) => ({ credential, state: stateOf(credential) }));
		await untilAborted(Promise.all(entries.map(({ credential, state }) => refresh(credential, state))), signal);
		return entries.map(({ credential, state: { last, up } }) => {
			const usable = last !== null && now() - last.fetchedAtMs <= maxStaleMs;
			return { credential, up, last: usable ? last : null };
		});
	}

	return {
		async getQuota(provider, requestOptions = {}) {
			const credentials = (await readStoredCredentials(options.credentialDirectory)).filter(
				(credential) => credential.provider === provider,
			);
			if (credentials.length === 0) return null;

			const answers = (await readAccounts(credentials, requestOptions.signal)).flatMap(({ last }) =>
				last === null ? [] : [last],
			);
			if (answers.length === 0) {
				throw new Error(`${provider} quota request failed for every account`);
			}

			const quotas = answers.map(({ quota }) => quota);
			const selected = selectAccountQuota(quotas);
			return {
				provider,
				windows: selected.windows,
				readyAccounts: quotas.filter((account) => account.ready).length,
				totalAccounts: credentials.length,
				// The oldest answer used, so clients see how stale the report can be.
				fetchedAtMs: Math.min(...answers.map(({ fetchedAtMs }) => fetchedAtMs)),
			};
		},

		async getAccountQuotas(requestOptions = {}) {
			const credentials = await readStoredCredentials(options.credentialDirectory);
			return (await readAccounts(credentials, requestOptions.signal)).map(({ credential, up, last }) => ({
				provider: credential.provider,
				account: credential.account,
				up,
				quota: last?.quota ?? null,
			}));
		},
	};
}
