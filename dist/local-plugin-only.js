#!/usr/bin/env node
/**
 * F-MCP ATezer Bridge – Plugin-only MCP relay
 *
 * Minimal MCP server: NO Figma REST API, NO FIGMA_ACCESS_TOKEN, NO CDP.
 * All data comes from the F-MCP ATezer Bridge plugin via WebSocket (port 5454).
 * Claude connects to this process; plugin in Figma connects to the same process.
 *
 * Usage: node dist/local-plugin-only.js
 * Claude config: "args": ["/path/to/figma-mcp-bridge/dist/local-plugin-only.js"]
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getConfig } from "./core/config.js";
import { createChildLogger } from "./core/logger.js";
import { PluginBridgeServer } from "./core/plugin-bridge-server.js";
import { PluginBridgeConnector } from "./core/plugin-bridge-connector.js";
import { parseFigmaUrl } from "./core/figma-url.js";
import { truncateRestResponse, guardPluginPayload, } from "./core/response-guard.js";
import { normalizeTokenValue, rgbaToHex, } from "./core/color-utils.js";
import { looksMutating } from "./core/mutation-detect.js";
import { resolveFigmaRestUrl, isRetryableMethod } from "./core/rest-url.js";
import { analyzeCodeForWarnings, } from "./core/code-warnings.js";
import { discoveryCounter } from "./core/discovery-counter.js";
import { blockingTracker, extractBlockingNodeIds, } from "./core/blocking-tracker.js";
import { bootstrapInjector } from "./core/bootstrap-injector.js";
import { registerReadEverythingTools } from "./tools/read-everything.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveDevice, DEVICE_PRESETS } from "./core/device-presets.js";
import { closeAuditLog } from "./core/audit-log.js";
import { FMCP_VERSION } from "./core/version.js";
import { ResponseCache } from "./core/response-cache.js";
import { buildStatusReport } from "./core/status-report.js";
import { categorizeExecuteError, getErrorHint, guardExecuteEnvelope, resolveExecuteTimeout, runGeneratedCode, } from "./core/execute-helpers.js";
import { applyBindingErrors, buildCreateFrameCode, buildCreateRectangleCode, buildCreateTextCode, } from "./core/create-code.js";
import { buildEasingObject, buildExtraActionObject, buildTriggerObject, EXTRA_ACTIONS, } from "./core/prototype-schema.js";
import { BIND_PROPERTIES, buildBindVariableCode, buildEnumerateLibraryComponentsCode, buildImportStyleCode, buildScrollBehaviorCode, } from "./core/plugin-code.js";
import { makeCacheKey as buildCacheKey, attachRoutedTo, } from "./core/routing.js";
import { allModeNames, modeIdOf, runComponentSearch, exportFailureHint, mapExportResults, resolveAliasValue, buildLibraryVariablesCode, dataOutputDir, finalizePluginPayload, firstModeSlice, pickModeValue, scopeOf, summaryDecision, VARIABLES_NOT_LOADED_HINT, variablesLoaded, withCacheMeta, } from "./core/data-access.js";
import { buildStructureScript, buildOverridesScript, buildTokensScript, collectVariableIds, assembleContract, parseScriptResult, } from "./core/contract-extractor.js";
const logger = createChildLogger({ component: "plugin-only-mcp" });
/**
 * Legacy default flag — when set, restores pre-v1.8.0 default values for
 * read-only tools (depth=2, verbosity="standard", scale=2, format="PNG").
 * Allows downstream consumers to opt back into the heavier defaults
 * (kept as a long-lived escape hatch; enable with the env var below).
 *
 * Set: FMCP_LEGACY_DEFAULTS=1
 */
const LEGACY_DEFAULTS = process.env.FMCP_LEGACY_DEFAULTS === "1";
/** Resolve fileKey from figmaUrl (parse) or explicit fileKey. Returns undefined if neither yields a key. */
/**
 * v1.9.5: Screenshot dosya kayıt konumu.
 * ~/.fmcp/screenshots/ altında timestamp-nodeId.ext formatı.
 */
const SCREENSHOT_DIR = join(homedir(), ".fmcp", "screenshots");
function ensureScreenshotDir() {
    try {
        mkdirSync(SCREENSHOT_DIR, { recursive: true });
    }
    catch {
        /* ignore EEXIST */
    }
    return SCREENSHOT_DIR;
}
/**
 * v1.10.2: output:"file" JSON dosyaları, screenshot klasörünün kardeşi `data/` altına
 * (~/.fmcp/data/) yazılır. Klasörü data-access.writeDataFile oluşturur (0700).
 */
const DATA_DIR = dataOutputDir(SCREENSHOT_DIR);
/** v1.10.2: büyük veri döndüren okuma araçlarının ortak opsiyonel parametreleri. */
const DATA_OUTPUT_SCHEMA = {
    output: z
        .enum(["inline", "file"])
        .optional()
        .describe("inline (default): response guard applies (80 KB). file: the COMPLETE unguarded JSON is written to ~/.fmcp/data/ and only {filePath, sizeKB, summary} is returned. Retention: on each write, files in that folder older than 24 h are deleted and the folder is kept under 500 MB (oldest first); nothing outside it is touched."),
    maxKB: z
        .number()
        .min(1)
        .max(250)
        .optional()
        .describe("Inline response size limit in KB (default 80, max 250). Raise it to receive more in one response."),
};
/**
 * v1.9.5: Base64 image payload'u disk'e yaz, filePath döndür.
 * Base64 decode edilir, dosyaya binary olarak yazılır.
 */
function saveBase64ToFile(base64, format, nodeIdHint) {
    ensureScreenshotDir();
    const ts = Date.now();
    const safeNodeId = (nodeIdHint ?? "node").replace(/[^a-zA-Z0-9_-]/g, "_");
    const ext = format.toLowerCase() === "png" ? "png" : "jpg";
    const fileName = `${ts}-${safeNodeId}.${ext}`;
    const filePath = join(SCREENSHOT_DIR, fileName);
    const buffer = Buffer.from(base64, "base64");
    writeFileSync(filePath, buffer);
    return { filePath, fileSize: buffer.length };
}
/**
 * v1.9.5: Screenshot result'ı returnMode'a göre post-process.
 * - file: base64'u disk'e yaz, image.base64 yerine filePath döndür
 * - regions: regions[].image.base64'u tek tek disk'e yaz, regions[].filePath döndür
 * - summary: plugin zaten metadata döndürdü, dokunma
 * - base64: eski davranış, dokunma (ama _warning ekle)
 */
async function postProcessScreenshotResult(result, returnMode, format, nodeId) {
    if (!result || typeof result !== "object" || !result.success)
        return result;
    if (returnMode === "file") {
        // Plugin single-image response: { success, image: { base64, format, width, height } }
        if (result.image &&
            typeof result.image === "object" &&
            typeof result.image.base64 === "string") {
            try {
                const { filePath, fileSize } = saveBase64ToFile(result.image.base64, format, nodeId);
                const { base64, ...imageMetaRest } = result.image;
                return {
                    success: true,
                    filePath,
                    fileSize,
                    dimensions: {
                        width: result.image.width,
                        height: result.image.height,
                    },
                    format: result.image.format ?? format,
                    nodeId: nodeId ?? null,
                    imageMeta: imageMetaRest,
                    hint: "v1.9.5 file mode: Screenshot diske yazildi. Claude Desktop 'open <filePath>' ile acabilir. Base64 context'te YOK (~30K token tasarrufu). Onceki davranis icin returnMode: 'base64'.",
                };
            }
            catch (err) {
                return {
                    ...result,
                    _warning: `File save failed: ${err instanceof Error ? err.message : String(err)}. Falling back to base64 mode.`,
                };
            }
        }
    }
    if (returnMode === "regions" && Array.isArray(result.regions)) {
        const processedRegions = result.regions.map((region, idx) => {
            if (region.image && typeof region.image.base64 === "string") {
                try {
                    const regionNodeId = region.nodeId ?? `${nodeId}-region-${idx}`;
                    const { filePath, fileSize } = saveBase64ToFile(region.image.base64, format, regionNodeId);
                    const { base64, ...imageMetaRest } = region.image;
                    return {
                        name: region.name,
                        nodeId: region.nodeId,
                        filePath,
                        fileSize,
                        dimensions: {
                            width: region.image.width,
                            height: region.image.height,
                        },
                        imageMeta: imageMetaRest,
                    };
                }
                catch (err) {
                    return {
                        ...region,
                        _warning: `File save failed: ${err instanceof Error ? err.message : String(err)}`,
                    };
                }
            }
            return region;
        });
        return {
            ...result,
            regions: processedRegions,
            hint: "v1.9.5 regions mode: Her region ayri dosyada. Ilgili olanlari 'open <filePath>' ile ac. Tumune bakmana gerek yok. Base64 context'te YOK.",
        };
    }
    if (returnMode === "base64") {
        // Legacy — add warning
        return {
            ...result,
            _warning: "BASE64_MODE: Context'e ~30K token eklendi. Bir sonraki call'da 'file' veya 'regions' tercih et.",
        };
    }
    // summary mode — plugin already returned metadata-only, no post-processing needed
    return result;
}
function resolveFileKey(figmaUrl, explicitFileKey) {
    if (explicitFileKey && explicitFileKey.trim())
        return explicitFileKey.trim();
    if (figmaUrl) {
        const parsed = parseFigmaUrl(figmaUrl);
        if (parsed?.fileKey)
            return parsed.fileKey;
    }
    return undefined;
}
/** For figma_get_design_context: resolve fileKey and nodeId from figmaUrl or explicit params. */
function resolveDesignContextParams(params) {
    const fileKey = resolveFileKey(params.figmaUrl, params.fileKey);
    let nodeId = params.nodeId?.trim();
    if (!nodeId && params.figmaUrl) {
        const parsed = parseFigmaUrl(params.figmaUrl);
        if (parsed?.nodeId)
            nodeId = parsed.nodeId;
    }
    return { fileKey, nodeId: nodeId || undefined };
}
function normalizeForCompare(s) {
    s = s.toLowerCase().trim();
    if (s.startsWith("#"))
        return s.replace(/\s/g, "");
    return s.replace(/\s/g, "");
}
const PLUGIN_NOT_CONNECTED = "F-MCP ATezer Bridge plugin not connected. Open Figma → Plugins → Development → F-MCP ATezer Bridge, wait for 'ready'.";
// analyzeCodeForWarnings + CodeWarning type moved to ./core/code-warnings.ts (v1.8.1)
// Imported at the top of this file — this comment marks where the helper used to live.
/** Wrap a tool handler with try-catch to prevent unhandled rejections. */
function safeToolHandler(handler) {
    return async (params) => {
        try {
            return await handler(params);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({ success: false, error: msg }),
                    },
                ],
                isError: true,
            };
        }
    };
}
/** v1.10.0: shared routing params — every bridge tool can target a specific connected file. */
const TARGET_FILE_SCHEMA = {
    figmaUrl: z
        .string()
        .optional()
        .describe("Figma file URL; routes the call to that connected file."),
    fileKey: z
        .string()
        .optional()
        .describe("Target a specific connected file (required for writes when several files are connected)."),
};
/**
 * Resolve a connector for the target file.
 * v1.10.0: `mutating` calls without an explicit target fail when several files are
 * connected, instead of silently writing to the most recently connected one.
 */
