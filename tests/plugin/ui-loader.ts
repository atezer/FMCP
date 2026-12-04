/** Loads the inline script of ui.html into a vm context with a stubbed DOM/WebSocket. */
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

function stub(): any {
	return new Proxy(function () {}, {
		get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === "length" ? 0 : stub()),
		apply: () => stub(),
		construct: () => stub(),
		set: () => true,
	});
}

export function loadUi(): any {
	const html = fs.readFileSync(path.resolve(__dirname, "../../f-mcp-plugin/ui.html"), "utf8");
	const scripts = [...html.matchAll(/<script(?![^>]*\ssrc)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
	const win: any = { addEventListener() {}, parent: { postMessage() {} } };
	class FakeWebSocket {
		readyState = 0;
		send() {}
		close() {}
	}
	const sandbox: any = {
		window: win,
		document: stub(),
		WebSocket: FakeWebSocket,
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
		setTimeout: () => 0,
		clearTimeout() {},
		setInterval: () => 0,
		clearInterval() {},
		requestAnimationFrame: () => 0,
		console: { log() {}, warn() {}, error() {}, info() {} },
		navigator: {},
		location: {},
		parent: win.parent,
		fetch: () => Promise.reject(new Error("no network in tests")),
	};
	sandbox.self = win;
	Object.assign(win, sandbox);
	const ctx = vm.createContext(sandbox);
	// Testler rastgeleliğe bağlı olmasın: yeniden bağlanma jitter'ı Math.random kullanıyor (0.5 → çarpan tam 1.0).
	vm.runInContext("Math.random = function () { return 0.5; };", ctx);
	for (const s of scripts) vm.runInContext(s, ctx);
	return win;
}


/**
 * Variant with a controllable environment: a recording FakeWebSocket (every instance
 * is kept in `sockets`) and a document whose #figma-token / #clear-token elements are
 * real fakes with value + event handlers. `run(code)` evaluates in the page's scope.
 */
export function loadUiEnv(): any {
	const html = fs.readFileSync(path.resolve(__dirname, "../../f-mcp-plugin/ui.html"), "utf8");
	const scripts = [...html.matchAll(/<script(?![^>]*\ssrc)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
	const sockets: any[] = [];
	const parentPosted: any[] = [];
	const store: { token: { token: string; expiresAt: number } | null; holdAcks: boolean; pendingAcks: Array<() => void> } = { token: null, holdAcks: false, pendingAcks: [] };
	class RecordingWebSocket {
		readyState = 0;
		sent: any[] = [];
		onopen: any;
		onmessage: any;
		onclose: any;
		onerror: any;
		constructor(public url: string) {
			sockets.push(this);
		}
		send(data: string) {
			this.sent.push(JSON.parse(data));
		}
		close() {
			this.readyState = 3;
		}
	}
	const elements: Record<string, any> = {};
	const fakeEl = (id: string) =>
		(elements[id] = { id, value: "", disabled: false, style: {}, handlers: {} as Record<string, any>, addEventListener(t: string, fn: any) { this.handlers[t] = fn; }, classList: { add() {}, remove() {}, contains: () => false } });
	fakeEl("figma-token");
	fakeEl("clear-token");
	const baseDoc = stub();
	const doc = new Proxy(baseDoc, {
		get: (t, k) => (k === "getElementById" ? (id: string) => elements[id] || stub() : (t as any)[k]),
	});
	const win: any = { addEventListener() {}, parent: { postMessage() {} } };
	const sandbox: any = {
		window: win,
		document: doc,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		WebSocket: RecordingWebSocket,
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
		setTimeout: () => 0,
		clearTimeout() {},
		setInterval: () => 0,
		clearInterval() {},
		requestAnimationFrame: () => 0,
		console: { log() {}, warn() {}, error() {}, info() {} },
		navigator: {},
		location: {},
		parent: {
			postMessage: (m: any) => {
				parentPosted.push(m);
				const pm = m && m.pluginMessage;
				if (!pm) return;
				// stands in for code.js + figma.clientStorage (answers at once)
				if (pm.type === "SAVE_TOKEN" || pm.type === "DELETE_TOKEN") {
						store.token = pm.type === "SAVE_TOKEN" ? { token: pm.token, expiresAt: pm.expiresAt } : null;
						// code.js acknowledges every write; tests can hold the acknowledgement back (store.holdAcks)
						const ack = () => win.onmessage({ data: { pluginMessage: { type: pm.type === "SAVE_TOKEN" ? "TOKEN_SAVED" : "TOKEN_DELETED", success: true } } });
						if (store.holdAcks) store.pendingAcks.push(ack);
						else ack();
					} else if (pm.type === "GET_TOKEN")
					win.onmessage({ data: { pluginMessage: { type: "TOKEN_CURRENT", token: store.token ? store.token.token : null, expiresAt: store.token ? store.token.expiresAt : 0 } } });
			},
		},
		btoa: (b: string) => Buffer.from(b, "binary").toString("base64"),
		fetch: () => Promise.reject(new Error("no network in tests")),
	};
	sandbox.self = win;
	Object.assign(win, sandbox);
	const ctx = vm.createContext(sandbox);
	// Testler rastgeleliğe bağlı olmasın: yeniden bağlanma jitter'ı Math.random kullanıyor (0.5 → çarpan tam 1.0).
	vm.runInContext("Math.random = function () { return 0.5; };", ctx);
	for (const sc of scripts) vm.runInContext(sc, ctx);
	// The page starts a parallel port sweep on load. These older tests drive sockets by hand,
	// so drop the sweep's sockets and start from a quiet state (see loadUiSim for the sweep itself).
	vm.runInContext("pendingPorts = {}; mcpConnections.clear(); mcpBridgeWs = null; mcpConnecting = false;", ctx);
	sockets.length = 0;
	parentPosted.length = 0;
	return { win, ctx, sockets, parentPosted, elements, store, run: (code: string) => vm.runInContext(code, ctx) };
}

/**
 * Simulated network + virtual clock. A "bridge" is a port with a welcome payload; every other
 * port refuses at once, a "blackhole" port never answers. `advance(ms)` runs fake timers in order.
 * Elements are auto-created fakes (value, style, textContent, innerHTML, handlers).
 */
export interface SimBridge {
	clientName?: string;
	bridgeVersion?: string | null; // null / undefined => field absent in welcome (old server)
	bridgeInstanceId?: string; // v1.10.3 bridge: per-process id in welcome (absent for an older bridge)
}
export function loadUiSim(initial: Record<number, SimBridge> = {}, opts: { blackhole?: number[] } = {}): any {
	const html = fs.readFileSync(path.resolve(__dirname, "../../f-mcp-plugin/ui.html"), "utf8");
	const scripts = [...html.matchAll(/<script(?![^>]*\ssrc)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
	const bridges: Record<number, SimBridge> = { ...initial };
	const store: { token: { token: string; expiresAt: number } | null; holdAcks: boolean; pendingAcks: Array<() => void>; holdGets: boolean; pendingGets: Array<() => void> } = { token: null, holdAcks: false, pendingAcks: [], holdGets: false, pendingGets: [] };
	const created: { url: string; port: number; ws: any }[] = [];
	const parentPosted: any[] = [];
	let now = 0;
	let seq = 0;
	const timers = new Map<number, { at: number; fn: () => void; every?: number }>();
	const addTimer = (fn: () => void, ms: number, every?: number) => {
		const id = ++seq;
		timers.set(id, { at: now + Math.max(0, ms || 0), fn, every });
		return id;
	};
	const advance = (ms: number) => {
		const end = now + ms;
		for (;;) {
			let nextId = -1;
			let nextAt = Infinity;
			timers.forEach((t, id) => {
				if (t.at <= end && (t.at < nextAt || (t.at === nextAt && id < nextId))) {
					nextAt = t.at;
					nextId = id;
				}
			});
			if (nextId < 0) break;
			const t = timers.get(nextId)!;
			now = Math.max(now, t.at);
			if (t.every) t.at = now + t.every;
			else timers.delete(nextId);
			t.fn();
		}
		now = end;
	};

	const live = () => created.filter((c) => c.ws.readyState === 0 || c.ws.readyState === 1);
	class SimWebSocket {
		readyState = 0;
		sent: any[] = [];
		onopen: any;
		onmessage: any;
		onclose: any;
		onerror: any;
		port: number;
		constructor(public url: string) {
			this.port = parseInt(url.split(":").pop() as string, 10);
			created.push({ url, port: this.port, ws: this });
			if (opts.blackhole && opts.blackhole.includes(this.port)) return;
			addTimer(() => {
				if (this.readyState !== 0) return;
				if (bridges[this.port]) {
					this.readyState = 1;
					this.onopen && this.onopen();
				} else {
					this.readyState = 3;
					this.onerror && this.onerror();
					this.onclose && this.onclose();
				}
			}, 5);
		}
		send(data: string) {
			const m = JSON.parse(data);
			this.sent.push(m);
			if (m.type === "ready" && bridges[this.port]) {
				const b = bridges[this.port];
				const welcome: any = { type: "welcome", port: this.port, clientName: b.clientName || "Claude" };
				if (b.bridgeVersion) welcome.bridgeVersion = b.bridgeVersion;
				if (b.bridgeInstanceId) welcome.bridgeInstanceId = b.bridgeInstanceId;
				addTimer(() => this.onmessage && this.onmessage({ data: JSON.stringify(welcome) }), 5);
			}
		}
		close() {
			if (this.readyState === 3) return;
			this.readyState = 3;
			addTimer(() => this.onclose && this.onclose({ code: 1005 }), 0);
		}
		/** test helper: the server side drops the connection (optionally with a WebSocket close code) */
		drop(code?: number) {
			this.readyState = 3;
			this.onclose && this.onclose(code === undefined ? undefined : { code });
		}
	}

	const elements: Record<string, any> = {};
	const getEl = (id: string) =>
		elements[id] ||
		(elements[id] = {
			id,
			value: "",
			disabled: false,
			style: {} as Record<string, string>,
			textContent: "",
			innerHTML: "",
			handlers: {} as Record<string, any>,
			addEventListener(t: string, fn: any) {
				this.handlers[t] = fn;
			},
			classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
			focus() {},
		});
	for (const id of ["figma-token", "clear-token", "replace-token", "token-expiry", "mcp-host", "mcp-port", "token-status", "token-sent-info", "token-scope-note", "token-expiry-info", "status-state", "status-dot", "connections-panel", "connections-panel-list"]) getEl(id);
	elements["token-expiry"].value = "90";
	elements["mcp-host"].value = "localhost";
	elements["mcp-port"].value = "5454";
	const doc = new Proxy(stub(), {
		get: (t, k) => (k === "getElementById" ? (id: string) => getEl(id) : (t as any)[k]),
	});
	const win: any = { addEventListener() {}, parent: { postMessage() {} } };
	const sandbox: any = {
		window: win,
		document: doc,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		WebSocket: SimWebSocket,
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
		setTimeout: (fn: () => void, ms: number) => addTimer(fn, ms),
		clearTimeout: (id: number) => void timers.delete(id),
		setInterval: (fn: () => void, ms: number) => addTimer(fn, ms, ms),
		clearInterval: (id: number) => void timers.delete(id),
		requestAnimationFrame: () => 0,
		console: { log() {}, warn() {}, error() {}, info() {} },
		navigator: {},
		location: {},
		parent: {
			postMessage: (m: any) => {
				parentPosted.push(m);
				const pm = m && m.pluginMessage;
				if (!pm) return;
				// stands in for code.js + figma.clientStorage
				if (pm.type === "SAVE_TOKEN" || pm.type === "DELETE_TOKEN") {
						store.token = pm.type === "SAVE_TOKEN" ? { token: pm.token, expiresAt: pm.expiresAt } : null;
						// code.js acknowledges every write; tests can hold the acknowledgement back (store.holdAcks)
						const ack = () => win.onmessage({ data: { pluginMessage: { type: pm.type === "SAVE_TOKEN" ? "TOKEN_SAVED" : "TOKEN_DELETED", success: true } } });
						if (store.holdAcks) store.pendingAcks.push(ack);
						else addTimer(ack, 1);
					} else if (pm.type === "GET_TOKEN")
					{
						// the answer reflects the storage at the time of the GET; tests can hold it back (store.holdGets)
						const snap = store.holdGets ? store.token : undefined;
						const answer = () => {
							const cur = snap !== undefined ? snap : store.token;
							win.onmessage({ data: { pluginMessage: { type: "TOKEN_CURRENT", token: cur ? cur.token : null, expiresAt: cur ? cur.expiresAt : 0 } } });
						};
						if (store.holdGets) store.pendingGets.push(answer);
						else addTimer(answer, 1);
					}
			},
		},
		fetch: () => Promise.reject(new Error("no network in tests")),
	};
	sandbox.self = win;
	Object.assign(win, sandbox);
	const ctx = vm.createContext(sandbox);
	// Testler rastgeleliğe bağlı olmasın: yeniden bağlanma jitter'ı Math.random kullanıyor (0.5 → çarpan tam 1.0).
	vm.runInContext("Math.random = function () { return 0.5; };", ctx);
	for (const sc of scripts) vm.runInContext(sc, ctx);
	return {
		win,
		store,
		bridges,
		created,
		live,
		parentPosted,
		elements,
		advance,
		run: (code: string) => vm.runInContext(code, ctx),
		/** live (connecting/open) sockets per port, for the "one socket per port" check */
		maxLivePerPort: () => {
			const m: Record<number, number> = {};
			for (const c of live()) m[c.port] = (m[c.port] || 0) + 1;
			return Math.max(0, ...Object.values(m));
		},
		openSockets: () => created.filter((c) => c.ws.readyState === 1),
	};
}
