/** Read-everything tools: nine read-only plugin messages as MCP tools (mocked bridge/connector). */

import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
	finalizePluginPayload,
	pruneDataDir,
	writeDataBytes,
} from "../../src/core/data-access";
import { PluginBridgeConnector } from "../../src/core/plugin-bridge-connector";
import { attachRoutedTo } from "../../src/core/routing";
import {
	READ_EVERYTHING_MIN_PLUGIN_VERSION,
	registerReadEverythingTools,
	type ReadConnector,
} from "../../src/tools/read-everything";

const TOOLS = [
	"figma_get_node_json",
	"figma_get_image_bytes",
	"figma_get_selection",
	"figma_get_annotations",
	"figma_get_dev_resources",
	"figma_get_measurements",
	"figma_get_text_segments",
	"figma_get_plugin_data",
	"figma_get_reactions",
] as const;

type Handler = (args: Record<string, unknown>) => Promise<{
	content: Array<{ type: string; text: string }>;
	isError?: boolean;
}>;

interface FakeFile {
	fileKey: string;
	fileName: string;
	calls: Array<{ method: string; params: Record<string, unknown> }>;
	replies: Map<string, unknown>;
	throwOnce?: Error;
}

const METHODS = [
	"getNodeJson",
	"getImageBytes",
	"getSelection",
	"getAnnotations",
	"getDevResources",
	"getMeasurements",
	"getTextSegments",
	"getPluginData",
	"getReactions",
] as const;

function makeFile(fileKey: string): FakeFile {
	return {
		fileKey,
		fileName: `File ${fileKey}`,
		calls: [],
		replies: new Map(),
	};
}

function connectorFor(file: FakeFile): ReadConnector {
	const c: Record<string, unknown> = {};
	for (const m of METHODS) {
		c[m] = async (params: Record<string, unknown>) => {
			file.calls.push({ method: m, params });
			if (file.throwOnce) {
				const e = file.throwOnce;
				file.throwOnce = undefined;
				throw e;
			}
			return file.replies.get(m);
		};
	}
	return c as unknown as ReadConnector;
}

let tmp: string;
let dataDir: string;
let files: FakeFile[];
let handlers: Map<string, Handler>;
let configs: Map<string, { annotations?: Record<string, unknown> }>;

function setup() {
	handlers = new Map();
	configs = new Map();
	const server = {
		registerTool: (name: string, config: never, handler: Handler) => {
			configs.set(name, config);
			handlers.set(name, handler);
		},
	};
	const targetFileSchema = {
		figmaUrl: z.string().optional(),
		fileKey: z.string().optional(),
	};
	registerReadEverythingTools({
		server: server as never,
		getConnector: (fileKey) => {
			if (fileKey) {
				const f = files.find((x) => x.fileKey === fileKey);
				if (!f)
					throw new Error(
						`No plugin connected for fileKey "${fileKey}". Connected files: ${files.map((x) => x.fileKey).join(", ")}`,
					);
				return connectorFor(f);
			}
			if (files.length === 0) throw new Error("plugin not connected");
			return connectorFor(files[files.length - 1]);
		},
		resolveFileKey: (url, key) =>
			key ??
			(url?.includes("/design/")
				? url.split("/design/")[1].split("/")[0]
				: undefined),
		decorateFor: (key) => (payload) =>
			attachRoutedTo(payload, {
				explicitTarget: !!key,
				connectedFileKeys: files.map((f) => f.fileKey),
				routed: files.length
					? {
							clientId: "c",
							fileKey: files[files.length - 1].fileKey,
							fileName: files[files.length - 1].fileName,
						}
					: null,
			}),
		toolResult: (data, toolName, opts) => {
			const payload = opts?.skipGuard
				? data
				: finalizePluginPayload(data, toolName, {
						output: opts?.output,
						maxKB: opts?.maxKB,
						dataDir,
						hint: opts?.fileHint,
					});
			const out =
				opts?.decorate && !opts.skipGuard ? opts.decorate(payload) : payload;
			return {
				content: [{ type: "text" as const, text: JSON.stringify(out) }],
			};
		},
		dataDir,
		targetFileSchema,
	});
}

