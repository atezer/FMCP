/**
 * Plugin panel connection + token UX (ui.html), run in a vm with a simulated network
 * and a virtual clock: bridge versions per connection, status from the real connection set,
 * full port sweep, one socket per port, token replace flow and "N köprüye gönderildi".
 * Only a dummy placeholder token is used; no Figma, network or real ports.
 */
import * as fs from "fs";
import * as path from "path";
import { loadUiSim } from "./ui-loader";

const T1 = "DUMMY-TOKEN-ONE";
const T2 = "DUMMY-TOKEN-TWO";
const html = fs.readFileSync(path.resolve(__dirname, "../../f-mcp-plugin/ui.html"), "utf8");

const list = (env: any) => env.elements["connections-panel-list"].innerHTML as string;
const status = (env: any) => env.elements["status-state"].textContent as string;
const pluginVersion = (env: any) => env.run("FMCP_PLUGIN_VERSION") as string;
const tokenMsgs = (ws: any, type: string) => ws.sent.filter((m: any) => m.type === type);

function boot(bridges: Record<number, any>, opts: any = {}) {
	const env = loadUiSim(bridges, opts);
	env.run("initTokenInput()");
	env.advance(2000);
	return env;
}

describe("bridge versions are shown per connection", () => {
	it("old, old, new -> three rows, two notes, summary 'Ready · 3 bağlantı · 2 eski'", () => {
		const probe = loadUiSim();
		const cur = pluginVersion(probe);
		const env = boot({
			5454: { clientName: "Claude", bridgeVersion: "1.9.11" },
			5455: { clientName: "Claude", bridgeVersion: "1.9.11" },
			5456: { clientName: "Codex", bridgeVersion: cur },
		});
		const rows = list(env);
		expect((rows.match(/class="conn-row"/g) || []).length).toBe(3);
		expect(rows).toContain("5454 · Claude · v1.9.11 · hazır");
		expect(rows).toContain("5456 · Codex · v" + cur + " · hazır");
		expect((rows.match(/eski sürüm \(v1\.9\.11\)\. O oturumu yeniden başlatın\./g) || []).length).toBe(2);
		expect(status(env)).toBe("Ready · 3 bağlantı · 2 eski");
		expect(env.elements["connections-panel"].style.display).toBe("block");
		expect(env.elements["status-dot"].className).toContain("warn");
	});

	it("plugin older than the bridge -> 'Eklenti eski' note and status", () => {
		const env = boot({ 5454: { bridgeVersion: "99.0.0" } });
		expect(list(env)).toContain("Eklenti eski (v" + pluginVersion(env) + "), köprü v99.0.0. Eklentiyi kapatıp açın.");
		expect(status(env)).toBe("Ready · 1 bağlantı · eklenti eski");
	});

	it("missing bridgeVersion (old server) -> 'sürümü bilinmiyor (çok eski)', counted as old", () => {
		const env = boot({ 5454: { clientName: "Claude" } });
		expect(list(env)).toContain("sürümü bilinmiyor (çok eski)");
		expect(list(env)).toContain("sürüm bilinmiyor");
		expect(status(env)).toBe("Ready · 1 bağlantı · 1 eski");
	});

	it("one healthy bridge: plain 'Ready', green, list hidden until the i button", () => {
		const env = boot({ 5454: { bridgeVersion: pluginVersion(loadUiSim()) } });
		expect(status(env)).toBe("Ready");
		expect(env.elements["status-dot"].className).toContain("active");
		expect(env.elements["connections-panel"].style.display).toBe("none");
		env.run("toggleConnectionsPanel()");
		expect(env.elements["connections-panel"].style.display).toBe("block");
	});

	it("server-supplied names are escaped in the list", () => {
		const env = boot({ 5454: { clientName: "<img onerror=x>", bridgeVersion: "1.0.0" } });
		expect(list(env)).not.toContain("<img");
		expect(list(env)).toContain("&lt;img");
	});
});

