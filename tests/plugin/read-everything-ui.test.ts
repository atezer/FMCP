/**
 * ui.html side of the "read everything" messages: each bridge method posts the right plugin
 * message (only the documented params), resolves the reply (success -> {success:true,...data},
 * failure -> every field forwarded) and is reachable on the primary AND on extra-port bridges.
 */
import { loadUiEnv } from "./ui-loader";

const METHODS: Array<[string, string, Record<string, unknown>]> = [
	["getNodeJson", "GET_NODE_JSON", { nodeId: "1:1", geometry: "paths" }],
	["getImageBytes", "GET_IMAGE_BYTES", { imageHash: "h", nodeId: "1:1", paintIndex: 1, paintSource: "strokes", maxBytes: 10 }],
	["getSelection", "GET_SELECTION", { maxItems: 5 }],
	["getAnnotations", "GET_ANNOTATIONS", { nodeId: "1:1", deep: true, maxNodes: 9 }],
	["getDevResources", "GET_DEV_RESOURCES", { nodeId: "1:1", includeChildren: true, maxItems: 3 }],
	["getMeasurements", "GET_MEASUREMENTS", { pageId: "0:1", maxItems: 4 }],
	["getTextSegments", "GET_TEXT_SEGMENTS", { nodeId: "1:1", fields: ["fontSize"], start: 0, end: 2, maxSegments: 7 }],
	["getPluginData", "GET_PLUGIN_DATA", { nodeId: "1:1", keys: ["a"], sharedNamespace: "ns", maxKeys: 8 }],
	["getReactions", "GET_REACTIONS", { nodeId: "1:1", pageId: "0:1", deep: true, maxNodes: 6, includeFlowStartingPoints: true }],
];

function connect(env: any, primary: boolean, port = 5454): any {
	if (primary) env.run("connectMcpBridge()");
	else env.run(`connectToExtraPort(${port}, 'localhost')`);
	const ws = env.sockets[env.sockets.length - 1];
	ws.readyState = 1;
	ws.onopen && ws.onopen();
	ws.onmessage({ data: JSON.stringify({ type: "welcome", port, clientName: "t", bridgeVersion: "x" }) });
	return ws;
}

/** Send a bridge request, answer the plugin message, return {posted pluginMessage, response}. */
async function roundTrip(env: any, ws: any, method: string, params: any, reply: (m: any) => any): Promise<{ posted: any; response: any }> {
	const before = env.parentPosted.length;
	const sentBefore = ws.sent.length;
	ws.onmessage({ data: JSON.stringify({ id: "req1", method, params }) });
	const posted = env.parentPosted[before].pluginMessage;
	env.win.onmessage({ data: { pluginMessage: { requestId: posted.requestId, ...reply(posted) } } });
	await new Promise((r) => setImmediate(r));
	const out = ws.sent.slice(sentBefore).find((m: any) => m.id === "req1");
	return { posted, response: out && out.result };
}

describe.each([
	["primary bridge", true],
	["extra-port bridge", false],
])("%s", (_name, primary) => {
	it.each(METHODS)("%s posts %s with exactly the documented params and resolves {success:true,...data}", async (method, type, params) => {
		const env = loadUiEnv();
		const ws = connect(env, primary as boolean);
		const { posted, response } = await roundTrip(env, ws, method, { ...params, junk: "dropped" }, () => ({
			type: type + "_RESULT",
			success: true,
			data: { marker: 1, nested: { a: [1, 2] } },
		}));
		expect(posted.type).toBe(type);
		expect(posted.junk).toBeUndefined();
		for (const k of Object.keys(params)) expect(posted[k]).toEqual(params[k]);
		expect(JSON.parse(JSON.stringify(response))).toEqual({ success: true, marker: 1, nested: { a: [1, 2] } });
	});

	it.each(METHODS)("%s forwards every failure field", async (method, type, params) => {
		const env = loadUiEnv();
		const ws = connect(env, primary as boolean);
		const { response } = await roundTrip(env, ws, method, params, () => ({
			type: type + "_RESULT",
			success: false,
			error: "Node not found: 1:1",
			hardLimit: true,
			tooLarge: true,
			sizeBytes: 12,
		}));
		expect(response).toEqual({ success: false, error: "Node not found: 1:1", hardLimit: true, tooLarge: true, sizeBytes: 12 });
	});
});

