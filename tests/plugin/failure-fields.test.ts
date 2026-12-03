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

	// fmcpPost is the real choke point; the harness's figma.ui.postMessage would bypass it (vacuous test).
	const post = (h: Any, m: Any) => {
		h.clear();
		vm.runInContext("fmcpPost(" + JSON.stringify(m) + ")", h.ctx);
		return h.last(m.type, m.requestId);
	};
	const remember = (h: Any, text: string, extra: Any) =>
		vm.runInContext("fmcpRememberExtra(" + JSON.stringify(text) + ", " + JSON.stringify(extra) + ")", h.ctx);
	const memorySize = (h: Any) => vm.runInContext("fmcpRecentExtras.length", h.ctx) as number;

	it("one failure is attributed once: the same text posted later gets nothing", async () => {
		const h = loadPlugin({ getNodeByIdAsync: hang });
		fastBudgets(h);
		const first = await call(h, "SET_NODE_DESCRIPTION", { nodeId: "9:9", description: "x" });
		expect(first.networkStalled).toBe(true);
		const again = post(h, { type: "X_RESULT", requestId: "z", success: false, error: first.error });
		expect(again.networkStalled).toBeUndefined();
		expect(memorySize(h)).toBe(0);
	});

	it("the same text is attributed ONCE through fmcpPost: first reply gets the fields, the second does not", () => {
		const h = loadPlugin();
		const text = "Figma did not answer in time: x did not resolve within 5 ms (network stall).";
		remember(h, text, { networkStalled: true, api: "x", waitedMs: 5 });
		expect(post(h, { type: "A_RESULT", requestId: "1", success: false, error: text })).toMatchObject({ networkStalled: true, api: "x" });
		expect(post(h, { type: "A_RESULT", requestId: "2", success: false, error: text }).networkStalled).toBeUndefined();
	});

	it("fields already on a reply are not overwritten; the remembered ones only fill gaps", () => {
		const h = loadPlugin();
		const text = "Figma did not answer in time: x did not resolve within 5 ms (network stall).";
		remember(h, text, { networkStalled: true, api: "x", waitedMs: 5 });
		const r = post(h, { type: "B_RESULT", requestId: "a", success: false, error: text, api: "own" });
		expect(r.api).toBe("own");
		expect(r.networkStalled).toBe(true);
		expect(r.waitedMs).toBe(5);
	});

	it("success replies are untouched", () => {
		const h = loadPlugin();
		remember(h, "Network timeout while loading things", { networkStalled: true, api: "x" });
		expect(post(h, { type: "Y_RESULT", requestId: "a", success: true, data: 1 })).toEqual({ type: "Y_RESULT", requestId: "a", success: true, data: 1 });
		expect(memorySize(h)).toBe(1);
	});

	describe("no leakage between requests (review O1)", () => {
		it("only genuine network stalls are remembered (nodeId / paints extras are not)", () => {
			const h = loadPlugin();
			remember(h, "Some ordinary failure text here", { nodeId: "1:2" });
			remember(h, "Another ordinary failure text", { networkStalled: false, api: "x" });
			expect(memorySize(h)).toBe(0);
			remember(h, "Network timeout while loading things", { networkStalled: true, api: "x" });
			expect(memorySize(h)).toBe(1);
		});

		it("A1: a stall swallowed by GET_IMAGE_BYTES (getSizeAsync) leaves no entry to stick to a later, unrelated failure", async () => {
			const image = {
				getBytesAsync: async () => new Uint8Array([137, 80, 78, 71]),
				getSizeAsync: async () => {
					throw new Error("Network timeout");
				},
			};
			const h = loadPlugin({ getImageByHash: () => image });
			h.clear();
			await h.send({ type: "GET_IMAGE_BYTES", requestId: "i1", imageHash: "h" });
			const ok = h.last("GET_IMAGE_BYTES_RESULT", "i1");
			expect(ok.success).toBe(true);
			expect(ok.data.sizeError).toBe("Network timeout");
			expect(memorySize(h)).toBe(0);
			const later = post(h, { type: "EXECUTE_CODE_RESULT", requestId: "e1", success: false, error: "TypeError: fetch failed: Network timeout (user code)" });
			expect(later.networkStalled).toBeUndefined();
			expect(later.api).toBeUndefined();
		});

		it("A2: a short remembered text ('Timed out') never matches a longer unrelated message", () => {
			const h = loadPlugin();
			remember(h, "Timed out", { networkStalled: true, api: "x" });
			const r = post(h, { type: "GET_LOCAL_COMPONENTS_RESULT", requestId: "g", success: false, error: "Page load Timed out after 3 retries" });
			expect(r.networkStalled).toBeUndefined();
			// an exact match of the short text still works
			expect(post(h, { type: "Q_RESULT", requestId: "q", success: false, error: "Timed out" }).networkStalled).toBe(true);
		});

		it("a long remembered text (>= 40 chars) still matches as a substring of a wrapped message", () => {
			const h = loadPlugin();
			const text = "Figma did not answer in time: getNodeByIdAsync did not resolve within 5 ms";
			remember(h, text, { networkStalled: true, api: "getNodeByIdAsync" });
			const r = post(h, { type: "W_RESULT", requestId: "w", success: false, error: "Error: " + text + " (retry later)" });
			expect(r).toMatchObject({ networkStalled: true, api: "getNodeByIdAsync" });
		});

		it("an exact match wins over an earlier, longer substring match", () => {
			const h = loadPlugin();
			const long = "Figma did not answer in time: first did not resolve within 5 ms";
			remember(h, long, { networkStalled: true, api: "newer-substring" });
			remember(h, "Network timeout", { networkStalled: true, api: "exact" });
			remember(h, long + " and more words after it", { networkStalled: true, api: "other" });
			expect(post(h, { type: "E_RESULT", requestId: "e", success: false, error: "Network timeout" }).api).toBe("exact");
		});

		it("annotation categories (GET_ANNOTATIONS) swallow a stall without leaving an entry", async () => {
			const h = loadPlugin({
				annotations: {
					getAnnotationCategoriesAsync: async () => {
						throw new Error("Unable to establish connection to Figma after 10 seconds");
					},
				},
				getNodeByIdAsync: async () => ({ id: "9:9", type: "FRAME", name: "n", annotations: [], children: [], parent: null }),
			});
			h.clear();
			await h.send({ type: "GET_ANNOTATIONS", requestId: "a1", nodeId: "9:9" });
			expect(memorySize(h)).toBe(0);
		});
	});

	describe("the last two swallowing catches forget the entry too (closing review K-a)", () => {
		it("postExecuteScan: a stalled getNodeByIdAsync on a created root leaves no entry", async () => {
			const h = loadPlugin({ getNodeByIdAsync: hang });
			fastBudgets(h);
			const done = vm.runInContext("(function (r) { return postExecuteScan(r); })", h.ctx)({ createdNodeIds: ["9:9"] });
			await done;
			expect(memorySize(h)).toBe(0);
		});

		it("INSTANTIATE_COMPONENT: a stalled importComponentByKeyAsync (fallback to local) leaves no entry", async () => {
			const h = loadPlugin({ importComponentByKeyAsync: hang, getNodeByIdAsync: async () => null });
			fastBudgets(h);
			h.clear();
			await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "i1", componentKey: "abc" });
			expect(memorySize(h)).toBe(0);
		});
	});

	describe("COMPONENT_ERROR carries the fields too (review K1)", () => {
		it("a stalled GET_COMPONENT reply gets networkStalled + api + waitedMs, and the entry is consumed", async () => {
			const h = loadPlugin({ getNodeByIdAsync: hang });
			fastBudgets(h);
			h.clear();
			await h.send({ type: "GET_COMPONENT", requestId: "c1", nodeId: "1:1" });
			const r = h.last("COMPONENT_ERROR", "c1");
			expect(r.error).toMatch(/getNodeByIdAsync/);
			expect(r).toMatchObject({ networkStalled: true, api: "getNodeByIdAsync", waitedMs: 40 });
			expect(memorySize(h)).toBe(0);
		});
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
