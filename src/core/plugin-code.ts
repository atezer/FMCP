/**
 * Plugin-side code builders for tools whose generated code must run under
 * `documentAccess: "dynamic-page"` (v1.10.2). Pure string builders: every builder is
 * unit-testable (code parses, contains no sync-only API, runs against a mocked `figma`).
 *
 * The code is plain Plugin API code, so it also runs on older plugins (1.9.x).
 * Reference: @figma/plugin-typings 1.143.0.
 */

import { SYNC_ONLY_APIS, scrubCode } from "./code-warnings.js";

/**
 * Ids of the dynamic-page offenders (APIs that throw or are read-only under
 * `documentAccess: "dynamic-page"`) found in `code` (empty = clean). Server-generated code must
 * never contain any of them. One list with the figma_execute analyzer and the skill-example
 * test: SYNC_ONLY_APIS in code-warnings.ts (comments and string contents are ignored).
 */
export function findSyncOnlyApis(code: string): string[] {
	const skel = scrubCode(code, true);
	return SYNC_ONLY_APIS.filter((a) => a.detect(skel)).map((a) => a.id);
}

// ────────────────────────────────────────────────────────────────────────────
// figma_import_style
// ────────────────────────────────────────────────────────────────────────────

/** Where a PAINT style is applied (a paint style can be a fill or a stroke). */
export type PaintStyleTarget = "fill" | "stroke";

export interface ImportStyleCodeParams {
	styleKey: string;
	nodeId?: string;
	/** PAINT styles only. Default "fill". */
	applyTo?: PaintStyleTarget;
}

/**
 * Imports a library style by key and optionally applies it. Applies with the *Async
 * setters (the sync property setters throw under dynamic-page):
 * TEXT → setTextStyleIdAsync, PAINT → setFillStyleIdAsync / setStrokeStyleIdAsync,
 * EFFECT → setEffectStyleIdAsync, GRID → setGridStyleIdAsync.
 */
export function buildImportStyleCode(p: ImportStyleCodeParams): string {
	const applyTo: PaintStyleTarget = p.applyTo === "stroke" ? "stroke" : "fill";
	const apply = p.nodeId
		? `
				var node = await figma.getNodeByIdAsync(${JSON.stringify(p.nodeId)});
				if (!node) throw new Error("Node not found: " + ${JSON.stringify(p.nodeId)});
				var setter = null;
				var appliedAs = null;
				if (style.type === "TEXT") { setter = "setTextStyleIdAsync"; appliedAs = "text"; }
				else if (style.type === "PAINT") {
					if (${JSON.stringify(applyTo)} === "stroke") { setter = "setStrokeStyleIdAsync"; appliedAs = "stroke"; }
					else { setter = "setFillStyleIdAsync"; appliedAs = "fill"; }
				}
				else if (style.type === "EFFECT") { setter = "setEffectStyleIdAsync"; appliedAs = "effect"; }
				else if (style.type === "GRID") { setter = "setGridStyleIdAsync"; appliedAs = "grid"; }
				if (!setter) {
					applyNote = "Style type " + style.type + " cannot be applied to a node by this tool.";
				} else if (typeof node[setter] !== "function") {
					applyNote = "Node type " + node.type + " does not support " + setter + "; style was imported but not applied.";
				} else {
					await node[setter](style.id);
					applied = true;
				}
				`
		: "";
	return `
				var style;
				try {
					style = await figma.importStyleByKeyAsync(${JSON.stringify(p.styleKey)});
				} catch (e) {
					var origMsg = e && e.message ? e.message : String(e);
					throw new Error(
						"importStyleByKeyAsync failed for key '" + ${JSON.stringify(p.styleKey)} + "'. " +
						"This API only works with PUBLISHED LIBRARY styles. " +
						"Local file styles cannot be imported this way; apply them with figma_execute using the *Async setters " +
						"(await node.setFillStyleIdAsync(localStyleId), setStrokeStyleIdAsync, setEffectStyleIdAsync, setTextStyleIdAsync, setGridStyleIdAsync). " +
						"To find library style keys, use REST API: GET /v1/files/{fileKey}/styles. " +
						"Original error: " + origMsg
					);
				}
				var applied = false;
				var applyNote = null;
				var appliedAs = null;
				${apply}
				var out = { success: true, styleId: style.id, styleName: style.name, styleType: style.type, applied: applied };
				if (appliedAs) out.appliedAs = appliedAs;
				if (applyNote) out.applyNote = applyNote;
				return out;
			`;
}

