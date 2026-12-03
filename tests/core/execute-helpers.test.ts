/** v1.10.2 — B6, B7 (execute success path), B12. */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	categorizeExecuteError,
	guardExecuteEnvelope,
	resolveExecuteTimeout,
	runGeneratedCode,
} from "../../src/core/execute-helpers";

describe("resolveExecuteTimeout", () => {
	it("read-only code → 15000 by default", () => {
		const r = resolveExecuteTimeout("return figma.currentPage.children.length;");
		expect(r).toEqual({ timeoutMs: 15000, clamped: false, defaulted: true });
	});

	it.each([
		["figma.createFrame(); return 1;"],
		["const n = await figma.getNodeByIdAsync('1:2'); n.name = 'x';"],
		["await figma.importComponentByKeyAsync('k');"],
		["await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();"],
		["await figma.loadAllPagesAsync(); return 1;"],
		["await figma.loadFontAsync({family:'Inter',style:'Regular'});"],
	])("mutating / library code → 30000: %s", (code) => {
		expect(resolveExecuteTimeout(code).timeoutMs).toBe(30000);
	});

	it("an explicit in-range value is used as is", () => {
		expect(resolveExecuteTimeout("figma.createFrame()", 5000)).toEqual({
			timeoutMs: 5000,
			clamped: false,
			defaulted: false,
		});
	});

	it("out-of-range values are clamped and the request is reported", () => {
		expect(resolveExecuteTimeout("return 1", 90000)).toEqual({
			timeoutMs: 30000,
			requested: 90000,
			clamped: true,
			defaulted: false,
		});
		const low = resolveExecuteTimeout("return 1", 100);
		expect(low.timeoutMs).toBe(3000);
		expect(low.requested).toBe(100);
	});

	it("non-finite values fall back to the default", () => {
		expect(resolveExecuteTimeout("return 1", Number.NaN).timeoutMs).toBe(15000);
	});
});

describe("categorizeExecuteError", () => {
	it("a real runtime error near the limit stays RUNTIME", () => {
		expect(categorizeExecuteError("Cannot read properties of undefined", 14000, 15000)).toBe("RUNTIME");
	});
	it("explicit timeout text → TIMEOUT regardless of duration", () => {
		expect(categorizeExecuteError("Execution timed out after 15000ms", 100, 15000)).toBe("TIMEOUT");
	});
	it("duration heuristic only applies to an empty message", () => {
		expect(categorizeExecuteError("", 14000, 15000)).toBe("TIMEOUT");
		expect(categorizeExecuteError("", 100, 15000)).toBe("RUNTIME");
	});
	it("other categories are unchanged", () => {
		expect(categorizeExecuteError("EXECUTION_STATE_UNKNOWN", 1, 15000)).toBe("STATE_UNKNOWN");
		expect(categorizeExecuteError("Unexpected token }", 1, 15000)).toBe("SYNTAX");
		expect(categorizeExecuteError("plugin not connected", 1, 15000)).toBe("CONNECTION");
		expect(categorizeExecuteError("font Inter not loaded", 1, 15000)).toBe("FONT_NOT_LOADED");
	});
});

describe("guardExecuteEnvelope", () => {
	it("small payloads are returned untouched (same reference)", () => {
		const e = { a: 1, _metrics: { durationMs: 3 } };
		expect(guardExecuteEnvelope(e)).toBe(e);
	});

	it("10,000-item result is cut below 80 KB while BLOCKING flags and metadata survive", () => {
		const items = Array.from({ length: 10000 }, (_, i) => ({ id: `1:${i}`, name: `Text ${i}`, characters: "lorem ipsum dolor" }));
		const enriched = {
			_DESIGN_SYSTEM_VIOLATIONS_BLOCKING: true,
			_designSystemViolations: { count: 1, severity: "BLOCKING" },
			_DISCOVERY_BUDGET_EXCEEDED_BLOCKING: true,
			result: items,
			_metrics: { durationMs: 12, timeoutMs: 15000 },
			_warnings: ["w"],
		};
		const out = guardExecuteEnvelope(enriched, "figma_execute", { maxKB: 80 }) as Record<string, unknown>;
		const size = JSON.stringify(out).length;
		expect(size).toBeLessThan(80 * 1024);
		expect(out._DESIGN_SYSTEM_VIOLATIONS_BLOCKING).toBe(true);
		expect(out._DISCOVERY_BUDGET_EXCEEDED_BLOCKING).toBe(true);
		expect(out._designSystemViolations).toEqual({ count: 1, severity: "BLOCKING" });
		expect(out._metrics).toEqual({ durationMs: 12, timeoutMs: 15000 });
		expect(out._truncated).toBeDefined();
	});

	it("a huge root array is wrapped with a truncation marker", () => {
		const items = Array.from({ length: 10000 }, (_, i) => ({ id: `1:${i}`, name: `Text ${i}`, characters: "lorem ipsum dolor" }));
		const out = guardExecuteEnvelope(items, "figma_execute", { maxKB: 80 }) as Record<string, unknown>;
		expect(out._truncated).toBeDefined();
		expect(Array.isArray(out.result)).toBe(true);
		expect(JSON.stringify(out).length).toBeLessThan(80 * 1024);
	});
});

