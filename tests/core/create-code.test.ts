/**
 * v1.10.2 — B3: create_* generated code must not swallow failures.
 * The generated plugin code runs in node against a fake `figma` object.
 */

import {
	applyBindingErrors,
	buildCreateFrameCode,
	buildCreateRectangleCode,
	buildCreateTextCode,
	type CreateFrameParams,
} from "../../src/core/create-code";
import { runGeneratedCode } from "../../src/core/execute-helpers";

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
	...args: string[]
) => (...a: unknown[]) => Promise<any>;

function fakeFigma(opts: { nodes?: Record<string, any>; importFails?: boolean; fontFails?: boolean } = {}) {
	const created: any[] = [];
	const makeNode = (type: string) => {
		const n: any = {
			type,
			id: `new:${created.length + 1}`,
			name: "",
			x: 0,
			y: 0,
			width: 0,
			height: 0,
			characters: "",
			boundVariables: {},
			resize(w: number, h: number) {
				n.width = w;
				n.height = h;
			},
			setBoundVariable(prop: string) {
				n.boundVariables[prop] = true;
			},
			appendChild(c: any) {
				c.parent = n;
			},
			remove() {
				n.removed = true;
			},
		};
		created.push(n);
		return n;
	};
	const figma = {
		currentPage: { children: [] as any[] },
		createFrame: () => makeNode("FRAME"),
		createText: () => makeNode("TEXT"),
		createRectangle: () => makeNode("RECTANGLE"),
		loadFontAsync: async () => {
			if (opts.fontFails) throw new Error("The font \"Inter Semibold\" could not be loaded");
		},
		getNodeByIdAsync: async (id: string) => opts.nodes?.[id] ?? null,
		variables: {
			importVariableByKeyAsync: async (key: string) => {
				if (opts.importFails) throw new Error(`Variable ${key} not found in enabled libraries`);
				return { key };
			},
			setBoundVariableForPaint: (paint: any) => paint,
		},
	};
	return { figma, created };
}

async function run(code: string, figma: unknown) {
	const fn = new AsyncFunction("figma", "console", code);
	return fn(figma, { warn: () => undefined });
}

const frameBase: CreateFrameParams = {
	name: "F",
	y: 0,
	width: 100,
	height: 100,
	layoutMode: "VERTICAL",
	paddingTop: 16,
	paddingBottom: 16,
	paddingLeft: 16,
	paddingRight: 16,
	itemSpacing: 12,
	primaryAxisSizingMode: "AUTO",
	counterAxisSizingMode: "AUTO",
};

describe("create_frame generated code", () => {
	it("happy path is unchanged: no bindingErrors key, appended to the parent", async () => {
		const parent = { id: "9:9", type: "FRAME", appendChild: jest.fn() };
		const { figma, created } = fakeFigma({ nodes: { "9:9": parent } });
		const res = await run(buildCreateFrameCode({ ...frameBase, x: 0, parentId: "9:9", paddingVariableKey: "KEY1" }), figma);
		expect(res.id).toBe("new:1");
		expect(res.bindingErrors).toBeUndefined();
		expect(res.boundVariableCount).toBe(4);
		expect(parent.appendChild).toHaveBeenCalledWith(created[0]);
	});

	it("GRID: the spacing variable binds gridRowGap + gridColumnGap, never itemSpacing (K5)", async () => {
		const { figma, created } = fakeFigma();
		await run(buildCreateFrameCode({ ...frameBase, layoutMode: "GRID", itemSpacingVariableKey: "GAPKEY" }), figma);
		expect(Object.keys(created[0].boundVariables).sort()).toEqual(["gridColumnGap", "gridRowGap"]);
		const { figma: f2, created: c2 } = fakeFigma();
		await run(buildCreateFrameCode({ ...frameBase, itemSpacingVariableKey: "GAPKEY" }), f2);
		expect(Object.keys(c2[0].boundVariables)).toEqual(["itemSpacing"]);
	});

	it("parentId not found → throws BEFORE creating anything", async () => {
		const { figma, created } = fakeFigma();
		await expect(run(buildCreateFrameCode({ ...frameBase, parentId: "9:404" }), figma)).rejects.toThrow(/9:404.*bulunamadı/);
		expect(created).toHaveLength(0);
	});

	it("parent that cannot take children → throws before creating", async () => {
		const { figma, created } = fakeFigma({ nodes: { "7:7": { id: "7:7", type: "TEXT" } } });
		await expect(run(buildCreateFrameCode({ ...frameBase, parentId: "7:7" }), figma)).rejects.toThrow(/çocuk kabul etmiyor/);
		expect(created).toHaveLength(0);
	});

	it("binding failure keeps the node and reports every failed binding", async () => {
		const { figma, created } = fakeFigma({ importFails: true });
		const res = await run(
			buildCreateFrameCode({ ...frameBase, fillVariableKey: "FILLKEY", paddingVariableKey: "PADKEY", cornerRadiusVariableKey: "RADKEY" }),
			figma,
		);
		expect(created).toHaveLength(1);
		expect(res.id).toBe("new:1");
		expect(res.bindingErrors).toHaveLength(3);
		expect(res.bindingErrors[0]).toEqual({
			property: "fill",
			variable: "FILLKEY",
			error: expect.stringContaining("not found"),
		});
		expect(res.bindingErrors.map((e: any) => e.property)).toEqual(["fill", "padding", "cornerRadius"]);
	});

	it("parentId with special characters is embedded safely", () => {
		const code = buildCreateFrameCode({ ...frameBase, parentId: '1:2"; process.exit(1); //' });
		expect(() => new AsyncFunction("figma", "console", code)).not.toThrow();
	});
});

