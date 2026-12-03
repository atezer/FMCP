/**
 * Regression tests for the review findings on the first plugin slice
 * (serializer + in-flight registry + instantiate + UI timeout).
 */
import { loadPlugin, nodesOf, execute, sleep } from "./harness";
import { host } from "./host";
import { loadUi } from "./ui-loader";

describe("serializer: Error fields (review 1)", () => {
	it("keeps own enumerable fields (code, nodeId) and cause of an Error", async () => {
		const h = loadPlugin();
		const res = await execute(
			h,
			"const e = new Error('boom'); e.code = 'E42'; e.nodeId = '1:2'; e.cause = new Error('inner'); e.cause.code = 'E1'; return { e };",
		);
		expect(res.success).toBe(true);
		const e = res.result.e;
		expect(e.name).toBe("Error");
		expect(e.message).toBe("boom");
		expect(e.code).toBe("E42");
		expect(e.nodeId).toBe("1:2");
		expect(e.cause.message).toBe("inner");
		expect(e.cause.code).toBe("E1");
	});
});

describe("in-flight registry (review 2, 7)", () => {
	it("reports an earlier execute that finished DURING this one as not running (live registry)", async () => {
		const h = loadPlugin();
		await execute(h, "await new Promise(function(r) { setTimeout(r, 60); }); return 1;", { timeout: 10 });
		const next = await execute(h, "await new Promise(function(r) { setTimeout(r, 200); }); return 2;", { timeout: 2000 });
		expect(next.success).toBe(true);
		expect(next._previousStillRunning).toHaveLength(1);
		expect(next._previousStillRunning[0].stillRunning).toBe(false);
		expect(next._previousStillRunning[0].timedOut).toBe(true);
		// elapsed is the old job's own duration (about 60ms), not this execute's 200ms
		expect(next._previousStillRunning[0].elapsedMs).toBeLessThan(150);
		expect(next._previousStillRunningNow).toBe(0);
	});

	it("reports one that is still running as running, with a fresh elapsedMs", async () => {
		const h = loadPlugin();
		await execute(h, "await new Promise(function() {});", { timeout: 10 });
		const next = await execute(h, "await new Promise(function(r) { setTimeout(r, 60); }); return 2;", { timeout: 2000 });
		expect(next._previousStillRunning[0].stillRunning).toBe(true);
		expect(next._previousStillRunning[0].elapsedMs).toBeGreaterThanOrEqual(60);
		expect(next._previousStillRunningNow).toBe(1);
	});

	it("lists at most 10 entries and keeps the registry bounded", async () => {
		const h = loadPlugin();
		for (let i = 0; i < 60; i++) await execute(h, "await new Promise(function() {});", { timeout: 1 });
		const next = await execute(h, "return 1;");
		expect(next._previousStillRunning.length).toBe(10);
		expect(next._previousStillRunningTotal).toBeLessThanOrEqual(50);
		expect(next._previousStillRunningTotal).toBeGreaterThan(10);
	});
});

describe("serializer: markers carry numbers (review 4, 5, 6)", () => {
	it("byte views report byteLength, element length and that data was omitted", async () => {
		const h = loadPlugin();
		const res = await execute(h, "return { f: new Float32Array(4), big: new Uint8Array(1000) };");
		expect(res.result.f).toMatchObject({ __bytes: true, type: "Float32Array", byteLength: 16, length: 4 });
		expect(res.result.f.data).toHaveLength(16);
		expect(res.result.big).toMatchObject({ byteLength: 1000, dataOmitted: true, inlineLimit: 256 });
	});

	it("the 'max total values' marker says what kind of value and how many items were lost", async () => {
		const h = loadPlugin();
		const res = await execute(
			h,
			"const rows = []; for (let i = 0; i < 450; i++) { const o = {}; for (let k = 0; k < 50; k++) o['k' + k] = { v: k }; rows.push(o); } return rows;",
		);
		const flat = JSON.stringify(res.result);
		expect(flat).toContain('"reason":"max total values"');
		const marker = (res.result as any[]).find((r) => r && r.reason === "max total values");
		expect(marker.kind).toBe("object");
		expect(marker.totalItems).toBe(50);
	});

	it("has a total string budget", async () => {
		const h = loadPlugin();
		const res = await execute(h, "const s = 'x'.repeat(900000); return [s, s, s, s];");
		const out = res.result as any[];
		expect(out[0]).toHaveLength(900000);
		expect(out[2]).toMatchObject({ __truncated: true, reason: "max total characters", length: 900000 });
	});

	it("represents undefined the same way in arrays and object fields; RegExp becomes text", async () => {
		const h = loadPlugin();
		const res = await execute(h, "return { a: undefined, b: [undefined], r: /ab+/g, n: new Number(3) };");
		expect(res.result.a).toEqual({ __undefined: true });
		expect(res.result.b).toEqual([{ __undefined: true }]);
		expect(res.result.r).toBe("/ab+/g");
		expect(res.result.n).toBe(3);
	});
});

