/**
 * Big-file regression: loadAllPagesAsync no longer has a fixed 60 s cap. Its budget comes from the request's
 * own deadline (UI timeout minus margin); with no known deadline the call is not cut at all.
 */
import * as vm from "vm";
import { loadPlugin } from "./harness";

const hang = () => new Promise<never>(() => {});

function setup() {
	return loadPlugin({ loadAllPagesAsync: hang, root: { name: "File", children: [] } });
}

describe("loadAllPagesAsync budget derives from the request deadline", () => {
	it("the three loadAllPages requests get UI timeout minus the margin (116 s / 116 s / 86 s)", () => {
		const h = setup();
		const left = (type: string) =>
			vm.runInContext(
				`(function(){var m={type:'${type}'};fmcpStampDeadline(m);return m.__fmcpDeadline-Date.now();})()`,
				h.ctx,
			) as number;
		expect(left("GET_LOCAL_COMPONENTS")).toBeGreaterThan(115000);
		expect(left("GET_LOCAL_COMPONENTS")).toBeLessThanOrEqual(116000);
		expect(left("SEARCH_LIBRARY_ASSETS")).toBeGreaterThan(115000);
		expect(left("GET_DOCUMENT_STRUCTURE")).toBeGreaterThan(85000);
		expect(left("GET_DOCUMENT_STRUCTURE")).toBeLessThanOrEqual(86000);
	});

	it("no fixed constant: without a deadline the wait is not cut; with one it is derived from it", async () => {
		const h = setup();
		expect(vm.runInContext("FMCP_READ_BUDGETS.loadAllPages === Infinity", h.ctx)).toBe(true);
		// no deadline: resolves with the late value instead of failing
		const late = vm.runInContext(
			"fmcpReadBudget(new Promise(function (r) { setTimeout(function () { r('done'); }, 80); }), FMCP_READ_BUDGETS.loadAllPages, 'loadAllPagesAsync')",
			h.ctx,
		);
		await expect(late).resolves.toBe("done");
	});

	it.each([
		["GET_LOCAL_COMPONENTS", { currentPageOnly: false }],
		["GET_DOCUMENT_STRUCTURE", {}],
	])("%s: a stalled load ends at its own deadline with the networkStalled structure", async (type, extra) => {
		const h = setup();
		const t0 = Date.now();
		await h.send({ type, requestId: "r1", ...extra, __fmcpDeadline: Date.now() + 1200 });
		const res = h.last(type + "_RESULT", "r1");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/did not answer in time/);
		expect(Date.now() - t0).toBeLessThan(5000);
		expect(res.error).not.toMatch(/within 60000 ms/);
	});
});
