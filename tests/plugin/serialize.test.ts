/**
 * P0-3: the execute-result serializer. Driven through the real EXECUTE_CODE
 * message so the test does not depend on how the function is exposed.
 */
import { execute, loadPlugin, makeNode } from "./harness";

async function run(code: string, setup?: (figma: any) => void) {
	const h = loadPlugin();
	if (setup) setup(h.figma);
	h.clear();
	const res = await execute(h, code);
	expect(res.success).toBe(true);
	return res.result;
}

describe("safeSerialize (execute result)", () => {
	it("keeps every key of a plain object that merely has id/type/name", async () => {
		const out = await run(
			"return { id: '1:2', type: 'FRAME', name: 'x', fills: [{ type: 'SOLID', opacity: 0.5 }], width: 5 };",
		);
		expect(out).toEqual({ id: "1:2", type: "FRAME", name: "x", fills: [{ type: "SOLID", opacity: 0.5 }], width: 5 });
		expect(out.__figmaNode).toBeUndefined();
	});

	it("keeps every key for arrays of such plain objects", async () => {
		const out = await run("return [1,2].map(function(n){ return { id: 'a'+n, type: 'T', name: 'n', x: n }; });");
		expect(out.map((o: any) => o.x)).toEqual([1, 2]);
	});

	it("still compacts REAL nodes to the backward compatible shape", async () => {
		const out = await run("return figma.currentPage;", (f) => {
			f.currentPage = makeNode({ id: "0:1", type: "PAGE", name: "Page 1", children: [{}, {}], width: 100 });
		});
		expect(out).toEqual({ __figmaNode: true, id: "0:1", type: "PAGE", name: "Page 1" });
	});

	it("does not throw on a removed node whose properties throw", async () => {
		const out = await run("return { n: figma.currentPage };", (f) => {
			const removed: any = { exportAsync: () => undefined };
			for (const k of ["id", "type", "name"]) {
				Object.defineProperty(removed, k, {
					get() {
						throw new Error("node removed");
					},
				});
			}
			f.currentPage = removed;
		});
		expect(out.n.__figmaNode).toBe(true);
		expect(out.n.id).toBeNull();
		expect(out.n.__unreadable).toBe(true);
	});

	it("represents figma.mixed explicitly instead of dropping it", async () => {
		const out = await run("return { fontSize: figma.mixed, list: [figma.mixed] };");
		expect(out.fontSize).toEqual({ __mixed: true });
		expect(out.list[0]).toEqual({ __mixed: true });
	});

	it("does not expand large byte buffers; small ones keep their data", async () => {
		const out = await run(
			"return { big: new Uint8Array(2000000), buf: new ArrayBuffer(5000000), small: new Uint8Array([1,2,3]) };",
		);
		expect(out.big).toEqual({ __bytes: true, type: "Uint8Array", byteLength: 2000000, length: 2000000, dataOmitted: true, inlineLimit: 256 });
		expect(out.buf).toEqual({ __bytes: true, type: "ArrayBuffer", byteLength: 5000000, dataOmitted: true, inlineLimit: 256 });
		expect(out.small).toEqual({ __bytes: true, type: "Uint8Array", byteLength: 3, length: 3, data: [1, 2, 3] });
	});

	it("serializes Map, Set and Date", async () => {
		const out = await run(
			"return { m: new Map([['a', 1]]), s: new Set([1, 2]), d: new Date(Date.UTC(2020, 0, 2, 3, 4, 5)), bad: new Date(NaN) };",
		);
		expect(out.m).toEqual({ __map: true, size: 1, entries: [["a", 1]] });
		expect(out.s).toEqual({ __set: true, size: 2, values: [1, 2] });
		expect(out.d).toBe("2020-01-02T03:04:05.000Z");
		expect(out.bad).toEqual({ __invalidDate: true });
	});

	it("keeps BigInt, NaN, Infinity and undefined-in-arrays visible", async () => {
		const out = await run("return { b: 12345678901234567890n, n: NaN, p: Infinity, q: -Infinity, a: [1, undefined, 3] };");
		expect(out.b).toBe("12345678901234567890");
		expect(out.n).toEqual({ __nonFinite: "NaN" });
		expect(out.p).toEqual({ __nonFinite: "Infinity" });
		expect(out.q).toEqual({ __nonFinite: "-Infinity" });
		expect(out.a).toEqual([1, { __undefined: true }, 3]);
	});

	it("marks functions", async () => {
		const out = await run("return { f: function() {}, g: () => 1 };");
		expect(out).toEqual({ f: "[function]", g: "[function]" });
	});

	it("marks circular references instead of throwing", async () => {
		const out = await run("var a = { name: 'a' }; a.self = a; a.list = [a]; return a;");
		expect(out.name).toBe("a");
		expect(out.self).toEqual({ __circular: true });
		expect(out.list).toEqual([{ __circular: true }]);
	});

	it("does not flag a shared (non-circular) reference as circular", async () => {
		const out = await run("var s = { v: 1 }; return { a: s, b: s };");
		expect(out).toEqual({ a: { v: 1 }, b: { v: 1 } });
	});

	it("isolates a throwing getter per key", async () => {
		const out = await run(
			"var o = { ok: 1 }; Object.defineProperty(o, 'bad', { enumerable: true, get: function() { throw new Error('nope'); } }); return o;",
		);
		expect(out.ok).toBe(1);
		expect(out.bad).toEqual({ __error: true, message: "nope" });
	});

	it("reports the depth cap with a marker", async () => {
		const out = await run("var o = {}; var c = o; for (var i = 0; i < 20; i++) { c.n = {}; c = c.n; } return o;");
		let cur = out;
		let depth = 0;
		while (cur && cur.n) {
			cur = cur.n;
			depth++;
		}
		expect(cur.__truncated).toBe(true);
		expect(cur.reason).toBe("max depth");
		expect(typeof cur.depth).toBe("number");
		expect(depth).toBeLessThan(20);
	});

	it("reports array and key caps with markers", async () => {
		const out = await run(
			"var big = {}; for (var i = 0; i < 300; i++) big['k' + i] = i; return { arr: new Array(600).fill(1), big: big };",
		);
		expect(out.arr).toHaveLength(501);
		expect(out.arr[500]).toEqual({ __truncated: true, kept: 500, totalItems: 600 });
		expect(out.big.__truncatedKeys).toEqual({ kept: 200, total: 300 });
		expect(Object.keys(out.big)).toHaveLength(201);
	});

	it("caps the total amount of values with a marker", async () => {
		const out = await run(
			"var rows = []; for (var i = 0; i < 400; i++) { var r = {}; for (var j = 0; j < 150; j++) r['k' + j] = { v: j }; rows.push(r); } return rows;",
		);
		expect(JSON.stringify(out)).toContain("max total values");
	});

	it("isolates a failing array element: the rest of the result survives", async () => {
		const out = await run(
			"var a = [1, 2, 3]; Object.defineProperty(a, 1, { enumerable: true, get: function() { throw new Error('bad element'); } }); return { list: a, other: 'ok' };",
		);
		expect(out.__serializationError).toBeUndefined();
		expect(out.other).toBe("ok");
		expect(out.list[0]).toBe(1);
		expect(out.list[1]).toEqual({ __error: true, message: "bad element" });
		expect(out.list[2]).toBe(3);
	});

	it("serializes Error objects to name/message/stack instead of {}", async () => {
		const out = await run("return { e: new TypeError('nope'), list: [new Error('x')] };");
		expect(out.e.name).toBe("TypeError");
		expect(out.e.message).toBe("nope");
		expect(typeof out.e.stack).toBe("string");
		expect(out.list[0].message).toBe("x");
	});

	it("reports a cut Error stack", async () => {
		const out = await run("var e = new Error('x'); e.stack = new Array(4000).join('abc'); return e;");
		expect(out.stack.length).toBe(2048);
		expect(out.stackTruncated).toBe(true);
		expect(out.stackLength).toBe(3999 * 3);
	});
});
