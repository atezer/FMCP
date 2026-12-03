/**
 * Read-everything tools: nine read-only plugin messages exposed as MCP tools.
 *
 *   figma_get_node_json, figma_get_image_bytes, figma_get_selection, figma_get_annotations,
 *   figma_get_dev_resources, figma_get_measurements, figma_get_text_segments,
 *   figma_get_plugin_data, figma_get_reactions
 *
 * Contract with the plugin: `{ success:true, ...data }` or `{ success:false, error, ...extra }`.
 * An old plugin answers `Unknown method: <name>` (old ui.html) or times out with
 * `timedOut:true` (new ui.html + old code.js); both become an actionable error here.
 * Nothing in this file ever reports success with empty or missing data.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DataOutput } from "../core/data-access.js";
import { writeDataBytes, type DataFileExt } from "../core/data-access.js";
import type { PluginBridgeConnector } from "../core/plugin-bridge-connector.js";

/**
 * First plugin release that answers these messages. A fixed literal on purpose: it must NOT follow
 * FMCP_VERSION, or it would rise with every release although these tools only need plugin >= 1.10.2.
 * Raise it by hand only when a new plugin message is added.
 */
export const READ_EVERYTHING_MIN_PLUGIN_VERSION = "1.10.2";

/** Largest image the server asks the plugin to transfer (WebSocket cap is 100 MiB; base64 adds ~34%). */
export const IMAGE_FILE_MAX_BYTES = 60 * 1024 * 1024;

/** Default / maximum inline size (KB of base64) for figma_get_image_bytes output:"inline". */
export const IMAGE_INLINE_DEFAULT_KB = 64;
export const IMAGE_INLINE_MAX_KB = 250;

type ToolResponse = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
};

type ReadMethod =
	| "getNodeJson"
	| "getImageBytes"
	| "getSelection"
	| "getAnnotations"
	| "getDevResources"
	| "getMeasurements"
	| "getTextSegments"
	| "getPluginData"
	| "getReactions";

/** The slice of PluginBridgeConnector these tools use (tests pass a fake). */
export type ReadConnector = Pick<PluginBridgeConnector, ReadMethod>;

export interface ReadEverythingDeps {
	server: McpServer;
	/** Throws when no plugin / not the requested file is connected. */
	getConnector: (fileKey?: string) => ReadConnector;
	resolveFileKey: (figmaUrl?: string, fileKey?: string) => string | undefined;
	/** Adds `_routedTo` when several files are connected and no target was given. */
	decorateFor: (fileKey?: string) => <T>(payload: T) => T;
	/** The shared guard/`_page`/output:"file" envelope of the server. */
	toolResult: (
		data: unknown,
		toolName: string,
		opts?: {
			skipGuard?: boolean;
			output?: DataOutput;
			maxKB?: number;
			decorate?: <T>(p: T) => T;
			fileHint?: string;
		},
	) => { content: Array<{ type: "text"; text: string }> };
	/** Data directory (same one output:"file" JSON uses). */
	dataDir: string;
	/** Shared figmaUrl / fileKey routing params. */
	targetFileSchema: Record<string, z.ZodTypeAny>;
}

const OUTPUT_SCHEMA = {
	output: z
		.enum(["inline", "file"])
		.optional()
		.describe(
			"inline (default): guarded to 80 KB (`_page` marks any cut). file: the COMPLETE JSON is saved to the data folder; returns {filePath, sizeKB, summary}.",
		),
	maxKB: z
		.number()
		.min(1)
		.max(250)
		.optional()
		.describe("Inline limit in KB (default 80, max 250)."),
};

