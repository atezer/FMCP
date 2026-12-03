/**
 * Plugin-side code builders for dynamic-page (v1.10.2): the generated code parses, contains
 * no sync-only API, and behaves correctly against a small mocked `figma` object.
 */
import {
	BIND_PROPERTIES,
	buildBindVariableCode,
	buildEnumerateLibraryComponentsCode,
	buildImportStyleCode,
	buildScrollBehaviorCode,
	findSyncOnlyApis,
} from "../../src/core/plugin-code";
import { buildCreateFrameCode } from "../../src/core/create-code";

/** Runs generated code (an async function body) against a mocked figma. */
async function run(code: string, figma: unknown): Promise<any> {
	// eslint-disable-next-line no-new-func
	const fn = new Function("figma", `return (async () => {${code}})();`);
	return fn(figma);
}

function parses(code: string): void {
	// eslint-disable-next-line no-new-func
	expect(() => new Function(`return (async () => {${code}})();`)).not.toThrow();
}

describe("sync-only API detector (one list: SYNC_ONLY_APIS of code-warnings)", () => {
	it("flags the dynamic-page offenders", () => {
		expect(findSyncOnlyApis("node.fillStyleId = s.id")).toContain("fillStyleId=");
		expect(findSyncOnlyApis("n.effectStyleId=x")).toContain("effectStyleId=");
		expect(findSyncOnlyApis("figma.getNodeById(id)")).toContain("getNodeById");
		expect(findSyncOnlyApis("figma.root.findAll")).toEqual([]);
		expect(findSyncOnlyApis("i.mainComponent.name")).toContain("mainComponent");
		expect(findSyncOnlyApis("figma.currentPage = p")).toContain("currentPage=");
		expect(findSyncOnlyApis("figma.variables.getVariableById('a')")).toContain("getVariableById");
	});
	it("also covers what the old second list missed", () => {
		// figma.root.find* without loadAllPagesAsync, vectorNetwork=, consumers, setRange*, importVariableByKey
		expect(findSyncOnlyApis("figma.root.findAll(n => n.type === 'TEXT')")).toContain("rootFind");
		expect(findSyncOnlyApis("await figma.loadAllPagesAsync(); figma.root.findAll(n => true)")).toEqual([]);
		expect(findSyncOnlyApis("n.vectorNetwork = v")).toContain("vectorNetwork=");
		expect(findSyncOnlyApis("const c = s.consumers;")).toContain("consumers");
		expect(findSyncOnlyApis("t.setRangeTextStyleId(0, 1, id)")).toContain("setRangeTextStyleId");
		expect(findSyncOnlyApis("figma.variables.importVariableByKey('k')")).toContain("importVariableByKey");
		expect(findSyncOnlyApis("i.masterComponent")).toContain("masterComponent");
	});
	it("ignores comments and string contents", () => {
		expect(findSyncOnlyApis("// figma.getNodeById(id)\nconst m = 'figma.getNodeById(id)';")).toEqual([]);
	});
	it("does not flag the async forms or comparisons", () => {
		const ok =
			"await figma.getNodeByIdAsync(id); await n.setFillStyleIdAsync(i); if (n.fillStyleId === x) {} await i.getMainComponentAsync(); await figma.getStyleByIdAsync(s)";
		expect(findSyncOnlyApis(ok)).toEqual([]);
	});
});

