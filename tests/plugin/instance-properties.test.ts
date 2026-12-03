/**
 * P0-5 SET_INSTANCE_PROPERTIES and P0-4 INSTANTIATE_COMPONENT honest results.
 */
import { loadPlugin, nodesOf } from "./harness";

function makeInstance(props: Record<string, unknown>, extra: Record<string, unknown> = {}): any {
	const inst: any = {
		id: "20:1",
		type: "INSTANCE",
		name: "Button",
		x: 0,
		y: 0,
		width: 10,
		height: 10,
		componentProperties: props,
		setProperties: jest.fn(),
		resize: jest.fn(),
		remove: jest.fn(),
		getMainComponentAsync: async () => ({ id: "5:5" }),
		...extra,
	};
	return inst;
}

const PROPS = {
	"Label#1:2": { type: "TEXT", value: "a" },
	"Show icon#1:3": { type: "BOOLEAN", value: true },
	Size: { type: "VARIANT", value: "M" },
};

describe("SET_INSTANCE_PROPERTIES", () => {
	it("reports skipped (typo) properties with the available names; success stays true", async () => {
		const h = loadPlugin();
		const inst = makeInstance(PROPS);
		nodesOf(h)["9:1"] = inst;
		h.clear();
		await h.send({ type: "SET_INSTANCE_PROPERTIES", requestId: "q", nodeId: "9:1", properties: { Label: "Save", Stat: "Disabled" } });
		const res = h.last("SET_INSTANCE_PROPERTIES_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.instance.propertiesSet).toEqual(["Label#1:2"]);
		expect(inst.setProperties).toHaveBeenCalledWith({ "Label#1:2": "Save" });
		expect(res.instance.skipped).toEqual([
			{ name: "Stat", reason: "property not found", available: ["Label#1:2", "Show icon#1:3", "Size"] },
		]);
		expect(res.instance.ambiguous).toBeUndefined();
	});

	it("reports ambiguous prefix matches but keeps first-match-wins", async () => {
		const h = loadPlugin();
		const inst = makeInstance({ "Label#1:2": { type: "TEXT", value: "a" }, "Label#1:9": { type: "TEXT", value: "b" } });
		nodesOf(h)["9:1"] = inst;
		h.clear();
		await h.send({ type: "SET_INSTANCE_PROPERTIES", requestId: "q", nodeId: "9:1", properties: { Label: "Save" } });
		const res = h.last("SET_INSTANCE_PROPERTIES_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.instance.propertiesSet).toEqual(["Label#1:2"]);
		expect(res.instance.ambiguous).toEqual([{ name: "Label", used: "Label#1:2", matches: ["Label#1:2", "Label#1:9"] }]);
		expect(res.instance.skipped).toBeUndefined();
	});

	it("an exact name wins and is not ambiguous", async () => {
		const h = loadPlugin();
		const inst = makeInstance({ Label: { type: "VARIANT", value: "x" }, "Label#1:2": { type: "TEXT", value: "a" } });
		nodesOf(h)["9:1"] = inst;
		h.clear();
		await h.send({ type: "SET_INSTANCE_PROPERTIES", requestId: "q", nodeId: "9:1", properties: { Label: "y" } });
		const res = h.last("SET_INSTANCE_PROPERTIES_RESULT", "q");
		expect(res.instance.propertiesSet).toEqual(["Label"]);
		expect(res.instance.ambiguous).toBeUndefined();
	});

	it("keeps the old error text when nothing matches, and adds skipped", async () => {
		const h = loadPlugin();
		nodesOf(h)["9:1"] = makeInstance(PROPS);
		h.clear();
		await h.send({ type: "SET_INSTANCE_PROPERTIES", requestId: "q", nodeId: "9:1", properties: { Nope: 1 } });
		const res = h.last("SET_INSTANCE_PROPERTIES_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toBe("No valid properties to set. Available properties: Label#1:2, Show icon#1:3, Size");
		expect(res.skipped).toHaveLength(1);
	});
});

describe("INSTANTIATE_COMPONENT", () => {
	function setup(inst: any, extraNodes: Record<string, any> = {}) {
		const h = loadPlugin();
		const component = { id: "3:3", type: "COMPONENT", name: "Button", createInstance: () => inst };
		Object.assign(nodesOf(h), { "3:3": component }, extraNodes);
		h.clear();
		return h;
	}

	it("matches overrides by the '#suffix' name and reports the ones it could not apply", async () => {
		const inst = makeInstance(PROPS);
		const h = setup(inst);
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "3:3", overrides: { Label: "Save", Typo: "x" } });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(true);
		expect(inst.setProperties).toHaveBeenCalledWith({ "Label#1:2": "Save" });
		expect(inst.setProperties).not.toHaveBeenCalledWith({ Typo: "x" });
		expect(res.instance.skipped).toEqual([
			{ kind: "override", name: "Typo", reason: "property not found", available: ["Label#1:2", "Show icon#1:3", "Size"] },
		]);
		expect(res.instance.id).toBe("20:1");
	});

	it("reports an override whose setProperties throws", async () => {
		const inst = makeInstance(PROPS, {
			setProperties: jest.fn(() => {
				throw new Error("bad value");
			}),
		});
		const h = setup(inst);
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "3:3", overrides: { Size: "XXL" } });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.instance.skipped[0]).toMatchObject({ kind: "override", name: "Size", key: "Size", reason: "setProperties failed: bad value" });
	});

	it("reports a variant that could not be applied", async () => {
		const inst = makeInstance(PROPS, {
			setProperties: jest.fn(() => {
				throw new Error("no such variant");
			}),
		});
		const h = setup(inst);
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "3:3", variant: { Size: "Z" } });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.instance.skipped[0]).toMatchObject({ kind: "variant", reason: "setProperties failed: no such variant" });
	});

	it("flags variantFallback when no variant matched and the first one was used", async () => {
		// setProperties(variant) fails -> the first variant really stays in place
		const inst = makeInstance(PROPS, {
			setProperties: jest.fn(() => {
				throw new Error("no such variant");
			}),
		});
		const set = {
			id: "4:4",
			type: "COMPONENT_SET",
			name: "Button",
			children: [
				{ id: "4:5", type: "COMPONENT", name: "Size=S", createInstance: () => inst },
				{ id: "4:6", type: "COMPONENT", name: "Size=M", createInstance: () => inst },
			],
		};
		const h = setup(inst, { "4:4": set });
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "4:4", variant: { Size: "XL" } });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.instance.variantFallback).toBe(true);

		h.clear();
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q2", nodeId: "4:4", variant: { Size: "M" } });
		expect(h.last("INSTANTIATE_COMPONENT_RESULT", "q2").instance.variantFallback).toBeUndefined();

		h.clear();
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q3", nodeId: "4:4" });
		expect(h.last("INSTANTIATE_COMPONENT_RESULT", "q3").instance.variantFallback).toBeUndefined();
	});

	it("flags parentMissing when the parent is not found or cannot hold children", async () => {
		const inst = makeInstance(PROPS);
		const h = setup(inst, { "7:7": { id: "7:7", type: "TEXT" } });
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "3:3", parentId: "99:9" });
		expect(h.last("INSTANTIATE_COMPONENT_RESULT", "q").instance.parentMissing).toBe(true);

		h.clear();
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q2", nodeId: "3:3", parentId: "7:7" });
		expect(h.last("INSTANTIATE_COMPONENT_RESULT", "q2").instance.parentMissing).toBe(true);
	});

	it("appends to a good parent without parentMissing", async () => {
		const inst = makeInstance(PROPS);
		const parent = { id: "8:8", type: "FRAME", appendChild: jest.fn() };
		const h = setup(inst, { "8:8": parent });
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "3:3", parentId: "8:8" });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(parent.appendChild).toHaveBeenCalledWith(inst);
		expect(res.instance.parentMissing).toBeUndefined();
		expect(res.instance.skipped).toBeUndefined();
	});

	it("removes the orphan instance when a step after createInstance throws", async () => {
		const inst = makeInstance(PROPS, {
			resize: jest.fn(() => {
				throw new Error("resize failed");
			}),
		});
		const h = setup(inst);
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "3:3", size: { width: 1, height: 1 } });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toBe("resize failed");
		expect(inst.remove).toHaveBeenCalledTimes(1);
		expect(res.orphanRemoved).toBe(true);
	});

	it("does not try to remove anything when the component is not found", async () => {
		const h = loadPlugin();
		h.clear();
		await h.send({ type: "INSTANTIATE_COMPONENT", requestId: "q", nodeId: "0:0" });
		const res = h.last("INSTANTIATE_COMPONENT_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/^Component not found\./);
		expect(res.orphanRemoved).toBeUndefined();
	});
});