// ────────────────────────────────────────────────────────────────────────────
// figma_enumerate_library_components
// ────────────────────────────────────────────────────────────────────────────

/** Lists every COMPONENT / COMPONENT_SET of the file. Loads all pages first (dynamic-page). */
export function buildEnumerateLibraryComponentsCode(): string {
	return `
				await figma.loadAllPagesAsync();
				var items = [];
				var nodes = (typeof figma.root.findAllWithCriteria === 'function')
					? figma.root.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET'] })
					: figma.root.findAll(function(n) { return n.type === 'COMPONENT' || n.type === 'COMPONENT_SET'; });
				for (var i = 0; i < nodes.length; i++) {
					var n = nodes[i];
					if (n.type === 'COMPONENT' && n.parent && n.parent.type === 'COMPONENT_SET') continue;
					var props = null;
					if (n.type === 'COMPONENT_SET' && n.componentPropertyDefinitions) {
						props = [];
						var defs = n.componentPropertyDefinitions;
						for (var k in defs) {
							if (Object.prototype.hasOwnProperty.call(defs, k)) {
								props.push({ name: k, type: defs[k].type, variantOptions: defs[k].variantOptions || null });
							}
						}
					}
					items.push({
						name: n.name,
						key: n.key,
						kind: n.type,
						props: props,
						pageName: n.parent && n.parent.type === 'PAGE' ? n.parent.name : (n.parent && n.parent.parent && n.parent.parent.type === 'PAGE' ? n.parent.parent.name : null),
					});
				}
				return { items: items, total: items.length };
			`;
}

// ────────────────────────────────────────────────────────────────────────────
// figma_set_scroll_behavior
// ────────────────────────────────────────────────────────────────────────────

/**
 * Node types that carry `overflowDirection` / `numberOfFixedChildren`
 * (FramePrototypingMixin: FRAME, COMPONENT, INSTANCE, SLOT; COMPONENT_SET does not).
 */
export const OVERFLOW_NODE_TYPES = [
	"FRAME",
	"COMPONENT",
	"INSTANCE",
	"SLOT",
] as const;

export interface ScrollBehaviorCodeParams {
	nodeId: string;
	overflowDirection?: string;
	numberOfFixedChildren?: number;
	scrollBehavior?: string;
}

export function buildScrollBehaviorCode(p: ScrollBehaviorCodeParams): string {
	const parts: string[] = [];
	if (p.overflowDirection) {
		parts.push(`
					if (OVERFLOW_TYPES.indexOf(node.type) === -1 || !("overflowDirection" in node)) {
						throw new Error("OVERFLOW_UNSUPPORTED_NODE: " + node.type + " has no overflowDirection (supported: " + OVERFLOW_TYPES.join(", ") + ").");
					}
					node.overflowDirection = ${JSON.stringify(p.overflowDirection)};
					results.overflowDirection = node.overflowDirection;`);
	}
	if (p.numberOfFixedChildren !== undefined) {
		parts.push(`
					if (OVERFLOW_TYPES.indexOf(node.type) === -1 || !("numberOfFixedChildren" in node)) {
						throw new Error("FIXED_CHILDREN_UNSUPPORTED_NODE: " + node.type + " has no numberOfFixedChildren (supported: " + OVERFLOW_TYPES.join(", ") + ").");
					}
					var childCount = node.children ? node.children.length : 0;
					if (${p.numberOfFixedChildren} > childCount) {
						throw new Error("FIXED_CHILDREN_OUT_OF_RANGE: numberOfFixedChildren=" + ${p.numberOfFixedChildren} + " but the node has " + childCount + " children.");
					}
					node.numberOfFixedChildren = ${p.numberOfFixedChildren};
					results.numberOfFixedChildren = node.numberOfFixedChildren;
					// which layers got pinned: the topmost (last) N children
					results.fixedChildIds = (node.children || []).slice(childCount - node.numberOfFixedChildren).map(function(c) { return c.id; });`);
	}
	if (p.scrollBehavior) {
		parts.push(`
					if (!("scrollBehavior" in node)) {
						throw new Error("SCROLL_BEHAVIOR_UNSUPPORTED: " + node.type + " has no scrollBehavior property (it is not part of the Plugin API). numberOfFixedChildren on the scrolling frame is a separate setting (the LAST N children stay fixed); it does not set this property.");
					}
					node.scrollBehavior = ${JSON.stringify(p.scrollBehavior)};
					results.scrollBehavior = node.scrollBehavior;`);
	}
	return `
					const OVERFLOW_TYPES = ${JSON.stringify(OVERFLOW_NODE_TYPES)};
					const node = await figma.getNodeByIdAsync(${JSON.stringify(p.nodeId)});
					if (!node) throw new Error("NODE_NOT_FOUND: " + ${JSON.stringify(p.nodeId)});
					const results = {};
					${parts.join("\n")}
					return { id: node.id, type: node.type, ...results };
				`;
}

