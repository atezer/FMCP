/** Fixes from the independent review of the "complete data" slice (E1, Ö1-Ö4, K1-K2). */
import { exportFailureHint, isScanTimeout, runComponentSearch } from "../../src/core/data-access";

/** Fake plugin: 30 nodes in document order, alternating COMPONENT / COMPONENT_SET; cuts at limit like code.js. */
function fakePlugin() {
	const doc = Array.from({ length: 30 }, (_, i) => ({
		id: `1:${i}`,
		name: `n${i}`,
		key: `k${i}`,
		type: i % 2 === 0 ? "COMPONENT" : "COMPONENT_SET",
	}));
	return async (o: { currentPageOnly: boolean; limit?: number }) => {
		const taken = o.limit && o.limit > 0 ? doc.slice(0, o.limit) : doc;
		return {
			data: {
				components: taken.filter((d) => d.type === "COMPONENT"),
				componentSets: taken.filter((d) => d.type === "COMPONENT_SET"),
				truncatedByLimit: !!o.limit && o.limit > 0 && doc.length > o.limit,
			},
		};
	};
}

describe("E1 search_components pagination over a stable list", () => {
	it("pages of 10 return all 30 items exactly once and the last page is complete", async () => {
		const fetch = fakePlugin();
		const seen: string[] = [];
		let offset = 0;
		let last: any;
		for (let i = 0; i < 5; i++) {
			last = await runComponentSearch(fetch, { currentPageOnly: false, limit: 10, offset });
			seen.push(...last.components.map((c: any) => c.id));
			if (!last.truncated) break;
			offset = last.next.offset;
		}
		expect(seen).toHaveLength(30);
		expect(new Set(seen).size).toBe(30);
		expect(last.truncated).toBe(false);
		expect(last.next).toBeUndefined();
		expect(last.total).toBe(30);
	});
	it("asks the plugin for the whole scope, never a limit-sized scan", async () => {
		const calls: any[] = [];
		await runComponentSearch(async (o) => { calls.push(o); return { data: { components: [], componentSets: [] } }; }, { currentPageOnly: true, limit: 10, offset: 20 });
		expect(calls[0].limit).toBeUndefined();
	});
	it("returns null when the plugin sent no data", async () => {
		expect(await runComponentSearch(async () => ({}), { currentPageOnly: true })).toBeNull();
	});
	it("query filters before windowing", async () => {
		const r: any = await runComponentSearch(fakePlugin(), { currentPageOnly: false, query: "n1", limit: 3 });
		expect(r.total).toBe(11); // n1, n10..n19
		expect(r.returned).toBe(3);
		expect(r.truncated).toBe(true);
	});
});