describe("guardExecuteEnvelope: large string results (JSON.stringify chunk pattern)", () => {
	const envelopeOf = (str: string) => ({
		success: true,
		result: str,
		resultAnalysis: {},
		_metrics: { durationMs: 5, timeoutMs: 15000 },
	});

	it("146 KB, 300 KB and 1200 KB string results are returned unchanged by default (same as origin/main)", () => {
		for (const kb of [146, 300, 1200]) {
			const e = envelopeOf(JSON.stringify({ rows: "x".repeat(kb * 1024) }));
			expect(guardExecuteEnvelope(e)).toBe(e);
		}
	});

	it("with maxKB the string is cut to the allowed size, never to a stub, and _page says how to get the rest", () => {
		const str = JSON.stringify({ rows: "x".repeat(300 * 1024) });
		const out = guardExecuteEnvelope(envelopeOf(str), "figma_execute", { maxKB: 80 }) as any;
		expect(out.result.length).toBeGreaterThan(70 * 1024);
		expect(out.result.length).toBeLessThan(80 * 1024);
		expect(str.startsWith(out.result)).toBe(true);
		expect(out._page).toMatchObject({ truncated: true, unit: "chars", total: str.length, returned: out.result.length });
		expect(out._page.next.output).toBe("file");
		expect(out._truncated.hint).toMatch(/output:'file'/);
		expect(out._metrics).toEqual({ durationMs: 5, timeoutMs: 15000 });
	});

	it("maxKB above 250 is honoured (execute is not capped); it never returns more than the default", () => {
		const str = JSON.stringify({ rows: "x".repeat(600 * 1024) });
		const out = guardExecuteEnvelope(envelopeOf(str), "figma_execute", { maxKB: 400 }) as any;
		expect(out.result.length).toBeGreaterThan(390 * 1024);
		expect(out.result.length).toBeLessThan(400 * 1024);
		expect(out._page.next).toEqual({ output: "file" });
		expect(out._truncated.hint).not.toMatch(/250/);
		const e = envelopeOf(str);
		expect(guardExecuteEnvelope(e, "figma_execute", { maxKB: undefined })).toBe(e);
	});

	it("output:'file' writes the COMPLETE result (146 KB and 300 KB) and keeps flags on top", () => {
		const dir = mkdtempSync(join(tmpdir(), "fmcp-exec-test-"));
		try {
			for (const kb of [146, 300]) {
				const str = JSON.stringify({ rows: "y".repeat(kb * 1024) });
				const e = { _DESIGN_SYSTEM_VIOLATIONS_BLOCKING: true, ...envelopeOf(str) };
				const out = guardExecuteEnvelope(e, "figma_execute", { output: "file", dataDir: dir, hint: "k" }) as any;
				expect(out.output).toBe("file");
				expect(out._DESIGN_SYSTEM_VIOLATIONS_BLOCKING).toBe(true);
				expect(out.result).toBeUndefined();
				expect(JSON.stringify(out).length).toBeLessThan(5000);
				expect(JSON.parse(readFileSync(out.filePath, "utf8"))).toEqual(e);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("an envelope that only just exceeds the limit through metadata is NOT marked truncated", () => {
		const e = { success: true, result: { n: 1 }, _designSystemViolations: { blob: "v".repeat(100 * 1024) } };
		const out = guardExecuteEnvelope(e, "figma_execute", { maxKB: 80 }) as any;
		expect(out._truncated).toBeUndefined();
		expect(out.result).toEqual({ n: 1 });
	});

	it("an object result over the limit keeps the execute hint and gets _page", () => {
		const items = Array.from({ length: 10000 }, (_, i) => ({ id: `1:${i}`, c: "lorem ipsum dolor" }));
		const out = guardExecuteEnvelope({ success: true, result: items }, "figma_execute", { maxKB: 80 }) as any;
		expect(out._truncated.hint).toMatch(/output:'file'/);
		expect(out._page.truncated).toBe(true);
	});
});

describe("runGeneratedCode", () => {
	const runner = (result: unknown) => ({ executeCodeViaUI: async () => result });

	it("plugin success:false TIMEOUT → isError, errorCategory TIMEOUT, mayStillBeRunning", async () => {
		const r = await runGeneratedCode(runner({ success: false, error: "Execution timed out after 10000ms" }), "x", { timeout: 10000 });
		expect(r.isError).toBe(true);
		const body = JSON.parse(r.content[0].text);
		expect(body.success).toBe(false);
		expect(body.errorCategory).toBe("TIMEOUT");
		expect(body.mayStillBeRunning).toBe(true);
		expect(body.error).toContain("timed out");
		expect(body.hint).toBeTruthy();
	});

	it("plugin runtime error → isError RUNTIME without mayStillBeRunning", async () => {
		const r = await runGeneratedCode(runner({ success: false, error: "Cannot read properties of null" }), "x", { timeout: 10000 });
		const body = JSON.parse(r.content[0].text);
		expect(r.isError).toBe(true);
		expect(body.errorCategory).toBe("RUNTIME");
		expect(body.mayStillBeRunning).toBeUndefined();
	});

	it("a thrown bridge error is categorised too", async () => {
		const conn = { executeCodeViaUI: async () => { throw new Error("EXECUTION_STATE_UNKNOWN: lost"); } };
		const r = await runGeneratedCode(conn, "x", { timeout: 10000 });
		const body = JSON.parse(r.content[0].text);
		expect(r.isError).toBe(true);
		expect(body.errorCategory).toBe("STATE_UNKNOWN");
	});

	it("success keeps the legacy {success:true, ...result} shape", async () => {
		const r = await runGeneratedCode(runner({ id: "1:2", name: "F" }), "x", { timeout: 10000 });
		expect(r.isError).toBeUndefined();
		expect(JSON.parse(r.content[0].text)).toEqual({ success: true, id: "1:2", name: "F" });
	});

	it("raw mode returns the result as is", async () => {
		const r = await runGeneratedCode(runner([1, 2]), "x", { timeout: 10000, mode: "raw" });
		expect(JSON.parse(r.content[0].text)).toEqual([1, 2]);
	});
});
