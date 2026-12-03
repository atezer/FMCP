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
export function makeCacheKey(
	toolName: string,
	params: Record<string, unknown>,
	routed?: RoutedFile | null,
): string {
	const sortedEntries = Object.entries(params)
		.filter(([_, v]) => v !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	const route = routed ? (routed.fileKey ?? routed.clientId) : "";
	return `${toolName}::${route}::${JSON.stringify(sortedEntries)}`;
}

/**
 * When several files are connected and the caller gave no target, say which file
 * answered. Returns the payload unchanged otherwise (or when it is not a plain object).
 */
export function attachRoutedTo<T>(
	payload: T,
	opts: {
		explicitTarget: boolean;
		connectedFileKeys: Array<string | null>;
		routed: RoutedFile | null;
	},
): T {
	if (opts.explicitTarget || !opts.routed) return payload;
	const distinct = new Set(opts.connectedFileKeys.filter((k) => !!k));
	if (distinct.size <= 1) return payload;
	if (payload === null || typeof payload !== "object" || Array.isArray(payload))
		return payload;
	return {
		...(payload as Record<string, unknown>),
		_routedTo: {
			fileName: opts.routed.fileName,
			fileKey: opts.routed.fileKey,
		},
	} as T;
}
