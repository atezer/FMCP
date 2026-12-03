/**
 * GET_NODE_CONTEXT payload: GRID layout hints (P1-4), instance variantSummary (P1-3),
 * mixed values (P0-7), depth truncation flags (E7) and unknown node types (C).
 */
import { hostNode } from "./host";
import { loadPlugin, nodesOf } from "./harness";

function ctx(h: any, nodeId: string, extra: Record<string, unknown> = {}) {
	return h.send({ type: "GET_NODE_CONTEXT", requestId: "q", nodeId, ...extra }).then(() => h.last("GET_NODE_CONTEXT_RESULT", "q"));
}

describe("GRID layout summary (P1-4)", () => {
	const grid = () =>
		hostNode("FRAME", {
			id: "1:1",
			layoutMode: "GRID",
			gridColumnCount: 3,
			gridRowCount: 2,
			gridColumnGap: 8,
			gridRowGap: 16,
			paddingLeft: 4,
			paddingTop: 4,
			paddingRight: 4,
			paddingBottom: 4,
			children: [],
		});
	it.each([
		["tailwind", ["grid", "grid-cols-3", "grid-rows-2", "gap-x-8", "gap-y-16"]],
		["react", ["grid", "gridTemplateColumns repeat(3, minmax(0, 1fr))", "columnGap 8", "rowGap 16"]],
		[null, ["grid", "columns 3", "rows 2", "gap 8/16"]],
	])("hint %s describes a grid, never flex", async (hint, parts) => {
		const h = loadPlugin();
		nodesOf(h)["1:1"] = grid();
		const res = await ctx(h, "1:1", { includeLayout: true, verbosity: "standard", outputHint: hint });
		const summary: string = res.data.node.layoutSummary;
		for (const p of parts as string[]) expect(summary).toContain(p);
		expect(summary).not.toContain("flex");
	});
	it("auto layout rows/columns keep the old flex hints", async () => {
		const h = loadPlugin();
		nodesOf(h)["1:1"] = hostNode("FRAME", { id: "1:1", layoutMode: "VERTICAL", itemSpacing: 8, children: [] });
		const res = await ctx(h, "1:1", { includeLayout: true, outputHint: "tailwind" });
		expect(res.data.node.layoutSummary).toBe("flex-col, gap-8");
	});
});

describe("instance variantSummary (P1-3)", () => {
	it("uses the property .value, not [object Object]", async () => {
		const h = loadPlugin();
		nodesOf(h)["2:1"] = hostNode("INSTANCE", {
			id: "2:1",
			componentProperties: { State: { type: "VARIANT", value: "Hover" }, "Label#1:2": { type: "TEXT", value: "Save" }, "Show#3:4": { type: "BOOLEAN", value: true } },
		});
		const res = await ctx(h, "2:1");
		expect(res.data.node.variantSummary).toBe("State=Hover, Label#1:2=Save, Show#3:4=true");
	});
});

describe("unknown node types (C)", () => {
	it("passes through with generic fields and children", async () => {
		const h = loadPlugin();
		const child = hostNode("HOLOGRAM_CHILD", { id: "3:2", name: "inner", width: 5, height: 6, children: [] });
		nodesOf(h)["3:1"] = hostNode("HOLOGRAM", { id: "3:1", name: "future", width: 10, height: 20, fills: [], children: [child] });
		const res = await ctx(h, "3:1", { depth: 1, verbosity: "standard" });
		expect(res.success).toBe(true);
		expect(res.data.node).toMatchObject({ id: "3:1", type: "HOLOGRAM", name: "future", width: 10, height: 20 });
		expect(res.data.node.children).toHaveLength(1);
		expect(res.data.node.children[0]).toMatchObject({ id: "3:2", type: "HOLOGRAM_CHILD" });
	});
});

