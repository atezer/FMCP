import { readFileSync } from "node:fs";
import { join } from "node:path";

// Every reply must leave the plugin through fmcpPost (it merges the structured failure fields).
// A direct figma.ui.postMessage call would silently skip that, so the count is pinned here.
describe("code.js — tek gecis noktasi (fmcpPost)", () => {
	const code = readFileSync(
		join(__dirname, "..", "..", "f-mcp-plugin", "code.js"),
		"utf8",
	);

	it("figma.ui.postMessage yalniz fmcpPost icinde cagrilir", () => {
		const direct = code.match(/figma\.ui\.postMessage\(/g) ?? [];
		expect(direct).toHaveLength(2);
		const body = code.slice(
			code.indexOf("function fmcpPost("),
			code.indexOf("\n}\n", code.indexOf("function fmcpPost(")),
		);
		expect(body.match(/figma\.ui\.postMessage\(/g)).toHaveLength(2);
	});

	it("figma.ui uzerine atama yapilmaz (API nesnesi salt okunur olabilir)", () => {
		expect(code).not.toMatch(/\.postMessage\s*=\s*function/);
	});
});