/** What to do instead while the plugin is old (per method). */
const FALLBACKS: Record<ReadMethod, string> = {
	getNodeJson:
		"figma_rest_api ile GET /v1/files/<fileKey>/nodes?ids=<nodeId> (REST token gerekir) ya da figma_get_design_context (verbosity:'full').",
	getImageBytes:
		"figma_execute içinde figma.getImageByHash(hash).getBytesAsync() (sonucu küçük tut) ya da görselin render'ı için figma_export_nodes.",
	getSelection:
		"figma_execute ile figma.currentPage.selection.map(n => ({id: n.id, name: n.name, type: n.type})).",
	getAnnotations:
		"figma_execute ile node.annotations okuyup düz nesne döndür (annotations alanı destekleyen düğümlerde).",
	getDevResources:
		"figma_execute ile await node.getDevResourcesAsync() ya da figma_rest_api ile GET /v1/files/<fileKey>/dev_resources (REST token gerekir).",
	getMeasurements:
		"figma_execute ile figma.currentPage.getMeasurements() (düz nesneye çevirerek).",
	getTextSegments:
		"figma_execute ile textNode.getStyledTextSegments(['fontName','fontSize','fills']) (alanları ihtiyaca göre seç).",
	getPluginData:
		"figma_execute ile node.getPluginDataKeys() / node.getPluginData(key) (yalnız F-MCP eklentisinin kendi verisi).",
	getReactions:
		"figma_get_prototype_connections (aynı bilgiyi figma_execute üzerinden okur).",
};

const METHOD_TO_MESSAGE: Record<ReadMethod, string> = {
	getNodeJson: "GET_NODE_JSON",
	getImageBytes: "GET_IMAGE_BYTES",
	getSelection: "GET_SELECTION",
	getAnnotations: "GET_ANNOTATIONS",
	getDevResources: "GET_DEV_RESOURCES",
	getMeasurements: "GET_MEASUREMENTS",
	getTextSegments: "GET_TEXT_SEGMENTS",
	getPluginData: "GET_PLUGIN_DATA",
	getReactions: "GET_REACTIONS",
};

export type ReadErrorCategory =
	| "PLUGIN_OUTDATED"
	| "TIMEOUT"
	| "NETWORK_STALLED"
	| "CONNECTION"
	| "INVALID_PARAMS"
	| "TOO_LARGE"
	| "PLUGIN_ERROR"
	| "BAD_REPLY"
	| "FILE_WRITE";

function jsonResponse(payload: unknown, isError = false): ToolResponse {
	const res: ToolResponse = {
		content: [{ type: "text", text: JSON.stringify(payload) }],
	};
	if (isError) res.isError = true;
	return res;
}

function outdatedHint(method: ReadMethod): string {
	return (
		`Bu araç F-MCP ATezer Bridge eklenti sürümü >= ${READ_EVERYTHING_MIN_PLUGIN_VERSION} gerektirir. ` +
		"Figma'da eklentiyi kapatıp yeniden aç; değişmezse eklentiyi manifestten yeniden içe aktar " +
		"(Plugins > Development > Import plugin from manifest). Sürümü figma_get_status > connectedFiles[].pluginVersion ile doğrula. " +
		`Bu arada: ${FALLBACKS[method]}`
	);
}

/** REST equivalents for when Figma's own network call stalls (plugin sets networkStalled:true). */
const REST_FALLBACKS: Partial<Record<ReadMethod, string>> = {
	getNodeJson: "GET /v1/files/<fileKey>/nodes?ids=<nodeId>",
	getDevResources: "GET /v1/files/<fileKey>/dev_resources?node_ids=<nodeId>",
	getImageBytes: "GET /v1/files/<fileKey>/images (imageRef -> URL)",
};

function networkStalledHint(method: ReadMethod): string {
	const rest = REST_FALLBACKS[method];
	return (
		"Figma ağ yanıtı gelmedi (tasarımcı başka sayfadayken ya da bağlantı zayıfken olur). Tekrar dene" +
		(rest ? `; olmazsa figma_rest_api ile ${rest} (REST token gerekir).` : ".")
	);
}

function timeoutHint(method: ReadMethod): string {
	return (
		"Eklenti zamanında yanıt vermedi. İşlem gerçekten ağırsa kapsamı daralt (nodeId, maxItems/maxNodes). " +
		`Eklenti eski sürümdeyse (< ${READ_EVERYTHING_MIN_PLUGIN_VERSION}) Figma'da eklentiyi kapatıp yeniden aç. ` +
		`Bu arada: ${FALLBACKS[method]}`
	);
}

/** Error payload for a tool failure. Plugin extras (tooLarge, paints, ...) are kept. */
function failure(
	category: ReadErrorCategory,
	error: string,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return { ...extra, success: false, error, category };
}

/**
 * Turn a plugin reply into either the reply (success) or an error payload.
 * Never lets an empty / non-object reply through as success.
 */
