/**
 * v1.10.3 (ui.html): bridge instance identity (welcome.bridgeInstanceId), token write ordering and the
 * "same file open in another window" note driven by the bridge's close code. Simulated network and
 * virtual clock (loadUiSim); placeholder tokens only.
 */
import { loadUiSim } from "./ui-loader";

const T1 = "DUMMY-TOKEN-ONE";
const T2 = "DUMMY-TOKEN-TWO";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const REPLACED = 4001;

const tokenMsgs = (ws: any, type: string) => ws.sent.filter((m: any) => m.type === type);
const panel = (env: any) => env.elements["connections-panel-list"].innerHTML as string;
const NOTE = "Bu dosya başka bir pencerede de açık";

function boot(bridges: Record<number, any>) {
	const env = loadUiSim(bridges);
	env.run("initTokenInput()");
	env.advance(2000);
	return env;
}
function save(env: any, tok: string) {
	env.elements["figma-token"].value = tok;
	env.elements["figma-token"].handlers.change();
}
const sock = (env: any, port: number) => env.openSockets().find((c: any) => c.port === port);

describe("bridge identity uses bridgeInstanceId (E4 a/b)", () => {
	it("identity is the instance id when the welcome has one; the port|version|name|gen guess otherwise", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A }, 5455: { bridgeVersion: "1.10.2" } });
		expect(env.run("bridgeIdentity(5454, '1.10.3', 'Claude', '" + A + "')")).toBe("inst|" + A);
		// too short / not a string: ignored
		expect(env.run("bridgeIdentity(5454, '1.10.3', 'Claude', 'x')")).toMatch(/^5454\|1\.10\.3\|Claude\|\d+$/);
		expect(env.run("bridgeIdentity(5455, '1.10.2', 'Claude')")).toMatch(/^5455\|1\.10\.2\|Claude\|\d+$/);
		const ids = env.run("Array.from(__wsIdentity.values())") as string[];
		expect(ids).toContain("inst|" + A);
	});

	it("(a) a deleted token is still cleared on the SAME bridge process even after a failed attempt bumped the generation", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		save(env, T1);
		env.advance(10000);
		sock(env, 5454).ws.drop(1006);
		env.elements["clear-token"].handlers.click(); // cleared while the bridge is not connected
		env.run("bumpPortGen(5454)"); // a handshake that never completed under load
		env.advance(3000);
		const again = sock(env, 5454);
		expect(again).toBeDefined();
		expect(tokenMsgs(again.ws, "clearToken")).toHaveLength(1);
		expect(tokenMsgs(again.ws, "setToken")).toHaveLength(0);
	});

	it("(b) a RESTARTED bridge (new id) that got its own token meanwhile is NOT cleared", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		save(env, T1);
		env.advance(10000);
		sock(env, 5454).ws.drop(1006);
		env.elements["clear-token"].handlers.click();
		env.bridges[5454] = { bridgeVersion: "1.10.3", bridgeInstanceId: B }; // same port, version and name, new process
		env.advance(3000);
		const again = sock(env, 5454);
		expect(again).toBeDefined();
		expect(tokenMsgs(again.ws, "clearToken")).toHaveLength(0);
	});

	it("an older bridge (no id) keeps the previous rule: same guess -> cleared", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.1" } });
		save(env, T1);
		env.advance(10000);
		sock(env, 5454).ws.drop(1006);
		env.elements["clear-token"].handlers.click();
		env.advance(3000);
		expect(tokenMsgs(sock(env, 5454).ws, "clearToken")).toHaveLength(1);
	});
});

