import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
	CLAUDE_USAGE_URL,
	CODEX_USAGE_URL,
	DEFAULT_CACHE_TTL_MS,
	DEFAULT_MAX_STALE_MS,
	DEFAULT_MIN_BACKOFF_MS,
	XAI_USAGE_URL,
	createQuotaReader,
	type Fetch,
} from "../src/credentials.ts";
import { codexPayload, credentialDirectory } from "./fixtures.ts";

const codexAccounts = {
	"ready.json": { type: "codex", access_token: "ready-token", account_id: "ready-account" },
	"exhausted.json": { type: "codex", access_token: "exhausted-token", account_id: "exhausted-account" },
};

function countingFetch(respond: (url: string, headers: Headers) => Response | Promise<Response>) {
	const calls: { url: string; headers: Headers }[] = [];
	const fetch: Fetch = async (input, init) => {
		const call = { url: String(input), headers: new Headers(init?.headers) };
		calls.push(call);
		return respond(call.url, call.headers);
	};
	return { fetch, calls };
}

describe("credential reader", () => {
	test("reports the least-used ready account across the pool", async () => {
		await using dir = await credentialDirectory(codexAccounts);
		const { fetch, calls } = countingFetch((_url, headers) =>
			Response.json(
				headers.get("chatgpt-account-id") === "ready-account" ? codexPayload(5) : codexPayload(100, { allowed: false }),
			),
		);
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch, now: () => 123_456 });

		expect(await reader.getQuota("codex")).toEqual({
			provider: "codex",
			windows: [{ label: "7d", usedPercent: 5, resetAtMs: 1_788_454_137_000 }],
			readyAccounts: 1,
			totalAccounts: 2,
			fetchedAtMs: 123_456,
		});
		expect(calls).toHaveLength(2);
		expect(calls.every((call) => call.url === CODEX_USAGE_URL)).toBe(true);
	});

	test("falls back to the least-used account when none is ready", async () => {
		await using dir = await credentialDirectory(codexAccounts);
		const { fetch } = countingFetch((_url, headers) =>
			Response.json(
				headers.get("chatgpt-account-id") === "ready-account"
					? codexPayload(100)
					: codexPayload(80, { limitReached: true }),
			),
		);
		const quota = await createQuotaReader({ credentialDirectory: dir.path, fetch }).getQuota("codex");
		expect(quota?.readyAccounts).toBe(0);
		expect(quota?.windows[0]?.usedPercent).toBe(80);
	});

	test("asks each account at most once per TTL, shared with /metrics", async () => {
		await using dir = await credentialDirectory({ "a.json": codexAccounts["ready.json"] });
		let clock = 1_000;
		const { fetch, calls } = countingFetch(() => Response.json(codexPayload(5)));
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch, now: () => clock, cacheTtlMs: 15_000 });

		await reader.getQuota("codex");
		clock += 14_999;
		await reader.getQuota("codex");
		await reader.getAccountQuotas();
		expect(calls).toHaveLength(1);

		clock += 1;
		await reader.getAccountQuotas();
		await reader.getQuota("codex");
		expect(calls).toHaveLength(2);
	});

	test("concurrent callers share one upstream request per account", async () => {
		await using dir = await credentialDirectory(codexAccounts);
		const { fetch, calls } = countingFetch(async () => {
			await Bun.sleep(10);
			return Response.json(codexPayload(5));
		});
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch });

		await Promise.all([reader.getQuota("codex"), reader.getQuota("codex"), reader.getAccountQuotas()]);
		expect(calls).toHaveLength(2);
	});

	test("a failing account backs off exponentially, honouring a longer Retry-After", async () => {
		await using dir = await credentialDirectory({ "a.json": { type: "claude", access_token: "t" } });
		let clock = 1_000;
		let retryAfter = "0";
		const { fetch, calls } = countingFetch(
			() => new Response(null, { status: 429, headers: { "retry-after": retryAfter } }),
		);
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch, now: () => clock });
		const attempt = () => reader.getQuota("claude").catch(() => undefined);

		await attempt();
		await attempt();
		expect(calls).toHaveLength(1);

		clock += DEFAULT_MIN_BACKOFF_MS;
		await attempt();
		expect(calls).toHaveLength(2);
		clock += DEFAULT_MIN_BACKOFF_MS;
		await attempt();
		expect(calls).toHaveLength(2);
		clock += DEFAULT_MIN_BACKOFF_MS;
		retryAfter = "3600";
		await attempt();
		expect(calls).toHaveLength(3);

		clock += 3_599_999;
		await attempt();
		expect(calls).toHaveLength(3);
		clock += 1;
		await attempt();
		expect(calls).toHaveLength(4);
	});

	test("returns null without enabled credentials and skips unusable files", async () => {
		await using dir = await credentialDirectory({
			"disabled.json": { type: "codex", access_token: "t", disabled: true },
			"no-token.json": { type: "codex", access_token: "" },
			"other.json": { type: "kimi", access_token: "t" },
			"broken.json": "{not json",
			"notes.txt": "ignored",
		});
		const { fetch, calls } = countingFetch(() => Response.json(codexPayload(5)));
		expect(await createQuotaReader({ credentialDirectory: dir.path, fetch }).getQuota("codex")).toBeNull();
		expect(calls).toHaveLength(0);
	});

	test("a missing credential directory means no credentials", async () => {
		const { fetch } = countingFetch(() => Response.json(codexPayload(5)));
		const reader = createQuotaReader({ credentialDirectory: "/nonexistent/cliproxy-quota-test", fetch });
		expect(await reader.getQuota("claude")).toBeNull();
	});

	test("partial upstream failures still report the accounts that answered", async () => {
		await using dir = await credentialDirectory(codexAccounts);
		const { fetch } = countingFetch((_url, headers) =>
			headers.get("chatgpt-account-id") === "ready-account"
				? Response.json(codexPayload(30))
				: new Response("nope", { status: 401 }),
		);
		const quota = await createQuotaReader({ credentialDirectory: dir.path, fetch }).getQuota("codex");
		expect(quota).toMatchObject({ readyAccounts: 1, totalAccounts: 2 });
	});

	test("throws when every account fails, including malformed bodies", async () => {
		await using dir = await credentialDirectory(codexAccounts);
		for (const respond of [
			() => new Response(null, { status: 500 }),
			() => Response.json({ unexpected: true }),
			() => new Response("not json"),
		]) {
			const { fetch } = countingFetch(respond);
			await expect(createQuotaReader({ credentialDirectory: dir.path, fetch }).getQuota("codex")).rejects.toThrow(
				/failed for every account/,
			);
		}
	});

	test("times out a hung upstream", async () => {
		await using dir = await credentialDirectory({ "a.json": codexAccounts["ready.json"] });
		const fetch: Fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			});
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch, requestTimeoutMs: 50 });
		const started = performance.now();
		await expect(reader.getQuota("codex")).rejects.toThrow(/failed for every account/);
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	test("a caller abort ends its wait but not the shared upstream request", async () => {
		await using dir = await credentialDirectory({ "a.json": codexAccounts["ready.json"] });
		const answer = Promise.withResolvers<Response>();
		const { fetch, calls } = countingFetch(() => answer.promise);
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch });
		const controller = new AbortController();
		const pending = reader.getQuota("codex", { signal: controller.signal });
		await Bun.sleep(10);
		controller.abort();
		await expect(pending).rejects.toThrow();

		answer.resolve(Response.json(codexPayload(5)));
		expect((await reader.getQuota("codex"))?.windows[0]?.usedPercent).toBe(5);
		expect(calls).toHaveLength(1);
	});

	test("reports every account across providers, marking failures without throwing", async () => {
		await using dir = await credentialDirectory({
			...codexAccounts,
			"claude-main.json": { type: "claude", access_token: "claude-token" },
			"disabled.json": { type: "xai", access_token: "t", disabled: true },
		});
		const { fetch } = countingFetch((url, headers) => {
			if (url === CLAUDE_USAGE_URL) return Response.json({ seven_day: { utilization: 12 } });
			return headers.get("chatgpt-account-id") === "ready-account"
				? Response.json(codexPayload(5))
				: new Response(null, { status: 401 });
		});
		const results = await createQuotaReader({ credentialDirectory: dir.path, fetch }).getAccountQuotas();

		expect(results.sort((left, right) => left.account.localeCompare(right.account))).toEqual([
			{
				provider: "claude",
				account: "claude-main",
				up: true,
				quota: { ready: true, windows: [{ label: "7d", usedPercent: 12, resetAtMs: null }] },
			},
			{ provider: "codex", account: "exhausted", up: false, quota: null },
			{
				provider: "codex",
				account: "ready",
				up: true,
				quota: { ready: true, windows: [{ label: "7d", usedPercent: 5, resetAtMs: 1_788_454_137_000 }] },
			},
		]);
	});

	test("sends each provider's endpoint and token, and never other providers' tokens", async () => {
		await using dir = await credentialDirectory({
			"claude.json": { type: "claude", access_token: "claude-token" },
			"xai.json": { type: "xai", access_token: "xai-token" },
			"codex.json": { type: "codex", access_token: "codex-token" },
		});
		const { fetch, calls } = countingFetch((url) =>
			url === CLAUDE_USAGE_URL
				? Response.json({ five_hour: { utilization: 1 } })
				: Response.json({ creditUsagePercent: 2 }),
		);
		const reader = createQuotaReader({ credentialDirectory: dir.path, fetch });
		await reader.getQuota("claude");
		await reader.getQuota("xai");

		expect(calls.map((call) => [call.url, call.headers.get("authorization")])).toEqual([
			[CLAUDE_USAGE_URL, "Bearer claude-token"],
			[XAI_USAGE_URL, "Bearer xai-token"],
		]);
		expect(calls[0]?.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
		expect(calls[1]?.headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
	});

	describe("when a refresh fails after a success", () => {
		const oneCodex = { "a.json": codexAccounts["ready.json"] };

		async function readerAfterSuccess(dirPath: string) {
			let clock = 1_000;
			let failing = false;
			const { fetch } = countingFetch(() =>
				failing ? new Response("down", { status: 500 }) : Response.json(codexPayload(5)),
			);
			const reader = createQuotaReader({ credentialDirectory: dirPath, fetch, now: () => clock });
			const first = await reader.getQuota("codex");
			return {
				reader,
				first,
				advance: (ms: number) => {
					clock += ms;
				},
				fail: () => {
					failing = true;
				},
			};
		}

		test("serves the last good answer, and its age, when a refresh fails for every account", async () => {
			await using dir = await credentialDirectory(oneCodex);
			const { reader, first, advance, fail } = await readerAfterSuccess(dir.path);
			advance(DEFAULT_CACHE_TTL_MS);
			fail();

			const served = await reader.getQuota("codex");
			expect(served).toEqual(first);
			expect(served?.fetchedAtMs).toBe(1_000);
			expect(await reader.getAccountQuotas()).toEqual([
				{ provider: "codex", account: "a", up: false, quota: expect.objectContaining({ ready: true }) },
			]);
		});

		test("stops serving the last good answer once it is too old", async () => {
			await using dir = await credentialDirectory(oneCodex);
			const { reader, advance, fail } = await readerAfterSuccess(dir.path);
			advance(DEFAULT_MAX_STALE_MS + 1);
			fail();

			await expect(reader.getQuota("codex")).rejects.toThrow(/failed for every account/);
			expect((await reader.getAccountQuotas())[0]?.quota).toBeNull();
		});

		test("a provider whose credentials were removed is not served from memory", async () => {
			await using dir = await credentialDirectory(oneCodex);
			const { reader, advance, fail } = await readerAfterSuccess(dir.path);
			advance(DEFAULT_CACHE_TTL_MS);
			fail();
			await rm(join(dir.path, "a.json"));

			expect(await reader.getQuota("codex")).toBeNull();
		});
	});
});
