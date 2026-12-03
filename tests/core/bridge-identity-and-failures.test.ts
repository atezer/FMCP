/**
 * v1.10.3 (bridge side): per-process bridgeInstanceId in welcome, a distinguishable WebSocket close code
 * for "same file replaced by a new connection", structured network fields on plugin error replies, and
 * flag-first classification (the text match stays for older plugins). Ephemeral ports only.
 */
import * as fs from "fs";
import * as path from "path";
import type { AddressInfo } from "net";
import { WebSocket } from "ws";
import {
	BRIDGE_CLOSE_REPLACED,
	BRIDGE_INSTANCE_ID,
	PluginBridgeServer,
	pluginReplyError,
} from "../../src/core/plugin-bridge-server";
import { isScanTimeout, runComponentSearch, throwIfPluginFailure } from "../../src/core/data-access";
import { categorizeThrown } from "../../src/tools/read-everything";

type AnyServer = Record<string, any>;

async function startOnEphemeralPort(): Promise<{ bridge: PluginBridgeServer; port: number }> {
	const bridge = new PluginBridgeServer(5454, { siblingPorts: [] });
	const b = bridge as unknown as AnyServer;
	const http = b.createBridgeHttpServer();
	await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
	const port = (http.address() as AddressInfo).port;
	b.setupBridgeOnServer(http, port, "127.0.0.1");
	return { bridge, port };
}

/** Connects, sends `ready` for a file and resolves with the socket, the welcome and the close info (once closed). */
function plugin(port: number, fileKey: string) {
	return new Promise<{ ws: WebSocket; welcome: any; closed: Promise<{ code: number; reason: string }> }>((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const closed = new Promise<{ code: number; reason: string }>((res) =>
			ws.once("close", (code, reason) => res({ code, reason: reason.toString() })),
		);
		ws.once("error", reject);
		ws.on("message", (raw) => {
			const m = JSON.parse(raw.toString());
			if (m.type === "welcome") resolve({ ws, welcome: m, closed });
		});
		ws.once("open", () => ws.send(JSON.stringify({ type: "ready", fileKey, fileName: "F", pluginVersion: "1.10.3" })));
	});
}