describe("depth truncation (E7)", () => {
	function chain(levels: number) {
		let leaf: any = hostNode("FRAME", { id: `4:${levels}`, children: [] });
		for (let i = levels - 1; i >= 0; i--) leaf = hostNode("FRAME", { id: `4:${i}`, children: [leaf] });
		return leaf;
	}
	it("marks the cut node with childCount + truncatedAtDepth in full verbosity and reports a clamped depth", async () => {
		const h = loadPlugin();
		nodesOf(h)["4:0"] = chain(6);
		const res = await ctx(h, "4:0", { depth: 9, verbosity: "full" });
		expect(res.data.depthClamped).toEqual({ requested: 9, applied: 3 });
		let n = res.data.node;
		for (let i = 0; i < 3; i++) {
			expect(n.truncatedAtDepth).toBeUndefined();
			n = n.children[0];
		}
		expect(n.id).toBe("4:3");
		expect(n.truncatedAtDepth).toBe(true);
		expect(n.childCount).toBe(1);
		expect(n.children).toBeUndefined();
	});
	it("no depthClamped when depth is within the limit", async () => {
		const h = loadPlugin();
		nodesOf(h)["4:0"] = chain(2);
		const res = await ctx(h, "4:0", { depth: 3 });
		expect(res.data.depthClamped).toBeUndefined();
	});
});

describe("mixed values (P0-7)", () => {
	it("text: mixed fontName/size/lineHeight/styleId are reported as 'mixed' (not 'font not loaded'); per-range data is opt-in", async () => {
		const h = loadPlugin();
		const M = h.figma.mixed;
		const segs = [
			{ characters: "ab", start: 0, end: 2, fontName: { family: "A", style: "Regular" }, fontSize: 12 },
			{ characters: "c", start: 2, end: 3, fontName: { family: "A", style: "Bold" }, fontSize: 16 },
		];
		const getStyledTextSegments = jest.fn((_f: string[]) => segs);
		nodesOf(h)["5:1"] = hostNode("TEXT", { id: "5:1", characters: "abc", fontName: M, fontSize: M, lineHeight: M, textStyleId: M, getStyledTextSegments });
		const plain = await ctx(h, "5:1", { includeTypography: true });
		const n = plain.data.node;
		expect(n).toMatchObject({ fontName: "mixed", fontSize: "mixed", lineHeight: "mixed", textStyleId: "mixed" });
		expect(n.mixedFields).toEqual(["fontName", "fontSize", "lineHeight", "textStyleId"]);
		expect(n.incompleteReasons).toContain("mixed fontName");
		expect(n.incompleteReasons).not.toContain("font not loaded");
		expect(n.textSegments).toBeUndefined();
		expect(getStyledTextSegments).not.toHaveBeenCalled();

		const ranged = await ctx(h, "5:1", { includeTypography: true, textRanges: true });
		expect(ranged.data.node.textSegments).toEqual(segs);
		expect(getStyledTextSegments.mock.calls[0][0]).toEqual(expect.arrayContaining(["fontName", "fontSize", "lineHeight", "textStyleId", "fills"]));
	});
	it("a uniform text node has no mixedFields", async () => {
		const h = loadPlugin();
		nodesOf(h)["5:2"] = hostNode("TEXT", { id: "5:2", characters: "a", fontName: { family: "A", style: "R" }, fontSize: 12, lineHeight: { unit: "AUTO" }, textStyleId: "S:1" });
		const n = (await ctx(h, "5:2", { includeTypography: true })).data.node;
		expect(n.mixedFields).toBeUndefined();
		expect(n).toMatchObject({ fontSize: 12, textStyleId: "S:1" });
	});
	it("mixed corner radius and stroke weight say 'mixed' and give the per-corner / per-side values", async () => {
		const h = loadPlugin();
		const M = h.figma.mixed;
		nodesOf(h)["6:1"] = hostNode("RECTANGLE", {
			id: "6:1",
			fills: [],
			strokes: [],
			effects: [],
			cornerRadius: M,
			topLeftRadius: 4,
			topRightRadius: 8,
			bottomRightRadius: 4,
			bottomLeftRadius: 0,
			strokeWeight: M,
			strokeTopWeight: 1,
			strokeRightWeight: 2,
			strokeBottomWeight: 1,
			strokeLeftWeight: 2,
		});
		const n = (await ctx(h, "6:1", { includeVisual: true })).data.node;
		expect(n.cornerRadius).toBe("mixed");
		expect(n.cornerRadii).toEqual({ topLeftRadius: 4, topRightRadius: 8, bottomRightRadius: 4, bottomLeftRadius: 0 });
		expect(n.strokeWeight).toBe("mixed");
		expect(n.strokeWeights).toEqual({ strokeTopWeight: 1, strokeRightWeight: 2, strokeBottomWeight: 1, strokeLeftWeight: 2 });
		expect(n.mixedFields).toEqual(["cornerRadius", "strokeWeight"]);
	});
});