describe("buildImportStyleCode", () => {
	const variants = [
		buildImportStyleCode({ styleKey: "k" }),
		buildImportStyleCode({ styleKey: "k", nodeId: "1:2" }),
		buildImportStyleCode({ styleKey: "k", nodeId: "1:2", applyTo: "stroke" }),
	];
	it.each(variants.map((c, i) => [i, c] as const))("variant %i parses and is dynamic-page safe", (_i, code) => {
		parses(code);
		expect(findSyncOnlyApis(code)).toEqual([]);
	});

	function mockFigma(style: { id: string; name: string; type: string }, node: Record<string, unknown>) {
		return {
			importStyleByKeyAsync: jest.fn(async () => style),
			getNodeByIdAsync: jest.fn(async () => node),
		};
	}

	it("PAINT style → setFillStyleIdAsync by default", async () => {
		const node = { type: "RECTANGLE", setFillStyleIdAsync: jest.fn(), setStrokeStyleIdAsync: jest.fn() };
		const r = await run(buildImportStyleCode({ styleKey: "k", nodeId: "1:2" }), mockFigma({ id: "S:1", name: "Brand", type: "PAINT" }, node));
		expect(node.setFillStyleIdAsync).toHaveBeenCalledWith("S:1");
		expect(node.setStrokeStyleIdAsync).not.toHaveBeenCalled();
		expect(r).toMatchObject({ success: true, applied: true, appliedAs: "fill", styleType: "PAINT" });
	});

	it("PAINT style with applyTo stroke → setStrokeStyleIdAsync", async () => {
		const node = { type: "FRAME", setFillStyleIdAsync: jest.fn(), setStrokeStyleIdAsync: jest.fn() };
		const r = await run(buildImportStyleCode({ styleKey: "k", nodeId: "1:2", applyTo: "stroke" }), mockFigma({ id: "S:1", name: "x", type: "PAINT" }, node));
		expect(node.setStrokeStyleIdAsync).toHaveBeenCalledWith("S:1");
		expect(r.appliedAs).toBe("stroke");
	});

	it.each([
		["EFFECT", "setEffectStyleIdAsync", "effect"],
		["GRID", "setGridStyleIdAsync", "grid"],
		["TEXT", "setTextStyleIdAsync", "text"],
	])("%s style → %s", async (type, setter, as) => {
		const node: Record<string, unknown> = { type: "X", [setter]: jest.fn() };
		const r = await run(buildImportStyleCode({ styleKey: "k", nodeId: "1:2" }), mockFigma({ id: "S:9", name: "n", type }, node));
		expect(node[setter]).toHaveBeenCalledWith("S:9");
		expect(r).toMatchObject({ applied: true, appliedAs: as });
	});

	it("node that cannot take the style: applied=false with a note (no throw)", async () => {
		const node = { type: "GROUP" };
		const r = await run(buildImportStyleCode({ styleKey: "k", nodeId: "1:2" }), mockFigma({ id: "S:1", name: "n", type: "TEXT" }, node));
		expect(r.applied).toBe(false);
		expect(r.applyNote).toMatch(/GROUP.*setTextStyleIdAsync/);
	});

	it("missing node throws; import-only returns applied=false", async () => {
		await expect(run(buildImportStyleCode({ styleKey: "k", nodeId: "9:9" }), { importStyleByKeyAsync: async () => ({ id: "S", name: "n", type: "PAINT" }), getNodeByIdAsync: async () => null })).rejects.toThrow(/Node not found/);
		const r = await run(buildImportStyleCode({ styleKey: "k" }), { importStyleByKeyAsync: async () => ({ id: "S", name: "n", type: "PAINT" }) });
		expect(r).toMatchObject({ success: true, applied: false });
	});

	it("import failure explains the Async setters, not the sync property", async () => {
		await expect(run(buildImportStyleCode({ styleKey: "k" }), { importStyleByKeyAsync: async () => { throw new Error("nope"); } })).rejects.toThrow(/setFillStyleIdAsync/);
	});
});

