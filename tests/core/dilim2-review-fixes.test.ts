/**
 * Dilim 2 review fixes (bridge side): the component-search fallback does not repeat a stalled
 * loadAllPagesAsync (O4), and a tool's error envelope carries the structured network fields (K2).
 */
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
