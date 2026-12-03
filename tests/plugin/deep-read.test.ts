/**
 * Deep read (depth > 3 with deepRead:true): depth cap 20, shared node budget, request deadline,
 * counted truncation (_budgetTruncated). Plain reads keep their old output.
 */
import * as vm from "vm";
import { hostNode } from "./host";
import { loadPlugin, nodesOf } from "./harness";

function ctx(h: any, nodeId: string, extra: Record<string, unknown> = {}) {
	return h
		.send({ type: "GET_NODE_CONTEXT", requestId: "q", nodeId, ...extra })
		.then(() => h.last("GET_NODE_CONTEXT_RESULT", "q"));
}

/** chain of `levels` nested frames: 7:0 > 7:1 > ... > 7:levels */
function chain(levels: number, prefix = "7") {
	let leaf: any = hostNode("FRAME", {
		id: `${prefix}:${levels}`,
		children: [],
	});
	for (let i = levels - 1; i >= 0; i--)
		leaf = hostNode("FRAME", { id: `${prefix}:${i}`, children: [leaf] });
	return leaf;
}

function wide(rootId: string, n: number) {
	const kids: any[] = [];
	for (let i = 0; i < n; i++)
		kids.push(
			hostNode("TEXT", { id: `${rootId}.${i}`, characters: "x", children: [] }),
		);
	return hostNode("FRAME", { id: rootId, children: kids });
}

function depthOf(n: any): number {
	let d = 0;
	while (n.children && n.children.length) {
		n = n.children[0];
		d++;
	}
	return d;
}

describe("deep read depth cap", () => {
	it("deepRead:true opens depth 6 completely (no depthClamped, no truncation notes)", async () => {
		const h = loadPlugin();
		nodesOf(h)["7:0"] = chain(6);
		const res = await ctx(h, "7:0", { depth: 6, deepRead: true });
		expect(res.success).toBe(true);
		expect(res.data.depthClamped).toBeUndefined();
		expect(res.data._depthTruncated).toBeUndefined();
		expect(res.data._budgetTruncated).toBeUndefined();
		expect(depthOf(res.data.node)).toBe(6);
	});
	it("without deepRead depth 6 is still lowered to 3 with the old depthClamped shape", async () => {
		const h = loadPlugin();
		nodesOf(h)["7:0"] = chain(6);
		const res = await ctx(h, "7:0", { depth: 6 });
		expect(res.data.depthClamped).toEqual({ requested: 6, applied: 3 });
		expect(res.data._depthTruncated).toEqual({ depth: 3, nodes: 1 });
		expect(res.data._budgetTruncated).toBeUndefined();
		expect(depthOf(res.data.node)).toBe(3);
	});
	it("deepRead caps at 20 and reports it", async () => {
		const h = loadPlugin();
		nodesOf(h)["7:0"] = chain(25);
		const res = await ctx(h, "7:0", { depth: 25, deepRead: true });
		expect(res.data.depthClamped).toMatchObject({
			requested: 25,
			applied: 20,
			reason: "maxDepth",
		});
		expect(typeof res.data.depthClamped.hint).toBe("string");
		expect(depthOf(res.data.node)).toBe(20);
		expect(res.data._depthTruncated).toEqual({ depth: 20, nodes: 1 });
	});
	it("deepRead with depth <= 3 behaves like a plain read", async () => {
		const h = loadPlugin();
		nodesOf(h)["7:0"] = chain(6);
		const plain = await ctx(h, "7:0", { depth: 2 });
		const deep = await ctx(h, "7:0", { depth: 2, deepRead: true });
		expect(deep.data).toEqual(plain.data);
	});
});

describe("deep read node budget", () => {
	it("stops opening nodes after the budget and counts the cut nodes", async () => {
		const h = loadPlugin();
		(h.ctx as any).FMCP_DEEP_NODE_BUDGET = 5;
		nodesOf(h)["8:0"] = wide("8:0", 10);
		const res = await ctx(h, "8:0", { depth: 6, deepRead: true });
		const kids = res.data.node.children;
		expect(kids).toHaveLength(10);
		// root + 4 children opened (budget 5); 6 stubs that keep their id
		const stubs = kids.filter((k: any) => k.budgetTruncated === true);
		expect(stubs).toHaveLength(6);
		expect(stubs[0]).toEqual({
			id: "8:0.4",
			name: expect.any(String),
			type: "TEXT",
			budgetTruncated: true,
		});
		expect(
			kids.slice(0, 4).every((k: any) => k.budgetTruncated === undefined),
		).toBe(true);
		expect(res.data._budgetTruncated).toMatchObject({
			reason: "nodeBudget",
			limit: 5,
			limitUnit: "nodes",
			nodesCut: 6,
		});
		expect(typeof res.data._budgetTruncated.hint).toBe("string");
	});
	it("stubs keep childCount of the unopened subtree", async () => {
		const h = loadPlugin();
		(h.ctx as any).FMCP_DEEP_NODE_BUDGET = 1;
		const a = hostNode("FRAME", {
			id: "9:1",
			children: [
				hostNode("TEXT", { id: "9:1.1", children: [] }),
				hostNode("TEXT", { id: "9:1.2", children: [] }),
			],
		});
		const b = hostNode("FRAME", {
			id: "9:2",
			children: [hostNode("TEXT", { id: "9:2.1", children: [] })],
		});
		nodesOf(h)["9:0"] = hostNode("FRAME", { id: "9:0", children: [a, b] });
		const res = await ctx(h, "9:0", { depth: 5, deepRead: true });
		const [first, second] = res.data.node.children;
		expect(first.budgetTruncated).toBe(true);
		expect(first.childCount).toBe(2);
		expect(second.budgetTruncated).toBe(true);
		expect(res.data._budgetTruncated.nodesCut).toBe(2);
	});
	it("the real budget is 20000 nodes", async () => {
		const h = loadPlugin();
		nodesOf(h)["8:1"] = wide("8:1", 20100);
		const res = await ctx(h, "8:1", { depth: 4, deepRead: true });
		// root + 19999 children opened, 101 cut
		expect(res.data._budgetTruncated).toMatchObject({
			reason: "nodeBudget",
			limit: 20000,
			limitUnit: "nodes",
			nodesCut: 101,
		});
	});
	it("a tree inside the budget carries no _budgetTruncated", async () => {
		const h = loadPlugin();
		nodesOf(h)["8:2"] = wide("8:2", 50);
		const res = await ctx(h, "8:2", { depth: 6, deepRead: true });
		expect(res.data._budgetTruncated).toBeUndefined();
		expect(res.data.node.children).toHaveLength(50);
	});
});