describe("buildEnumerateLibraryComponentsCode", () => {
	const code = buildEnumerateLibraryComponentsCode();
	it("parses, is dynamic-page safe, and loads all pages before searching", () => {
		parses(code);
		expect(findSyncOnlyApis(code)).toEqual([]);
		expect(code.indexOf("loadAllPagesAsync")).toBeGreaterThanOrEqual(0);
		expect(code.indexOf("loadAllPagesAsync")).toBeLessThan(code.indexOf("findAll"));
	});
	it("throws like Figma would when pages were not loaded; works after loadAllPagesAsync", async () => {
		let loaded = false;
		const page = { type: "PAGE", name: "P" };
		const set: any = { type: "COMPONENT_SET", name: "Btn", key: "ks", parent: page, componentPropertyDefinitions: { Size: { type: "VARIANT", variantOptions: ["S", "M"] } } };
		const child: any = { type: "COMPONENT", name: "Size=S", key: "kc", parent: set };
		const single: any = { type: "COMPONENT", name: "Icon", key: "ki", parent: page };
		const find = () => {
			if (!loaded) throw new Error("Cannot call findAll before loadAllPagesAsync");
			return [set, child, single];
		};
		const figma = {
			loadAllPagesAsync: async () => { loaded = true; },
			root: { findAllWithCriteria: find },
		};
		const r = await run(code, figma);
		expect(r.total).toBe(2);
		expect(r.items.map((i: any) => i.name)).toEqual(["Btn", "Icon"]);
		expect(r.items[0].props).toEqual([{ name: "Size", type: "VARIANT", variantOptions: ["S", "M"] }]);
		expect(r.items[0].pageName).toBe("P");
	});
	it("falls back to findAll when findAllWithCriteria is missing", async () => {
		const single: any = { type: "COMPONENT", name: "I", key: "k", parent: { type: "PAGE", name: "P" } };
		const r = await run(code, { loadAllPagesAsync: async () => {}, root: { findAll: (fn: (n: any) => boolean) => [single].filter(fn) } });
		expect(r.total).toBe(1);
	});
});

describe("buildScrollBehaviorCode", () => {
	const mk = (node: any) => ({ getNodeByIdAsync: async () => node });
	it("parses and is dynamic-page safe", () => {
		const c = buildScrollBehaviorCode({ nodeId: "1:2", overflowDirection: "VERTICAL", numberOfFixedChildren: 1, scrollBehavior: "FIXED" });
		parses(c);
		expect(findSyncOnlyApis(c)).toEqual([]);
	});
	it.each(["FRAME", "COMPONENT", "INSTANCE", "SLOT"])("sets overflowDirection on %s", async (type) => {
		const node: any = { id: "1:2", type, overflowDirection: "NONE" };
		const r = await run(buildScrollBehaviorCode({ nodeId: "1:2", overflowDirection: "BOTH" }), mk(node));
		expect(node.overflowDirection).toBe("BOTH");
		expect(r).toMatchObject({ id: "1:2", type, overflowDirection: "BOTH" });
	});
	it("COMPONENT_SET / RECTANGLE: clear error, nothing written", async () => {
		const node: any = { id: "1:2", type: "COMPONENT_SET" };
		await expect(run(buildScrollBehaviorCode({ nodeId: "1:2", overflowDirection: "BOTH" }), mk(node))).rejects.toThrow(/OVERFLOW_UNSUPPORTED_NODE: COMPONENT_SET/);
		expect(node.overflowDirection).toBeUndefined();
	});
	it("numberOfFixedChildren: set within range, reject beyond the child count", async () => {
		const node: any = { id: "1:2", type: "FRAME", numberOfFixedChildren: 0, children: [{ id: "a" }, { id: "b" }] };
		const r = await run(buildScrollBehaviorCode({ nodeId: "1:2", numberOfFixedChildren: 1 }), mk(node));
		expect(node.numberOfFixedChildren).toBe(1);
		expect(r.numberOfFixedChildren).toBe(1);
		// K6: the reply names which layers are fixed (the last N children)
		expect(r.fixedChildIds).toEqual(["b"]);
		await expect(run(buildScrollBehaviorCode({ nodeId: "1:2", numberOfFixedChildren: 5 }), mk(node))).rejects.toThrow(/FIXED_CHILDREN_OUT_OF_RANGE/);
	});
	it("scrollBehavior on a node without the property (an INSTANCE): explicit error naming the type", async () => {
		const node: any = { id: "1:2", type: "INSTANCE", overflowDirection: "NONE" };
		await expect(run(buildScrollBehaviorCode({ nodeId: "1:2", scrollBehavior: "FIXED" }), mk(node))).rejects.toThrow(/SCROLL_BEHAVIOR_UNSUPPORTED: INSTANCE.*numberOfFixedChildren/);
	});
	it("missing node", async () => {
		await expect(run(buildScrollBehaviorCode({ nodeId: "9:9", overflowDirection: "NONE" }), mk(null))).rejects.toThrow(/NODE_NOT_FOUND/);
	});
});

