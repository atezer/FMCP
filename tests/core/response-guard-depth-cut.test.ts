/** Ö1: deep node trees above maxKB are cut by level (ids kept), not flattened to ~3 levels by generic truncation. */
import { finalizePluginPayload } from "../../src/core/data-access";

function tree(id: string, b: number, L: number, pad: number): any {
	const n: any = {
		id,
		name: `Layer ${id}`,
		type: L ? "FRAME" : "TEXT",
		width: 100,
		height: 20,
	};
	if (!L) n.characters = "x".repeat(pad);
	if (L > 0) {
		n.children = [];
		for (let i = 0; i < b; i++)
			n.children.push(tree(`${id}:${i}`, b, L - 1, pad));
	}
	return n;
}
function levels(n: any): number {
	if (!n || typeof n !== "object") return 0;
	let m = 0;
	if (Array.isArray(n.children))
		for (const c of n.children) m = Math.max(m, levels(c));
	return 1 + m;
}
/** every `children` present in the tree is a real array */
function childrenAlwaysArray(n: any): boolean {
	if (!n || typeof n !== "object") return true;
	if ("children" in n && !Array.isArray(n.children)) return false;
	return (n.children ?? []).every(childrenAlwaysArray);
}
function guard(b: number, L: number, maxKB: number) {
	const data = { node: tree("1", b, L, 20), fileKey: "k", fileName: "F" };
	const inKB = JSON.stringify(data).length / 1024;
	const out: any = finalizePluginPayload(data, "figma_get_design_context", {
		maxKB,
		dataDir: "/nonexistent",
	});
	return { data, inKB, out, outKB: JSON.stringify(out).length / 1024 };
}
/** ids of every node cut off, gathered from the response's markers */
function markedIds(n: any, acc: string[] = []): string[] {
	if (!n || typeof n !== "object") return acc;
	if (n._childrenTruncated?.ids) acc.push(...n._childrenTruncated.ids);
	for (const c of n.children ?? []) markedIds(c, acc);
	return acc;
}

describe.each([
	[3, 8, 80],
	[2, 12, 250],
	[4, 6, 30],
])("b=%i L=%i maxKB=%i", (b, L, maxKB) => {
	it("fits the budget, uses a real part of it, keeps >3 levels and arrays", () => {
		const { inKB, out, outKB } = guard(b, L, maxKB);
		expect(inKB).toBeGreaterThan(maxKB);
		expect(out._page.stage).toBe("depth-cut");
		expect(out._page.depthCutAt).toBeGreaterThan(3);
		expect(out._page.depthCutNodes).toBeGreaterThan(0);
		expect(outKB).toBeLessThanOrEqual(maxKB);
		expect(outKB).toBeGreaterThan(maxKB * 0.4);
		expect(levels(out.node)).toBeGreaterThan(3);
		expect(levels(out.node)).toBe(out._page.depthCutAt);
		expect(childrenAlwaysArray(out.node)).toBe(true);
	});
	it("cut children are listed under _childrenTruncated.ids and counted", () => {
		const { out } = guard(b, L, maxKB);
		const cutParent = (function find(n: any): any {
			if (n._childrenTruncated && !n.children) return n;
			for (const c of n.children ?? []) {
				const f = find(c);
				if (f) return f;
			}
			return undefined;
		})(out.node);
		expect(cutParent).toBeDefined();
		expect(cutParent._childrenTruncated.count).toBe(b);
		expect(cutParent._childrenTruncated.ids).toEqual(
			Array.from({ length: b }, (_, i) => `${cutParent.id}:${i}`),
		);
		expect(cutParent._childrenTruncatedCount).toBe(b);
		expect(markedIds(out.node).length).toBeGreaterThan(0);
	});
});

