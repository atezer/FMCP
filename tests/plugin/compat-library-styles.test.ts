/**
 * GET_LOCAL_COMPONENTS (E17, E18, P1-5), SEARCH_LIBRARY_ASSETS (E20, E21),
 * GET_LOCAL_STYLES (P0-9), SET_TEXT_CONTENT (P1-13).
 */
import { host, hostNode, alias } from "./host";
import { loadPlugin, nodesOf } from "./harness";

function pageWith(byType: Record<string, any[]>) {
	return { id: "0:1", type: "PAGE", name: "P", children: [], findAllWithCriteria: (c: any) => c.types.flatMap((t: string) => byType[t] || []) };
}

describe("GET_LOCAL_COMPONENTS", () => {
	it("keeps variant axes complete beyond the 50-variant cap, prefers variantProperties and flags truncation", async () => {
		const h = loadPlugin();
		const sizes = ["S", "M", "L", "XL"];
		const variants = Array.from({ length: 60 }, (_, i) =>
			hostNode("COMPONENT", { id: "9:" + i, key: "vk" + i, name: "Size=" + sizes[i % 4] + ", Extra=a,b", description: "", width: 1, height: 1, variantProperties: { Size: sizes[i % 4], Extra: i >= 55 ? "late,value" : "a,b" } }),
		);
		const defs: any = { Size: { type: "VARIANT", defaultValue: "S", variantOptions: sizes }, Extra: { type: "VARIANT", defaultValue: "a,b", variantOptions: ["a,b", "late,value"] } };
		for (let i = 0; i < 104; i++) defs["T" + i + "#1:" + i] = { type: "TEXT", defaultValue: "x" };
		defs["T0#1:0"].description = "d";
		const set = hostNode("COMPONENT_SET", { id: "8:1", key: "sk", name: "Button", description: "", children: variants, componentPropertyDefinitions: defs, loadAsync: async () => undefined });
		const lone: any = {};
		for (let i = 0; i < 101; i++) lone["P" + i] = { type: "BOOLEAN", defaultValue: true };
		const comp = hostNode("COMPONENT", { id: "8:2", key: "ck", name: "Icon", description: "", width: 1, height: 1, parent: null, componentPropertyDefinitions: lone, loadAsync: async () => undefined });
		h.figma.currentPage = pageWith({ COMPONENT_SET: [set], COMPONENT: [comp] });
		h.clear();
		await h.send({ type: "GET_LOCAL_COMPONENTS", requestId: "q" });
		const res = h.last("GET_LOCAL_COMPONENTS_RESULT", "q");
		expect(res.success).toBe(true);
		const s = res.data.componentSets[0];
		expect(s.variants).toHaveLength(50);
		expect(s._truncated).toBe(true);
		expect(s._axesComplete).toBe(true);
		expect(s.variantAxes).toEqual([
			{ name: "Size", values: sizes },
			{ name: "Extra", values: ["a,b", "late,value"] },
		]);
		expect(s.variants[0].variantProperties).toEqual({ Size: "S", Extra: "a,b" }); // from the API, not name splitting
		expect(s._propertiesTruncated).toBe(true);
		expect(s._totalPropertyCount).toBe(106);
		expect(s.properties).toHaveLength(100);
		expect(s.properties[0]).toMatchObject({ name: "Size", type: "VARIANT", variantOptions: sizes });
		const c = res.data.components[0];
		expect(c._propertiesTruncated).toBe(true);
		expect(c._totalPropertyCount).toBe(101);
		expect(c.properties).toHaveLength(100);
	});

	it("falls back to name parsing and says axes may be incomplete when there are no definitions and the cap hit", async () => {
		const h = loadPlugin();
		const variants = Array.from({ length: 51 }, (_, i) => hostNode("COMPONENT", { id: "9:" + i, name: "Size=" + (i === 50 ? "Z" : "S"), description: "", width: 1, height: 1 }));
		const set = hostNode("COMPONENT_SET", { id: "8:1", key: "sk", name: "B", description: "", children: variants, loadAsync: async () => undefined });
		h.figma.currentPage = pageWith({ COMPONENT_SET: [set] });
		await h.send({ type: "GET_LOCAL_COMPONENTS", requestId: "q" });
		const s = h.last("GET_LOCAL_COMPONENTS_RESULT", "q").data.componentSets[0];
		expect(s._axesComplete).toBe(false);
		expect(s.variantAxes).toEqual([{ name: "Size", values: ["S"] }]);
		expect(s._propertiesTruncated).toBe(false);
	});
});

