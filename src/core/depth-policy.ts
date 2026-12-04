/**
 * Depth policy of the tree read tools (figma_get_file_data, figma_get_design_context).
 *
 * A plain read stays capped at depth 3. A read that asks for a file (`output:"file"`) or a
 * size budget (`maxKB`) may go deeper (up to 20): the plugin then runs in "deep read" mode,
 * which has a node budget and the request deadline, and reports what it cut.
 */

import { z } from "zod";

/** Depth cap of a plain read. */
export const MAX_DEPTH_PLAIN = 3;
/** Depth cap of a deep read (output:"file" or maxKB given). */
export const MAX_DEPTH_DEEP = 20;

export interface DepthClamp {
	requested: number;
	applied: number;
	reason: string;
	hint: string;
}

export interface DepthPlan {
	/** Depth to send to the plugin. */
	depth: number;
	/** True only when the plugin must run in deep-read mode (depth above the plain cap). */
	deepRead: boolean;
	/** Set when the server itself lowered the depth. */
	clamped?: DepthClamp;
}

/** zod schema of the `depth` parameter. */
export function depthSchema(defaultDepth: number) {
	return z
		.number()
		.int()
		.min(0)
		.max(MAX_DEPTH_DEEP)
		.optional()
		.default(defaultDepth)
		.describe(
			"Tree depth 0-3. With output:'file' or maxKB, up to 20; deeper reads stop at a node/time budget and report what was cut in _budgetTruncated.",
		);
}

/** Decide the depth and the deep-read flag for a request. */
export function planDepth(input: {
	depth: number;
	output?: string;
	maxKB?: number;
}): DepthPlan {
	const { depth } = input;
	if (depth <= MAX_DEPTH_PLAIN) return { depth, deepRead: false };
	const wantsBudgetedOutput =
		input.output === "file" || input.maxKB !== undefined;
	if (wantsBudgetedOutput) return { depth, deepRead: true };
	return {
		depth: MAX_DEPTH_PLAIN,
		deepRead: false,
		clamped: {
			requested: depth,
			applied: MAX_DEPTH_PLAIN,
			reason: "depth-above-3-needs-output-or-maxKB",
			hint: `depth above ${MAX_DEPTH_PLAIN} needs output:'file' or maxKB (<=250); resend with one of them for depth up to ${MAX_DEPTH_DEEP}.`,
		},
	};
}

/**
 * Put the single `depthClamped` notice on the payload. The server's own clamp wins; when the
 * plugin lowered a deep request to 3 itself (plugin older than 1.10.3), the notice says so.
 */
export function applyDepthNotice<T>(data: T, plan: DepthPlan): T {
	if (data === null || typeof data !== "object") return data;
	const rec = data as Record<string, unknown>;
	if (plan.clamped) {
		rec.depthClamped = plan.clamped;
		return data;
	}
	const fromPlugin = rec.depthClamped as
		| { requested?: unknown; applied?: unknown; reason?: unknown }
		| undefined;
	if (
		plan.deepRead &&
		fromPlugin &&
		typeof fromPlugin === "object" &&
		fromPlugin.reason === undefined &&
		fromPlugin.applied === MAX_DEPTH_PLAIN
	) {
		rec.depthClamped = {
			requested: plan.depth,
			applied: MAX_DEPTH_PLAIN,
			reason: "plugin-too-old",
			hint: "Reading deeper than 3 needs plugin >= 1.10.3; update the F-MCP plugin in Figma and reconnect it.",
		};
	}
	return data;
}

/**
 * Cache-key fields of a depth plan: the effective depth, plus what makes the payload differ
 * (a server-side clamp carries a `depthClamped` notice; a deep read is never the plain read).
 */
export function depthCacheParams(plan: DepthPlan): Record<string, unknown> {
	return {
		depth: plan.depth,
		clampedFrom: plan.clamped?.requested,
		deepRead: plan.deepRead || undefined,
	};
}
