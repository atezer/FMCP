import { normalizeTokenValue } from "../../src/core/color-utils";
import {
	modeIdOf,
	pickModeValue,
	resolveAliasValue,
} from "../../src/core/data-access";
import { PluginBridgeServer, tokenFingerprint } from "../../src/core/plugin-bridge-server";
import { createHash } from "node:crypto";

// Real plugin shape: modes are { modeId, name }
const collections = new Map<string, any>([
	["c1", { id: "c1", defaultModeId: "m2", modes: [{ modeId: "m1", name: "Light" }, { modeId: "m2", name: "Dark" }] }],
	["c2", { id: "c2", defaultModeId: "n1", modes: [{ modeId: "n1", name: "Light" }, { modeId: "n2", name: "Dark" }] }],
]);
const primitives = {
	id: "V:p1", name: "gray/900", variableCollectionId: "c2",
	valuesByMode: { n1: { r: 0, g: 0, b: 0 }, n2: { r: 1, g: 1, b: 1 } },
};
const semantic = {
	id: "V:s1", name: "text/primary", variableCollectionId: "c1",
	valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: "V:p1" }, m2: { type: "VARIABLE_ALIAS", id: "V:p1" } },
};
const byId = new Map<string, any>([[primitives.id, primitives], [semantic.id, semantic]]);

describe("mode selection with the real { modeId, name } shape", () => {
	it("modeIdOf reads modeId, tolerates id", () => {
		expect(modeIdOf({ modeId: "a", name: "x" })).toBe("a");
		expect(modeIdOf({ id: "b", name: "x" })).toBe("b");
	});
	it("default is the collection's defaultModeId, not the first key", () => {
		const r = pickModeValue(semantic, collections);
		expect(r).toMatchObject({ modeId: "m2", modeName: "Dark", fallback: false });
	});
	it("selects by name or id", () => {
		expect(pickModeValue(semantic, collections, "light")).toMatchObject({ modeId: "m1", modeName: "Light" });
		expect(pickModeValue(semantic, collections, "m1")).toMatchObject({ modeId: "m1" });
	});
	it("unknown mode falls back to the default and says so", () => {
		expect(pickModeValue(semantic, collections, "Sepia")).toMatchObject({ modeId: "m2", fallback: true });
	});
});

describe("alias resolution", () => {
	it("cross-collection alias uses the mode of the same name", () => {
		const picked = pickModeValue(semantic, collections, "Light");
		const r = resolveAliasValue(picked.value, { collectionId: "c1", modeId: picked.modeId, modeName: picked.modeName }, byId, collections);
		expect(r.value).toEqual({ r: 0, g: 0, b: 0 });
		expect(r.aliasChain).toEqual(["gray/900"]);
		expect(normalizeTokenValue(r.value)).toBe("#000000");
		const dark = pickModeValue(semantic, collections, "Dark");
		const rd = resolveAliasValue(dark.value, { collectionId: "c1", modeId: dark.modeId, modeName: dark.modeName }, byId, collections);
		expect(normalizeTokenValue(rd.value)).toBe("#ffffff");
	});
	it("follows chains and reports missing targets and cycles", () => {
		const a: any = { id: "a", name: "a", variableCollectionId: "c2", valuesByMode: { n1: { type: "VARIABLE_ALIAS", id: "b" } } };
		const b: any = { id: "b", name: "b", variableCollectionId: "c2", valuesByMode: { n1: { type: "VARIABLE_ALIAS", id: "a" } } };
		const m = new Map<string, any>([["a", a], ["b", b]]);
		expect(resolveAliasValue(a.valuesByMode.n1, { collectionId: "c2", modeId: "n1" }, m, collections).unresolved).toBe("cycle");
		expect(resolveAliasValue({ type: "VARIABLE_ALIAS", id: "zz" }, { collectionId: "c2", modeId: "n1" }, m, collections)).toMatchObject({ unresolved: "missing", aliasChain: ["zz"] });
	});
	it("non-alias values pass through untouched", () => {
		expect(resolveAliasValue(16, { collectionId: "c2", modeId: "n1" }, byId, collections)).toEqual({ value: 16, aliasChain: [] });
	});
	it("composed colors get their alias parts resolved", () => {
		const opacityVar: any = { id: "o", name: "opacity/half", variableCollectionId: "c2", valuesByMode: { n1: 0.5 } };
		const m = new Map<string, any>([["o", opacityVar]]);
		const r = resolveAliasValue({ color: { r: 1, g: 0, b: 0 }, opacity: { type: "VARIABLE_ALIAS", id: "o" } }, { collectionId: "c2", modeId: "n1" }, m, collections);
		expect(r.aliasChain).toEqual(["opacity/half"]);
		expect(normalizeTokenValue(r.value)).toBe("#ff000080");
	});
});

describe("normalizeTokenValue for newer value types", () => {
	it("alias, rgb, rgba", () => {
		expect(normalizeTokenValue({ type: "VARIABLE_ALIAS", id: "x" })).toBe("alias:x");
		expect(normalizeTokenValue({ r: 1, g: 0, b: 0 })).toBe("#ff0000");
		expect(normalizeTokenValue({ r: 1, g: 0, b: 0, a: 1 })).toBe("#ff0000");
		expect(normalizeTokenValue({ r: 1, g: 0, b: 0, a: 0.5 })).toBe("#ff000080");
	});
	it("composed color with an alias part stays a readable string, never [object Object]", () => {
		const v = normalizeTokenValue({ color: { r: 1, g: 0, b: 0 }, opacity: { type: "VARIABLE_ALIAS", id: "x" } });
		expect(v).toBe("composed(color=#ff0000,opacity=alias:x)");
	});
	it("easing values", () => {
		expect(normalizeTokenValue({ type: "EASE_IN" })).toBe("easing:EASE_IN");
		expect(normalizeTokenValue({ type: "CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier: { x2: 3, x1: 1, y1: 2, y2: 4 } })).toBe('easing:CUSTOM_CUBIC_BEZIER({"x1":1,"x2":3,"y1":2,"y2":4})');
		expect(normalizeTokenValue({ type: "CUSTOM_SPRING", easingFunctionSpring: { bounce: 0.2 } })).toBe('easing:CUSTOM_SPRING({"bounce":0.2})');
	});
	it("unknown objects become stable JSON", () => {
		expect(normalizeTokenValue({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
		expect(normalizeTokenValue(12)).toBe("12");
		expect(normalizeTokenValue(true)).toBe("true");
		expect(normalizeTokenValue("  x ")).toBe("x");
	});
});

describe("REST token fingerprint", () => {
	it("is the first 8 hex chars of sha256 and never the token", () => {
		const token = "figd_example-token-value";
		const fp = tokenFingerprint(token);
		expect(fp).toBe(createHash("sha256").update(token).digest("hex").slice(0, 8));
		expect(fp).toMatch(/^[0-9a-f]{8}$/);
		expect(token).not.toContain(fp);
	});
	it("bridge records fingerprint and setBy", () => {
		const bridge = new PluginBridgeServer(0, {} as any);
		bridge.setFigmaRestToken("figd_abc", "env:FIGMA_REST_TOKEN");
		const info = bridge.getFigmaRestToken()!;
		expect(info.fingerprint).toBe(tokenFingerprint("figd_abc"));
		expect(info.setBy).toBe("env:FIGMA_REST_TOKEN");
		bridge.setFigmaRestToken("figd_abc");
		expect(bridge.getFigmaRestToken()!.setBy).toBeUndefined();
		bridge.clearFigmaRestToken();
	});
});
