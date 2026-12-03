/**
 * Response Guard — Shared response size protection for MCP tools.
 *
 * Prevents AI context window exhaustion by truncating large responses.
 * Used by local-plugin-only.ts to truncate large responses.
 */

export const RESPONSE_SIZE_THRESHOLDS = {
	IDEAL_KB: 100,
	WARNING_KB: 200,
	CRITICAL_KB: 500,
	MAX_KB: 1000,
} as const;

/**
 * Plugin-aware size thresholds — significantly tighter than REST limits because
 * Claude chat sessions cannot tolerate single 200 KB+ responses without
 * triggering "conversation too long" errors. Used by truncatePluginResponse.
 */
export const PLUGIN_SIZE_THRESHOLDS = {
	IDEAL_KB: 40,
	WARNING_KB: 80,
	CRITICAL_KB: 160,
	MAX_KB: 250,
} as const;

const DEFAULT_TRUNCATE_OPTIONS = {
	maxArrayItems: 50,
	maxStringLength: 500,
	maxObjectDepth: 3,
	maxKB: 200,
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
export const CHILD_IDS_PER_NODE_CAP = 200;
export const CHILD_IDS_TOTAL_CAP = 2000;
/** Size budget of all kept pruned-child ids (JSON bytes): min(this, maxKB / 2). Long instance ids (I1:2;3:4;...) made the count caps alone overshoot maxKB. */
export const CHILD_IDS_MAX_BYTES = 28 * 1024;

/** Estimate token count from data (≈1 token per 4 chars of JSON). */
export function estimateTokens(data: unknown): number {
	const json = typeof data === "string" ? data : JSON.stringify(data);
	return Math.ceil(json.length / 4);
}

/** Calculate KB size of data. */
export function calculateSizeKB(data: unknown): number {
	const json = typeof data === "string" ? data : JSON.stringify(data);
	return json.length / 1024;
}

/** Deep truncate any JSON value to fit within size limits. */
export function truncateResponse(
	data: unknown,
	opts?: TruncateOptions,
): TruncateResult {
	const o = { ...DEFAULT_TRUNCATE_OPTIONS, ...opts };
	const originalJson = JSON.stringify(data);
	const originalSizeKB = originalJson.length / 1024;

	if (originalSizeKB <= o.maxKB) {
		return {
			data,
			originalSizeKB,
			truncatedSizeKB: originalSizeKB,
			wasTruncated: false,
			itemsRemoved: 0,
		};
	}

	let itemsRemoved = 0;

	function truncate(
		val: unknown,
		depth: number,
		limits: {
			maxArrayItems: number;
			maxStringLength: number;
			maxObjectDepth: number;
		},
	): unknown {
		if (val === null || val === undefined) return val;
		if (typeof val === "string") {
			if (val.length > limits.maxStringLength) {
				itemsRemoved++;
				return (
					val.slice(0, limits.maxStringLength) +
					`... (${val.length - limits.maxStringLength} chars truncated)`
				);
			}
			return val;
		}
		if (typeof val === "number" || typeof val === "boolean") return val;
		if (depth >= limits.maxObjectDepth) {
			itemsRemoved++;
			return typeof val === "object" && val !== null
				? Array.isArray(val)
					? `[Array: ${val.length} items]`
					: `[Object: ${Object.keys(val as object).length} keys]`
				: val;
		}
		if (Array.isArray(val)) {
			if (val.length > limits.maxArrayItems) {
				const sliced = val
					.slice(0, limits.maxArrayItems)
					.map((v) => truncate(v, depth + 1, limits));
				const removed = val.length - limits.maxArrayItems;
				itemsRemoved += removed;
				sliced.push({
					_truncated: true,
					_message: `${removed} more items not shown`,
				} as unknown);
				return sliced;
			}
			return val.map((v) => truncate(v, depth + 1, limits));
		}
		if (typeof val === "object") {
			const obj = val as Record<string, unknown>;
			const result: Record<string, unknown> = {};
			for (const [key, v] of Object.entries(obj)) {
				result[key] = truncate(v, depth + 1, limits);
			}
			return result;
		}
		return val;
	}

	const firstLimits = {
		maxArrayItems: o.maxArrayItems,
		maxStringLength: o.maxStringLength,
		maxObjectDepth: o.maxObjectDepth,
	};
	const truncated = truncate(data, 0, firstLimits);
	const truncatedJson = JSON.stringify(truncated);
	const truncatedSizeKB = truncatedJson.length / 1024;

	// If still too large after first pass, do aggressive truncation with halved limits
	if (truncatedSizeKB > o.maxKB * 1.5) {
		itemsRemoved = 0;
		const aggressiveLimits = {
			maxArrayItems: Math.max(5, Math.floor(o.maxArrayItems / 2)),
			maxStringLength: Math.max(100, Math.floor(o.maxStringLength / 2)),
			maxObjectDepth: Math.max(2, o.maxObjectDepth - 1),
		};
		const aggressive = truncate(data, 0, aggressiveLimits);
		return {
			data: aggressive,
			originalSizeKB,
			truncatedSizeKB: JSON.stringify(aggressive).length / 1024,
			wasTruncated: true,
			itemsRemoved,
		};
	}

	return {
		data: truncated,
		originalSizeKB,
		truncatedSizeKB,
		wasTruncated: true,
		itemsRemoved,
	};
}

/**
 * Endpoint-aware truncation for Figma REST API responses.
 * Applies smarter truncation based on known endpoint patterns.
 */
export function truncateRestResponse(
	endpoint: string,
	data: unknown,
	maxKB: number = 200,
): TruncateResult {
	const originalJson = JSON.stringify(data);
	const originalSizeKB = originalJson.length / 1024;

	if (originalSizeKB <= maxKB) {
		return {
			data,
			originalSizeKB,
			truncatedSizeKB: originalSizeKB,
			wasTruncated: false,
			itemsRemoved: 0,
		};
	}

	const obj = data as Record<string, unknown>;
	let itemsRemoved = 0;

	// /v1/files/:key/comments — keep last 20 comments
	if (
		endpoint.includes("/comments") &&
		obj.comments &&
		Array.isArray(obj.comments)
	) {
		const total = obj.comments.length;
		const kept = 20;
		if (total > kept) {
			itemsRemoved = total - kept;
			const trimmed = {
				...obj,
				comments: obj.comments.slice(-kept),
				_truncated: {
					totalComments: total,
					showing: kept,
					message: `Son ${kept} yorum gösteriliyor (toplam ${total})`,
				},
			};
			const sizeKB = JSON.stringify(trimmed).length / 1024;
			return {
				data: trimmed,
				originalSizeKB,
				truncatedSizeKB: sizeKB,
				wasTruncated: true,
				itemsRemoved,
			};
		}
	}

	// /v1/files/:key/versions — keep last 10 versions
	if (
		endpoint.includes("/versions") &&
		obj.versions &&
		Array.isArray(obj.versions)
	) {
		const total = obj.versions.length;
		const kept = 10;
		if (total > kept) {
			itemsRemoved = total - kept;
			const trimmed = {
				...obj,
				versions: obj.versions.slice(0, kept),
				_truncated: {
					totalVersions: total,
					showing: kept,
					message: `Son ${kept} versiyon gösteriliyor (toplam ${total})`,
				},
			};
			const sizeKB = JSON.stringify(trimmed).length / 1024;
			return {
				data: trimmed,
				originalSizeKB,
				truncatedSizeKB: sizeKB,
				wasTruncated: true,
				itemsRemoved,
			};
		}
	}

	// /v1/files/:key — trim document children (pages)
	if (obj.document && typeof obj.document === "object") {
		const doc = obj.document as Record<string, unknown>;
		if (doc.children && Array.isArray(doc.children)) {
			const total = doc.children.length;
			const kept = 20;
			const trimmedChildren = doc.children
				.slice(0, kept)
				.map((child: unknown) => {
					if (typeof child === "object" && child !== null) {
						const c = child as Record<string, unknown>;
						// Remove nested children to save space
						const { children: _, ...rest } = c;
						return rest;
					}
					return child;
				});
			if (total > kept) itemsRemoved = total - kept;
			const trimmed = {
				...obj,
				document: { ...doc, children: trimmedChildren },
				_truncated: {
					totalPages: total,
					showing: Math.min(total, kept),
					childrenStripped: true,
				},
			};
			const sizeKB = JSON.stringify(trimmed).length / 1024;
			if (sizeKB <= maxKB * 1.5) {
				return {
					data: trimmed,
					originalSizeKB,
					truncatedSizeKB: sizeKB,
					wasTruncated: true,
					itemsRemoved,
				};
			}
		}
	}

	// Fallback: generic truncation
	return truncateResponse(data, {
		maxKB,
		maxArrayItems: 20,
		maxStringLength: 300,
		maxObjectDepth: 3,
	});
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin response guard (v1.8.0)
//
// Plugin tool responses (figma_get_design_context, figma_capture_screenshot,
// figma_execute return values, etc.) bypass truncateRestResponse. They can
// reach 500 KB+ on large frames, blowing Claude chat's context window. This
// guard applies progressive pruning — children → effects → fills → minimal —
// until the response fits under PLUGIN_SIZE_THRESHOLDS.WARNING_KB.
// ────────────────────────────────────────────────────────────────────────────

interface PluginNode {
	id?: string;
	name?: string;
	type?: string;
	children?: PluginNode[];
	childCount?: number;
	fills?: unknown;
	strokes?: unknown;
	effects?: unknown[];
	boundVariables?: unknown;
	absoluteBoundingBox?: unknown;
	[k: string]: unknown;
}

interface PruneStats {
	dropped: Map<string, number>;
	childrenPruned: number;
	idsKept: number;
	idsOmitted: number;
	/** JSON bytes of the kept ids so far and the allowed total (see CHILD_IDS_MAX_BYTES). */
	idBytes: number;
	idByteBudget: number;
	prunedChildIds: string[];
}

function newPruneStats(maxKB: number = Number.POSITIVE_INFINITY): PruneStats {
	return {
		dropped: new Map(),
		childrenPruned: 0,
		idsKept: 0,
		idsOmitted: 0,
		idBytes: 0,
		idByteBudget: Math.min(CHILD_IDS_MAX_BYTES, (maxKB * 1024) / 2),
		prunedChildIds: [],
	};
}

function dropField(
	node: Record<string, unknown>,
	key: string,
	stats?: PruneStats,
): void {
	if (!(key in node)) return;
	delete node[key];
	if (stats) stats.dropped.set(key, (stats.dropped.get(key) ?? 0) + 1);
}

function countNodes(node: PluginNode): number {
	if (!node || typeof node !== "object") return 0;
	let n = 1;
	if (Array.isArray(node.children))
		for (const c of node.children) n += countNodes(c);
	return n;
}

/**
 * Recursively prune a plugin node payload in-place, reducing detail at the
 * given stage. Higher stages drop more fields:
 *   stage 1: cap children arrays at 5; the pruned children's ids stay behind in
 *            _childrenTruncated: {count, ids, idsOmitted?} (+ the legacy numeric
 *            _childrenTruncatedCount)
 *   stage 2: drop effects, boundVariables
 *   stage 3: drop fills, strokes, absoluteBoundingBox
 *   stage 4: keep only id, name, type, children, childCount
 */
function pruneNodeTree(
	node: PluginNode,
	stage: number,
	stats?: PruneStats,
): void {
	if (!node || typeof node !== "object") return;
	// Children are capped top-down (shallowest first) so the id budget is spent on the
	// subtrees nearest the root, and markers only exist on nodes that stay in the response.
	if (stage >= 1) capChildrenTopDown(node, stats);
	dropFieldsForStage(node, stage, stats);
}

/** Breadth-first: cap every children array at 5, recording the pruned children's ids. */
function capChildrenTopDown(root: PluginNode, stats?: PruneStats): void {
	const queue: PluginNode[] = [root];
	for (let i = 0; i < queue.length; i++) {
		const node = queue[i];
		if (!node || typeof node !== "object" || !Array.isArray(node.children))
			continue;
		const rec = node as Record<string, unknown>;
		if (node.children.length > 5) {
			const removedNodes = node.children.slice(5);
			const removed = removedNodes.length;
			node.children = node.children.slice(0, 5);
			const allIds = removedNodes
				.map((c) => (c && typeof c === "object" ? c.id : undefined))
				.filter((id): id is string => typeof id === "string");
			const room = stats
				? Math.max(0, CHILD_IDS_TOTAL_CAP - stats.idsKept)
				: CHILD_IDS_PER_NODE_CAP;
			let ids = allIds.slice(0, Math.min(CHILD_IDS_PER_NODE_CAP, room));
			if (stats) {
				// byte budget: keep ids (in order) while the total stays within it
				let bytes = stats.idBytes;
				let keep = 0;
				for (const id of ids) {
					bytes += id.length + 3; // quotes + comma
					if (bytes > stats.idByteBudget) break;
					keep++;
				}
				ids = ids.slice(0, keep);
				stats.idBytes += ids.reduce((a, id) => a + id.length + 3, 0);
			}
			const marker: Record<string, unknown> = { count: removed, ids };
			if (ids.length < removed) marker.idsOmitted = removed - ids.length;
			rec._childrenTruncated = marker;
			rec._childrenTruncatedCount = removed;
			if (stats) {
				stats.childrenPruned += removed;
				stats.idsKept += ids.length;
				stats.idsOmitted += removed - ids.length;
				for (const id of ids) {
					if (stats.prunedChildIds.length < 25) stats.prunedChildIds.push(id);
				}
			}
		}
		for (const c of node.children) queue.push(c);
	}
}

function dropFieldsForStage(
	node: PluginNode,
	stage: number,
	stats?: PruneStats,
): void {
	if (!node || typeof node !== "object") return;
	const rec = node as Record<string, unknown>;
	if (Array.isArray(node.children))
		for (const c of node.children) dropFieldsForStage(c, stage, stats);
	if (stage >= 2) {
		dropField(rec, "effects", stats);
		dropField(rec, "boundVariables", stats);
	}
	if (stage >= 3) {
		dropField(rec, "fills", stats);
		dropField(rec, "strokes", stats);
		dropField(rec, "absoluteBoundingBox", stats);
	}
	if (stage >= 4) {
		const keep = new Set([
			"id",
			"name",
			"type",
			"children",
			"childCount",
			"_childrenTruncated",
			"_childrenTruncatedCount",
		]);
		for (const k of Object.keys(node)) {
			if (!keep.has(k)) dropField(rec, k, stats);
		}
	}
}

/**
 * Bytes taken by the `_childrenTruncated` markers (the id bookkeeping added in v1.10.2).
 * Stage decisions ignore them so a payload never loses fields that origin/main kept
 * because of the new bookkeeping.
 */
function markerBytes(roots: PluginNode[]): number {
	let bytes = 0;
	const walk = (n: PluginNode) => {
		if (!n || typeof n !== "object") return;
		const m = (n as Record<string, unknown>)._childrenTruncated;
		if (m !== undefined)
			bytes += JSON.stringify(m).length + '"_childrenTruncated":,'.length;
		if (Array.isArray(n.children)) for (const c of n.children) walk(c);
	};
	for (const r of roots) walk(r);
	return bytes;
}

/**
 * Truncate a plugin tool response so it fits within Claude chat's context
 * window. Walks the wrapper envelope ({data: {document|node|...}}) and applies
 * progressive node-tree pruning. Adds a _responseGuard marker when truncated.
 *
 * @param data Raw plugin response (any shape — envelope-aware)
 * @param toolName MCP tool name for telemetry/logging
 * @param opts.maxKB Override the default WARNING_KB threshold
 */
export function truncatePluginResponse(
	data: unknown,
	toolName: string,
	opts?: { maxKB?: number },
): TruncateResult {
	const maxKB = opts?.maxKB ?? PLUGIN_SIZE_THRESHOLDS.WARNING_KB;
	const originalSizeKB = calculateSizeKB(data);
	if (originalSizeKB <= maxKB) {
		return {
			data,
			originalSizeKB,
			truncatedSizeKB: originalSizeKB,
			wasTruncated: false,
			itemsRemoved: 0,
		};
	}

	// Deep clone so we don't mutate the caller's data
	let clone: unknown;
	try {
		clone = JSON.parse(JSON.stringify(data));
	} catch {
		// Fallback to generic truncation if clone fails (circular refs, BigInt, etc.)
		return truncateResponse(data, {
			maxKB,
			maxArrayItems: 10,
			maxStringLength: 200,
			maxObjectDepth: 3,
		});
	}

	// Resolve the root node(s) — envelope-aware. Only real node trees are pruned:
	// pruning a non-node root (e.g. {success, contract} or {image:{base64}}) at
	// stage 4 would delete every field and return {} (v1.9.16 fix).
	let cloneObj = clone as Record<string, unknown>;
	let candidates: PluginNode[] = resolveNodeRoots(clone);

	// Try progressive node-tree stages
	const stats = newPruneStats(maxKB);
	let depthCut: { at: number; nodes: number } | undefined;
	let totalNodes = 0;
	for (const root of candidates) totalNodes += countNodes(root);
	const buildInfo = (stage: string, generic?: number): PluginGuardInfo => {
		let returnedNodes = 0;
		for (const root of candidates) returnedNodes += countNodes(root);
		return {
			stage,
			droppedFields: [...stats.dropped.keys()],
			nodesPruned: stats.childrenPruned,
			totalNodes: candidates.length > 0 ? totalNodes : undefined,
			returnedNodes: candidates.length > 0 ? returnedNodes : undefined,
			prunedChildIds: stats.prunedChildIds,
			childIdsOmitted: stats.idsOmitted,
			genericItemsRemoved: generic,
			depthCutAt: depthCut?.at,
			depthCutNodes: depthCut?.nodes,
		};
	};
	for (let stage = 1; candidates.length > 0 && stage <= 4; stage++) {
		for (const root of candidates) pruneNodeTree(root, stage, stats);
		const sizeKB = calculateSizeKB(clone);
		// the id markers are bookkeeping on top of what origin/main returned: judge the stage
		// without them (the response may exceed maxKB by at most the id budget)
		const markerKB = markerBytes(candidates) / 1024;
		if (sizeKB - markerKB <= maxKB) {
			cloneObj._responseGuard = {
				originalSizeKB: Math.round(originalSizeKB * 10) / 10,
				truncatedSizeKB: Math.round(sizeKB * 10) / 10,
				strategy: `plugin-prune-stage-${stage}`,
				tool: toolName,
			};
			return {
				data: clone,
				originalSizeKB,
				truncatedSizeKB: sizeKB,
				wasTruncated: true,
				itemsRemoved: 0,
				guardInfo: buildInfo(`prune-${stage}`),
			};
		}
	}

	// Depth cut (v1.10.3): stages 1-4 still overshoot maxKB, so cut whole levels off the bottom
	// instead of letting generic truncation flatten every array below ~3 levels. The deepest cut
	// that fits wins; the cut children stay listed by id in _childrenTruncated.
	if (candidates.length > 0) {
		const snapshot = JSON.stringify(clone);
		const levels = treeLevels(candidates);
		for (let at = levels - 1; at >= 1; at--) {
			const trial = JSON.parse(snapshot) as unknown;
			const trialRoots = resolveNodeRoots(trial);
			const trialStats = {
				...stats,
				prunedChildIds: [...stats.prunedChildIds],
			};
			const cutNodes = cutChildrenAtLevel(trialRoots, at, trialStats);
			const sizeKB = calculateSizeKB(trial);
			if (sizeKB > maxKB) continue;
			clone = trial;
			cloneObj = trial as Record<string, unknown>;
			candidates = trialRoots;
			stats.childrenPruned = trialStats.childrenPruned;
			stats.idsKept = trialStats.idsKept;
			stats.idsOmitted = trialStats.idsOmitted;
			stats.idBytes = trialStats.idBytes;
			stats.prunedChildIds = trialStats.prunedChildIds;
			depthCut = { at, nodes: cutNodes };
			cloneObj._responseGuard = {
				originalSizeKB: Math.round(originalSizeKB * 10) / 10,
				truncatedSizeKB: Math.round(sizeKB * 10) / 10,
				strategy: "plugin-depth-cut",
				tool: toolName,
			};
			return {
				data: clone,
				originalSizeKB,
				truncatedSizeKB: sizeKB,
				wasTruncated: true,
				itemsRemoved: 0,
				guardInfo: buildInfo("depth-cut"),
			};
		}
	}

	// No node tree (or still too large): progressively tighter generic truncation
	const generic = fitGeneric(clone, maxKB);
	const strategy =
		candidates.length > 0 ? "plugin-prune-fallback-generic" : "plugin-generic";
	if (
		generic.data &&
		typeof generic.data === "object" &&
		!Array.isArray(generic.data)
	) {
		(generic.data as Record<string, unknown>)._responseGuard = {
			originalSizeKB: Math.round(originalSizeKB * 10) / 10,
			truncatedSizeKB: Math.round(generic.truncatedSizeKB * 10) / 10,
			strategy,
			tool: toolName,
		};
	}
	const info = buildInfo("generic", generic.itemsRemoved);
	if (candidates.length > 0) {
		// generic truncation turns deep `children` arrays into "[Array: n items]" strings: say how far down it still reads
		const left = treeLevels(resolveNodeRoots(generic.data));
		if (left > 0 && left < treeLevels(candidates)) info.depthCollapsedTo = left;
	}
	return {
		...generic,
		originalSizeKB,
		guardInfo: info,
	};
}

/** The root node(s) of a plugin payload — envelope-aware (see truncatePluginResponse). */
function resolveNodeRoots(clone: unknown): PluginNode[] {
	const out: PluginNode[] = [];
	if (!clone || typeof clone !== "object") return out;
	const obj = clone as Record<string, unknown>;
	const dataField = obj.data as Record<string, unknown> | undefined;
	if (isNodeLike(dataField?.document))
		out.push(dataField?.document as PluginNode);
	if (isNodeLike(dataField?.node)) out.push(dataField?.node as PluginNode);
	if (isNodeLike(obj.document)) out.push(obj.document as PluginNode);
	if (isNodeLike(obj.node)) out.push(obj.node as PluginNode);
	if (out.length === 0 && isNodeLike(clone) && Array.isArray(obj.children))
		out.push(clone as PluginNode);
	return out;
}

/** Deepest node level over the roots (a root alone = 1; only `children` arrays count). */
function treeLevels(roots: PluginNode[]): number {
	const level = (n: PluginNode): number => {
		if (!n || typeof n !== "object") return 0;
		let deepest = 0;
		if (Array.isArray(n.children))
			for (const c of n.children) deepest = Math.max(deepest, level(c));
		return 1 + deepest;
	};
	let max = 0;
	for (const r of roots) max = Math.max(max, level(r));
	return max;
}

/**
 * Remove the children of every node at `level` (root = 1), keeping their ids under
 * `_childrenTruncated: {count, ids, idsOmitted?}` (merged with a marker stage 1 left) within the
 * per-node, total and byte id budgets. Returns how many nodes were removed.
 */
function cutChildrenAtLevel(
	roots: PluginNode[],
	level: number,
	stats: PruneStats,
): number {
	// Pass 1: detach the children of every node at `level`, remembering their ids. The counters
	// from stages 1-4 also count ids that sat in the subtrees being deleted here, so pass 2
	// rebuilds them from the markers that are still in the tree.
	const cuts: { node: PluginNode; removed: number; newIds: string[] }[] = [];
	const collect = (node: PluginNode, at: number) => {
		if (!node || typeof node !== "object" || !Array.isArray(node.children))
			return;
		if (at < level) {
			for (const c of node.children) collect(c, at + 1);
			return;
		}
		if (at > level || node.children.length === 0) return;
		cuts.push({
			node,
			removed: node.children.length,
			newIds: node.children
				.map((c) => (c && typeof c === "object" ? c.id : undefined))
				.filter((id): id is string => typeof id === "string"),
		});
		delete (node as { children?: unknown }).children;
	};
	for (const r of roots) collect(r, 1);
	recountIdStats(roots, stats);

	// Pass 3: list the cut children's ids within the per-node, total and byte budgets.
	let removedTotal = 0;
	for (const { node, removed, newIds } of cuts) {
		const rec = node as Record<string, unknown>;
		const prev = rec._childrenTruncated as
			| { count?: number; ids?: string[]; idsOmitted?: number }
			| undefined;
		const prevIds = Array.isArray(prev?.ids) ? (prev?.ids as string[]) : [];
		const prevCount = typeof prev?.count === "number" ? prev.count : 0;
		const room = Math.max(
			0,
			Math.min(
				CHILD_IDS_PER_NODE_CAP - prevIds.length,
				CHILD_IDS_TOTAL_CAP - stats.idsKept,
			),
		);
		const kept: string[] = [];
		for (const id of newIds.slice(0, room)) {
			if (stats.idBytes + id.length + 3 > stats.idByteBudget) break;
			stats.idBytes += id.length + 3;
			kept.push(id);
		}
		const ids = [...prevIds, ...kept];
		const count = prevCount + removed;
		const marker: Record<string, unknown> = { count, ids };
		if (ids.length < count) marker.idsOmitted = count - ids.length;
		rec._childrenTruncated = marker;
		rec._childrenTruncatedCount = count;
		stats.idsKept += kept.length;
		removedTotal += removed;
	}
	recountIdStats(roots, stats);
	return removedTotal;
}

/**
 * Recompute the id counters (kept, bytes, omitted, sample) from the `_childrenTruncated`
 * markers that are actually present in the trees, breadth-first like stage 1 wrote them.
 */
function recountIdStats(roots: PluginNode[], stats: PruneStats): void {
	let kept = 0;
	let bytes = 0;
	let omitted = 0;
	const sample: string[] = [];
	const queue: PluginNode[] = [...roots];
	for (let i = 0; i < queue.length; i++) {
		const node = queue[i];
		if (!node || typeof node !== "object") continue;
		const m = (node as Record<string, unknown>)._childrenTruncated as
			| { ids?: unknown; idsOmitted?: unknown }
			| undefined;
		if (m && typeof m === "object") {
			const ids = Array.isArray(m.ids) ? (m.ids as string[]) : [];
			kept += ids.length;
			for (const id of ids) {
				bytes += id.length + 3;
				if (sample.length < 25) sample.push(id);
			}
			if (typeof m.idsOmitted === "number") omitted += m.idsOmitted;
		}
		if (Array.isArray(node.children))
			for (const c of node.children) queue.push(c);
	}
	stats.idsKept = kept;
	stats.idBytes = bytes;
	stats.idsOmitted = omitted;
	stats.prunedChildIds = sample;
}

/** True for objects that look like a Figma node (have a string `type`). */
function isNodeLike(v: unknown): boolean {
	return (
		!!v &&
		typeof v === "object" &&
		!Array.isArray(v) &&
		typeof (v as Record<string, unknown>).type === "string"
	);
}

/** Generic truncation with progressively tighter limits until the payload fits maxKB. */
function fitGeneric(data: unknown, maxKB: number): TruncateResult {
	const presets: TruncateOptions[] = [
		{ maxArrayItems: 50, maxStringLength: 2000, maxObjectDepth: 8 },
		{ maxArrayItems: 20, maxStringLength: 500, maxObjectDepth: 6 },
		{ maxArrayItems: 10, maxStringLength: 200, maxObjectDepth: 4 },
		{ maxArrayItems: 5, maxStringLength: 100, maxObjectDepth: 3 },
	];
	let last: TruncateResult | undefined;
	for (const p of presets) {
		last = truncateResponse(data, { ...p, maxKB });
		if (last.truncatedSizeKB <= maxKB) return last;
	}
	return last as TruncateResult;
}

export interface GuardOptions {
	/** Size threshold in KB (default 80, capped at PLUGIN_SIZE_THRESHOLDS.MAX_KB). */
	maxKB?: number;
	/**
	 * Wrap a truncated root array as {items, _truncated, _page}. Only used when the
	 * caller opted in (output/maxKB given) so old consumers still get a bare array.
	 */
	wrapArray?: boolean;
}

function buildPageMarker(
	result: TruncateResult,
	maxKB: number,
): Record<string, unknown> {
	const info = result.guardInfo;
	const page: Record<string, unknown> = {
		truncated: true,
		stage: info?.stage ?? "generic",
		originalSizeKB: Math.round(result.originalSizeKB * 10) / 10,
		returnedKB: Math.round(result.truncatedSizeKB * 10) / 10,
	};
	if (info) {
		if (info.totalNodes !== undefined) page.total = info.totalNodes;
		if (info.returnedNodes !== undefined) page.returned = info.returnedNodes;
		page.droppedFields = info.droppedFields;
		page.nodesPruned = info.nodesPruned;
		if (info.childIdsOmitted > 0) page.childIdsOmitted = info.childIdsOmitted;
		if (info.genericItemsRemoved !== undefined)
			page.itemsRemoved = info.genericItemsRemoved;
		if (info.depthCutAt !== undefined) {
			page.depthCutAt = info.depthCutAt;
			page.depthCutNodes = info.depthCutNodes;
		}
		if (info.depthCollapsedTo !== undefined)
			page.depthCollapsedTo = info.depthCollapsedTo;
	}
	const next: Record<string, unknown> = {
		output: "file",
		maxKB: PLUGIN_SIZE_THRESHOLDS.MAX_KB,
	};
	if (info && info.prunedChildIds.length > 0) {
		// a real follow-up call: figma_get_design_context takes a single nodeId
		next.followUp = {
			tool: "figma_get_design_context",
			params: { nodeId: info.prunedChildIds[0], depth: 1 },
			moreNodeIds: info.prunedChildIds.slice(1),
		};
	}
	page.next = next;
	const dropped = info && info.droppedFields.length > 0;
	page.message =
		`Yanıt ${maxKB} KB sınırı nedeniyle kırpıldı (${page.stage})` +
		(dropped
			? `; düşen alanlar: ${(info as PluginGuardInfo).droppedFields.join(", ")}`
			: "") +
		". Eksiksiz veri için output:'file' (tam JSON dosyaya yazılır) ya da maxKB (en çok 250) verin; " +
		"kırpılan çocuklar _childrenTruncated.ids ile nodeId'ye göre ayrıca istenebilir.";
	return page;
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
export function guardPluginPayload(
	data: unknown,
	toolName: string,
	debug = false,
	opts?: GuardOptions,
): unknown {
	const maxKB = Math.min(
		opts?.maxKB ?? PLUGIN_SIZE_THRESHOLDS.WARNING_KB,
		PLUGIN_SIZE_THRESHOLDS.MAX_KB,
	);
	const result = truncatePluginResponse(data, toolName, { maxKB });
	const payload = result.data;
	if (!result.wasTruncated || !payload || typeof payload !== "object") {
		return payload;
	}
	const page = buildPageMarker(result, maxKB);
	const truncatedMarker = {
		originalSizeKB: Math.round(result.originalSizeKB),
		hint: `Yanıt boyut sınırı (${maxKB} KB) nedeniyle kırpıldı. Daha dar kapsam (nodeId, depth, verbosity=summary) ile tekrar iste.`,
	};
	if (Array.isArray(payload)) {
		if (!opts?.wrapArray) return payload;
		return { items: payload, _truncated: truncatedMarker, _page: page };
	}
	const obj = { ...(payload as Record<string, unknown>) };
	if (debug) {
		obj._page = page;
		return obj;
	}
	delete obj._responseGuard;
	obj._truncated = truncatedMarker;
	obj._page = page;
	return obj;
}