describe("depth-cut details", () => {
	it("small tree keeps the old prune-4 result (stage 4, no depth cut)", () => {
		const { out } = guard(2, 8, 50);
		expect(out._page.stage).toBe("prune-4");
		expect(out._page.depthCutAt).toBeUndefined();
		expect(levels(out.node)).toBe(9);
	});
	it("merges with a marker stage 1 left on the cut node (count summed, ids joined)", () => {
		// P has 7 children: stage 1 keeps 5 and lists 2 ids; the depth cut removes the 5 as well
		const kids = Array.from({ length: 7 }, (_, i) => ({
			id: `k${i}`,
			name: "n".repeat(600),
			type: "TEXT",
		}));
		const root = {
			id: "r",
			name: "r",
			type: "FRAME",
			children: [{ id: "p", name: "p", type: "FRAME", children: kids }],
		};
		const out: any = finalizePluginPayload({ node: root }, "t", {
			maxKB: 2.5,
			dataDir: "/nonexistent",
		});
		expect(out._page.stage).toBe("depth-cut");
		expect(out._page.depthCutAt).toBe(2);
		expect(out._page.depthCutNodes).toBe(5);
		const p = out.node.children[0];
		expect(p.children).toBeUndefined();
		expect(p._childrenTruncated.count).toBe(7);
		expect([...p._childrenTruncated.ids].sort()).toEqual(
			kids.map((k) => k.id).sort(),
		);
		expect(p._childrenTruncatedCount).toBe(7);
		expect(p._childrenTruncated.idsOmitted).toBeUndefined();
	});
	it("when no cut fits, generic still runs and _page says how far it collapsed", () => {
		// the budget is eaten by something outside the node tree: no level cut can help
		let leaf: any = { id: "c0", name: "c", type: "FRAME", children: [] };
		for (let i = 1; i < 8; i++)
			leaf = { id: `c${i}`, name: "c", type: "FRAME", children: [leaf] };
		const data = {
			node: leaf,
			blob: Array.from({ length: 400 }, (_, i) => ({
				k: i,
				v: "z".repeat(200),
			})),
		};
		const out: any = finalizePluginPayload(data, "t", {
			maxKB: 5,
			dataDir: "/nonexistent",
		});
		expect(out._page.stage).toBe("generic");
		expect(out._page.depthCutAt).toBeUndefined();
		expect(out._page.depthCollapsedTo).toBeGreaterThan(0);
		expect(out._page.depthCollapsedTo).toBeLessThan(8);
	});
});

describe("depth-cut id counters come from the tree that is left", () => {
	function markers(n: any, acc: any[] = []): any[] {
		if (!n || typeof n !== "object") return acc;
		if (n._childrenTruncated) acc.push(n._childrenTruncated);
		for (const c of n.children ?? []) markers(c, acc);
		return acc;
	}
	it.each([
		[6, 6, 80],
		[6, 7, 250],
		[8, 5, 100],
	])(
		"b=%i L=%i maxKB=%i: cut children keep their ids, omitted is the real count",
		(b, L, maxKB) => {
			const data = { node: tree("1", b, L, 50) };
			const out: any = finalizePluginPayload(data, "figma_get_design_context", {
				maxKB,
				dataDir: "/nonexistent",
			});
			expect(out._page.stage).toBe("depth-cut");
			const ms = markers(out.node);
			const idsInOutput = ms.reduce((a, m) => a + m.ids.length, 0);
			const omittedInMarkers = ms.reduce((a, m) => a + (m.idsOmitted ?? 0), 0);
			// the reported omitted count only covers markers that are still in the response
			expect(out._page.childIdsOmitted ?? 0).toBe(omittedInMarkers);
			// cut nodes' children are listed while the 2000 id / byte budget allows
			const cutNodes = out._page.depthCutNodes as number;
			expect(idsInOutput).toBeGreaterThanOrEqual(Math.min(cutNodes, 1500));
			expect(idsInOutput).toBeLessThanOrEqual(2000);
			// every cut node has all its (<=b) children listed unless the budget ran out
			if (omittedInMarkers === 0) {
				for (const m of ms) expect(m.ids.length).toBe(m.count);
			}
		},
	);

	it("long ids: the kept ids stay within the byte budget (min(28 KB, maxKB/2)) and the rest is counted as omitted", () => {
		const maxKB = 80;
		const data = { node: tree(`${"x".repeat(60)}:1`, 6, 6, 50) };
		const out: any = finalizePluginPayload(data, "figma_get_design_context", {
			maxKB,
			dataDir: "/nonexistent",
		});
		expect(out._page.stage).toBe("depth-cut");
		const ms = markers(out.node);
		const idBytes = ms.reduce(
			(a, m) =>
				a + m.ids.reduce((x: number, id: string) => x + id.length + 3, 0),
			0,
		);
		const omitted = ms.reduce((a, m) => a + (m.idsOmitted ?? 0), 0);
		expect(idBytes).toBeLessThanOrEqual(Math.min(28 * 1024, maxKB * 512));
		expect(idBytes).toBeGreaterThan(20 * 1024); // the budget really is used
		expect(omitted).toBeGreaterThan(0); // and the ids that did not fit are counted
		expect(out._page.childIdsOmitted).toBe(omitted);
	});
});