describe("status comes from the real connection set", () => {
	it("primary drops while another bridge stays -> still Ready; all gone -> no server", () => {
		const v = pluginVersion(loadUiSim());
		const env = boot({ 5454: { bridgeVersion: v }, 5457: { bridgeVersion: v } });
		expect(status(env)).toBe("Ready · 2 bağlantı");
		const first = env.openSockets().find((c: any) => c.port === 5454);
		delete env.bridges[5454];
		first.ws.drop();
		expect(status(env)).toBe("Ready");
		const second = env.openSockets().find((c: any) => c.port === 5457);
		delete env.bridges[5457];
		second.ws.drop();
		expect(status(env)).toBe("no server");
	});

	it("nothing listening: 'connecting...' during the first sweep, then 'no server'", () => {
		const env = loadUiSim({});
		expect(status(env)).not.toBe("no server");
		env.advance(2000);
		expect(status(env)).toBe("no server");
	});

	it("a socket that never answers does not leave the status stuck", () => {
		const env = loadUiSim({}, { blackhole: [5460] });
		env.advance(3000);
		expect(status(env)).toBe("no server");
	});
});

describe("port discovery", () => {
	it("a bridge only on 5470 is found by the first sweep, well within 3 s", () => {
		const env = loadUiSim({ 5470: { bridgeVersion: "1.0.0" } });
		env.advance(500);
		expect(env.openSockets().map((c: any) => c.port)).toEqual([5470]);
		expect(status(env)).toContain("Ready");
	});

	it("every port 5454-5470 is tried in the first sweep", () => {
		const env = loadUiSim({});
		env.advance(2000);
		const ports = new Set(env.created.map((c: any) => c.port));
		for (let p = 5454; p <= 5470; p++) expect(ports.has(p)).toBe(true);
	});

	it("a bridge that appears later is found by a periodic full sweep", () => {
		const env = loadUiSim({});
		env.advance(20000);
		env.bridges[5466] = { bridgeVersion: "1.0.0" };
		env.advance(5200);
		expect(env.openSockets().map((c: any) => c.port)).toContain(5466);
	});

	it("never more than one live socket per port and no reconnect storm", () => {
		const env = loadUiSim({ 5454: { bridgeVersion: "1.0.0" }, 5460: { bridgeVersion: "1.0.0" } }, { blackhole: [5465] });
		let max = 0;
		for (let t = 0; t < 120000; t += 250) {
			env.advance(250);
			max = Math.max(max, env.maxLivePerPort());
		}
		expect(max).toBe(1);
		// 2 minutes: connected ports are never re-opened; closed ones are retried at most every few seconds
		const per5454 = env.created.filter((c: any) => c.port === 5454).length;
		expect(per5454).toBe(1);
		expect(env.created.length).toBeLessThan(17 * 30);
	});

	it("a dropped bridge triggers ONE quick extra sweep and then the normal rhythm", () => {
		const env = boot({ 5454: { bridgeVersion: "1.0.0" } });
		env.advance(10000); // the connection proved stable: the drop below is NOT short-lived (sweepSoon path, no backoff)
		expect(env.run("__shortLived[5454]")).toBe(0);
		const before = env.created.length;
		delete env.bridges[5454];
		env.openSockets()[0].ws.drop();
		expect(env.run("__backoff[5454]")).toBeUndefined();
		env.advance(1100);
		const afterQuick = env.created.length;
		expect(afterQuick).toBeGreaterThan(before);
		env.advance(3000);
		expect(env.created.length).toBe(afterQuick); // next full sweep only after the fast interval
	});

	it("a closed socket leaves no entry in the token-identity map", () => {
		const env = boot({ 5454: { bridgeVersion: "1.0.0" }, 5455: { bridgeVersion: "1.0.0" } });
		expect(env.run("__wsIdentity.size")).toBe(2);
		env.openSockets().find((c: any) => c.port === 5455).ws.drop();
		env.openSockets().find((c: any) => c.port === 5454).ws.drop();
		expect(env.run("__wsIdentity.size")).toBe(0);
	});

	it("a short-lived drop is retried after 1000 ms x jitter in [0.8, 1.2]", () => {
		const reconnectAfter = (rnd: number) => {
			const env = boot({ 5454: { bridgeVersion: "1.0.0" } });
			env.run("Math.random = function () { return " + rnd + "; }");
			env.openSockets()[0].ws.drop();
			expect(env.run("__shortLived[5454]")).toBe(1);
			const before = env.created.length;
			let t = 0;
			while (env.created.length === before && t < 3000) {
				env.advance(50);
				t += 50;
			}
			return t;
		};
		expect(reconnectAfter(0)).toBeGreaterThanOrEqual(800);
		expect(reconnectAfter(0)).toBeLessThan(1000);
		expect(reconnectAfter(0.999)).toBeGreaterThanOrEqual(1150);
		expect(reconnectAfter(0.999)).toBeLessThanOrEqual(1400);
	});
});