describe("getImageBytes base64", () => {
	it("encodes bytes to base64 in the UI and drops the raw bytes", async () => {
		const env = loadUiEnv();
		const ws = connect(env, true);
		const bytes = new Uint8Array([1, 2, 3, 250, 251]);
		const { response } = await roundTrip(env, ws, "getImageBytes", { imageHash: "h" }, () => ({
			type: "GET_IMAGE_BYTES_RESULT",
			success: true,
			data: { imageHash: "h", mime: "image/png", width: 2, height: 3, sizeBytes: 5, truncated: false, bytes },
		}));
		expect(response).toMatchObject({ success: true, imageHash: "h", mime: "image/png", sizeBytes: 5, truncated: false, encoding: "base64", base64: Buffer.from(bytes).toString("base64") });
		expect(response.bytes).toBeUndefined();
	});

	it("encodes a multi-chunk payload exactly", async () => {
		const env = loadUiEnv();
		const ws = connect(env, true);
		const bytes = new Uint8Array(100_000).map((_, i) => (i * 7) % 256);
		const { response } = await roundTrip(env, ws, "getImageBytes", { imageHash: "h" }, () => ({
			type: "GET_IMAGE_BYTES_RESULT",
			success: true,
			data: { sizeBytes: bytes.length, bytes },
		}));
		expect(response.base64).toBe(Buffer.from(bytes).toString("base64"));
	});

	it("an empty image encodes to an empty string; a too-large refusal carries no base64", async () => {
		const env = loadUiEnv();
		const ws = connect(env, true);
		const empty = await roundTrip(env, ws, "getImageBytes", { imageHash: "h" }, () => ({
			type: "GET_IMAGE_BYTES_RESULT",
			success: true,
			data: { sizeBytes: 0, bytes: new Uint8Array(0) },
		}));
		expect(empty.response.base64).toBe("");
		const big = await roundTrip(env, ws, "getImageBytes", { imageHash: "h", maxBytes: 1 }, () => ({
			type: "GET_IMAGE_BYTES_RESULT",
			success: false,
			error: "too big",
			tooLarge: true,
			truncated: false,
			sizeBytes: 9,
		}));
		expect(big.response).toEqual({ success: false, error: "too big", tooLarge: true, truncated: false, sizeBytes: 9 });
	});
});

describe("window.* methods and timeouts", () => {
	it("do not shadow the DOM's window.getSelection", () => {
		const env = loadUiEnv();
		expect(env.run("typeof window.getFigmaSelection")).toBe("function");
		expect(env.run("window.getSelection === undefined || window.getSelection !== window.getFigmaSelection")).toBe(true);
	});

	it("a UI-side timeout resolves success:false with timedOut (what an old code.js without the handler produces)", async () => {
		const env = loadUiEnv();
		const res = await env.run(`
			window.sendPluginCommand = function () { return Promise.reject(new Error('GET_SELECTION request timed out after 15000ms')); };
			window.getFigmaSelection({})`);
		expect(JSON.parse(JSON.stringify(res))).toEqual({ success: false, error: "GET_SELECTION request timed out after 15000ms", timedOut: true, source: "ui" });
	});

	it("an unknown bridge method still answers 'Unknown method' (what an OLD ui.html says to a new server)", async () => {
		const env = loadUiEnv();
		const ws = connect(env, true);
		ws.onmessage({ data: JSON.stringify({ id: "u1", method: "getSomethingNew", params: {} }) });
		await new Promise((r) => setImmediate(r));
		expect(ws.sent.find((m: any) => m.id === "u1").result).toEqual({ success: false, error: "Unknown method: getSomethingNew" });
	});
});