async function call(tool: string, args: Record<string, unknown>) {
	const h = handlers.get(tool);
	if (!h) throw new Error(`tool not registered: ${tool}`);
	const res = await h(args);
	return {
		isError: res.isError === true,
		body: JSON.parse(res.content[0].text) as Record<string, any>,
		raw: res.content[0].text,
	};
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "fmcp-readall-"));
	dataDir = join(tmp, "data");
	files = [makeFile("fileA")];
	setup();
});
afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.from("tiny-image-body"),
]);

const HAPPY: Array<{
	tool: (typeof TOOLS)[number];
	method: (typeof METHODS)[number];
	args: Record<string, unknown>;
	sent: Record<string, unknown>;
	reply: Record<string, unknown>;
}> = [
	{
		tool: "figma_get_node_json",
		method: "getNodeJson",
		args: { nodeId: "1:2", geometry: "paths" },
		sent: { nodeId: "1:2", geometry: "paths" },
		reply: {
			success: true,
			document: { id: "1:2", type: "FRAME" },
			components: {},
			componentSets: {},
			styles: {},
			schemaVersion: 0,
			sizeBytes: 40,
		},
	},
	{
		tool: "figma_get_image_bytes",
		method: "getImageBytes",
		args: {
			nodeId: "1:2",
			paintIndex: 1,
			paintSource: "fills",
			maxBytes: 5000,
		},
		sent: {
			nodeId: "1:2",
			paintIndex: 1,
			paintSource: "fills",
			maxBytes: 5000,
		},
		reply: {
			success: true,
			imageHash: "h1",
			mime: "image/png",
			width: 2,
			height: 3,
			sizeBytes: PNG.length,
			truncated: false,
			base64: PNG.toString("base64"),
			encoding: "base64",
		},
	},
	{
		tool: "figma_get_selection",
		method: "getSelection",
		args: { maxItems: 10 },
		sent: { maxItems: 10 },
		reply: {
			success: true,
			page: { id: "0:1", name: "P" },
			count: 0,
			selection: [],
			viewport: null,
			pages: [],
		},
	},
	{
		tool: "figma_get_annotations",
		method: "getAnnotations",
		args: { nodeId: "1:2", deep: true, maxNodes: 99 },
		sent: { nodeId: "1:2", deep: true, maxNodes: 99 },
		reply: {
			success: true,
			nodeId: "1:2",
			deep: true,
			nodesVisited: 1,
			capped: false,
			annotationCount: 0,
			results: [],
		},
	},
	{
		tool: "figma_get_dev_resources",
		method: "getDevResources",
		args: { nodeId: "1:2", includeChildren: true, maxItems: 5 },
		sent: { nodeId: "1:2", includeChildren: true, maxItems: 5 },
		reply: {
			success: true,
			nodeId: "1:2",
			count: 1,
			returned: 1,
			capped: false,
			resources: [{ name: "n", url: "https://example.test/x", nodeId: "1:2" }],
		},
	},
	{
		tool: "figma_get_measurements",
		method: "getMeasurements",
		args: { pageId: "0:1", maxItems: 7 },
		sent: { pageId: "0:1", maxItems: 7 },
		reply: {
			success: true,
			page: { id: "0:1", name: "P" },
			count: 0,
			returned: 0,
			capped: false,
			measurements: [],
		},
	},
	{
		tool: "figma_get_text_segments",
		method: "getTextSegments",
		args: {
			nodeId: "3:4",
			fields: ["fontSize", "fills"],
			start: 0,
			end: 5,
			maxSegments: 20,
		},
		sent: {
			nodeId: "3:4",
			fields: ["fontSize", "fills"],
			start: 0,
			end: 5,
			maxSegments: 20,
		},
		reply: {
			success: true,
			nodeId: "3:4",
			characterCount: 5,
			segmentCount: 1,
			returned: 1,
			capped: false,
			fields: ["fontSize"],
			segments: [{ characters: "Hello", start: 0, end: 5, fontSize: 12 }],
		},
	},
	{
		tool: "figma_get_plugin_data",
		method: "getPluginData",
		args: {
			nodeId: "1:2",
			keys: ["k"],
			sharedNamespace: ["ns1", "ns2"],
			maxKeys: 4,
		},
		sent: {
			nodeId: "1:2",
			keys: ["k"],
			sharedNamespace: ["ns1", "ns2"],
			maxKeys: 4,
		},
		reply: {
			success: true,
			nodeId: "1:2",
			nodeType: "FRAME",
			pluginData: {
				keys: ["k"],
				totalKeys: 1,
				capped: false,
				maxKeys: 4,
				values: { k: "v" },
			},
			pluginDataScope: "this plugin id only",
		},
	},
	{
		tool: "figma_get_reactions",
		method: "getReactions",
		args: {
			nodeId: "0:1",
			deep: true,
			maxNodes: 50,
			includeFlowStartingPoints: true,
		},
		sent: {
			nodeId: "0:1",
			deep: true,
			maxNodes: 50,
			includeFlowStartingPoints: true,
		},
		reply: {
			success: true,
			nodeId: "0:1",
			deep: true,
			nodesVisited: 1,
			capped: false,
			reactionCount: 0,
			clonedCuts: 0,
			results: [],
		},
	},
];