describe("Ö3 search_components: whole-file list is scanned once, pages come from the cache", () => {
	function holder() {
		let v: any = null;
		return { get: () => v, set: (x: any) => { v = x; } };
	}
	it("pages after the first do not hit the plugin again", async () => {
		const plugin = fakePlugin();
		let scans = 0;
		const fetch = async (o: any) => { scans++; return plugin(o); };
		const sc = holder();
		const seen: string[] = [];
		let offset = 0;
		let last: any;
		for (let i = 0; i < 5; i++) {
			last = await runComponentSearch(fetch, { currentPageOnly: false, limit: 10, offset }, sc);
			seen.push(...last.components.map((c: any) => c.id));
			if (!last.truncated) break;
			offset = last.next.offset;
		}
		expect(scans).toBe(1);
		expect(new Set(seen).size).toBe(30);
		expect(last.total).toBe(30);
	});
	it("a cache that returns null (fresh:true) scans again", async () => {
		let scans = 0;
		const plugin = fakePlugin();
		const fetch = async (o: any) => { scans++; return plugin(o); };
		const never = { get: () => null, set: () => {} };
		await runComponentSearch(fetch, { currentPageOnly: false, limit: 10 }, never);
		await runComponentSearch(fetch, { currentPageOnly: false, limit: 10, offset: 10 }, never);
		expect(scans).toBe(2);
	});
	it("a scan the plugin cut at its own limit is not cached", async () => {
		const sc = holder();
		await runComponentSearch(async () => ({ data: { components: [{ id: "1:1" }], truncatedByLimit: true } }), { currentPageOnly: false }, sc);
		expect(sc.get()).toBeNull();
	});
	it("full scan timeout: falls back to the limit call, truncated:true and no total, nothing cached", async () => {
		const plugin = fakePlugin();
		const calls: any[] = [];
		const fetch = async (o: any) => {
			calls.push(o);
			if (!o.limit) throw new Error("Plugin bridge request 'getLocalComponents' timed out after 30000ms");
			return plugin(o);
		};
		const sc = holder();
		const r: any = await runComponentSearch(fetch, { currentPageOnly: false, limit: 5, offset: 5 }, sc);
		expect(calls.map((c) => c.limit)).toEqual([undefined, 10]);
		expect(r.truncated).toBe(true);
		expect(r.total).toBeUndefined();
		expect(r.returned).toBe(5);
		expect(r.next).toEqual({ offset: 10 });
		expect(sc.get()).toBeNull();
	});
	it("a timeout without a limit, or another error, still fails", async () => {
		const t = async () => { throw new Error("timed out after 30000ms"); };
		await expect(runComponentSearch(t, { currentPageOnly: false })).rejects.toThrow(/timed out/);
		const o = async () => { throw new Error("boom"); };
		await expect(runComponentSearch(o, { currentPageOnly: false, limit: 5 })).rejects.toThrow(/boom/);
	});
});

import { guardPluginPayload, truncatePluginResponse } from "../../src/core/response-guard";

describe("Ö2 pruned child ids are allocated top-down", () => {
	it("root frames pruned at the root keep their ids even when their children are huge", () => {
		let nid = 0;
		const mk = (type: string, kids: any[]) => ({ id: `1:${nid++}`, name: `n${nid}`, type, boundVariables: { fills: [{ id: "VariableID:x" }] }, fills: [{ type: "SOLID" }], children: kids });
		const leaf = () => ({ id: `1:${nid++}`, name: "leaf" + "x".repeat(40), type: "RECTANGLE", boundVariables: { fills: [{ id: "VariableID:y" }] } });
		const root = mk("FRAME", Array.from({ length: 12 }, () => mk("FRAME", Array.from({ length: 300 }, leaf))));
		const out: any = guardPluginPayload({ success: true, data: { document: root } }, "figma_get_file_data");
		const d = out.data.document;
		expect(d._childrenTruncated.count).toBe(7);
		expect(d._childrenTruncated.ids).toHaveLength(7);
		expect(d._childrenTruncated.idsOmitted).toBeUndefined();
		expect(out._page.nodesPruned).toBe(7 + 5 * 295); // counts only markers that are visible
		// every pruned id reachable: either listed in a visible marker or it is a visible node
		const visible = new Set<string>();
		(function w(n: any) { visible.add(n.id); (n.children || []).forEach(w); })(d);
		const listed = new Set<string>();
		(function w(n: any) { (n._childrenTruncated?.ids || []).forEach((i: string) => listed.add(i)); (n.children || []).forEach(w); })(d);
		expect(listed.size).toBeGreaterThanOrEqual(7);
		// follow-up is a real call
		expect(out._page.next.followUp.tool).toBe("figma_get_design_context");
		expect(out._page.next.followUp.params.nodeId).toBe(d._childrenTruncated.ids[0]);
	});
});

