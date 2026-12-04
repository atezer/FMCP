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
import type { PluginBridgeConnector } from "../core/plugin-bridge-connector.js";
/**
 * First plugin release that answers these messages. A fixed literal on purpose: it must NOT follow
 * FMCP_VERSION, or it would rise with every release although these tools only need plugin >= 1.10.2.
 * Raise it by hand only when a new plugin message is added.
 */
export declare const READ_EVERYTHING_MIN_PLUGIN_VERSION = "1.10.2";
/** Largest image the server asks the plugin to transfer (WebSocket cap is 100 MiB; base64 adds ~34%). */
export declare const IMAGE_FILE_MAX_BYTES: number;
/** Default / maximum inline size (KB of base64) for figma_get_image_bytes output:"inline". */
export declare const IMAGE_INLINE_DEFAULT_KB = 64;
export declare const IMAGE_INLINE_MAX_KB = 250;
type ReadMethod = "getNodeJson" | "getImageBytes" | "getSelection" | "getAnnotations" | "getDevResources" | "getMeasurements" | "getTextSegments" | "getPluginData" | "getReactions";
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
    toolResult: (data: unknown, toolName: string, opts?: {
        skipGuard?: boolean;
        output?: DataOutput;
        maxKB?: number;
        decorate?: <T>(p: T) => T;
        fileHint?: string;
    }) => {
        content: Array<{
            type: "text";
            text: string;
        }>;
    };
    /** Data directory (same one output:"file" JSON uses). */
    dataDir: string;
    /** Shared figmaUrl / fileKey routing params. */
    targetFileSchema: Record<string, z.ZodTypeAny>;
}
export type ReadErrorCategory = "PLUGIN_OUTDATED" | "TIMEOUT" | "NETWORK_STALLED" | "CONNECTION" | "INVALID_PARAMS" | "TOO_LARGE" | "PLUGIN_ERROR" | "BAD_REPLY" | "FILE_WRITE";
/**
 * Turn a plugin reply into either the reply (success) or an error payload.
 * Never lets an empty / non-object reply through as success.
 */
export declare function interpretReply(method: ReadMethod, reply: unknown, 
/** Server-side hint fields merged into a plugin tooLarge refusal (plugin fields win). */
tooLargeExtra?: Record<string, unknown>): {
    ok: true;
    data: Record<string, unknown>;
} | {
    ok: false;
    error: Record<string, unknown>;
};
export declare function categorizeThrown(method: ReadMethod, msg: string, err?: unknown): Record<string, unknown>;
export declare function registerReadEverythingTools(deps: ReadEverythingDeps): void;
export {};
//# sourceMappingURL=read-everything.d.ts.map