describe("no wording or control that implies routing", () => {
	it("the arrow buttons and the word 'aktif' (as a selection) are gone", () => {
		expect(html).not.toContain("switchActivePort");
		expect(html).not.toContain("port-prev");
		expect(html).not.toContain("◀");
		expect(html).not.toContain("← aktif");
		expect(html).not.toContain("Token aktif");
		expect(html).not.toContain("uzakta IP girin");
		expect(html).toContain("yönlendirmez");
	});
});

describe("token panel", () => {
	function withTwoBridges() {
		const env = boot({ 5454: { bridgeVersion: "1.0.0" }, 5455: { bridgeVersion: "1.0.0" } });
		return env;
	}
	function save(env: any, tok: string) {
		env.elements["figma-token"].value = tok;
		env.elements["figma-token"].handlers.change();
	}

	it("save: 'Token kayıtlı', scope note, '2 köprüye gönderildi', fields locked", () => {
		const env = withTwoBridges();
		save(env, T1);
		expect(env.elements["token-status"].textContent).toBe("Token kayıtlı");
		expect(env.elements["token-scope-note"].style.display).toBe("block");
		expect(html).toContain("Yetkiler (kapsamlar) token oluşturulurken belirlenir; değiştirmek için Figma'da yeni token üretip burada Değiştir'e basın.");
		expect(env.elements["token-sent-info"].textContent).toBe("2 köprüye gönderildi");
		expect(env.elements["figma-token"].disabled).toBe(true);
		expect(env.elements["replace-token"].style.display).toBe("inline-block");
	});

	it("Değiştir unlocks without deleting; the old token stays until a new one is saved", () => {
		const env = withTwoBridges();
		save(env, T1);
		env.parentPosted.length = 0;
		env.elements["replace-token"].handlers.click();
		expect(env.elements["figma-token"].disabled).toBe(false);
		expect(env.elements["figma-token"].value).toBe("");
		expect(env.elements["replace-token"].textContent).toBe("Vazgeç");
		expect(env.run("__fmcpCurrentToken")).toBe(T1);
		expect(env.parentPosted.some((m: any) => m.pluginMessage?.type === "DELETE_TOKEN")).toBe(false);
		for (const c of env.openSockets()) expect(tokenMsgs(c.ws, "clearToken")).toHaveLength(0);
		// an empty change in replace mode must not claim "Token yok"
		env.elements["figma-token"].handlers.change();
		expect(env.elements["token-status"].textContent).toBe("Token kayıtlı");
		// a bridge that connects now still gets the OLD token
		env.bridges[5460] = { bridgeVersion: "1.0.0" };
		env.advance(5200);
		const c = env.openSockets().find((s: any) => s.port === 5460);
		expect(tokenMsgs(c.ws, "setToken").map((m: any) => m.token)).toEqual([T1]);
	});

	it("saving the new token replaces it everywhere, resets the days-left line and re-locks", () => {
		const env = withTwoBridges();
		env.elements["token-expiry"].value = "90";
		save(env, T1);
		expect(env.elements["token-expiry-info"].textContent).toMatch(/^(89|90) gun kaldi/);
		env.elements["replace-token"].handlers.click();
		env.elements["token-expiry"].value = "7";
		env.parentPosted.length = 0;
		save(env, T2);
		expect(env.elements["token-expiry-info"].textContent).toMatch(/^7 gun kaldi/);
		for (const c of env.openSockets()) expect(tokenMsgs(c.ws, "setToken").map((m: any) => m.token)).toEqual([T1, T2]);
		expect(env.parentPosted.find((m: any) => m.pluginMessage?.type === "SAVE_TOKEN").pluginMessage.token).toBe(T2);
		expect(env.elements["figma-token"].disabled).toBe(true);
		expect(env.elements["replace-token"].textContent).toBe("Değiştir");
		expect(env.elements["token-sent-info"].textContent).toBe("2 köprüye gönderildi");
	});

	it("Vazgeç restores the locked state", () => {
		const env = withTwoBridges();
		save(env, T1);
		env.elements["replace-token"].handlers.click();
		env.elements["replace-token"].handlers.click();
		expect(env.elements["figma-token"].disabled).toBe(true);
		expect(env.elements["replace-token"].textContent).toBe("Değiştir");
		expect(env.run("__fmcpCurrentToken")).toBe(T1);
	});

	it("count is honest when no bridge is connected, and grows as bridges connect", () => {
		const env = loadUiSim({});
		env.run("initTokenInput()");
		env.advance(2000);
		save(env, T1);
		expect(env.elements["token-sent-info"].textContent).toBe("Bağlı köprü yok; bağlanınca gönderilecek");
		env.bridges[5456] = { bridgeVersion: "1.0.0" };
		env.advance(5200);
		expect(env.elements["token-sent-info"].textContent).toBe("1 köprüye gönderildi");
	});

	it("clear: sent to every open bridge and counted; token field unlocked", () => {
		const env = withTwoBridges();
		save(env, T1);
		env.elements["clear-token"].handlers.click();
		expect(env.elements["token-sent-info"].textContent).toBe("Silme isteği 2 köprüye gönderildi");
		expect(env.elements["token-status"].textContent).toBe("Token yok");
		expect(env.elements["figma-token"].disabled).toBe(false);
	});

	it("review #1: a bridge that was DISCONNECTED during clear gets clearToken when it reconnects", () => {
		const env = withTwoBridges();
		save(env, T1);
		const b = env.openSockets().find((c: any) => c.port === 5455);
		b.ws.drop();
		env.elements["clear-token"].handlers.click();
		// B comes back (quick sweep after the drop)
		env.advance(2000);
		const again = env.openSockets().find((c: any) => c.port === 5455);
		expect(again).toBeDefined();
		expect(again.ws).not.toBe(b.ws);
		expect(tokenMsgs(again.ws, "clearToken")).toHaveLength(1);
		expect(tokenMsgs(again.ws, "setToken")).toHaveLength(0);
		// ... and once a new token is saved, later welcomes carry setToken again
		save(env, T2);
		const c2 = env.openSockets().find((c: any) => c.port === 5455);
		c2.ws.drop();
		// İkinci kısa ömürlü kopuş: geri çekilme adımı 2 (2 sn). Math.random 0.5'e sabit (jitter çarpanı
		// tam 1.0), yani yeniden bağlanma tam 2000 ms sonra; 40 sn beklemek yanlış sayacı da saklardı.
		expect(env.run("__shortLived[5455]")).toBe(2);
		env.advance(1500);
		expect(env.openSockets().find((c: any) => c.port === 5455)).toBeUndefined();
		env.advance(1000); // 2500 ms toplam
		const third = env.openSockets().find((c: any) => c.port === 5455);
		expect(tokenMsgs(third.ws, "setToken").map((m: any) => m.token)).toEqual([T2]);
		expect(tokenMsgs(third.ws, "clearToken")).toHaveLength(0);
	});

	it("does not send clearToken to bridges when the token was never cleared in this session", () => {
		const env = withTwoBridges();
		for (const c of env.openSockets()) expect(tokenMsgs(c.ws, "clearToken")).toHaveLength(0);
	});

	it("the token never appears in any visible text", () => {
		const env = withTwoBridges();
		save(env, T1);
		const all = JSON.stringify(Object.values(env.elements).map((e: any) => [e.textContent, e.innerHTML]));
		expect(all).not.toContain(T1);
	});
});

describe("preferences", () => {
	it("PREFS_LOADED applies advanced panel + remembered port order; saving posts SAVE_PREF without a token", () => {
		const env = loadUiSim({ 5454: { bridgeVersion: "1.0.0" } });
		env.run("initTokenInput()");
		env.advance(2000);
		env.win.onmessage({ data: { pluginMessage: { type: "PREFS_LOADED", prefs: { advancedOpen: true, port: 5460 } } } });
		expect(env.run("DEFAULT_MCP_PORT")).toBe(5460);
		env.run("setAdvancedPanelOpen(false, { skipUnlock: true })");
		const saved = env.parentPosted.filter((m: any) => m.pluginMessage?.type === "SAVE_PREF").map((m: any) => m.pluginMessage);
		expect(saved.some((m: any) => m.key === "advancedOpen" && m.value === false)).toBe(true);
		expect(JSON.stringify(saved)).not.toContain("token");
		expect(env.parentPosted.some((m: any) => m.pluginMessage?.type === "LOAD_PREFS")).toBe(true);
	});
});
