/**
 * Read-everything tools through the REAL wiring: a real McpServer from the SDK, the real
 * registration (zod input validation included) and an in-memory Client/Server transport.
 * Only the plugin bridge is faked. No sockets, no ports.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { finalizePluginPayload } from "../../src/core/data-access";
import type { PluginBridgeConnector } from "../../src/core/plugin-bridge-connector";
import { FMCP_VERSION } from "../../src/core/version";
import {
	IMAGE_FILE_MAX_BYTES,
	READ_EVERYTHING_MIN_PLUGIN_VERSION,
	registerReadEverythingTools,
	type ReadConnector,
} from "../../src/tools/read-everything";

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.from("wire-image-body"),
]);

interface Case {
	tool: string;
	method: string;
	message: string;
	args: Record<string, unknown>;
	reply: Record<string, unknown>;
	invalid: Record<string, unknown>;
}

const CASES: Case[] = [
	{
		tool: "figma_get_node_json",
		method: "getNodeJson",
		message: "GET_NODE_JSON",
		args: { nodeId: "1:2", geometry: "paths" },
		reply: { success: true, document: { id: "1:2", type: "FRAME" } },
		invalid: { nodeId: "1:2", geometry: "bogus" },
	},
	{
		tool: "figma_get_image_bytes",
		method: "getImageBytes",
		message: "GET_IMAGE_BYTES",
		args: { imageHash: "abc", output: "inline" },
		reply: {
			success: true,
			imageHash: "abc",
			mime: "image/png",
			sizeBytes: PNG.length,
			base64: PNG.toString("base64"),
		},
		invalid: { imageHash: "abc", maxKB: 9999 },
	},
	{
		tool: "figma_get_selection",
		method: "getSelection",
		message: "GET_SELECTION",
		args: { maxItems: 5 },
		reply: { success: true, selection: [], count: 0 },
		invalid: { maxItems: 0 },
	},
	{
		tool: "figma_get_annotations",
		method: "getAnnotations",
		message: "GET_ANNOTATIONS",
		args: { nodeId: "1:2", deep: true, maxNodes: 10 },
		reply: { success: true, annotations: [] },
		invalid: { nodeId: "1:2", maxNodes: 99999 },
	},
	{
		tool: "figma_get_dev_resources",
		method: "getDevResources",
		message: "GET_DEV_RESOURCES",
		args: { nodeId: "1:2", includeChildren: true, maxItems: 10 },
		reply: { success: true, resources: [] },
		invalid: { nodeId: "1:2", maxItems: 99999 },
	},
	{
		tool: "figma_get_measurements",
		method: "getMeasurements",
		message: "GET_MEASUREMENTS",
		args: { pageId: "0:1", maxItems: 10 },
		reply: { success: true, measurements: [] },
		invalid: { maxItems: -1 },
	},
	{
		tool: "figma_get_text_segments",
		method: "getTextSegments",
		message: "GET_TEXT_SEGMENTS",
		args: { nodeId: "1:2", fields: ["fontSize"], start: 0, end: 5 },
		reply: { success: true, segments: [] },
		invalid: { nodeId: "1:2", start: -1 },
	},
	{
		tool: "figma_get_plugin_data",
		method: "getPluginData",
		message: "GET_PLUGIN_DATA",
		args: { nodeId: "1:2", keys: ["k"], sharedNamespace: "ns" },
		reply: { success: true, data: {} },
		invalid: { nodeId: "1:2", maxKeys: 0 },
	},
	{
		tool: "figma_get_reactions",
		method: "getReactions",
		message: "GET_REACTIONS",
		args: { nodeId: "1:2", deep: true },
		reply: { success: true, results: [] },
		invalid: { nodeId: "1:2", maxNodes: 99999 },
	},
];

let tmp: string;
let client: Client;
let server: McpServer;
let calls: Array<{ method: string; params: Record<string, unknown> }>;
let replies: Map<string, unknown>;

function fakeConnector(): ReadConnector {
	const c: Record<string, unknown> = {};
	for (const k of CASES.map((x) => x.method)) {
		c[k] = async (params: Record<string, unknown>) => {
			calls.push({ method: k, params });
			return replies.get(k);
		};
	}
	return c as unknown as ReadConnector;
}

beforeEach(async () => {
	tmp = mkdtempSync(join(tmpdir(), "fmcp-wire-"));
	calls = [];
	replies = new Map();
	server = new McpServer({ name: "wire-test", version: "0.0.0" });
	registerReadEverythingTools({
		server,
		getConnector: () => fakeConnector(),
		resolveFileKey: (_url, key) => key,
		decorateFor: () => (p) => p,
		toolResult: (data, toolName, opts) => {
			const payload = opts?.skipGuard
				? data
				: finalizePluginPayload(data, toolName, {
						output: opts?.output,
						maxKB: opts?.maxKB,
						dataDir: join(tmp, "data"),
						hint: opts?.fileHint,
					});
			return {
				content: [{ type: "text" as const, text: JSON.stringify(payload) }],
			};
		},
		dataDir: join(tmp, "data"),
		targetFileSchema: {
			figmaUrl: z.string().optional(),
			fileKey: z.string().optional(),
		},
	});
	client = new Client({ name: "wire-client", version: "0.0.0" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(st), client.connect(ct)]);
});

afterEach(async () => {
	await client.close();
	await server.close();
	rmSync(tmp, { recursive: true, force: true });
});

/** Calls through the SDK request path; a protocol-level rejection is normalised to isError. */
async function callTool(name: string, args: Record<string, unknown>) {
	try {
		const res = (await client.callTool({ name, arguments: args })) as {
			isError?: boolean;
			content: Array<{ type: string; text: string }>;
		};
		return { isError: res.isError === true, text: res.content[0].text };
	} catch (err) {
		return {
			isError: true,
			text: err instanceof Error ? err.message : String(err),
		};
	}
}