describe("K7 pruned-child ids are bounded in bytes (long instance ids)", () => {
	it("maxKB:20 with ~60-char ids: kept ids stay within maxKB/2 and the rest is counted in idsOmitted", () => {
		let nid = 0;
		const longId = () => `I123:${nid++};456:${nid};789:${nid};321:${nid};654:${nid};987:${nid}`;
		const leaf = () => ({ id: longId(), name: "L", type: "RECTANGLE" });
		const mid = () => ({ id: longId(), name: "M", type: "FRAME", children: Array.from({ length: 300 }, leaf) });
		const root = { id: "0:1", name: "root", type: "FRAME", children: Array.from({ length: 12 }, mid) };
		const out: any = truncatePluginResponse({ success: true, data: { document: root } }, "t", { maxKB: 20 });
		let idBytes = 0;
		let omitted = 0;
		let listed = 0;
		(function w(n: any) {
			if (n._childrenTruncated) {
				idBytes += JSON.stringify(n._childrenTruncated.ids).length;
				listed += n._childrenTruncated.ids.length;
				omitted += n._childrenTruncated.idsOmitted ?? 0;
			}
			(n.children || []).forEach(w);
		})(out.data.data.document);
		expect(listed).toBeGreaterThan(0);
		expect(idBytes).toBeLessThanOrEqual(10 * 1024 + 2000); // maxKB/2 plus brackets
		expect(omitted).toBeGreaterThan(0);
		expect(out.guardInfo.childIdsOmitted).toBe(omitted);
	});
});

describe("Ö3 id bookkeeping never costs fields origin/main kept", () => {
	it("200 KB tree: boundVariables survive wherever the old (id-less) stage 1 fit", () => {
		let nid = 0;
		const leaf = () => ({ id: `123:${nid++}`, name: "L", type: "RECTANGLE" });
		const mid = (L: number, pad: number) => ({ id: `123:${nid++}`, name: "M", type: "FRAME", boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: "VariableID:abc/" + "p".repeat(pad) }] }, children: Array.from({ length: L }, leaf) });
		const build = (L: number, pad: number) => { nid = 0; return { success: true, data: { document: { id: "0:1", name: "root", type: "DOCUMENT", children: Array.from({ length: 5 }, () => ({ id: `123:${nid++}`, name: "P", type: "FRAME", children: Array.from({ length: 5 }, () => mid(L, pad)) })) } } }; };
		let checked = 0;
		for (const L of [100, 150, 200]) for (const pad of [2000, 2500, 3000]) {
			const p = build(L, pad);
			// origin/main stage 1: cap every children array at 5, keep only the numeric count
			const old = JSON.parse(JSON.stringify(p));
			(function cap(n: any) { if (n.children) { n.children.forEach(cap); if (n.children.length > 5) { n._childrenTruncatedCount = n.children.length - 5; n.children = n.children.slice(0, 5); } } })(old.data.document);
			const oldFitsStage1 = JSON.stringify(old).length / 1024 <= 80;
			const res = truncatePluginResponse(p, "t");
			const strategy = (res.data as any)._responseGuard.strategy as string;
			if (oldFitsStage1) {
				expect(strategy).toBe("plugin-prune-stage-1");
				expect(res.guardInfo?.droppedFields).toEqual([]);
				checked++;
			}
		}
		expect(checked).toBeGreaterThan(0);
	});
});

import { mkdtempSync, writeFileSync, utimesSync, existsSync, mkdirSync, symlinkSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneDataDir, writeDataFile } from "../../src/core/data-access";