describe("host-like nodes (review 10)", () => {
	it("a node whose methods live on the prototype and only `id` is enumerable stays a __figmaNode", async () => {
		class FakeNode {
			get id() {
				return "7:7";
			}
			get type() {
				return "FRAME";
			}
			get name() {
				return "Hero";
			}
			get removed() {
				return false;
			}
			getPluginData() {
				return "";
			}
		}
		const node: any = new FakeNode();
		expect(Object.keys(node)).toEqual([]); // nothing enumerable at all, like a host object
		const h = loadPlugin();
		nodesOf(h)["7:7"] = node;
		const res = await execute(h, "const n = await figma.getNodeByIdAsync('7:7'); return { n, plain: { id: '1', type: 'X', name: 'y', w: 5 } };");
		expect(res.result.n).toEqual({ __figmaNode: true, id: "7:7", type: "FRAME", name: "Hero" });
		expect(res.result.plain).toEqual({ id: "1", type: "X", name: "y", w: 5 });
	});

	it("variables and collections get honest labels instead of __figmaNode", async () => {
		const variable = host({ id: "VariableID:1:1", name: "c", key: "k", resolvedType: "COLOR", getPluginData: () => "", resolveForConsumer: () => ({}) });
		const collection = host({ id: "VariableCollectionId:1:0", name: "col", key: "ck", defaultModeId: "1:0", variableIds: [], getPluginData: () => "" });
		const h = loadPlugin({ variables: { getLocalVariablesAsync: async () => [variable], getLocalVariableCollectionsAsync: async () => [collection] } });
		const res = await execute(h, "return { v: (await figma.variables.getLocalVariablesAsync())[0], c: (await figma.variables.getLocalVariableCollectionsAsync())[0] };");
		expect(res.result.v).toEqual({ __figmaVariable: true, id: "VariableID:1:1", name: "c", resolvedType: "COLOR", key: "k" });
		expect(res.result.c).toEqual({ __figmaVariableCollection: true, id: "VariableCollectionId:1:0", name: "col", key: "ck" });
	});
});

describe("instantiate / instance props (review 3, 9)", () => {
	function inst(extra: Record<string, unknown> = {}): any {
		return {
			id: "20:1",
			type: "INSTANCE",
			name: "B",
			x: 0,
			y: 0,
			width: 1,
			height: 1,
			componentProperties: { "Label#1:2": { type: "TEXT", value: "a" } },
			setProperties: jest.fn(),
			resize: jest.fn(),
			remove: jest.fn(),
			getMainComponentAsync: async () => ({ id: "5:5" }),
			...extra,
		};
	}

	it("variantFallback is not reported when the requested variant was applied afterwards", async () => {
		const i = inst();
		const set = {
			id: "4:4",
			type: "COMPONENT_SET",
			name: "Button",
			children: [
				{ id: "4:5", type: "COMPONENT", name: "State=Default", createInstance: () => i },
				{ id: "4:6", type: "COMPONENT", name: "State=Hover", createInstance: () => i },
			],
		};
		const h = loadPlugin();
		nodesOf(h)["4:4"] = set;
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "4:4", variant: { State: "Hover", "Label#1:2": "Kaydet" } });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(true);
		expect(i.setProperties).toHaveBeenCalledWith({ State: "Hover", "Label#1:2": "Kaydet" });
		expect(res.instance.variantFallback).toBeUndefined();
	});

	it("a property named like an Object.prototype member is not an exact match", async () => {
		const i = inst();
		const h = loadPlugin();
		nodesOf(h)["9:1"] = i;
		await h.send({ type: "SET_INSTANCE_PROPERTIES", requestId: "q", nodeId: "9:1", properties: { constructor: "x", Label: "ok" } });
		const res = h.last("SET_INSTANCE_PROPERTIES_RESULT", "q");
		expect(res.success).toBe(true);
		expect(i.setProperties).toHaveBeenCalledWith({ "Label#1:2": "ok" });
		expect(res.instance.skipped.map((s: any) => s.name)).toContain("constructor");
	});
});

describe("ui.html executeCode timeout (review 8)", () => {
	it("a UI-side timeout is returned with structured fields", async () => {
		const win = loadUi();
		win.sendPluginCommand = () => Promise.reject(new Error("EXECUTE_CODE request timed out after 20000ms"));
		const res = JSON.parse(JSON.stringify(await win.executeCode("1", 15000)));
		expect(res).toMatchObject({ success: false, timedOut: true, stillRunning: "unknown", source: "ui" });
		expect(res.error).toMatch(/timed out/);
	});

	it("other UI errors stay plain", async () => {
		const win = loadUi();
		win.sendPluginCommand = () => Promise.reject(new Error("socket closed"));
		const res = JSON.parse(JSON.stringify(await win.executeCode("1")));
		expect(res).toEqual({ success: false, error: "socket closed" });
	});
});
