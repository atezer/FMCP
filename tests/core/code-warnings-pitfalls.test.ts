/**
 * Plugin API pitfalls (dynamic-page) and false-positive regressions for
 * analyzeCodeForWarnings. API facts: @figma/plugin-typings 1.143.0.
 */

import {
	analyzeCodeForWarnings,
	SYNC_ONLY_APIS,
	scrubCode,
	type CodeWarning,
} from "../../src/core/code-warnings";

const has = (w: CodeWarning[], category: string) =>
	w.some((x) => x.category === category);
const warn = (code: string) => analyzeCodeForWarnings(code);

// One positive (throws under dynamic-page) and one negative (async / valid) sample per rule.
const SAMPLES: Record<string, { bad: string; good: string; replacement: string }> = {
	getLocalPaintStyles: { bad: "const s = figma.getLocalPaintStyles();", good: "const s = await figma.getLocalPaintStylesAsync();", replacement: "getLocalPaintStylesAsync" },
	getLocalTextStyles: { bad: "const s = figma.getLocalTextStyles();", good: "const s = await figma.getLocalTextStylesAsync();", replacement: "getLocalTextStylesAsync" },
	getLocalEffectStyles: { bad: "const s = figma.getLocalEffectStyles();", good: "const s = await figma.getLocalEffectStylesAsync();", replacement: "getLocalEffectStylesAsync" },
	getLocalGridStyles: { bad: "const s = figma.getLocalGridStyles();", good: "const s = await figma.getLocalGridStylesAsync();", replacement: "getLocalGridStylesAsync" },
	getLocalCustomAnimationStyles: { bad: "const s = figma.getLocalCustomAnimationStyles();", good: "const s = await figma.getLocalCustomAnimationStylesAsync();", replacement: "getLocalCustomAnimationStylesAsync" },
	getStyleById: { bad: 'const s = figma.getStyleById("S:1");', good: 'const s = await figma.getStyleByIdAsync("S:1");', replacement: "getStyleByIdAsync" },
	getNodeById: { bad: 'const n = figma.getNodeById("1:2");', good: 'const n = await figma.getNodeByIdAsync("1:2");', replacement: "getNodeByIdAsync" },
	getVariableById: { bad: 'const v = figma.variables.getVariableById("V:1");', good: 'const v = await figma.variables.getVariableByIdAsync("V:1");', replacement: "getVariableByIdAsync" },
	getVariableCollectionById: { bad: 'const c = figma.variables.getVariableCollectionById("C:1");', good: 'const c = await figma.variables.getVariableCollectionByIdAsync("C:1");', replacement: "getVariableCollectionByIdAsync" },
	getLocalVariables: { bad: "const v = figma.variables.getLocalVariables();", good: "const v = await figma.variables.getLocalVariablesAsync();", replacement: "getLocalVariablesAsync" },
	getLocalVariableCollections: { bad: "const c = figma.variables.getLocalVariableCollections();", good: "const c = await figma.variables.getLocalVariableCollectionsAsync();", replacement: "getLocalVariableCollectionsAsync" },
	importComponentByKey: { bad: 'const c = figma.importComponentByKey("k");', good: 'const c = await figma.importComponentByKeyAsync("k");', replacement: "importComponentByKeyAsync" },
	importComponentSetByKey: { bad: 'const c = figma.importComponentSetByKey("k");', good: 'const c = await figma.importComponentSetByKeyAsync("k");', replacement: "importComponentSetByKeyAsync" },
	importStyleByKey: { bad: 'const s = figma.importStyleByKey("k");', good: 'const s = await figma.importStyleByKeyAsync("k");', replacement: "importStyleByKeyAsync" },
	importVariableByKey: { bad: 'const v = figma.variables.importVariableByKey("k");', good: 'const v = await figma.variables.importVariableByKeyAsync("k");', replacement: "importVariableByKeyAsync" },
	mainComponent: { bad: "const name = inst.mainComponent?.name;", good: "const main = await inst.getMainComponentAsync(); inst.mainComponent = other;", replacement: "getMainComponentAsync" },
	instances: { bad: "const list = comp.instances;", good: "const list = await comp.getInstancesAsync();", replacement: "getInstancesAsync" },
	consumers: { bad: "const c = style.consumers;", good: "const c = await style.getStyleConsumersAsync();", replacement: "getStyleConsumersAsync" },
	"fillStyleId=": { bad: "node.fillStyleId = id;", good: "await node.setFillStyleIdAsync(id); if (node.fillStyleId === id) {}", replacement: "setFillStyleIdAsync" },
	"strokeStyleId=": { bad: "node.strokeStyleId = id;", good: "await node.setStrokeStyleIdAsync(id);", replacement: "setStrokeStyleIdAsync" },
	"effectStyleId=": { bad: "node.effectStyleId = id;", good: "await node.setEffectStyleIdAsync(id);", replacement: "setEffectStyleIdAsync" },
	"textStyleId=": { bad: "node.textStyleId = id;", good: "await node.setTextStyleIdAsync(id);", replacement: "setTextStyleIdAsync" },
	"gridStyleId=": { bad: "node.gridStyleId = id;", good: "await node.setGridStyleIdAsync(id);", replacement: "setGridStyleIdAsync" },
	setRangeTextStyleId: { bad: "t.setRangeTextStyleId(0, 3, id);", good: "await t.setRangeTextStyleIdAsync(0, 3, id);", replacement: "setRangeTextStyleIdAsync" },
	setRangeFillStyleId: { bad: "t.setRangeFillStyleId(0, 3, id);", good: "await t.setRangeFillStyleIdAsync(0, 3, id);", replacement: "setRangeFillStyleIdAsync" },
	"reactions=": { bad: "node.reactions = [];", good: "await node.setReactionsAsync([]);", replacement: "setReactionsAsync" },
	"vectorNetwork=": { bad: "node.vectorNetwork = net;", good: "await node.setVectorNetworkAsync(net);", replacement: "setVectorNetworkAsync" },
	"currentPage=": { bad: "figma.currentPage = page;", good: "await figma.setCurrentPageAsync(page); if (figma.currentPage === page) {}", replacement: "setCurrentPageAsync" },
	masterComponent: { bad: "const m = inst.masterComponent;", good: "const m = await inst.getMainComponentAsync();", replacement: "getMainComponentAsync" },
	getFileThumbnailNode: { bad: "const t = figma.getFileThumbnailNode();", good: "const t = await figma.getFileThumbnailNodeAsync();", replacement: "getFileThumbnailNodeAsync" },
	rootFind: { bad: 'const n = figma.root.findAll(x => x.type === "TEXT");', good: 'await figma.loadAllPagesAsync(); const n = figma.root.findAll(x => x.type === "TEXT");', replacement: "loadAllPagesAsync" },
};

