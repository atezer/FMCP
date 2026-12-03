/**
 * P0-2 (timed-out execute keeps running) and P1-2 (error stack/line/fileContext).
 */
import { execute, loadPlugin, sleep } from "./harness";

describe("EXECUTE_CODE timeout", () => {
	it("keeps the old error text and adds timedOut/stillRunning/startedAt", async () => {
		const h = loadPlugin();
		h.clear();
		const before = Date.now();
		const res = await execute(h, "await new Promise(function() {});", { timeout: 30 });
		expect(res.success).toBe(false);
		expect(res.error).toBe("Error: Execution timed out after 30ms");
		expect(res.timedOut).toBe(true);
		expect(res.stillRunning).toBe(true);
		expect(res.startedAt).toBeGreaterThanOrEqual(before);
		expect(res.fileContext).toEqual({ fileName: "Test file", fileKey: "test-file-key" });
	});

	it("warns the NEXT execute that an earlier one is still running", async () => {
		const h = loadPlugin();
		h.clear();
		const first = await execute(h, "return 1;");
		expect(first._previousStillRunning).toBeUndefined();

		await execute(h, "await new Promise(function() {});", { timeout: 20 });
		await sleep(15);
		const next = await execute(h, "return 2;");
		expect(next.success).toBe(true);
		expect(next._previousStillRunning).toHaveLength(1);
		expect(typeof next._previousStillRunning[0].elapsedMs).toBe("number");
		expect(next._previousStillRunning[0].elapsedMs).toBeGreaterThanOrEqual(10);
		expect(next._previousStillRunning[0].timedOut).toBe(true);

		// error responses carry it too
		const failing = await execute(h, "throw new Error('x');");
		expect(failing._previousStillRunning).toHaveLength(1);
	});

	it("logs a late completion and stops warning once the old execute has finished", async () => {
		const h = loadPlugin();
		h.clear();
		const res = await execute(h, "await new Promise(function(r) { setTimeout(r, 80); }); return 1;", { timeout: 20 });
		expect(res.timedOut).toBe(true);
		await sleep(150);
		const warned = h.logs.some((l) => l.level === "warn" && String(l.args[0]).includes("finished late"));
		expect(warned).toBe(true);
		const next = await execute(h, "return 2;");
		expect(next._previousStillRunning).toBeUndefined();
	});

	it("does not leak a registry entry when the request cannot even start", async () => {
		const h = loadPlugin();
		h.clear();
		await h.send({ type: "EXECUTE_CODE", requestId: "bad" }); // no code
		const next = await execute(h, "return 1;");
		expect(next._previousStillRunning).toBeUndefined();
	});

	it("a normal execute does not get timedOut fields", async () => {
		const h = loadPlugin();
		h.clear();
		const res = await execute(h, "throw new Error('boom');");
		expect(res.success).toBe(false);
		expect(res.error).toBe("Error: boom");
		expect(res.timedOut).toBeUndefined();
		expect(res.stillRunning).toBeUndefined();
	});
});

describe("EXECUTE_CODE error details", () => {
	it("returns stack, the user's line and fileContext on a runtime error", async () => {
		const h = loadPlugin();
		h.clear();
		const res = await execute(h, "var a = null;\nvar b = 1;\nreturn a.children;");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/^TypeError: /);
		expect(typeof res.stack).toBe("string");
		expect(res.stack.length).toBeLessThanOrEqual(2048);
		expect(res.fileContext).toEqual({ fileName: "Test file", fileKey: "test-file-key" });
		// Best effort (stack format of the real sandbox is unverified); in Node it is 3
		if (res.line !== undefined) {
			expect(res.line).toBe(3);
			expect(typeof res.column).toBe("number");
		}
	});

	it("truncates a huge stack to 2 KB", async () => {
		const h = loadPlugin();
		h.clear();
		const res = await execute(h, "var e = new Error('x'); e.stack = 'at ' + new Array(5000).join('long '); throw e;");
		expect(res.stack.length).toBe(2048);
	});

	it("adds fileContext to a syntax error response", async () => {
		const h = loadPlugin();
		h.clear();
		const res = await execute(h, "return (;");
		expect(res.success).toBe(false);
		expect(res.error).toMatch(/^Syntax error: /);
		expect(res.fileContext).toEqual({ fileName: "Test file", fileKey: "test-file-key" });
	});
});
