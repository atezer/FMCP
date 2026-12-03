/**
 * Mock "host objects" for the plugin tests.
 *
 * Real Figma nodes, styles and variables are host objects: Object.keys() only
 * returns ["id"], every other field lives behind a (non-enumerable) getter and
 * must be read by name. These helpers build objects that behave the same, so a
 * test fails when the plugin enumerates instead of reading by name.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** A value wrapped in `getter(fn)` becomes a real getter (re-evaluated on every read). */
export function getter(fn: () => unknown): { __getter: () => unknown } {
	return { __getter: fn };
}

/** Object whose ONLY enumerable key is "id" (like a Figma host object). */
export function host(fields: Record<string, unknown>): Any {
	const o: Any = {};
	for (const key of Object.keys(fields)) {
		const v = fields[key] as Any;
		if (v && typeof v === "object" && typeof v.__getter === "function") {
			Object.defineProperty(o, key, { get: v.__getter, enumerable: false, configurable: true });
		} else {
			Object.defineProperty(o, key, { value: v, enumerable: key === "id", writable: true, configurable: true });
		}
	}
	return o;
}

let counter = 100;

/** Scene-node host mock; `type` may be any string (including node types the plugin has never seen). */
export function hostNode(type: string, fields: Record<string, unknown> = {}): Any {
	counter++;
	return host({
		id: `${counter}:1`,
		type,
		name: `${type.toLowerCase()}-${counter}`,
		removed: false,
		visible: true,
		getPluginData: () => "",
		exportAsync: async () => new Uint8Array(0),
		...fields,
	});
}

export const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
export const solid = (r = 1, g = 0, b = 0, extra: Record<string, unknown> = {}) => ({ type: "SOLID", color: { r, g, b }, opacity: 1, visible: true, ...extra });
