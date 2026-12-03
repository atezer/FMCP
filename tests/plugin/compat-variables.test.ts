/**
 * P0-5 (variable / collection serialization), P1-10 (scope conflict), E31 (console buffer).
 * Host-object mocks: only `id` is enumerable, every other field must be read by name.
 */
import { host, alias } from "./host";
import { loadPlugin, sleep } from "./harness";

const RED = { r: 1, g: 0, b: 0, a: 1 };

function makeVariables() {
	const variable = host({
		id: "VariableID:1:1",
		name: "color/brand",
		key: "key-1",
		resolvedType: "COLOR",
		variableCollectionId: "VariableCollectionId:1:0",
		valuesByMode: { "1:0": RED, "1:1": alias("VariableID:9:9") },
		scopes: ["ALL_FILLS"],
		description: "Brand colour",
		hiddenFromPublishing: true,
		remote: false,
		codeSyntax: { WEB: "var(--brand)", iOS: "Color.brand" },
	});
	const plainCollection = host({
		id: "VariableCollectionId:1:0",
		name: "Colors",
		key: "ck-1",
		modes: [
			{ modeId: "1:0", name: "Light" },
			{ modeId: "1:1", name: "Dark" },
		],
		defaultModeId: "1:0",
		variableIds: ["VariableID:1:1"],
		hiddenFromPublishing: false,
		remote: false,
		isExtension: false,
	});
	const extension = host({
		id: "VariableCollectionId:2:0",
		name: "Brand B",
		key: "ck-2",
		modes: [{ modeId: "2:0", name: "Light B", parentModeId: "1:0" }],
		defaultModeId: "2:0",
		variableIds: ["VariableID:1:1"],
		hiddenFromPublishing: true,
		remote: false,
		isExtension: true,
		parentVariableCollectionId: "VariableCollectionId:1:0",
		rootVariableCollectionId: "VariableCollectionId:1:0",
		variableOverrides: { "VariableID:1:1": { "2:0": { r: 0, g: 0, b: 1, a: 1 } } },
	});
	return { variable, plainCollection, extension };
}

function plugin() {
	const { variable, plainCollection, extension } = makeVariables();
	const h = loadPlugin({
		variables: {
			getLocalVariablesAsync: async () => [variable],
			getLocalVariableCollectionsAsync: async () => [plainCollection, extension],
			getVariableCollectionByIdAsync: async () => null,
			getVariableByIdAsync: async () => null,
		},
	});
	return h;
}

describe("variable and collection serialization (REFRESH_VARIABLES)", () => {
	it("keeps every field of a host variable, incl. codeSyntax, scopes, hiddenFromPublishing and alias values", async () => {
		const h = plugin();
		await sleep(5);
		h.clear();
		await h.send({ type: "REFRESH_VARIABLES", requestId: "r1" });
		const res = h.last("REFRESH_VARIABLES_RESULT", "r1");
		expect(res.success).toBe(true);
		const v = res.data.variables[0];
		expect(v).toMatchObject({
			id: "VariableID:1:1",
			name: "color/brand",
			key: "key-1",
			resolvedType: "COLOR",
			variableCollectionId: "VariableCollectionId:1:0",
			scopes: ["ALL_FILLS"],
			description: "Brand colour",
			hiddenFromPublishing: true,
			remote: false,
			codeSyntax: { WEB: "var(--brand)", iOS: "Color.brand" },
		});
		// every mode's value is kept; an alias stays an explicit alias object (never resolved away)
		expect(v.valuesByMode).toEqual({ "1:0": RED, "1:1": { type: "VARIABLE_ALIAS", id: "VariableID:9:9" } });
	});

	it("reports extended collections with parent ids, parentModeId and variableOverrides", async () => {
		const h = plugin();
		await sleep(5);
		h.clear();
		await h.send({ type: "REFRESH_VARIABLES", requestId: "r2" });
		const [plain, ext] = h.last("REFRESH_VARIABLES_RESULT", "r2").data.variableCollections;
		// plain collection: old fields, no extension noise
		expect(plain).toMatchObject({ id: "VariableCollectionId:1:0", name: "Colors", key: "ck-1", defaultModeId: "1:0", variableIds: ["VariableID:1:1"], hiddenFromPublishing: false, remote: false, isExtension: false });
		expect(plain.modes).toEqual([
			{ modeId: "1:0", name: "Light" },
			{ modeId: "1:1", name: "Dark" },
		]);
		expect(plain.variableOverrides).toBeUndefined();
		// extension: overrides + parents + parentModeId
		expect(ext.isExtension).toBe(true);
		expect(ext.parentVariableCollectionId).toBe("VariableCollectionId:1:0");
		expect(ext.rootVariableCollectionId).toBe("VariableCollectionId:1:0");
		expect(ext.hiddenFromPublishing).toBe(true);
		expect(ext.modes).toEqual([{ modeId: "2:0", name: "Light B", parentModeId: "1:0" }]);
		expect(ext.variableOverrides).toEqual({ "VariableID:1:1": { "2:0": { r: 0, g: 0, b: 1, a: 1 } } });
	});

	it("the startup VARIABLES_DATA push uses the same complete serializer", async () => {
		const h = plugin();
		await sleep(10);
		const startup = h.posted.find((m: any) => m.type === "VARIABLES_DATA");
		expect(startup).toBeDefined();
		const data = JSON.parse(JSON.stringify(startup.data));
		expect(data.variables[0].codeSyntax).toEqual({ WEB: "var(--brand)", iOS: "Color.brand" });
		expect(data.variableCollections[1].variableOverrides).toBeDefined();
	});

	it("a variable that is missing newer fields still serializes (no throw, old fields only)", async () => {
		const bare = host({
			id: "VariableID:3:1",
			name: "n",
			key: "k",
			resolvedType: "FLOAT",
			variableCollectionId: "c",
			valuesByMode: { "1:0": 4 },
			scopes: [],
			description: "",
			hiddenFromPublishing: false,
		});
		const h = loadPlugin({ variables: { getLocalVariablesAsync: async () => [bare], getLocalVariableCollectionsAsync: async () => [] } });
		await sleep(5);
		h.clear();
		await h.send({ type: "REFRESH_VARIABLES", requestId: "r3" });
		const v = h.last("REFRESH_VARIABLES_RESULT", "r3").data.variables[0];
		expect(v.remote).toBeUndefined();
		expect(v.codeSyntax).toBeUndefined();
		expect(v.valuesByMode).toEqual({ "1:0": 4 });
	});
});

