/** v1.10.2 — "complete data on demand": guard contract, output:"file", scope/total/pagination, modes, cache meta. */

import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	allModeNames,
	buildComponentSearchResult,
	buildLibraryVariablesCode,
	dataOutputDir,
	finalizePluginPayload,
	firstModeSlice,
	pickModeValue,
	resolveMaxKB,
	summaryDecision,
	variablesLoaded,
	withCacheMeta,
	writeDataFile,
} from "../../src/core/data-access";
import { guardPluginPayload } from "../../src/core/response-guard";
import { ResponseCache } from "../../src/core/response-cache";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "fmcp-data-test-"));
});
afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

function node(id: string, extra: Record<string, unknown> = {}) {
	return { id, name: `Node ${id}`, type: "FRAME", ...extra };
}

/** ~120+ KB tree: a root with 200 heavy children. */
function bigFlatTree() {
	return {
		id: "0:1",
		name: "Root",
		type: "FRAME",
		children: Array.from({ length: 200 }, (_, i) =>
			node(`1:${i}`, { description: "d".repeat(600) }),
		),
	};
}

/** Many small nodes carrying heavy boundVariables (needs stage 2 to fit). */
function boundVariableTree() {
	return {
		id: "0:1",
		name: "Root",
		type: "FRAME",
		children: Array.from({ length: 5 }, (_, i) =>
			node(`1:${i}`, {
				children: Array.from({ length: 5 }, (_, j) =>
					node(`2:${i}-${j}`, {
						boundVariables: {
							fills: Array.from({ length: 20 }, (_, k) => ({
								id: `VariableID:${k}`,
								type: "VARIABLE_ALIAS",
								name: `token ${"x".repeat(120)}`,
							})),
						},
					}),
				),
			}),
		),
	};
}

describe("D1 guard contract", () => {
	it("leaves pruned child ids behind and reports them in _page (200 children)", () => {
		const data = { data: { document: bigFlatTree() } };
		expect(JSON.stringify(data).length / 1024).toBeGreaterThan(120);
		const out = guardPluginPayload(data, "figma_get_file_data") as any;
		const doc = out.data.document;
		expect(doc.children).toHaveLength(5);
		expect(doc._childrenTruncated.count).toBe(195);
		expect(doc._childrenTruncated.ids).toHaveLength(195);
		expect(doc._childrenTruncated.ids[0]).toBe("1:5");
		expect(doc._childrenTruncatedCount).toBe(195);
		// legacy fields keep their shape
		expect(typeof out._truncated.originalSizeKB).toBe("number");
		expect(typeof out._truncated.hint).toBe("string");
		expect(out._responseGuard).toBeUndefined();
		// new structured marker
		expect(out._page.truncated).toBe(true);
		expect(out._page.stage).toBe("prune-1");
		expect(out._page.nodesPruned).toBe(195);
		expect(out._page.total).toBe(201);
		expect(out._page.returned).toBe(6);
		expect(out._page.droppedFields).toEqual([]);
		expect(out._page.next.output).toBe("file");
		expect(out._page.next.followUp).toMatchObject({ tool: "figma_get_design_context", params: { nodeId: expect.any(String) } });
		expect(out._page.next.nodeIds).toBeUndefined();
	});

	it("caps ids per node and counts what the cap left out", () => {
		const tree = {
			id: "0:1",
			name: "Root",
			type: "FRAME",
			children: Array.from({ length: 500 }, (_, i) =>
				node(`1:${i}`, { description: "d".repeat(400) }),
			),
		};
		const out = guardPluginPayload({ data: { document: tree } }, "t") as any;
		const m = out.data.document._childrenTruncated;
		expect(m.count).toBe(495);
		expect(m.ids).toHaveLength(200);
		expect(m.idsOmitted).toBe(295);
		expect(out._page.childIdsOmitted).toBe(295);
	});

	it("lists boundVariables in droppedFields when stage 2 strips them", () => {
		const data = { data: { document: boundVariableTree() } };
		expect(JSON.stringify(data).length / 1024).toBeGreaterThan(80);
		const out = guardPluginPayload(data, "figma_get_design_context") as any;
		expect(out._page.stage).toMatch(/^prune-[2-4]$/);
		expect(out._page.droppedFields).toContain("boundVariables");
		expect(JSON.stringify(out)).not.toContain("VariableID:0");
		expect(out._truncated).toBeDefined();
	});

	it("under the threshold the payload is returned byte-for-byte unchanged", () => {
		const small = { success: true, data: { document: node("1:1") } };
		expect(guardPluginPayload(small, "t")).toBe(small);
		expect(
			finalizePluginPayload(small, "t", { dataDir: tmp }),
		).toBe(small);
	});

	it("default call keeps a bare root array; wrapArray opt-in wraps it", () => {
		const arr = Array.from({ length: 4000 }, (_, i) => ({
			id: `1:${i}`,
			note: "z".repeat(40),
		}));
		const bare = guardPluginPayload(arr, "t");
		expect(Array.isArray(bare)).toBe(true);
		const wrapped = guardPluginPayload(arr, "t", false, { wrapArray: true }) as any;
		expect(Array.isArray(wrapped.items)).toBe(true);
		expect(wrapped._truncated.originalSizeKB).toBeGreaterThan(80);
		expect(wrapped._page.truncated).toBe(true);
	});

	it("maxKB raises the limit (up to 250) so the payload fits whole", () => {
		const data = { data: { document: bigFlatTree() } };
		const inline = guardPluginPayload(data, "t") as any;
		expect(inline._page.truncated).toBe(true);
		const big = finalizePluginPayload(data, "t", { dataDir: tmp, maxKB: 250 }) as any;
		expect(big._page).toBeUndefined();
		expect(big.data.document.children).toHaveLength(200);
		expect(resolveMaxKB(9999)).toBe(250);
		expect(resolveMaxKB(undefined)).toBeUndefined();
		expect(resolveMaxKB(0)).toBe(1);
	});

	it("debug keeps _responseGuard and also gets _page", () => {
		const out = guardPluginPayload({ data: { document: bigFlatTree() } }, "t", true) as any;
		expect(out._responseGuard.strategy).toMatch(/^plugin-prune/);
		expect(out._page.truncated).toBe(true);
		expect(out._truncated).toBeUndefined();
	});

	it("generic fallback reports its stage", () => {
		const data = { success: true, rows: Array.from({ length: 4000 }, (_, i) => ({ i, t: "q".repeat(60) })) };
		const out = guardPluginPayload(data, "t") as any;
		expect(out._page.stage).toBe("generic");
		expect(out._page.itemsRemoved).toBeGreaterThan(0);
	});
});