describe("read-everything through a real McpServer + SDK client", () => {
	it("lists all nine tools as read-only", async () => {
		const { tools } = await client.listTools();
		const byName = new Map(tools.map((t) => [t.name, t]));
		for (const c of CASES) {
			expect(byName.has(c.tool)).toBe(true);
			expect(byName.get(c.tool)?.annotations?.readOnlyHint).toBe(true);
		}
	});

	describe.each(CASES)("$tool", (c) => {
		it("valid params reach the plugin and a success comes back", async () => {
			replies.set(c.method, c.reply);
			const r = await callTool(c.tool, c.args);
			expect(r.isError).toBe(false);
			const body = JSON.parse(r.text);
			expect(body.success).toBe(true);
			expect(calls).toHaveLength(1);
			expect(calls[0].method).toBe(c.method);
		});

		it("an invalid param is rejected by zod before the plugin is called", async () => {
			replies.set(c.method, c.reply);
			const r = await callTool(c.tool, c.invalid);
			expect(r.isError).toBe(true);
			expect(r.text).toMatch(/invalid|validation|expected|too_small|too_big/i);
			expect(calls).toHaveLength(0);
		});

		it("an old plugin's 'Unknown method' becomes PLUGIN_OUTDATED with the required version", async () => {
			replies.set(c.method, {
				success: false,
				error: `Unknown method: ${c.message}`,
			});
			const r = await callTool(c.tool, c.args);
			expect(r.isError).toBe(true);
			const body = JSON.parse(r.text);
			expect(body).toMatchObject({
				success: false,
				category: "PLUGIN_OUTDATED",
				requiredPluginVersion: `>= ${READ_EVERYTHING_MIN_PLUGIN_VERSION}`,
			});
			expect(body.hint).toContain(`>= ${READ_EVERYTHING_MIN_PLUGIN_VERSION}`);
		});
	});

	it("a plugin networkStalled reply becomes NETWORK_STALLED with a REST fallback", async () => {
		replies.set("getNodeJson", {
			success: false,
			error:
				"Figma ağ yanıtı gelmedi: getNodeByIdAsync 8000 ms içinde dönmedi.",
			networkStalled: true,
			api: "getNodeByIdAsync",
		});
		const r = await callTool("figma_get_node_json", { nodeId: "1:2" });
		const body = JSON.parse(r.text);
		expect(r.isError).toBe(true);
		expect(body).toMatchObject({
			category: "NETWORK_STALLED",
			networkStalled: true,
		});
		expect(body.hint).toContain("/nodes?ids=");
	});

	it("inline tooLarge from the plugin carries the server's hint and maxKB", async () => {
		replies.set("getImageBytes", {
			success: false,
			error: "Image is 90000 bytes, over maxBytes 49152.",
			tooLarge: true,
			sizeBytes: 90000,
		});
		const r = await callTool("figma_get_image_bytes", {
			imageHash: "abc",
			output: "inline",
		});
		const body = JSON.parse(r.text);
		expect(body).toMatchObject({ category: "TOO_LARGE", maxKB: 64 });
		expect(body.hint).toContain("output:'file'");
	});

	it("file mode never asks the plugin for more than the transfer cap", async () => {
		replies.set("getImageBytes", {
			success: true,
			imageHash: "abc",
			mime: "image/png",
			sizeBytes: PNG.length,
			base64: PNG.toString("base64"),
		});
		await callTool("figma_get_image_bytes", { imageHash: "abc" });
		expect(calls[0].params.maxBytes).toBe(IMAGE_FILE_MAX_BYTES);
		await callTool("figma_get_image_bytes", {
			imageHash: "abc",
			maxBytes: 1e12,
		});
		expect(calls[1].params.maxBytes).toBe(IMAGE_FILE_MAX_BYTES);
		await callTool("figma_get_image_bytes", {
			imageHash: "abc",
			maxBytes: 1000,
		});
		expect(calls[2].params.maxBytes).toBe(1000);
	});

	it("text segments: end < start is INVALID_PARAMS and nothing is sent", async () => {
		const r = await callTool("figma_get_text_segments", {
			nodeId: "1:2",
			start: 5,
			end: 2,
		});
		expect(r.isError).toBe(true);
		expect(JSON.parse(r.text).category).toBe("INVALID_PARAMS");
		expect(calls).toHaveLength(0);
	});
});

describe("required plugin version", () => {
	const semver = (v: string) => v.split(".").map(Number);
	const lte = (a: string, b: string) => {
		const x = semver(a);
		const y = semver(b);
		for (let i = 0; i < 3; i++) {
			if (x[i] !== y[i]) return x[i] < y[i];
		}
		return true;
	};

	it("is a valid semver and not newer than the package version", () => {
		expect(READ_EVERYTHING_MIN_PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(lte(READ_EVERYTHING_MIN_PLUGIN_VERSION, FMCP_VERSION)).toBe(true);
		const pkg = JSON.parse(
			readFileSync(join(__dirname, "../../package.json"), "utf8"),
		);
		expect(lte(READ_EVERYTHING_MIN_PLUGIN_VERSION, pkg.version)).toBe(true);
	});
});