describe("registration", () => {
	it("registers the nine tools as read-only", () => {
		expect([...handlers.keys()].sort()).toEqual([...TOOLS].sort());
		for (const t of TOOLS)
			expect(configs.get(t)?.annotations).toEqual({ readOnlyHint: true });
	});
});

describe("happy paths send the exact request to the plugin", () => {
	it.each(HAPPY)(
		"$tool -> $method",
		async ({ tool, method, args, sent, reply }) => {
			files[0].replies.set(method, reply);
			const r = await call(tool, args);
			expect(r.isError).toBe(false);
			expect(r.body.success).toBe(true);
			expect(files[0].calls).toEqual([{ method, params: sent }]);
		},
	);

	it("drops undefined params and keeps only what the caller gave", async () => {
		files[0].replies.set("getSelection", HAPPY[2].reply);
		await call("figma_get_selection", {});
		expect(files[0].calls[0].params).toEqual({});
	});

	it("reactions accepts pageId and rejects a call with neither id", async () => {
		files[0].replies.set("getReactions", HAPPY[8].reply);
		await call("figma_get_reactions", { pageId: "0:1" });
		expect(files[0].calls[0].params).toEqual({ pageId: "0:1" });
		const bad = await call("figma_get_reactions", {});
		expect(bad.isError).toBe(true);
		expect(bad.body.category).toBe("INVALID_PARAMS");
		expect(files[0].calls).toHaveLength(1);
	});
});

describe("old plugin and timeouts give an actionable error", () => {
	it.each(HAPPY)(
		"$tool: Unknown method -> PLUGIN_OUTDATED with version and fallback",
		async ({ tool, method, args }) => {
			files[0].replies.set(method, {
				success: false,
				error: `Unknown method: ${method}`,
			});
			const r = await call(tool, args);
			expect(r.isError).toBe(true);
			expect(r.body.success).toBe(false);
			expect(r.body.category).toBe("PLUGIN_OUTDATED");
			expect(r.body.requiredPluginVersion).toBe(
				`>= ${READ_EVERYTHING_MIN_PLUGIN_VERSION}`,
			);
			expect(r.body.hint).toContain(READ_EVERYTHING_MIN_PLUGIN_VERSION);
			expect(r.body.hint).toMatch(
				/figma_execute|figma_rest_api|figma_export_nodes|figma_get_prototype_connections|figma_get_design_context/,
			);
			expect(r.body.hint).toContain("yeniden aç");
		},
	);

	it("node json fallback names the REST endpoint", async () => {
		files[0].replies.set("getNodeJson", {
			success: false,
			error: "Unknown method: getNodeJson",
		});
		const r = await call("figma_get_node_json", { nodeId: "1:2" });
		expect(r.body.hint).toContain("figma_rest_api");
		expect(r.body.hint).toContain("/v1/files/");
	});

	it.each(HAPPY)(
		"$tool: timedOut:true from the plugin UI -> TIMEOUT",
		async ({ tool, method, args }) => {
			files[0].replies.set(method, {
				success: false,
				error: "GET_X request timed out after 30000ms",
				timedOut: true,
				source: "ui",
			});
			const r = await call(tool, args);
			expect(r.isError).toBe(true);
			expect(r.body.category).toBe("TIMEOUT");
			expect(r.body.timedOut).toBe(true);
			expect(r.body.hint).toContain(READ_EVERYTHING_MIN_PLUGIN_VERSION);
		},
	);

	it("a bridge-level timeout (thrown) is categorized TIMEOUT too", async () => {
		files[0].throwOnce = new Error(
			"Plugin bridge request 'getSelection' timed out after 30000ms",
		);
		const r = await call("figma_get_selection", {});
		expect(r.isError).toBe(true);
		expect(r.body.category).toBe("TIMEOUT");
	});

	it("never reports success with empty or flagless data", async () => {
		for (const bad of [undefined, null, "x", {}, { document: {} }]) {
			files[0].replies.set("getNodeJson", bad);
			const r = await call("figma_get_node_json", { nodeId: "1:2" });
			expect(r.isError).toBe(true);
			expect(r.body.success).toBe(false);
			expect(r.body.category).toBe("BAD_REPLY");
		}
		files[0].replies.set("getNodeJson", { success: true, schemaVersion: 0 });
		const noDoc = await call("figma_get_node_json", { nodeId: "1:2" });
		expect(noDoc.isError).toBe(true);
		expect(noDoc.body.error).toMatch(/no document/);
	});

	it("passes ordinary plugin errors through with their extra fields", async () => {
		files[0].replies.set("getAnnotations", {
			success: false,
			error: "Node not found: 9:9",
			nodeId: "9:9",
		});
		const r = await call("figma_get_annotations", { nodeId: "9:9" });
		expect(r.isError).toBe(true);
		expect(r.body.category).toBe("PLUGIN_ERROR");
		expect(r.body.error).toBe("Node not found: 9:9");
		expect(r.body.nodeId).toBe("9:9");
	});

	it("no plugin connected is a CONNECTION error", async () => {
		files = [];
		const r = await call("figma_get_selection", {});
		expect(r.isError).toBe(true);
		expect(r.body.category).toBe("CONNECTION");
	});
});

