/**
 * Pure helpers for bridge/plugin version diagnostics (figma_get_status,
 * figma_plugin_diagnostics). No I/O — easy to unit test.
 *
 * Several bridge versions can run side by side on one machine (one per AI session);
 * this module only REPORTS that. It never kills or shuts down another bridge.
 */
export type VersionRelation = "older" | "newer" | "same" | "unknown";
/**
 * Numeric, dot-based version comparison. A pre-release suffix ("-beta") sorts
 * before the same release; two pre-releases compare by their identifiers; "+build"
 * metadata is ignored. Returns -1 / 0 / 1, or null when either side is unparsable.
 */
export declare function compareVersions(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null;
/** How `version` relates to `reference` ("older" = `version` is older than `reference`). */
export declare function relationTo(version: string | null | undefined, reference: string): VersionRelation;
export interface StatusFileInput {
    fileKey: string | null;
    fileName: string | null;
    pluginVersion: string | null;
}
export interface StatusSiblingInput {
    port: number;
    /** null when the sibling is too old to report a version on /status. */
    version: string | null;
    clients?: number;
}
export interface StatusReportInput {
    serverVersion: string;
    port: number;
    preferredPort: number;
    listening: boolean;
    startError: string | null;
    files: StatusFileInput[];
    siblings: StatusSiblingInput[];
    /** false → the sibling probe has not finished yet, so an empty list means "not known". */
    siblingsProbed?: boolean;
}
export interface StatusReport {
    bridges: Array<{
        port: number;
        version: string | null;
        self: boolean;
        clients?: number;
    }>;
    versionReport: {
        server: string;
        /** Present only when the sibling probe had not finished (empty siblings = unknown). */
        siblingsProbed?: boolean;
        plugins: Array<{
            fileName: string | null;
            fileKey: string | null;
            version: string | null;
            relation: VersionRelation;
            /** true while the plugin's "ready" handshake has not arrived yet. */
            handshake?: boolean;
        }>;
        siblings: Array<{
            port: number;
            version: string | null;
            relation: VersionRelation;
        }>;
    };
    /** Human-readable (designer-facing) next steps; empty when everything is consistent. */
    actions: string[];
    /** Legacy single-line warning about plugin/server mismatch (kept for old consumers). */
    versionWarning?: string;
    /** Only set when the bridge is not listening; null otherwise. */
    portHint: string | null;
}
/** Build the version/sibling diagnostics shared by figma_get_status and figma_plugin_diagnostics. */
export declare function buildStatusReport(input: StatusReportInput): StatusReport;
//# sourceMappingURL=status-report.d.ts.map