describe("D1 output:'file'", () => {
	it("writes the complete unguarded JSON (mode 0600) and returns only a summary", () => {
		const data = { data: { document: bigFlatTree() }, fileKey: "abc" };
		const res = finalizePluginPayload(data, "figma_get_file_data", {
			dataDir: tmp,
			output: "file",
			hint: "abc",
		}) as any;
		expect(res.success).toBe(true);
		expect(res.output).toBe("file");
		expect(res.sizeKB).toBeGreaterThan(120);
		expect(res.summary.keys).toBe(2);
		expect(res.summary.top.data).toBe("object(1 keys)");
		expect(JSON.stringify(res)).not.toContain("1:199");
		expect(existsSync(res.filePath)).toBe(true);
		expect(dirname(resolve(res.filePath))).toBe(resolve(tmp));
		expect(statSync(res.filePath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(res.filePath, "utf8"))).toEqual(data);
	});

	it("never lets user-supplied hints escape the data directory", () => {
		const res = writeDataFile({ a: 1 }, "tool/../x", join(tmp, "data"), "../../../etc/passwd");
		expect(dirname(resolve(res.filePath))).toBe(resolve(join(tmp, "data")));
		expect(res.filePath).not.toContain("..");
		expect(readdirSync(tmp)).toEqual(["data"]);
		expect(statSync(join(tmp, "data")).mode & 0o777).toBe(0o700);
	});

	it("two writes in the same millisecond do not collide", () => {
		const a = writeDataFile({ n: 1 }, "t", tmp, "k");
		const b = writeDataFile({ n: 2 }, "t", tmp, "k");
		expect(a.filePath).not.toBe(b.filePath);
	});

	it("falls back to the guarded inline response with a warning when the write fails", () => {
		const blocker = join(tmp, "file-not-dir");
		require("node:fs").writeFileSync(blocker, "x");
		const res = finalizePluginPayload({ data: { document: bigFlatTree() } }, "t", {
			dataDir: join(blocker, "sub"),
			output: "file",
		}) as any;
		expect(res._outputWarning).toMatch(/yazılamadı/);
		expect(res._page.truncated).toBe(true);
	});

	it("data dir is a sibling `data` folder of the screenshots folder", () => {
		expect(dataOutputDir("/x/.fmcp/screenshots")).toBe("/x/.fmcp/data");
	});
});