// ────────────────────────────────────────────────────────────────────────────
// figma_bind_variable
// ────────────────────────────────────────────────────────────────────────────

/** Node fields bound with node.setBoundVariable (VariableBindableNodeField + VariableBindableTextField). */
export const BIND_NODE_FIELDS = [
	"paddingLeft",
	"paddingRight",
	"paddingTop",
	"paddingBottom",
	"itemSpacing",
	"counterAxisSpacing",
	"topLeftRadius",
	"topRightRadius",
	"bottomLeftRadius",
	"bottomRightRadius",
	"cornerRadius",
	"strokeWeight",
	"opacity",
	"width",
	"height",
	"minWidth",
	"minHeight",
	"maxWidth",
	"maxHeight",
	"characters",
	"visible",
	"strokeTopWeight",
	"strokeRightWeight",
	"strokeBottomWeight",
	"strokeLeftWeight",
	"gridRowGap",
	"gridColumnGap",
	"fontFamily",
	"fontSize",
	"fontStyle",
	"fontWeight",
	"letterSpacing",
	"lineHeight",
	"paragraphSpacing",
	"paragraphIndent",
] as const;

/** Effect fields: `effects.<field>` binds on effects[paintIndex] via setBoundVariableForEffect. */
export const BIND_EFFECT_FIELDS = [
	"effects.color",
	"effects.radius",
	"effects.spread",
	"effects.offsetX",
	"effects.offsetY",
] as const;

/** Layout grid fields: `layoutGrids.<field>` binds on layoutGrids[paintIndex] via setBoundVariableForLayoutGrid. */
export const BIND_GRID_FIELDS = [
	"layoutGrids.sectionSize",
	"layoutGrids.count",
	"layoutGrids.offset",
	"layoutGrids.gutterSize",
] as const;

export const BIND_PROPERTIES = [
	"fills",
	"strokes",
	...BIND_NODE_FIELDS,
	...BIND_EFFECT_FIELDS,
	...BIND_GRID_FIELDS,
] as const;

export function buildBindVariableCode(p: {
	variableKey: string;
	nodeId: string;
	property: string;
	paintIndex: number;
}): string {
	const idx =
		Number.isInteger(p.paintIndex) && p.paintIndex >= 0 ? p.paintIndex : 0;
	return `
				var variable = await figma.variables.importVariableByKeyAsync(${JSON.stringify(p.variableKey)});
				var node = await figma.getNodeByIdAsync(${JSON.stringify(p.nodeId)});
				if (!node) throw new Error("Node not found: " + ${JSON.stringify(p.nodeId)});
				var prop = ${JSON.stringify(p.property)};
				if (prop === "fills" || prop === "strokes") {
					var paints = [];
					for (var i = 0; i < node[prop].length; i++) paints.push(node[prop][i]);
					if (!paints[${idx}]) throw new Error("No paint at index ${idx} on " + prop);
					var boundPaint = figma.variables.setBoundVariableForPaint(paints[${idx}], "color", variable);
					paints[${idx}] = boundPaint;
					node[prop] = paints;
				} else if (prop.indexOf("effects.") === 0) {
					var effects = [];
					for (var e = 0; e < node.effects.length; e++) effects.push(node.effects[e]);
					if (!effects[${idx}]) throw new Error("No effect at index ${idx} on " + node.type);
					effects[${idx}] = figma.variables.setBoundVariableForEffect(effects[${idx}], prop.slice(8), variable);
					node.effects = effects;
				} else if (prop.indexOf("layoutGrids.") === 0) {
					var grids = [];
					for (var g = 0; g < node.layoutGrids.length; g++) grids.push(node.layoutGrids[g]);
					if (!grids[${idx}]) throw new Error("No layout grid at index ${idx} on " + node.type);
					grids[${idx}] = figma.variables.setBoundVariableForLayoutGrid(grids[${idx}], prop.slice(12), variable);
					node.layoutGrids = grids;
				} else {
					node.setBoundVariable(prop, variable);
				}
				return { success: true, nodeId: ${JSON.stringify(p.nodeId)}, property: prop, variableName: variable.name, variableId: variable.id };
			`;
}
