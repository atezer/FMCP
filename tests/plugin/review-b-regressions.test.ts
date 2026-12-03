/**
 * Regressions from the independent review of plugin slice B:
 * #2 underscore diagnostics on the success path, #3 style-sourced bindings in the score,
 * #4 default get_design_context size, #6 scan dedupe/budget, #7 dominantStyles, #8 slotSettings,
 * #9 grid styles failure, #11 unresolved texts.
 */
import { hostNode, solid, alias } from "./host";
import { loadPlugin, nodesOf } from "./harness";
import { loadUi } from "./ui-loader";

function rect(fields: Record<string, unknown> = {}) {
	return hostNode("RECTANGLE", { fills: [], strokes: [], effects: [], ...fields });
}

describe("#2 success path forwards every underscore diagnostic field", () => {
	it("keeps _previousStillRunningTotal / _previousStillRunningNow and future _fields; existing fields unchanged", () => {
		const win = loadUi();
		let resolved: any;
		win.__figmaPendingRequests.set("r1", { resolve: (r: any) => (resolved = r), timeoutId: null });
		win.onmessage({
			data: {
				pluginMessage: {
					type: "EXECUTE_CODE_RESULT",
					requestId: "r1",
					success: true,
					data: { result: 1 },
					_previousStillRunning: [{ elapsedMs: 5 }],
					_previousStillRunningTotal: 60,
					_previousStillRunningNow: 3,
					_someFutureDiagnostic: { a: 1 },
					notUnderscore: "dropped as before",
				},
			},
		});
		const out = JSON.parse(JSON.stringify(resolved));
		expect(out).toMatchObject({ success: true, data: { result: 1 }, _previousStillRunningTotal: 60, _previousStillRunningNow: 3, _someFutureDiagnostic: { a: 1 } });
		expect(out._previousStillRunning).toEqual([{ elapsedMs: 5 }]);
		expect(out.notUnderscore).toBeUndefined();
	});
});

describe("#3 VALIDATE_SCREEN score agrees with the violations list", () => {
	it("a fully styled screen has no violations, 100% fills AND is not penalised for 'unbound' tokens", async () => {
		const styledRects = Array.from({ length: 10 }, (_, i) => rect({ name: "r" + i, fills: [solid()], fillStyleId: "S:1" }));
		const styledTexts = Array.from({ length: 10 }, (_, i) => hostNode("TEXT", { name: "t" + i, characters: "x", fills: [solid()], fillStyleId: "S:2", textStyleId: "S:3" }));
		const screen = (kids: any[]) => hostNode("FRAME", { id: "90:1", fills: [], strokes: [], effects: [], layoutMode: "VERTICAL", layoutWrap: "NO_WRAP", itemSpacing: 0, paddingTop: 0, paddingBottom: 0, height: 100, children: kids });
		const h = loadPlugin();
		nodesOf(h)["90:1"] = screen([...styledRects, ...styledTexts]);
		await h.send({ type: "VALIDATE_SCREEN", requestId: "q", nodeId: "90:1", detailed: true });
		const res = h.last("VALIDATE_SCREEN_RESULT", "q");
		expect(res.violations).toEqual([]);
		expect(res.coverage.fills.pct).toBe(100);
		expect(res.breakdown.tokenBindingCoverage).toBeGreaterThanOrEqual(90); // 20 of 21 (the empty root frame has no style)
		// Same screen, but bound through variables: the score must be the same (style counts as bound).
		const boundRects = Array.from({ length: 10 }, (_, i) => rect({ name: "r" + i, fills: [solid()], boundVariables: { fills: [alias("V:1")] } }));
		const boundTexts = Array.from({ length: 10 }, (_, i) => hostNode("TEXT", { name: "t" + i, characters: "x", fills: [solid()], boundVariables: { fills: [alias("V:2")] }, textStyleId: "S:3" }));
		nodesOf(h)["90:1"] = screen([...boundRects, ...boundTexts]);
		await h.send({ type: "VALIDATE_SCREEN", requestId: "q2", nodeId: "90:1", detailed: true });
		const twin = h.last("VALIDATE_SCREEN_RESULT", "q2");
		expect(res.score).toBe(twin.score);
		expect(res.score).toBeGreaterThan(30); // was 30 (tokenBindingCoverage counted as 0)
	});

	it("a raw hardcoded fill is still a violation and still lowers the score", async () => {
		const h = loadPlugin();
		nodesOf(h)["90:2"] = hostNode("FRAME", { id: "90:2", fills: [], strokes: [], effects: [], layoutMode: "VERTICAL", layoutWrap: "NO_WRAP", itemSpacing: 0, paddingTop: 0, paddingBottom: 0, height: 100, children: [rect({ name: "raw", fills: [solid(0, 1, 0)] })] });
		await h.send({ type: "VALIDATE_SCREEN", requestId: "q", nodeId: "90:2" });
		const res = h.last("VALIDATE_SCREEN_RESULT", "q");
		expect(res.violations.map((v: any) => v.category)).toContain("HARDCODED_FILL");
		expect(res.breakdown.tokenBindingCoverage).toBe(0);
	});
});

