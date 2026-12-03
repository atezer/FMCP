/**
 * ui.html: the failure path of handleResult must forward every field of the
 * plugin message (stack, timedOut, fileContext, ...) except type/requestId,
 * exactly as the success path already forwards its fields.
 *
 * The inline <script> of ui.html is run in a vm context with a stubbed DOM and
 * WebSocket; no network or ports.
 */
import { loadUi } from "./ui-loader";

describe("ui.html handleResult", () => {
	function deliver(win: any, pluginMessage: Record<string, unknown>): any {
		let resolved: any;
		win.__figmaPendingRequests.set(pluginMessage.requestId, { resolve: (r: any) => (resolved = r), timeoutId: null });
		win.onmessage({ data: { pluginMessage } });
		return JSON.parse(JSON.stringify(resolved));
	}

	it("forwards all failure fields except type/requestId", () => {
		const win = loadUi();
		const out = deliver(win, {
			type: "EXECUTE_CODE_RESULT",
			requestId: "r1",
			success: false,
			error: "Error: Execution timed out after 50ms",
			timedOut: true,
			stillRunning: true,
			startedAt: 123,
			stack: "at x",
			line: 3,
			fileContext: { fileName: "F", fileKey: "k" },
			_previousStillRunning: [{ elapsedMs: 5 }],
		});
		expect(out).toEqual({
			success: false,
			error: "Error: Execution timed out after 50ms",
			timedOut: true,
			stillRunning: true,
			startedAt: 123,
			stack: "at x",
			line: 3,
			fileContext: { fileName: "F", fileKey: "k" },
			_previousStillRunning: [{ elapsedMs: 5 }],
		});
	});

	it("keeps the old failure shape and 'Unknown error' fallback", () => {
		const win = loadUi();
		expect(deliver(win, { type: "EXECUTE_CODE_RESULT", requestId: "r2", success: false, error: "boom" })).toEqual({
			success: false,
			error: "boom",
		});
		expect(deliver(win, { type: "EXECUTE_CODE_RESULT", requestId: "r3", success: false })).toEqual({
			success: false,
			error: "Unknown error",
		});
	});

	it("forwards orphanRemoved / variableRemoved / skipped on other failures", () => {
		const win = loadUi();
		expect(
			deliver(win, { type: "INSTANTIATE_COMPONENT_RESULT", requestId: "r4", success: false, error: "x", orphanRemoved: true }),
		).toEqual({ success: false, error: "x", orphanRemoved: true });
		expect(
			deliver(win, { type: "CREATE_VARIABLE_RESULT", requestId: "r5", success: false, error: "y", variableRemoved: true }),
		).toEqual({ success: false, error: "y", variableRemoved: true });
	});

	it("forwards _previousStillRunning on success and keeps the other success fields", () => {
		const win = loadUi();
		const out = deliver(win, {
			type: "EXECUTE_CODE_RESULT",
			requestId: "r6",
			success: true,
			result: { a: 1 },
			executionMs: 4,
			_previousStillRunning: [{ elapsedMs: 9 }],
		});
		expect(out).toEqual({ success: true, result: { a: 1 }, executionMs: 4, _previousStillRunning: [{ elapsedMs: 9 }] });
	});
});
