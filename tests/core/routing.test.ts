/** v1.10.2 — B2: cache key carries the file a request is actually routed to. */

import type { AddressInfo } from "net";
import { WebSocket } from "ws";
import { PluginBridgeServer } from "../../src/core/plugin-bridge-server";
import { ResponseCache } from "../../src/core/response-cache";
import { attachRoutedTo, makeCacheKey } from "../../src/core/routing";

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

function wsReady(port: number, fileKey: string, fileName: string): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		ws.once("error", reject);
		ws.once("open", () => ws.send(JSON.stringify({ type: "ready", fileKey, fileName, pluginVersion: "1.10.1" })));
		ws.on("message", (d) => {
			if (JSON.parse(d.toString()).type === "welcome") resolve(ws);
		});
	});
}

describe("makeCacheKey", () => {
	it("is stable across key order and drops undefined", () => {
		expect(makeCacheKey("t", { b: 1, a: 2, c: undefined })).toBe(makeCacheKey("t", { a: 2, b: 1 }));
	});

	it("differs per routed file (fileKey) and falls back to clientId", () => {
		const a = { clientId: "c1", fileKey: "TESTKEY1", fileName: "A" };
		const b = { clientId: "c2", fileKey: "TESTKEY2", fileName: "B" };
		expect(makeCacheKey("t", { depth: 1 }, a)).not.toBe(makeCacheKey("t", { depth: 1 }, b));
		const noKey1 = { clientId: "c1", fileKey: null, fileName: null };
		const noKey2 = { clientId: "c2", fileKey: null, fileName: null };
		expect(makeCacheKey("t", {}, noKey1)).not.toBe(makeCacheKey("t", {}, noKey2));
	});
});

describe("attachRoutedTo", () => {
	const routed = { clientId: "c2", fileKey: "TESTKEY2", fileName: "B" };
	it("adds _routedTo when several files are connected and no target was given", () => {
		const out = attachRoutedTo({ ok: 1 }, { explicitTarget: false, connectedFileKeys: ["TESTKEY1", "TESTKEY2"], routed });
		expect(out).toEqual({ ok: 1, _routedTo: { fileName: "B", fileKey: "TESTKEY2" } });
	});
	it("leaves the payload alone for an explicit target, a single file, arrays and strings", () => {
		const p = { ok: 1 };
		expect(attachRoutedTo(p, { explicitTarget: true, connectedFileKeys: ["TESTKEY1", "TESTKEY2"], routed })).toBe(p);
		expect(attachRoutedTo(p, { explicitTarget: false, connectedFileKeys: ["TESTKEY1"], routed })).toBe(p);
		expect(attachRoutedTo(p, { explicitTarget: false, connectedFileKeys: ["TESTKEY1", "TESTKEY1"], routed })).toBe(p);
		const arr = [1];
		expect(attachRoutedTo(arr, { explicitTarget: false, connectedFileKeys: ["TESTKEY1", "TESTKEY2"], routed })).toBe(arr);
		expect(attachRoutedTo("x", { explicitTarget: false, connectedFileKeys: ["TESTKEY1", "TESTKEY2"], routed })).toBe("x");
	});
	it("ignores clients still in handshake when counting files", () => {
		const p = { ok: 1 };
		expect(attachRoutedTo(p, { explicitTarget: false, connectedFileKeys: ["TESTKEY1", null], routed })).toBe(p);
	});
});

describe("routing against a real bridge (two fake plugin clients)", () => {
	it("target-less key follows the newest client; cache invalidates when the client set changes", async () => {
		const { bridge, port } = await startOnEphemeralPort();
		const cache = new ResponseCache();
		bridge.onClientsChanged(() => cache.invalidate());
		let a: WebSocket | undefined;
		let b: WebSocket | undefined;
		try {
			a = await wsReady(port, "TESTKEY1", "A");
			const keyA = makeCacheKey("figma_get_file_data", { depth: 1 }, bridge.resolveRoutedClient());
			expect(bridge.resolveRoutedClient()?.fileKey).toBe("TESTKEY1");
			cache.set(keyA, { tree: "A" });
			expect(cache.get(keyA, 60_000)).toEqual({ tree: "A" });

			await new Promise((r) => setTimeout(r, 5)); // distinct connectedAt
			b = await wsReady(port, "TESTKEY2", "B");
			expect(bridge.resolveRoutedClient()?.fileKey).toBe("TESTKEY2");
			const keyB = makeCacheKey("figma_get_file_data", { depth: 1 }, bridge.resolveRoutedClient());
			expect(keyB).not.toBe(keyA);
			// A's entry was dropped by the clients-changed listener, so A's tree can't leak to B
			expect(cache.get(keyA, 60_000)).toBeNull();
			expect(cache.get(keyB, 60_000)).toBeNull();

			// explicit target still resolves to that file
			expect(bridge.resolveRoutedClient("TESTKEY1")?.fileName).toBe("A");
			expect(bridge.resolveRoutedClient("MISSING")).toBeNull();
		} finally {
			a?.close();
			b?.close();
			bridge.stop();
		}
	});
});