describe("routing with two connected files", () => {
	beforeEach(() => {
		files = [makeFile("fileA"), makeFile("fileB")];
		for (const f of files)
			f.replies.set("getSelection", {
				...(HAPPY[2].reply as object),
				page: { id: f.fileKey, name: f.fileKey },
			});
	});

	it("fileKey goes strictly to that file", async () => {
		const r = await call("figma_get_selection", { fileKey: "fileA" });
		expect(r.body.page.id).toBe("fileA");
		expect(files[0].calls).toHaveLength(1);
		expect(files[1].calls).toHaveLength(0);
		expect(r.body._routedTo).toBeUndefined();
	});

	it("figmaUrl routes by the file key in the link", async () => {
		const r = await call("figma_get_selection", {
			figmaUrl: "https://www.figma.com/design/fileA/Name",
		});
		expect(r.body.page.id).toBe("fileA");
		expect(files[1].calls).toHaveLength(0);
	});

	it("an unconnected fileKey is an error and never falls back to another file", async () => {
		const r = await call("figma_get_selection", { fileKey: "nope" });
		expect(r.isError).toBe(true);
		expect(r.body.category).toBe("CONNECTION");
		expect(files[0].calls).toHaveLength(0);
		expect(files[1].calls).toHaveLength(0);
	});

	it("an unparseable figmaUrl is rejected before any request", async () => {
		const r = await call("figma_get_selection", {
			figmaUrl: "https://example.test/nothing",
		});
		expect(r.isError).toBe(true);
		expect(r.body.category).toBe("INVALID_PARAMS");
		expect(files.flatMap((f) => f.calls)).toHaveLength(0);
	});

	it("without a target the answer says which file replied", async () => {
		const r = await call("figma_get_selection", {});
		expect(r.body.page.id).toBe("fileB");
		expect(r.body._routedTo).toEqual({
			fileName: "File fileB",
			fileKey: "fileB",
		});
	});
});

