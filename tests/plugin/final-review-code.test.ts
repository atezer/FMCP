/**
 * Final review fixes, plugin sandbox side (real code.js in the vm harness, host-like mocks):
 * network budgets (O1), transfer cap (O2), SAVE_PREF whitelist (K1), text_segments range (K4),
 * SVG_STRING export and the stalled in-flight registry. No Figma, no network.
 */
import { loadPlugin, nodesOf, execute, sleep } from "./harness";

type Any = any;

const page: Any = { id: "0:1", type: "PAGE", name: "P", loadAsync: async () => undefined };
const never = () => new Promise(() => undefined);

async function call(h: Any, type: string, extra: Record<string, unknown> = {}): Promise<Any> {
	h.clear();
	await h.send({ type, requestId: "q", ...extra });
	return h.last(type + "_RESULT", "q");
}

/** Shrink the budgets so a stall resolves in milliseconds (the real values are seconds). */
function fastBudgets(h: Any, ms = 40) {
	for (const k of Object.keys(h.ctx.FMCP_READ_BUDGETS)) h.ctx.FMCP_READ_BUDGETS[k] = ms;
}

describe("network budgets (O1)", () => {
	it("a getNodeByIdAsync that never resolves answers with a structured networkStalled error", async () => {
		const h = loadPlugin({ getNodeByIdAsync: never });
		fastBudgets(h);
		const t0 = Date.now();
		const res = await call(h, "GET_DEV_RESOURCES", { nodeId: "9:9" });
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(res.success).toBe(false);
		expect(res.networkStalled).toBe(true);
		expect(res.api).toBe("getNodeByIdAsync");
		expect(res.waitedMs).toBe(40);
		expect(res.restFallback).toMatch(/\/v1\/files\/:key\/nodes/);
		expect(res.error).toMatch(/getNodeByIdAsync/);
	});

	it("getDevResourcesAsync stall carries the dev_resources REST hint and the node id", async () => {
		const h = loadPlugin();
		fastBudgets(h);
		nodesOf(h)["1:1"] = { id: "1:1", type: "FRAME", name: "F", parent: page, getDevResourcesAsync: never };
		const res = await call(h, "GET_DEV_RESOURCES", { nodeId: "1:1" });
		expect(res.networkStalled).toBe(true);
		expect(res.api).toBe("getDevResourcesAsync");
		expect(res.restFallback).toMatch(/dev_resources/);
		expect(res.nodeId).toBe("1:1");
	});

	it("page.loadAsync, exportAsync(JSON_REST_V1), getBytesAsync each have a budget", async () => {
		const h = loadPlugin();
		fastBudgets(h);
		const stuckPage: Any = { id: "0:2", type: "PAGE", name: "Far", loadAsync: never };
		nodesOf(h)["2:1"] = { id: "2:1", type: "FRAME", name: "F", parent: stuckPage, exportAsync: async () => ({}), getPluginData: () => "" };
		const a = await call(h, "GET_NODE_JSON", { nodeId: "2:1" });
		expect(a).toMatchObject({ success: false, networkStalled: true, api: "page.loadAsync" });

		nodesOf(h)["3:1"] = { id: "3:1", type: "FRAME", name: "F", parent: page, exportAsync: never };
		const b = await call(h, "GET_NODE_JSON", { nodeId: "3:1" });
		// the stall must not be re-worded as "export failed / format unsupported"
		expect(b).toMatchObject({ success: false, networkStalled: true, api: "exportAsync(JSON_REST_V1)" });
		expect(b.formatSupported).toBeUndefined();

		h.figma.getImageByHash = () => ({ getBytesAsync: never, getSizeAsync: async () => ({ width: 1, height: 1 }) });
		const c = await call(h, "GET_IMAGE_BYTES", { imageHash: "abc" });
		expect(c).toMatchObject({ success: false, networkStalled: true, api: "getBytesAsync" });
		expect(c.restFallback).toMatch(/images/);
	});

	it("a connectivity rejection keeps its message and gains the networkStalled fields", async () => {
		const h = loadPlugin({ getNodeByIdAsync: async () => { throw new Error("Unable to establish connection to Figma after 10 seconds"); } });
		const res = await call(h, "GET_NODE_JSON", { nodeId: "9:9" });
		expect(res.error).toBe("Unable to establish connection to Figma after 10 seconds");
		expect(res).toMatchObject({ success: false, networkStalled: true, api: "getNodeByIdAsync" });
	});

	it("other failures keep their text and get no networkStalled fields", async () => {
		const h = loadPlugin();
		const res = await call(h, "GET_NODE_JSON", { nodeId: "9:9" });
		expect(res).toMatchObject({ success: false, error: "Node not found: 9:9" });
		expect(res.networkStalled).toBeUndefined();
	});

	it("the budget is capped by the request deadline (stays below the UI timeout)", async () => {
		const h = loadPlugin({ getNodeByIdAsync: never });
		// real budgets, but a request whose deadline is 60 ms away: the structured error must come at ~60 ms
		h.ctx.FMCP_READ_UI_TIMEOUTS.GET_DEV_RESOURCES = h.ctx.FMCP_READ_DEADLINE_MARGIN_MS + 60;
		h.ctx.FMCP_READ_MIN_BUDGET_MS = 1;
		const t0 = Date.now();
		const res = await call(h, "GET_DEV_RESOURCES", { nodeId: "9:9" });
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(res.networkStalled).toBe(true);
		expect(res.waitedMs).toBeLessThanOrEqual(80);
		expect(res.waitedMs).toBeGreaterThanOrEqual(1);
	});

	it("a late result after the budget is ignored (one reply only, no unhandled rejection)", async () => {
		let release: Any;
		const slow = new Promise((_r, rej) => (release = rej));
		const h = loadPlugin({ getNodeByIdAsync: () => slow });
		fastBudgets(h, 20);
		await call(h, "GET_NODE_JSON", { nodeId: "9:9" });
		release(new Error("late failure"));
		await sleep(30);
		expect(h.posted.filter((m: Any) => m.type === "GET_NODE_JSON_RESULT")).toHaveLength(1);
	});

	it("other handlers (instantiate by node id) get the same budget on getNodeByIdAsync", async () => {
		const h = loadPlugin({ getNodeByIdAsync: never });
		fastBudgets(h);
		h.clear();
		await h.send({ type: "SET_NODE_DESCRIPTION", requestId: "d", nodeId: "9:9", description: "x" });
		const res = h.last("SET_NODE_DESCRIPTION_RESULT", "d");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/getNodeByIdAsync/);
	});

	it("a timed-out execute that never settles is marked stalled and evicted (no stillRunning forever)", async () => {
		const h = loadPlugin();
		h.ctx.FMCP_INFLIGHT_STALE_MS = 60;
		const first = await execute(h, "await new Promise(function(){}); return 1;", { timeout: 15 });
		expect(first.success).toBe(false);
		const second = await execute(h, "return 2;", { timeout: 1000 });
		expect(second._previousStillRunning[0]).toMatchObject({ stillRunning: true, timedOut: true });
		expect(second._previousStillRunningNow).toBe(1);
		await sleep(90);
		const third = await execute(h, "return 3;", { timeout: 1000 });
		// the stalled one is evicted before this execute starts: nothing is reported as still running
		expect(third._previousStillRunningNow === undefined || third._previousStillRunningNow === 0).toBe(true);
		const fourth = await execute(h, "return 4;", { timeout: 1000 });
		expect(fourth._previousStillRunningNow === undefined || fourth._previousStillRunningNow === 0).toBe(true);
	});
});

