/**
 * Dilim 2 review fixes (bridge side): the component-search fallback does not repeat a stalled
 * loadAllPagesAsync (O4), and a tool's error envelope carries the structured network fields (K2).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { safeToolHandler } from "../../src/core/tool-handler";
import { runComponentSearch } from "../../src/core/data-access";
import { networkFailureFields, pluginReplyError, toolErrorBody } from "../../src/core/plugin-bridge-server";

const stalledReply = (api: string) => ({
	success: false,
	error: `Figma did not answer in time: ${api} did not resolve within 116000 ms (network stall, or the page is not loaded yet).`,
	networkStalled: true,
	api,
	waitedMs: 116000,
});

describe("O4: component search fallback", () => {
	it("a stalled loadAllPagesAsync returns the first failure: ONE plugin call, no limited second scan", async () => {
		const calls: Array<number | undefined> = [];
		const p = runComponentSearch(
			async (o) => {
				calls.push(o.limit);
				return stalledReply("loadAllPagesAsync") as never;
			},
			{ currentPageOnly: false, limit: 20 },
		);
		await expect(p).rejects.toMatchObject({ networkStalled: true, api: "loadAllPagesAsync" });
		expect(calls).toEqual([undefined]);
	});

	it("any other scan timeout still takes the limited second scan", async () => {
		const calls: Array<number | undefined> = [];
		const res = await runComponentSearch(
			async (o) => {
				calls.push(o.limit);
				if (o.limit === undefined) return stalledReply("page.loadAsync") as never;
				return { data: { components: [{ id: "1:1", name: "Btn" }], componentSets: [] } };
			},
			{ currentPageOnly: false, limit: 20 },
		);
		expect(calls).toEqual([undefined, 20]);
		expect(res).not.toBeNull();
	});
});

describe("K2: tool error envelope", () => {
	it("an Error with the four fields puts them in the JSON next to success:false and the message", () => {
		const err = pluginReplyError({ error: "Figma did not answer in time: x", networkStalled: true, api: "getNodeByIdAsync", waitedMs: 5000, restFallback: "GET /v1/files/:key/nodes" });
		expect(JSON.parse(JSON.stringify(toolErrorBody(err)))).toEqual({
			success: false,
			error: "Figma did not answer in time: x",
			networkStalled: true,
			api: "getNodeByIdAsync",
			waitedMs: 5000,
			restFallback: "GET /v1/files/:key/nodes",
		});
	});

	it("a plain Error or a non-Error value stays {success:false, error}", () => {
		expect(toolErrorBody(new Error("boom"))).toEqual({ success: false, error: "boom" });
		expect(toolErrorBody("text")).toEqual({ success: false, error: "text" });
		expect(toolErrorBody(null)).toEqual({ success: false, error: "null" });
	});

	it("wrongly typed fields are ignored", () => {
		const e = Object.assign(new Error("x"), { networkStalled: "yes", api: 3, waitedMs: "5", restFallback: {} });
		expect(networkFailureFields(e)).toEqual({});
	});
});

describe("K-g: safeToolHandler is wired to toolErrorBody", () => {
	it("a thrown stall error becomes an isError envelope with the structured fields", async () => {
		const err = pluginReplyError({ error: "Figma did not answer in time: x", networkStalled: true, api: "getNodeByIdAsync", waitedMs: 5000 });
		const res = await safeToolHandler(async () => {
			throw err;
		})({});
		expect(res.isError).toBe(true);
		expect(JSON.parse(res.content[0].text)).toEqual({
			success: false,
			error: "Figma did not answer in time: x",
			networkStalled: true,
			api: "getNodeByIdAsync",
			waitedMs: 5000,
		});
	});

	it("a plain failure is {success:false, error}; a normal result passes through", async () => {
		const bad = await safeToolHandler(async () => {
			throw new Error("boom");
		})({});
		expect(JSON.parse(bad.content[0].text)).toEqual({ success: false, error: "boom" });
		const ok = { content: [{ type: "text" as const, text: "{}" }] };
		expect(await safeToolHandler(async () => ok)({})).toBe(ok);
	});

	it("local-plugin-only.ts uses this wrapper and defines no copy of its own", () => {
		const src = readFileSync(join(__dirname, "..", "..", "src", "local-plugin-only.ts"), "utf8");
		expect(src).toMatch(/import \{ safeToolHandler \} from "\.\/core\/tool-handler\.js"/);
		expect(src).not.toMatch(/function safeToolHandler/);
		expect(src).not.toMatch(/toolErrorBody/);
	});
});
