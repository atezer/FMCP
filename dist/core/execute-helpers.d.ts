/**
 * figma_execute helpers (v1.10.2): timeout resolution, error categorisation,
 * guarded success envelope, and a shared runner for server-generated code.
 * Pure / dependency-light so they can be unit tested without the MCP server.
 */
import { type DataOutput } from "./data-access.js";
export declare const EXECUTE_TIMEOUT_MIN_MS = 3000;
export declare const EXECUTE_TIMEOUT_DEFAULT_MS = 15000;
/** Default when the code mutates the document or imports from a library. */
export declare const EXECUTE_TIMEOUT_WRITE_MS = 30000;
export declare const EXECUTE_TIMEOUT_MAX_MS = 30000;
export interface ResolvedTimeout {
    timeoutMs: number;
    /** The caller's value, only when it was changed by clamping. */
    requested?: number;
    clamped: boolean;
    /** true when the caller gave no (valid) timeout and the default was derived from the code. */
    defaulted: boolean;
}
/**
 * Timeout for figma_execute. No value → 15000 for reads, 30000 for code that mutates the
 * document or imports from a library. A given value is clamped to [3000, 30000] and the
 * clamp is reported (never silent).
 */
export declare function resolveExecuteTimeout(code: string, requested?: number | null): ResolvedTimeout;
/** Categorize figma_execute errors for actionable user feedback. */
export declare function categorizeExecuteError(message: string, durationMs: number, timeoutMs: number): string;
export declare function getErrorHint(category: string): string;
/**
 * figma_execute never had a server-side size limit on success (only the WebSocket payload
 * cap): large results (e.g. JSON.stringify chunks read in several calls) are the established
 * way to read big data. So by default NOTHING is cut, at any size, byte for byte. A result
 * is cut only when the caller explicitly passes maxKB (any positive number), and
 * output:"file" always writes the complete result to a file.
 */
export declare function resolveExecuteMaxKB(maxKB?: number): number | undefined;
export interface ExecuteGuardOptions {
    maxKB?: number;
    output?: DataOutput;
    /** Directory for output:"file". */
    dataDir?: string;
    /** Short label for the file name; sanitized. */
    hint?: string;
}
/**
 * Guard the figma_execute success envelope. Payloads under the threshold are returned
 * untouched (same reference). Above it, top-level flags/metadata (`_…BLOCKING`,
 * `_warnings`, `_metrics`, `_nextStep`, success/error…) are split off first and only the
 * rest (the code's own result) is guarded, so BLOCKING signals can never be cut away.
 * A string result is never reduced to a stub: it is returned as a head slice of the
 * allowed size with `_page` (total / returned chars, how to get the rest).
 */
export declare function guardExecuteEnvelope(enriched: unknown, toolName?: string, opts?: ExecuteGuardOptions): unknown;
export interface GeneratedCodeRunner {
    executeCodeViaUI(code: string, timeout?: number): Promise<unknown>;
}
type McpText = {
    content: Array<{
        type: "text";
        text: string;
    }>;
    isError?: true;
};
/**
 * Run server-generated plugin code and turn the outcome into an MCP result:
 * plugin `success:false` (or a thrown bridge error) → isError + errorCategory + hint
 * (+ mayStillBeRunning on TIMEOUT); success → `{success:true, ...result}` ("spread",
 * default) or the raw result ("raw"). `shape` can post-process a successful result.
 */
export declare function runGeneratedCode(conn: GeneratedCodeRunner, code: string, opts: {
    timeout: number;
    mode?: "spread" | "raw";
    shape?: (result: unknown) => unknown;
}): Promise<McpText>;
export {};
//# sourceMappingURL=execute-helpers.d.ts.map