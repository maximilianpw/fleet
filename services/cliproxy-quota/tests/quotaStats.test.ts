import { describe, expect, test } from "bun:test";
import { HOUR_MS, history, pools, rate, selectWindows, type Sample } from "../src/quotaStats.ts";

const now = 1_800_000_000_000;

function sample(overrides: Partial<Sample>): Sample {
	return {
		provider: "codex",
		account: "1",
		at: now,
		remaining: 50,
		resetAt: now + 24 * HOUR_MS,
		window: "7d",
		periodHours: 168,
		...overrides,
	};
}

describe("quota statistics model", () => {
	test("two observations 80% to 68% over an hour give a burn of 12 and an available forecast", () => {
		const [pool] = pools(
			[sample({ at: now - HOUR_MS, remaining: 80 }), sample({ at: now, remaining: 68 })],
			now,
			3,
			1,
		);
		expect(pool).toMatchObject({ provider: "codex", accountCount: 1, capacity: 100, remaining: 68, burn: 12, drain: 12 });
		expect(pool?.points).toEqual([
			{ at: now - HOUR_MS, value: 80 },
			{ at: now, value: 68 },
		]);
		expect(pool?.projection.available).toBe(true);
		expect(pool?.projection.emptyAt).toBe(now + Math.ceil(68 / (12 / HOUR_MS)));
		expect(pool?.projection.emptyAccounts).toEqual([{ name: "codex:1", at: now + Math.ceil(68 / (12 / HOUR_MS)) }]);
		expect(pool?.projection.refills[0]).toEqual({ at: now + 24 * HOUR_MS, value: 100 });
	});

	test("accounts count in proportion to their weight, relative to the largest", () => {
		const samples = [
			sample({ account: "pro", at: now - HOUR_MS, remaining: 10 }),
			sample({ account: "pro", at: now, remaining: 0 }),
			sample({ account: "plus", at: now - HOUR_MS, remaining: 100 }),
			sample({ account: "plus", at: now, remaining: 99 }),
		];
		const [pool] = pools(samples, now, 3, 1, new Map([["pro", 20]]));
		expect(pool).toMatchObject({ accountCount: 2, capacity: 105 });
		expect(pool?.burn).toBeCloseTo(10.05, 10);
		expect(pool?.remaining).toBeCloseTo(4.95, 10);
		expect(pool?.drain).toBeCloseTo(10.05 / 1.05, 10);
		expect(pool?.accounts.map(({ name, weight, share }) => ({ name, weight, share }))).toEqual([
			{ name: "codex:plus", weight: 1, share: 0.05 },
			{ name: "codex:pro", weight: 20, share: 1 },
		]);
		expect(pool?.points.map((point) => point.value)).toEqual([15, expect.closeTo(4.95, 10)]);
		expect(pool?.projection.points[0]).toEqual({ at: now, value: expect.closeTo(4.95, 10) });
		// Pro refills its whole 100; Plus, down to 75 after 24 hours at 1%/h, refills 25 of its own percent.
		expect(pool?.projection.refills[0]).toEqual({ at: now + 24 * HOUR_MS, value: expect.closeTo(100 + 25 * 0.05, 10) });
	});

	test("an account weighted 0 is not routed, so it is left out of the pool", () => {
		const [pool] = pools(
			[sample({ account: "1", remaining: 40 }), sample({ account: "2", remaining: 70 })],
			now,
			3,
			1,
			new Map([["2", 0]]),
		);
		expect(pool).toMatchObject({ accountCount: 1, capacity: 100, remaining: 40 });
	});

	test("an account with no sample inside the rate window is left out of the pool", () => {
		const [pool] = pools(
			[
				sample({ account: "1", at: now - HOUR_MS, remaining: 80 }),
				sample({ account: "1", at: now, remaining: 68 }),
				sample({ account: "2", at: now - 30 * HOUR_MS, remaining: 40 }),
				sample({ account: "2", at: now - 29 * HOUR_MS, remaining: 35 }),
			],
			now,
			3,
			1,
		);
		expect(pool).toMatchObject({ accountCount: 1, capacity: 100, remaining: 68, burn: 12, drain: 12 });
		expect(pool?.accounts.map((account) => account.name)).toEqual(["codex:1"]);
		expect(pool?.projection.available).toBe(true);
		expect(pool?.points.at(-1)).toEqual({ at: now, value: 68 });
	});

	test("a provider whose accounts are all silent is still reported", () => {
		const result = pools(
			[
				sample({ account: "2", at: now - 30 * HOUR_MS, remaining: 40 }),
				sample({ account: "2", at: now - 29 * HOUR_MS, remaining: 35 }),
			],
			now,
			3,
			1,
		);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({ accountCount: 1, remaining: 35, burn: null });
		expect(result[0]?.projection.available).toBe(false);
	});

	test("an account silent for exactly the rate window still counts", () => {
		const [pool] = pools(
			[
				sample({ account: "1", at: now - HOUR_MS, remaining: 80 }),
				sample({ account: "1", at: now, remaining: 68 }),
				sample({ account: "2", at: now - 4 * HOUR_MS, remaining: 40 }),
				sample({ account: "2", at: now - 3 * HOUR_MS, remaining: 35 }),
			],
			now,
			3,
			1,
		);
		expect(pool?.accountCount).toBe(2);
	});

	test("rates skip refills, reset crossings and window changes, and need five minutes of evidence", () => {
		expect(rate([sample({ at: now - 4 * 60_000, remaining: 60 }), sample({ remaining: 50 })], now, 3)).toBeNull();
		expect(rate([sample({ at: now - HOUR_MS, remaining: 10 }), sample({ remaining: 90 })], now, 3)).toBeNull();
		expect(
			rate([sample({ at: now - HOUR_MS, remaining: 60, window: "5h" }), sample({ remaining: 50 })], now, 3),
		).toBeNull();
		expect(
			rate([sample({ at: now - HOUR_MS, remaining: 60, resetAt: now - 1 }), sample({ remaining: 50, resetAt: now - 1 })], now, 3),
		).toBeNull();
	});

	test("reset timestamps a few seconds apart still count as the same window", () => {
		expect(
			rate(
				[sample({ at: now - HOUR_MS, remaining: 60, resetAt: now + HOUR_MS }), sample({ remaining: 50, resetAt: now + HOUR_MS + 2_000 })],
				now,
				3,
			),
		).toBe(10);
	});

	test("an unused window whose reset moves with the clock has a zero rate", () => {
		expect(
			rate(
				[
					sample({ at: now - HOUR_MS, remaining: 100, resetAt: now - HOUR_MS + 168 * HOUR_MS }),
					sample({ remaining: 100, resetAt: now + 168 * HOUR_MS }),
				],
				now,
				3,
			),
		).toBe(0);
	});

	test("an account without a known rate makes the provider rate and projection unavailable", () => {
		const [pool] = pools([sample({ account: "1" }), sample({ account: "2", at: now - HOUR_MS }), sample({ account: "2" })], now, 3, 1);
		expect(pool?.burn).toBeNull();
		expect(pool?.drain).toBeNull();
		expect(pool?.projection).toEqual({ available: false, points: [], refills: [], emptyAt: null, emptyAccounts: [] });
	});

	test("selects the longest recognized window per account and time", () => {
		const selected = selectWindows([
			sample({ window: "5h", periodHours: 5, remaining: 10 }),
			sample({ window: "7d", periodHours: 168, remaining: 70 }),
			sample({ window: "usage", periodHours: null, remaining: 99 }),
		]);
		expect(selected.map((entry) => entry.window)).toEqual(["7d"]);
	});

	test("history is keyed by provider and account, in time order", () => {
		expect(history([sample({ at: now }), sample({ at: now - 1 })])["codex:1"]?.map((entry) => entry.at)).toEqual([
			now - 1,
			now,
		]);
	});
});