describe("bridgeInstanceId (welcome)", () => {
	let bridge: PluginBridgeServer;
	let port: number;
	beforeEach(async () => ({ bridge, port } = await startOnEphemeralPort()));
	afterEach(() => bridge.stop());

	it("welcome carries a random per-process id, the same for every client", async () => {
		const a = await plugin(port, "fileA");
		const b = await plugin(port, "fileB");
		expect(a.welcome.bridgeInstanceId).toBe(BRIDGE_INSTANCE_ID);
		expect(b.welcome.bridgeInstanceId).toBe(BRIDGE_INSTANCE_ID);
		expect(BRIDGE_INSTANCE_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		// the pre-existing welcome fields are untouched
		expect(a.welcome).toMatchObject({ type: "welcome", multiClient: true });
		expect(typeof a.welcome.bridgeVersion).toBe("string");
		a.ws.close();
		b.ws.close();
	});
});

describe("same file replaced by a new connection", () => {
	let bridge: PluginBridgeServer;
	let port: number;
	beforeEach(async () => ({ bridge, port } = await startOnEphemeralPort()));
	afterEach(() => bridge.stop());

	it("the OLD socket is closed with the dedicated code and the existing reason text", async () => {
		const first = await plugin(port, "same-file");
		const second = await plugin(port, "same-file");
		const info = await first.closed;
		expect(info.code).toBe(BRIDGE_CLOSE_REPLACED);
		expect(info.reason).toBe("Replaced by new connection for same file");
		expect(second.ws.readyState).toBe(WebSocket.OPEN);
		second.ws.close();
	});

	it("a different file does not close the other socket", async () => {
		const a = await plugin(port, "file-1");
		const b = await plugin(port, "file-2");
		await new Promise((r) => setTimeout(r, 100));
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
		a.ws.close();
		b.ws.close();
	});
});

describe("the close code is the same number in the bridge and in ui.html", () => {
	it("FMCP_CLOSE_REPLACED (ui.html) === BRIDGE_CLOSE_REPLACED (server), inside the application range", () => {
		const html = fs.readFileSync(path.resolve(__dirname, "../../f-mcp-plugin/ui.html"), "utf8");
		const m = /var FMCP_CLOSE_REPLACED = (\d+);/.exec(html);
		expect(m).not.toBeNull();
		expect(Number(m![1])).toBe(BRIDGE_CLOSE_REPLACED);
		expect(BRIDGE_CLOSE_REPLACED).toBeGreaterThanOrEqual(4000);
		expect(BRIDGE_CLOSE_REPLACED).toBeLessThanOrEqual(4999);
	});
});

describe("plugin error replies keep the text and gain the structured fields", () => {
	it("pluginReplyError copies only the known optional fields", () => {
		const e = pluginReplyError({
			id: "x",
			error: "Figma did not answer in time: getNodeByIdAsync did not resolve within 10000 ms",
			networkStalled: true,
			api: "getNodeByIdAsync",
			waitedMs: 10000,
			restFallback: "GET /v1/files/:key/nodes?ids=<ids>",
			evil: "ignored",
		}) as Error & Record<string, unknown>;
		expect(e.message).toBe("Figma did not answer in time: getNodeByIdAsync did not resolve within 10000 ms");
		expect(e).toMatchObject({ networkStalled: true, api: "getNodeByIdAsync", waitedMs: 10000 });
		expect(e.restFallback).toMatch(/nodes/);
		expect(e.evil).toBeUndefined();
	});

	it("an older plugin reply (text only) gives a plain Error with no flags", () => {
		const e = pluginReplyError({ id: "x", error: "boom" }) as Error & Record<string, unknown>;
		expect(e.message).toBe("boom");
		expect(e.networkStalled).toBeUndefined();
	});

	it("over the real socket: a pending request rejects with the flagged Error", async () => {
		const { bridge, port } = await startOnEphemeralPort();
		try {
			const p = await plugin(port, "f1");
			p.ws.on("message", (raw) => {
				const m = JSON.parse(raw.toString());
				if (m.id) p.ws.send(JSON.stringify({ id: m.id, error: "opaque text", networkStalled: true, api: "loadAllPagesAsync", waitedMs: 1234 }));
			});
			const err = (await bridge.request("getLocalComponents", {}, "f1").catch((e) => e)) as Error & Record<string, unknown>;
			expect(err).toBeInstanceOf(Error);
			expect(err.message).toBe("opaque text");
			expect(err).toMatchObject({ networkStalled: true, api: "loadAllPagesAsync", waitedMs: 1234 });
			expect(isScanTimeout(err)).toBe(true);
			p.ws.close();
		} finally {
			bridge.stop();
		}
	});
});

describe("flag first, text only as the fallback", () => {
	it("isScanTimeout: the flag alone is enough; the text still works for an old plugin", () => {
		expect(isScanTimeout(Object.assign(new Error("some brand new wording"), { networkStalled: true }))).toBe(true);
		expect(isScanTimeout(new Error("Figma did not answer in time: x"))).toBe(true);
		expect(isScanTimeout(new Error("unrelated"))).toBe(false);
	});

	it("throwIfPluginFailure turns a failure reply into an Error with the flags; other replies pass", () => {
		const ok = { data: { components: [] } };
		expect(throwIfPluginFailure(ok)).toBe(ok);
		let caught: any;
		try {
			throwIfPluginFailure({ success: false, error: "opaque", networkStalled: true, api: "loadAllPagesAsync", waitedMs: 5 });
		} catch (e) {
			caught = e;
		}
		expect(caught.message).toBe("opaque");
		expect(caught).toMatchObject({ networkStalled: true, api: "loadAllPagesAsync", waitedMs: 5 });
		expect(() => throwIfPluginFailure({ success: false })).toThrow("Plugin reported failure");
	});

	it("runComponentSearch: a failure REPLY (not a throw) with the flag still takes the limited fallback", async () => {
		const calls: Array<number | undefined> = [];
		const r = await runComponentSearch(
			async (o) => {
				calls.push(o.limit);
				if (o.limit === undefined) return { success: false, error: "opaque", networkStalled: true } as any;
				return { data: { components: [{ id: "1:1", name: "A" }], componentSets: [] } };
			},
			{ currentPageOnly: false, limit: 5 },
		);
		expect(calls).toEqual([undefined, 5]);
		expect(r).not.toBeNull();
	});

	it("runComponentSearch: an ordinary failure reply surfaces the plugin's text instead of 'no data'", async () => {
		await expect(
			runComponentSearch(async () => ({ success: false, error: "boom" }) as any, { currentPageOnly: false, limit: 5 }),
		).rejects.toThrow("boom");
	});

	it("categorizeThrown: the flag classifies NETWORK_STALLED with api/waitedMs/restFallback; text fallback stays", () => {
		const flagged = Object.assign(new Error("brand new wording"), {
			networkStalled: true,
			api: "getDevResourcesAsync",
			waitedMs: 12000,
			restFallback: "GET /v1/files/:key/dev_resources?node_ids=<ids>",
		});
		const a = categorizeThrown("getDevResources", flagged.message, flagged);
		expect(a).toMatchObject({ category: "NETWORK_STALLED", api: "getDevResourcesAsync", waitedMs: 12000, success: false });
		expect(a.restFallback).toMatch(/dev_resources/);
		const b = categorizeThrown("getDevResources", "Figma did not answer in time: x");
		expect(b.category).toBe("NETWORK_STALLED");
		expect(categorizeThrown("getDevResources", "Plugin bridge request 'x' timed out after 1ms").category).toBe("TIMEOUT");
		expect(categorizeThrown("getDevResources", "something").category).toBe("CONNECTION");
	});
});