describe("create_text / create_rectangle generated code", () => {
	const textBase = { text: "Hello", x: 0, y: 0, fontSize: 16, fontFamily: "Inter", fontStyle: "Regular" };
	const rectBase = { x: 0, y: 0, width: 10, height: 10, name: "R" };

	it("missing parent → throws before creating", async () => {
		const a = fakeFigma();
		await expect(run(buildCreateTextCode({ ...textBase, parentId: "0:0" }), a.figma)).rejects.toThrow(/bulunamadı/);
		expect(a.created).toHaveLength(0);
		const b = fakeFigma();
		await expect(run(buildCreateRectangleCode({ ...rectBase, parentId: "0:0" }), b.figma)).rejects.toThrow(/bulunamadı/);
		expect(b.created).toHaveLength(0);
	});

	it("valid parent → node created and appended; no parent → page-level as before", async () => {
		const parent = { id: "9:9", type: "FRAME", appendChild: jest.fn() };
		const a = fakeFigma({ nodes: { "9:9": parent } });
		const t = await run(buildCreateTextCode({ ...textBase, parentId: "9:9" }), a.figma);
		expect(t.characters).toBe("Hello");
		expect(parent.appendChild).toHaveBeenCalledTimes(1);
		const b = fakeFigma();
		const r = await run(buildCreateRectangleCode(rectBase), b.figma);
		expect(r).toEqual({ id: "new:1", name: "R" });
	});
});

describe("applyBindingErrors", () => {
	// Real envelope: f-mcp-plugin/code.js EXECUTE_CODE_RESULT forwarded by ui.html handleResult
	const wrap = (inner: unknown) => ({
		success: true,
		result: inner,
		resultAnalysis: {},
		executionMs: 3,
		fileContext: { fileName: "F", fileKey: "K" },
		_postExecuteScan: null,
	});
	const errs = [
		{ property: "fill", variable: "K", error: "x" },
		{ property: "padding", variable: "P", error: "y" },
	];

	it("turns result.result.bindingErrors into partial:true + a one-line warning (success stays true)", () => {
		const out = applyBindingErrors(wrap({ id: "1:2", bindingErrors: errs })) as Record<string, any>;
		expect(out.success).toBe(true);
		expect(out.partial).toBe(true);
		expect(out.result.bindingErrors).toHaveLength(2);
		expect(out.warning).toContain("fill, padding");
		expect(String(out.warning)).not.toContain("\n");
	});

	it("end to end through runGeneratedCode with the real envelope and real generated code", async () => {
		const { figma } = fakeFigma({ importFails: true });
		const inner = await run(buildCreateFrameCode({ ...frameBase, fillVariableKey: "BAD" }), figma);
		const conn = { executeCodeViaUI: async () => wrap(inner) };
		const r = await runGeneratedCode(conn, "x", { timeout: 10000, shape: applyBindingErrors });
		const body = JSON.parse(r.content[0].text);
		expect(r.isError).toBeUndefined();
		expect(body.success).toBe(true);
		expect(body.partial).toBe(true);
		expect(body.result.bindingErrors[0].property).toBe("fill");
		expect(body.warning).toMatch(/token bağlaması/);
	});

	it("passes clean results through unchanged (real envelope and flat)", () => {
		const w = wrap({ id: "1:2" });
		expect(applyBindingErrors(w)).toBe(w);
		const r = { id: "1:2" };
		expect(applyBindingErrors(r)).toBe(r);
		expect(applyBindingErrors(undefined)).toBeUndefined();
	});
});

describe("created nodes are cleaned up when the call fails after creation", () => {
	it("create_text: font load failure creates NO node (font is loaded first)", async () => {
		const { figma, created } = fakeFigma({ fontFails: true });
		await expect(
			run(buildCreateTextCode({ text: "x", x: 0, y: 0, fontSize: 12, fontFamily: "Inter", fontStyle: "Semibold" }), figma),
		).rejects.toThrow(/could not be loaded/);
		expect(created).toHaveLength(0);
	});

	it("create_text: failure after creation removes the node the call created", async () => {
		const { figma, created } = fakeFigma();
		figma.createText = () => {
			const n: any = { id: "new:1", remove() { n.removed = true; } };
			Object.defineProperty(n, "characters", { set() { throw new Error("boom"); } });
			created.push(n);
			return n;
		};
		await expect(
			run(buildCreateTextCode({ text: "x", x: 0, y: 0, fontSize: 12, fontFamily: "Inter", fontStyle: "Regular" }), figma),
		).rejects.toThrow(/boom/);
		expect(created).toHaveLength(1);
		expect(created[0].removed).toBe(true);
	});

	it("create_rectangle / create_frame: failure after creation removes the node", async () => {
		for (const [build, make] of [
			[() => buildCreateRectangleCode({ x: 0, y: 0, width: 1, height: 1, name: "R", parentId: "9:9" }), "createRectangle"],
			[() => buildCreateFrameCode({ ...frameBase, x: 0, parentId: "9:9" }), "createFrame"],
		] as const) {
			const parent = { id: "9:9", type: "FRAME", appendChild: () => { throw new Error("append failed"); } };
			const { figma, created } = fakeFigma({ nodes: { "9:9": parent } });
			await expect(run(build(), figma)).rejects.toThrow(/append failed/);
			expect(created).toHaveLength(1);
			expect(created[0].removed).toBe(true);
			expect(make).toBeTruthy();
		}
	});
});
