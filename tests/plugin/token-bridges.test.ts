/**
 * Token propagation to ALL bridge connections (primary + extras), restore path and
 * late connections. Only a dummy placeholder token is used; the UI never logs it.
 */
import { loadUiEnv } from "./ui-loader";

const T1 = "DUMMY-TOKEN-ONE";
const T2 = "DUMMY-TOKEN-TWO";

function openSocket(env: any, port: number, primary: boolean): any {
	let ws: any;
	if (primary) {
		env.run("connectMcpBridge()");
		ws = env.sockets[env.sockets.length - 1];
	} else {
		env.run(`connectToExtraPort(${port}, 'localhost')`);
		ws = env.sockets[env.sockets.length - 1];
	}
	ws.readyState = 1;
	ws.onopen && ws.onopen();
	ws.onmessage({ data: JSON.stringify({ type: "welcome", port, clientName: "t", bridgeVersion: "x" }) });
	return ws;
}

const tokens = (ws: any) => ws.sent.filter((m: any) => m.type === "setToken").map((m: any) => m.token);
const clears = (ws: any) => ws.sent.filter((m: any) => m.type === "clearToken").length;

function setup() {
	const env = loadUiEnv();
	env.run("initTokenInput()");
	return env;
}

function enterToken(env: any, value: string) {
	const el = env.elements["figma-token"];
	el.value = value;
	el.handlers.change();
}

describe("token reaches every bridge", () => {
	it("a new token goes to the primary AND to extra bridges, with the unchanged message shape", () => {
		const env = setup();
		const a = openSocket(env, 5454, true);
		const b = openSocket(env, 5455, false);
		enterToken(env, T1);
		expect(a.sent.filter((m: any) => m.type === "setToken")).toEqual([{ type: "setToken", token: T1 }]);
		expect(b.sent.filter((m: any) => m.type === "setToken")).toEqual([{ type: "setToken", token: T1 }]);
	});

	it("clear sends clearToken to both, and a bridge connecting afterwards gets no stale token", () => {
		const env = setup();
		const a = openSocket(env, 5454, true);
		const b = openSocket(env, 5455, false);
		enterToken(env, T1);
		env.elements["clear-token"].handlers.click();
		expect(clears(a)).toBe(1);
		expect(clears(b)).toBe(1);
		const c = openSocket(env, 5456, false);
		expect(tokens(c)).toEqual([]);
	});

	it("a third bridge connecting later receives the CURRENT token, not an older one", () => {
		const env = setup();
		openSocket(env, 5454, true);
		enterToken(env, T1);
		env.elements["figma-token"].disabled = false;
		enterToken(env, T2);
		const c = openSocket(env, 5456, false);
		expect(tokens(c)).toEqual([T2]);
	});

	it("a closed extra socket is skipped without breaking the broadcast", () => {
		const env = setup();
		const a = openSocket(env, 5454, true);
		const b = openSocket(env, 5455, false);
		b.readyState = 3;
		enterToken(env, T1);
		expect(tokens(a)).toEqual([T1]);
		expect(tokens(b)).toEqual([]);
	});
});

describe("restored token", () => {
	it("is pushed to bridges that were already connected, and given to later ones at welcome", () => {
		const env = setup();
		const a = openSocket(env, 5454, true);
		const b = openSocket(env, 5455, false);
		env.store.token = { token: T1, expiresAt: Date.now() + 86400000 }; // what code.js restores from clientStorage
		env.win.onmessage({ data: { pluginMessage: { type: "RESTORE_TOKEN", token: T1, savedAt: 1, expiresAt: Date.now() + 86400000 } } });
		expect(tokens(a)).toContain(T1);
		expect(tokens(b)).toContain(T1);
		const c = openSocket(env, 5456, false);
		expect(tokens(c)).toEqual([T1]);
	});

	it("an expired restored token is not sent anywhere", () => {
		const env = setup();
		const a = openSocket(env, 5454, true);
		env.win.onmessage({ data: { pluginMessage: { type: "RESTORE_TOKEN", token: T1, savedAt: 1, expiresAt: 5 } } });
		expect(tokens(a)).toEqual([]);
		const c = openSocket(env, 5456, false);
		expect(tokens(c)).toEqual([]);
	});

	it("clearing after a restore stops later bridges from receiving the old token", () => {
		const env = setup();
		openSocket(env, 5454, true);
		env.win.onmessage({ data: { pluginMessage: { type: "RESTORE_TOKEN", token: T1, savedAt: 1, expiresAt: Date.now() + 86400000 } } });
		env.elements["clear-token"].handlers.click();
		const c = openSocket(env, 5456, false);
		expect(tokens(c)).toEqual([]);
	});
});
