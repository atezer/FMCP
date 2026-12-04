/**
 * Depth policy of the tree read tools (figma_get_file_data, figma_get_design_context).
 *
 * A plain read stays capped at depth 3. A read that asks for a file (`output:"file"`) or a
 * size budget (`maxKB`) may go deeper (up to 20): the plugin then runs in "deep read" mode,
 * which has a node budget and the request deadline, and reports what it cut.
 */
import { z } from "zod";
/** Depth cap of a plain read. */
export declare const MAX_DEPTH_PLAIN = 3;
/** Depth cap of a deep read (output:"file" or maxKB given). */
export declare const MAX_DEPTH_DEEP = 20;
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
export declare function depthSchema(defaultDepth: number): z.ZodDefault<z.ZodOptional<z.ZodNumber>>;
/** Decide the depth and the deep-read flag for a request. */
export declare function planDepth(input: {
    depth: number;
    output?: string;
    maxKB?: number;
}): DepthPlan;
/**
 * Put the single `depthClamped` notice on the payload. The server's own clamp wins; when the
 * plugin lowered a deep request to 3 itself (plugin older than 1.10.3), the notice says so.
 */
export declare function applyDepthNotice<T>(data: T, plan: DepthPlan): T;
/**
 * Cache-key fields of a depth plan: the effective depth, plus what makes the payload differ
 * (a server-side clamp carries a `depthClamped` notice; a deep read is never the plain read).
 */
export declare function depthCacheParams(plan: DepthPlan): Record<string, unknown>;
//# sourceMappingURL=depth-policy.d.ts.map