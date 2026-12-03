/**
 * Pure helpers for the "complete data on demand" contract (v1.10.2).
 *
 * - output:"file" / maxKB handling for large read results
 * - honest scope / total / pagination fields for list-like tools
 * - mode selection for variable comparisons
 * - cache metadata
 *
 * Everything here is free of I/O except writeDataFile, which only writes under
 * the directory it is given.
 */
export type DataOutput = "inline" | "file";
/** Clamp a caller-supplied maxKB to [1, 250]; undefined stays undefined. */
export declare function resolveMaxKB(maxKB?: number): number | undefined;
/** Directory for complete-data JSON files: sibling `data/` of the screenshots folder. */
export declare function dataOutputDir(screenshotDir: string): string;
/** Keep only [A-Za-z0-9_-], cap the length. No dots, slashes or user path segments survive. */
export declare function safeFileSegment(value: string | undefined, max?: number): string;
/** Top-level keys with counts, so the caller knows what is in the file without reading it. */
export declare function summarizeTopLevel(data: unknown): Record<string, unknown>;
/** Retention of output:"file" results: files older than this are deleted on the next write. */
export declare const DATA_DIR_MAX_AGE_MS: number;
/** ... and the directory is kept under this many bytes (oldest files go first). */
export declare const DATA_DIR_MAX_BYTES: number;
/**
 * Bounded retention for the data directory. Only regular files directly inside `dir` whose
 * name matches what writeDataFile produces are ever touched (no recursion, no symlinks,
 * nothing outside `dir`). Returns the number of files deleted. Never throws.
 */
export declare function pruneDataDir(dir: string, opts?: {
    maxAgeMs?: number;
    maxBytes?: number;
    now?: number;
}): number;
/**
 * Write the COMPLETE, unguarded payload as JSON under `dir` (mode 0600).
 * The file name is built only from sanitized segments plus a random suffix.
 */
export declare function writeDataFile(data: unknown, toolName: string, dir: string, hint?: string): {
    filePath: string;
    sizeKB: number;
    summary: Record<string, unknown>;
};
/** File extensions writeDataBytes accepts (all of them are covered by the retention pattern). */
export type DataFileExt = "json" | "png" | "jpg" | "gif" | "webp" | "bin";
/**
 * Shared writer for the data directory: same directory mode (0700), file mode (0600),
 * retention (pruneDataDir) and name rules (sanitized segments + random suffix) for
 * JSON and for binary payloads such as decoded image bytes.
 */
export declare function writeDataBytes(content: string | Buffer, ext: DataFileExt, toolName: string, dir: string, hint?: string): {
    filePath: string;
    sizeBytes: number;
};
export interface FinalizeOptions {
    debug?: boolean;
    output?: DataOutput;
    maxKB?: number;
    /** Directory for output:"file" (see dataOutputDir). */
    dataDir: string;
    /** Short label for the file name (e.g. fileKey); sanitized. */
    hint?: string;
}
/**
 * The single place that turns a plugin payload into a tool response payload.
 * No output/maxKB → exactly the pre-existing guardPluginPayload behaviour.
 */
export declare function finalizePluginPayload(data: unknown, toolName: string, opts: FinalizeOptions): unknown;
/** Mark a cached response: `_cache: {hit:true, ageMs}`. Non-objects are returned untouched. */
export declare function withCacheMeta<T>(payload: T, ageMs: number): T;
/** True when a getVariablesFromPluginUI payload actually carries variable data. */
export declare function variablesLoaded(vars: unknown): boolean;
export declare const VARIABLES_NOT_LOADED_HINT = "De\u011Fi\u015Fkenler y\u00FCklenemedi. figma_refresh_variables \u00E7a\u011F\u0131r\u0131p tekrar deneyin; sorun s\u00FCrerse eklentiyi yeniden ba\u015Flat\u0131n.";
export declare function scopeOf(currentPageOnly: boolean): "currentPage" | "file";
/**
 * D2: which counts decide the "blank file" verdict. A current-page count of zero
 * proves nothing about the file, so the caller must supply the whole-file count
 * (allPages) before a blank verdict is allowed; without it no verdict is given.
 */
export declare function summaryDecision(out: {
    currentPageOnly: boolean;
    components: number;
    componentSets: number;
    variableCollections: unknown[];
}, allPages: {
    components: number;
    componentSets: number;
} | null | undefined): {
    decisionInput: Record<string, unknown> | null;
    otherPages?: {
        components: number;
        componentSets: number;
    };
};
export declare function buildComponentSearchResult(input: {
    list: Array<{
        id?: string;
        name?: string;
        key?: string;
        type?: string;
    }>;
    currentPageOnly: boolean;
    limit?: number;
    offset?: number;
    /** The plugin stopped scanning at its own limit (more components exist). */
    scanTruncated?: boolean;
}): Record<string, unknown>;
/** Shape of the plugin's component listing (only what the search needs). */
export interface ComponentScanPayload {
    data?: {
        components?: Array<Record<string, any>>;
        componentSets?: Array<Record<string, any>>;
        truncatedByLimit?: boolean;
    };
}
/**
 * figma_search_components core. The plugin is ALWAYS asked for the complete scope (no limit):
 * it cuts at `limit` in document order while the server orders [components, componentSets],
 * so a limit-sized scan would give a different list for every offset (lost and duplicated
 * items). `limit` / `offset` are only a window over ONE stable list built here.
 * `scanCache` (optional, only for whole-file scans) lets pages after the first reuse that list.
 * If the full scan times out the plugin is asked again with offset+limit (old behaviour):
 * the reply is then `truncated:true` with no `total`.
 * Returns null when the plugin sent no data.
 */
