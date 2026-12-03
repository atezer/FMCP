/**
 * v1.10.3 (plugin side): EVERY failed reply of code.js carries the structured network fields
 * (networkStalled, api, waitedMs, restFallback?), not only the nine newer read handlers. The error text
 * is unchanged (an older bridge server matches on it). Also: the page-load budget scales with the
 * request's remaining time (E3).
 */
import * as vm from "vm";
import { loadPlugin } from "./harness";

type Any = any;

const hang = () => new Promise<never>(() => undefined);

async function call(h: Any, type: string, extra: Record<string, unknown> = {}): Promise<Any> {
	h.clear();
	await h.send({ type, requestId: "q", ...extra });
	return h.last(type + "_RESULT", "q");
}

/** Shrink every budget so a stall resolves in milliseconds. */
function fastBudgets(h: Any, ms = 40) {
	for (const k of Object.keys(h.ctx.FMCP_READ_BUDGETS)) h.ctx.FMCP_READ_BUDGETS[k] = ms;
}

describe("older handlers send the structured failure fields", () => {
	it.each([
		["GET_LOCAL_COMPONENTS", { currentPageOnly: false }],
		["GET_DOCUMENT_STRUCTURE", {}],
	])("%s: a stalled loadAllPagesAsync -> networkStalled + api + waitedMs, text unchanged", async (type, extra) => {
		const h = loadPlugin({ loadAllPagesAsync: hang, root: { name: "File", children: [] } });
		const res = await call(h, type, { ...extra, __fmcpDeadline: Date.now() + 1200 });
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/^Figma did not answer in time: loadAllPagesAsync did not resolve within \d+ ms/);
		expect(res).toMatchObject({ networkStalled: true, api: "loadAllPagesAsync" });
		expect(typeof res.waitedMs).toBe("number");
	});

	it("a write handler (SET_NODE_DESCRIPTION) with a stalled getNodeByIdAsync: fields + REST hint", async () => {
		const h = loadPlugin({ getNodeByIdAsync: hang });
		fastBudgets(h);
		const res = await call(h, "SET_NODE_DESCRIPTION", { nodeId: "9:9", description: "x" });
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/getNodeByIdAsync/);
		expect(res).toMatchObject({ networkStalled: true, api: "getNodeByIdAsync", waitedMs: 40 });
		expect(res.restFallback).toMatch(/\/v1\/files\/:key\/nodes/);
	});

	it("a connectivity rejection in an old handler keeps its exact text and gains the fields", async () => {
		const text = "Unable to establish connection to Figma after 10 seconds";
		const h = loadPlugin({
			getNodeByIdAsync: async () => {
				throw new Error(text);
			},
		});
		const res = await call(h, "SET_NODE_OPACITY", { nodeId: "9:9", opacity: 0.5 });
		expect(res.success).toBe(false);
		expect(res.error).toContain(text);
		expect(res).toMatchObject({ networkStalled: true, api: "getNodeByIdAsync" });
	});

	it("an ordinary failure (node not found) gets no network fields", async () => {
		const h = loadPlugin();
		const res = await call(h, "SET_NODE_OPACITY", { nodeId: "9:9", opacity: 0.5 });
		expect(res.success).toBe(false);
		expect(res.networkStalled).toBeUndefined();
		expect(res.api).toBeUndefined();
	});

	it("one failure is attributed once: the same text posted later gets nothing", async () => {
		const h = loadPlugin({ getNodeByIdAsync: hang });
		fastBudgets(h);
		const first = await call(h, "SET_NODE_DESCRIPTION", { nodeId: "9:9", description: "x" });
		expect(first.networkStalled).toBe(true);
		h.clear();
		h.figma.ui.postMessage({ type: "X_RESULT", requestId: "z", success: false, error: first.error });
		expect(h.last("X_RESULT", "z").networkStalled).toBeUndefined();
	});

	it("fields already on a reply are not overwritten and success replies are untouched", () => {
		const h = loadPlugin();
		h.clear();
		h.figma.ui.postMessage({ type: "Y_RESULT", requestId: "a", success: true, data: 1 });
		expect(h.last("Y_RESULT", "a")).toEqual({ type: "Y_RESULT", requestId: "a", success: true, data: 1 });
	});
});

describe("loadPage budget scales with the request's remaining time (E3)", () => {
	const budget = (h: Any, ms: number | null) =>
		vm.runInContext(
			ms === null ? "fmcpLoadPageBudget({})" : `fmcpLoadPageBudget({ __fmcpDeadline: Date.now() + ${ms} })`,
			h.ctx,
		) as number;

	it("fixed 15 s without a deadline, half of the remaining time in between, capped at loadPageMax", () => {
		const h = loadPlugin();
		expect(budget(h, null)).toBe(15000);
		expect(budget(h, 20000)).toBe(15000); // half = 10 s: never below the fixed budget
		const mid = budget(h, 100000);
		expect(mid).toBeGreaterThan(49000);
		expect(mid).toBeLessThanOrEqual(50000);
		expect(budget(h, 400000)).toBe(60000);
	});

	it("a slow first page load that takes longer than 15 s still succeeds inside a long deadline", async () => {
		// a 100 ms load against a (shrunk) fixed budget of 20 ms: the scaled budget lets it finish
		const slowPage: Any = { id: "0:2", type: "PAGE", name: "Far", loadAsync: () => new Promise((r) => setTimeout(r, 100)) };
		const h = loadPlugin();
		h.ctx.FMCP_READ_BUDGETS.loadPage = 20;
		h.ctx.FMCP_READ_BUDGETS.loadPageMax = 5000;
		const done = vm.runInContext(
			"(function (page, req) { return fmcpReadLoadPageOf(page, req); })",
			h.ctx,
		)(slowPage, { __fmcpDeadline: Date.now() + 4000 });
		await expect(done).resolves.toBe(slowPage);
	});
});
