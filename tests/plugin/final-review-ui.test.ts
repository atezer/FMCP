/**
 * Final review fixes, panel side (real ui.html in the vm harness with a fake WebSocket and a
 * virtual clock): same-file flapping (O3), token clearing rules (O4), hostile bridge values (O5),
 * unsaved token (K2), version classes (K3), prefs on startup (K1), base64/size guards (O2).
 * Only dummy placeholder tokens; no token value is rendered or logged.
 */
import { loadUiSim, loadUiEnv } from "./ui-loader";

const T1 = "DUMMY-ONE";
const T2 = "DUMMY-TWO";
const sentTokenMsgs = (ws: any) => ws.sent.filter((m: any) => m.type === "setToken" || m.type === "clearToken").map((m: any) => m.type + (m.token ? ":" + m.token : ""));

function boot(b: any) {
	const env = loadUiSim(b);
	env.run("initTokenInput()");
	env.advance(2000);
	return env;
}
const portsOf = (env: any) => JSON.parse(env.run("JSON.stringify(Array.from(mcpConnections.keys()))"));

describe("same file in two plugin windows (O3)", () => {
	it("a bridge that keeps replacing us no longer causes a reconnect every second", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		let drops = 0;
		for (let t = 0; t < 60000; t += 100) {
			env.advance(100);
			for (const c of env.openSockets()) {
				// the other window registers for the same fileKey shortly after our welcome
				if (c.ws.sent.some((m: any) => m.type === "ready") && !c.dropped) {
					c.dropped = true;
					c.ws.drop();
					drops++;
				}
			}
			expect(env.maxLivePerPort()).toBeLessThanOrEqual(1);
		}
		expect(drops).toBeLessThanOrEqual(8); // was 55 in 60 s
		expect(drops).toBeGreaterThanOrEqual(3); // still retries, with growing waits
	});

	it("shows one calm note instead of flapping, and clears it once a connection proved stable", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		for (let i = 0; i < 3; i++) {
			env.advance(1500);
			const c = env.openSockets().find((x: any) => x.port === 5454);
			if (c) c.ws.drop();
			env.advance(200);
		}
		expect(env.elements["connections-panel-list"].innerHTML).toContain("Bu dosya başka bir pencerede de açık");
		expect(env.elements["connections-panel"].style.display).toBe("block");
		expect(env.elements["status-state"].textContent).not.toMatch(/no server|wrong server/);
		// the other window goes away: the next connection stays up 10+ s.
		// Two short-lived drops so far: the retry waits 2000 ms (Math.random pinned, jitter 1.0), 1900 ms are over.
		expect(env.run("__shortLived[5454]")).toBe(2);
		expect(env.openSockets().some((c: any) => c.port === 5454)).toBe(false);
		env.advance(500);
		expect(env.openSockets().some((c: any) => c.port === 5454)).toBe(true);
		env.advance(12000);
		expect(env.elements["connections-panel-list"].innerHTML).not.toContain("başka bir pencerede");
		expect(env.run("JSON.stringify(__shortLived)")).toBe("{\"5454\":0}");
	});

	it("a connection that lives long and then drops reconnects quickly (no backoff)", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		env.advance(15000);
		const ws = env.openSockets()[0].ws;
		ws.drop();
		env.advance(3000);
		expect(env.openSockets().some((c: any) => c.port === 5454 && c.ws !== ws)).toBe(true);
	});
});