export declare function runComponentSearch(fetchComponents: (o: {
    currentPageOnly: boolean;
    limit?: number;
}) => Promise<ComponentScanPayload>, p: {
    currentPageOnly: boolean;
    query?: string;
    limit?: number;
    offset?: number;
}, scanCache?: ComponentScanCache): Promise<Record<string, unknown> | null>;
/** Short-lived holder for the stable full component list of one routed file (see runComponentSearch). */
export interface ComponentScanCache {
    get(): ComponentScanPayload | null;
    set(v: ComponentScanPayload): void;
}
/**
 * A plugin reply `{success:false, error, networkStalled?, ...}` becomes an Error whose message is the
 * plugin's text and whose networkStalled / api / waitedMs / restFallback properties carry the structured
 * fields, so `isScanTimeout` (and the fallback behind it) sees the flag. Any other reply passes through.
 */
export declare function throwIfPluginFailure<T>(reply: T): T;
/**
 * True when a full component scan ran out of time: the structured flag networkStalled:true (checked
 * first), or, for an older plugin that sends only text, the bridge/UI "timed out" and the plugin's
 * "Figma did not answer in time" messages.
 */
export declare function isScanTimeout(e: unknown): boolean;
export declare const LIBRARY_SCAN_BUDGET_MS = 24000;
/**
 * Plugin-side code for figma_get_library_variables.
 *
 * Default cost is the pre-1.10.2 one: the scan stops as soon as the `offset..offset+limit`
 * window is filled and ONE more match proves there is more (then: truncated, totalAtLeast,
 * next.offset; no total). `countAll:true` (opt-in) scans every collection and reports the
 * exact total. The time budget is checked before each collection (leaving room for the
 * slowest collection seen so far) and again after each fetch; when it runs out the reply
 * says scanIncomplete and `next` resumes at the first unscanned collection (fromCollection).
 * `now` is only for tests (the generated code reads Date.now()).
 */
export declare function buildLibraryVariablesCode(opts: {
    query?: string;
    collectionName?: string;
    libraryName?: string;
    limit: number;
    offset?: number;
    budgetMs?: number;
    /** Scan every collection and report the exact total (slower). */
    countAll?: boolean;
    /** Resume index into the (filtered) collection list; offset is then relative to it. */
    fromCollection?: number;
}): string;
interface ModeVariable {
    id?: string;
    name?: string;
    variableCollectionId?: string;
    valuesByMode?: Record<string, unknown>;
}
/** Figma serializes modes as { modeId, name }; older server types used { id, name }. Both are read. */
export interface ModeEntry {
    modeId?: string;
    id?: string;
    name?: string;
}
interface ModeCollection {
    id: string;
    defaultModeId?: string;
    modes?: ModeEntry[];
}
/** Mode id of a mode entry (`modeId` from the plugin, `id` tolerated). */
export declare function modeIdOf(m: ModeEntry): string | undefined;
/**
 * Value of a variable for the requested mode (name, case-insensitive, or id).
 * Without `requestedMode` it is the collection's default mode (defaultModeId), or the
 * first mode when the collection does not say. `modeName` / `modeId` are the mode actually
 * used; `fallback` is true when the requested mode does not exist in the variable's
 * collection and the default one was used.
 */
export declare function pickModeValue(v: ModeVariable, collections: Map<string, ModeCollection>, requestedMode?: string): {
    value: unknown;
    modeName?: string;
    modeId?: string;
    fallback: boolean;
};
export interface AliasResolution {
    /** Final value after following VARIABLE_ALIAS links (an alias object when unresolved). */
    value: unknown;
    /** Names (or ids when unknown) of the variables followed, nearest first. */
    aliasChain: string[];
    /** Set when the chain could not be followed to a concrete value. */
    unresolved?: "missing" | "cycle" | "depth";
}
/**
 * Follow alias links to a concrete value. Same collection: same mode id. Another collection:
 * the mode with the same NAME (mode ids differ between collections), else that collection's
 * default mode, else its first mode. Composed colors ({color, opacity}) get their alias
 * parts resolved too. Never throws; cycles and missing targets are reported.
 */
export declare function resolveAliasValue(value: unknown, origin: {
    collectionId?: string;
    modeId?: string;
    modeName?: string;
}, variablesById: Map<string, ModeVariable>, collections: Map<string, ModeCollection>, maxDepth?: number): AliasResolution;
/** Distinct mode names across all collections. */
export declare function allModeNames(collections: Iterable<ModeCollection>): string[];
/** Same as the first-mode slice of get_token_browser summary, but counts what was left out. */
export declare function firstModeSlice(valuesByMode: unknown): {
    valuesByMode: unknown;
    modesOmitted: number;
};
/**
 * figma_export_nodes: a hint when EVERY node of an SVG_STRING export failed. exportAsync
 * returns a string for SVG_STRING and the plugin (<= 1.10.1) base64-encodes bytes, so each node
 * fails although nothing is wrong with the nodes. Undefined when the hint does not apply.
 */
export declare function exportFailureHint(format: string | undefined, exported: number, failed: number): string | undefined;
/**
 * figma_export_nodes: the per-node result the AI receives. `svg` (the SVG text of an SVG_STRING
 * export) must be forwarded: dropping it made an SVG_STRING export look successful but empty.
 */
export declare function mapExportResults(results: Array<{
    nodeId: string;
    name?: string;
    format?: string;
    base64?: string;
    svg?: string;
    byteLength?: number;
    error?: string;
}>): Array<Record<string, unknown>>;
export {};
//# sourceMappingURL=data-access.d.ts.map