describe("SYNC_ONLY_APIS — one positive and one negative sample per rule", () => {
	it("has a sample for every rule in the shared list", () => {
		expect(SYNC_ONLY_APIS.map((a) => a.id).sort()).toEqual(Object.keys(SAMPLES).sort());
	});

	for (const [id, s] of Object.entries(SAMPLES)) {
		it(`${id}: flags the sync form and names the replacement`, () => {
			const w = warn(s.bad).filter((x) => x.category === "SYNC_API");
			expect(w.length).toBeGreaterThan(0);
			expect(w.every((x) => x.severity === "ADVISORY")).toBe(true);
			expect(w.some((x) => x.message.includes(s.replacement))).toBe(true);
		});
		it(`${id}: does not flag the async / valid form`, () => {
			expect(has(warn(s.good), "SYNC_API")).toBe(false);
		});
	}
});

describe("sync API detection — strings, comments, aliases", () => {
	it("ignores sync names inside comments and strings", () => {
		const code = `
			// figma.getNodeById("1:2") is deprecated
			/* inst.mainComponent */
			const msg = "use figma.getNodeById instead of node.fillStyleId = x";
			return msg;
		`;
		expect(has(warn(code), "SYNC_API")).toBe(false);
	});

	it("flags a sync call even when the Async variant is used elsewhere", () => {
		const code = `
			const a = await figma.getNodeByIdAsync("1:2");
			const b = figma.getNodeById("1:3");
		`;
		expect(warn(code).some((w) => w.message.includes("figma.getNodeById("))).toBe(true);
	});

	it("flags root.findAll through an alias without loadAllPagesAsync", () => {
		expect(has(warn("const root = figma.root; return root.findAll(n => n.type === 'TEXT').length;"), "SYNC_API")).toBe(true);
	});

	it("does not flag findAll on a node or the current page", () => {
		expect(has(warn("return figma.currentPage.findAll(n => n.type === 'TEXT').length;"), "SYNC_API")).toBe(false);
	});

	it("mainComponent write is allowed, read is flagged", () => {
		expect(has(warn("inst.mainComponent = comp;"), "SYNC_API")).toBe(false);
		expect(has(warn("if (inst.mainComponent === comp) {}"), "SYNC_API")).toBe(true);
	});
});

