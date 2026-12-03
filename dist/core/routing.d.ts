/**
 * Pure helpers for response-cache keys and routing transparency (v1.10.2).
 */
export interface RoutedFile {
    clientId: string;
    fileKey: string | null;
    fileName: string | null;
}
/**
 * Stable cache key from tool name + params (keys sorted, undefined dropped).
 * `routed` is the file the request is ACTUALLY routed to: an explicit fileKey is
 * not enough — a call without fileKey goes to the most recently connected file,
 * which can change between two calls.
 */
export declare function makeCacheKey(toolName: string, params: Record<string, unknown>, routed?: RoutedFile | null): string;
/**
 * When several files are connected and the caller gave no target, say which file
 * answered. Returns the payload unchanged otherwise (or when it is not a plain object).
 */
export declare function attachRoutedTo<T>(payload: T, opts: {
    explicitTarget: boolean;
    connectedFileKeys: Array<string | null>;
    routed: RoutedFile | null;
}): T;
//# sourceMappingURL=routing.d.ts.map