describe("token clearing rules (O4)", () => {
	it("window A cleared, window B stored a new token: A's reconnecting bridge gets B's token, never clearToken", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		env.elements["figma-token"].value = T1;
		env.elements["figma-token"].handlers.change();
		env.elements["clear-token"].handlers.click();
		env.store.token = { token: T2, expiresAt: 0 }; // the other window saved a new one
		const ws = env.openSockets()[0].ws;
		ws.drop();
		env.advance(5000);
		const ws2 = env.openSockets().map((c: any) => c.ws).find((w: any) => w !== ws);
		expect(sentTokenMsgs(ws2)).toEqual(["setToken:" + T2]);
		expect(env.store.token.token).toBe(T2);
	});

	it("after a clear, a bridge seen for the first time is sent nothing (its env token survives)", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		env.elements["figma-token"].value = T1;
		env.elements["figma-token"].handlers.change();
		env.elements["clear-token"].handlers.click();
		env.bridges[5460] = { clientName: "Codex", bridgeVersion: "1.10.1" };
		env.advance(31000);
		const fresh = env.openSockets().find((c: any) => c.port === 5460);
		expect(fresh).toBeTruthy();
		expect(sentTokenMsgs(fresh.ws)).toEqual([]);
	});

	it("a bridge that WAS given a token and missed the clear is cleared on its reconnect (nothing stored)", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		env.elements["figma-token"].value = T1;
		env.elements["figma-token"].handlers.change();
		const ws = env.openSockets()[0].ws;
		expect(sentTokenMsgs(ws)).toEqual(["setToken:" + T1]);
		ws.drop(); // connection lost, the bridge itself keeps running
		env.elements["clear-token"].handlers.click(); // nobody open to receive the clear
		env.advance(5000);
		const ws2 = env.openSockets().map((c: any) => c.ws).find((w: any) => w !== ws);
		expect(sentTokenMsgs(ws2)).toEqual(["clearToken"]);
		// and only once
		ws2.drop();
		env.advance(8000);
		const ws3 = env.openSockets().map((c: any) => c.ws).find((w: any) => w !== ws && w !== ws2);
		expect(sentTokenMsgs(ws3)).toEqual([]);
	});

	it("nothing is sent on welcome before clientStorage was re-read", () => {
		const env = loadUiEnv();
		env.run("initTokenInput()");
		env.store.token = { token: T1, expiresAt: 0 };
		env.win.parent.postMessage = () => undefined;
		env.run("connectMcpBridge(5454)");
		const ws = env.sockets[env.sockets.length - 1];
		ws.readyState = 1;
		ws.onopen && ws.onopen();
		ws.onmessage({ data: JSON.stringify({ type: "welcome", port: 5454, clientName: "t", bridgeVersion: "1.10.1" }) });
		expect(sentTokenMsgs(ws)).toEqual([]);
	});

	it("an unsaved, half-typed token is never sent to a newly connected bridge (K2)", () => {
		const env = boot({});
		env.elements["figma-token"].value = "HALF-TYPED";
		env.bridges[5454] = { clientName: "Claude", bridgeVersion: "1.10.1" };
		env.advance(6000);
		const w = env.openSockets()[0];
		expect(w).toBeTruthy();
		expect(sentTokenMsgs(w.ws)).toEqual([]);
	});
});

describe("hostile bridge values (O5)", () => {
	const hostile = '<img src=x onerror=alert(1)>';

	it("a hostile welcome on an extra port renders as text and cannot change the port", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" }, 5455: { clientName: "X", bridgeVersion: "1.10.1" } });
		const extra = env.openSockets().find((c: any) => c.port === 5455).ws;
		extra.onmessage({ data: JSON.stringify({ type: "welcome", port: hostile, clientName: "<b>n</b>" + hostile, bridgeVersion: hostile }) });
		const html = env.elements["connections-panel-list"].innerHTML;
		expect(html).not.toContain("<img");
		expect(html).not.toContain("<b>");
		expect(html).toContain("&lt;b&gt;");
		expect(portsOf(env).sort()).toEqual([5454, 5455]);
		// the hostile value was never persisted as a preference
		const saved = env.parentPosted.filter((m: any) => m.pluginMessage && m.pluginMessage.type === "SAVE_PREF").map((m: any) => m.pluginMessage.value);
		expect(saved.every((v: any) => v === true || v === false || (typeof v === "number" && v >= 5454 && v <= 5470) || typeof v === "string")).toBe(true);
		expect(JSON.stringify(saved)).not.toContain("<img");
	});

	it("a hostile welcome on the primary socket: port coerced, version dropped, name escaped and bounded", () => {
		const env = loadUiSim({ 5454: { clientName: hostile + "A".repeat(500), bridgeVersion: hostile } });
		env.run("initTokenInput()");
		env.advance(2000);
		const ws = env.openSockets()[0].ws;
		ws.onmessage({ data: JSON.stringify({ type: "welcome", port: "<svg onload=1>", clientName: hostile + "A".repeat(500), bridgeVersion: hostile }) });
		const html = env.elements["connections-panel-list"].innerHTML;
		expect(html).not.toMatch(/<(img|svg)/);
		expect(portsOf(env)).toEqual([5454]);
		expect(html.length).toBeLessThan(900);
	});

	it("out-of-range and fractional ports fall back to the port that was dialled", () => {
		for (const bad of [99999, 5453, 5455.5, -1, null, true]) {
			const env = loadUiSim({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
			env.run("initTokenInput()");
			env.advance(2000);
			const ws = env.openSockets()[0].ws;
			ws.onmessage({ data: JSON.stringify({ type: "welcome", port: bad, clientName: "C", bridgeVersion: "1.10.1" }) });
			expect(portsOf(env)).toEqual([5454]);
		}
	});

	it("activeBridges entries must be integer ports in range", () => {
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: "1.10.1" } });
		const ws = env.openSockets()[0].ws;
		const before = env.created.length;
		ws.onmessage({ data: JSON.stringify({ type: "activeBridgesUpdate", activeBridges: [80, 5455.5, "5456", 99999] }) });
		expect(env.created.slice(before).filter((c: any) => ![5454, 5455, 5456, 5457, 5458, 5459, 5460, 5461, 5462, 5463, 5464, 5465, 5466, 5467, 5468, 5469, 5470].includes(c.port))).toEqual([]);
		expect(env.created.slice(before).some((c: any) => c.port === 80 || c.url.includes("5455.5") || c.port === 99999)).toBe(false);
	});
});