describe("SEARCH_LIBRARY_ASSETS", () => {
	function lib(counts: number[]) {
		const cols = counts.map((_, i) => ({ name: "c" + i, key: "ck" + i }));
		return {
			getAvailableLibraryVariableCollectionsAsync: async () => cols,
			getVariablesInLibraryCollectionAsync: async (key: string) => {
				const idx = Number(key.slice(2));
				return Array.from({ length: counts[idx] }, (_, i) => ({ name: `v${idx}-${i}`, key: `vk${idx}-${i}`, resolvedType: "COLOR" }));
			},
		};
	}
	it("flags a truncated variable list and the collections it never reached", async () => {
		const h = loadPlugin({ teamLibrary: lib([40, 5, 5]) });
		await h.send({ type: "SEARCH_LIBRARY_ASSETS", requestId: "q", assetTypes: ["variables"], limit: 25 });
		const d = h.last("SEARCH_LIBRARY_ASSETS_RESULT", "q").data;
		expect(d.variables).toHaveLength(25);
		expect(d.variablesTruncated).toBe(true);
		expect(d.variablesLimit).toBe(25);
		expect(d.unscannedVariableCollections).toBe(2);
	});
	it("does not claim truncation when everything fit exactly", async () => {
		const h = loadPlugin({ teamLibrary: lib([25]) });
		await h.send({ type: "SEARCH_LIBRARY_ASSETS", requestId: "q", assetTypes: ["variables"], limit: 25 });
		const d = h.last("SEARCH_LIBRARY_ASSETS_RESULT", "q").data;
		expect(d.variables).toHaveLength(25);
		expect(d.variablesTruncated).toBeUndefined();
	});
	it("counts instances whose component could not be read and flags a library scan cut at the limit", async () => {
		const h = loadPlugin();
		const remote = (key: string) => ({ key, name: key, description: "", remote: true, parent: null });
		const inst = (key: string | null) => hostNode("INSTANCE", { getMainComponentAsync: async () => { if (!key) throw new Error("gone"); return remote(key); } });
		h.figma.currentPage = pageWith({ INSTANCE: [inst(null), inst("a"), inst("b")] });
		await h.send({ type: "SEARCH_LIBRARY_ASSETS", requestId: "q", assetTypes: ["components"], limit: 1 });
		const d = h.last("SEARCH_LIBRARY_ASSETS_RESULT", "q").data;
		expect(d.libraryComponents).toHaveLength(1);
		expect(d.skippedInstances).toBe(1);
		expect(d.libraryComponentsTruncated).toBe(true);
	});
});

describe("GET_LOCAL_STYLES", () => {
	const GLASS = { type: "GLASS", visible: true, radius: 4, boundVariables: { radius: alias("V:1") }, refraction: 1, depth: 2, lightAngle: 3, lightIntensity: 4, dispersion: 5, splay: 6 };
	const NOISE = { type: "NOISE", visible: true, noiseType: "MONOTONE", futureField: { a: [1, 2] } };
	function setup() {
		const paint = host({ id: "S:p", name: "Brand", description: "d", key: "kp", remote: false, type: "PAINT", paints: [{ type: "GRADIENT_LINEAR", gradientStops: [] }], boundVariables: { paints: [alias("V:2")] } });
		const text = host({
			id: "S:t", name: "Body", description: "", key: "kt", remote: false, type: "TEXT",
			fontName: { family: "A", style: "Regular" }, fontSize: 16, letterSpacing: { unit: "PERCENT", value: 1 }, lineHeight: { unit: "PIXELS", value: 24 },
			textCase: "UPPER", textDecoration: "UNDERLINE", paragraphIndent: 2, paragraphSpacing: 8, listSpacing: 4, leadingTrim: "CAP_HEIGHT", textWrapStyle: "BALANCE", hangingPunctuation: true, hangingList: false,
			boundVariables: { fontSize: alias("V:3") },
		});
		const effect = host({ id: "S:e", name: "Fx", description: "", key: "ke", remote: false, type: "EFFECT", effects: [GLASS, NOISE] });
		const grid = host({ id: "S:g", name: "Grid", description: "", key: "kg", remote: false, type: "GRID", layoutGrids: [{ pattern: "COLUMNS", count: 12, gutterSize: 16 }] });
		const anim = host({ id: "S:a", name: "Anim", description: "", key: "ka", remote: false, type: "CUSTOM_ANIMATION", animationEntries: [{ kind: "x" }] });
		return loadPlugin({
			getLocalPaintStylesAsync: async () => [paint],
			getLocalTextStylesAsync: async () => [text],
			getLocalEffectStylesAsync: async () => [effect],
			getLocalGridStylesAsync: async () => [grid],
			getLocalCustomAnimationStylesAsync: async () => [anim],
		});
	}
	it("full detail copies every text-style field, binds, any effect type generically, grid and animation styles", async () => {
		const h = setup();
		await h.send({ type: "GET_LOCAL_STYLES", requestId: "q", verbosity: "full" });
		const d = h.last("GET_LOCAL_STYLES_RESULT", "q").data;
		expect(d.textStyles[0]).toMatchObject({
			id: "S:t", name: "Body", key: "kt", remote: false, fontSize: 16, textCase: "UPPER", textDecoration: "UNDERLINE", paragraphIndent: 2, paragraphSpacing: 8,
			listSpacing: 4, leadingTrim: "CAP_HEIGHT", textWrapStyle: "BALANCE", hangingPunctuation: true, hangingList: false,
			letterSpacing: { unit: "PERCENT", value: 1 }, lineHeight: { unit: "PIXELS", value: 24 }, boundVariables: { fontSize: { type: "VARIABLE_ALIAS", id: "V:3" } },
		});
		expect(d.effectStyles[0].effects).toEqual([GLASS, NOISE]); // incl. splay and unknown future fields
		expect(d.paintStyles[0]).toMatchObject({ paints: [{ type: "GRADIENT_LINEAR", gradientStops: [] }], boundVariables: { paints: [{ type: "VARIABLE_ALIAS", id: "V:2" }] } });
		expect(d.gridStyles[0]).toMatchObject({ id: "S:g", layoutGrids: [{ pattern: "COLUMNS", count: 12, gutterSize: 16 }] });
		expect(d.customAnimationStyles[0]).toMatchObject({ id: "S:a", animationEntries: [{ kind: "x" }] });
	});
	it("summary stays small: id + name only, plus the two new lists", async () => {
		const h = setup();
		await h.send({ type: "GET_LOCAL_STYLES", requestId: "q" });
		const d = h.last("GET_LOCAL_STYLES_RESULT", "q").data;
		expect(d.textStyles[0]).toEqual({ id: "S:t", name: "Body" });
		expect(d.gridStyles).toEqual([{ id: "S:g", name: "Grid" }]);
		expect(d.customAnimationStyles).toEqual([{ id: "S:a", name: "Anim" }]);
	});
	it("an older host without grid / animation style APIs still answers", async () => {
		const h = loadPlugin({ getLocalPaintStylesAsync: async () => [], getLocalTextStylesAsync: async () => [], getLocalEffectStylesAsync: async () => [] });
		await h.send({ type: "GET_LOCAL_STYLES", requestId: "q", verbosity: "full" });
		const d = h.last("GET_LOCAL_STYLES_RESULT", "q");
		expect(d.success).toBe(true);
		expect(d.data.gridStyles).toBeUndefined();
	});
});