describe("figma_get_image_bytes", () => {
	const reply = (bytes: Buffer, extra: Record<string, unknown> = {}) => ({
		success: true,
		imageHash: "abc",
		mime: "image/png",
		width: 2,
		height: 3,
		sizeBytes: bytes.length,
		truncated: false,
		base64: bytes.toString("base64"),
		encoding: "base64",
		...extra,
	});

	it("defaults to a file: decoded bytes, right extension, 0600, no base64 in the reply", async () => {
		files[0].replies.set("getImageBytes", reply(PNG));
		const r = await call("figma_get_image_bytes", { imageHash: "abc" });
		expect(r.isError).toBe(false);
		expect(r.body).toMatchObject({
			success: true,
			output: "file",
			mime: "image/png",
			width: 2,
			height: 3,
			sizeBytes: PNG.length,
		});
		expect(r.body.filePath.startsWith(dataDir)).toBe(true);
		expect(r.body.filePath.endsWith(".png")).toBe(true);
		expect(readFileSync(r.body.filePath).equals(PNG)).toBe(true);
		expect(statSync(r.body.filePath).mode & 0o777).toBe(0o600);
		expect(statSync(dataDir).mode & 0o777).toBe(0o700);
		expect(r.raw).not.toContain(PNG.toString("base64"));
		expect(r.body.base64).toBeUndefined();
	});

	it("uses .jpg for jpeg and .bin for unknown types", async () => {
		files[0].replies.set(
			"getImageBytes",
			reply(Buffer.from("jpegdata"), { mime: "image/jpeg" }),
		);
		const a = await call("figma_get_image_bytes", { imageHash: "abc" });
		expect(a.body.filePath.endsWith(".jpg")).toBe(true);
		files[0].replies.set(
			"getImageBytes",
			reply(Buffer.from("zzz"), { mime: "application/octet-stream" }),
		);
		const b = await call("figma_get_image_bytes", { imageHash: "abc" });
		expect(b.body.filePath.endsWith(".bin")).toBe(true);
	});

	it("inline returns base64 when small and tells the plugin the byte cap", async () => {
		files[0].replies.set("getImageBytes", reply(PNG));
		const r = await call("figma_get_image_bytes", {
			imageHash: "abc",
			output: "inline",
		});
		expect(r.body).toMatchObject({
			success: true,
			output: "inline",
			encoding: "base64",
			base64: PNG.toString("base64"),
		});
		expect(files[0].calls[0].params.maxBytes).toBe(
			Math.floor((64 * 1024 * 3) / 4),
		);
		expect(existsSync(dataDir)).toBe(false);
	});

	it("inline refuses with tooLarge (no base64) when the image is over maxKB", async () => {
		const big = Buffer.alloc(5000, 7);
		files[0].replies.set("getImageBytes", reply(big));
		const r = await call("figma_get_image_bytes", {
			imageHash: "abc",
			output: "inline",
			maxKB: 1,
		});
		expect(r.isError).toBe(true);
		expect(r.body).toMatchObject({
			success: false,
			category: "TOO_LARGE",
			tooLarge: true,
			sizeBytes: 5000,
			maxKB: 1,
		});
		expect(r.raw).not.toContain(big.toString("base64"));
		expect(r.body.hint).toContain("output:'file'");
		expect(files[0].calls[0].params.maxBytes).toBe(768);
	});

	it("passes the plugin's own tooLarge refusal through", async () => {
		files[0].replies.set("getImageBytes", {
			success: false,
			error:
				"Image is 9 bytes, over maxBytes 5. Not returned (never cut silently).",
			tooLarge: true,
			sizeBytes: 9,
			maxBytes: 5,
		});
		const r = await call("figma_get_image_bytes", {
			imageHash: "abc",
			maxBytes: 5,
		});
		expect(r.isError).toBe(true);
		expect(r.body).toMatchObject({
			category: "TOO_LARGE",
			tooLarge: true,
			sizeBytes: 9,
		});
		expect(readdirOrEmpty(dataDir)).toEqual([]);
	});

	it("requires imageHash or nodeId, sends nothing otherwise", async () => {
		const r = await call("figma_get_image_bytes", {});
		expect(r.isError).toBe(true);
		expect(r.body.category).toBe("INVALID_PARAMS");
		expect(files[0].calls).toHaveLength(0);
	});

	it("refuses an empty or inconsistent transfer", async () => {
		files[0].replies.set("getImageBytes", {
			success: true,
			imageHash: "abc",
			mime: "image/png",
			sizeBytes: 3,
		});
		const none = await call("figma_get_image_bytes", { imageHash: "abc" });
		expect(none.body.category).toBe("BAD_REPLY");
		files[0].replies.set(
			"getImageBytes",
			reply(PNG, { sizeBytes: PNG.length + 10 }),
		);
		const off = await call("figma_get_image_bytes", { imageHash: "abc" });
		expect(off.body.category).toBe("BAD_REPLY");
		expect(readdirOrEmpty(dataDir)).toEqual([]);
	});

	it("video fills (hardLimit) stay an error with their extra fields", async () => {
		files[0].replies.set("getImageBytes", {
			success: false,
			error: "Figma exposes no bytes for video fills",
			hardLimit: true,
			videoHash: "v",
		});
		const r = await call("figma_get_image_bytes", { nodeId: "1:2" });
		expect(r.isError).toBe(true);
		expect(r.body).toMatchObject({ hardLimit: true, videoHash: "v" });
	});
});

