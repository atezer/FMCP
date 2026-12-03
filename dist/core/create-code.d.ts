/**
 * Plugin-side code generators for figma_create_frame / figma_create_text /
 * figma_create_rectangle (v1.10.2). Pure string builders, unit-testable with a fake
 * `figma` object.
 *
 * Failure contract (no silent swallowing):
 *  - parentId given but missing / cannot take children → the generated code throws
 *    BEFORE anything is created (plugin answers success:false → isError upstream).
 *  - a node was created but a variable binding failed → the node stays, the code
 *    returns `bindingErrors: [{ property, variable, error }]`; the server turns that
 *    into success:true + partial:true + a one-line warning (see applyBindingErrors).
 */
export interface BindingError {
    property: string;
    variable: string;
    error: string;
}
export interface CreateFrameParams {
    name: string;
    x?: number;
    y: number;
    width: number;
    height: number;
    fillColor?: string;
    parentId?: string;
    layoutMode: string;
    paddingTop: number;
    paddingBottom: number;
    paddingLeft: number;
    paddingRight: number;
    itemSpacing: number;
    primaryAxisSizingMode: string;
    counterAxisSizingMode: string;
    primaryAxisAlignItems?: string;
    counterAxisAlignItems?: string;
    layoutWrap?: string;
    fillVariableKey?: string;
    paddingVariableKey?: string;
    itemSpacingVariableKey?: string;
    cornerRadiusVariableKey?: string;
    cornerRadius?: number;
}
export declare function buildCreateFrameCode(p: CreateFrameParams): string;
export interface CreateTextParams {
    text: string;
    x: number;
    y: number;
    name?: string;
    fontSize: number;
    fontFamily: string;
    fontStyle: string;
    fillColor?: string;
    parentId?: string;
}
export declare function buildCreateTextCode(p: CreateTextParams): string;
export interface CreateRectangleParams {
    x: number;
    y: number;
    width: number;
    height: number;
    name: string;
    fillColor?: string;
    cornerRadius?: number;
    parentId?: string;
}
export declare function buildCreateRectangleCode(p: CreateRectangleParams): string;
/**
 * Server-side shaping of a create_* result: when the plugin reports bindingErrors the
 * node exists but is not (fully) token-bound → success:true + partial:true + a warning.
 */
export declare function applyBindingErrors<T>(result: T): T | Record<string, unknown>;
//# sourceMappingURL=create-code.d.ts.map