describe("false positives removed", () => {
	it("FONT_LOAD: comparison of .characters is not an assignment", () => {
		expect(has(warn("return nodes.filter(n => n.characters === 'x').length;"), "FONT_LOAD")).toBe(false);
		expect(has(warn("return a.characters !== b.characters;"), "FONT_LOAD")).toBe(false);
		expect(has(warn("t.characters = 'x';"), "FONT_LOAD")).toBe(true);
		expect(has(warn("t.characters += 'x';"), "FONT_LOAD")).toBe(true);
	});

	it("SYNC_API: figma.currentPage === page is a comparison", () => {
		expect(has(warn("return figma.currentPage === page;"), "SYNC_API")).toBe(false);
		expect(has(warn("figma.currentPage = page;"), "SYNC_API")).toBe(true);
	});

	it("HARDCODED_FONT_SIZE: a fontSize variable binding is valid", () => {
		const bound = `text.fontSize = 16; text.setBoundVariable('fontSize', v);`;
		expect(has(warn(bound), "HARDCODED_FONT_SIZE")).toBe(false);
		expect(has(warn("text.fontSize = 16;"), "HARDCODED_FONT_SIZE")).toBe(true);
	});

	it("HARDCODED_FONT_SIZE message no longer calls variable binding wrong", () => {
		const w = warn("text.fontSize = 16;").find((x) => x.category === "HARDCODED_FONT_SIZE");
		expect(w?.message).not.toContain("YANLIS");
	});

	it("HARDCODED_SPACING: assigning 0 is a reset, not a hardcoded value", () => {
		expect(has(warn("frame.cornerRadius = 0; frame.paddingLeft = 0;"), "HARDCODED_SPACING")).toBe(false);
		expect(has(warn("frame.cornerRadius = 8;"), "HARDCODED_SPACING")).toBe(true);
		expect(has(warn("frame.paddingLeft = 0; frame.itemSpacing = 12;"), "HARDCODED_SPACING")).toBe(true);
	});

	it("ORDERING: judged per node, not by the first appendChild in the file", () => {
		const okAfterOwnAppend = `
			const a = figma.createFrame();
			const b = figma.createFrame();
			root.appendChild(a);
			a.layoutSizingHorizontal = 'FILL';
			root.appendChild(b);
			b.layoutSizingHorizontal = 'FILL';
		`;
		expect(has(warn(okAfterOwnAppend), "ORDERING")).toBe(false);
		const bBeforeAppend = `
			const a = figma.createFrame();
			const b = figma.createFrame();
			root.appendChild(a);
			a.layoutSizingHorizontal = 'FILL';
			b.layoutSizingHorizontal = 'FILL';
			root.appendChild(b);
		`;
		expect(has(warn(bBeforeAppend), "ORDERING")).toBe(true);
	});

	it("ORDERING: FILL on a node that already lives in the document is fine", () => {
		const code = `const n = await figma.getNodeByIdAsync('1:2'); n.layoutSizingHorizontal = 'FILL';`;
		expect(has(warn(code), "ORDERING")).toBe(false);
	});
});