describe("token writes in flight are not overwritten by a stale GET_TOKEN answer (E4 d)", () => {
	const current = (env: any, token: string | null, expiresAt = 0) =>
		env.win.onmessage({ data: { pluginMessage: { type: "TOKEN_CURRENT", token, expiresAt } } });

	it("save pending: an older stored value (none) does not delete the token we just saved", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.store.holdAcks = true;
		save(env, T1);
		current(env, null);
		expect(env.run("__fmcpCurrentToken")).toBe(T1);
		expect(env.elements["token-status"].textContent).toBe("Token kayıtlı");
		// acknowledged: now a real change from another window is adopted again
		for (const ack of env.store.pendingAcks.splice(0)) ack();
		current(env, T2, Date.now() + 86400000);
		expect(env.run("__fmcpCurrentToken")).toBe(T2);
	});

	it("delete pending: an older stored value does not revive the deleted token", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		save(env, T1);
		env.advance(10);
		env.store.holdAcks = true;
		env.elements["clear-token"].handlers.click();
		current(env, T1, Date.now() + 86400000);
		expect(env.run("__fmcpCurrentToken")).toBe(null);
		expect(env.elements["token-status"].textContent).toBe("Token yok");
		for (const ack of env.store.pendingAcks.splice(0)) ack();
		expect(env.run("tokenWriteInFlight()")).toBe(false);
	});

	it("a lost acknowledgement does not block other windows' changes for ever (deadline)", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.store.holdAcks = true;
		save(env, T1);
		expect(env.run("tokenWriteInFlight()")).toBe(true);
		env.run("__tokenWrites.until = Date.now() - 1");
		expect(env.run("tokenWriteInFlight()")).toBe(false);
		current(env, T2, Date.now() + 86400000);
		expect(env.run("__fmcpCurrentToken")).toBe(T2);
	});

	it("the waiter of a new welcome still gets the in-memory token while a write is pending", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.store.holdAcks = true;
		save(env, T1);
		env.bridges[5460] = { bridgeVersion: "1.10.3", bridgeInstanceId: A };
		env.advance(5200);
		const c = sock(env, 5460);
		expect(tokenMsgs(c.ws, "setToken").map((m: any) => m.token)).toEqual([T1]);
	});
});

describe("'another window' note follows the bridge's close code (E5)", () => {
	it("a bridge that reports reasons: ONE replaced-close (4001) shows the note at once", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.advance(1500);
		sock(env, 5454).ws.drop(REPLACED);
		expect(env.run("__shortLived[5454]")).toBe(1);
		expect(env.run("!!__sharedPorts[5454]")).toBe(true);
		expect(panel(env)).toContain(NOTE);
	});

	it("a bridge that reports reasons: two quick drops WITHOUT 4001 (crash, restart) show no note", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		for (let i = 0; i < 3; i++) {
			env.advance(2500);
			const c = sock(env, 5454);
			if (c) c.ws.drop(1006);
		}
		expect(env.run("__shortLived[5454]")).toBeGreaterThanOrEqual(2);
		expect(env.run("!!__sharedPorts[5454]")).toBe(false);
		expect(panel(env)).not.toContain(NOTE);
	});

	it("a replaced-close followed by a normal drop clears the note again", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.advance(1500);
		sock(env, 5454).ws.drop(REPLACED);
		env.advance(1500);
		sock(env, 5454).ws.drop(1006);
		expect(env.run("!!__sharedPorts[5454]")).toBe(false);
	});

	it("an older bridge (no id): the lifetime guess still applies, but only without code information", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.1" } });
		for (let i = 0; i < 3; i++) {
			env.advance(2500);
			const c = sock(env, 5454);
			if (c) c.ws.drop(1006);
		}
		expect(env.run("!!__sharedPorts[5454]")).toBe(true);
		expect(panel(env)).toContain(NOTE);
		// ... and a single quick drop (even with the dedicated code) is not enough for it
		const env2 = boot({ 5454: { bridgeVersion: "1.10.1" } });
		env2.advance(1500);
		sock(env2, 5454).ws.drop(REPLACED);
		expect(env2.run("!!__sharedPorts[5454]")).toBe(false);
	});

	it("the note clears once a connection proved stable (10 s)", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.advance(1500);
		sock(env, 5454).ws.drop(REPLACED);
		env.advance(2000);
		expect(sock(env, 5454)).toBeDefined();
		env.advance(11000);
		expect(env.run("!!__sharedPorts[5454]")).toBe(false);
		expect(panel(env)).not.toContain(NOTE);
	});
});

