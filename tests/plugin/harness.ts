/**
 * Test harness for the Figma plugin main thread (f-mcp-plugin/code.js).
 *
 * code.js is a plain script that talks to a global `figma`. We load it into a
 * fresh vm context against a mocked `figma`, capture `figma.ui.onmessage` and
 * record every `figma.ui.postMessage`. No Figma, network or ports involved.
 *
 * FMCP_PLUGIN_CODE can point at another copy of code.js (used to prove that the
 * new tests fail against the pre-fix version).
 */
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface PluginHarness {
	figma: Any;
	ctx: Any;
	posted: Any[];
	logs: { level: string; args: unknown[] }[];
	/** Deliver a message to figma.ui.onmessage and wait for the handler to finish. */
	send(msg: Record<string, unknown>): Promise<void>;
	/** Last posted message of a type (optionally for a requestId), as plain JSON. */
	last(type: string, requestId?: string): Any;
	/** Drop everything posted so far (startup chatter). */
	clear(): void;
}

export const PLUGIN_CODE_PATH =
	process.env.FMCP_PLUGIN_CODE || path.resolve(__dirname, "../../f-mcp-plugin/code.js");

/** Cross-realm safe deep copy: objects created inside the vm have foreign prototypes. */
export function plain<T = Any>(v: unknown): T {
	return v === undefined ? (undefined as T) : (JSON.parse(JSON.stringify(v)) as T);
}

export function makeNode(extra: Record<string, unknown> = {}): Any {
	return {
		id: "1:1",
		type: "FRAME",
		name: "Node",
		removed: false,
		exportAsync: async () => new Uint8Array(0),
		getPluginData: () => "",
		...extra,
	};
}

export function loadPlugin(figmaOverrides: Record<string, unknown> = {}): PluginHarness {
	const posted: Any[] = [];
	const logs: { level: string; args: unknown[] }[] = [];
	let onmessage: ((m: Any) => Promise<void>) | null = null;
	const nodes: Record<string, Any> = {};

	const figma: Any = {
		mixed: Symbol("figma.mixed"),
		fileKey: "test-file-key",
		root: { name: "Test file" },
		currentPage: { id: "0:1", type: "PAGE", name: "Page 1", children: [] },
		showUI: () => undefined,
		on: () => undefined,
		notify: () => undefined,
		ui: {
			postMessage: (m: Any) => {
				posted.push(m);
			},
			resize: () => undefined,
			set onmessage(fn: (m: Any) => Promise<void>) {
				onmessage = fn;
			},
			get onmessage() {
				return onmessage as (m: Any) => Promise<void>;
			},
		},
		clientStorage: {
			getAsync: async () => undefined,
			setAsync: async () => undefined,
			deleteAsync: async () => undefined,
		},
		variables: {
			getLocalVariablesAsync: async () => [],
			getLocalVariableCollectionsAsync: async () => [],
			getVariableCollectionByIdAsync: async () => null,
			getVariableByIdAsync: async () => null,
			createVariable: () => {
				throw new Error("createVariable not stubbed");
			},
		},
		getNodeByIdAsync: async (id: string) => nodes[id] || null,
		importComponentByKeyAsync: async () => {
			throw new Error("not published");
		},
		...figmaOverrides,
	};

	const quiet = (level: string) => (...args: unknown[]) => {
		logs.push({ level, args });
	};
	const sandbox: Any = {
		figma,
		console: { log: quiet("log"), warn: quiet("warn"), error: quiet("error"), info: quiet("info") },
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		__html__: "<html></html>",
	};
	const ctx = vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(PLUGIN_CODE_PATH, "utf8"), ctx, { filename: "code.js" });
	if (!onmessage) throw new Error("code.js did not register figma.ui.onmessage");

	const h: PluginHarness = {
		figma,
		ctx,
		posted,
		logs,
		send: async (msg) => {
			await (onmessage as (m: Any) => Promise<void>)(msg);
		},
		last: (type, requestId) => {
			for (let i = posted.length - 1; i >= 0; i--) {
				const m = posted[i];
				if (m && m.type === type && (requestId === undefined || m.requestId === requestId)) return plain(m);
			}
			return undefined;
		},
		clear: () => {
			posted.length = 0;
		},
	};
	(h as Any).nodes = nodes;
	return h;
}

export function nodesOf(h: PluginHarness): Record<string, Any> {
	return (h as Any).nodes as Record<string, Any>;
}

/** Run user code through the real EXECUTE_CODE message path. */
export async function execute(h: PluginHarness, code: string, extra: Record<string, unknown> = {}, requestId = "r" + Math.random()): Promise<Any> {
	await h.send({ type: "EXECUTE_CODE", requestId, code, ...extra });
	return h.last("EXECUTE_CODE_RESULT", requestId);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