describe("transfer cap (O2)", () => {
	it("node_json above the cap is refused before it is sent, with sizeBytes and a hint", async () => {
		const h = loadPlugin();
		h.ctx.FMCP_READ_MAX_TRANSFER = 500;
		const big = { document: { id: "1:1", name: "x".repeat(2000), children: [] } };
		nodesOf(h)["1:1"] = { id: "1:1", type: "FRAME", name: "F", parent: page, exportAsync: async () => big };
		const res = await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(res.success).toBe(false);
		expect(res.tooLarge).toBe(true);
		expect(res.sizeBytes).toBeGreaterThan(2000);
		expect(res.limitBytes).toBe(500);
		expect(res.hint).toMatch(/children|REST/);
		expect(res.document).toBeUndefined();
	});

	it("node_json under the cap is unchanged", async () => {
		const h = loadPlugin();
		nodesOf(h)["1:1"] = { id: "1:1", type: "FRAME", name: "F", parent: page, exportAsync: async () => ({ document: { id: "1:1" } }) };
		const res = await call(h, "GET_NODE_JSON", { nodeId: "1:1" });
		expect(res.success).toBe(true);
		expect(res.data.document).toEqual({ id: "1:1" });
	});

	it("an image whose base64 would exceed the cap is refused (tooLarge, sizeBytes, hint)", async () => {
		const h = loadPlugin();
		h.ctx.FMCP_READ_MAX_TRANSFER = 1000;
		h.figma.getImageByHash = () => ({ getBytesAsync: async () => new Uint8Array(900), getSizeAsync: async () => ({ width: 3, height: 3 }) });
		const res = await call(h, "GET_IMAGE_BYTES", { imageHash: "abc" });
		expect(res.success).toBe(false);
		expect(res.tooLarge).toBe(true);
		expect(res.sizeBytes).toBe(900);
		expect(res.base64Bytes).toBe(1200);
		expect(res.hint).toBeTruthy();
		// raw size below the cap but base64 above: still refused; a small one passes
		h.figma.getImageByHash = () => ({ getBytesAsync: async () => new Uint8Array(30), getSizeAsync: async () => ({ width: 3, height: 3 }) });
		expect((await call(h, "GET_IMAGE_BYTES", { imageHash: "abc" })).success).toBe(true);
	});
});

