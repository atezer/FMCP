/** Depth policy of figma_get_file_data / figma_get_design_context: schema, clamp, deepRead, cache key. */
import {
	applyDepthNotice,
	depthCacheParams,
	depthSchema,
	planDepth,
} from "../../src/core/depth-policy";
import { PluginBridgeConnector } from "../../src/core/plugin-bridge-connector";
import { makeCacheKey } from "../../src/core/routing";

describe("depthSchema", () => {
	const schema = depthSchema(1);
	it("accepts 0..20 integers, defaults to the given value", () => {
		expect(schema.parse(undefined)).toBe(1);
		expect(schema.parse(0)).toBe(0);
		expect(schema.parse(20)).toBe(20);
		expect(depthSchema(2).parse(undefined)).toBe(2);
	});
	it("rejects above 20, below 0 and fractions", () => {
		expect(schema.safeParse(21).success).toBe(false);
		expect(schema.safeParse(-1).success).toBe(false);
		expect(schema.safeParse(2.5).success).toBe(false);
	});
	it("is optional (zod 4: a required field would break callers that omit depth)", () => {
		expect(schema.safeParse(undefined).success).toBe(true);
	});
	it("describes the limit without a version note", () => {
		const d = (schema as unknown as { description?: string }).description ?? "";
		expect(d).toMatch(/output:'file'/);
		expect(d).not.toMatch(/\bv\d+\.\d+/);
	});
});

describe("planDepth", () => {
	it("depth <= 3 is untouched, no deepRead", () => {
		expect(planDepth({ depth: 3 })).toEqual({ depth: 3, deepRead: false });
		expect(planDepth({ depth: 0, output: "file" })).toEqual({ depth: 0, deepRead: false });
		expect(planDepth({ depth: 2, maxKB: 50 })).toEqual({ depth: 2, deepRead: false });
	});
	it("depth > 3 without output:'file' / maxKB is lowered to 3 with depthClamped (not an error)", () => {
		const plan = planDepth({ depth: 6 });
		expect(plan.depth).toBe(3);
		expect(plan.deepRead).toBe(false);
		expect(plan.clamped).toMatchObject({ requested: 6, applied: 3 });
		expect(plan.clamped?.reason).toBeTruthy();
		expect(plan.clamped?.hint).toMatch(/output:'file'|maxKB/);
		// output:"inline" is not a budgeted output
		expect(planDepth({ depth: 6, output: "inline" }).clamped?.requested).toBe(6);
	});
	it("depth > 3 with output:'file' or maxKB keeps the depth and asks for a deep read", () => {
		expect(planDepth({ depth: 6, output: "file" })).toEqual({ depth: 6, deepRead: true });
		expect(planDepth({ depth: 20, maxKB: 100 })).toEqual({ depth: 20, deepRead: true });
	});
});

describe("applyDepthNotice", () => {
	it("puts the server clamp on the payload", () => {
		const plan = planDepth({ depth: 9 });
		const out = applyDepthNotice({ node: {} }, plan) as Record<string, unknown>;
		expect(out.depthClamped).toMatchObject({ requested: 9, applied: 3 });
	});
	it("old plugin (lowered a deep request to 3 itself): one depthClamped with the plugin-too-old hint", () => {
		const plan = planDepth({ depth: 6, output: "file" });
		const out = applyDepthNotice(
			{ node: {}, depthClamped: { requested: 6, applied: 3 } },
			plan,
		) as { depthClamped: Record<string, unknown> };
		expect(out.depthClamped).toMatchObject({ requested: 6, applied: 3, reason: "plugin-too-old" });
		expect(String(out.depthClamped.hint)).toMatch(/1\.10\.3/);
	});
	it("a new plugin's own notice (reason present) is kept", () => {
		const plan = planDepth({ depth: 20, output: "file" });
		const own = { requested: 25, applied: 20, reason: "maxDepth", hint: "x" };
		const out = applyDepthNotice({ depthClamped: own }, plan) as { depthClamped: unknown };
		expect(out.depthClamped).toBe(own);
	});
	it("leaves payloads without depthClamped, and non-objects, alone", () => {
		const plan = planDepth({ depth: 6, output: "file" });
		expect(applyDepthNotice({ a: 1 }, plan)).toEqual({ a: 1 });
		expect(applyDepthNotice(null, plan)).toBeNull();
		expect(applyDepthNotice(undefined, plan)).toBeUndefined();
	});
});

describe("cache key", () => {
	const key = (plan: ReturnType<typeof planDepth>) =>
		makeCacheKey("figma_get_file_data", { verbosity: "summary", ...depthCacheParams(plan) });
	it("a clamped depth-6 request does not share a key with a real depth-3 request", () => {
		expect(key(planDepth({ depth: 6 }))).not.toBe(key(planDepth({ depth: 3 })));
	});
	it("a deep read never shares a key with the plain read of the same depth", () => {
		expect(key(planDepth({ depth: 6, output: "file" }))).not.toBe(key(planDepth({ depth: 6 })));
	});
	it("plain depth <= 3 keys are stable (no extra fields)", () => {
		expect(key(planDepth({ depth: 2 }))).toBe(
			makeCacheKey("figma_get_file_data", { verbosity: "summary", depth: 2 }),
		);
	});
});

describe("connector passes deepRead to the plugin", () => {
	function connector() {
		const request = jest.fn(async () => ({}));
		const c = new PluginBridgeConnector({ request } as never, "KEY");
		return { c, request };
	}
	it("getDocumentStructure / getNodeContext: deepRead:true only when asked", async () => {
		const { c, request } = connector();
		await c.getDocumentStructure(6, "summary", { deepRead: true });
		expect(request).toHaveBeenLastCalledWith(
			"getDocumentStructure",
			{ depth: 6, verbosity: "summary", deepRead: true },
			"KEY",
		);
		await c.getNodeContext("1:2", 6, "summary", { deepRead: true });
		expect(request).toHaveBeenLastCalledWith(
			"getNodeContext",
			{ nodeId: "1:2", depth: 6, verbosity: "summary", deepRead: true },
			"KEY",
		);
		await c.getDocumentStructure(2, "summary", { includeLayout: true });
		expect(request).toHaveBeenLastCalledWith(
			"getDocumentStructure",
			{ depth: 2, verbosity: "summary", includeLayout: true },
			"KEY",
		);
		await c.getNodeContext("1:2", 1, "summary");
		expect(request).toHaveBeenLastCalledWith(
			"getNodeContext",
			{ nodeId: "1:2", depth: 1, verbosity: "summary" },
			"KEY",
		);
	});
});

describe("tool wiring (source)", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const src = (require("node:fs") as typeof import("node:fs")).readFileSync(
		"src/local-plugin-only.ts",
		"utf8",
	);
	const block = (name: string) => {
		const start = src.indexOf(`"${name}",`);
		return src.slice(start, start + 9000);
	};
	it.each(["figma_get_file_data", "figma_get_design_context"])(
		"%s uses the shared depth schema and plan",
		(name) => {
			const b = block(name);
			expect(b).toContain("depth: depthSchema(");
			expect(b).toContain("planDepth({ depth, output, maxKB })");
			expect(b).toContain("applyDepthNotice(");
			expect(b).toContain("...depthCacheParams(plan)");
			expect(b).not.toMatch(/\.max\(3\)/);
		},
	);
});
