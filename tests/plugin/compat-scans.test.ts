/**
 * DS-compliance scans: postExecuteScan (P1-2), summary builder (E11-E13), VALIDATE_SCREEN (P1-1, E15, E16).
 */
import { hostNode, alias, solid } from "./host";
import { loadPlugin, nodesOf, execute } from "./harness";

const GRAD = { type: "GRADIENT_LINEAR", visible: true, gradientStops: [], gradientTransform: [[1, 0, 0], [0, 1, 0]] };
const bvAlias = (id: string) => ({ boundVariables: { color: alias(id) } });

function rect(fields: Record<string, unknown> = {}) {
	return hostNode("RECTANGLE", { fills: [], strokes: [], effects: [], ...fields });
}

describe("postExecuteScan", () => {
	function setupTree() {
		const h = loadPlugin();
		const nodes = [
			rect({ name: "A unbound", fills: [solid()] }),
			rect({ name: "B styled", fills: [solid()], fillStyleId: "S:1" }),
			rect({ name: "C bound", fills: [solid()], boundVariables: { fills: [alias("V:1")] } }),
			rect({ name: "D paint-bound + gradient", fills: [GRAD, solid(1, 0, 0, bvAlias("V:2"))] }),
			rect({ name: "E image", fills: [{ type: "IMAGE", visible: true }] }),
			rect({ name: "F index aligned", fills: [solid(), solid()], boundVariables: { fills: [alias("V:3"), undefined] } }),
			hostNode("TEXT", { name: "G styled", characters: "a", textStyleId: "S:T", fills: [] }),
			hostNode("TEXT", { name: "H variables", characters: "b", textStyleId: "", boundVariables: { fontSize: alias("V:4") }, fills: [] }),
			hostNode("TEXT", { name: "I mixed all styled", characters: "c", textStyleId: loadPluginMixed(h), fills: [], getStyledTextSegments: () => [{ textStyleId: "S:1" }, { textStyleId: "S:2" }] }),
			hostNode("TEXT", { name: "J none", characters: "d", textStyleId: "", fills: [] }),
			hostNode("TEXT", { name: "K mixed partial", characters: "e", textStyleId: loadPluginMixed(h), fills: [], getStyledTextSegments: () => [{ textStyleId: "S:1" }, { textStyleId: "" }] }),
			hostNode("HOLOGRAM", { name: "L future", fills: [solid()], children: [rect({ name: "M inside future", fills: [solid()] })] }),
		];
		const root = hostNode("FRAME", { id: "50:1", name: "root", fills: [], children: nodes });
		nodesOf(h)["50:1"] = root;
		return { h, root, nodes };
	}
	function loadPluginMixed(h: any) {
		return h.figma.mixed;
	}

	it("counts per paint: style-sourced, bound, non-solid and typography-variable nodes are not violations", async () => {
		const { h } = setupTree();
		const res = await execute(h, "return { createdNodeIds: ['50:1'] };");
		const scan = res._postExecuteScan;
		const byName = scan.violations.map((v: any) => `${v.category}:${v.nodeName}`).sort();
		expect(byName).toEqual(
			[
				"UNBOUND_FILL:A unbound",
				"UNBOUND_FILL:F index aligned",
				"UNBOUND_TEXTSTYLE:J none",
				"UNBOUND_TEXTSTYLE:K mixed partial",
				"UNBOUND_FILL:L future",
				"UNBOUND_FILL:M inside future",
			].sort(),
		);
		expect(scan.violationsTotal).toBe(6);
		expect(scan.passed).toBe(false);
		expect(scan.violationsCapped).toBeUndefined();
	});

	it("reports the real violation count when the list is capped, and the node cap", async () => {
		const h = loadPlugin();
		const many = Array.from({ length: 30 }, (_, i) => rect({ name: "r" + i, fills: [solid()] }));
		nodesOf(h)["51:1"] = hostNode("FRAME", { id: "51:1", fills: [], children: many });
		const res = await execute(h, "return { createdNodeIds: ['51:1'] };");
		const scan = res._postExecuteScan;
		expect(scan.violationCount).toBe(10);
		expect(scan.violationsTotal).toBe(30);
		expect(scan.violationsCapped).toBe(true);
		expect(scan.hint).toContain("30");

		const big = Array.from({ length: 600 }, () => rect({ fills: [] }));
		nodesOf(h)["52:1"] = hostNode("FRAME", { id: "52:1", fills: [], children: big });
		const res2 = await execute(h, "return { createdNodeIds: ['52:1'] };");
		expect(res2._postExecuteScan).toMatchObject({ nodesCapped: true, nodesCappedRoots: 1, maxNodesPerRoot: 500 });
		expect(res2._postExecuteScan.nodesNotScanned).toBeGreaterThan(0);
		expect(res2._postExecuteScan.passed).toBe(true);
	});
});

