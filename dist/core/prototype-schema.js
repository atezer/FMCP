/**
 * Pure builders for the prototype write tools (figma_create_prototype_connection,
 * figma_create_interaction). Shapes follow @figma/plugin-typings 1.143.0
 * (Trigger / Action / Easing). Only what the typings settle is encoded here.
 */
/** Typings: MOUSE_UP / MOUSE_DOWN need `delay`; MOUSE_ENTER / MOUSE_LEAVE also `deprecatedVersion`. */
export const MOUSE_TRIGGERS = [
    "MOUSE_UP",
    "MOUSE_DOWN",
    "MOUSE_ENTER",
    "MOUSE_LEAVE",
];
/** Trigger object with every field the typings require for that trigger type. */
export function buildTriggerObject(p) {
    const t = p.trigger;
    switch (t) {
        case "AFTER_TIMEOUT":
            return { type: t, timeout: p.timeout ?? 1000 };
        case "ON_KEY_DOWN":
            if (!p.keyCodes || p.keyCodes.length === 0) {
                throw new Error("KEYCODES_REQUIRED: trigger=ON_KEY_DOWN için keyCodes (en az 1 tuş kodu) gerekli");
            }
            return {
                type: t,
                device: p.device ?? "KEYBOARD",
                keyCodes: p.keyCodes,
            };
        case "MOUSE_UP":
        case "MOUSE_DOWN":
            return { type: t, delay: p.mouseDelay ?? 0 };
        case "MOUSE_ENTER":
        case "MOUSE_LEAVE":
            return { type: t, delay: p.mouseDelay ?? 0, deprecatedVersion: false };
        case "ON_MEDIA_HIT":
            if (p.mediaHitTime === undefined || !Number.isFinite(p.mediaHitTime)) {
                throw new Error("MEDIA_HIT_TIME_REQUIRED: trigger=ON_MEDIA_HIT için mediaHitTime gerekli");
            }
            return { type: t, mediaHitTime: p.mediaHitTime };
        default:
            return { type: t };
    }
}
/** Actions that are built whole on the server (no node-navigation transition involved). */
export const EXTRA_ACTIONS = [
    "SET_VARIABLE",
    "SET_VARIABLE_MODE",
    "CONDITIONAL",
    "UPDATE_MEDIA_RUNTIME",
];
const MEDIA_ACTIONS_SIMPLE = [
    "PLAY",
    "PAUSE",
    "TOGGLE_PLAY_PAUSE",
    "MUTE",
    "UNMUTE",
    "TOGGLE_MUTE_UNMUTE",
];
/** Action object for SET_VARIABLE, SET_VARIABLE_MODE, CONDITIONAL, UPDATE_MEDIA_RUNTIME. */
export function buildExtraActionObject(p) {
    switch (p.action) {
        case "SET_VARIABLE": {
            if (!p.variableId) {
                throw new Error("VARIABLE_ID_REQUIRED: action=SET_VARIABLE için variableId gerekli");
            }
            const o = {
                type: "SET_VARIABLE",
                variableId: p.variableId,
            };
            if (p.variableValue !== undefined)
                o.variableValue = p.variableValue;
            return o;
        }
        case "SET_VARIABLE_MODE":
            if (!p.variableCollectionId || !p.variableModeId) {
                throw new Error("VARIABLE_MODE_REQUIRED: action=SET_VARIABLE_MODE için variableCollectionId ve variableModeId gerekli");
            }
            return {
                type: "SET_VARIABLE_MODE",
                variableCollectionId: p.variableCollectionId,
                variableModeId: p.variableModeId,
            };
        case "CONDITIONAL":
            if (!Array.isArray(p.conditionalBlocks) ||
                p.conditionalBlocks.length === 0) {
                throw new Error("CONDITIONAL_BLOCKS_REQUIRED: action=CONDITIONAL için conditionalBlocks (en az 1 blok: { condition?, actions }) gerekli");
            }
            return { type: "CONDITIONAL", conditionalBlocks: p.conditionalBlocks };
        case "UPDATE_MEDIA_RUNTIME": {
            const m = p.mediaAction;
            if (!m) {
                throw new Error("MEDIA_ACTION_REQUIRED: action=UPDATE_MEDIA_RUNTIME için mediaAction gerekli");
            }
            const dest = p.destinationId === undefined ? null : p.destinationId;
            if (MEDIA_ACTIONS_SIMPLE.includes(m)) {
                return {
                    type: "UPDATE_MEDIA_RUNTIME",
                    destinationId: dest,
                    mediaAction: m,
                };
            }
            if (m === "SKIP_FORWARD" || m === "SKIP_BACKWARD") {
                if (p.amountToSkip === undefined) {
                    throw new Error(`AMOUNT_TO_SKIP_REQUIRED: mediaAction=${m} için amountToSkip gerekli`);
                }
                return {
                    type: "UPDATE_MEDIA_RUNTIME",
                    destinationId: dest,
                    mediaAction: m,
                    amountToSkip: p.amountToSkip,
                };
            }
            if (m === "SKIP_TO") {
                if (p.newTimestamp === undefined) {
                    throw new Error("NEW_TIMESTAMP_REQUIRED: mediaAction=SKIP_TO için newTimestamp gerekli");
                }
                return {
                    type: "UPDATE_MEDIA_RUNTIME",
                    destinationId: dest,
                    mediaAction: m,
                    newTimestamp: p.newTimestamp,
                };
            }
            throw new Error(`MEDIA_ACTION_INVALID: ${m}`);
        }
        default:
            throw new Error(`NOT_AN_EXTRA_ACTION: ${p.action}`);
    }
}
/** Easing object; the CUSTOM_* types need their function parameters (typings: Easing). */
export function buildEasingObject(p) {
    if (p.easing === "CUSTOM_CUBIC_BEZIER") {
        if (!p.easingFunctionCubicBezier) {
            throw new Error("EASING_FUNCTION_REQUIRED: easing=CUSTOM_CUBIC_BEZIER için easingFunctionCubicBezier {x1,y1,x2,y2} gerekli");
        }
        return {
            type: "CUSTOM_CUBIC_BEZIER",
            easingFunctionCubicBezier: p.easingFunctionCubicBezier,
        };
    }
    if (p.easing === "CUSTOM_SPRING") {
        if (!p.easingFunctionSpring) {
            throw new Error("EASING_FUNCTION_REQUIRED: easing=CUSTOM_SPRING için easingFunctionSpring {mass,stiffness,damping,initialVelocity} gerekli");
        }
        return {
            type: "CUSTOM_SPRING",
            easingFunctionSpring: p.easingFunctionSpring,
        };
    }
    return { type: p.easing };
}
//# sourceMappingURL=prototype-schema.js.map