describe("D16 cache metadata", () => {
	it("getWithAge reports age; withCacheMeta marks hits", () => {
		const c = new ResponseCache();
		c.set("k", { a: 1 });
		const hit = c.getWithAge("k", 60_000);
		expect(hit?.data).toEqual({ a: 1 });
		expect(hit?.ageMs).toBeGreaterThanOrEqual(0);
		expect(c.getWithAge("missing", 60_000)).toBeNull();
		expect(c.getWithAge("k", -1)).toBeNull();
		expect(withCacheMeta({ a: 1 }, 1234.6)).toEqual({
			a: 1,
			_cache: { hit: true, ageMs: 1235 },
		});
		expect(withCacheMeta([1], 5)).toEqual([1]);
	});
});

describe("D2 design system summary", () => {
	const empty = {
		currentPageOnly: true,
		components: 0,
		componentSets: 0,
		variableCollections: [] as unknown[],
	};

	it("detects unloaded variables", () => {
		expect(variablesLoaded(undefined)).toBe(false);
		expect(variablesLoaded({ success: false, error: "x" })).toBe(false);
		expect(variablesLoaded({ success: true })).toBe(false);
		expect(variablesLoaded({ success: true, variables: [], variableCollections: [] })).toBe(true);
	});

	it("gives no blank verdict from a zero current-page count alone", () => {
		expect(summaryDecision(empty, null).decisionInput).toBeNull();
	});

	it("an empty page of a populated file is not blank", () => {
		const d = summaryDecision(empty, { components: 12, componentSets: 3 });
		expect(d.decisionInput).toMatchObject({ components: 12, componentSets: 3 });
		expect(d.otherPages).toEqual({ components: 12, componentSets: 3 });
	});

	it("a really empty file stays blank", () => {
		const d = summaryDecision(empty, { components: 0, componentSets: 0 });
		expect(d.decisionInput).toMatchObject({ components: 0 });
		expect(d.otherPages).toBeUndefined();
	});

	it("whole-file scope or non-empty page needs no extra count", () => {
		expect(summaryDecision({ ...empty, currentPageOnly: false }, null).decisionInput).not.toBeNull();
		expect(summaryDecision({ ...empty, components: 2 }, null).decisionInput).not.toBeNull();
	});
});

describe("D3 component search", () => {
	const list = Array.from({ length: 25 }, (_, i) => ({ id: `1:${i}`, name: `C${i}` }));

	it("reports total / returned / scope without a limit", () => {
		const r = buildComponentSearchResult({ list, currentPageOnly: false }) as any;
		expect(r).toMatchObject({ success: true, total: 25, returned: 25, truncated: false, scope: "file" });
		expect(r.next).toBeUndefined();
	});

	it("limit cut shows the total and the next offset; offset pages onwards", () => {
		const p1 = buildComponentSearchResult({ list, currentPageOnly: true, limit: 10 }) as any;
		expect(p1).toMatchObject({ total: 25, returned: 10, truncated: true, scope: "currentPage" });
		expect(p1.next).toEqual({ offset: 10 });
		const p3 = buildComponentSearchResult({ list, currentPageOnly: true, limit: 10, offset: 20 }) as any;
		expect(p3.components.map((c: any) => c.id)).toEqual(["1:20", "1:21", "1:22", "1:23", "1:24"]);
		expect(p3.truncated).toBe(false);
		expect(p3.offset).toBe(20);
	});

	it("a scan stopped by the plugin limit has no total and says so", () => {
		const r = buildComponentSearchResult({
			list: list.slice(0, 10),
			currentPageOnly: true,
			limit: 10,
			scanTruncated: true,
		}) as any;
		expect(r.total).toBeUndefined();
		expect(r.truncated).toBe(true);
		expect(r.next).toEqual({ offset: 10 });
	});

	it("zero hits on the current page points at currentPageOnly:false", () => {
		const r = buildComponentSearchResult({ list: [], currentPageOnly: true }) as any;
		expect(r.total).toBe(0);
		expect(r.next).toEqual({ currentPageOnly: false });
		expect(r.hint).toMatch(/currentPageOnly:false/);
		const all = buildComponentSearchResult({ list: [], currentPageOnly: false }) as any;
		expect(all.next).toBeUndefined();
	});
});