describe("summary builder (CAPTURE_SCREENSHOT returnMode summary)", () => {
	it("flags every self-imposed cap with numbers and treats styles / non-solid paints correctly", async () => {
		const h = loadPlugin();
		const M = h.figma.mixed;
		const deep = hostNode("FRAME", {
			name: "chain",
			fills: [],
			children: [hostNode("FRAME", { fills: [], children: [hostNode("FRAME", { fills: [], children: [hostNode("FRAME", { fills: [], children: [rect()] })] })] })],
		});
		const colored = Array.from({ length: 7 }, (_, i) => rect({ fills: [solid()], boundVariables: { fills: [alias("V:" + i)] } }));
		const filler = Array.from({ length: 16 }, () => rect({ fills: [] }));
		const styled = rect({ fills: [solid()], fillStyleId: "S:9" });
		const grad = rect({ fills: [GRAD] });
		const text = hostNode("TEXT", { characters: "t", textStyleId: M, fills: [] });
		const root = hostNode("FRAME", { id: "60:1", fills: [], children: [deep, ...colored, ...filler, styled, grad, text] });
		nodesOf(h)["60:1"] = root;
		await h.send({ type: "CAPTURE_SCREENSHOT", requestId: "q", nodeId: "60:1", returnMode: "summary" });
		const s = h.last("CAPTURE_SCREENSHOT_RESULT", "q").summary;
		expect(s.truncation.scanDepth).toEqual({ limit: 3, nodesCut: 1, unscannedChildren: 1 });
		expect(s.truncation.sectionChildrenOmitted).toBe(root.children.length - 20);
		expect(s.truncation.dominantColors).toEqual({ shown: 6, total: 8 }); // 5 of 7 variables + the 1 style (listed separately)
		expect(s.dominantColors.every((c: any) => !String(c.variableId).startsWith("style:"))).toBe(true);
		expect(s.dominantStyles).toEqual([{ styleId: "S:9", usageCount: 1, source: "style" }]);
		expect(s.sections.omitted).toBe(root.children.length - 20);
		expect(s.nonSolidFills).toBe(1);
		expect(s.dominantColors.some((c: any) => c.variableId === "<hardcoded>")).toBe(false);
		expect(s.textRoles).toEqual([{ styleId: "mixed", count: 1, samples: ["t"] }]);
	});
});