describe("deep read deadline", () => {
	it("an expired request deadline leaves the children unopened and says so", async () => {
		const h = loadPlugin();
		nodesOf(h)["8:3"] = wide("8:3", 5);
		const res = await ctx(h, "8:3", {
			depth: 6,
			deepRead: true,
			__fmcpDeadline: Date.now() - 1,
		});
		expect(res.success).toBe(true);
		expect(res.data.node.id).toBe("8:3");
		expect(
			res.data.node.children.every((k: any) => k.budgetTruncated === true),
		).toBe(true);
		expect(res.data._budgetTruncated).toMatchObject({
			reason: "deadline",
			limitUnit: "ms",
			nodesCut: 5,
		});
		expect(res.data._budgetTruncated.limit).toBeGreaterThanOrEqual(0);
	});
	it("GET_NODE_CONTEXT is stamped on arrival with the 90 s UI timeout minus the margin", () => {
		const h = loadPlugin();
		expect((h.ctx as any).FMCP_READ_UI_TIMEOUTS.GET_NODE_CONTEXT).toBe(90000);
		const left = vm.runInContext(
			"(function(){var m={type:'GET_NODE_CONTEXT'};fmcpStampDeadline(m);return m.__fmcpDeadline-Date.now();})()",
			h.ctx,
		) as number;
		expect(left).toBeGreaterThan(85000);
		expect(left).toBeLessThanOrEqual(86000);
	});
	it("a slow getNodeByIdAsync does not push the deadline past the request's arrival time", async () => {
		const h = loadPlugin();
		nodesOf(h)["8:5"] = wide("8:5", 5);
		const ui = (h.ctx as any).FMCP_READ_UI_TIMEOUTS;
		ui.GET_NODE_CONTEXT = 300; // tiny window, no margin: the deadline lapses while the node is still being fetched
		(h.ctx as any).FMCP_READ_DEADLINE_MARGIN_MS = 0;
		const nodes = nodesOf(h);
		h.figma.getNodeByIdAsync = async (id: string) => {
			await new Promise((r) => setTimeout(r, 600));
			return nodes[id] || null;
		};
		const res = await ctx(h, "8:5", { depth: 6, deepRead: true });
		expect(res.success).toBe(true);
		expect(res.data._budgetTruncated).toMatchObject({
			reason: "deadline",
			limitUnit: "ms",
			nodesCut: 5,
		});
	});
	it("without a stamped deadline one is derived from the UI timeout (a fresh read is not cut)", async () => {
		const h = loadPlugin();
		nodesOf(h)["8:4"] = wide("8:4", 5);
		const res = await ctx(h, "8:4", { depth: 6, deepRead: true });
		expect(res.data._budgetTruncated).toBeUndefined();
	});
});

describe("GET_DOCUMENT_STRUCTURE deep read", () => {
	function structure(h: any, extra: Record<string, unknown>) {
		return h
			.send({ type: "GET_DOCUMENT_STRUCTURE", requestId: "d", ...extra })
			.then(() => h.last("GET_DOCUMENT_STRUCTURE_RESULT", "d"));
	}
	function setup(h: any) {
		const page = hostNode("PAGE", { id: "0:1", children: [chain(6, "6")] });
		h.figma.root = { name: "Test file", id: "0:0", children: [page] };
		h.figma.loadAllPagesAsync = async () => undefined;
	}
	it("opens past depth 3 only with deepRead", async () => {
		const h = loadPlugin();
		setup(h);
		const deep = await structure(h, { depth: 8, deepRead: true });
		expect(deep.success).toBe(true);
		expect(deep.data.depthClamped).toBeUndefined();
		expect(depthOf(deep.data.document.children[0])).toBe(7);
		const plain = await structure(h, { depth: 8 });
		expect(plain.data.depthClamped).toEqual({ requested: 8, applied: 3 });
		expect(depthOf(plain.data.document.children[0])).toBe(2);
	});
	it("reports a node-budget cut on the whole file", async () => {
		const h = loadPlugin();
		setup(h);
		(h.ctx as any).FMCP_DEEP_NODE_BUDGET = 3;
		const res = await structure(h, { depth: 8, deepRead: true });
		expect(res.data._budgetTruncated).toMatchObject({
			reason: "nodeBudget",
			limit: 3,
		});
		expect(res.data._budgetTruncated.nodesCut).toBeGreaterThan(0);
	});
});