export function interpretReply(
	method: ReadMethod,
	reply: unknown,
	/** Server-side hint fields merged into a plugin tooLarge refusal (plugin fields win). */
	tooLargeExtra: Record<string, unknown> = {},
):
	| { ok: true; data: Record<string, unknown> }
	| { ok: false; error: Record<string, unknown> } {
	if (reply === null || reply === undefined || typeof reply !== "object") {
		return {
			ok: false,
			error: failure(
				"BAD_REPLY",
				`Plugin sent no data for ${METHOD_TO_MESSAGE[method]}.`,
				{ hint: outdatedHint(method) },
			),
		};
	}
	const r = reply as Record<string, unknown>;
	if (r.success === true) return { ok: true, data: r };
	if (r.success === false) {
		const msg =
			typeof r.error === "string" ? r.error : "Plugin reported failure";
		if (msg.startsWith("Unknown method:")) {
			const { success: _s, error: _e, ...rest } = r;
			return {
				ok: false,
				error: failure(
					"PLUGIN_OUTDATED",
					`The connected plugin does not support ${method} (${msg}).`,
					{
						...rest,
						requiredPluginVersion: `>= ${READ_EVERYTHING_MIN_PLUGIN_VERSION}`,
						hint: outdatedHint(method),
					},
				),
			};
		}
		if (r.networkStalled === true) {
			const { success: _s, error: _e, ...rest } = r;
			return {
				ok: false,
				error: failure("NETWORK_STALLED", msg, {
					...rest,
					hint: networkStalledHint(method),
				}),
			};
		}
		if (r.timedOut === true) {
			const { success: _s, error: _e, ...rest } = r;
			return {
				ok: false,
				error: failure("TIMEOUT", msg, { ...rest, hint: timeoutHint(method) }),
			};
		}
		const { success: _s, error: _e, ...rest } = r;
		return {
			ok: false,
			error: failure(
				r.tooLarge === true ? "TOO_LARGE" : "PLUGIN_ERROR",
				msg,
				r.tooLarge === true ? { ...tooLargeExtra, ...rest } : rest,
			),
		};
	}
	return {
		ok: false,
		error: failure(
			"BAD_REPLY",
			`Unexpected reply from plugin for ${METHOD_TO_MESSAGE[method]} (no success flag).`,
			{ hint: outdatedHint(method) },
		),
	};
}

export function categorizeThrown(
	method: ReadMethod,
	msg: string,
	err?: unknown,
): Record<string, unknown> {
	// Structured flag first (plugin >= 1.10.3 on every handler); the text match is the fallback for older plugins.
	const o = (err && typeof err === "object" ? err : {}) as Record<
		string,
		unknown
	>;
	if (o.networkStalled === true || /did not answer in time/i.test(msg))
		return failure("NETWORK_STALLED", msg, {
			...(typeof o.api === "string" && { api: o.api }),
			...(typeof o.waitedMs === "number" && { waitedMs: o.waitedMs }),
			...(typeof o.restFallback === "string" && {
				restFallback: o.restFallback,
			}),
			hint: networkStalledHint(method),
		});
	if (/timed out/i.test(msg))
		return failure("TIMEOUT", msg, { hint: timeoutHint(method) });
	return failure("CONNECTION", msg);
}

function extForMime(mime: unknown): DataFileExt {
	switch (mime) {
		case "image/png":
			return "png";
		case "image/jpeg":
			return "jpg";
		case "image/gif":
			return "gif";
		case "image/webp":
			return "webp";
		default:
			return "bin";
	}
}

function compact<T extends Record<string, unknown>>(
	o: T,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
	return out;
}