describe("D4 library variables scan", () => {
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

	function fakeFigma(perCollection: number, collections: number) {
		const cols = Array.from({ length: collections }, (_, c) => ({
			key: `col${c}`,
			name: `Col ${c}`,
			libraryName: "Lib",
		}));
		return {
			teamLibrary: {
				getAvailableLibraryVariableCollectionsAsync: async () => cols,
				getVariablesInLibraryCollectionAsync: async (key: string) =>
					Array.from({ length: perCollection }, (_, i) => ({
						name: `${key}/v${i}`,
						key: `${key}:${i}`,
						resolvedType: "COLOR",
					})),
			},
		};
	}
	const run = (figma: unknown, opts: Parameters<typeof buildLibraryVariablesCode>[0], date: unknown = Date) =>
		new AsyncFunction("figma", "Date", buildLibraryVariablesCode(opts))(figma, date);

	it("counts everything past the limit and pages with offset (700 variables)", async () => {
		const figma = fakeFigma(100, 7);
		const p1 = await run(figma, { limit: 500, countAll: true });
		expect(p1.total).toBe(700);
		expect(p1.returned).toBe(500);
		expect(p1.count).toBe(500);
		expect(p1.truncated).toBe(true);
		expect(p1.next).toEqual({ offset: 500 });
		const p2 = await run(figma, { limit: 500, offset: p1.next.offset, countAll: true });
		expect(p2.returned).toBe(200);
		expect(p2.truncated).toBe(false);
		expect(p2.variables[0].key).toBe("col5:0");
		expect(p2.next).toBeUndefined();
	});

	it("query filter still reports the filtered total", async () => {
		const r = await run(fakeFigma(10, 3), { limit: 5, query: "V1" });
		expect(r.total).toBe(3);
		expect(r.returned).toBe(3);
		expect(r.truncated).toBe(false);
	});

	it("default scan stops once the window is filled (old cost) and says totalAtLeast + next", async () => {
		const figma = fakeFigma(100, 7);
		let fetched = 0;
		const orig = figma.teamLibrary.getVariablesInLibraryCollectionAsync;
		figma.teamLibrary.getVariablesInLibraryCollectionAsync = async (k: string) => { fetched++; return orig(k); };
		const r = await run(figma, { limit: 100 });
		expect(fetched).toBe(2); // 100 fill the window, the 101st match proves there is more
		expect(r).toMatchObject({ returned: 100, truncated: true, totalAtLeast: 101, next: { offset: 100 } });
		expect(r.total).toBeUndefined();
		const last = await run(fakeFigma(10, 3), { limit: 100 });
		expect(last).toMatchObject({ total: 30, truncated: false });
	});

	it("budget stop: returns what was collected, scanIncomplete and a resumable next (fake clock)", async () => {
		let t = 0;
		const clock = { now: () => t };
		const figma = fakeFigma(5, 6);
		const orig = figma.teamLibrary.getVariablesInLibraryCollectionAsync;
		figma.teamLibrary.getVariablesInLibraryCollectionAsync = async (k: string) => { t += 4000; return orig(k); };
		const r = await run(figma, { limit: 500, countAll: true, budgetMs: 10000 }, clock);
		expect(r.scanIncomplete).toBe(true);
		expect(r.truncated).toBe(true);
		expect(r.returned).toBeGreaterThan(0);
		expect(r.next.fromCollection).toBeGreaterThan(0);
		expect(r.remainingCollections.length).toBeGreaterThan(0);
		// resume from next: the rest arrives, nothing duplicated
		t = 0;
		const r2 = await run(figma, { limit: 500, countAll: true, budgetMs: 100000, fromCollection: r.next.fromCollection, offset: r.next.offset }, clock);
		const keys = [...r.variables, ...r2.variables].map((v: any) => v.key);
		expect(keys).toHaveLength(30);
		expect(new Set(keys).size).toBe(30);
	});

	it("countAll + budget stop after the window filled: next resumes the window, all 75 arrive once", async () => {
		// 6 collections: first has 50 variables, the rest 5 each; 4 s per collection, 10 s budget.
		let t = 0;
		const clock = { now: () => t };
		const cols = Array.from({ length: 6 }, (_, c) => ({ key: `col${c}`, name: `Col ${c}`, libraryName: "Lib" }));
		const figma = {
			teamLibrary: {
				getAvailableLibraryVariableCollectionsAsync: async () => cols,
				getVariablesInLibraryCollectionAsync: async (key: string) => {
					t += 4000;
					const n = key === "col0" ? 50 : 5;
					return Array.from({ length: n }, (_, i) => ({ name: `${key}/v${i}`, key: `${key}:${i}`, resolvedType: "COLOR" }));
				},
			},
		};
		const seen: string[] = [];
		const pages: any[] = [];
		let opts: Parameters<typeof buildLibraryVariablesCode>[0] = { limit: 10, countAll: true, budgetMs: 10000 };
		for (let i = 0; i < 40; i++) {
			t = 0;
			const r = await run(figma, opts, clock);
			pages.push(r);
			seen.push(...r.variables.map((v: any) => v.key));
			if (!r.next) break;
			opts = { ...opts, offset: r.next.offset, fromCollection: r.next.fromCollection };
		}
		expect(seen).toHaveLength(75);
		expect(new Set(seen).size).toBe(75);
		expect(pages.length).toBeGreaterThan(2);
		expect(pages.slice(0, -1).every((p) => p.next && p.truncated === true)).toBe(true);
		const last = pages[pages.length - 1];
		expect(last.next).toBeUndefined();
		expect(last.truncated).toBe(false);
		expect(last.scanIncomplete).toBeUndefined();
	});

	it("a slow collection after the check cannot lose the result: the post-fetch budget check stops before processing", async () => {
		let t = 0;
		const clock = { now: () => t };
		const figma = fakeFigma(5, 3);
		const orig = figma.teamLibrary.getVariablesInLibraryCollectionAsync;
		figma.teamLibrary.getVariablesInLibraryCollectionAsync = async (k: string) => { t += k === "col1" ? 50000 : 100; return orig(k); };
		const r = await run(figma, { limit: 50, countAll: true, budgetMs: 10000 }, clock);
		expect(r.scanIncomplete).toBe(true);
		expect(r.returned).toBe(5); // col0 kept
		expect(r.next.fromCollection).toBe(1);
	});

	it("rejects code injection through filters", async () => {
		const code = buildLibraryVariablesCode({ limit: 5, query: '"; throw new Error("x"); "' });
		expect(code).toContain(JSON.stringify('"; throw new error("x"); "'));
	});
});