describe("RESULT_SHAPE (advisory)", () => {
	const shape = (code: string) => has(warn(code), "RESULT_SHAPE");

	it("flags a returned object literal with id + name + type AND another key", () => {
		const w = warn("return nodes.map(n => ({ id: n.id, name: n.name, type: n.type, w: n.width }));");
		const r = w.find((x) => x.category === "RESULT_SHAPE");
		expect(r?.severity).toBe("ADVISORY");
		expect(r?.message).toContain("JSON.stringify");
	});

	it("flags shorthand, quoted, spread and multi-line literals with an extra key", () => {
		expect(shape("const id = 1, name = 'a', type = 'b', x = 2; return { id, name, type, x };")).toBe(true);
		expect(shape(`return nodes.map(n => ({ "id": n.id, 'name': n.name, "type": n.type, "visible": n.visible }));`)).toBe(true);
		// a spread can carry any other key, so it counts as an extra key
		expect(shape("return nodes.map(n => ({ id: n.id, name: n.name, type: n.type, ...extra(n) }));")).toBe(true);
		expect(shape(`return nodes.map(n => ({
			id: n.id,
			name: n.name,
			type: n.type,
			size: [n.width, n.height],
		}));`)).toBe(true);
		// commas inside calls / arrays / strings do not hide the keys
		expect(shape("return { id: f(a, b), name: 'x, y', type: [1, 2].join(','), count: 3 };")).toBe(true);
	});

	it("does NOT flag an object holding only id, name and type (nothing is lost)", () => {
		expect(shape("return nodes.map(n => ({ id: n.id, name: n.name, type: n.type }));")).toBe(false);
		expect(shape("const id = 1, name = 'a', type = 'b'; return { id, name, type };")).toBe(false);
		expect(shape(`return { "id": 1, 'name': 2, "type": 3 };`)).toBe(false);
		expect(shape("return nodes.map(n => ({\n id: n.id,\n name: n.name,\n type: n.type,\n}));")).toBe(false);
	});

	it("never flags destructuring patterns or parameter lists", () => {
		expect(shape("const { id, name, type, width } = n; return id;")).toBe(false);
		expect(shape("let { id, name, type, width } = n; return id;")).toBe(false);
		expect(shape("for (const { id, name, type, width } of nodes) out.push(id); return out.length;")).toBe(false);
		expect(shape("return nodes.map(({ id, name, type, width }) => id);")).toBe(false);
		expect(shape("return nodes.map(({ id, name, type, width }, i) => id + i);")).toBe(false);
		expect(shape("return nodes.map(function ({ id, name, type, width }) { return id; });")).toBe(false);
		expect(shape("function f({ id, name, type, width } = {}) { return id; } return f(n);")).toBe(false);
		expect(shape("let id, name, type, width; ({ id, name, type, width } = n); return id;")).toBe(false);
	});

	it("does not flag when the result is JSON.stringify'd or keys are split", () => {
		expect(has(warn("return JSON.stringify(nodes.map(n => ({ id: n.id, name: n.name, type: n.type, w: 1 })));"), "RESULT_SHAPE")).toBe(false);
		expect(shape("return { ids: a, names: b };")).toBe(false);
		expect(shape("return nodes.map(n => ({ id: n.id, name: n.name, w: 1 }));")).toBe(false);
	});

	it("never produces a SEVERE warning by itself", () => {
		const w = warn("return { id: 1, name: 'a', type: 'b', x: 1 };");
		expect(w.some((x) => x.category === "RESULT_SHAPE")).toBe(true);
		expect(w.every((x) => x.severity === "ADVISORY")).toBe(true);
	});
});

describe("K2 .instances / .consumers of the caller's own objects", () => {
	const sync = (code: string) => warn(code).filter((x) => x.category === "SYNC_API");
	it("does not flag counters, writes and array mutations", () => {
		expect(sync("stats.instances++; return stats;")).toEqual([]);
		expect(sync("++stats.instances; return stats;")).toEqual([]);
		expect(sync("stats.instances += 2; return stats;")).toEqual([]);
		expect(sync("report.consumers.push(x); return report;")).toEqual([]);
		expect(sync("report.instances.set(k, v); return 1;")).toEqual([]);
		expect(sync("report.instances = [];")).toEqual([]);
	});
	it("still flags plain reads of the Plugin API properties", () => {
		expect(sync("const n = comp.instances.length;").length).toBe(1);
		expect(sync("for (const i of comp.instances) {}").length).toBe(1);
		expect(sync("const c = style.consumers[0];").length).toBe(1);
		expect(sync("if (comp.instances === other) {}").length).toBe(1);
	});
});

describe("K1 template literals (KNOWN LIMITATION)", () => {
	it("KNOWN LIMITATION: code inside a template literal / ${...} is blanked and not analysed", () => {
		// documented on scrubCode: a missed warning, never a false one. If this test starts
		// failing because interpolations are now parsed, update the scrubCode comment too.
		expect(warn("return `main=${inst.mainComponent.name}`;").some((x) => x.category === "SYNC_API")).toBe(false);
		expect(warn("const src = `figma.getNodeById(x)`;").some((x) => x.category === "SYNC_API")).toBe(false);
		// the same call outside a template is reported
		expect(warn("const n = inst.mainComponent.name;").some((x) => x.category === "SYNC_API")).toBe(true);
	});
});

describe("scrubCode", () => {
	it("blanks comments and optionally string contents, preserving length", () => {
		const src = "a('x') // c\nb(\"y\") /* z */";
		expect(scrubCode(src, true)).toHaveLength(src.length);
		expect(scrubCode(src, true)).not.toContain("x");
		expect(scrubCode(src, false)).toContain("'x'");
		expect(scrubCode(src, false)).not.toContain("// c");
	});
});