export function registerReadEverythingTools(deps: ReadEverythingDeps): void {
	const { server, targetFileSchema } = deps;

	type Target = { figmaUrl?: string; fileKey?: string };

	/**
	 * Shared handler skeleton: resolve target (strict when fileKey/figmaUrl is given),
	 * call the plugin, classify the reply, then hand the successful data to `finish`.
	 */
	async function runRead(
		toolName: string,
		method: ReadMethod,
		target: Target,
		pluginParams: Record<string, unknown>,
		finish: (
			data: Record<string, unknown>,
			ctx: { decorate: <T>(p: T) => T; fileKey?: string },
		) => ToolResponse | Promise<ToolResponse>,
		tooLargeExtra?: Record<string, unknown>,
	): Promise<ToolResponse> {
		const fileKey = deps.resolveFileKey(target.figmaUrl, target.fileKey);
		const decorate = deps.decorateFor(fileKey);
		if (target.figmaUrl && !fileKey) {
			return jsonResponse(
				failure(
					"INVALID_PARAMS",
					"Invalid Figma/FigJam URL: could not extract file key.",
				),
				true,
			);
		}
		let reply: unknown;
		try {
			const conn = deps.getConnector(fileKey);
			reply = await conn[method](compact(pluginParams));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return jsonResponse(decorate(categorizeThrown(method, msg, err)), true);
		}
		const interpreted = interpretReply(method, reply, tooLargeExtra);
		if (!interpreted.ok) return jsonResponse(decorate(interpreted.error), true);
		try {
			return await finish(interpreted.data, { decorate, fileKey });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return jsonResponse(
				decorate(failure("PLUGIN_ERROR", `${toolName} failed: ${msg}`)),
				true,
			);
		}
	}

	/** Plain guarded result (guard + `_page`, optional output:"file"). */
	function guarded(
		toolName: string,
		data: Record<string, unknown>,
		ctx: { decorate: <T>(p: T) => T; fileKey?: string },
		o: { output?: DataOutput; maxKB?: number },
	): ToolResponse {
		return deps.toolResult(data, toolName, {
			output: o.output,
			maxKB: o.maxKB,
			decorate: ctx.decorate,
			fileHint: ctx.fileKey,
		});
	}

	const nodeIdSchema = z.string().min(1).describe("Node id, e.g. '12:34'.");

	// ---- figma_get_node_json ----
	server.registerTool(
		"figma_get_node_json",
		{
			description:
				"Complete REST-equivalent JSON of one node (document, components, componentSets, styles) from the open file, no REST token. Use when get_design_context is not enough (every property, exact fills/effects/constraints). The default inline reply is guarded (`_page` says what was cut); output:'file' returns everything in a file.",
			inputSchema: {
				nodeId: nodeIdSchema,
				geometry: z
					.enum(["paths"])
					.optional()
					.describe(
						"Ask for vector paths; the plugin answers geometryApplied:false when it cannot add them.",
					),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & { nodeId: string; geometry?: "paths" } & {
				output?: DataOutput;
				maxKB?: number;
			},
		) =>
			runRead(
				"figma_get_node_json",
				"getNodeJson",
				p,
				{ nodeId: p.nodeId, geometry: p.geometry },
				(data, ctx) => {
					if (
						data.document === null ||
						typeof data.document !== "object" ||
						Array.isArray(data.document)
					) {
						return jsonResponse(
							ctx.decorate(
								failure(
									"BAD_REPLY",
									"Plugin reported success but sent no document.",
									{ hint: outdatedHint("getNodeJson") },
								),
							),
							true,
						);
					}
					return guarded("figma_get_node_json", data, ctx, p);
				},
			),
	);

	// ---- figma_get_image_bytes ----
	server.registerTool(
		"figma_get_image_bytes",
		{
			description:
				"Original bytes of an image fill: by imageHash or by nodeId (first IMAGE fill, or paintIndex/paintSource). Default output:'file' writes the decoded bytes (.png/.jpg/.gif/.webp) to the data folder and returns {filePath, mime, width, height, sizeBytes}; output:'inline' returns base64 only up to maxKB, otherwise a tooLarge refusal. Video fills have no bytes.",
			inputSchema: {
				imageHash: z
					.string()
					.min(1)
					.optional()
					.describe("Image hash of the fill."),
				nodeId: z
					.string()
					.min(1)
					.optional()
					.describe("Node whose image fill to read (instead of imageHash)."),
				paintIndex: z.number().int().min(0).optional(),
				paintSource: z.enum(["fills", "strokes"]).optional(),
				maxBytes: z
					.number()
					.int()
					.min(0)
					.optional()
					.describe("Refuse (never cut) images larger than this many bytes."),
				output: z
					.enum(["file", "inline"])
					.optional()
					.describe(
						"file (default): bytes written to the data folder. inline: base64 in the reply, only up to maxKB.",
					),
				maxKB: z
					.number()
					.min(1)
					.max(IMAGE_INLINE_MAX_KB)
					.optional()
					.describe(
						`output:'inline' only: size limit of the base64 reply in KB (default ${IMAGE_INLINE_DEFAULT_KB}, max ${IMAGE_INLINE_MAX_KB}).`,
					),
				...targetFileSchema,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				imageHash?: string;
				nodeId?: string;
				paintIndex?: number;
				paintSource?: "fills" | "strokes";
				maxBytes?: number;
				output?: "file" | "inline";
				maxKB?: number;
			},
		) => {
			if (!p.imageHash && !p.nodeId) {
				return jsonResponse(
					failure("INVALID_PARAMS", "imageHash or nodeId is required."),
					true,
				);
			}
			const mode = p.output ?? "file";
			const inlineKB = Math.min(
				p.maxKB ?? IMAGE_INLINE_DEFAULT_KB,
				IMAGE_INLINE_MAX_KB,
			);
			// base64 is 4/3 of the bytes: the KB limit is on what enters the context
			const inlineMaxBytes = Math.floor((inlineKB * 1024 * 3) / 4);
			// file mode is capped too: a transfer over the 100 MiB WebSocket limit would drop the connection
			const pluginMaxBytes =
				mode === "inline"
					? Math.min(p.maxBytes ?? inlineMaxBytes, inlineMaxBytes)
					: Math.min(p.maxBytes ?? IMAGE_FILE_MAX_BYTES, IMAGE_FILE_MAX_BYTES);
			return runRead(
				"figma_get_image_bytes",
				"getImageBytes",
				p,
				{
					imageHash: p.imageHash,
					nodeId: p.nodeId,
					paintIndex: p.paintIndex,
					paintSource: p.paintSource,
					maxBytes: pluginMaxBytes,
				},
				(data, ctx) => {
					const base64 = data.base64;
					if (typeof base64 !== "string" || base64.length === 0) {
						return jsonResponse(
							ctx.decorate(
								failure(
									"BAD_REPLY",
									"Plugin reported success but sent no image bytes.",
									{ imageHash: data.imageHash },
								),
							),
							true,
						);
					}
					const bytes = Buffer.from(base64, "base64");
					if (bytes.length === 0) {
						return jsonResponse(
							ctx.decorate(
								failure("BAD_REPLY", "Image bytes decoded to zero length."),
							),
							true,
						);
					}
					if (
						typeof data.sizeBytes === "number" &&
						data.sizeBytes !== bytes.length
					) {
						return jsonResponse(
							ctx.decorate(
								failure(
									"BAD_REPLY",
									`Image transfer is inconsistent: plugin said ${data.sizeBytes} bytes, decoded ${bytes.length}. Not returned.`,
									{ sizeBytes: data.sizeBytes, decodedBytes: bytes.length },
								),
							),
							true,
						);
					}
					const { base64: _b, encoding: _e, success: _s, ...meta } = data;
					const base = { ...meta, sizeBytes: bytes.length };
					if (mode === "inline") {
						if (bytes.length > inlineMaxBytes) {
							return jsonResponse(
								ctx.decorate(
									failure(
										"TOO_LARGE",
										`Image is ${bytes.length} bytes, over the inline limit of ${inlineKB} KB base64. Not returned inline.`,
										{
											...base,
											tooLarge: true,
											maxKB: inlineKB,
											hint: "output:'file' (varsayılan) ile dosyaya yaz ya da maxKB'ı artır (en çok 250).",
										},
									),
								),
								true,
							);
						}
						return deps.toolResult(
							ctx.decorate({
								success: true,
								output: "inline",
								...base,
								base64,
								encoding: "base64",
							}),
							"figma_get_image_bytes",
							{ skipGuard: true },
						);
					}
					let filePath: string;
					try {
						filePath = writeDataBytes(
							bytes,
							extForMime(data.mime),
							"figma_get_image_bytes",
							deps.dataDir,
							(p.nodeId ?? p.imageHash ?? "").slice(0, 24),
						).filePath;
					} catch (err) {
						return jsonResponse(
							ctx.decorate(
								failure(
									"FILE_WRITE",
									`Image bytes could not be written: ${err instanceof Error ? err.message : String(err)}`,
									{
										...base,
										hint: "output:'inline' ile küçük görselleri base64 al.",
									},
								),
							),
							true,
						);
					}
					return deps.toolResult(
						ctx.decorate({
							success: true,
							output: "file",
							filePath,
							...base,
						}),
						"figma_get_image_bytes",
						{ skipGuard: true },
					);
				},
				mode === "inline"
					? {
							maxKB: inlineKB,
							hint: "output:'file' (varsayılan) ile dosyaya yaz ya da maxKB'ı artır (en çok 250).",
						}
					: {
							hint: "Görsel aktarım sınırını aştı. maxBytes'ı artırma (en çok 60 MB); figma_rest_api ile GET /v1/files/<fileKey>/images (imageRef -> URL) ya da figma_export_nodes ile daha küçük bir render al.",
						},
			);
		},
	);

	// ---- figma_get_selection ----
	server.registerTool(
		"figma_get_selection",
		{
			description:
				"What the designer has selected right now: id, name, type, size and path of each selected node, plus the current page, the viewport and the page list. Use when the user says 'this', 'the selected frame'. An empty selection returns selection:[] and count:0.",
			inputSchema: {
				maxItems: z.number().int().min(1).max(1000).optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & { maxItems?: number; output?: DataOutput; maxKB?: number },
		) =>
			runRead(
				"figma_get_selection",
				"getSelection",
				p,
				{ maxItems: p.maxItems },
				(data, ctx) => guarded("figma_get_selection", data, ctx, p),
			),
	);

	// ---- figma_get_annotations ----
	server.registerTool(
		"figma_get_annotations",
		{
			description:
				"Designer annotations (label, properties, category) on a node; deep:true also scans its descendants (only annotated ones are listed). Use for handoff notes and spec comments. Capped scans say capped:true with maxNodes.",
			inputSchema: {
				nodeId: nodeIdSchema,
				deep: z.boolean().optional(),
				maxNodes: z.number().int().min(1).max(50000).optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				nodeId: string;
				deep?: boolean;
				maxNodes?: number;
				output?: DataOutput;
				maxKB?: number;
			},
		) =>
			runRead(
				"figma_get_annotations",
				"getAnnotations",
				p,
				{ nodeId: p.nodeId, deep: p.deep, maxNodes: p.maxNodes },
				(data, ctx) => guarded("figma_get_annotations", data, ctx, p),
			),
	);

	// ---- figma_get_dev_resources ----
	server.registerTool(
		"figma_get_dev_resources",
		{
			description:
				"Dev Mode resources (links to code, tickets, docs) attached to a node, optionally with its children. Use to find where a component is implemented.",
			inputSchema: {
				nodeId: nodeIdSchema,
				includeChildren: z.boolean().optional(),
				maxItems: z.number().int().min(1).max(20000).optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				nodeId: string;
				includeChildren?: boolean;
				maxItems?: number;
				output?: DataOutput;
				maxKB?: number;
			},
		) =>
			runRead(
				"figma_get_dev_resources",
				"getDevResources",
				p,
				{
					nodeId: p.nodeId,
					includeChildren: p.includeChildren,
					maxItems: p.maxItems,
				},
				(data, ctx) => guarded("figma_get_dev_resources", data, ctx, p),
			),
	);

	// ---- figma_get_measurements ----
	server.registerTool(
		"figma_get_measurements",
		{
			description:
				"Measurements (spacing callouts between two nodes) drawn on a page: start/end node and side, offset, free text. Defaults to the current page; pass pageId for another one.",
			inputSchema: {
				pageId: z
					.string()
					.min(1)
					.optional()
					.describe("Page node id; default current page."),
				maxItems: z.number().int().min(1).max(20000).optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				pageId?: string;
				maxItems?: number;
				output?: DataOutput;
				maxKB?: number;
			},
		) =>
			runRead(
				"figma_get_measurements",
				"getMeasurements",
				p,
				{ pageId: p.pageId, maxItems: p.maxItems },
				(data, ctx) => guarded("figma_get_measurements", data, ctx, p),
			),
	);

	// ---- figma_get_text_segments ----
	server.registerTool(
		"figma_get_text_segments",
		{
			description:
				"Styled runs of a TEXT node: per run characters, start/end, font, size, weight, fills, text style, hyperlink, list options, bound variables... Use when a text mixes styles (get_design_context shows one style). Pass fields to limit; unreadable fields are named in fieldsUnavailable.",
			inputSchema: {
				nodeId: nodeIdSchema,
				fields: z
					.array(z.string())
					.optional()
					.describe("Segment fields to read (default: all the editor knows)."),
				start: z.number().int().min(0).optional(),
				end: z.number().int().min(0).optional(),
				maxSegments: z.number().int().min(1).max(50000).optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				nodeId: string;
				fields?: string[];
				start?: number;
				end?: number;
				maxSegments?: number;
				output?: DataOutput;
				maxKB?: number;
			},
		) => {
			if (p.start !== undefined && p.end !== undefined && p.end < p.start) {
				return jsonResponse(
					failure(
						"INVALID_PARAMS",
						`end (${p.end}) must be >= start (${p.start}).`,
					),
					true,
				);
			}
			return runRead(
				"figma_get_text_segments",
				"getTextSegments",
				p,
				{
					nodeId: p.nodeId,
					fields: p.fields,
					start: p.start,
					end: p.end,
					maxSegments: p.maxSegments,
				},
				(data, ctx) => guarded("figma_get_text_segments", data, ctx, p),
			);
		},
	);

	// ---- figma_get_plugin_data ----
	server.registerTool(
		"figma_get_plugin_data",
		{
			description:
				"Plugin data stored on a node: this plugin's own keys and values, plus shared data of the namespaces you name (Figma cannot list namespaces). Other plugins' private data is not readable.",
			inputSchema: {
				nodeId: nodeIdSchema,
				keys: z
					.array(z.string())
					.optional()
					.describe("Only these keys (missing ones are listed)."),
				sharedNamespace: z
					.union([z.string(), z.array(z.string())])
					.optional()
					.describe("Shared-data namespace(s) to read."),
				maxKeys: z.number().int().min(1).max(5000).optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				nodeId: string;
				keys?: string[];
				sharedNamespace?: string | string[];
				maxKeys?: number;
				output?: DataOutput;
				maxKB?: number;
			},
		) =>
			runRead(
				"figma_get_plugin_data",
				"getPluginData",
				p,
				{
					nodeId: p.nodeId,
					keys: p.keys,
					sharedNamespace: p.sharedNamespace,
					maxKeys: p.maxKeys,
				},
				(data, ctx) => guarded("figma_get_plugin_data", data, ctx, p),
			),
	);

	// ---- figma_get_reactions ----
	server.registerTool(
		"figma_get_reactions",
		{
			description:
				"Full prototype reactions of a node or page (triggers, actions incl. conditionals and variable actions, transitions); deep:true for the whole subtree. Pass a page id as nodeId (or pageId) for a page; flow starting points come with pages. Prefer over figma_get_prototype_connections when exact action details matter.",
			inputSchema: {
				nodeId: z.string().min(1).optional().describe("Node or page id."),
				pageId: z
					.string()
					.min(1)
					.optional()
					.describe("Page id (used when nodeId is not given)."),
				deep: z.boolean().optional(),
				maxNodes: z.number().int().min(1).max(50000).optional(),
				includeFlowStartingPoints: z.boolean().optional(),
				...targetFileSchema,
				...OUTPUT_SCHEMA,
			},
			annotations: { readOnlyHint: true },
		},
		async (
			p: Target & {
				nodeId?: string;
				pageId?: string;
				deep?: boolean;
				maxNodes?: number;
				includeFlowStartingPoints?: boolean;
				output?: DataOutput;
				maxKB?: number;
			},
		) => {
			if (!p.nodeId && !p.pageId) {
				return jsonResponse(
					failure("INVALID_PARAMS", "nodeId (or pageId) is required."),
					true,
				);
			}
			return runRead(
				"figma_get_reactions",
				"getReactions",
				p,
				{
					nodeId: p.nodeId,
					pageId: p.pageId,
					deep: p.deep,
					maxNodes: p.maxNodes,
					includeFlowStartingPoints: p.includeFlowStartingPoints,
				},
				(data, ctx) => guarded("figma_get_reactions", data, ctx, p),
			);
		},
	);
}
