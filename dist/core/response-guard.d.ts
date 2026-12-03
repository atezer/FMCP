/**
 * Response Guard — Shared response size protection for MCP tools.
 *
 * Prevents AI context window exhaustion by truncating large responses.
 * Used by local-plugin-only.ts to truncate large responses.
 */
export declare const RESPONSE_SIZE_THRESHOLDS: {
    readonly IDEAL_KB: 100;
    readonly WARNING_KB: 200;
    readonly CRITICAL_KB: 500;
    readonly MAX_KB: 1000;
};
/**
 * Plugin-aware size thresholds — significantly tighter than REST limits because
 * Claude chat sessions cannot tolerate single 200 KB+ responses without
 * triggering "conversation too long" errors. Used by truncatePluginResponse.
 */
export declare const PLUGIN_SIZE_THRESHOLDS: {
    readonly IDEAL_KB: 40;
    readonly WARNING_KB: 80;
    readonly CRITICAL_KB: 160;
    readonly MAX_KB: 250;
};
export interface TruncateOptions {
    maxArrayItems?: number;
    maxStringLength?: number;
    maxObjectDepth?: number;
    maxKB?: number;
}
export interface TruncateResult {
    data: unknown;
    originalSizeKB: number;
    truncatedSizeKB: number;
    wasTruncated: boolean;
    itemsRemoved: number;
    /** Structured details of what the plugin guard cut (set by truncatePluginResponse). */
    guardInfo?: PluginGuardInfo;
}
/** What truncatePluginResponse removed — feeds the `_page` marker. */
export interface PluginGuardInfo {
    /** "prune-1".."prune-4" (node tree stages), "depth-cut" (whole levels cut off the bottom) or "generic". */
    stage: string;
    /** Field names removed from nodes (e.g. boundVariables). Empty when none. */
    droppedFields: string[];
    /** Children removed from their parent arrays (stage 1). */
    nodesPruned: number;
    /** Node count before / after pruning (node trees only). */
    totalNodes?: number;
    returnedNodes?: number;
    /** First ids of pruned children, for follow-up fetches by nodeId. */
    prunedChildIds: string[];
    /** Pruned children whose id is not listed under _childrenTruncated.ids (cap reached). */
    childIdsOmitted: number;
    /** Items/strings/objects cut by generic truncation. */
    genericItemsRemoved?: number;
    /** Stage "depth-cut": the tree was cut at this node level (root = 1) ... */
    depthCutAt?: number;
    /** ... and this many nodes were removed by that cut (their ids stay in _childrenTruncated). */
    depthCutNodes?: number;
    /** Stage "generic" on a node tree: node levels left after generic truncation (the tree collapsed to this many). */
    depthCollapsedTo?: number;
}
/** Max pruned-child ids kept per parent node / in the whole tree. */
export declare const CHILD_IDS_PER_NODE_CAP = 200;
export declare const CHILD_IDS_TOTAL_CAP = 2000;
/** Size budget of all kept pruned-child ids (JSON bytes): min(this, maxKB / 2). Long instance ids (I1:2;3:4;...) made the count caps alone overshoot maxKB. */
export declare const CHILD_IDS_MAX_BYTES: number;
/** Estimate token count from data (≈1 token per 4 chars of JSON). */
export declare function estimateTokens(data: unknown): number;
/** Calculate KB size of data. */
export declare function calculateSizeKB(data: unknown): number;
/** Deep truncate any JSON value to fit within size limits. */
export declare function truncateResponse(data: unknown, opts?: TruncateOptions): TruncateResult;
/**
 * Endpoint-aware truncation for Figma REST API responses.
 * Applies smarter truncation based on known endpoint patterns.
 */
export declare function truncateRestResponse(endpoint: string, data: unknown, maxKB?: number): TruncateResult;
/**
 * Truncate a plugin tool response so it fits within Claude chat's context
 * window. Walks the wrapper envelope ({data: {document|node|...}}) and applies
 * progressive node-tree pruning. Adds a _responseGuard marker when truncated.
 *
 * @param data Raw plugin response (any shape — envelope-aware)
 * @param toolName MCP tool name for telemetry/logging
 * @param opts.maxKB Override the default WARNING_KB threshold
 */
export declare function truncatePluginResponse(data: unknown, toolName: string, opts?: {
    maxKB?: number;
}): TruncateResult;
export interface GuardOptions {
    /** Size threshold in KB (default 80, capped at PLUGIN_SIZE_THRESHOLDS.MAX_KB). */
    maxKB?: number;
    /**
     * Wrap a truncated root array as {items, _truncated, _page}. Only used when the
     * caller opted in (output/maxKB given) so old consumers still get a bare array.
     */
    wrapArray?: boolean;
}
/**
 * Guard a plugin payload for a tool response. Always leaves a truncation marker
 * when data was cut (full _responseGuard when debug, compact one otherwise) so
 * the caller never mistakes a truncated payload for the complete one.
 *
 * Additive `_page` marker (v1.10.2) carries the structured details: stage,
 * droppedFields, counts and how to get the rest. `_truncated` / `_responseGuard`
 * keep their previous shape for old consumers.
 */
export declare function guardPluginPayload(data: unknown, toolName: string, debug?: boolean, opts?: GuardOptions): unknown;
//# sourceMappingURL=response-guard.d.ts.map