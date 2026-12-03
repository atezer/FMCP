/**
 * P1-4: CREATE_VARIABLE validates before creating and rolls back on failure.
 */
import { loadPlugin } from "./harness";

function setup(variableOverrides: Record<string, unknown> = {}) {
	const variable: any = {
		id: "VariableID:1:1",
		name: "color/primary",
		key: "k",
		resolvedType: "COLOR",
		valuesByMode: {},
		variableCollectionId: "VariableCollectionId:1:0",
		scopes: [],
		description: "",
		hiddenFromPublishing: false,
		setValueForMode: jest.fn(),
		remove: jest.fn(),
		...variableOverrides,
	};
	const collection = { id: "VariableCollectionId:1:0", name: "Colors", modes: [{ modeId: "1:0", name: "Light" }] };
	const createVariable = jest.fn(() => variable);
	const h = loadPlugin({
		variables: {
			getLocalVariablesAsync: async () => [],
			getLocalVariableCollectionsAsync: async () => [],
			getVariableCollectionByIdAsync: async () => collection,
			createVariable,
		},
	});
	h.clear();
	return { h, variable, createVariable };
}

const base = { type: "CREATE_VARIABLE", requestId: "q", collectionId: "VariableCollectionId:1:0", name: "color/primary", resolvedType: "COLOR" };

describe("CREATE_VARIABLE", () => {
	it("rejects a scope conflict BEFORE creating (same error text)", async () => {
		const { h, createVariable } = setup();
		await h.send({ ...base, scopes: ["ALL_FILLS", "FRAME_FILL"] });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/^Scope conflict: ALL_FILLS cannot be combined with FRAME_FILL\./);
		expect(createVariable).not.toHaveBeenCalled();
	});

	it("rejects a malformed hex value BEFORE creating", async () => {
		const { h, createVariable } = setup();
		await h.send({ ...base, valuesByMode: { "1:0": "#zzz" } });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/Invalid hex color/);
		expect(createVariable).not.toHaveBeenCalled();
	});

	it("rejects a modeId that is not in the collection BEFORE creating", async () => {
		const { h, createVariable } = setup();
		await h.send({ ...base, valuesByMode: { "9:9": "#ff0000" } });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/Invalid modeId "9:9"/);
		expect(res.error).toContain("1:0");
		expect(createVariable).not.toHaveBeenCalled();
	});

	it("removes the half-made variable when something fails after creation", async () => {
		const { h, variable, createVariable } = setup({
			setValueForMode: jest.fn(() => {
				throw new Error("value rejected by Figma");
			}),
		});
		await h.send({ ...base, valuesByMode: { "1:0": "#ff0000" } });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(createVariable).toHaveBeenCalledTimes(1);
		expect(res.success).toBe(false);
		expect(res.error).toBe("value rejected by Figma");
		expect(variable.remove).toHaveBeenCalledTimes(1);
		expect(res.variableRemoved).toBe(true);
	});

	it("removes the variable when setting scopes fails", async () => {
		const { h, variable } = setup();
		Object.defineProperty(variable, "scopes", {
			get: () => [],
			set: () => {
				throw new Error("scope not allowed for type");
			},
		});
		await h.send({ ...base, scopes: ["TEXT_FILL"] });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(res.success).toBe(false);
		expect(variable.remove).toHaveBeenCalledTimes(1);
	});

	it("happy path creates the variable once and never removes it", async () => {
		const { h, variable, createVariable } = setup();
		await h.send({ ...base, valuesByMode: { "1:0": "#ff0000" }, scopes: ["ALL_FILLS"], description: "d" });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(res.success).toBe(true);
		expect(res.variable.id).toBe("VariableID:1:1");
		expect(createVariable).toHaveBeenCalledTimes(1);
		expect(variable.setValueForMode).toHaveBeenCalledWith("1:0", { r: 1, g: 0, b: 0, a: 1 });
		expect(variable.remove).not.toHaveBeenCalled();
		expect(res.variableRemoved).toBeUndefined();
	});
});
