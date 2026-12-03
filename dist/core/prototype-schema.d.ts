/**
 * Pure builders for the prototype write tools (figma_create_prototype_connection,
 * figma_create_interaction). Shapes follow @figma/plugin-typings 1.143.0
 * (Trigger / Action / Easing). Only what the typings settle is encoded here.
 */
/** Typings: MOUSE_UP / MOUSE_DOWN need `delay`; MOUSE_ENTER / MOUSE_LEAVE also `deprecatedVersion`. */
export declare const MOUSE_TRIGGERS: readonly ["MOUSE_UP", "MOUSE_DOWN", "MOUSE_ENTER", "MOUSE_LEAVE"];
export interface TriggerParams {
    trigger: string;
    /** AFTER_TIMEOUT, milliseconds (default 1000). */
    timeout?: number;
    /** MOUSE_* hold delay in seconds (default 0). */
    mouseDelay?: number;
    /** ON_KEY_DOWN */
    keyCodes?: number[];
    device?: string;
    /** ON_MEDIA_HIT */
    mediaHitTime?: number;
}
/** Trigger object with every field the typings require for that trigger type. */
export declare function buildTriggerObject(p: TriggerParams): Record<string, unknown>;
/** Actions that are built whole on the server (no node-navigation transition involved). */
export declare const EXTRA_ACTIONS: readonly ["SET_VARIABLE", "SET_VARIABLE_MODE", "CONDITIONAL", "UPDATE_MEDIA_RUNTIME"];
export interface ExtraActionParams {
    action: string;
    variableId?: string | null;
    variableValue?: unknown;
    variableCollectionId?: string | null;
    variableModeId?: string | null;
    conditionalBlocks?: unknown[];
    mediaAction?: string;
    /** UPDATE_MEDIA_RUNTIME target (null = the node itself). */
    destinationId?: string | null;
    amountToSkip?: number;
    newTimestamp?: number;
}
/** Action object for SET_VARIABLE, SET_VARIABLE_MODE, CONDITIONAL, UPDATE_MEDIA_RUNTIME. */
export declare function buildExtraActionObject(p: ExtraActionParams): Record<string, unknown>;
export interface EasingParams {
    easing: string;
    easingFunctionCubicBezier?: {
        x1: number;
        y1: number;
        x2: number;
        y2: number;
    };
    easingFunctionSpring?: {
        mass: number;
        stiffness: number;
        damping: number;
        initialVelocity: number;
    };
}
/** Easing object; the CUSTOM_* types need their function parameters (typings: Easing). */
export declare function buildEasingObject(p: EasingParams): Record<string, unknown>;
//# sourceMappingURL=prototype-schema.d.ts.map