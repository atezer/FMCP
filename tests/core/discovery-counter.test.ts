/** v1.10.2 — B10: discovery counter TTL (fake clock). */

import { DiscoveryCounter } from "../../src/core/discovery-counter";

describe("DiscoveryCounter TTL", () => {
	const TTL = 10 * 60 * 1000;
	let t = 1_000_000;
	const make = () => new DiscoveryCounter(8, 12, TTL, () => t);

	beforeEach(() => {
		t = 1_000_000;
	});

	it("12 reads in a row → BLOCKING flag", () => {
		const c = make();
		let last = c.track("figma_get_file_data");
		for (let i = 1; i < 12; i++) {
			t += 1000;
			last = c.track("figma_get_file_data");
		}
		expect(last.count).toBe(12);
		expect(last._DISCOVERY_BUDGET_EXCEEDED_BLOCKING).toBe(true);
	});

	it("an idle gap longer than the TTL restarts the count", () => {
		const c = make();
		for (let i = 0; i < 12; i++) {
			t += 1000;
			c.track("figma_get_file_data");
		}
		t += TTL + 60_000; // 11 minutes
		const r = c.track("figma_get_file_data");
		expect(r.count).toBe(1);
		expect(r._DISCOVERY_BUDGET_EXCEEDED_BLOCKING).toBeUndefined();
	});

	it("a gap shorter than the TTL keeps counting", () => {
		const c = make();
		for (let i = 0; i < 11; i++) {
			t += 1000;
			c.track("figma_get_file_data");
		}
		t += TTL - 1000;
		expect(c.track("figma_get_file_data").count).toBe(12);
	});

	it("snapshot()/getCount() also report 0 once the TTL has passed", () => {
		const c = make();
		c.track("figma_get_file_data");
		t += TTL + 1;
		expect(c.snapshot().count).toBe(0);
		expect(c.getCount()).toBe(0);
	});
});