describe("VALIDATE_SCREEN", () => {
	it("is style/paint/typography-aware, evaluates SLOT, resolves instances only asynchronously", async () => {
		const h = loadPlugin();
		const syncMainComponent = jest.fn(() => {
			throw new Error("sync mainComponent is not allowed in dynamic-page");
		});
		const instance = hostNode("INSTANCE", { fills: [], strokes: [], effects: [], layoutMode: "NONE", getMainComponentAsync: async () => ({ remote: true }), mainComponent: { __getter: syncMainComponent } });
		Object.defineProperty(instance, "mainComponent", { get: syncMainComponent, configurable: true });
		const glass = { type: "GLASS", visible: true, splay: 1, boundVariables: { radius: alias("V:9") } };
		const children = [
			rect({ name: "styled", fills: [solid()], fillStyleId: "S:1", effects: [glass] }),
			rect({ name: "gradient", fills: [GRAD] }),
			rect({ name: "hardcoded", fills: [solid(0, 1, 0)] }),
			rect({ name: "stroke styled", strokes: [solid()], strokeStyleId: "S:2" }),
			hostNode("TEXT", { name: "t-vars", characters: "x", textStyleId: "", boundVariables: { fontSize: alias("V:1") }, fills: [solid(0, 0, 0, bvAlias("V:2"))] }),
			hostNode("TEXT", { name: "t-mixed", characters: "xy", textStyleId: h.figma.mixed, fills: h.figma.mixed, getStyledTextSegments: (f: string[]) => f.includes("fills") ? [{ fills: [solid(0, 0, 0, bvAlias("V:2"))], fillStyleId: "" }] : [{ textStyleId: "S:1" }, { textStyleId: "S:2" }] }),
			hostNode("SLOT", { name: "slot", fills: [], strokes: [], effects: [], layoutMode: "NONE", children: [] }),
			hostNode("HOLOGRAM", { name: "future", children: [hostNode("TEXT", { characters: "z", textStyleId: "S:3", fills: [] })] }),
			instance,
		];
		nodesOf(h)["70:1"] = hostNode("FRAME", { id: "70:1", fills: [], strokes: [], effects: [], layoutMode: "VERTICAL", layoutWrap: "NO_WRAP", itemSpacing: 0, paddingTop: 0, paddingBottom: 0, height: 100, children });
		await h.send({ type: "VALIDATE_SCREEN", requestId: "q", nodeId: "70:1", detailed: true });
		const res = h.last("VALIDATE_SCREEN_RESULT", "q");
		expect(res.success).toBe(true);
		expect(syncMainComponent).not.toHaveBeenCalled();
		expect(res.breakdown.libraryInstanceCount).toBe(1);
		const cats = res.violations.map((v: any) => `${v.category}:${v.nodeName}`);
		expect(cats).toContain("HARDCODED_FILL:hardcoded");
		expect(cats).toContain("NO_AUTO_LAYOUT:slot");
		expect(cats.filter((c: string) => c.startsWith("HARDCODED_FILL"))).toEqual(["HARDCODED_FILL:hardcoded"]);
		expect(res.coverage.fills).toMatchObject({ bound: 2, total: 3, viaStyle: 1 }); // styled (style) + t-vars (paint-bound) + hardcoded
		expect(res.coverage.nonSolidPaints).toEqual({ GRADIENT_LINEAR: 1 });
		expect(res.coverage.strokes).toMatchObject({ bound: 1, total: 1, viaStyle: 1 });
		expect(res.coverage.effects).toEqual({ bound: 1, viaStyle: 0, unbound: 0, total: 1 });
		expect(res.coverage.textStyle).toMatchObject({ viaTypographyVariables: 1, hardcoded: 0 });
		expect(res.coverage.textStyle.withStyle).toBe(3); // variables + mixed-styled + styled in unknown node
		expect(res.coverage.textColor).toMatchObject({ bound: 2, total: 2 });
		expect(res.breakdown.totalFrames).toBeGreaterThanOrEqual(3); // root, slot, instance counted as frames
		expect(res.violationsTotal).toBe(res.violations.length);
		expect(res.capped).toBeUndefined();
	});

	it("overflow ignores hidden and absolute children and is skipped for WRAP / GRID", async () => {
		const h = loadPlugin();
		const base = { fills: [], strokes: [], effects: [], paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0, itemSpacing: 10, clipsContent: false };
		const kids = [
			rect({ height: 40, width: 40 }),
			rect({ height: 500, width: 500, visible: false }),
			rect({ height: 500, width: 500, layoutPositioning: "ABSOLUTE" }),
			rect({ height: 40, width: 40 }),
		];
		nodesOf(h)["71:1"] = hostNode("FRAME", { id: "71:1", layoutMode: "VERTICAL", layoutWrap: "NO_WRAP", height: 100, width: 100, ...base, children: kids });
		nodesOf(h)["71:2"] = hostNode("FRAME", { id: "71:2", layoutMode: "HORIZONTAL", layoutWrap: "WRAP", height: 100, width: 100, ...base, children: kids });
		nodesOf(h)["71:3"] = hostNode("FRAME", { id: "71:3", layoutMode: "GRID", height: 100, width: 100, ...base, children: kids });
		await h.send({ type: "VALIDATE_SCREEN", requestId: "a", nodeId: "71:1" });
		expect(h.last("VALIDATE_SCREEN_RESULT", "a").overflow).toMatchObject({ axis: "VERTICAL", contentSize: 90, overflowPx: -10 });
		await h.send({ type: "VALIDATE_SCREEN", requestId: "b", nodeId: "71:2" });
		const b = h.last("VALIDATE_SCREEN_RESULT", "b");
		expect(b.overflow).toBeNull();
		expect(b.overflowSkippedReason).toBe("WRAP");
		await h.send({ type: "VALIDATE_SCREEN", requestId: "c", nodeId: "71:3" });
		expect(h.last("VALIDATE_SCREEN_RESULT", "c").overflowSkippedReason).toBe("GRID");
	});

	it("reports the node-walk cap, the real violation total and sample caps", async () => {
		const h = loadPlugin();
		const kids = Array.from({ length: 5100 }, () => rect({ fills: [solid()] }));
		nodesOf(h)["72:1"] = hostNode("FRAME", { id: "72:1", fills: [], strokes: [], effects: [], layoutMode: "VERTICAL", children: kids });
		await h.send({ type: "VALIDATE_SCREEN", requestId: "q", nodeId: "72:1", detailed: true });
		const res = h.last("VALIDATE_SCREEN_RESULT", "q");
		expect(res.capped).toBe(true);
		expect(res.maxNodesWalked).toBe(5000);
		expect(res.nodesNotWalked).toBeGreaterThan(0);
		expect(res.violationCapped).toBe(true);
		expect(res.violationCount).toBe(20);
		expect(res.violationsTotal).toBe(4999);
		expect(res.samplesCapped).toMatchObject({ limit: 8, hardcodedHex: true });
	});
});
