/**
 * Plugin-side code builders for tools whose generated code must run under
 * `documentAccess: "dynamic-page"` (v1.10.2). Pure string builders: every builder is
 * unit-testable (code parses, contains no sync-only API, runs against a mocked `figma`).
 *
 * The code is plain Plugin API code, so it also runs on older plugins (1.9.x).
 * Reference: @figma/plugin-typings 1.143.0.
 */
/**
 * Ids of the dynamic-page offenders (APIs that throw or are read-only under
 * `documentAccess: "dynamic-page"`) found in `code` (empty = clean). Server-generated code must
 * never contain any of them. One list with the figma_execute analyzer and the skill-example
 * test: SYNC_ONLY_APIS in code-warnings.ts (comments and string contents are ignored).
 */
export declare function findSyncOnlyApis(code: string): string[];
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
export declare function buildImportStyleCode(p: ImportStyleCodeParams): string;
/** Lists every COMPONENT / COMPONENT_SET of the file. Loads all pages first (dynamic-page). */
export declare function buildEnumerateLibraryComponentsCode(): string;
/**
 * Node types that carry `overflowDirection` / `numberOfFixedChildren`
 * (FramePrototypingMixin: FRAME, COMPONENT, INSTANCE, SLOT; COMPONENT_SET does not).
 */
export declare const OVERFLOW_NODE_TYPES: readonly ["FRAME", "COMPONENT", "INSTANCE", "SLOT"];
export interface ScrollBehaviorCodeParams {
    nodeId: string;
    overflowDirection?: string;
    numberOfFixedChildren?: number;
    scrollBehavior?: string;
}
export declare function buildScrollBehaviorCode(p: ScrollBehaviorCodeParams): string;
/** Node fields bound with node.setBoundVariable (VariableBindableNodeField + VariableBindableTextField). */
export declare const BIND_NODE_FIELDS: readonly ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing", "counterAxisSpacing", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "cornerRadius", "strokeWeight", "opacity", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight", "characters", "visible", "strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight", "gridRowGap", "gridColumnGap", "fontFamily", "fontSize", "fontStyle", "fontWeight", "letterSpacing", "lineHeight", "paragraphSpacing", "paragraphIndent"];
/** Effect fields: `effects.<field>` binds on effects[paintIndex] via setBoundVariableForEffect. */
export declare const BIND_EFFECT_FIELDS: readonly ["effects.color", "effects.radius", "effects.spread", "effects.offsetX", "effects.offsetY"];
/** Layout grid fields: `layoutGrids.<field>` binds on layoutGrids[paintIndex] via setBoundVariableForLayoutGrid. */
export declare const BIND_GRID_FIELDS: readonly ["layoutGrids.sectionSize", "layoutGrids.count", "layoutGrids.offset", "layoutGrids.gutterSize"];
export declare const BIND_PROPERTIES: readonly ["fills", "strokes", "paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing", "counterAxisSpacing", "topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "cornerRadius", "strokeWeight", "opacity", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight", "characters", "visible", "strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight", "gridRowGap", "gridColumnGap", "fontFamily", "fontSize", "fontStyle", "fontWeight", "letterSpacing", "lineHeight", "paragraphSpacing", "paragraphIndent", "effects.color", "effects.radius", "effects.spread", "effects.offsetX", "effects.offsetY", "layoutGrids.sectionSize", "layoutGrids.count", "layoutGrids.offset", "layoutGrids.gutterSize"];
export declare function buildBindVariableCode(p: {
    variableKey: string;
    nodeId: string;
    property: string;
    paintIndex: number;
}): string;
//# sourceMappingURL=plugin-code.d.ts.map