describe("buildBindVariableCode", () => {
	it("every property variant parses and is dynamic-page safe", () => {
		for (const property of BIND_PROPERTIES) {
			const c = buildBindVariableCode({ variableKey: "vk", nodeId: "1:2", property, paintIndex: 0 });
			parses(c);
			expect(findSyncOnlyApis(c)).toEqual([]);
		}
	});
	it("accepts the typings' bindable fields", () => {
		for (const f of ["characters", "visible", "strokeTopWeight", "gridRowGap", "fontSize", "lineHeight", "paragraphIndent", "effects.radius", "layoutGrids.gutterSize"]) {
			expect(BIND_PROPERTIES as readonly string[]).toContain(f);
		}
		for (const f of ["fills", "strokes", "paddingLeft", "cornerRadius", "opacity", "maxHeight"]) {
			expect(BIND_PROPERTIES as readonly string[]).toContain(f);
		}
	});
	it("plain field → setBoundVariable; effect → setBoundVariableForEffect on that index", async () => {
		const variable = { id: "V:1", name: "space/md" };
		const node: any = { type: "FRAME", setBoundVariable: jest.fn(), effects: [{ type: "DROP_SHADOW" }, { type: "LAYER_BLUR" }] };
		const figma = {
			variables: {
				importVariableByKeyAsync: async () => variable,
				setBoundVariableForEffect: jest.fn((e: any, f: string) => ({ ...e, bound: f })),
			},
			getNodeByIdAsync: async () => node,
		};
		await run(buildBindVariableCode({ variableKey: "vk", nodeId: "1:2", property: "paddingLeft", paintIndex: 0 }), figma);
		expect(node.setBoundVariable).toHaveBeenCalledWith("paddingLeft", variable);
		await run(buildBindVariableCode({ variableKey: "vk", nodeId: "1:2", property: "effects.radius", paintIndex: 1 }), figma);
		expect(figma.variables.setBoundVariableForEffect).toHaveBeenCalledWith({ type: "LAYER_BLUR" }, "radius", variable);
		expect(node.effects[1]).toEqual({ type: "LAYER_BLUR", bound: "radius" });
	});
});

describe("buildCreateFrameCode GRID", () => {
	const base = { name: "G", y: 0, width: 100, height: 100, paddingTop: 1, paddingBottom: 1, paddingLeft: 1, paddingRight: 1, itemSpacing: 8, primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "AUTO" };
	it("GRID uses gridRowGap/gridColumnGap and never sets H/V-only fields", () => {
		const code = buildCreateFrameCode({ ...base, layoutMode: "GRID", primaryAxisAlignItems: "SPACE_EVENLY", layoutWrap: "WRAP" });
		parses(code);
		expect(code).toContain("frame.gridRowGap = 8");
		expect(code).toContain("frame.gridColumnGap = 8");
		expect(code).not.toContain("frame.itemSpacing");
		expect(code).not.toContain("primaryAxisAlignItems");
		expect(code).not.toContain("layoutWrap");
	});
	it("HORIZONTAL keeps SPACE_AROUND and itemSpacing", () => {
		const code = buildCreateFrameCode({ ...base, layoutMode: "HORIZONTAL", primaryAxisAlignItems: "SPACE_AROUND" });
		expect(code).toContain('frame.primaryAxisAlignItems = "SPACE_AROUND"');
		expect(code).toContain("frame.itemSpacing = 8");
	});
});

describe("server sources contain no sync-only plugin API", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const fs = require("node:fs") as typeof import("node:fs");
	it.each([
		"src/local-plugin-only.ts",
		"src/core/create-code.ts",
		"src/core/data-access.ts",
		"src/core/plugin-code.ts",
	])("%s", (file) => {
		const text = fs.readFileSync(file, "utf8");
		// plugin-code.ts declares the patterns themselves; skip its own table
		const body = file.endsWith("plugin-code.ts")
			? text.slice(text.indexOf("// figma_import_style"))
			: text;
		expect(findSyncOnlyApis(body)).toEqual([]);
	});
});