function readdirOrEmpty(dir: string): string[] {
	return existsSync(dir) ? readdirSync(dir) : [];
}

describe("figma_get_node_json with a large payload", () => {
	const bigDoc = () => ({
		id: "1:2",
		name: "Root",
		type: "FRAME",
		children: Array.from({ length: 150 }, (_, i) => ({
			id: `2:${i}`,
			name: `Child ${i}`,
			type: "FRAME",
			description: "d".repeat(2000),
		})),
	});
	const reply = () => ({
		success: true,
		document: bigDoc(),
		components: {},
		componentSets: {},
		styles: {},
		schemaVersion: 0,
		sizeBytes: 300000,
	});

	it("is >= 300 KB, returns a guarded inline reply with _page by default", async () => {
		expect(JSON.stringify(reply()).length).toBeGreaterThan(300 * 1024);
		files[0].replies.set("getNodeJson", reply());
		const r = await call("figma_get_node_json", { nodeId: "1:2" });
		expect(r.isError).toBe(false);
		expect(r.body._page?.truncated).toBe(true);
		expect(r.body._page.message).toContain("output:'file'");
		expect(r.raw.length).toBeLessThan(260 * 1024);
		expect(readdirOrEmpty(dataDir)).toEqual([]);
	});

	it('output:"file" writes the complete JSON (0600) and returns only the path', async () => {
		files[0].replies.set("getNodeJson", reply());
		const r = await call("figma_get_node_json", {
			nodeId: "1:2",
			output: "file",
		});
		expect(r.body).toMatchObject({ success: true, output: "file" });
		expect(r.body._page).toBeUndefined();
		expect(r.raw.length).toBeLessThan(5000);
		const written = JSON.parse(readFileSync(r.body.filePath, "utf8"));
		expect(written.document.children).toHaveLength(150);
		expect(written.document.children[149].description).toHaveLength(2000);
		expect(statSync(r.body.filePath).mode & 0o777).toBe(0o600);
	});
});

describe("data directory retention covers image files", () => {
	it("prunes old image files but leaves foreign files alone", () => {
		const a = writeDataBytes(PNG, "png", "figma_get_image_bytes", dataDir, "h");
		const keep = join(dataDir, "notes.txt");
		writeFileSync(keep, "x");
		const old = new Date(Date.now() - 48 * 3600 * 1000);
		utimesSync(a.filePath, old, old);
		utimesSync(keep, old, old);
		expect(pruneDataDir(dataDir)).toBe(1);
		expect(existsSync(a.filePath)).toBe(false);
		expect(existsSync(keep)).toBe(true);
	});
});

describe("connector wiring", () => {
	it("sends each method with its params, the file key and a timeout above the plugin UI timeout", async () => {
		const request = jest.fn(async () => ({ success: true }));
		const conn = new PluginBridgeConnector({ request } as never, "fileA");
		const uiTimeouts: Record<string, number> = {
			getNodeJson: 120000,
			getImageBytes: 60000,
			getSelection: 15000,
			getAnnotations: 60000,
			getDevResources: 30000,
			getMeasurements: 30000,
			getTextSegments: 30000,
			getPluginData: 30000,
			getReactions: 60000,
		};
		for (const m of METHODS) {
			await (
				conn as unknown as Record<string, (p: unknown) => Promise<unknown>>
			)[m]({ nodeId: "1:2" });
		}
		expect(request).toHaveBeenCalledTimes(9);
		for (const [i, m] of METHODS.entries()) {
			const [method, params, fileKey, timeout] = request.mock.calls[
				i
			] as unknown as [string, unknown, string, number];
			expect(method).toBe(m);
			expect(params).toEqual({ nodeId: "1:2" });
			expect(fileKey).toBe("fileA");
			expect(timeout).toBeGreaterThan(uiTimeouts[m]);
		}
	});
});