function getConnector(bridge, fileKey, opts) {
    if (opts?.mutating && !fileKey) {
        const ambiguous = bridge.getAmbiguousTargetError();
        if (ambiguous)
            throw new Error(ambiguous);
    }
    if (!bridge.isConnected(fileKey)) {
        if (fileKey) {
            const connected = bridge.listConnectedFiles();
            const fileList = connected.length > 0
                ? ` Connected files: ${connected.map((f) => `${f.fileName || "?"} (${f.fileKey || "?"})`).join(", ")}`
                : "";
            throw new Error(`No plugin connected for fileKey "${fileKey}".${fileList} ` +
                "Open the target file in Figma and run the F-MCP ATezer Bridge plugin.");
        }
        throw new Error(PLUGIN_NOT_CONNECTED);
    }
    return new PluginBridgeConnector(bridge, fileKey);
}
export async function main() {
    const config = getConfig();
    const port = config.local?.pluginBridgePort ?? 5454;
    const auditLogPath = config.local?.auditLogPath;
    const bridge = new PluginBridgeServer(port, { auditLogPath });
    // The documented FIGMA_REST_TOKEN env var (see /setup-rest-token) was never read — seed it here
    const envRestToken = process.env.FIGMA_REST_TOKEN?.trim();
    if (envRestToken)
        bridge.setFigmaRestToken(envRestToken, "env:FIGMA_REST_TOKEN");
    bridge.start();
    const cache = new ResponseCache();
    /** Invalidate cache after any mutating operation. */
    function invalidateCache() {
        cache.invalidate();
    }
    // v1.10.2: any change in the connected client set (connect / ready / disconnect)
    // can change which file a target-less call is routed to → drop cached reads.
    bridge.onClientsChanged(() => cache.invalidate());
    /**
     * Cache key + routing info for a read. The key contains the file the request is
     * actually routed to (fileKey ?? clientId), not just the caller-supplied fileKey.
     */
    function routedCache(toolName, params, resolvedKey) {
        const routed = bridge.resolveRoutedClient(resolvedKey);
        const decorate = (payload) => attachRoutedTo(payload, {
            explicitTarget: !!resolvedKey,
            connectedFileKeys: bridge.listConnectedFiles().map((f) => f.fileKey),
            routed,
        });
        return { key: buildCacheKey(toolName, params, routed), decorate };
    }
    /**
     * Shared envelope wrapper for plugin tool results. Applies guardPluginPayload
     * unless skipGuard is true (payload already guarded, e.g. cache hits).
     * When debug=true the full _responseGuard marker is kept; otherwise a compact
     * _truncated marker is left so truncation is never silent.
     */
    function toolResult(data, toolName, opts) {
        let payload;
        if (data === undefined || data === null) {
            payload = { success: false, error: "No data from plugin" };
        }
        else if (opts?.skipGuard) {
            payload = data;
        }
        else {
            payload = finalizePluginPayload(data, toolName, {
                debug: opts?.debug,
                output: opts?.output,
                maxKB: opts?.maxKB,
                dataDir: DATA_DIR,
                hint: opts?.fileHint,
            });
            if (opts?.decorate)
                payload = opts.decorate(payload);
        }
        const text = typeof payload === "string" ? payload : JSON.stringify(payload);
        return { content: [{ type: "text", text }] };
    }
    /** Helper for error responses with consistent shape. */
    function errorResult(msg) {
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: false, error: msg }),
                },
            ],
            isError: true,
        };
    }
    const server = new McpServer({
        name: "F-MCP ATezer Bridge (Plugin-only)",
        version: FMCP_VERSION,
    });
    // ---- figma_list_connected_files (multi-client discovery) ----
    server.registerTool("figma_list_connected_files", {
        description: "List all currently connected Figma/FigJam plugin instances (Figma Desktop, FigJam browser, Figma browser). Returns fileKey, fileName, and connection time for each. Use when multiple windows or agents are active. Pass the returned fileKey (or a Figma/FigJam URL via figmaUrl) to other tools to target a specific file.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
    }, async () => {
        const files = bridge.listConnectedFiles();
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        success: true,
                        connectedFiles: files,
                        totalConnections: files.length,
                        message: files.length === 0
                            ? "No plugins connected. Open Figma and run the F-MCP ATezer Bridge plugin."
                            : `${files.length} plugin(s) connected. Use fileKey parameter in other tools to target a specific file.`,
                    }),
                },
            ],
        };
    });
    // ---- figma_get_file_data_plugin (no REST, no token) ----
    // v1.8.0: Defaults already conservative (depth=1, verbosity="summary"). Cached + truncated.
    server.registerTool("figma_get_file_data", {
        description: "Get file structure and document tree from the open Figma file. No REST API or token. Use fileKey or figmaUrl to target a specific file when multiple plugins are connected. Defaults to depth=1, verbosity='summary'. Cached 60s (fresh:true skips; hits carry _cache). Large: output:'file' or maxKB (<=250).",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL; fileKey is extracted from the link for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file. Use figma_list_connected_files to see available files."),
            depth: z.number().min(0).max(3).optional().default(1),
            verbosity: z
                .enum(["summary", "standard", "full"])
                .optional()
                .default("summary"),
            includeLayout: z.boolean().optional(),
            includeVisual: z.boolean().optional(),
            includeTypography: z.boolean().optional(),
            includeCodeReady: z.boolean().optional(),
            outputHint: z.enum(["react", "tailwind"]).optional(),
            debug: z
                .boolean()
                .optional()
                .describe("Bypass cache and include _responseGuard fields."),
            fresh: z
                .boolean()
                .optional()
                .describe("Skip the 60s cache and read from Figma now (use after manual edits). Cached responses carry _cache:{hit,ageMs}."),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, async ({ figmaUrl, fileKey, depth, verbosity, includeLayout, includeVisual, includeTypography, includeCodeReady, outputHint, debug, fresh, output, maxKB, }) => {
        try {
            const resolvedKey = resolveFileKey(figmaUrl, fileKey);
            if (figmaUrl && !resolvedKey) {
                return errorResult("Invalid Figma/FigJam URL: could not extract file key.");
            }
            const conn = getConnector(bridge, resolvedKey);
            const opts = includeLayout !== undefined ||
                includeVisual !== undefined ||
                includeTypography !== undefined ||
                includeCodeReady !== undefined ||
                outputHint !== undefined
                ? {
                    includeLayout,
                    includeVisual,
                    includeTypography,
                    includeCodeReady,
                    outputHint,
                }
                : undefined;
            // Cache stores the GUARDED payload so cache hits stay size-safe (v1.9.16)
            const { key: cacheK, decorate } = routedCache("figma_get_file_data", { resolvedKey, depth, verbosity, opts }, resolvedKey);
            // v1.10.2: output/maxKB change the payload → never served from / stored in the 60s cache
            const customOutput = output !== undefined || maxKB !== undefined;
            const hit = debug || fresh || customOutput
                ? null
                : cache.getWithAge(cacheK, 60_000);
            if (hit)
                return toolResult(withCacheMeta(decorate(hit.data), hit.ageMs), "figma_get_file_data", { skipGuard: true });
            const data = await conn.getDocumentStructure(depth, verbosity, opts);
            if (data === undefined || data === null)
                return toolResult(data, "figma_get_file_data");
            if (customOutput)
                return toolResult(data, "figma_get_file_data", {
                    debug,
                    output,
                    maxKB,
                    decorate,
                    fileHint: resolvedKey,
                });
            const guarded = guardPluginPayload(data, "figma_get_file_data", debug);
            if (!debug)
                cache.set(cacheK, guarded);
            return toolResult(decorate(guarded), "figma_get_file_data", {
                skipGuard: true,
            });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({ success: false, error: msg }),
                    },
                ],
                isError: true,
            };
        }
    });
    // ---- figma_get_design_context (get_design_context tarzı, token tasarruflu, Figma token yok) ----
    // v1.8.0: Context-safe defaults — depth=1, verbosity="summary"
    // Override with FMCP_LEGACY_DEFAULTS=1 env var or pass explicit params.
    server.registerTool("figma_get_design_context", {
        description: "Design context for a node or whole file: structure + text, layout/visual/typography. Defaults to depth=1, verbosity='summary' for context safety. Pass depth/verbosity explicitly for deeper data. Cached 60s per session (fresh:true skips; cached replies carry _cache). Large result: output:'file' or maxKB (<=250); pruned children keep their ids in _childrenTruncated.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL; fileKey and optional node-id are extracted for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string().optional(),
            depth: z
                .number()
                .min(0)
                .max(3)
                .optional()
                .default(LEGACY_DEFAULTS ? 2 : 1),
            verbosity: z
                .enum(["summary", "standard", "full"])
                .optional()
                .default(LEGACY_DEFAULTS ? "standard" : "summary"),
            excludeScreenshot: z
                .boolean()
                .optional()
                .describe("Reserved for future use; plugin currently does not embed screenshots in design_context."),
            includeLayout: z.boolean().optional(),
            includeVisual: z.boolean().optional(),
            includeTypography: z.boolean().optional(),
            includeCodeReady: z.boolean().optional(),
            outputHint: z.enum(["react", "tailwind"]).optional(),
            debug: z
                .boolean()
                .optional()
                .describe("Bypass cache and include _responseGuard/_metrics fields."),
            fresh: z
                .boolean()
                .optional()
                .describe("Skip the 60s cache and read from Figma now (use after manual edits). Cached responses carry _cache:{hit,ageMs}."),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, async ({ figmaUrl, fileKey, nodeId, depth, verbosity, excludeScreenshot, includeLayout, includeVisual, includeTypography, includeCodeReady, outputHint, debug, fresh, output, maxKB, }) => {
        try {
            const { fileKey: resolvedKey, nodeId: resolvedNodeId } = resolveDesignContextParams({ figmaUrl, fileKey, nodeId });
            if (figmaUrl && !resolvedKey) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "Invalid Figma/FigJam URL: could not extract file key.",
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            const conn = getConnector(bridge, resolvedKey);
            const opts = excludeScreenshot !== undefined ||
                includeLayout !== undefined ||
                includeVisual !== undefined ||
                includeTypography !== undefined ||
                includeCodeReady !== undefined ||
                outputHint !== undefined
                ? {
                    excludeScreenshot,
                    includeLayout,
                    includeVisual,
                    includeTypography,
                    includeCodeReady,
                    outputHint,
                }
                : undefined;
            const effectiveNodeId = resolvedNodeId ?? nodeId?.trim();
            // Cache lookup (60s TTL) — bypassed when debug=true
            const { key: cacheK, decorate } = routedCache("figma_get_design_context", { resolvedKey, effectiveNodeId, depth, verbosity, opts }, resolvedKey);
            const customOutput = output !== undefined || maxKB !== undefined;
            const hit = debug || fresh || customOutput
                ? null
                : cache.getWithAge(cacheK, 60_000);
            if (hit)
                return toolResult(withCacheMeta(decorate(hit.data), hit.ageMs), "figma_get_design_context", { skipGuard: true });
            const data = effectiveNodeId
                ? await conn.getNodeContext(effectiveNodeId, depth, verbosity, opts)
                : await conn.getDocumentStructure(depth, verbosity, opts);
            if (data === undefined || data === null)
                return toolResult(data, "figma_get_design_context");
            if (customOutput)
                return toolResult(data, "figma_get_design_context", {
                    debug,
                    output,
                    maxKB,
                    decorate,
                    fileHint: effectiveNodeId
                        ? `${resolvedKey ?? "file"}-${effectiveNodeId}`
                        : resolvedKey,
                });
            const guarded = guardPluginPayload(data, "figma_get_design_context", debug);
            if (!debug)
                cache.set(cacheK, guarded);
            return toolResult(decorate(guarded), "figma_get_design_context", {
                skipGuard: true,
            });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({ success: false, error: msg }),
                    },
                ],
                isError: true,
            };
        }
    });
    // ---- figma_get_variables (plugin only, token-friendly default) ----
    server.registerTool("figma_get_variables", {
        description: "Get design tokens and variables from the open Figma file. No REST API or token. Use fileKey or figmaUrl to target a specific file when multiple plugins are connected.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            verbosity: z
                .enum(["inventory", "summary", "standard", "full"])
                .optional()
                .default("summary"),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, verbosity, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const raw = await conn.getVariablesFromPluginUI();
        if (!raw || !raw.variables) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "Variables not loaded",
                        }),
                    },
                ],
            };
        }
        const out = {
            success: true,
            source: "plugin",
            variables: raw.variables,
            variableCollections: raw.variableCollections || [],
        };
        if (verbosity === "inventory") {
            out.variables = raw.variables.map((v) => ({
                id: v.id,
                name: v.name,
            }));
            out.variableCollections = (raw.variableCollections || []).map((c) => ({ id: c.id, name: c.name }));
        }
        else if (verbosity === "summary") {
            // summary bağlam-güvenli olmalı: valuesByMode düşürülür (1000+ variable'lı
            // DS dosyalarında yanıt 285KB'a şişiyordu) ve liste 300 ile sınırlanır.
            const SUMMARY_CAP = 300;
            const slim = raw.variables.map((v) => ({
                id: v.id,
                name: v.name,
                resolvedType: v.resolvedType,
                variableCollectionId: v.variableCollectionId,
            }));
            out.variableCount = slim.length;
            out.variables = slim.slice(0, SUMMARY_CAP);
            if (slim.length > SUMMARY_CAP) {
                out._truncated = `${slim.length - SUMMARY_CAP} variable gösterilmedi — filtre için figma_get_library_variables(query) veya verbosity:'inventory'/'full' kullanın`;
            }
        }
        return {
            content: [{ type: "text", text: JSON.stringify(out) }],
        };
    }));
    // ---- figma_get_component ----
    server.registerTool("figma_get_component", {
        description: "Get component metadata by node ID from the open Figma file. No REST API. Use fileKey or figmaUrl to target a specific file.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string(),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.getComponentFromPluginUI(nodeId);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    // ---- figma_get_styles (plugin only) ----
    server.registerTool("figma_get_styles", {
        description: "Get local paint, text, and effect styles from the open Figma file. No REST API. Use fileKey or figmaUrl to target a specific file.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            verbosity: z.enum(["summary", "full"]).optional().default("summary"),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, verbosity, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const data = await conn.getLocalStyles(verbosity);
        return {
            content: [
                { type: "text", text: JSON.stringify(data || {}) },
            ],
        };
    }));
    // ---- figma_execute ----
    server.registerTool("figma_execute", {
        description: "Run JavaScript in the Figma plugin context. Full Plugin API available. Use fileKey or figmaUrl to target a specific file. " +
            "v1.8.1+: Static analysis detects design-system discipline violations (hardcoded colors, missing token bindings, no-instance usage, hardcoded typography). " +
            "SEVERE warnings are promoted to the top of the response as _designSystemViolations — Claude must read and self-correct. " +
            "Also detects gotchas: FILL/ABSOLUTE before appendChild, sync API usage, missing loadFontAsync, sync currentPage assignment. " +
            "For component instances: use setProperties({...}), NOT findAll(TEXT). " +
            "v1.9.6+: Post-execute scan — eğer kod `return { createdNodeIds: [...] }` veya `nodeIds`/`ids`/`frameId`/`rootId`/`nodeId` döndürürse " +
            "plugin oluşturulan node'ları otomatik tarar, unbound fill/padding/radius/text-style varsa response'a `_POST_EXECUTE_SCAN_BLOCKING: true` ve " +
            "`_postExecuteViolations` alanı ekler. Bu flag varsa execute geçersiz sayılır — kodu düzelt (setBoundVariable/setTextStyleIdAsync ekle) ve tekrar çalıştır.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            code: z.string(),
            timeout: z
                .number()
                .optional()
                .describe("ms. Default 15000; 30000 when the code mutates the document or imports from a library. Accepted range 3000-30000 (values outside are clamped and the clamp is reported in _metrics.timeoutRequested)."),
            ...DATA_OUTPUT_SCHEMA,
            output: z
                .enum(["inline", "file"])
                .optional()
                .describe("inline (default): the full result is returned, no size cut. file: the COMPLETE JSON is written to ~/.fmcp/data/ and only {filePath, sizeKB, summary} is returned (files older than 24 h are deleted on later writes; folder capped at 500 MB)."),
            maxKB: z
                .number()
                .positive()
                .optional()
                .describe("Optional. By default the result is returned in full at any size (no server-side cut). Pass maxKB only to CUT the result to that many KB; it never returns more. For the complete result of a large read use output:'file'."),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, code, timeout, output, maxKB, }) => {
        if (code.length > 50000) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            errorCategory: "VALIDATION",
                            error: "Code too long (max 50,000 characters). Break into smaller pieces.",
                        }),
                    },
                ],
                isError: true,
            };
        }
        const timeoutInfo = resolveExecuteTimeout(code, timeout);
        const clampedTimeout = timeoutInfo.timeoutMs;
        // v1.10.2: clamping is reported, not silent
        const timeoutMetrics = {
            timeoutMs: clampedTimeout,
            ...(timeoutInfo.clamped && {
                timeoutRequested: timeoutInfo.requested,
                timeoutClamped: true,
            }),
        };
        invalidateCache();
        // v1.9.7 Katman 3: BLOCKING suppression prevention — check before executing
        const suppression = blockingTracker.checkSuppression(code);
        if (suppression.error) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: suppression.error,
                            errorCategory: "BLOCKING_SUPPRESSION",
                            _BLOCKING_SUPPRESSION_DETECTED: true,
                            matchedNodeIds: suppression.matchedNodeIds,
                            hint: "Kok nedeni cozdukten sonra tekrar dene. Veya kullanici onayi ile kod basina '// FORCE_OVERRIDE' comment ekle.",
                        }),
                    },
                ],
                isError: true,
            };
        }
        // v1.9.5: Discovery budget tracking — code pattern analysis (read-only vs mutation)
        const budget = discoveryCounter.track("figma_execute", code);
        // v1.8.1: Structured warnings with SEVERE vs ADVISORY severity
        const codeWarnings = analyzeCodeForWarnings(code);
        const severeWarnings = codeWarnings.filter((w) => w.severity === "SEVERE");
        const advisoryWarnings = codeWarnings.filter((w) => w.severity === "ADVISORY");
        // SEVERE warnings go to a prominent field that Claude cannot ignore.
        // v1.9.4: action text elevated to BLOCKING — Claude must retry, cannot proceed.
        const dsViolations = severeWarnings.length > 0
            ? {
                _DESIGN_SYSTEM_VIOLATIONS_BLOCKING: true, // v1.9.4: top-level flag Claude Desktop cannot scroll past
                _designSystemViolations: {
                    count: severeWarnings.length,
                    severity: "BLOCKING",
                    message: "❌ DESIGN SYSTEM DISIPLIN IHLALI — BLOCKING. Bu kod KABUL EDILMEZ. Execute sonucu gecersizdir.",
                    violations: severeWarnings.map((w) => ({
                        category: w.category,
                        message: w.message,
                    })),
                    action: "❌ BLOCKING: Bu kodu simdi duzelt ve tekrar calistir. Skip edemezsin. Her SOLID fill icin setBoundVariableForPaint zorunlu; her padding/itemSpacing/cornerRadius icin setBoundVariable zorunlu; her TEXT icin setTextStyleIdAsync zorunlu. Detay: figma-canvas-ops SKILL Kural 10, fmcp-screen-recipes SKILL Adim 9.",
                    retry_required: true,
                },
            }
            : {};
        // v1.9.5: Discovery budget warnings merge with advisory warnings
        const combinedWarnings = [
            ...advisoryWarnings.map((w) => w.message),
            ...(budget.warnings ?? []),
            ...(timeoutInfo.clamped
                ? [
                    `timeout ${timeoutInfo.requested}ms istendi; izin verilen aralık 3000-30000ms, ${clampedTimeout}ms kullanıldı.`,
                ]
                : []),
        ];
        const warningsField = combinedWarnings.length > 0 ? { _warnings: combinedWarnings } : {};
        const budgetBlockingField = budget._DISCOVERY_BUDGET_EXCEEDED_BLOCKING
            ? { _DISCOVERY_BUDGET_EXCEEDED_BLOCKING: true }
            : {};
        const startTime = Date.now();
        try {
            // v1.10.0: writes need an explicit target when several files are connected
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: looksMutating(code),
            });
            const result = await conn.executeCodeViaUI(code, clampedTimeout);
            const durationMs = Date.now() - startTime;
            // Plugin may return { success: false, error: "..." } without throwing
            if (typeof result === "object" &&
                result !== null &&
                result.success === false) {
                const pluginError = String(result.error ||
                    "Unknown plugin error");
                let category = "RUNTIME";
                let hint = "Hata mesajini kontrol et.";
                try {
                    category = categorizeExecuteError(pluginError, durationMs, clampedTimeout);
                    hint = getErrorHint(category);
                }
                catch {
                    /* safe fallback */
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                ...budgetBlockingField, // v1.9.5: discovery BLOCKING flag at top
                                ...dsViolations, // v1.8.1: SEVERE warnings FIRST, before anything else
                                ...result,
                                errorCategory: category,
                                ...(category === "TIMEOUT" && { mayStillBeRunning: true }),
                                _metrics: { durationMs, ...timeoutMetrics },
                                hint,
                                ...warningsField,
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            // v1.9.6: Post-execute scan result → BLOCKING signal injection
            const postScan = typeof result === "object" && result !== null
                ? result._postExecuteScan
                : undefined;
            // v1.9.16: the scan result now actually reaches the server (UI used to drop it).
            // Default "warn" mode reports violations without blocking follow-up executes;
            // FMCP_POST_SCAN_MODE=block restores the v1.9.6 BLOCKING + suppression behaviour.
            const postScanBlockMode = process.env.FMCP_POST_SCAN_MODE === "block";
            const postScanBlocking = {};
            if (postScan &&
                typeof postScan.violationCount === "number" &&
                postScan.violationCount > 0) {
                const violations = {
                    violations: (postScan.violations ?? []).slice(0, 50),
                    ...((postScan.violations?.length ?? 0) > 50
                        ? { violationsOmitted: (postScan.violations?.length ?? 0) - 50 }
                        : {}),
                };
                if (postScanBlockMode) {
                    postScanBlocking._POST_EXECUTE_SCAN_BLOCKING = true;
                    postScanBlocking._postExecuteViolations = {
                        count: postScan.violationCount,
                        totalChecked: postScan.totalChecked ?? 0,
                        severity: "BLOCKING",
                        message: "❌ v1.9.6 POST-EXECUTE SCAN: Olusturulan node'larda " +
                            postScan.violationCount +
                            " unbound tespit edildi. Kodu duzelt — her unbound icin setBoundVariable veya setTextStyleIdAsync cagrisi ekle.",
                        ...violations,
                        action: "❌ BLOCKING: Execute sonucu KABUL EDILMEZ. Listelenen nodeId'lerdeki unbound node'lari bagla ve kodu tekrar calistir. Skip edemezsin.",
                        retry_required: true,
                    };
                }
                else {
                    postScanBlocking._POST_EXECUTE_SCAN_WARNING = true;
                    postScanBlocking._postExecuteViolations = {
                        count: postScan.violationCount,
                        totalChecked: postScan.totalChecked ?? 0,
                        severity: "WARNING",
                        message: "⚠️ POST-EXECUTE SCAN: Olusturulan node'larda " +
                            postScan.violationCount +
                            " token'a bagli olmayan deger var. DS kullaniliyorsa setBoundVariable / setTextStyleIdAsync ile bagla.",
                        ...violations,
                    };
                }
            }
            // v1.9.7: Record blocking state for suppression tracker (any BLOCKING flag)
            const hadBlocking = (postScanBlockMode && Object.keys(postScanBlocking).length > 0) ||
                severeWarnings.length > 0;
            if (hadBlocking) {
                const extracted = extractBlockingNodeIds({
                    _postExecuteScan: postScanBlockMode
                        ? result
                            ?._postExecuteScan
                        : undefined,
                    _postExecuteViolations: postScanBlockMode
                        ? postScanBlocking._postExecuteViolations
                        : undefined,
                    _designSystemViolations: dsViolations._designSystemViolations,
                });
                if (extracted.nodeIds.length > 0) {
                    blockingTracker.recordBlocking(extracted.nodeIds, extracted.categories);
                }
            }
            // v1.9.7: _nextStep hint injection
            const nextStep = bootstrapInjector.injectNextStep("figma_execute", {
                ...result,
                ...postScanBlocking,
                ...budgetBlockingField,
                ...dsViolations,
            });
            let enriched;
            try {
                enriched =
                    typeof result === "object" && result !== null
                        ? {
                            ...postScanBlocking, // v1.9.6: post-execute BLOCKING top
                            ...budgetBlockingField, // v1.9.5: discovery BLOCKING flag at top
                            ...dsViolations, // v1.8.1: SEVERE warnings at top level
                            ...result,
                            // warn mode: raw scan (with its "❌ fix it" hint) is summarized in _postExecuteViolations
                            ...(!postScanBlockMode && { _postExecuteScan: undefined }),
                            _metrics: { durationMs, ...timeoutMetrics },
                            ...warningsField,
                            ...(nextStep && { _nextStep: nextStep }),
                        }
                        : severeWarnings.length > 0 ||
                            advisoryWarnings.length > 0 ||
                            combinedWarnings.length > 0
                            ? {
                                ...budgetBlockingField,
                                ...dsViolations,
                                result,
                                ...warningsField,
                                ...(nextStep && { _nextStep: nextStep }),
                            }
                            : result;
            }
            catch {
                enriched = result;
            }
            // v1.10.2: results up to the host limit (1000 KB) are returned as before;
            // beyond it (or with maxKB) the flags stay on top and `_page` says how to get
            // the rest; output:"file" always returns the complete result via a file.
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(guardExecuteEnvelope(enriched, "figma_execute", {
                            maxKB,
                            output,
                            dataDir: DATA_DIR,
                            hint: fileKey,
                        })),
                    },
                ],
            };
        }
        catch (err) {
            const durationMs = Date.now() - startTime;
            const msg = err instanceof Error ? err.message : String(err);
            let category = "RUNTIME";
            let hint = "Hata mesajini kontrol et.";
            try {
                category = categorizeExecuteError(msg, durationMs, clampedTimeout);
                hint = getErrorHint(category);
            }
            catch {
                /* safe fallback */
            }
            logger.warn({ errorCategory: category, durationMs, timeout: clampedTimeout }, "figma_execute failed: %s", msg);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            errorCategory: category,
                            error: msg,
                            ...(category === "TIMEOUT" && { mayStillBeRunning: true }),
                            _metrics: { durationMs, ...timeoutMetrics },
                            hint,
                            ...warningsField,
                        }),
                    },
                ],
                isError: true,
            };
        }
    }));
    // ============================================================================
    // v1.8.1: HIGH-LEVEL "FAST AND CORRECT" TOOLS
    // ============================================================================
    //
    // These tools sit above figma_execute and provide one-call solutions for
    // common workflows. Claude should prefer these over hand-written execute
    // code when possible — they handle token binding, auto-layout preservation,
    // and DS instance preservation automatically.
    // ============================================================================
    // ---- figma_clone_screen_to_device ----
    // v1.8.2: NARROW USE CASE ONLY — device migration.
    // For alternatives/variations/new designs, use figma_execute with the
    // generate-figma-screen SKILL Step 5 "build from scratch" pattern.
    // Clone will copy benchmark's existing mistakes (hardcoded rectangles,
    // missing token bindings, non-responsive layouts).
    server.registerTool("figma_clone_screen_to_device", {
        description: "⚠️ NARROW USE CASE — Device migration ONLY. Clone a Figma screen to a target device " +
            "dimension, preserving library instances, bound variables, and auto-layout. " +
            "USE ONLY WHEN: same design system + same layout structure + only screen size changes. " +
            "DO NOT USE FOR: creating alternatives, variations, or new designs — these REQUIRE " +
            "building from scratch with figma_execute following the generate-figma-screen SKILL " +
            "Step 5 pattern (search_assets → instantiate_component → setBoundVariable → auto-layout FILL). " +
            "Clone copies benchmark's EXISTING mistakes (hardcoded rectangles, missing token bindings, " +
            "non-responsive layouts). Benchmark is INSPIRATION, not a copy source for variations. " +
            "If the user says 'alternatif', 'varyasyon', 'farklı', 'yeni', 'tasarla' — USE figma_execute + Step 5, NOT this tool. " +
            "Device presets: iPhone 17, iPhone 16 Pro Max, Android Compact, iPad Pro 11, Desktop, " +
            "and more. Custom: 'WxH' format.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            sourceNodeId: z
                .string()
                .describe("Node ID of the source screen to clone (e.g. '12:345')"),
            targetDevice: z
                .string()
                .describe("Device preset name (e.g. 'iPhone 17', 'Android Compact') or custom 'WxH' (e.g. '1200x800')"),
            newName: z
                .string()
                .optional()
                .describe("Name for the cloned screen (default: source name + device suffix)"),
            targetParentId: z
                .string()
                .optional()
                .describe("Parent node to place the clone under (default: current page)"),
            position: z
                .object({ x: z.number(), y: z.number() })
                .optional()
                .describe("Explicit position for the clone (default: auto-placed right of source)"),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, sourceNodeId, targetDevice, newName, targetParentId, position, }) => {
        // Resolve device name to concrete dimensions
        const resolved = resolveDevice(targetDevice);
        if (!resolved) {
            return errorResult(`Unknown device preset '${targetDevice}'. Supported presets: ${DEVICE_PRESETS.map((p) => p.name).join(", ")}. For custom, use 'WxH' format (e.g. '1200x800').`);
        }
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const result = await conn.cloneScreenToDevice({
            sourceNodeId,
            targetWidth: resolved.width,
            targetHeight: resolved.height,
            targetDeviceName: resolved.name,
            newName,
            targetParentId,
            position,
        });
        return toolResult(result, "figma_clone_screen_to_device");
    }));
    // ---- figma_validate_screen ----
    // Post-creation audit tool. Walks a node tree and scores its DS compliance
    // across 3 dimensions: instance coverage, token binding coverage, auto-layout
    // coverage. Returns pass/fail + actionable violations.
    server.registerTool("figma_validate_screen", {
        description: "Validate a screen against design-system discipline criteria. Returns a compliance score (0-100) " +
            "across 3 dimensions: instance coverage (library usage), token binding coverage (bound variables), " +
            "and auto-layout coverage. Use this AFTER creating a screen to verify DS compliance. " +
            "If score < minScore, Claude should delete the screen and rebuild it using DS components + token bindings. " +
            "v1.9.4: `breakdown` now always includes `coverage` (granular fills/paddings/radius/itemSpacing/textStyle bind ratios) + `overflow` (root auto-layout overflow). " +
            "For hardcoded samples + primitive fallback list, use figma_scan_ds_compliance instead. " +
            "Read-only — never mutates the file.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string().describe("Node ID of the screen to validate"),
            expectedDs: z
                .string()
                .optional()
                .describe("Expected DS library name (e.g. '❖ My-DS') for library match scoring"),
            minScore: z
                .number()
                .min(0)
                .max(100)
                .optional()
                .default(80)
                .describe("Minimum acceptable score (0-100). Below this, the screen is considered non-compliant."),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, expectedDs, minScore, output, maxKB, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.validateScreen({
            nodeId,
            expectedDs,
            minScore,
        });
        return toolResult(result, "figma_validate_screen", {
            output,
            maxKB,
            fileHint: fileKey,
        });
    }));
    // ---- figma_scan_ds_compliance (v1.9.4) ----
    // Full DS compliance audit — superset of figma_validate_screen with hardcoded samples,
    // primitive fallback list, and overflow detection. Call this as the FINAL GATE before
    // considering a screen complete. Threshold default is 85 (stricter than validate's 80)
    // because detailed mode flags granular binding gaps that brief mode smooths over.
    server.registerTool("figma_scan_ds_compliance", {
        description: "v1.9.4: FINAL GATE — Full DS compliance scan for a completed screen. " +
            "Returns the same score + breakdown as figma_validate_screen PLUS: " +
            "(1) `coverage` = granular bind percentages (fills/paddings/radius/itemSpacing/textStyle/textColor/strokes), " +
            "(2) `samples.hardcodedHex` = up to 8 nodes with hardcoded SOLID colors, " +
            "(3) `samples.hardcodedFontSize` = up to 8 text nodes with hardcoded fontSize (no textStyleId), " +
            "(4) `samples.primitiveFrames` = up to 8 frames that should have been DS component instances, " +
            "(5) `overflow` = root auto-layout overflow analysis (frameSize vs contentSize). " +
            "If `passed: false`, Claude MUST fix listed violations before presenting the screen as complete. " +
            "Threshold 85 default (stricter than validate_screen's 80) because this flags granular gaps. " +
            "Read-only — never mutates the file.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string().describe("Node ID of the completed screen to audit"),
            threshold: z
                .number()
                .min(0)
                .max(100)
                .optional()
                .default(85)
                .describe("Pass threshold (0-100). Default 85. Below this, screen is non-compliant and must be fixed."),
            expectedDs: z
                .string()
                .optional()
                .describe("Expected DS library name (e.g. '❖ My-DS')"),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, threshold, expectedDs, output, maxKB, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.scanDsCompliance({
            nodeId,
            threshold,
            expectedDs,
        });
        return toolResult(result, "figma_scan_ds_compliance", {
            output,
            maxKB,
            fileHint: fileKey,
        });
    }));
    // ---- figma_create_mini_ds (v1.9.7) ----
    // Boş Figma dosyasında tek tool ile minimal DS (Variable Collections + Text Styles + Components) kur.
    // Katman 2 implementasyonu. Kullanıcı "(b) Mini DS" seçtiğinde Claude bu tool'u çağırır.
    server.registerTool("figma_create_mini_ds", {
        description: "v1.9.7: Boş Figma dosyası için minimal Design System oluştur. " +
            "Tek tool çağrısı ile 12 color variable + 8 sizing variable (spacing + radius) + 3 text style + Button/Input/Card component'leri kurar. " +
            "Kullanıcı 'Blank File 4-option dialog'da (b) Mini DS seçerse çağır. " +
            "Parametreler opsiyonel: primaryColor (default '#1464FF'), fontFamily (default 'Inter'), name (default 'Mini DS'), includeComponents (default true). " +
            "Sonuç: { success, dsName, variableCollectionIds, textStyleIds, componentIds, summary } — sonrasında figma_execute ile ekran kurulabilir.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            primaryColor: z
                .string()
                .optional()
                .default("#1464FF")
                .describe("Primary brand color (hex). Default mavi."),
            fontFamily: z
                .string()
                .optional()
                .default("Inter")
                .describe("Font family for text styles. Default Inter."),
            name: z
                .string()
                .optional()
                .default("Mini DS")
                .describe("DS name prefix."),
            includeComponents: z
                .boolean()
                .optional()
                .default(true)
                .describe("Button/Input/Card component'lerini dahil et."),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, primaryColor, fontFamily, name, includeComponents, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        invalidateCache();
        const result = await conn.createMiniDs({
            primaryColor,
            fontFamily,
            name,
            includeComponents,
        });
        const nextStep = bootstrapInjector.injectNextStep("figma_create_mini_ds", result);
        const enriched = nextStep && typeof result === "object" && result !== null
            ? { ...result, _nextStep: nextStep }
            : result;
        return toolResult(enriched, "figma_create_mini_ds");
    }));
    // ---- figma_capture_screenshot (v1.9.5: method selection) ----
    // v1.8.0: Default JPG@1x (~80% smaller base64 vs PNG@2x).
    // v1.9.5: returnMode param — Claude bağlama göre file/summary/regions/base64 seçer.
    //         Default "file": screenshot ~/.fmcp/screenshots/ altına yazılır, filePath döner,
    //         base64 context'e girmez (30K → 0.3K token tasarrufu).
    server.registerTool("figma_capture_screenshot", {
        description: "v1.9.5: 4 returnMode ile screenshot. Default 'file' (dosyaya yazar, base64 context'te YOK). " +
            "'summary' screenshot çekmeden metadata özeti (planlama için), " +
            "'regions' büyük ekranları children/slices olarak parçalar, " +
            "'base64' eski davranış (opt-in, ~30K token maliyetli). " +
            "Context-aware fallback: >%80 context kullanımında base64/file → summary'ye otomatik düşer. " +
            "Karar ağacı: planlama→summary, teslimat→file, scroll'lu ekran→regions, son çare→base64.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string().optional(),
            format: z
                .enum(["PNG", "JPG"])
                .optional()
                .default(LEGACY_DEFAULTS ? "PNG" : "JPG"),
            scale: z
                .number()
                .optional()
                .default(LEGACY_DEFAULTS ? 2 : 1),
            jpegQuality: z
                .number()
                .min(30)
                .max(100)
                .optional()
                .default(70)
                .describe("JPEG quality 30-100. Ignored when format=PNG."),
            returnMode: z
                .enum(["file", "base64", "summary", "regions"])
                .optional()
                .default("file")
                .describe("v1.9.5 method: 'file' (default, disk + filePath), 'base64' (legacy, context'e dahil), " +
                "'summary' (metadata-only, screenshotsuz), 'regions' (parçalı — children veya slices)."),
            regionStrategy: z
                .enum(["children", "slices"])
                .optional()
                .default("children")
                .describe("returnMode='regions' için: 'children' = node'un top-level child'ları ayrı ayrı, 'slices' = dikey slice'lar."),
            maxRegions: z
                .number()
                .min(1)
                .max(20)
                .optional()
                .default(8)
                .describe("returnMode='regions' için: maks region sayısı."),
            sliceHeight: z
                .number()
                .min(200)
                .max(2000)
                .optional()
                .default(600)
                .describe("regionStrategy='slices' için slice yüksekliği (px)."),
            requestedSlices: z
                .array(z.number())
                .optional()
                .describe("regionStrategy='slices' için spesifik slice index'leri (örn: [0,2] → sadece 1. ve 3. slice)."),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, format, scale, jpegQuality, returnMode, regionStrategy, maxRegions, sliceHeight, requestedSlices, }) => {
        // v1.9.5: Track discovery budget
        const budget = discoveryCounter.track("figma_capture_screenshot");
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.captureScreenshot(nodeId ?? null, {
            format,
            scale,
            jpegQuality,
            returnMode,
            regionStrategy,
            maxRegions,
            sliceHeight,
            requestedSlices,
        });
        // v1.9.5 post-processing: base64 payload'ları file'a yaz (mode='file' veya 'regions')
        const processed = await postProcessScreenshotResult(result, returnMode, format, nodeId);
        // Budget warning injection
        const budgetFields = {};
        if (budget.warnings && budget.warnings.length > 0) {
            budgetFields._warnings = [
                ...(processed._warnings ?? []),
                ...budget.warnings,
            ];
        }
        if (budget._DISCOVERY_BUDGET_EXCEEDED_BLOCKING) {
            budgetFields._DISCOVERY_BUDGET_EXCEEDED_BLOCKING = true;
        }
        const enriched = typeof processed === "object" && processed !== null
            ? { ...processed, ...budgetFields }
            : processed;
        // skipGuard: true — base64 intact kalır (legacy mode için gerekli)
        return toolResult(enriched, "figma_capture_screenshot", {
            skipGuard: true,
        });
    }));
    // ---- figma_set_instance_properties ----
    server.registerTool("figma_set_instance_properties", {
        description: "Set component instance properties (TEXT, BOOLEAN, VARIANT, etc.). Use fileKey or figmaUrl to target a specific file.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string(),
            properties: z.record(z.string(), z.union([z.string(), z.boolean()])),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, properties, }) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const result = await conn.setInstanceProperties(nodeId, properties);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    // ---- Variable CRUD ----
    server.registerTool("figma_update_variable", {
        description: "Update a variable value in a mode. Get IDs from figma_get_variables.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            variableId: z.string(),
            modeId: z.string(),
            value: z.union([z.string(), z.number(), z.boolean()]),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.updateVariable(p.variableId, p.modeId, p.value);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_create_variable", {
        description: "Create a variable in a collection. Get collectionId from figma_get_variables.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            name: z.string(),
            collectionId: z.string(),
            resolvedType: z.enum([
                "COLOR",
                "FLOAT",
                "STRING",
                "BOOLEAN",
                "EASING",
                "TIMING",
            ]),
            options: z.record(z.string(), z.any()).optional(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.createVariable(p.name, p.collectionId, p.resolvedType, p.options);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_create_variable_collection", {
        description: "Create a variable collection.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            name: z.string(),
            options: z.record(z.string(), z.any()).optional(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.createVariableCollection(p.name, p.options);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_delete_variable", {
        description: "Delete a variable.",
        inputSchema: { ...TARGET_FILE_SCHEMA, variableId: z.string() },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), {
            mutating: true,
        });
        const result = await conn.deleteVariable(p.variableId);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_delete_variable_collection", {
        description: "Delete a variable collection.",
        inputSchema: { ...TARGET_FILE_SCHEMA, collectionId: z.string() },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), {
            mutating: true,
        });
        const result = await conn.deleteVariableCollection(p.collectionId);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_rename_variable", {
        description: "Rename a variable.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            variableId: z.string(),
            newName: z.string(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.renameVariable(p.variableId, p.newName);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_add_mode", {
        description: "Add a mode to a collection.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            collectionId: z.string(),
            modeName: z.string(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.addMode(p.collectionId, p.modeName);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_rename_mode", {
        description: "Rename a mode in a collection.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            collectionId: z.string(),
            modeId: z.string(),
            newName: z.string(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.renameMode(p.collectionId, p.modeId, p.newName);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    // ---- Design system summary (minimal tokens) ----
    server.registerTool("figma_get_design_system_summary", {
        description: "Get a compact overview: variable collection names and component counts. Minimal tokens. Use fileKey or figmaUrl to target a specific file. PRE-FLIGHT (v1.9.8+ MUTLAK): BEFORE calling, read .claude/design-systems/active-ds.md + ~/.claude/data/fcm-ds/active.md first. If DS identity is already known from state, DO NOT call this tool on an empty target file just to 'check DS existence' — use the cache.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            currentPageOnly: z.boolean().optional().default(true),
            limit: z.number().min(0).optional(),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, currentPageOnly, limit, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const [vars, components] = await Promise.all([
            conn.getVariablesFromPluginUI(),
            conn.getLocalComponents({ currentPageOnly, limit }),
        ]);
        const compData = components?.data;
        // v1.10.2: "not loaded" is an error, never an empty-but-successful summary
        if (!variablesLoaded(vars) || !compData) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: !variablesLoaded(vars)
                                ? "Variables not loaded"
                                : "No component data",
                            variablesLoaded: variablesLoaded(vars),
                            componentsLoaded: !!compData,
                            scope: scopeOf(currentPageOnly),
                            hint: !variablesLoaded(vars)
                                ? VARIABLES_NOT_LOADED_HINT
                                : "Bileşen verisi gelmedi; eklentinin bağlı olduğunu doğrulayıp tekrar deneyin.",
                        }),
                    },
                ],
                isError: true,
            };
        }
        const out = {
            success: true,
            source: "plugin",
            currentPageOnly: currentPageOnly,
            variableCollections: (vars?.variableCollections || []).map((c) => ({
                id: c.id,
                name: c.name,
                variableCount: c.variableIds?.length || 0,
            })),
            components: compData?.totalComponents ?? 0,
            componentSets: compData?.totalComponentSets ?? 0,
        };
        // v1.10.2: a zero count on the current page says nothing about the file —
        // count the whole file ourselves before a "blank file" verdict is allowed.
        let allPages = null;
        const emptyHere = out.components === 0 &&
            out.componentSets === 0 &&
            out.variableCollections.length === 0;
        if (currentPageOnly && emptyHere) {
            try {
                const all = (await conn.getLocalComponents({
                    currentPageOnly: false,
                    limit,
                }));
                if (all?.data)
                    allPages = {
                        components: all.data.totalComponents ?? 0,
                        componentSets: all.data.totalComponentSets ?? 0,
                    };
            }
            catch {
                allPages = null;
            }
        }
        const decision = summaryDecision(out, allPages);
        // v1.9.7: _nextStep hint — blank file detection drives Claude to 4-option dialog
        const nextStep = decision.decisionInput
            ? bootstrapInjector.injectNextStep("figma_get_design_system_summary", decision.decisionInput)
            : "scope_check_incomplete — call figma_get_design_system_summary with currentPageOnly:false before treating the file as blank";
        const extra = {
            scope: scopeOf(currentPageOnly),
            variablesLoaded: true,
        };
        if (compData.truncatedByLimit)
            extra.countsPartial = true;
        if (decision.otherPages) {
            extra.otherPages = decision.otherPages;
            extra.hint =
                "Bu sayfa boş ama dosyanın başka sayfalarında bileşen var; dosya boş değil. currentPageOnly:false ile tüm dosyayı sayın.";
        }
        const enriched = {
            ...out,
            ...extra,
            ...(nextStep ? { _nextStep: nextStep } : {}),
        };
        return {
            content: [{ type: "text", text: JSON.stringify(enriched) }],
        };
    }));
    // ---- figma_search_components ----
    server.registerTool("figma_search_components", {
        description: "Search local components by name. Returns nodeIds and names. No REST API. Use fileKey or figmaUrl to target a specific file.",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            query: z.string().optional(),
            currentPageOnly: z.boolean().optional().default(true),
            limit: z.number().min(0).optional(),
            offset: z
                .number()
                .min(0)
                .optional()
                .describe("Skip the first N matches (use next.offset from a truncated reply)."),
            fresh: z
                .boolean()
                .optional()
                .describe("currentPageOnly:false: skip the 60s cache of the whole-file component list."),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, query, currentPageOnly, limit, offset, fresh, }) => {
        const resolvedKey = resolveFileKey(figmaUrl, fileKey);
        const conn = getConnector(bridge, resolvedKey);
        // The whole-file list is stable until a mutation / client change (both clear the
        // cache), so pages after the first come from memory. The current page is not
        // cached: switching pages in Figma is not a mutation we see.
        const { key: scanKey } = routedCache("figma_search_components_scan", { resolvedKey }, resolvedKey);
        const scanCache = currentPageOnly
            ? undefined
            : {
                get: () => fresh
                    ? null
                    : (cache.get(scanKey, 60_000) ?? null),
                set: (v) => cache.set(scanKey, v),
            };
        // limit is a window over one stable server-side list, never a plugin scan limit
        // (see runComponentSearch): the plugin always scans the whole scope.
        const page = await runComponentSearch((o) => conn.getLocalComponents(o), { currentPageOnly, query, limit, offset }, scanCache);
        if (!page) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "No component data",
                            hint: "Bileşen verisi gelmedi; eklentinin bağlı olduğunu doğrulayıp tekrar deneyin.",
                        }),
                    },
                ],
                isError: true,
            };
        }
        return {
            content: [{ type: "text", text: JSON.stringify(page) }],
        };
    }));
    // ---- Node operations (short list) ----
    server.registerTool("figma_instantiate_component", {
        description: "Create a component instance. Use componentKey from figma_search_components, figma_search_assets, or REST API. " +
            "Supports library components (importComponentByKeyAsync) and local components (by nodeId). " +
            "After creation: use overrides with setProperties({...}) for component properties — do NOT use findAll(TEXT) to modify instance text.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            componentKey: z.string(),
            options: z
                .object({
                nodeId: z.string().optional(),
                position: z.object({ x: z.number(), y: z.number() }).optional(),
                parentId: z.string().optional(),
                overrides: z.record(z.string(), z.any()).optional(),
            })
                .optional(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.instantiateComponent(p.componentKey, p.options || {});
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_refresh_variables", {
        description: "Refresh variables from the file.",
        inputSchema: { ...TARGET_FILE_SCHEMA },
        annotations: { readOnlyHint: false, destructiveHint: false },
    }, safeToolHandler(async ({ figmaUrl, fileKey }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.refreshVariables();
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    // ---- Console (plugin buffer, no CDP) ----
    server.registerTool("figma_get_console_logs", {
        description: "Get plugin console logs (log/warn/error) from the F-MCP plugin buffer. No CDP. Limit default 50. Use fileKey or figmaUrl to target a specific file when multiple plugins are connected.",
        inputSchema: {
            limit: z.number().min(1).max(200).optional().default(50),
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ limit, figmaUrl, fileKey, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const data = await conn.getConsoleLogs(limit);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, ...data }),
                },
            ],
        };
    }));
    server.registerTool("figma_watch_console", {
        description: "Stream new plugin console logs until timeout. Polls the plugin buffer. Timeout default 30s.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            timeoutSeconds: z.number().min(1).max(120).optional().default(30),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, timeoutSeconds, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const deadline = Date.now() + timeoutSeconds * 1000;
        // Only stream logs newer than the call — don't replay the old buffer (v1.9.16)
        let lastSeenTime = Date.now();
        const stream = [];
        let pollIntervalMs = 1000;
        let consecutiveEmptyPolls = 0;
        while (Date.now() < deadline) {
            const { logs } = await conn.getConsoleLogs(200);
            let newCount = 0;
            for (const entry of logs) {
                if (entry.time > lastSeenTime) {
                    stream.push(entry);
                    newCount++;
                    if (entry.time > lastSeenTime)
                        lastSeenTime = entry.time;
                }
            }
            if (newCount > 0) {
                consecutiveEmptyPolls = 0;
                pollIntervalMs = 1000;
            }
            else {
                consecutiveEmptyPolls++;
                if (consecutiveEmptyPolls >= 10)
                    break;
                if (consecutiveEmptyPolls >= 3) {
                    pollIntervalMs = Math.min(pollIntervalMs * 2, 5000);
                }
            }
            await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        success: true,
                        stream,
                        count: stream.length,
                    }),
                },
            ],
        };
    }));
    server.registerTool("figma_clear_console", {
        description: "Clear the plugin console log buffer.",
        inputSchema: { ...TARGET_FILE_SCHEMA },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        await conn.clearConsole();
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, message: "Console cleared" }),
                },
            ],
        };
    }));
    // ---- set_description, get_component_image, get_component_for_development ----
    server.registerTool("figma_set_description", {
        description: "Set description on a component, component set, or style node. Supports markdown (descriptionMarkdown).",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeId: z.string(),
            description: z.string(),
            descriptionMarkdown: z.string().optional(),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.setNodeDescription(p.nodeId, p.description, p.descriptionMarkdown);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_get_component_image", {
        description: "Get screenshot of a node (component/frame). Returns base64 image. Defaults to JPG@1x q70 (v1.8.0 context-safe). Use fileKey or figmaUrl to target a specific file when multiple plugins are connected.",
        inputSchema: {
            nodeId: z.string(),
            scale: z
                .number()
                .min(0.5)
                .max(4)
                .optional()
                .default(LEGACY_DEFAULTS ? 2 : 1),
            format: z
                .enum(["PNG", "JPG"])
                .optional()
                .default(LEGACY_DEFAULTS ? "PNG" : "JPG"),
            jpegQuality: z.number().min(30).max(100).optional().default(70),
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ nodeId, scale, format, jpegQuality, figmaUrl, fileKey, output, maxKB, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.captureScreenshot(nodeId, {
            scale,
            format,
            jpegQuality,
        });
        return toolResult(result, "figma_get_component_image", {
            output,
            maxKB,
            fileHint: fileKey,
        });
    }));
    server.registerTool("figma_get_component_for_development", {
        description: "Get component metadata plus base64 screenshot in one call. For design-to-code workflows. Defaults to JPG@1x q70 (v1.8.0 context-safe).",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeId: z.string(),
            scale: z
                .number()
                .min(0.5)
                .max(4)
                .optional()
                .default(LEGACY_DEFAULTS ? 2 : 1),
            format: z
                .enum(["PNG", "JPG"])
                .optional()
                .default(LEGACY_DEFAULTS ? "PNG" : "JPG"),
            jpegQuality: z.number().min(30).max(100).optional().default(70),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, scale, format, jpegQuality, output, maxKB, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const [component, screenshot] = await Promise.all([
            conn.getComponentFromPluginUI(nodeId),
            conn.captureScreenshot(nodeId, { scale, format, jpegQuality }),
        ]);
        const comp = component?.component ?? component;
        const out = {
            success: true,
            component: comp,
            image: screenshot?.image ?? screenshot?.data,
        };
        return toolResult(out, "figma_get_component_for_development", {
            output,
            maxKB,
            fileHint: fileKey,
        });
    }));
    // ---- figma_extract_contract (v1.9.14) ----
    // Component Set → tam design contract JSON spec. 3 aşamalı okuma (structure /
    // variant overrides / token resolve) + sunucu tarafı birleştirme (props
    // normalizasyonu, WCAG kontrast, semantic part naming, orphan prop tespiti).
    server.registerTool("figma_extract_contract", {
        description: "Extract a complete design contract JSON spec from a COMPONENT_SET (or a COMPONENT/INSTANCE inside one). " +
            "Reads props (componentPropertyDefinitions with boolean-like variant + state normalization), anatomy " +
            "(default variant tree with token bindings mapped to CSS properties), variantOverrides (token diffs of " +
            "every variant value vs the default variant), resolvedTokens (per-mode values with alias chains), " +
            "baseSpecs (raw measurements) and a11y contrast pairs (WCAG AA/AAA per mode). " +
            "nodeId omitted → current Figma selection. DS-agnostic; no REST API. " +
            "Returns { success, contract, report } — contract status is 'draft', anchors.code needs manual verification. " +
            "Use for design-to-code handoff, DS documentation, or as the source of truth for component codegen.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z
                .string()
                .optional()
                .describe("COMPONENT_SET / COMPONENT / INSTANCE node ID. Omit to use the current selection."),
            importPathTemplate: z
                .string()
                .optional()
                .describe("anchors.code.importPath template; {Name} → PascalCase component name. Default '@ds/components/{Name}'."),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, importPathTemplate, output, maxKB, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        // Aşama 1 — structure (metadata + props + default variant ağacı)
        const structure = parseScriptResult(await conn.executeCodeViaUI(buildStructureScript(nodeId), 30000), "structure");
        if (!structure.ok) {
            const e = structure.error ?? "unknown";
            let hint = "Hata mesajını kontrol et.";
            if (e === "NO_SELECTION")
                hint =
                    "Figma'da bir Component Set (veya içindeki variant/instance) seç, ya da nodeId parametresi ver.";
            else if (e.startsWith("NOT_COMPONENT"))
                hint = `Seçili node uygun değil (${e.split(":")[1] ?? "?"}). COMPONENT_SET, COMPONENT veya INSTANCE seçilmeli.`;
            else if (e.startsWith("NODE_NOT_FOUND"))
                hint =
                    "nodeId bu dosyada bulunamadı. figma_get_file_data ile doğru id'yi bul.";
            return errorResult(`Contract extraction failed at structure stage: ${e}. ${hint}`);
        }
        // Aşama 2/3 hataları contract üretimini durdurmaz (kısmi çıktı > hiç çıktı)
        // ama SESSİZCE de yutulmaz — not düşülüp report.notes'a taşınır ki
        // kullanıcı eksik variantOverrides/resolvedTokens'ı tam çıktı sanmasın.
        const stageNotes = [];
        // Aşama 2 — variant overrides (yalnızca COMPONENT_SET için anlamlı)
        let overrides = { ok: true, overrides: {} };
        if (structure.kind === "COMPONENT_SET" && structure.set?.id) {
            overrides = parseScriptResult(await conn.executeCodeViaUI(buildOverridesScript(structure.set.id), 30000), "overrides");
            if (!overrides.ok) {
                stageNotes.push(`⚠ Overrides aşaması başarısız: ${overrides.error ?? "unknown"} — contract variantOverrides OLMADAN üretildi (kısmi çıktı).`);
                overrides = { ok: true, overrides: {} };
            }
        }
        // Aşama 3 — token çözümü (structure + overrides'ta geçen tüm variable'lar).
        // MAX_TOKEN_IDS=150: id listesi script string'ine gömülür ve her variable
        // mode×alias-chain başına ayrı async çağrı demektir — 150 üzeri hem 50K
        // kod limitini hem 30s plugin exec bütçesini zorlar; aşım rapora yazılır.
        const MAX_TOKEN_IDS = 150;
        const variableIds = collectVariableIds(structure, overrides);
        let tokens = { ok: true, tokens: {} };
        if (variableIds.length > 0) {
            tokens = parseScriptResult(await conn.executeCodeViaUI(buildTokensScript(variableIds.slice(0, MAX_TOKEN_IDS)), 30000), "tokens");
            if (!tokens.ok) {
                stageNotes.push(`⚠ Token çözümü aşaması başarısız: ${tokens.error ?? "unknown"} — resolvedTokens boş, token referansları {unresolved:...} kalabilir (kısmi çıktı).`);
                tokens = { ok: true, tokens: {} };
            }
        }
        const { contract, report } = assembleContract(structure, overrides, tokens, { importPathTemplate });
        report.notes.push(...stageNotes);
        if (variableIds.length > MAX_TOKEN_IDS) {
            report.notes.push(`Token çözümü ilk ${MAX_TOKEN_IDS} variable ile sınırlandı (toplam ${variableIds.length}).`);
        }
        return toolResult({ success: true, contract, report }, "figma_extract_contract", { output, maxKB, fileHint: fileKey });
    }));
    // ---- Batch variables & setup_design_tokens & arrange_component_set ----
    server.registerTool("figma_batch_create_variables", {
        description: "Create up to 100 variables in one call. Each item: collectionId, name, resolvedType (COLOR/FLOAT/STRING/BOOLEAN/EASING/TIMING), value, modeId. Returns created and failed lists.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            items: z
                .array(z.object({
                collectionId: z.string(),
                name: z.string(),
                resolvedType: z.enum([
                    "COLOR",
                    "FLOAT",
                    "STRING",
                    "BOOLEAN",
                    "EASING",
                    "TIMING",
                ]),
                value: z.unknown().optional(),
                modeId: z.string().optional(),
                valuesByMode: z.record(z.string(), z.unknown()).optional(),
            }))
                .max(100),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, items, }) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const result = await conn.batchCreateVariables(items);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, ...result }),
                },
            ],
        };
    }));
    server.registerTool("figma_batch_update_variables", {
        description: "Update up to 100 variables. Each item: variableId, modeId, value. Returns updated and failed lists.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            items: z
                .array(z.object({
                variableId: z.string(),
                modeId: z.string(),
                value: z.union([z.string(), z.number(), z.boolean()]),
            }))
                .max(100),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, items, }) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const result = await conn.batchUpdateVariables(items);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, ...result }),
                },
            ],
        };
    }));
    server.registerTool("figma_setup_design_tokens", {
        description: "Atomically create a variable collection + modes + variables. Rollback on any error. Params: collectionName, modes (array), tokens (array of { name, type?, value? or values? }).",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            collectionName: z.string(),
            modes: z.array(z.string()).min(1),
            tokens: z.array(z.object({
                name: z.string(),
                type: z
                    .enum(["COLOR", "FLOAT", "STRING", "BOOLEAN", "EASING", "TIMING"])
                    .optional(),
                value: z.unknown().optional(),
                values: z.record(z.string(), z.unknown()).optional(),
            })),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async (p) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(p.figmaUrl, p.fileKey), { mutating: true });
        const result = await conn.setupDesignTokens(p);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    server.registerTool("figma_arrange_component_set", {
        description: "Combine multiple component nodes into one Figma component set (combineAsVariants). Params: nodeIds (array of at least 2 component node IDs). Returns new component set nodeId.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeIds: z.array(z.string()).min(2),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeIds, }) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const result = await conn.arrangeComponentSet(nodeIds);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, ...result }),
                },
            ],
        };
    }));
    // ---- figma_check_design_parity (design–code gap analysis) ----
    server.registerTool("figma_check_design_parity", {
        description: 'Compare Figma design tokens (variables + styles) with code-side tokens. Critical for design-code gap analysis. Returns matching, inFigmaOnly, inCodeOnly, and divergent (same name, different value). Optional codeTokens: JSON string of expected tokens, e.g. {"primary": "#0066cc", "spacing.md": 16} or {"primary": {"value": "#0066cc"}}. Variables are compared in ONE mode (default: the default mode of each collection); aliases are followed to the concrete value (aliasChain lists the variables followed). The reply names comparedMode and otherModes — pass mode (name or id, e.g. "Dark") to compare another.',
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            codeTokens: z.string().optional(),
            mode: z
                .string()
                .optional()
                .describe("Variable mode to compare, by name (case-insensitive) or id. Default: the default mode of each collection."),
        },
        annotations: { readOnlyHint: true },
    }, async ({ figmaUrl, fileKey, codeTokens, mode }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
            const [varsPayload, stylesPayload] = await Promise.all([
                conn.getVariablesFromPluginUI(),
                conn.getLocalStyles("full"),
            ]);
            // v1.10.2: unloaded variables must not look like "no variables → all in code only"
            if (!variablesLoaded(varsPayload)) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "Variables not loaded",
                                hint: VARIABLES_NOT_LOADED_HINT,
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            const figmaMap = new Map();
            const aliasOf = new Map();
            const chainOf = (n) => aliasOf.has(n) ? { aliasChain: aliasOf.get(n) } : {};
            // Variables: name -> value of the selected mode (default: first mode)
            const variables = varsPayload?.variables || [];
            const collections = varsPayload?.variableCollections || [];
            const collectionNames = new Map();
            const collectionById = new Map();
            for (const c of collections) {
                collectionNames.set(c.id, c.name || c.id);
                collectionById.set(c.id, c);
            }
            const variablesById = new Map();
            for (const v of variables)
                variablesById.set(v.id, v);
            const available = allModeNames(collectionById.values());
            if (mode &&
                !available.some((n) => n.toLowerCase() === mode.trim().toLowerCase()) &&
                !collections.some((c) => (c.modes || []).some((m) => modeIdOf(m) === mode))) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: `Mode "${mode}" not found in any variable collection`,
                                availableModes: available,
                                hint: "mode parametresine availableModes içinden bir ad (ya da mod id'si) verin.",
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            const usedModes = new Set();
            let modeFallbacks = 0;
            let unresolvedAliases = 0;
            let resolvedAliases = 0;
            for (const v of variables) {
                const name = v.name || v.id;
                const picked = pickModeValue(v, collectionById, mode);
                if (picked.modeName)
                    usedModes.add(picked.modeName);
                if (picked.fallback)
                    modeFallbacks++;
                // Aliases are followed to a concrete value (same collection: same mode;
                // other collection: same mode name, else its default mode).
                const resolved = resolveAliasValue(picked.value, {
                    collectionId: v.variableCollectionId,
                    modeId: picked.modeId,
                    modeName: picked.modeName,
                }, variablesById, collectionById);
                if (resolved.aliasChain.length > 0) {
                    aliasOf.set(name, resolved.aliasChain);
                    resolvedAliases++;
                }
                if (resolved.unresolved)
                    unresolvedAliases++;
                figmaMap.set(name, normalizeTokenValue(resolved.value, v.resolvedType));
            }
            const modeInfo = {
                comparedMode: mode ?? "default mode of each collection",
                comparedModes: [...usedModes],
                otherModes: available.filter((n) => !usedModes.has(n)),
            };
            if (modeFallbacks > 0)
                modeInfo.modeFallbackVariables = modeFallbacks;
            if (resolvedAliases > 0)
                modeInfo.aliasesResolved = resolvedAliases;
            if (unresolvedAliases > 0) {
                modeInfo.aliasesUnresolved = unresolvedAliases;
                modeInfo.aliasNote =
                    "Bazı alias zincirleri çözülemedi (hedef değişken yüklü değil ya da döngü); bu değerler 'alias:<id>' olarak kaldı.";
            }
            if (modeInfo.otherModes.length > 0) {
                modeInfo.modeNote =
                    "Yalnız comparedMode karşılaştırıldı; otherModes için mode parametresiyle tekrar çağırın (ör. Dark).";
            }
            // Paint styles: name -> color string
            const paintStyles = stylesPayload?.paintStyles || [];
            for (const s of paintStyles) {
                const name = s.name || s.id;
                const fills = s.paints || [];
                const solid = fills.find((p) => p.type === "SOLID");
                figmaMap.set(name, solid?.color ? rgbaToHex(solid.color) : "");
            }
            // Text styles: name -> fontSize or "fontStyle"
            const textStyles = stylesPayload?.textStyles || [];
            for (const s of textStyles) {
                const name = s.name || s.id;
                const fontSize = s.fontSize ?? s.style?.fontSize;
                figmaMap.set(name, fontSize != null ? String(fontSize) : "");
            }
            if (!codeTokens || !codeTokens.trim()) {
                const list = Array.from(figmaMap.entries()).map(([name, value]) => ({
                    name,
                    value,
                    ...chainOf(name),
                }));
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: true,
                                source: "figma_only",
                                message: "No codeTokens provided. Listing Figma tokens only. Pass codeTokens (JSON string) for parity comparison.",
                                figmaTokenCount: figmaMap.size,
                                figmaTokens: list,
                                ...modeInfo,
                            }, null, 0),
                        },
                    ],
                };
            }
            let codeMap;
            try {
                const parsed = JSON.parse(codeTokens);
                codeMap = new Map();
                for (const [k, v] of Object.entries(parsed)) {
                    if (v != null &&
                        typeof v === "object" &&
                        "value" in v) {
                        codeMap.set(k, normalizeTokenValue(v.value, undefined));
                    }
                    else {
                        codeMap.set(k, normalizeTokenValue(v, undefined));
                    }
                }
            }
            catch {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "codeTokens must be valid JSON",
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            const matching = [];
            const divergent = [];
            const inFigmaOnly = [];
            const inCodeOnly = [];
            for (const [name, figVal] of figmaMap) {
                const codeVal = codeMap.get(name);
                if (codeVal === undefined) {
                    inFigmaOnly.push({ name, value: figVal, ...chainOf(name) });
                }
                else {
                    codeMap.delete(name);
                    if (normalizeForCompare(figVal) === normalizeForCompare(codeVal)) {
                        matching.push({ name, value: figVal, ...chainOf(name) });
                    }
                    else {
                        divergent.push({
                            name,
                            figmaValue: figVal,
                            codeValue: codeVal,
                            ...chainOf(name),
                        });
                    }
                }
            }
            for (const [name, codeVal] of codeMap) {
                inCodeOnly.push({ name, value: codeVal });
            }
            const out = {
                success: true,
                summary: {
                    matching: matching.length,
                    divergent: divergent.length,
                    inFigmaOnly: inFigmaOnly.length,
                    inCodeOnly: inCodeOnly.length,
                },
                matching,
                divergent,
                inFigmaOnly,
                inCodeOnly,
                ...modeInfo,
            };
            return {
                content: [{ type: "text", text: JSON.stringify(out) }],
            };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({ success: false, error: msg }),
                    },
                ],
                isError: true,
            };
        }
    });
    // ---- figma_get_token_browser (Token Browser – kurulum özel MCP App) ----
    server.registerTool("figma_get_token_browser", {
        description: "Token Browser: hierarchical view of design tokens for browsing. Returns variable collections with variables and modes, plus paint and text styles. Use for exploring and auditing tokens in the open Figma file. No REST API. Use fileKey or figmaUrl to target a specific file when multiple plugins are connected.",
        inputSchema: {
            verbosity: z.enum(["summary", "full"]).optional().default("summary"),
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
        },
        annotations: { readOnlyHint: true },
    }, async ({ verbosity, figmaUrl, fileKey }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
            const [varsPayload, stylesPayload] = await Promise.all([
                conn.getVariablesFromPluginUI(),
                conn.getLocalStyles(verbosity === "full" ? "full" : "summary"),
            ]);
            // v1.10.2: unloaded variables are an error, not an empty token browser
            if (!variablesLoaded(varsPayload)) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: "Variables not loaded",
                                hint: VARIABLES_NOT_LOADED_HINT,
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            const variables = varsPayload?.variables || [];
            const collections = varsPayload?.variableCollections || [];
            const paintStyles = stylesPayload?.paintStyles || [];
            const textStyles = stylesPayload?.textStyles || [];
            let variablesWithOmittedModes = 0;
            const collectionById = new Map();
            for (const c of collections) {
                collectionById.set(c.id, {
                    id: c.id,
                    name: c.name,
                    modes: (c.modes || []).map((m) => ({
                        id: modeIdOf(m),
                        name: m.name,
                    })),
                    ...(c.defaultModeId ? { defaultModeId: c.defaultModeId } : {}),
                    variables: [],
                });
            }
            for (const v of variables) {
                const c = collectionById.get(v.variableCollectionId || "");
                if (!c)
                    continue;
                const entry = {
                    id: v.id,
                    name: v.name,
                    resolvedType: v.resolvedType,
                    description: v.description || undefined,
                };
                if (verbosity === "full") {
                    entry.valuesByMode = v.valuesByMode;
                    entry.scopes = v.scopes;
                }
                else {
                    // summary: only the first mode's value (same shape, far smaller) — v1.9.16.
                    // v1.10.2: say how many modes were left out so it is not read as single-mode.
                    const slice = firstModeSlice(v.valuesByMode);
                    entry.valuesByMode = slice.valuesByMode;
                    // counted once in _summary (no per-variable field: ~17 KB per 1000 variables)
                    if (slice.modesOmitted > 0)
                        variablesWithOmittedModes++;
                }
                c.variables.push(entry);
            }
            const out = {
                success: true,
                source: "plugin",
                tokenBrowser: {
                    variableCollections: Array.from(collectionById.values()),
                    paintStyles: paintStyles.map((s) => verbosity === "full"
                        ? s
                        : { id: s.id, name: s.name, paints: s.paints }),
                    textStyles: textStyles.map((s) => verbosity === "full"
                        ? s
                        : {
                            id: s.id,
                            name: s.name,
                            fontSize: s.fontSize ?? s.style?.fontSize,
                            fontName: s.fontName ?? s.style?.fontName,
                        }),
                },
                ...(variablesWithOmittedModes > 0
                    ? {
                        _summary: {
                            firstModeOnly: true,
                            variablesWithOmittedModes,
                            note: "summary yalnız ilk modun değerini taşır; koleksiyonun modes listesinde birden fazla mod varsa değişkenlerin başka modları da vardır (verbosity:'full' hepsini verir).",
                            next: { verbosity: "full" },
                        },
                    }
                    : {}),
            };
            return {
                content: [{ type: "text", text: JSON.stringify(out) }],
            };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({ success: false, error: msg }),
                    },
                ],
                isError: true,
            };
        }
    });
    // ---- figma_get_status (plugin-only) ----
    server.registerTool("figma_get_status", {
        description: "Check if F-MCP ATezer Bridge plugin is connected and list all connected files. No REST API or token.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
    }, async () => {
        const connected = bridge.isConnected();
        const connectedFiles = bridge.listConnectedFiles();
        const clientCount = bridge.connectedClientCount();
        const listening = bridge.isListening();
        const currentPort = bridge.getPort();
        const startError = bridge.getStartError();
        // v1.10.2: directional version diagnostics (plugin vs server, sibling bridges)
        const report = buildStatusReport({
            serverVersion: FMCP_VERSION,
            port: currentPort,
            preferredPort: bridge.getPreferredPort(),
            listening,
            startError,
            files: connectedFiles,
            siblings: bridge.getSiblingBridges(),
            siblingsProbed: bridge.hasProbedSiblings(),
        });
        const versionWarning = report.versionWarning;
        let msg;
        if (!listening) {
            msg = startError
                ? `Bridge is NOT listening. ${startError}`
                : "Bridge is starting up...";
        }
        else if (connected) {
            msg = `F-MCP ATezer Bridge: ${clientCount} plugin(s) connected on port ${currentPort}. You can use all figma_* tools.`;
            if (versionWarning)
                msg += " " + versionWarning;
        }
        else {
            msg = PLUGIN_NOT_CONNECTED;
        }
        const autoIncremented = bridge.getPreferredPort() !== currentPort;
        const portHint = !listening
            ? (report.portHint ?? undefined)
            : autoIncremented
                ? `Bridge auto-incremented to port ${currentPort} (preferred ${bridge.getPreferredPort()} was occupied). Plugin discovers automatically.`
                : clientCount === 0
                    ? `Bridge port: ${currentPort}. Configure Figma plugin to Port: ${currentPort} or use auto-scan.`
                    : undefined;
        // v1.9.7: Bootstrap injection — zero-click enforcement
        const bootstrap = bootstrapInjector.getBootstrap();
        const nextStep = bootstrapInjector.injectNextStep("figma_get_status", {
            pluginConnected: connected,
        });
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        pluginConnected: connected,
                        bridgeListening: listening,
                        connectedClients: clientCount,
                        connectedFiles,
                        bridgePort: currentPort,
                        serverVersion: FMCP_VERSION,
                        ...(autoIncremented && {
                            preferredPort: bridge.getPreferredPort(),
                            autoIncremented,
                        }),
                        message: msg,
                        ...(startError && { startError }),
                        ...(portHint && { portHint }),
                        ...(versionWarning && { versionWarning }),
                        // v1.10.2: optional diagnostics (older consumers ignore them)
                        bridges: report.bridges,
                        versionReport: report.versionReport,
                        ...(report.actions.length > 0 && { actions: report.actions }),
                        // v1.9.7 bootstrap
                        _bootstrap: bootstrap,
                        ...(nextStep && { _nextStep: nextStep }),
                    }),
                },
            ],
        };
    });
    // ---- Node Creation Tools ----
    // v1.8.0: figma_create_frame now supports auto-layout out of the box.
    // Default layoutMode="VERTICAL" with sensible padding/gap. Pass layoutMode="NONE"
    // for a free-form frame (legacy behavior).
    server.registerTool("figma_create_frame", {
        description: "Create a new frame node with optional auto-layout. Returns the created node ID. " +
            "v1.8.0: defaults to layoutMode='VERTICAL' with paddingTop/Bottom=16, paddingLeft/Right=16, itemSpacing=12, " +
            "primaryAxisSizingMode='AUTO', counterAxisSizingMode='AUTO'. Pass layoutMode='NONE' for legacy free-form frames.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            name: z.string().optional().default("Frame").describe("Frame name"),
            x: z
                .number()
                .optional()
                .describe("X position. If omitted, auto-positions to the right of existing content"),
            y: z.number().optional().default(0),
            width: z.number().optional().default(200),
            height: z.number().optional().default(200),
            fillColor: z
                .string()
                .optional()
                .describe("Hex color e.g. '#ffffff'. DEPRECATED — prefer fillVariableKey for DS token binding (v1.8.1+)."),
            parentId: z
                .string()
                .optional()
                .describe("Parent node ID (default: current page)"),
            // Auto-layout parameters (v1.8.0)
            layoutMode: z
                .enum(["NONE", "HORIZONTAL", "VERTICAL", "GRID"])
                .optional()
                .default("VERTICAL")
                .describe("Auto-layout direction. VERTICAL by default; pass 'NONE' for free-form frames. GRID creates a grid layout: itemSpacing becomes the row and column gap; axis alignment and wrap are ignored."),
            paddingTop: z.number().optional().default(16),
            paddingBottom: z.number().optional().default(16),
            paddingLeft: z.number().optional().default(16),
            paddingRight: z.number().optional().default(16),
            itemSpacing: z
                .number()
                .optional()
                .default(12)
                .describe("Gap between auto-layout children"),
            primaryAxisSizingMode: z
                .enum(["FIXED", "AUTO"])
                .optional()
                .default("AUTO")
                .describe("AUTO = hug contents, FIXED = use width/height"),
            counterAxisSizingMode: z
                .enum(["FIXED", "AUTO"])
                .optional()
                .default("AUTO"),
            primaryAxisAlignItems: z
                .enum([
                "MIN",
                "CENTER",
                "MAX",
                "SPACE_BETWEEN",
                "SPACE_EVENLY",
                "SPACE_AROUND",
            ])
                .optional()
                .describe("Main-axis alignment (MIN=top/left, MAX=bottom/right)"),
            counterAxisAlignItems: z
                .enum(["MIN", "CENTER", "MAX", "BASELINE"])
                .optional()
                .describe("Cross-axis alignment"),
            layoutWrap: z
                .enum(["NO_WRAP", "WRAP"])
                .optional()
                .describe("Wrap children when they exceed primary axis"),
            // v1.8.1+: DS token binding params — PREFER over hardcoded fillColor / padding / radius
            fillVariableKey: z
                .string()
                .optional()
                .describe("DS variable key for fill binding (from figma_get_library_variables). Takes precedence over fillColor."),
            paddingVariableKey: z
                .string()
                .optional()
                .describe("DS spacing variable key — applies to all 4 paddings via setBoundVariable."),
            itemSpacingVariableKey: z
                .string()
                .optional()
                .describe("DS spacing variable key for itemSpacing via setBoundVariable."),
            cornerRadiusVariableKey: z
                .string()
                .optional()
                .describe("DS radius variable key for cornerRadius via setBoundVariable."),
            cornerRadius: z
                .number()
                .optional()
                .describe("Hardcoded corner radius in px. DEPRECATED — prefer cornerRadiusVariableKey."),
        },
    }, async ({ figmaUrl, fileKey, name, x, y, width, height, fillColor, parentId, layoutMode, paddingTop, paddingBottom, paddingLeft, paddingRight, itemSpacing, primaryAxisSizingMode, counterAxisSizingMode, primaryAxisAlignItems, counterAxisAlignItems, layoutWrap, fillVariableKey, paddingVariableKey, itemSpacingVariableKey, cornerRadiusVariableKey, cornerRadius, }) => {
        try {
            invalidateCache();
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            const code = buildCreateFrameCode({
                name,
                x,
                y,
                width,
                height,
                fillColor,
                parentId,
                layoutMode,
                paddingTop,
                paddingBottom,
                paddingLeft,
                paddingRight,
                itemSpacing,
                primaryAxisSizingMode,
                counterAxisSizingMode,
                primaryAxisAlignItems,
                counterAxisAlignItems,
                layoutWrap,
                fillVariableKey,
                paddingVariableKey,
                itemSpacingVariableKey,
                cornerRadiusVariableKey,
                cornerRadius,
            });
            return await runGeneratedCode(conn, code, {
                timeout: 10000,
                shape: applyBindingErrors,
            });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_create_text", {
        description: "Create a new text node on the current page. Returns the created node ID. " +
            "IMPORTANT: fontFamily defaults to 'Inter' — if using a design system with a custom font (e.g. 'YourBrandFont'), specify the DS font from active-ds.md. " +
            "For DS text with proper token binding, prefer figma_execute with importStyleByKeyAsync + setTextStyleIdAsync instead.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            text: z.string().describe("Text content"),
            x: z.number().optional().default(0),
            y: z.number().optional().default(0),
            name: z
                .string()
                .optional()
                .describe("Node name (default: text content)"),
            fontSize: z.number().optional().default(16),
            fontFamily: z
                .string()
                .optional()
                .default("Inter")
                .describe("Font family — defaults to Inter. Specify DS font from active-ds.md if using a design system."),
            fontStyle: z.string().optional().default("Regular"),
            fillColor: z
                .string()
                .optional()
                .describe("Text color hex e.g. '#000000'"),
            parentId: z.string().optional().describe("Parent node ID"),
        },
    }, async ({ figmaUrl, fileKey, text, x, y, name, fontSize, fontFamily, fontStyle, fillColor, parentId, }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            invalidateCache();
            const code = buildCreateTextCode({
                text,
                x,
                y,
                name,
                fontSize,
                fontFamily,
                fontStyle,
                fillColor,
                parentId,
            });
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_create_rectangle", {
        description: "Create a new rectangle node on the current page.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            x: z.number().optional().default(0),
            y: z.number().optional().default(0),
            width: z.number().optional().default(100),
            height: z.number().optional().default(100),
            name: z.string().optional().default("Rectangle"),
            fillColor: z
                .string()
                .optional()
                .default("#cccccc")
                .describe("Hex color"),
            cornerRadius: z.number().optional().describe("Corner radius"),
            parentId: z.string().optional(),
        },
    }, async ({ figmaUrl, fileKey, x, y, width, height, name, fillColor, cornerRadius, parentId, }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            invalidateCache();
            const code = buildCreateRectangleCode({
                x,
                y,
                width,
                height,
                name,
                fillColor,
                cornerRadius,
                parentId,
            });
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_create_group", {
        description: "Group existing nodes into a new group. Provide node IDs to group.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeIds: z
                .array(z.string())
                .min(1)
                .describe("Array of node IDs to group"),
            name: z.string().optional().default("Group"),
        },
    }, async ({ figmaUrl, fileKey, nodeIds, name }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            invalidateCache();
            const code = `
					const nodes = [];
					for (const id of ${JSON.stringify(nodeIds)}) {
						const n = await figma.getNodeByIdAsync(id);
						if (n) nodes.push(n);
					}
					if (nodes.length === 0) throw new Error("No valid nodes found");
					const group = figma.group(nodes, nodes[0].parent || figma.currentPage);
					group.name = ${JSON.stringify(name)};
					return { id: group.id, name: group.name, childCount: group.children.length };
				`;
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    // ---- figma_export_nodes (batch SVG/PNG/JPG/PDF export) ----
    server.registerTool("figma_export_nodes", {
        description: "Export one or multiple nodes as SVG, PNG, JPG, or PDF. Returns base64-encoded data for each node. " +
            "Supports batch export (up to 50 nodes). No REST API token needed — uses plugin exportAsync. " +
            "SVG preserves vectors; PNG/JPG are rasterized at configurable scale. " +
            "v1.8.0: default scale=1 for context safety (was 2). Override for high-DPI exports.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeIds: z
                .array(z.string())
                .min(1)
                .max(50)
                .describe("Node IDs to export (1-50)"),
            format: z
                .enum([
                "PNG",
                "SVG",
                "JPG",
                "PDF",
                "SVG_STRING",
                "MP4",
                "GIF",
                "WEBM",
            ])
                .optional()
                .default("PNG")
                .describe("Export format. PNG/SVG/JPG/PDF are the tested set; SVG_STRING/MP4/GIF/WEBM are passed to exportAsync as-is (nodes that cannot export them report a per-node error; SVG_STRING returns the SVG text in each result's `svg` field (no base64; plugins older than 1.10.2 fail every node instead: use SVG); video formats only accept scales 0.5/0.75/1/1.5/2/3/4 and return large inline base64). JSON_REST_V1 is not offered."),
            scale: z
                .number()
                .min(0.5)
                .max(4)
                .optional()
                .default(LEGACY_DEFAULTS ? 2 : 1)
                .describe("Scale factor (0.5-4, default 1)"),
            svgOutlineText: z
                .boolean()
                .optional()
                .describe("SVG: render text as outlines (default true)"),
            svgIncludeId: z
                .boolean()
                .optional()
                .describe("SVG: include node IDs in attributes"),
        },
    }, async ({ figmaUrl, fileKey, nodeIds, format, scale, svgOutlineText, svgIncludeId, }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
            const result = await conn.batchExportNodes({
                nodeIds,
                format,
                scale,
                svgOutlineText,
                svgIncludeId,
            });
            const results = result?.results || [];
            const successful = results.filter((r) => !r.error);
            const failed = results.filter((r) => r.error);
            const totalBytes = successful.reduce((sum, r) => sum + (r.byteLength || 0), 0);
            const contentBlocks = [];
            if (totalBytes > 5 * 1024 * 1024) {
                contentBlocks.push({
                    type: "text",
                    text: `⚠️ Large export: ${Math.round(totalBytes / 1024 / 1024)}MB total. Consider fewer nodes or lower scale.`,
                });
            }
            contentBlocks.push({
                type: "text",
                text: JSON.stringify({
                    success: true,
                    format,
                    scale,
                    exported: successful.length,
                    failed: failed.length,
                    totalBytes,
                    ...(exportFailureHint(format, successful.length, failed.length) && {
                        hint: exportFailureHint(format, successful.length, failed.length),
                    }),
                    results: mapExportResults(results),
                }),
            });
            return { content: contentBlocks };
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    // ---- figma_enumerate_library_components (v3.2+ LIVE — no cache) ----
    server.registerTool("figma_enumerate_library_components", {
        description: "LIVE enumerate every published COMPONENT and COMPONENT_SET in a library Figma file. " +
            "REQUIRES the library file to be open in FMCP plugin (see figma_list_connected_files). " +
            "Returns items: [{name, key, kind, props, parent}]. Kind is authoritative — use " +
            "importComponentSetByKeyAsync for COMPONENT_SET, importComponentByKeyAsync for COMPONENT. " +
            "v3.2+ RECOMMENDED path — zero local cache dependency, always fresh as Figma updates. " +
            "For multi-library DS (e.g. main DS + mobile DS + icons), call once per library file.",
        inputSchema: {
            libraryName: z
                .string()
                .optional()
                .describe("Match a connected file by name substring (case-insensitive, e.g. 'Mobil' matches '❖ My-DS Mobil')."),
            libraryFileKey: z
                .string()
                .optional()
                .describe("Direct file key (e.g. from figma_list_connected_files). Takes precedence over libraryName."),
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
    }, safeToolHandler(async ({ libraryName, libraryFileKey, }) => {
        const files = bridge.listConnectedFiles();
        if (files.length === 0) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "No plugin connected. Open the library file in Figma and run the FMCP plugin.",
                        }),
                    },
                ],
            };
        }
        let target;
        if (libraryFileKey) {
            target = files.find((f) => f.fileKey === libraryFileKey);
        }
        else if (libraryName) {
            const needle = libraryName.toLowerCase();
            target = files.find((f) => (f.fileName ?? "").toLowerCase().includes(needle));
        }
        else if (files.length === 1) {
            target = files[0];
        }
        if (!target || !target.fileKey) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: `No connected file matches libraryName='${libraryName ?? ""}' / libraryFileKey='${libraryFileKey ?? ""}'. Provide one that matches a connected file.`,
                            connectedFiles: files.map((f) => ({
                                fileKey: f.fileKey,
                                fileName: f.fileName,
                            })),
                        }),
                    },
                ],
            };
        }
        const conn = getConnector(bridge, target.fileKey);
        const code = buildEnumerateLibraryComponentsCode();
        const result = (await conn.executeCodeViaUI(code, 30000));
        const items = Array.isArray(result.items) ? result.items : [];
        const setCount = items.filter((i) => i.kind === "COMPONENT_SET").length;
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        success: true,
                        sourceLibrary: target.fileName ?? libraryName ?? null,
                        fileKey: target.fileKey,
                        ...result,
                        _metrics: {
                            total: items.length,
                            componentSets: setCount,
                            singleComponents: items.length - setCount,
                            source: "live_plugin_scan",
                        },
                    }),
                },
            ],
        };
    }));
    // ---- figma_enumerate_published_components (v3.2+ REST — library file KAPALI olsa bile çalışır) ----
    server.registerTool("figma_enumerate_published_components", {
        description: "List published COMPONENT + COMPONENT_SET of a library via the Figma REST API. " +
            "Works WITHOUT the library file being open in plugin — use when the DS library is subscribed in the " +
            "target file but library tabs aren't open. Requires figma_set_rest_token (one-time). " +
            "v3.4+ RESPONSE SHAPE: items are compact by default ({name, key, kind}) — descriptions " +
            "stripped to keep responses <10KB. Pass `filter` to search by name substring; large " +
            "libraries (1000+ components) REQUIRE filter to avoid context overflow.",
        inputSchema: {
            libraryFileKey: z
                .string()
                .describe("Library file key. Extract from URL: figma.com/design/<FILE_KEY>/..."),
            filter: z
                .string()
                .optional()
                .describe("Substring filter on component name (case-insensitive). Use for libraries with many components (1000+): e.g. filter='button'."),
            limit: z
                .number()
                .min(1)
                .max(500)
                .optional()
                .default(200)
                .describe("Max items returned. Default 200. Hard cap 500 to prevent context overflow."),
            includeDescription: z
                .boolean()
                .optional()
                .default(false)
                .describe("Include component description text (can be very long — 10KB+ per item). Default false."),
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
    }, safeToolHandler(async ({ libraryFileKey, filter, limit, includeDescription, }) => {
        const tokenInfo = bridge.getFigmaRestToken();
        if (!tokenInfo) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "No Figma REST token. Run figma_set_rest_token (or set one in the plugin Advanced panel) and retry.",
                            _hint: "The REST path is required when library files are not open in the plugin.",
                        }),
                    },
                ],
            };
        }
        const callRest = async (path) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 30000);
            try {
                const res = await fetch(`https://api.figma.com${path}`, {
                    headers: { "X-Figma-Token": tokenInfo.token },
                    signal: controller.signal,
                });
                if (!res.ok) {
                    const errText = await res.text().catch(() => "");
                    throw new Error(`REST ${path}: HTTP ${res.status} ${res.statusText} — ${errText}`);
                }
                return (await res.json());
            }
            finally {
                clearTimeout(timeout);
            }
        };
        let compsJson;
        let setsJson;
        try {
            [compsJson, setsJson] = await Promise.all([
                callRest(`/v1/files/${libraryFileKey}/components`),
                callRest(`/v1/files/${libraryFileKey}/component_sets`),
            ]);
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                            _hint: "Library file key may be wrong, or token lacks access. Verify the URL and token scope.",
                        }),
                    },
                ],
            };
        }
        const compsMeta = compsJson.meta
            ?.components ?? [];
        const setsMeta = setsJson.meta
            ?.component_sets ?? [];
        const itemsAll = [];
        for (const s of setsMeta) {
            if (s.name && s.key) {
                const item = { name: s.name, key: s.key, kind: "COMPONENT_SET" };
                if (includeDescription)
                    item.description = s.description ?? null;
                itemsAll.push(item);
            }
        }
        for (const c of compsMeta) {
            if (!c.name || !c.key)
                continue;
            if (c.containing_component_set?.key)
                continue; // variant inside a set — covered by the set row
            const item = { name: c.name, key: c.key, kind: "COMPONENT" };
            if (includeDescription)
                item.description = c.description ?? null;
            itemsAll.push(item);
        }
        const filteredByName = filter
            ? itemsAll.filter((i) => i.name.toLowerCase().includes(filter.toLowerCase()))
            : itemsAll;
        const effectiveLimit = Math.min(limit ?? 200, 500);
        const items = filteredByName.slice(0, effectiveLimit);
        const truncated = filteredByName.length > effectiveLimit;
        const warnings = [];
        if (truncated) {
            warnings.push(`TRUNCATED: ${filteredByName.length} items matched, ${effectiveLimit} returned. ` +
                `Use a narrower \`filter\` or increase \`limit\` (max 500). Total in library: ${itemsAll.length}.`);
        }
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        success: true,
                        libraryFileKey,
                        items,
                        _metrics: {
                            returned: items.length,
                            matchedByFilter: filteredByName.length,
                            totalInLibrary: itemsAll.length,
                            componentSets: items.filter((i) => i.kind === "COMPONENT_SET")
                                .length,
                            singleComponents: items.filter((i) => i.kind === "COMPONENT")
                                .length,
                            source: "figma_rest_api",
                            filter: filter ?? null,
                            truncated,
                        },
                        ...(warnings.length > 0 && { _warnings: warnings }),
                    }),
                },
            ],
        };
    }));
    // ---- figma_search_assets (team library search via plugin) ----
    server.registerTool("figma_search_assets", {
        description: "Search for design system assets in the current Figma file. Returns: " +
            "(1) team library VARIABLES via figma.teamLibrary API (all enabled libraries), " +
            "(2) file-local COMPONENTS / COMPONENT_SETS, and " +
            "(3) v1.8.0+: REMOTE LIBRARY COMPONENTS discovered by scanning existing INSTANCE nodes (returned as 'libraryComponents'). " +
            "For library components to appear, at least one DS instance must exist in the file — place one manually first if empty. " +
            "v1.9.8+: When instance scan returns empty, response includes '_restFallbackHint' suggesting figma_rest_api('/v1/files/<LIBRARY_FILE_KEY>/components') as a REST fallback to enumerate library components directly (requires FIGMA_REST_TOKEN env var + library file-key from active.md). " +
            "Pass currentPageOnly=false to scan all pages for instance discovery. " +
            "Use the returned componentKey with figma_instantiate_component to place new instances. " +
            "Pass assetTypes to filter: ['variables'], ['components'], or both (default).",
        inputSchema: {
            figmaUrl: z
                .string()
                .optional()
                .describe("Figma or FigJam file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            query: z.string().optional().describe("Search query to filter by name"),
            assetTypes: z
                .array(z.string())
                .optional()
                .describe("Asset types to search: 'variables', 'components'. Default: both."),
            limit: z
                .number()
                .min(1)
                .max(80)
                .optional()
                .describe("Max results per asset type (default 25, max 80)"),
            currentPageOnly: z
                .boolean()
                .optional()
                .describe("For components: search current page only (default true)"),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, query, assetTypes, limit, currentPageOnly, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.searchLibraryAssets({
            query: query || undefined,
            assetTypes: assetTypes?.length ? assetTypes : undefined,
            limit: limit ?? undefined,
            currentPageOnly,
        });
        const data = result;
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, ...data }),
                },
            ],
        };
    }));
    // ---- figma_get_code_connect (Code Connect hints: documentationLinks + componentKey) ----
    server.registerTool("figma_get_code_connect", {
        description: "Get Code Connect hints for components/instances: documentationLinks, componentKey, name, description. " +
            "Pass nodeIds for specific nodes, or scanCurrentPage=true to scan the current page for COMPONENT/COMPONENT_SET/INSTANCE nodes. " +
            "Note: Full Code Connect source map lives in figma.config / Figma CLI; this tool returns plugin-accessible hints only. " +
            "Use Figma's official MCP get_code_connect_map for native repo paths.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeIds: z
                .array(z.string())
                .optional()
                .describe("Explicit node IDs to inspect."),
            scanCurrentPage: z
                .boolean()
                .optional()
                .describe("Scan COMPONENT/COMPONENT_SET/INSTANCE on current page."),
            maxNodes: z
                .number()
                .min(1)
                .max(120)
                .optional()
                .describe("Cap for current-page scan (default 40, max 120)."),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeIds, scanCurrentPage, maxNodes, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const result = await conn.getCodeConnectHints({
            nodeIds,
            scanCurrentPage,
            maxNodes,
        });
        const data = result;
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, ...data }),
                },
            ],
        };
    }));
    // ---- figma_use (high-level orchestrator: component + token + design_context) ----
    server.registerTool("figma_use", {
        description: "High-level orchestrator that bundles component, token and design-context lookups in one call. " +
            "intent='component' -> node detail + Code Connect hint. " +
            "intent='token' -> team library variable search. " +
            "intent='design_context' -> full bundle (component + hints + tokens). " +
            "Prefer this before implementing a design to collect all references in a single round-trip.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            intent: z
                .enum(["component", "token", "design_context"])
                .describe("Lookup mode."),
            nodeId: z
                .string()
                .optional()
                .describe("Required for 'component' and 'design_context'."),
            query: z
                .string()
                .optional()
                .describe("Token name filter for 'token' / 'design_context'."),
            limit: z
                .number()
                .min(1)
                .max(80)
                .optional()
                .describe("Max variable results (default 25)."),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, intent, nodeId, query, limit, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        const needsNode = intent === "component" || intent === "design_context";
        if (needsNode && !nodeId) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: `intent='${intent}' requires nodeId`,
                        }),
                    },
                ],
                isError: true,
            };
        }
        const safe = async (key, p) => p
            .then((value) => ({ key, ok: true, value }))
            .catch((e) => ({
            key,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
        }));
        const tasks = [];
        if (intent === "component" || intent === "design_context") {
            tasks.push(safe("component", conn.getComponentByNodeId(nodeId)));
            tasks.push(safe("codeConnect", conn.getCodeConnectHints({ nodeIds: [nodeId] })));
        }
        if (intent === "token" || intent === "design_context") {
            tasks.push(safe("tokens", conn.searchLibraryAssets({
                assetTypes: ["variables"],
                query: query || undefined,
                limit: limit ?? undefined,
            })));
        }
        const results = await Promise.all(tasks);
        const partial = results.some((r) => r.ok === false);
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, intent, partial, results }),
                },
            ],
        };
    }));
    // ---- figma_get_library_variables (team library variable discovery with import keys) ----
    server.registerTool("figma_get_library_variables", {
        description: "List variables from team library collections with import keys. " +
            "Uses figma.teamLibrary API — works in the TARGET file, no need to connect the DS source file. " +
            "Returns variable name, key (for importVariableByKeyAsync), resolvedType, collection, and library name. " +
            "Use the returned keys with figma_bind_variable or figma.variables.importVariableByKeyAsync() in figma_execute. " +
            "PRE-FLIGHT (v1.9.8+ MUTLAK): BEFORE calling, read ~/.claude/data/fcm-ds/<file-key>/tokens.md cache first. If cache exists and <7 days old (per _meta.md), use cache directly — only call this tool on cache miss or stale.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            query: z
                .string()
                .optional()
                .describe("Filter variables by name (case-insensitive contains)"),
            collectionName: z
                .string()
                .optional()
                .describe("Filter by collection name (exact match)"),
            libraryName: z
                .string()
                .optional()
                .describe("Filter by library name (exact match, e.g. '❖ My-DS')"),
            limit: z
                .number()
                .min(1)
                .max(500)
                .optional()
                .describe("Max results per call (default 100)"),
            offset: z
                .number()
                .min(0)
                .optional()
                .describe("Skip the first N matches (use next.offset from a truncated reply)."),
            countAll: z
                .boolean()
                .optional()
                .describe("Opt-in: scan every collection and report the exact total (slower, can hit the time budget). Default: stop once the window is filled; a truncated reply then carries totalAtLeast and next."),
            fromCollection: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe("Resume at this collection index (from next.fromCollection of a scanIncomplete reply); offset is then relative to it."),
        },
        annotations: { readOnlyHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, query, collectionName, libraryName, limit, offset, countAll, fromCollection, }) => {
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
        // v1.10.2: windowed scan (default cost = the old one); countAll opts into the
        // exact total; a budget stop resumes via next.fromCollection
        const code = buildLibraryVariablesCode({
            query,
            collectionName,
            libraryName,
            limit: limit ?? 100,
            offset,
            countAll,
            fromCollection,
        });
        const result = await conn.executeCodeViaUI(code, 30000);
        return {
            content: [{ type: "text", text: JSON.stringify(result) }],
        };
    }));
    // ---- figma_bind_variable (import variable and bind to node property) ----
    server.registerTool("figma_bind_variable", {
        description: "Import a library variable by key and bind it to a node property. " +
            "For colors: binds to fills or strokes via setBoundVariableForPaint. " +
            "For spacing/sizing: binds via setBoundVariable (paddingLeft, itemSpacing, cornerRadius, etc.). " +
            "Get variableKey from figma_get_library_variables. " +
            "The node's fill/spacing will dynamically update when the DS token changes.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            nodeId: z.string().describe("Target node ID"),
            variableKey: z
                .string()
                .describe("Variable import key from figma_get_library_variables"),
            property: z
                .enum(BIND_PROPERTIES)
                .describe("Node property to bind the variable to. 'effects.<field>' and 'layoutGrids.<field>' bind on the effect / layout grid at paintIndex."),
            paintIndex: z
                .number()
                .optional()
                .default(0)
                .describe("For fills/strokes/effects.*/layoutGrids.*: which entry (default 0)"),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, nodeId, variableKey, property, paintIndex, }) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const code = buildBindVariableCode({
            variableKey,
            nodeId,
            property,
            paintIndex: paintIndex ?? 0,
        });
        return await runGeneratedCode(conn, code, {
            timeout: 10000,
            mode: "raw",
        });
    }));
    // ---- figma_import_style (import text/paint/effect style from library) ----
    server.registerTool("figma_import_style", {
        description: "Import a text, paint, effect, or grid style from a team library by key, and optionally apply it to a node. " +
            "IMPORTANT: This API only imports PUBLISHED LIBRARY styles, NOT local file styles. " +
            "For local styles, use the *Async setters via figma_execute (await node.setFillStyleIdAsync(id), setStrokeStyleIdAsync, setEffectStyleIdAsync, setTextStyleIdAsync, setGridStyleIdAsync); the plain property setters (fillStyleId etc.) throw under dynamic-page. " +
            "Get library style keys from .claude/libraries/ cache or REST API: figma_rest_api GET /v1/files/{fileKey}/styles. " +
            "TEXT styles apply via setTextStyleIdAsync (includes font, size, weight). " +
            "PAINT styles apply via setFillStyleIdAsync (default) or setStrokeStyleIdAsync (applyTo:'stroke'). " +
            "EFFECT styles apply via setEffectStyleIdAsync, GRID styles via setGridStyleIdAsync. " +
            "The reply names appliedAs, or applyNote when the style could not be applied to that node.",
        inputSchema: {
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            styleKey: z
                .string()
                .describe("Library style key (must be from a PUBLISHED team library, not a local style)"),
            nodeId: z
                .string()
                .optional()
                .describe("Node ID to apply the style to (optional — omit to just import)"),
            applyTo: z
                .enum(["fill", "stroke"])
                .optional()
                .default("fill")
                .describe("PAINT styles only: apply as fill (default) or as stroke."),
        },
        annotations: { destructiveHint: true },
    }, safeToolHandler(async ({ figmaUrl, fileKey, styleKey, nodeId, applyTo, }) => {
        invalidateCache();
        const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
            mutating: true,
        });
        const code = buildImportStyleCode({ styleKey, nodeId, applyTo });
        return await runGeneratedCode(conn, code, {
            timeout: 10000,
            mode: "raw",
        });
    }));
    // ---- figma_plugin_diagnostics ----
    server.registerTool("figma_plugin_diagnostics", {
        description: "Get diagnostic info about plugin connection health: uptime, connected clients, " +
            "pending requests, bridge/plugin versions, sibling bridges, memory usage.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
    }, async () => {
        const clients = bridge.listConnectedFiles();
        const tokenInfo = bridge.getFigmaRestToken();
        const mem = process.memoryUsage();
        const report = buildStatusReport({
            serverVersion: FMCP_VERSION,
            port: bridge.getPort(),
            preferredPort: bridge.getPreferredPort(),
            listening: bridge.isListening(),
            startError: bridge.getStartError(),
            files: clients,
            siblings: bridge.getSiblingBridges(),
            siblingsProbed: bridge.hasProbedSiblings(),
        });
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        preferredPort: bridge.getPreferredPort(),
                        actualPort: bridge.getPort(),
                        autoIncremented: bridge.getPreferredPort() !== bridge.getPort(),
                        bridgeListening: bridge.isListening(),
                        connectedClients: bridge.connectedClientCount(),
                        connectedFiles: clients.map((c) => ({
                            fileKey: c.fileKey,
                            fileName: c.fileName,
                            pluginVersion: c.pluginVersion,
                        })),
                        serverVersion: FMCP_VERSION,
                        pendingRequests: bridge.getPendingRequestCount(),
                        bridges: report.bridges,
                        versionReport: report.versionReport,
                        ...(report.actions.length > 0 && { actions: report.actions }),
                        uptime: Math.round(process.uptime()),
                        memoryMB: {
                            rss: Math.round(mem.rss / 1024 / 1024),
                            heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
                            heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
                        },
                        hasRestToken: !!tokenInfo,
                        rateLimit: tokenInfo?.rateLimit || null,
                        nodeVersion: process.version,
                    }),
                },
            ],
        };
    });
    // ---- figma_set_port (runtime port change) ----
    let portChangeInProgress = false;
    server.registerTool("figma_set_port", {
        description: "Change the WebSocket bridge port at runtime. Stops the current bridge and restarts on the new port. " +
            "Use when the default port is busy (e.g. another AI tool holds it). " +
            "After calling this, the Figma plugin must reconnect to the new port. " +
            "Valid range: 5454–5470.",
        inputSchema: {
            port: z
                .number()
                .min(5454)
                .max(5470)
                .describe("New WebSocket bridge port (5454–5470)"),
        },
    }, async ({ port: newPort }) => {
        if (portChangeInProgress) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "Port değişikliği zaten devam ediyor. Lütfen tamamlanmasını bekleyin.",
                        }),
                    },
                ],
                isError: true,
            };
        }
        portChangeInProgress = true;
        try {
            const oldPort = bridge.getPort();
            logger.info({ oldPort, newPort }, "figma_set_port: switching bridge port");
            const result = await bridge.restart(newPort);
            if (result.success) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: true,
                                previousPort: oldPort,
                                newPort: result.port,
                                message: `Bridge restarted on port ${result.port}. Figma plugin'de Port: ${result.port} ayarlayın ve bağlanmasını bekleyin.`,
                            }),
                        },
                    ],
                };
            }
            else {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                previousPort: oldPort,
                                attemptedPort: newPort,
                                error: result.error || "Port bind failed",
                                message: `Port ${newPort} bağlanamadı. Başka bir port deneyin (5454–5470).`,
                            }),
                        },
                    ],
                    isError: true,
                };
            }
        }
        finally {
            portChangeInProgress = false;
        }
    });
    // ---- Figma REST API token management ----
    server.registerTool("figma_set_rest_token", {
        description: "Set Figma REST API token for REST API calls (export, comments, version history, etc.). " +
            "Token is stored in memory only — never written to disk. Cleared on restart. " +
            "Get a token from Figma → Settings → Personal access tokens (max 90 days).",
        inputSchema: {
            token: z.string().describe("Figma personal access token (figd_...)"),
        },
    }, async ({ token }) => {
        if (!token.startsWith("figd_")) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "Token must start with 'figd_'",
                        }),
                    },
                ],
                isError: true,
            };
        }
        // Validate token with a lightweight API call
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 10000);
            const res = await fetch("https://api.figma.com/v1/me", {
                headers: { "X-Figma-Token": token },
                signal: controller.signal,
            });
            clearTimeout(timeout);
            if (!res.ok) {
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: `Token validation failed: ${res.status} ${res.statusText}`,
                            }),
                        },
                    ],
                    isError: true,
                };
            }
            const me = (await res.json());
            bridge.setFigmaRestToken(token, `mcp-tool:${bridge.getClientName()}`);
            // Read rate limit headers
            const remaining = parseInt(res.headers.get("x-ratelimit-remaining") || "0", 10);
            const limit = parseInt(res.headers.get("x-ratelimit-limit") || "0", 10);
            const resetAt = parseInt(res.headers.get("x-ratelimit-reset") || "0", 10);
            if (limit > 0)
                bridge.updateRateLimit(remaining, limit, resetAt);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: true,
                            user: me.handle || me.email || "unknown",
                            message: "Token set. REST API tools are now available.",
                            rateLimit: limit > 0 ? { remaining, limit, resetAt } : undefined,
                        }),
                    },
                ],
            };
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: `Token validation error: ${err instanceof Error ? err.message : String(err)}`,
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_clear_rest_token", {
        description: "Clear the stored Figma REST API token from memory.",
        inputSchema: {},
    }, async () => {
        bridge.clearFigmaRestToken();
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({ success: true, message: "Token cleared." }),
                },
            ],
        };
    });
    server.registerTool("figma_rest_api", {
        description: "Call Figma REST API directly. Requires a token set via figma_set_rest_token. " +
            "Use for: file export (SVG/PNG), comments, version history, team/project listing, " +
            "image fills, and anything not available through the plugin bridge. " +
            "Endpoint examples: GET /v1/files/:fileKey, GET /v1/images/:fileKey, GET /v1/files/:fileKey/comments",
        inputSchema: {
            endpoint: z
                .string()
                .describe("REST API path, e.g. '/v1/files/abc123' or '/v1/me'"),
            method: z
                .enum(["GET", "POST", "PUT", "DELETE"])
                .optional()
                .default("GET")
                .describe("HTTP method"),
            body: z.string().optional().describe("JSON body for POST/PUT requests"),
        },
        annotations: { readOnlyHint: false },
    }, async ({ endpoint, method, body }) => {
        const tokenInfo = bridge.getFigmaRestToken();
        if (!tokenInfo) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: "No Figma REST API token set. Use figma_set_rest_token first. Or enter token in Figma plugin Advanced panel.",
                        }),
                    },
                ],
                isError: true,
            };
        }
        // Rate limit pre-check
        const rl = tokenInfo.rateLimit;
        if (rl && rl.remaining === 0) {
            const resetDate = new Date(rl.resetAt * 1000);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: `API rate limit exhausted (0/${rl.limit}). Resets at ${resetDate.toISOString()}. Wait and retry.`,
                            rateLimit: rl,
                        }),
                    },
                ],
                isError: true,
            };
        }
        // v1.10.0: token is only ever sent to https://api.figma.com
        let url;
        try {
            url = resolveFigmaRestUrl(endpoint);
        }
        catch (e) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: e instanceof Error ? e.message : String(e),
                        }),
                    },
                ],
                isError: true,
            };
        }
        const MAX_RETRIES = 3;
        const BACKOFF_BASE_MS = 5000;
        const MAX_TOTAL_MS = 45000;
        const startTime = Date.now();
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            let timeout;
            try {
                const controller = new AbortController();
                timeout = setTimeout(() => controller.abort(), 30000);
                const fetchOpts = {
                    method: method || "GET",
                    headers: {
                        "X-Figma-Token": tokenInfo.token,
                        "Content-Type": "application/json",
                    },
                    signal: controller.signal,
                };
                if (body && (method === "POST" || method === "PUT")) {
                    fetchOpts.body = body;
                }
                const res = await fetch(url, fetchOpts);
                clearTimeout(timeout);
                // Update rate limits
                const remaining = parseInt(res.headers.get("x-ratelimit-remaining") || "0", 10);
                const limit = parseInt(res.headers.get("x-ratelimit-limit") || "0", 10);
                const resetAt = parseInt(res.headers.get("x-ratelimit-reset") || "0", 10);
                if (limit > 0)
                    bridge.updateRateLimit(remaining, limit, resetAt);
                // 429 Rate Limited — retry with backoff
                if (res.status === 429 && attempt < MAX_RETRIES) {
                    const retryAfter = parseInt(res.headers.get("retry-after") || "0", 10);
                    const delayMs = retryAfter > 0
                        ? retryAfter * 1000
                        : BACKOFF_BASE_MS * Math.pow(2, attempt);
                    const elapsed = Date.now() - startTime;
                    if (elapsed + delayMs > MAX_TOTAL_MS) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: JSON.stringify({
                                        success: false,
                                        status: 429,
                                        error: `Rate limited. ${attempt + 1} attempts, total ${Math.round(elapsed / 1000)}s. Retry later.`,
                                        rateLimit: limit > 0 ? { remaining, limit, resetAt } : undefined,
                                    }),
                                },
                            ],
                            isError: true,
                        };
                    }
                    logger.warn({ attempt, delayMs, endpoint }, "figma_rest_api: 429, retrying after %dms", delayMs);
                    await new Promise((r) => setTimeout(r, delayMs));
                    continue;
                }
                const responseText = await res.text();
                let responseData;
                try {
                    responseData = JSON.parse(responseText);
                }
                catch {
                    responseData = responseText;
                }
                if (!res.ok) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    success: false,
                                    status: res.status,
                                    statusText: res.statusText,
                                    error: responseData,
                                    rateLimit: limit > 0 ? { remaining, limit, resetAt } : undefined,
                                }),
                            },
                        ],
                        isError: true,
                    };
                }
                // Response size protection — truncate if > 200KB
                const contentBlocks = [];
                // Rate limit warning
                if (limit > 0 && remaining > 0 && remaining < 10) {
                    contentBlocks.push({
                        type: "text",
                        text: `⚠️ API limit low: ${remaining}/${limit} requests remaining.`,
                    });
                }
                const result = truncateRestResponse(endpoint, responseData, 200);
                if (result.wasTruncated) {
                    contentBlocks.push({
                        type: "text",
                        text: `⚠️ Response truncated: ${Math.round(result.originalSizeKB)}KB → ${Math.round(result.truncatedSizeKB)}KB (${result.itemsRemoved} items removed). Use more specific endpoint or parameters for full data.`,
                    });
                }
                contentBlocks.push({
                    type: "text",
                    text: JSON.stringify({
                        success: true,
                        status: res.status,
                        data: result.data,
                        ...(result.wasTruncated && {
                            _responseGuard: {
                                originalSizeKB: Math.round(result.originalSizeKB),
                                truncatedSizeKB: Math.round(result.truncatedSizeKB),
                            },
                        }),
                        rateLimit: limit > 0 ? { remaining, limit, resetAt } : undefined,
                    }),
                });
                return { content: contentBlocks };
            }
            catch (err) {
                if (timeout)
                    clearTimeout(timeout);
                // v1.10.0: never re-send POST/PUT/DELETE after a network error — the first
                // request may have been applied (e.g. duplicate comments)
                if (isRetryableMethod(method) &&
                    attempt < MAX_RETRIES &&
                    Date.now() - startTime < MAX_TOTAL_MS) {
                    const delayMs = BACKOFF_BASE_MS * Math.pow(2, attempt);
                    logger.warn({ attempt, err, endpoint }, "figma_rest_api: fetch error, retrying");
                    await new Promise((r) => setTimeout(r, delayMs));
                    continue;
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: JSON.stringify({
                                success: false,
                                error: `REST API call failed after ${attempt + 1} attempts: ${err instanceof Error ? err.message : String(err)}`,
                            }),
                        },
                    ],
                    isError: true,
                };
            }
        }
        // Should not reach here
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        success: false,
                        error: "Unexpected: all retries exhausted",
                    }),
                },
            ],
            isError: true,
        };
    });
    // ---- v1.9.9: Figma Prototype Connections + Animations (FUTURE.md:176-254) ----
    server.registerTool("figma_create_prototype_connection", {
        description: "Create a prototype reaction between two nodes (source -> destination). " +
            "Maps Figma Prototype panel: trigger (On click/hover/press/drag, After delay, Mouse events, Key/gamepad) + " +
            "action (Navigate/Overlay/Swap/Back/Close/Change to/Scroll to/Open link) + " +
            "transition type (Dissolve/Smart animate/Scroll animate/Move in-out/Push/Slide in-out) with direction (LEFT/RIGHT/TOP/BOTTOM) + " +
            "easing + duration (ms, converted to seconds internally) + matchLayers (only on DirectionalTransition per Figma schema). " +
            "Uses Figma Plugin API setReactionsAsync (reactions property is readonly in 2024+ API). " +
            "Also supports SET_VARIABLE, SET_VARIABLE_MODE, CONDITIONAL and UPDATE_MEDIA_RUNTIME actions (variableId/variableValue, variableCollectionId/variableModeId, conditionalBlocks, mediaAction) and ON_MEDIA_HIT / ON_MEDIA_END triggers. " +
            "Overlay background/close-on-outside are readonly in Plugin API — configure in Figma UI (Prototype tab -> Advanced -> Overlay).",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            sourceNodeId: z
                .string()
                .describe("Source node id (FRAME/INSTANCE/COMPONENT/GROUP etc.) that will receive the reaction."),
            destinationNodeId: z
                .string()
                .optional()
                .describe("Destination FRAME id. Required for NAVIGATE/OVERLAY/SWAP/SCROLL_TO/CHANGE_TO; omitted for BACK/CLOSE/URL."),
            trigger: z
                .enum([
                "ON_CLICK",
                "ON_HOVER",
                "ON_PRESS",
                "ON_DRAG",
                "AFTER_TIMEOUT",
                "MOUSE_ENTER",
                "MOUSE_LEAVE",
                "MOUSE_UP",
                "MOUSE_DOWN",
                "ON_KEY_DOWN",
                "ON_MEDIA_HIT",
                "ON_MEDIA_END",
            ])
                .optional()
                .default("ON_CLICK"),
            mediaHitTime: z
                .number()
                .optional()
                .describe("Required when trigger=ON_MEDIA_HIT (media time at which it fires)."),
            timeout: z
                .number()
                .optional()
                .describe("Milliseconds — required when trigger=AFTER_TIMEOUT (default 1000)."),
            mouseDelay: z
                .number()
                .optional()
                .describe("Seconds — hold-delay for MOUSE_* triggers (e.g. 0.3 = 300ms hover before firing). The Plugin API requires a delay on these triggers, so 0 is sent when omitted."),
            keyCodes: z
                .array(z.number())
                .optional()
                .describe("Required when trigger=ON_KEY_DOWN (e.g. [13]=Enter, [27]=Escape, [32]=Space)."),
            device: z
                .enum([
                "KEYBOARD",
                "XBOX_ONE",
                "PS4",
                "SWITCH_PRO",
                "UNKNOWN_CONTROLLER",
            ])
                .optional()
                .default("KEYBOARD")
                .describe("Input device for ON_KEY_DOWN."),
            action: z
                .enum([
                "NAVIGATE",
                "OVERLAY",
                "SWAP",
                "BACK",
                "CLOSE",
                "SCROLL_TO",
                "CHANGE_TO",
                "URL",
                "SET_VARIABLE",
                "SET_VARIABLE_MODE",
                "CONDITIONAL",
                "UPDATE_MEDIA_RUNTIME",
            ])
                .optional()
                .default("NAVIGATE")
                .describe("BACK action: Figma transition param'ını IGNORE eder ve önceki NAVIGATE'in yönünü otomatik ters uygular (audit'te transition: null görünür, Present modda doğru animasyon oynar)."),
            url: z.string().optional().describe("Required when action=URL."),
            openInNewTab: z
                .boolean()
                .optional()
                .describe("action=URL only: open the link in a new tab."),
            variableId: z
                .string()
                .optional()
                .describe("Required when action=SET_VARIABLE (e.g. 'VariableID:1:2')."),
            variableValue: z
                .unknown()
                .optional()
                .describe("action=SET_VARIABLE: Plugin API VariableData object ({type?, resolvedType?, value?})."),
            variableCollectionId: z
                .string()
                .optional()
                .describe("Required when action=SET_VARIABLE_MODE."),
            variableModeId: z
                .string()
                .optional()
                .describe("Required when action=SET_VARIABLE_MODE."),
            conditionalBlocks: z
                .array(z.unknown())
                .optional()
                .describe("Required when action=CONDITIONAL: Plugin API ConditionalBlock[] ({condition?: VariableData, actions: Action[]})."),
            mediaAction: z
                .enum([
                "PLAY",
                "PAUSE",
                "TOGGLE_PLAY_PAUSE",
                "MUTE",
                "UNMUTE",
                "TOGGLE_MUTE_UNMUTE",
                "SKIP_FORWARD",
                "SKIP_BACKWARD",
                "SKIP_TO",
            ])
                .optional()
                .describe("Required when action=UPDATE_MEDIA_RUNTIME. destinationNodeId (optional) is the media node; omit for the node itself."),
            amountToSkip: z
                .number()
                .optional()
                .describe("mediaAction=SKIP_FORWARD / SKIP_BACKWARD."),
            newTimestamp: z.number().optional().describe("mediaAction=SKIP_TO."),
            resetScrollPosition: z
                .boolean()
                .optional()
                .describe("NODE actions: reset the destination's scroll position."),
            resetVideoPosition: z
                .boolean()
                .optional()
                .describe("NODE actions: reset video position on the destination."),
            resetInteractiveComponents: z
                .boolean()
                .optional()
                .describe("NODE actions: reset interactive components on the destination."),
            transitionType: z
                .enum([
                "INSTANT",
                "DISSOLVE",
                "SMART_ANIMATE",
                "SCROLL_ANIMATE",
                "MOVE_IN",
                "MOVE_OUT",
                "PUSH",
                "SLIDE_IN",
                "SLIDE_OUT",
            ])
                .optional()
                .default("INSTANT")
                .describe("INSTANT -> transition: null (no Figma INSTANT type). Directional types (MOVE_IN/OUT, PUSH, SLIDE_IN/OUT) require 'direction'."),
            direction: z
                .enum(["LEFT", "RIGHT", "TOP", "BOTTOM"])
                .optional()
                .describe("Required for MOVE_IN/MOVE_OUT/PUSH/SLIDE_IN/SLIDE_OUT transitions."),
            matchLayers: z
                .boolean()
                .optional()
                .default(false)
                .describe("DirectionalTransition only (SLIDE_IN/MOVE_IN/PUSH/...) — key is REQUIRED by Figma schema (always injected, value from this param). true = smart layer morph on top of directional transition. INVALID for SMART_ANIMATE (SimpleTransition rejects it)."),
            duration: z
                .number()
                .optional()
                .default(300)
                .describe("Transition duration in ms; converted to seconds for Plugin API."),
            easing: z
                .enum([
                "EASE_IN",
                "EASE_OUT",
                "EASE_IN_AND_OUT",
                "LINEAR",
                "GENTLE",
                "QUICK",
                "BOUNCY",
                "SLOW",
                "EASE_IN_BACK",
                "EASE_OUT_BACK",
                "EASE_IN_AND_OUT_BACK",
                "CUSTOM_CUBIC_BEZIER",
                "CUSTOM_SPRING",
            ])
                .optional()
                .default("EASE_OUT"),
            easingFunctionCubicBezier: z
                .object({
                x1: z.number(),
                y1: z.number(),
                x2: z.number(),
                y2: z.number(),
            })
                .optional()
                .describe("Required when easing=CUSTOM_CUBIC_BEZIER."),
            easingFunctionSpring: z
                .object({
                mass: z.number(),
                stiffness: z.number(),
                damping: z.number(),
                initialVelocity: z.number(),
            })
                .optional()
                .describe("Required when easing=CUSTOM_SPRING."),
            preserveScrollPosition: z.boolean().optional().default(false),
            overlayRelativePosition: z
                .object({ x: z.number(), y: z.number() })
                .optional()
                .describe("OVERLAY action only — free overlay position. Requires destination frame's overlayPositionType=MANUAL (set in Figma UI)."),
            replace: z
                .boolean()
                .optional()
                .default(false)
                .describe("true: replace reactions array; false (default): append."),
        },
    }, async ({ figmaUrl, fileKey, sourceNodeId, destinationNodeId, trigger, timeout, mouseDelay, mediaHitTime, keyCodes, device, action, url, openInNewTab, variableId, variableValue, variableCollectionId, variableModeId, conditionalBlocks, mediaAction, amountToSkip, newTimestamp, resetScrollPosition, resetVideoPosition, resetInteractiveComponents, transitionType, direction, matchLayers, duration, easing, easingFunctionCubicBezier, easingFunctionSpring, preserveScrollPosition, overlayRelativePosition, replace, }) => {
        try {
            invalidateCache();
            // TS-side param validation (fail fast, before hitting the plugin).
            // Trigger / extra action / easing objects are built from the typings shapes.
            const triggerObject = buildTriggerObject({
                trigger,
                timeout,
                mouseDelay,
                keyCodes,
                device,
                mediaHitTime,
            });
            const isExtraAction = EXTRA_ACTIONS.includes(action);
            const extraActionObject = isExtraAction
                ? buildExtraActionObject({
                    action,
                    variableId,
                    variableValue,
                    variableCollectionId,
                    variableModeId,
                    conditionalBlocks,
                    mediaAction,
                    destinationId: destinationNodeId ?? null,
                    amountToSkip,
                    newTimestamp,
                })
                : null;
            const easingObject = buildEasingObject({
                easing,
                easingFunctionCubicBezier,
                easingFunctionSpring,
            });
            const directionalTypes = [
                "MOVE_IN",
                "MOVE_OUT",
                "PUSH",
                "SLIDE_IN",
                "SLIDE_OUT",
            ];
            if (directionalTypes.includes(transitionType) && !direction) {
                throw new Error(`DIRECTION_REQUIRED: transitionType=${transitionType} için direction (LEFT/RIGHT/TOP/BOTTOM) gerekli`);
            }
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            const code = `
					const src = await figma.getNodeByIdAsync(${JSON.stringify(sourceNodeId)});
					if (!src) throw new Error("SOURCE_NOT_FOUND: " + ${JSON.stringify(sourceNodeId)});
					if (typeof src.setReactionsAsync !== "function") throw new Error("UNSUPPORTED_NODE_TYPE: " + src.type);

					const NO_DEST = ["BACK","CLOSE","URL","SET_VARIABLE","SET_VARIABLE_MODE","CONDITIONAL","UPDATE_MEDIA_RUNTIME"].indexOf(${JSON.stringify(action)}) !== -1;
					let destId = null;
					if (!NO_DEST) {
						if (!${JSON.stringify(destinationNodeId || "")}) throw new Error("DESTINATION_REQUIRED: action=" + ${JSON.stringify(action)});
						const dst = await figma.getNodeByIdAsync(${JSON.stringify(destinationNodeId || "")});
						if (!dst) throw new Error("DESTINATION_NOT_FOUND: " + ${JSON.stringify(destinationNodeId || "")});
						if (${JSON.stringify(action)} === "NAVIGATE" && dst.type !== "FRAME")
							throw new Error("NAVIGATE_REQUIRES_FRAME: dst=" + dst.type);
						// v1.9.10 preflight: OVERLAY action destination frame needs overlayPositionType set in Figma UI
						// Plugin API can't write overlayPositionType/overlayBackgroundInteraction/overlayBackground (readonly).
						if (${JSON.stringify(action)} === "OVERLAY" && dst.type === "FRAME" && ("overlayPositionType" in dst) && dst.overlayPositionType === "NONE") {
							throw new Error("OVERLAY_FRAME_NOT_CONFIGURED: destinationNodeId=" + ${JSON.stringify(destinationNodeId || "")} + " Figma'da overlay olarak isaretli degil. Cozum: frame'i sec -> Prototype tab -> Advanced -> 'Overlay' ac -> Position sec. Plugin API bu ayari yazamiyor (readonly).");
						}
						destId = dst.id;
					}

					const triggerObj = ${JSON.stringify(triggerObject)};

					let actionObj;
					if (${JSON.stringify(isExtraAction)}) actionObj = ${JSON.stringify(extraActionObject)};
					else if (${JSON.stringify(action)} === "BACK") actionObj = { type: "BACK" };
					else if (${JSON.stringify(action)} === "CLOSE") actionObj = { type: "CLOSE" };
					else if (${JSON.stringify(action)} === "URL") actionObj = { type: "URL", url: ${JSON.stringify(url || "")}${openInNewTab !== undefined ? `, openInNewTab: ${openInNewTab}` : ""} };
					else {
						const navMap = { NAVIGATE: "NAVIGATE", OVERLAY: "OVERLAY", SWAP: "SWAP", SCROLL_TO: "SCROLL_TO", CHANGE_TO: "CHANGE_TO" };
						const tranType = ${JSON.stringify(transitionType)};
						const isInstant = tranType === "INSTANT";
						const isDirectional = ["MOVE_IN","MOVE_OUT","PUSH","SLIDE_IN","SLIDE_OUT"].indexOf(tranType) !== -1;
						let transitionObj = null;
						if (!isInstant) {
							transitionObj = { type: tranType, easing: ${JSON.stringify(easingObject)}, duration: ${duration} / 1000 };
							if (isDirectional) {
								transitionObj.direction = ${JSON.stringify(direction || "RIGHT")};
								// v1.9.11 fix: matchLayers key REQUIRED on DirectionalTransition (Figma schema).
								// Value can be true OR false, but the key must be present (canlı test bulgusu).
								// SMART_ANIMATE and other SimpleTransition: matchLayers NOT allowed.
								transitionObj.matchLayers = ${matchLayers};
							}
							// SMART_ANIMATE and other SimpleTransition types: do NOT inject matchLayers.
						}
						actionObj = {
							type: "NODE",
							destinationId: destId,
							navigation: navMap[${JSON.stringify(action)}],
							transition: transitionObj,
							preserveScrollPosition: ${preserveScrollPosition}
						};
						${overlayRelativePosition ? `if (${JSON.stringify(action)} === "OVERLAY") actionObj.overlayRelativePosition = ${JSON.stringify(overlayRelativePosition)};` : ""}
						${resetScrollPosition !== undefined ? `actionObj.resetScrollPosition = ${resetScrollPosition};` : ""}
						${resetVideoPosition !== undefined ? `actionObj.resetVideoPosition = ${resetVideoPosition};` : ""}
						${resetInteractiveComponents !== undefined ? `actionObj.resetInteractiveComponents = ${resetInteractiveComponents};` : ""}
						// v1.9.10 NOT: overlayCloseOnClickOutside and overlayBackgroundColor params removed
						// — FrameNode.overlayBackgroundInteraction and overlayBackground are readonly in Plugin API.
						// User must configure these in Figma UI (Prototype tab -> Advanced -> Overlay).
					}

					const reaction = { trigger: triggerObj, actions: [actionObj] };
					const current = ${replace} ? [] : ((src.reactions) || []).slice();
					current.push(reaction);
					await src.setReactionsAsync(current);
					const after = (src.reactions) || [];
					return { id: src.id, reactionsCount: after.length, trigger: triggerObj.type, action: actionObj.type, destinationId: destId, transitionType: ${JSON.stringify(transitionType)}, direction: ${JSON.stringify(direction || null)} };
				`;
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_get_prototype_connections", {
        description: "Read prototype reactions on a node subtree or the whole current page. " +
            "Read-only audit — returns trigger, action, navigation, destinationId, transition, flowStartingPoints. " +
            "Uses getReactionsAsync if available, falls back to node.reactions getter. " +
            "At least one of nodeId or pageScope=true must be provided.",
        inputSchema: {
            nodeId: z
                .string()
                .optional()
                .describe("Scans this node and its descendants."),
            pageScope: z
                .boolean()
                .optional()
                .default(false)
                .describe("true: scan the entire current page. Either nodeId or pageScope is required."),
            includeFlowStartingPoints: z.boolean().optional().default(true),
            figmaUrl: z.string().optional().describe("Figma file URL for routing."),
            fileKey: z
                .string()
                .optional()
                .describe("Target a specific connected file."),
            ...DATA_OUTPUT_SCHEMA,
        },
        annotations: { readOnlyHint: true },
    }, async ({ nodeId, pageScope, includeFlowStartingPoints, figmaUrl, fileKey, output, maxKB, }) => {
        try {
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey));
            const code = `
					if (!${JSON.stringify(nodeId || "")} && !${pageScope}) throw new Error("MISSING_SCOPE: nodeId veya pageScope=true gerekli");

					const getR = async (n) => {
						if (typeof n.getReactionsAsync === "function") return await n.getReactionsAsync();
						return n.reactions || [];
					};

					const summarize = (n, reactions) => ({
						nodeId: n.id, name: n.name, type: n.type,
						reactions: (reactions || []).map(r => ({
							trigger: r.trigger,
							actions: (r.actions || []).map(a => ({
								type: a.type,
								navigation: a.navigation || null,
								destinationId: a.destinationId || null,
								transition: a.transition ? { type: a.transition.type, direction: a.transition.direction || null, matchLayers: a.transition.matchLayers || false, easing: a.transition.easing && a.transition.easing.type, duration: a.transition.duration } : null,
								url: a.url || null,
								preserveScrollPosition: a.preserveScrollPosition || false,
								overlayRelativePosition: a.overlayRelativePosition || null
							}))
						}))
					});

					const results = [];
					const hasReactions = (n) => typeof n.setReactionsAsync === "function" || "reactions" in n;

					if (${JSON.stringify(nodeId || "")}) {
						const root = await figma.getNodeByIdAsync(${JSON.stringify(nodeId || "")});
						if (!root) throw new Error("NODE_NOT_FOUND: " + ${JSON.stringify(nodeId || "")});
						if (hasReactions(root)) {
							const r = await getR(root);
							if (r.length) results.push(summarize(root, r));
						}
						if (root.type === "PAGE" && typeof root.loadAsync === "function") await root.loadAsync();
						if ("findAll" in root) {
							const descendants = root.findAll(n => hasReactions(n));
							for (const n of descendants) {
								const r = await getR(n);
								if (r.length) results.push(summarize(n, r));
							}
						}
					} else if (${pageScope}) {
						const all = figma.currentPage.findAll(n => hasReactions(n));
						for (const n of all) {
							const r = await getR(n);
							if (r.length) results.push(summarize(n, r));
						}
					}
					const fsps = ${includeFlowStartingPoints} ? (figma.currentPage.flowStartingPoints || []) : [];
					return { connections: results, totalReactions: results.reduce((s, r) => s + r.reactions.length, 0), flowStartingPoints: fsps };
				`;
            const result = await conn.executeCodeViaUI(code, 15000);
            return toolResult(result, "figma_get_prototype_connections", {
                output,
                maxKB,
                fileHint: fileKey,
            });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_set_flow_starting_point", {
        description: "Mark a FRAME as a prototype flow starting point (shown in Figma Prototype panel). " +
            "Uses page.setFlowStartingPointsAsync if available (future API), falls back to direct assignment. " +
            "Description is stored via pluginData (Figma FlowStartingPoint shape is { nodeId, name } only).",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeId: z
                .string()
                .describe("FRAME node id to mark as a starting point."),
            name: z
                .string()
                .describe("Flow name shown in Prototype panel (e.g. 'Login Akışı')."),
            description: z.string().optional().default(""),
            replace: z
                .boolean()
                .optional()
                .default(false)
                .describe("true: replace entire array; false (default): append or update same nodeId."),
        },
    }, async ({ figmaUrl, fileKey, nodeId, name, description, replace }) => {
        try {
            invalidateCache();
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            const code = `
					const node = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
					if (!node) throw new Error("NODE_NOT_FOUND: " + ${JSON.stringify(nodeId)});
					if (node.type !== "FRAME") throw new Error("FLOW_REQUIRES_FRAME: " + node.type);
					const page = node.parent && node.parent.type === "PAGE" ? node.parent : figma.currentPage;
					const existing = (page.flowStartingPoints || []).slice();
					const entry = { nodeId: node.id, name: ${JSON.stringify(name)} };
					const idx = existing.findIndex(fsp => fsp.nodeId === node.id);
					let nextArr;
					if (${replace}) nextArr = [entry];
					else if (idx === -1) { existing.push(entry); nextArr = existing; }
					else { existing[idx] = entry; nextArr = existing; }

					if (typeof page.setFlowStartingPointsAsync === "function") {
						await page.setFlowStartingPointsAsync(nextArr);
					} else {
						page.flowStartingPoints = nextArr;
					}
					if (${JSON.stringify(description)}) node.setPluginData("flow.description", ${JSON.stringify(description)});
					return { id: node.id, name: ${JSON.stringify(name)}, total: (page.flowStartingPoints || []).length };
				`;
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_create_interaction", {
        description: "Create a variant state-change interaction on an INSTANCE/variant node (hover/press/focus -> variant). " +
            "Uses reactions API with navigation: CHANGE_TO. Target variant resolved by id or name within the same COMPONENT_SET. " +
            "Uses getMainComponentAsync for deprecation-safe main component access. " +
            "Supports INSTANT/DISSOLVE/SMART_ANIMATE/SCROLL_ANIMATE transitions (DirectionalTransition not applicable to variants).",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeId: z.string().describe("INSTANCE or variant node id."),
            trigger: z
                .enum([
                "ON_HOVER",
                "ON_PRESS",
                "MOUSE_ENTER",
                "MOUSE_LEAVE",
                "MOUSE_DOWN",
                "MOUSE_UP",
                "ON_CLICK",
                "ON_DRAG",
                "AFTER_TIMEOUT",
                "ON_KEY_DOWN",
                "ON_MEDIA_HIT",
                "ON_MEDIA_END",
            ])
                .optional()
                .default("ON_HOVER"),
            timeout: z
                .number()
                .optional()
                .describe("trigger=AFTER_TIMEOUT: milliseconds (default 1000)."),
            mouseDelay: z
                .number()
                .optional()
                .describe("MOUSE_* triggers: delay in seconds (0 is sent when omitted)."),
            keyCodes: z
                .array(z.number())
                .optional()
                .describe("Required when trigger=ON_KEY_DOWN."),
            device: z
                .enum([
                "KEYBOARD",
                "XBOX_ONE",
                "PS4",
                "SWITCH_PRO",
                "UNKNOWN_CONTROLLER",
            ])
                .optional()
                .default("KEYBOARD"),
            mediaHitTime: z
                .number()
                .optional()
                .describe("Required when trigger=ON_MEDIA_HIT."),
            targetVariantId: z.string().optional(),
            targetVariantName: z
                .string()
                .optional()
                .describe("Variant name (e.g. 'State=Hover') — resolved within the source's COMPONENT_SET."),
            transitionType: z
                .enum(["INSTANT", "DISSOLVE", "SMART_ANIMATE", "SCROLL_ANIMATE"])
                .optional()
                .default("SMART_ANIMATE")
                .describe("SMART_ANIMATE inherently matches layers — no explicit matchLayers param needed (Figma schema rejects it)."),
            duration: z.number().optional().default(150),
            easing: z
                .enum([
                "EASE_IN",
                "EASE_OUT",
                "EASE_IN_AND_OUT",
                "LINEAR",
                "GENTLE",
                "QUICK",
                "BOUNCY",
                "SLOW",
                "EASE_IN_BACK",
                "EASE_OUT_BACK",
                "EASE_IN_AND_OUT_BACK",
                "CUSTOM_CUBIC_BEZIER",
                "CUSTOM_SPRING",
            ])
                .optional()
                .default("EASE_IN"),
            easingFunctionCubicBezier: z
                .object({
                x1: z.number(),
                y1: z.number(),
                x2: z.number(),
                y2: z.number(),
            })
                .optional()
                .describe("Required when easing=CUSTOM_CUBIC_BEZIER."),
            easingFunctionSpring: z
                .object({
                mass: z.number(),
                stiffness: z.number(),
                damping: z.number(),
                initialVelocity: z.number(),
            })
                .optional()
                .describe("Required when easing=CUSTOM_SPRING."),
        },
    }, async ({ figmaUrl, fileKey, nodeId, trigger, timeout, mouseDelay, keyCodes, device, mediaHitTime, targetVariantId, targetVariantName, transitionType, duration, easing, easingFunctionCubicBezier, easingFunctionSpring, }) => {
        try {
            invalidateCache();
            const triggerObject = buildTriggerObject({
                trigger,
                timeout,
                mouseDelay,
                keyCodes,
                device,
                mediaHitTime,
            });
            const easingObject = buildEasingObject({
                easing,
                easingFunctionCubicBezier,
                easingFunctionSpring,
            });
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            const code = `
					const node = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
					if (!node) throw new Error("NODE_NOT_FOUND: " + ${JSON.stringify(nodeId)});
					if (typeof node.setReactionsAsync !== "function") throw new Error("UNSUPPORTED_NODE_TYPE: " + node.type);

					let targetId = ${JSON.stringify(targetVariantId || "")};
					if (!targetId) {
						const mc = node.type === "INSTANCE" ? await node.getMainComponentAsync() : node;
						const set = mc && mc.parent && mc.parent.type === "COMPONENT_SET" ? mc.parent : null;
						if (!set) throw new Error("NO_COMPONENT_SET");
						const match = set.children.find(c => c.name === ${JSON.stringify(targetVariantName || "")});
						if (!match) throw new Error("VARIANT_NOT_FOUND: " + ${JSON.stringify(targetVariantName || "")});
						targetId = match.id;
					}

					const tranType = ${JSON.stringify(transitionType)};
					let transitionObj = null;
					if (tranType !== "INSTANT") {
						// v1.9.10 fix: NO matchLayers for SMART_ANIMATE / DISSOLVE — Figma schema rejects it on SimpleTransition.
						transitionObj = { type: tranType, easing: ${JSON.stringify(easingObject)}, duration: ${duration} / 1000 };
					}
					const reaction = {
						trigger: ${JSON.stringify(triggerObject)},
						actions: [{
							type: "NODE",
							destinationId: targetId,
							navigation: "CHANGE_TO",
							transition: transitionObj,
							preserveScrollPosition: false
						}]
					};
					const current = (node.reactions || []).slice();
					current.push(reaction);
					await node.setReactionsAsync(current);
					const after = (node.reactions) || [];
					return { id: node.id, targetVariantId: targetId, reactionsCount: after.length };
				`;
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_set_scroll_behavior", {
        description: "Set a frame's prototype scroll settings (Figma Prototype panel > Scroll behavior). " +
            "overflowDirection: NONE/HORIZONTAL/VERTICAL/BOTH, defines the prototype scroll axis; node types FRAME, COMPONENT, INSTANCE, SLOT (COMPONENT_SET has none). " +
            "numberOfFixedChildren: N = how many children of the scrolling frame are fixed while it scrolls, counted from the top of the layer stack, i.e. the LAST N entries of children (same node types; Plugin API: 'fixed layers are not a per-layer boolean'). " +
            "scrollBehavior (SCROLLS/FIXED/STICKY_SCROLLS) is NOT a Plugin API property (typings 1.143.0); it is only applied when the node itself exposes it, otherwise the call fails with SCROLL_BEHAVIOR_UNSUPPORTED naming the node type. " +
            "The reply of numberOfFixedChildren lists fixedChildIds (the topmost = last N children), so the pinned layers can be checked. " +
            "At least one of overflowDirection, numberOfFixedChildren or scrollBehavior must be provided.",
        inputSchema: {
            ...TARGET_FILE_SCHEMA,
            nodeId: z
                .string()
                .describe("Target node id (FRAME/COMPONENT/INSTANCE/SLOT for overflowDirection and numberOfFixedChildren)."),
            overflowDirection: z
                .enum(["NONE", "HORIZONTAL", "VERTICAL", "BOTH"])
                .optional(),
            numberOfFixedChildren: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe("Number of fixed children of the scrolling frame (0 = none). Must not exceed the child count."),
            scrollBehavior: z
                .enum(["SCROLLS", "FIXED", "STICKY_SCROLLS"])
                .optional()
                .describe("Not part of the Plugin API; fails with a clear error on nodes that do not expose it."),
        },
    }, async ({ figmaUrl, fileKey, nodeId, overflowDirection, numberOfFixedChildren, scrollBehavior, }) => {
        try {
            if (!overflowDirection &&
                numberOfFixedChildren === undefined &&
                !scrollBehavior) {
                throw new Error("MISSING_PARAM: overflowDirection, numberOfFixedChildren veya scrollBehavior'dan en az biri verilmeli");
            }
            invalidateCache();
            const conn = getConnector(bridge, resolveFileKey(figmaUrl, fileKey), {
                mutating: true,
            });
            const code = buildScrollBehaviorCode({
                nodeId,
                overflowDirection,
                numberOfFixedChildren,
                scrollBehavior,
            });
            return await runGeneratedCode(conn, code, { timeout: 10000 });
        }
        catch (err) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            success: false,
                            error: err instanceof Error ? err.message : String(err),
                        }),
                    },
                ],
                isError: true,
            };
        }
    });
    server.registerTool("figma_get_rest_token_status", {
        description: "Check if a Figma REST API token is set and view rate limit usage. " +
            "tokenFingerprint (first 8 hex chars of sha256 of the token) lets two sessions tell whether they hold the same token; setBy names which client or file set it. The token itself is never returned.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
    }, async () => {
        const tokenInfo = bridge.getFigmaRestToken();
        if (!tokenInfo) {
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({
                            hasToken: false,
                            message: "No token set. Use figma_set_rest_token to add one.",
                        }),
                    },
                ],
            };
        }
        const rl = tokenInfo.rateLimit;
        let warning;
        if (rl && rl.limit > 0) {
            const pct = (rl.remaining / rl.limit) * 100;
            if (rl.remaining === 0) {
                warning = `API limiti doldu (0/${rl.limit}). Reset: ${new Date(rl.resetAt * 1000).toISOString()}`;
            }
            else if (pct <= 20) {
                warning = `API limiti düşük: ${rl.remaining}/${rl.limit} (${Math.round(pct)}%)`;
            }
        }
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify({
                        hasToken: true,
                        setAt: new Date(tokenInfo.setAt).toISOString(),
                        tokenFingerprint: tokenInfo.fingerprint,
                        ...(tokenInfo.setBy && { setBy: tokenInfo.setBy }),
                        rateLimit: rl || null,
                        ...(warning && { warning }),
                        message: warning || "Token is set. REST API tools are available.",
                    }),
                },
            ],
        };
    });
    let shuttingDown = false;
    const shutdown = async (reason) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        logger.info({ reason }, "Shutting down plugin-only MCP server...");
        // v1.10.0: stop the bridge first (its pending-request rejections are audited), then flush the log
        try {
            bridge.stop();
        }
        catch {
            /* ignore */
        }
        await closeAuditLog();
        process.exit(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    // v1.10.0: when the MCP host goes away (stdin closed) exit instead of lingering as an
    // orphan that keeps a bridge port busy
    process.stdin.on("end", () => void shutdown("stdin end"));
    process.stdin.on("close", () => void shutdown("stdin closed"));
    registerReadEverythingTools({
        server,
        getConnector: (k) => getConnector(bridge, k),
        resolveFileKey,
        decorateFor: (k) => routedCache("read-everything", {}, k).decorate,
        toolResult,
        dataDir: DATA_DIR,
        targetFileSchema: TARGET_FILE_SCHEMA,
    });
    const transport = new StdioServerTransport();
    transport.onclose = () => void shutdown("transport closed");
    await server.connect(transport);
    const actualPort = bridge.getPort();
    const autoInc = bridge.getPreferredPort() !== actualPort;
    logger.info({
        port: actualPort,
        preferredPort: bridge.getPreferredPort(),
        autoIncremented: autoInc,
    }, "F-MCP ATezer Bridge (plugin-only) MCP server running on stdio; WebSocket on port %s%s", actualPort, autoInc ? ` (auto-incremented from ${bridge.getPreferredPort()})` : "");
}
main().catch((err) => {
    logger.error({ err }, "Fatal");
    process.exit(1);
});
//# sourceMappingURL=local-plugin-only.js.map