describe("SAVE_PREF whitelist (K1)", () => {
	function withStore() {
		const store: Any = {};
		const h = loadPlugin({
			clientStorage: {
				getAsync: async (k: string) => (store[k] ? JSON.parse(JSON.stringify(store[k])) : undefined),
				setAsync: async (k: string, v: Any) => { store[k] = JSON.parse(JSON.stringify(v)); },
				deleteAsync: async () => undefined,
			},
		});
		return { h, store };
	}

	it("token-looking and unknown keys never reach storage", async () => {
		const { h, store } = withStore();
		await h.send({ type: "SAVE_PREF", key: "token", value: "DUMMY-TOKEN" });
		await h.send({ type: "SAVE_PREF", key: "figmaRestToken", value: "DUMMY-TOKEN" });
		await h.send({ type: "SAVE_PREF", key: "other", value: "x" });
		expect(store.fmcpPrefs).toBeUndefined();
	});

	it("whitelisted keys need the right type and range", async () => {
		const { h, store } = withStore();
		await h.send({ type: "SAVE_PREF", key: "advancedOpen", value: "yes" });
		await h.send({ type: "SAVE_PREF", key: "port", value: 80 });
		await h.send({ type: "SAVE_PREF", key: "port", value: 5460.5 });
		await h.send({ type: "SAVE_PREF", key: "host", value: "<script>" });
		expect(store.fmcpPrefs).toBeUndefined();
		await h.send({ type: "SAVE_PREF", key: "advancedOpen", value: true });
		await h.send({ type: "SAVE_PREF", key: "port", value: 5460 });
		await h.send({ type: "SAVE_PREF", key: "host", value: "localhost" });
		await h.send({ type: "SAVE_PREF", key: "host", value: "[::1]" });
		expect(store.fmcpPrefs).toEqual({ advancedOpen: true, port: 5460, host: "[::1]" });
	});

	it("LOAD_PREFS drops junk an older build stored, and a later save cleans it", async () => {
		const { h, store } = withStore();
		store.fmcpPrefs = { advancedOpen: true, token: "DUMMY-TOKEN", port: 5455 };
		h.clear();
		await h.send({ type: "LOAD_PREFS" });
		expect(h.last("PREFS_LOADED").prefs).toEqual({ advancedOpen: true, port: 5455 });
		await h.send({ type: "SAVE_PREF", key: "advancedOpen", value: false });
		expect(store.fmcpPrefs).toEqual({ advancedOpen: false, port: 5455 });
	});
});

describe("text_segments range (K4)", () => {
	it("end beyond the text is clamped and reported, not blamed on every field", async () => {
		const h = loadPlugin();
		nodesOf(h)["1:1"] = {
			id: "1:1", type: "TEXT", name: "t", parent: page, characters: "abc",
			getStyledTextSegments: (_f: string[], _s?: number, e?: number) => {
				if (e !== undefined && e > 3) throw new Error("Range outside of available characters");
				return [{ characters: "abc", start: 0, end: 3, fontSize: 12 }];
			},
		};
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1", end: 10, fields: ["fontSize", "fontName"] });
		expect(res.success).toBe(true);
		expect(res.data.fieldsUnavailable).toBeUndefined();
		expect(res.data.rangeClamped).toEqual({ end: { requested: 10, used: 3 } });
		expect(res.data.segments[0].fontSize).toBe(12);
	});

	it("end < start is a plain range error", async () => {
		const h = loadPlugin();
		nodesOf(h)["1:1"] = { id: "1:1", type: "TEXT", name: "t", parent: page, characters: "abcdef", getStyledTextSegments: () => [] };
		const res = await call(h, "GET_TEXT_SEGMENTS", { nodeId: "1:1", start: 4, end: 2 });
		expect(res).toMatchObject({ success: false, rangeError: true });
	});
});

describe("EXPORT with SVG_STRING", () => {
	it("returns the SVG as text (never through the base64 encoder); other formats unchanged", async () => {
		const h = loadPlugin();
		let seen: Any = null;
		nodesOf(h)["1:1"] = {
			id: "1:1", type: "FRAME", name: "F",
			exportAsync: async (settings: Any) => { seen = settings; return settings.format === "SVG_STRING" ? "<svg>é</svg>" : new Uint8Array([1, 2, 3]); },
		};
		h.figma.base64Encode = (b: Uint8Array) => {
			if (typeof b === "string") throw new Error("string passed to base64Encode");
			return Buffer.from(b).toString("base64");
		};
		const svg = await call(h, "BATCH_EXPORT_NODES", { nodeIds: ["1:1"], format: "SVG_STRING" });
		expect(svg.success).toBe(true);
		expect(svg.data.results[0]).toMatchObject({ nodeId: "1:1", format: "SVG_STRING", svg: "<svg>é</svg>", byteLength: 13 });
		expect(svg.data.results[0].base64).toBeUndefined();
		expect(seen.format).toBe("SVG_STRING");
		const png = await call(h, "BATCH_EXPORT_NODES", { nodeIds: ["1:1"], format: "PNG" });
		expect(png.data.results[0]).toMatchObject({ format: "PNG", base64: "AQID", byteLength: 3 });
		expect(png.data.results[0].svg).toBeUndefined();
	});
});
