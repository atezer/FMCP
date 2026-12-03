import {
	buildEasingObject,
	buildExtraActionObject,
	buildTriggerObject,
} from "../../src/core/prototype-schema";

describe("buildTriggerObject (typings 1.143.0 shapes)", () => {
	it("MOUSE_UP / MOUSE_DOWN always carry delay", () => {
		expect(buildTriggerObject({ trigger: "MOUSE_UP" })).toEqual({ type: "MOUSE_UP", delay: 0 });
		expect(buildTriggerObject({ trigger: "MOUSE_DOWN", mouseDelay: 0.3 })).toEqual({ type: "MOUSE_DOWN", delay: 0.3 });
	});
	it("MOUSE_ENTER / MOUSE_LEAVE carry delay and deprecatedVersion", () => {
		expect(buildTriggerObject({ trigger: "MOUSE_ENTER" })).toEqual({ type: "MOUSE_ENTER", delay: 0, deprecatedVersion: false });
		expect(buildTriggerObject({ trigger: "MOUSE_LEAVE", mouseDelay: 1 })).toEqual({ type: "MOUSE_LEAVE", delay: 1, deprecatedVersion: false });
	});
	it("plain triggers stay plain; AFTER_TIMEOUT defaults to 1000", () => {
		expect(buildTriggerObject({ trigger: "ON_CLICK" })).toEqual({ type: "ON_CLICK" });
		expect(buildTriggerObject({ trigger: "ON_DRAG" })).toEqual({ type: "ON_DRAG" });
		expect(buildTriggerObject({ trigger: "AFTER_TIMEOUT" })).toEqual({ type: "AFTER_TIMEOUT", timeout: 1000 });
		expect(buildTriggerObject({ trigger: "ON_MEDIA_END" })).toEqual({ type: "ON_MEDIA_END" });
	});
	it("ON_KEY_DOWN needs keyCodes; ON_MEDIA_HIT needs mediaHitTime", () => {
		expect(() => buildTriggerObject({ trigger: "ON_KEY_DOWN" })).toThrow(/KEYCODES_REQUIRED/);
		expect(buildTriggerObject({ trigger: "ON_KEY_DOWN", keyCodes: [13] })).toEqual({ type: "ON_KEY_DOWN", device: "KEYBOARD", keyCodes: [13] });
		expect(() => buildTriggerObject({ trigger: "ON_MEDIA_HIT" })).toThrow(/MEDIA_HIT_TIME_REQUIRED/);
		expect(buildTriggerObject({ trigger: "ON_MEDIA_HIT", mediaHitTime: 2 })).toEqual({ type: "ON_MEDIA_HIT", mediaHitTime: 2 });
	});
});

describe("buildExtraActionObject", () => {
	it("SET_VARIABLE / SET_VARIABLE_MODE", () => {
		expect(buildExtraActionObject({ action: "SET_VARIABLE", variableId: "VariableID:1:2", variableValue: { type: "BOOLEAN", value: true } })).toEqual({ type: "SET_VARIABLE", variableId: "VariableID:1:2", variableValue: { type: "BOOLEAN", value: true } });
		expect(() => buildExtraActionObject({ action: "SET_VARIABLE" })).toThrow(/VARIABLE_ID_REQUIRED/);
		expect(buildExtraActionObject({ action: "SET_VARIABLE_MODE", variableCollectionId: "c", variableModeId: "m" })).toEqual({ type: "SET_VARIABLE_MODE", variableCollectionId: "c", variableModeId: "m" });
		expect(() => buildExtraActionObject({ action: "SET_VARIABLE_MODE", variableCollectionId: "c" })).toThrow(/VARIABLE_MODE_REQUIRED/);
	});
	it("CONDITIONAL needs blocks", () => {
		const blocks = [{ actions: [{ type: "BACK" }] }];
		expect(buildExtraActionObject({ action: "CONDITIONAL", conditionalBlocks: blocks })).toEqual({ type: "CONDITIONAL", conditionalBlocks: blocks });
		expect(() => buildExtraActionObject({ action: "CONDITIONAL", conditionalBlocks: [] })).toThrow(/CONDITIONAL_BLOCKS_REQUIRED/);
	});
	it("UPDATE_MEDIA_RUNTIME variants", () => {
		expect(buildExtraActionObject({ action: "UPDATE_MEDIA_RUNTIME", mediaAction: "PLAY" })).toEqual({ type: "UPDATE_MEDIA_RUNTIME", destinationId: null, mediaAction: "PLAY" });
		expect(buildExtraActionObject({ action: "UPDATE_MEDIA_RUNTIME", mediaAction: "SKIP_FORWARD", amountToSkip: 5, destinationId: "1:2" })).toEqual({ type: "UPDATE_MEDIA_RUNTIME", destinationId: "1:2", mediaAction: "SKIP_FORWARD", amountToSkip: 5 });
		expect(() => buildExtraActionObject({ action: "UPDATE_MEDIA_RUNTIME", mediaAction: "SKIP_TO" })).toThrow(/NEW_TIMESTAMP_REQUIRED/);
		expect(buildExtraActionObject({ action: "UPDATE_MEDIA_RUNTIME", mediaAction: "SKIP_TO", newTimestamp: 3 })).toMatchObject({ newTimestamp: 3 });
		expect(() => buildExtraActionObject({ action: "UPDATE_MEDIA_RUNTIME" })).toThrow(/MEDIA_ACTION_REQUIRED/);
	});
});

describe("buildEasingObject", () => {
	it("plain easing is just the type (unchanged)", () => {
		expect(buildEasingObject({ easing: "EASE_OUT" })).toEqual({ type: "EASE_OUT" });
		expect(buildEasingObject({ easing: "EASE_IN_AND_OUT_BACK" })).toEqual({ type: "EASE_IN_AND_OUT_BACK" });
	});
	it("CUSTOM_* need their function parameters", () => {
		expect(() => buildEasingObject({ easing: "CUSTOM_CUBIC_BEZIER" })).toThrow(/EASING_FUNCTION_REQUIRED/);
		expect(buildEasingObject({ easing: "CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier: { x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 } })).toEqual({ type: "CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier: { x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 } });
		expect(() => buildEasingObject({ easing: "CUSTOM_SPRING" })).toThrow(/EASING_FUNCTION_REQUIRED/);
		const spring = { mass: 1, stiffness: 100, damping: 15, initialVelocity: 0 };
		expect(buildEasingObject({ easing: "CUSTOM_SPRING", easingFunctionSpring: spring })).toEqual({ type: "CUSTOM_SPRING", easingFunctionSpring: spring });
	});
});