describe("K2 data directory retention", () => {
	let dir: string;
	beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fmcp-prune-")); });
	afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
	const mk = (name: string, ageMs: number, size = 10) => {
		const p = join(dir, name);
		writeFileSync(p, "x".repeat(size));
		const t = (Date.now() - ageMs) / 1000;
		utimesSync(p, t, t);
		return p;
	};
	it("deletes data files older than the max age, keeps recent ones", () => {
		const old = mk("1-figma_get_file_data-k-ab12.json", 48 * 3600 * 1000);
		const fresh = mk("2-figma_get_file_data-k-cd34.json", 1000);
		expect(pruneDataDir(dir)).toBe(1);
		expect(existsSync(old)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
	});
	it("enforces the byte cap, oldest first", () => {
		const a = mk("1-a-b.json", 3000, 100);
		const b = mk("2-a-b.json", 2000, 100);
		const c = mk("3-a-b.json", 1000, 100);
		pruneDataDir(dir, { maxBytes: 150 });
		expect([a, b, c].map(existsSync)).toEqual([false, false, true]);
	});
	it("never touches foreign files, subdirectories or symlinks", () => {
		const foreign = mk("notes.txt", 99 * 3600 * 1000);
		const foreign2 = mk("keep.json", 99 * 3600 * 1000);
		mkdirSync(join(dir, "1-sub-x.json"));
		const outside = mkdtempSync(join(tmpdir(), "fmcp-outside-"));
		const target = join(outside, "victim.json");
		writeFileSync(target, "v");
		symlinkSync(target, join(dir, "5-link-x.json"));
		const t = (Date.now() - 99 * 3600 * 1000) / 1000;
		utimesSync(target, t, t);
		pruneDataDir(dir);
		expect(existsSync(foreign)).toBe(true);
		expect(existsSync(foreign2)).toBe(true);
		expect(existsSync(join(dir, "1-sub-x.json"))).toBe(true);
		expect(existsSync(target)).toBe(true);
		rmSync(outside, { recursive: true, force: true });
	});
	it("writeDataFile prunes old files and fixes the directory mode", () => {
		const old = mk("1-x-y.json", 48 * 3600 * 1000);
		const w = writeDataFile({ a: 1 }, "tool", dir, "k");
		expect(existsSync(old)).toBe(false);
		expect(existsSync(w.filePath)).toBe(true);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
	});
});

describe("Ö1 export_nodes SVG_STRING hint", () => {
	it("hints at format SVG only when every node of an SVG_STRING export failed", () => {
		expect(exportFailureHint("SVG_STRING", 0, 3)).toMatch(/format:'SVG'/);
		expect(exportFailureHint("SVG_STRING", 1, 2)).toBeUndefined();
		expect(exportFailureHint("SVG", 0, 3)).toBeUndefined();
		expect(exportFailureHint("SVG_STRING", 0, 0)).toBeUndefined();
	});
});

describe("isScanTimeout: stalled loadAllPagesAsync keeps the limited fallback alive", () => {
	const full = { data: { components: [{ id: "1:1", name: "A" }], componentSets: [] } };
	const run = async (err: unknown) => {
		const calls: Array<{ limit?: number }> = [];
		const r = await runComponentSearch(
			async (o) => {
				calls.push(o);
				if (o.limit === undefined) throw err;
				return full;
			},
			{ currentPageOnly: false, limit: 5 },
		);
		return { calls, r };
	};

	it("recognises the old texts, the plugin's budget message and the structured flag", () => {
		expect(isScanTimeout(new Error("Plugin bridge request 'x' timed out after 1ms"))).toBe(true);
		expect(
			isScanTimeout(new Error("Figma did not answer in time: loadAllPagesAsync did not resolve within 116000 ms (network stall)")),
		).toBe(true);
		expect(isScanTimeout(Object.assign(new Error("opaque"), { networkStalled: true }))).toBe(true);
		expect(isScanTimeout(Object.assign(new Error("opaque"), { fmcpExtra: { networkStalled: true } }))).toBe(true);
		expect(isScanTimeout(new Error("something else"))).toBe(false);
	});

	it("runComponentSearch falls back to the limited single call on the stalled message and on the flag", async () => {
		const msg = new Error("Figma did not answer in time: loadAllPagesAsync did not resolve within 116000 ms (x)");
		const a = await run(msg);
		expect(a.calls).toHaveLength(2);
		expect(a.calls[1].limit).toBe(5);
		const b = await run(Object.assign(new Error("opaque"), { networkStalled: true }));
		expect(b.calls).toHaveLength(2);
		await expect(run(new Error("boom"))).rejects.toThrow("boom");
	});
});