describe("version classes (K3)", () => {
	function plugin(env: any): number[] {
		return String(env.run("FMCP_PLUGIN_VERSION")).split(".").map(Number);
	}
	it("a patch-only difference is neutral: no warning colour, no 'eski' count", () => {
		const probe = boot({});
		const [maj, min, pat] = plugin(probe);
		const other = pat > 0 ? pat - 1 : pat + 1;
		const env = boot({ 5454: { clientName: "Claude", bridgeVersion: `${maj}.${min}.${other}` } });
		expect(env.elements["status-state"].textContent).toBe("Ready");
		expect(env.elements["status-dot"].className).not.toContain("warn");
		const html = env.elements["connections-panel-list"].innerHTML;
		expect(html).not.toContain("conn-note");
		expect(env.run("JSON.stringify(summarizeConnections())")).toContain('"stale":0');
		expect(env.run("JSON.stringify(summarizeConnections())")).toContain('"pluginOld":0');
	});

	it("a different MAJOR.MINOR still counts: older bridge is 'eski' and warns; newer bridge says the plugin is old", () => {
		const [maj, min] = plugin(boot({}));
		const older = boot({ 5454: { clientName: "Claude", bridgeVersion: min > 0 ? `${maj}.${min - 1}.9` : `${maj - 1}.9.9` } });
		expect(older.elements["status-state"].textContent).toContain("1 eski");
		expect(older.elements["status-dot"].className).toContain("warn");
		const newer = boot({ 5454: { clientName: "Claude", bridgeVersion: `${maj}.${min + 1}.0` } });
		expect(newer.elements["status-state"].textContent).toContain("eklenti eski");
		expect(newer.elements["status-dot"].className).toContain("warn");
	});
});

describe("startup does not write preferences (K1)", () => {
	it("no SAVE_PREF advancedOpen is posted on load; a user toggle still saves", () => {
		const env = boot({});
		const prefs = () => env.parentPosted.filter((m: any) => m.pluginMessage && m.pluginMessage.type === "SAVE_PREF" && m.pluginMessage.key === "advancedOpen");
		expect(prefs()).toEqual([]);
		// stored prefs arriving must not be written back either
		env.win.onmessage({ data: { pluginMessage: { type: "PREFS_LOADED", prefs: { advancedOpen: true } } } });
		expect(prefs()).toEqual([]);
		env.run("setAdvancedPanelOpen(false)");
		expect(prefs()).toHaveLength(1);
	});
});

describe("large payloads (O2)", () => {
	it("base64 of an image is built in chunks and equals the reference encoding", () => {
		const env = loadUiEnv();
		const bytes = new Uint8Array(250001);
		for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 255;
		(env.ctx as any).__bytes = bytes;
		const got = env.run("fmcpBytesToBase64(__bytes)");
		expect(got).toBe(Buffer.from(bytes).toString("base64"));
		(env.ctx as any).__bytes = new Uint8Array([1, 2]);
		expect(env.run("fmcpBytesToBase64(__bytes)")).toBe("AQI=");
	});

	it("a response above the socket cap becomes a structured tooLarge refusal, never an oversized frame", () => {
		const env = loadUiEnv();
		env.run("FMCP_WS_MAX_CHARS = 200");
		const small = JSON.parse(env.run("fmcpEncodeResponse('a', {success:true, v:1})"));
		expect(small).toEqual({ id: "a", result: { success: true, v: 1 } });
		const big = JSON.parse(env.run("fmcpEncodeResponse('b', {success:true, v:'x'.repeat(500)})"));
		expect(big.id).toBe("b");
		expect(big.result).toMatchObject({ success: false, tooLarge: true });
		expect(big.result.sizeBytes).toBeGreaterThan(500);
		expect(big.result.hint).toBeTruthy();
	});
});