describe("D5 mode selection", () => {
	const collections = new Map([
		["c1", { id: "c1", modes: [{ id: "m1", name: "Light" }, { id: "m2", name: "Dark" }] }],
		["c2", { id: "c2", modes: [{ id: "m3", name: "Default" }] }],
	]);
	const v1 = { variableCollectionId: "c1", valuesByMode: { m1: "#fff", m2: "#000" } };
	const v2 = { variableCollectionId: "c2", valuesByMode: { m3: 8 } };

	it("default is the first mode (unchanged), named in the result", () => {
		expect(pickModeValue(v1, collections)).toEqual({ value: "#fff", modeName: "Light", modeId: "m1", fallback: false });
	});

	it("selects by name (case-insensitive) or id", () => {
		expect(pickModeValue(v1, collections, "dark").value).toBe("#000");
		expect(pickModeValue(v1, collections, "m2").value).toBe("#000");
	});

	it("falls back to the first mode when the collection lacks the mode", () => {
		const r = pickModeValue(v2, collections, "Dark");
		expect(r).toEqual({ value: 8, modeName: "Default", modeId: "m3", fallback: true });
	});

	it("lists every mode name", () => {
		expect(allModeNames(collections.values())).toEqual(["Light", "Dark", "Default"]);
	});
});

describe("D6 token browser summary", () => {
	it("counts the omitted modes", () => {
		expect(firstModeSlice({ a: 1, b: 2, c: 3 })).toEqual({ valuesByMode: { a: 1 }, modesOmitted: 2 });
		expect(firstModeSlice({ a: 1 })).toEqual({ valuesByMode: { a: 1 }, modesOmitted: 0 });
		expect(firstModeSlice(undefined)).toEqual({ valuesByMode: undefined, modesOmitted: 0 });
		expect(firstModeSlice({})).toEqual({ valuesByMode: {}, modesOmitted: 0 });
	});
});