describe("CREATE_VARIABLE scope conflict (P1-10)", () => {
	function setup() {
		const variable: any = { id: "VariableID:1:1", name: "x", key: "k", resolvedType: "COLOR", valuesByMode: {}, variableCollectionId: "c", scopes: [], description: "", hiddenFromPublishing: false, setValueForMode: jest.fn(), remove: jest.fn() };
		const collection = { id: "VariableCollectionId:1:0", name: "Colors", modes: [{ modeId: "1:0", name: "Light" }] };
		const createVariable = jest.fn(() => variable);
		const h = loadPlugin({ variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [], getVariableCollectionByIdAsync: async () => collection, createVariable } });
		h.clear();
		return { h, createVariable, variable };
	}
	const base = { type: "CREATE_VARIABLE", requestId: "q", collectionId: "VariableCollectionId:1:0", name: "x", resolvedType: "COLOR" };

	it("ALL_FILLS with STROKE_COLOR is not a conflict (stroke is a separate scope group)", async () => {
		const { h, createVariable, variable } = setup();
		await h.send({ ...base, scopes: ["ALL_FILLS", "STROKE_COLOR"] });
		expect(h.last("CREATE_VARIABLE_RESULT", "q").success).toBe(true);
		expect(createVariable).toHaveBeenCalledTimes(1);
		expect(variable.scopes).toEqual(["ALL_FILLS", "STROKE_COLOR"]);
	});

	it("a non-existent FILL_COLOR scope no longer fakes a conflict", async () => {
		const { h, createVariable } = setup();
		await h.send({ ...base, scopes: ["ALL_FILLS", "FILL_COLOR"] });
		expect(h.last("CREATE_VARIABLE_RESULT", "q").success).toBe(true);
		expect(createVariable).toHaveBeenCalledTimes(1);
	});

	it.each(["FRAME_FILL", "SHAPE_FILL", "TEXT_FILL"])("ALL_FILLS with %s is still rejected before creating", async (scope) => {
		const { h, createVariable } = setup();
		await h.send({ ...base, scopes: ["ALL_FILLS", scope] });
		const res = h.last("CREATE_VARIABLE_RESULT", "q");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(new RegExp(`^Scope conflict: ALL_FILLS cannot be combined with ${scope}\\.`));
		expect(createVariable).not.toHaveBeenCalled();
	});
});

describe("console buffer (E31)", () => {
	it("reports how many lines were pushed out of the 200-line ring buffer, and resets on clear", async () => {
		const h = loadPlugin();
		for (let i = 0; i < 260; i++) h.ctx.console.log("line " + i);
		h.clear();
		await h.send({ type: "GET_CONSOLE_LOGS", requestId: "c1", limit: 5 });
		const res = h.last("CONSOLE_LOGS_RESULT", "c1");
		expect(res.data.logs).toHaveLength(5);
		expect(res.data.total).toBe(200);
		expect(res.data.dropped).toBeGreaterThanOrEqual(60);
		await h.send({ type: "CLEAR_CONSOLE", requestId: "c2" });
		h.ctx.console.log("fresh");
		await h.send({ type: "GET_CONSOLE_LOGS", requestId: "c3" });
		expect(h.last("CONSOLE_LOGS_RESULT", "c3").data.dropped).toBeUndefined();
	});
});