describe("#4 default get_design_context size", () => {
	const make = () => {
		const kids = Array.from({ length: 300 }, (_, i) =>
			hostNode("FRAME", { id: "5:" + (i + 10), name: "child " + i, children: [hostNode("TEXT", { id: "6:" + (i + 10), name: "t", characters: "x" })] }),
		);
		return hostNode("FRAME", { id: "5:1", name: "Screen", children: kids });
	};
	const ctx = async (h: any, extra: Record<string, unknown> = {}) => {
		await h.send({ type: "GET_NODE_CONTEXT", requestId: "q", nodeId: "5:1", ...extra });
		return h.last("GET_NODE_CONTEXT_RESULT", "q");
	};

	it("default: no per-node markers, ONE top-level summary, size within 2% of the marker-free baseline", async () => {
		const h = loadPlugin();
		nodesOf(h)["5:1"] = make();
		const res = await ctx(h);
		const children = res.data.node.children;
		expect(children).toHaveLength(300);
		expect(children.some((c: any) => c.childCount !== undefined || c.truncatedAtDepth !== undefined)).toBe(false);
		expect(res.data._depthTruncated).toEqual({ depth: 1, nodes: 300 });
		const withSummary = JSON.stringify(res).length;
		const baseline = { ...res, data: { ...res.data } };
		delete baseline.data._depthTruncated;
		expect(withSummary).toBeLessThanOrEqual(Math.ceil(JSON.stringify(baseline).length * 1.02));
	});

	it("opt-in (truncationMarkers) and full verbosity keep the per-node markers", async () => {
		const h = loadPlugin();
		nodesOf(h)["5:1"] = make();
		const opt = await ctx(h, { truncationMarkers: true });
		expect(opt.data.node.children[0]).toMatchObject({ childCount: 1, truncatedAtDepth: true });
		const full = await ctx(h, { verbosity: "full" });
		expect(full.data.node.children[0]).toMatchObject({ childCount: 1, truncatedAtDepth: true });
	});

	it("nothing cut -> no _depthTruncated field at all", async () => {
		const h = loadPlugin();
		nodesOf(h)["5:1"] = hostNode("FRAME", { id: "5:1", name: "Leafy", children: [] });
		const res = await ctx(h);
		expect(res.data._depthTruncated).toBeUndefined();
	});
});

describe("#6 postExecuteScan with nested roots", () => {
	it("a child listed together with its parent is counted once", async () => {
		const h = loadPlugin();
		const child = rect({ id: "7:2", name: "bad", fills: [solid(1, 0, 0)] });
		const parent = hostNode("FRAME", { id: "7:1", fills: [], strokes: [], effects: [], layoutMode: "VERTICAL", children: [child] });
		nodesOf(h)["7:1"] = parent;
		nodesOf(h)["7:2"] = child;
		const { execute } = require("./harness");
		const res = await execute(h, "return { createdNodeIds: ['7:1', '7:2'] }");
		const scan = res._postExecuteScan || (res.data && res.data._postExecuteScan);
		expect(scan.violationsTotal).toBe(1);
	});
});

describe("#7 dominantStyles", () => {
	it("style ids are reported as styles, never as variableId", async () => {
		const h = loadPlugin();
		nodesOf(h)["8:1"] = hostNode("FRAME", { id: "8:1", fills: [], children: [rect({ fills: [solid()], fillStyleId: "S:9" })] });
		await h.send({ type: "CAPTURE_SCREENSHOT", requestId: "q", nodeId: "8:1", returnMode: "summary" });
		const s = h.last("CAPTURE_SCREENSHOT_RESULT", "q").summary;
		expect(s.dominantColors.every((c: any) => !String(c.variableId).startsWith("style:"))).toBe(true);
		expect(s.dominantStyles).toEqual([{ styleId: "S:9", usageCount: 1, source: "style" }]);
	});
});

describe("#9 grid styles failure does not fail GET_LOCAL_STYLES", () => {
	it("returns the other styles plus gridStylesError", async () => {
		const h = loadPlugin({
			getLocalPaintStylesAsync: async () => [],
			getLocalTextStylesAsync: async () => [],
			getLocalEffectStylesAsync: async () => [],
			getLocalGridStylesAsync: async () => {
				throw new Error("grid boom");
			},
		});
		await h.send({ type: "GET_LOCAL_STYLES", requestId: "q" });
		const res = h.last("GET_LOCAL_STYLES_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.data.gridStylesError).toBe("grid boom");
		expect(res.data.paintStyles).toEqual([]);
	});
});

describe("#5 two plugin windows: storage is re-read on a reconnect", () => {
	const { loadUiSim } = require("./ui-loader");
	const msgs = (ws: any, type: string) => ws.sent.filter((m: any) => m.type === type);
	function setup() {
		const env = loadUiSim({ 5454: { bridgeVersion: "1.0.0" } });
		env.run("initTokenInput()");
		env.advance(2000);
		env.elements["figma-token"].value = "DUMMY-TOKEN-ONE";
		env.elements["figma-token"].handlers.change();
		return env;
	}
	it("token cleared in the OTHER window: the reconnecting bridge is cleared, never given the stale token", () => {
		const env = setup();
		env.store.token = null; // the other window cleared clientStorage
		const first = env.openSockets()[0];
		first.ws.drop();
		env.advance(3000);
		const again = env.openSockets()[0];
		expect(again.ws).not.toBe(first.ws);
		expect(msgs(again.ws, "setToken")).toHaveLength(0);
		expect(msgs(again.ws, "clearToken")).toHaveLength(1);
		expect(env.elements["token-status"].textContent).toBe("Token yok");
	});
	it("token replaced in the other window: the reconnecting bridge gets the NEW token", () => {
		const env = setup();
		env.store.token = { token: "DUMMY-TOKEN-TWO", expiresAt: Date.now() + 86400000 };
		env.openSockets()[0].ws.drop();
		env.advance(3000);
		expect(msgs(env.openSockets()[0].ws, "setToken").map((m: any) => m.token)).toEqual(["DUMMY-TOKEN-TWO"]);
	});
	it("unchanged storage: the reconnecting bridge gets the same token", () => {
		const env = setup();
		env.openSockets()[0].ws.drop();
		env.advance(3000);
		expect(msgs(env.openSockets()[0].ws, "setToken").map((m: any) => m.token)).toEqual(["DUMMY-TOKEN-ONE"]);
	});
});