describe("review fixes: 4001 on a stable connection, stale TOKEN_CURRENT, COMPONENT_ERROR fields", () => {
	it("O3: ONE 4001 on a connection that was stable (> 10 s, virtual clock) shows the note and backs off", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.advance(15000); // stable: the stability timer already fired
		expect(env.run("__stableTimers[5454]")).toBe(null);
		const first = sock(env, 5454);
		first.ws.drop(REPLACED);
		expect(env.run("!!__sharedPorts[5454]")).toBe(true);
		expect(panel(env)).toContain(NOTE);
		expect(env.run("__shortLived[5454]")).toBeGreaterThanOrEqual(1);
		// the window does not grab the file back at once (the backoff holds the sweep off this port)
		env.advance(500);
		expect(sock(env, 5454)).toBeUndefined();
		env.advance(3000);
		expect(sock(env, 5454)).toBeDefined();
	});

	it("O3: a stable connection closing with 1006 shows no note and reconnects as before", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.advance(15000);
		sock(env, 5454).ws.drop(1006);
		expect(env.run("!!__sharedPorts[5454]")).toBe(false);
		expect(panel(env)).not.toContain(NOTE);
	});

	it("O3: an older bridge (no id) does not trust 4001 on a stable connection", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.1" } });
		env.advance(15000);
		sock(env, 5454).ws.drop(REPLACED);
		expect(env.run("!!__sharedPorts[5454]")).toBe(false);
	});

	it("K3: a TOKEN_CURRENT(null) requested BEFORE a save but delivered AFTER its acknowledgement is not adopted", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		env.store.holdGets = true;
		// a new welcome sends GET_TOKEN; its answer is held back (storage read before the save)
		env.bridges[5460] = { bridgeVersion: "1.10.3", bridgeInstanceId: A };
		env.advance(5200);
		expect(env.store.pendingGets.length).toBeGreaterThan(0);
		env.store.holdGets = false;
		save(env, T1); // SAVE_TOKEN, acknowledged at once: the in-flight guard is already released
		env.advance(10);
		expect(env.run("tokenWriteInFlight()")).toBe(false);
		for (const answer of env.store.pendingGets.splice(0)) answer(); // stale: predates the save
		expect(env.run("__fmcpCurrentToken")).toBe(T1);
		expect(env.elements["token-status"].textContent).toBe("Token kayıtlı");
	});

	it("K3: an answer requested AFTER the save is still adopted (another window's change)", () => {
		const env = boot({ 5454: { bridgeVersion: "1.10.3", bridgeInstanceId: A } });
		save(env, T1);
		env.advance(10);
		env.store.token = { token: T2, expiresAt: Date.now() + 86400000 }; // another window replaced it
		env.bridges[5460] = { bridgeVersion: "1.10.3", bridgeInstanceId: A };
		env.advance(5200);
		expect(env.run("__fmcpCurrentToken")).toBe(T2);
	});

	it("K1: COMPONENT_ERROR rejects with an Error that carries the four network fields", () => {
		const env = boot({});
		env.run("window.__rejected = null; window.__figmaComponentRequests.set('r1', { resolve: function () {}, reject: function (e) { window.__rejected = e; } });");
		env.win.onmessage({
			data: { pluginMessage: { type: "COMPONENT_ERROR", requestId: "r1", error: "Figma did not answer in time: x", networkStalled: true, api: "getNodeByIdAsync", waitedMs: 5000, restFallback: "GET /v1/files/:key/nodes" } },
		});
		expect(env.run("window.__rejected instanceof Error")).toBe(true);
		expect(env.run("JSON.stringify({m: window.__rejected.message, n: window.__rejected.networkStalled, a: window.__rejected.api, w: window.__rejected.waitedMs, r: window.__rejected.restFallback})")).toBe(
			JSON.stringify({ m: "Figma did not answer in time: x", n: true, a: "getNodeByIdAsync", w: 5000, r: "GET /v1/files/:key/nodes" }),
		);
		// a plain error stays plain
		env.run("window.__rejected = null; window.__figmaComponentRequests.set('r2', { resolve: function () {}, reject: function (e) { window.__rejected = e; } });");
		env.win.onmessage({ data: { pluginMessage: { type: "COMPONENT_ERROR", requestId: "r2", error: "Node not found" } } });
		expect(env.run("window.__rejected.networkStalled === undefined && window.__rejected.api === undefined")).toBe(true);
	});
});