describe("SET_TEXT_CONTENT (P1-13)", () => {
	function setup(loadFontAsync: any, extra: Record<string, unknown> = {}) {
		const h = loadPlugin({ loadFontAsync });
		const node: any = hostNode("TEXT", { id: "80:1", characters: "abcdef", fontName: h.figma.mixed, getRangeAllFontNames: jest.fn(() => [{ family: "A", style: "Regular" }, { family: "A", style: "Bold" }]), ...extra });
		nodesOf(h)["80:1"] = node;
		return { h, node };
	}
	it("loads every font of a mixed-font text before editing", async () => {
		const load = jest.fn(async () => undefined);
		const { h, node } = setup(load);
		await h.send({ type: "SET_TEXT_CONTENT", requestId: "q", nodeId: "80:1", text: "new" });
		const res = h.last("SET_TEXT_CONTENT_RESULT", "q");
		expect(res.success).toBe(true);
		expect(node.getRangeAllFontNames).toHaveBeenCalledWith(0, 6);
		expect(load).toHaveBeenCalledTimes(2);
		expect(load).toHaveBeenCalledWith({ family: "A", style: "Bold" });
		expect(node.characters).toBe("new");
		expect(res.node.fontsLoaded).toBe(2);
	});
	it("names missing fonts, leaves the text unchanged and does not throw on figma.mixed", async () => {
		const load = jest.fn(async (f: any) => {
			if (f.style === "Bold") throw new Error("missing");
		});
		const { h, node } = setup(load);
		await h.send({ type: "SET_TEXT_CONTENT", requestId: "q", nodeId: "80:1", text: "new" });
		const res = h.last("SET_TEXT_CONTENT_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toContain("A Bold");
		expect(res.missingFonts).toEqual([{ family: "A", style: "Bold" }]);
		expect(node.characters).toBe("abcdef");
	});
	it("single-font text still loads its one font", async () => {
		const load = jest.fn(async () => undefined);
		const h = loadPlugin({ loadFontAsync: load });
		nodesOf(h)["80:2"] = hostNode("TEXT", { id: "80:2", characters: "a", fontName: { family: "B", style: "Regular" } });
		await h.send({ type: "SET_TEXT_CONTENT", requestId: "q", nodeId: "80:2", text: "z" });
		expect(h.last("SET_TEXT_CONTENT_RESULT", "q").success).toBe(true);
		expect(load).toHaveBeenCalledWith({ family: "B", style: "Regular" });
	});
});
