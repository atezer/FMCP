/** figma_export_nodes: SVG_STRING text must reach the AI (plugin reply -> connector -> result map). */
import { mapExportResults } from "../../src/core/data-access";
import { PluginBridgeConnector } from "../../src/core/plugin-bridge-connector";

describe("figma_export_nodes result mapping", () => {
	it("forwards the svg text of an SVG_STRING export (plugin reply through the real connector)", async () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
		const bridge = {
			request: async (method: string) => {
				expect(method).toBe("batchExportNodes");
				return {
					results: [
						{ nodeId: "1:2", name: "Icon", format: "SVG_STRING", svg, byteLength: svg.length },
					],
				};
			},
		};
		const conn = new PluginBridgeConnector(bridge as never, "FK");
		const reply = await conn.batchExportNodes({ nodeIds: ["1:2"], format: "SVG_STRING" });
		const [r] = mapExportResults(reply.results);
		expect(r.svg).toBe(svg);
		expect(r.base64).toBeUndefined();
		expect(r.byteLength).toBe(svg.length);
	});

	it("other formats are unchanged (base64 kept, no svg key)", () => {
		const [ok, bad] = mapExportResults([
			{ nodeId: "1:1", name: "A", format: "PNG", base64: "AAAA", byteLength: 3 },
			{ nodeId: "1:3", error: "boom" },
		]);
		expect(ok).toEqual({ nodeId: "1:1", name: "A", format: "PNG", byteLength: 3, base64: "AAAA" });
		expect("svg" in ok).toBe(false);
		expect(bad.error).toBe("boom");
	});
});
