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

import { hexToRgbLiteral } from "./color-utils.js";

export interface BindingError {
	property: string;
	variable: string;
	error: string;
}

/** Code that aborts (before any node exists) when parentId is unusable. */
function parentGuard(parentId: string | undefined): string {
	if (!parentId) return "";
	const notFound = JSON.stringify(
		`parentId "${parentId}" bulunamadı; hiçbir node oluşturulmadı.`,
	);
	const noChildren = JSON.stringify(
		`parentId "${parentId}" çocuk kabul etmiyor; hiçbir node oluşturulmadı. Frame, group, component veya sayfa ID'si ver.`,
	);
	return `
					const parent = await figma.getNodeByIdAsync(${JSON.stringify(parentId)});
					if (!parent) throw new Error(${notFound});
					if (!('appendChild' in parent)) throw new Error(${noChildren});
					`;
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

/** One variable binding in a try/catch that records the failure instead of only logging it. */
function bindingBlock(
	property: string,
	variableKey: string,
	varName: string,
	body: string,
): string {
	return `
					try {
						const ${varName} = await figma.variables.importVariableByKeyAsync(${JSON.stringify(variableKey)});
						${body}
					} catch (bindErr) {
						const bindMsg = (bindErr && bindErr.message) ? bindErr.message : String(bindErr);
						console.warn('[figma_create_frame] ${property} binding failed:', bindMsg);
						_bindingErrors.push({ property: ${JSON.stringify(property)}, variable: ${JSON.stringify(variableKey)}, error: bindMsg });
					}
					`;
}

export function buildCreateFrameCode(p: CreateFrameParams): string {
	const autoPosition = p.x === undefined && !p.parentId;
	const useAutoLayout = p.layoutMode !== "NONE";
	// GRID: itemSpacing / axis alignment / wrap are HORIZONTAL|VERTICAL only (typings 1.143.0);
	// the gap goes to gridRowGap + gridColumnGap instead.
	const isGrid = p.layoutMode === "GRID";
	return `
					const _bindingErrors = [];
					${parentGuard(p.parentId)}
					${
						autoPosition
							? `
					let posX = 0;
					const children = figma.currentPage.children;
					if (children.length > 0) {
						let maxX = 0;
						children.forEach(c => {
							const right = c.x + c.width;
							if (right > maxX) maxX = right;
						});
						posX = maxX + 100;
					}
					`
							: `let posX = ${p.x ?? 0};`
					}
					const frame = figma.createFrame();
					try {
					frame.name = ${JSON.stringify(p.name)};
					frame.x = posX; frame.y = ${p.y};
					frame.resize(${p.width}, ${p.height});
					${
						useAutoLayout
							? `
					frame.layoutMode = ${JSON.stringify(p.layoutMode)};
					frame.paddingTop = ${p.paddingTop};
					frame.paddingBottom = ${p.paddingBottom};
					frame.paddingLeft = ${p.paddingLeft};
					frame.paddingRight = ${p.paddingRight};
					${isGrid ? `frame.gridRowGap = ${p.itemSpacing};\n					frame.gridColumnGap = ${p.itemSpacing};` : `frame.itemSpacing = ${p.itemSpacing};`}
					frame.primaryAxisSizingMode = ${JSON.stringify(p.primaryAxisSizingMode)};
					frame.counterAxisSizingMode = ${JSON.stringify(p.counterAxisSizingMode)};
					${!isGrid && p.primaryAxisAlignItems ? `frame.primaryAxisAlignItems = ${JSON.stringify(p.primaryAxisAlignItems)};` : ""}
					${!isGrid && p.counterAxisAlignItems ? `frame.counterAxisAlignItems = ${JSON.stringify(p.counterAxisAlignItems)};` : ""}
					${!isGrid && p.layoutWrap ? `frame.layoutWrap = ${JSON.stringify(p.layoutWrap)};` : ""}
					`
							: ""
					}
					${p.cornerRadius != null ? `frame.cornerRadius = ${p.cornerRadius};` : ""}
					// v1.8.1: DS token binding takes precedence over hardcoded values
					${
						p.fillVariableKey
							? bindingBlock(
									"fill",
									p.fillVariableKey,
									"fillVar",
									`const baseFill = { type: 'SOLID', color: { r: 1, g: 1, b: 1 }, opacity: 1 };
						const boundFill = figma.variables.setBoundVariableForPaint(baseFill, 'color', fillVar);
						frame.fills = [boundFill];`,
								)
							: p.fillColor
								? `frame.fills = [{ type: 'SOLID', color: ${hexToRgbLiteral(p.fillColor)} }];`
								: ""
					}
					${
						p.paddingVariableKey
							? bindingBlock(
									"padding",
									p.paddingVariableKey,
									"padVar",
									`frame.setBoundVariable('paddingTop', padVar);
						frame.setBoundVariable('paddingBottom', padVar);
						frame.setBoundVariable('paddingLeft', padVar);
						frame.setBoundVariable('paddingRight', padVar);`,
								)
							: ""
					}
					${
						p.itemSpacingVariableKey
							? bindingBlock(
									"itemSpacing",
									p.itemSpacingVariableKey,
									"gapVar",
									// GRID has no itemSpacing: its gap lives in gridRowGap / gridColumnGap
									isGrid
										? `frame.setBoundVariable('gridRowGap', gapVar);
						frame.setBoundVariable('gridColumnGap', gapVar);`
										: `frame.setBoundVariable('itemSpacing', gapVar);`,
								)
							: ""
					}
					${
						p.cornerRadiusVariableKey
							? bindingBlock(
									"cornerRadius",
									p.cornerRadiusVariableKey,
									"radVar",
									`frame.setBoundVariable('topLeftRadius', radVar);
						frame.setBoundVariable('topRightRadius', radVar);
						frame.setBoundVariable('bottomLeftRadius', radVar);
						frame.setBoundVariable('bottomRightRadius', radVar);`,
								)
							: ""
					}
					${p.parentId ? "parent.appendChild(frame);" : ""}
					const boundCount = frame.boundVariables ? Object.keys(frame.boundVariables).length : 0;
					const _res = { id: frame.id, name: frame.name, width: frame.width, height: frame.height, x: frame.x, y: frame.y, layoutMode: frame.layoutMode, boundVariableCount: boundCount };
					if (_bindingErrors.length > 0) _res.bindingErrors = _bindingErrors;
					return _res;
					} catch (_createErr) { try { frame.remove(); } catch (_rm) {} throw _createErr; }
				`;
}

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

export function buildCreateTextCode(p: CreateTextParams): string {
	return `
					${parentGuard(p.parentId)}
					// Font first: a missing font must not leave an empty text node behind
					await figma.loadFontAsync({ family: ${JSON.stringify(p.fontFamily)}, style: ${JSON.stringify(p.fontStyle)} });
					const node = figma.createText();
					try {
					node.characters = ${JSON.stringify(p.text)};
					node.name = ${JSON.stringify(p.name || p.text.slice(0, 30))};
					node.x = ${p.x}; node.y = ${p.y};
					node.fontSize = ${p.fontSize};
					${p.fillColor ? `node.fills = [{ type: 'SOLID', color: ${hexToRgbLiteral(p.fillColor)} }];` : ""}
					${p.parentId ? "parent.appendChild(node);" : ""}
					return { id: node.id, name: node.name, characters: node.characters };
					} catch (_createErr) { try { node.remove(); } catch (_rm) {} throw _createErr; }
				`;
}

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

export function buildCreateRectangleCode(p: CreateRectangleParams): string {
	return `
					${parentGuard(p.parentId)}
					const rect = figma.createRectangle();
					try {
					rect.name = ${JSON.stringify(p.name)};
					rect.x = ${p.x}; rect.y = ${p.y};
					rect.resize(${p.width}, ${p.height});
					${p.fillColor ? `rect.fills = [{ type: 'SOLID', color: ${hexToRgbLiteral(p.fillColor)} }];` : ""}
					${p.cornerRadius !== undefined ? `rect.cornerRadius = ${p.cornerRadius};` : ""}
					${p.parentId ? "parent.appendChild(rect);" : ""}
					return { id: rect.id, name: rect.name };
					} catch (_createErr) { try { rect.remove(); } catch (_rm) {} throw _createErr; }
				`;
}

/**
 * Server-side shaping of a create_* result: when the plugin reports bindingErrors the
 * node exists but is not (fully) token-bound → success:true + partial:true + a warning.
 */
export function applyBindingErrors<T>(result: T): T | Record<string, unknown> {
	if (!result || typeof result !== "object") return result;
	const r = result as Record<string, unknown>;
	// The plugin wraps the code's return value: {success, result:{…}, resultAnalysis, …}.
	// bindingErrors therefore sits in r.result; a flat object is still accepted.
	const inner =
		r.result && typeof r.result === "object" && !Array.isArray(r.result)
			? (r.result as Record<string, unknown>)
			: r;
	const errs = inner.bindingErrors;
	if (!Array.isArray(errs) || errs.length === 0) return result;
	const props = [
		...new Set(errs.map((e) => String((e as BindingError).property))),
	].join(", ");
	return {
		...r,
		partial: true,
		warning: `Node oluşturuldu ama ${errs.length} token bağlaması başarısız (${props}); bu özellikler DS değişkenine bağlı DEĞİL. Değişken anahtarlarını kontrol edip bağlamayı tekrar dene (node silinmedi).`,
	};
}
