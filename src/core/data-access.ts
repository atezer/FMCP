/**
 * Pure helpers for the "complete data on demand" contract (v1.10.2).
 *
 * - output:"file" / maxKB handling for large read results
 * - honest scope / total / pagination fields for list-like tools
 * - mode selection for variable comparisons
 * - cache metadata
 *
 * Everything here is free of I/O except writeDataFile, which only writes under
 * the directory it is given.
 */

import { randomBytes } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	guardPluginPayload,
	PLUGIN_SIZE_THRESHOLDS,
} from "./response-guard.js";

export type DataOutput = "inline" | "file";

/** Clamp a caller-supplied maxKB to [1, 250]; undefined stays undefined. */
export function resolveMaxKB(maxKB?: number): number | undefined {
	if (maxKB === undefined || maxKB === null || !Number.isFinite(maxKB))
		return undefined;
	return Math.min(Math.max(1, maxKB), PLUGIN_SIZE_THRESHOLDS.MAX_KB);
}

/** Directory for complete-data JSON files: sibling `data/` of the screenshots folder. */
export function dataOutputDir(screenshotDir: string): string {
	return join(dirname(screenshotDir), "data");
}

/** Keep only [A-Za-z0-9_-], cap the length. No dots, slashes or user path segments survive. */
export function safeFileSegment(value: string | undefined, max = 40): string {
	return (value ?? "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, max);
}

/** Top-level keys with counts, so the caller knows what is in the file without reading it. */
export function summarizeTopLevel(data: unknown): Record<string, unknown> {
	if (Array.isArray(data)) return { type: "array", length: data.length };
	if (data === null || typeof data !== "object") return { type: typeof data };
	const entries = Object.entries(data as Record<string, unknown>);
	const top: Record<string, string> = {};
	for (const [k, v] of entries.slice(0, 40)) {
		if (Array.isArray(v)) top[k] = `array(${v.length})`;
		else if (v !== null && typeof v === "object")
			top[k] = `object(${Object.keys(v as object).length} keys)`;
		else if (typeof v === "string") top[k] = `string(${v.length} chars)`;
		else top[k] = typeof v;
	}
	const summary: Record<string, unknown> = { keys: entries.length, top };
	if (entries.length > 40) summary.keysOmitted = entries.length - 40;
	return summary;
}

/** Retention of output:"file" results: files older than this are deleted on the next write. */
export const DATA_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** ... and the directory is kept under this many bytes (oldest files go first). */
export const DATA_DIR_MAX_BYTES = 500 * 1024 * 1024;
const DATA_FILE_PATTERN = /^\d+-[A-Za-z0-9_-]*\.(json|png|jpg|gif|webp|bin)$/;

/**
 * Bounded retention for the data directory. Only regular files directly inside `dir` whose
 * name matches what writeDataFile produces are ever touched (no recursion, no symlinks,
 * nothing outside `dir`). Returns the number of files deleted. Never throws.
 */
export function pruneDataDir(
	dir: string,
	opts: { maxAgeMs?: number; maxBytes?: number; now?: number } = {},
): number {
	const maxAge = opts.maxAgeMs ?? DATA_DIR_MAX_AGE_MS;
	const maxBytes = opts.maxBytes ?? DATA_DIR_MAX_BYTES;
	const now = opts.now ?? Date.now();
	let deleted = 0;
	try {
		const files: Array<{ path: string; mtime: number; size: number }> = [];
		for (const name of readdirSync(dir)) {
			if (!DATA_FILE_PATTERN.test(name)) continue;
			const path = join(dir, name);
			const st = lstatSync(path);
			if (!st.isFile()) continue;
			files.push({ path, mtime: st.mtimeMs, size: st.size });
		}
		const remove = (f: { path: string }) => {
			try {
				unlinkSync(f.path);
				deleted++;
				return true;
			} catch {
				return false;
			}
		};
		let kept = files.filter((f) => !(now - f.mtime > maxAge && remove(f)));
		let total = kept.reduce((n, f) => n + f.size, 0);
		kept = kept.sort((a, b) => a.mtime - b.mtime);
		for (const f of kept) {
			if (total <= maxBytes) break;
			if (remove(f)) total -= f.size;
		}
	} catch {
		/* best effort */
	}
	return deleted;
}

/**
 * Write the COMPLETE, unguarded payload as JSON under `dir` (mode 0600).
 * The file name is built only from sanitized segments plus a random suffix.
 */
export function writeDataFile(
	data: unknown,
	toolName: string,
	dir: string,
	hint?: string,
): { filePath: string; sizeKB: number; summary: Record<string, unknown> } {
	const json = JSON.stringify(data);
	if (json === undefined) throw new Error("Payload is not JSON-serializable");
	const { filePath, sizeBytes } = writeDataBytes(
		json,
		"json",
		toolName,
		dir,
		hint,
	);
	return {
		filePath,
		sizeKB: Math.round((sizeBytes / 1024) * 10) / 10,
		summary: summarizeTopLevel(data),
	};
}

/** File extensions writeDataBytes accepts (all of them are covered by the retention pattern). */
export type DataFileExt = "json" | "png" | "jpg" | "gif" | "webp" | "bin";

/**
 * Shared writer for the data directory: same directory mode (0700), file mode (0600),
 * retention (pruneDataDir) and name rules (sanitized segments + random suffix) for
 * JSON and for binary payloads such as decoded image bytes.
 */
export function writeDataBytes(
	content: string | Buffer,
	ext: DataFileExt,
	toolName: string,
	dir: string,
	hint?: string,
): { filePath: string; sizeBytes: number } {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		/* best effort */
	}
	pruneDataDir(dir);
	const parts = [
		String(Date.now()),
		safeFileSegment(toolName),
		safeFileSegment(hint),
		randomBytes(4).toString("hex"),
	].filter(Boolean);
	const filePath = join(dir, `${parts.join("-")}.${ext}`);
	if (dirname(resolve(filePath)) !== resolve(dir))
		throw new Error("Refusing to write outside the data directory");
	writeFileSync(filePath, content, { mode: 0o600, flag: "wx" });
	try {
		chmodSync(filePath, 0o600);
	} catch {
		/* best effort */
	}
	return { filePath, sizeBytes: Buffer.byteLength(content) };
}

export interface FinalizeOptions {
	debug?: boolean;
	output?: DataOutput;
	maxKB?: number;
	/** Directory for output:"file" (see dataOutputDir). */
	dataDir: string;
	/** Short label for the file name (e.g. fileKey); sanitized. */
	hint?: string;
}

const DEPTH_NOTE_KEYS = [
	"depthClamped",
	"_depthTruncated",
	"_budgetTruncated",
] as const;

/** Top-level depth/budget cut notes of a plugin payload (also under a `data` envelope), copied verbatim. */
function depthNotesOf(data: unknown): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (!data || typeof data !== "object" || Array.isArray(data)) return out;
	const top = data as Record<string, unknown>;
	const inner =
		top.data && typeof top.data === "object" && !Array.isArray(top.data)
			? (top.data as Record<string, unknown>)
			: undefined;
	for (const k of DEPTH_NOTE_KEYS) {
		const v = top[k] !== undefined ? top[k] : inner?.[k];
		if (v !== undefined) out[k] = v;
	}
	return out;
}

/**
 * The single place that turns a plugin payload into a tool response payload.
 * No output/maxKB → exactly the pre-existing guardPluginPayload behaviour.
 */
export function finalizePluginPayload(
	data: unknown,
	toolName: string,
	opts: FinalizeOptions,
): unknown {
	const maxKB = resolveMaxKB(opts.maxKB);
	if (opts.output === "file") {
		try {
			const written = writeDataFile(data, toolName, opts.dataDir, opts.hint);
			const notes = depthNotesOf(data);
			const cut = Object.keys(notes).length > 0;
			return {
				success: true,
				output: "file",
				filePath: written.filePath,
				sizeKB: written.sizeKB,
				summary: written.summary,
				...notes,
				hint: cut
					? "JSON dosyaya yazıldı (yanıtta veri yok), ancak dosyadaki veri derinlik/bütçe nedeniyle kesildi; depthClamped/_depthTruncated/_budgetTruncated notlarına bakın. Dosyayı okuyarak devam edin; kesilen düğümleri nodeId ile ayrıca isteyin ya da depth'i düşürün."
					: "Eksiksiz, kırpılmamış JSON dosyaya yazıldı (yanıtta veri yok). Dosyayı okuyarak devam edin; dosya sistemine erişiminiz yoksa maxKB (en çok 250) ya da daha dar kapsam (nodeId, depth) kullanın.",
			};
		} catch (err) {
			const guarded = guardPluginPayload(data, toolName, opts.debug, {
				maxKB,
				wrapArray: true,
			});
			const warning = `output:"file" yazılamadı (${err instanceof Error ? err.message : String(err)}); satır içi (guard'lı) yanıt döndü.`;
			if (guarded && typeof guarded === "object" && !Array.isArray(guarded))
				return {
					...(guarded as Record<string, unknown>),
					_outputWarning: warning,
				};
			return { items: guarded, _outputWarning: warning };
		}
	}
	return guardPluginPayload(data, toolName, opts.debug, {
		maxKB,
		wrapArray: opts.output !== undefined || maxKB !== undefined,
	});
}

/** Mark a cached response: `_cache: {hit:true, ageMs}`. Non-objects are returned untouched. */
export function withCacheMeta<T>(payload: T, ageMs: number): T {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload))
		return payload;
	return {
		...(payload as Record<string, unknown>),
		_cache: { hit: true, ageMs: Math.max(0, Math.round(ageMs)) },
	} as T;
}

// ────────────────────────────────────────────────────────────────────────────
// "Not loaded" detection and scope helpers (D2, D5, D6)
// ────────────────────────────────────────────────────────────────────────────

/** True when a getVariablesFromPluginUI payload actually carries variable data. */
export function variablesLoaded(vars: unknown): boolean {
	if (!vars || typeof vars !== "object") return false;
	const v = vars as Record<string, unknown>;
	if (v.success === false) return false;
	return Array.isArray(v.variables) || Array.isArray(v.variableCollections);
}

export const VARIABLES_NOT_LOADED_HINT =
	"Değişkenler yüklenemedi. figma_refresh_variables çağırıp tekrar deneyin; sorun sürerse eklentiyi yeniden başlatın.";

export function scopeOf(currentPageOnly: boolean): "currentPage" | "file" {
	return currentPageOnly ? "currentPage" : "file";
}

/**
 * D2: which counts decide the "blank file" verdict. A current-page count of zero
 * proves nothing about the file, so the caller must supply the whole-file count
 * (allPages) before a blank verdict is allowed; without it no verdict is given.
 */
export function summaryDecision(
	out: {
		currentPageOnly: boolean;
		components: number;
		componentSets: number;
		variableCollections: unknown[];
	},
	allPages: { components: number; componentSets: number } | null | undefined,
): {
	decisionInput: Record<string, unknown> | null;
	otherPages?: { components: number; componentSets: number };
} {
	const empty =
		out.components === 0 &&
		out.componentSets === 0 &&
		out.variableCollections.length === 0;
	if (!out.currentPageOnly || !empty) return { decisionInput: { ...out } };
	if (!allPages) return { decisionInput: null };
	const hasMore = allPages.components > 0 || allPages.componentSets > 0;
	return {
		decisionInput: {
			...out,
			components: allPages.components,
			componentSets: allPages.componentSets,
		},
		otherPages: hasMore ? allPages : undefined,
	};
}

// ────────────────────────────────────────────────────────────────────────────
// D3: component search result with honest totals
// ────────────────────────────────────────────────────────────────────────────

export function buildComponentSearchResult(input: {
	list: Array<{ id?: string; name?: string; key?: string; type?: string }>;
	currentPageOnly: boolean;
	limit?: number;
	offset?: number;
	/** The plugin stopped scanning at its own limit (more components exist). */
	scanTruncated?: boolean;
}): Record<string, unknown> {
	const offset = Math.max(0, Math.floor(input.offset ?? 0));
	const limit = input.limit && input.limit > 0 ? Math.floor(input.limit) : 0;
	const end = limit > 0 ? offset + limit : undefined;
	const items = input.list.slice(offset, end);
	const moreInList = end !== undefined && input.list.length > end;
	const truncated = moreInList || input.scanTruncated === true;
	const out: Record<string, unknown> = {
		success: true,
		components: items,
	};
	// total is only honest when the whole scope was scanned
	if (!input.scanTruncated) out.total = input.list.length;
	out.returned = items.length;
	out.truncated = truncated;
	out.scope = scopeOf(input.currentPageOnly);
	if (offset > 0) out.offset = offset;
	if (truncated) {
		out.next = { offset: offset + items.length };
		out.hint = input.scanTruncated
			? "Tarama limite ulaştı; daha fazla bileşen var. next.offset ile devam edin."
			: "Sonuç limit ile kesildi. next.offset ile devam edin.";
	}
	if (input.list.length === 0 && input.currentPageOnly) {
		out.hint =
			"Bu sayfada eşleşme yok; bileşenler başka sayfada olabilir. currentPageOnly:false ile tüm dosyada arayın.";
		out.next = { currentPageOnly: false };
	}
	return out;
}

/** Shape of the plugin's component listing (only what the search needs). */
export interface ComponentScanPayload {
	data?: {
		components?: Array<Record<string, any>>;
		componentSets?: Array<Record<string, any>>;
		truncatedByLimit?: boolean;
	};
}

/**
 * figma_search_components core. The plugin is ALWAYS asked for the complete scope (no limit):
 * it cuts at `limit` in document order while the server orders [components, componentSets],
 * so a limit-sized scan would give a different list for every offset (lost and duplicated
 * items). `limit` / `offset` are only a window over ONE stable list built here.
 * `scanCache` (optional, only for whole-file scans) lets pages after the first reuse that list.
 * If the full scan times out the plugin is asked again with offset+limit (old behaviour):
 * the reply is then `truncated:true` with no `total`.
 * Returns null when the plugin sent no data.
 */
export async function runComponentSearch(
	fetchComponents: (o: {
		currentPageOnly: boolean;
		limit?: number;
	}) => Promise<ComponentScanPayload>,
	p: {
		currentPageOnly: boolean;
		query?: string;
		limit?: number;
		offset?: number;
	},
	scanCache?: ComponentScanCache,
): Promise<Record<string, unknown> | null> {
	let result: ComponentScanPayload | null = scanCache?.get() ?? null;
	// Set when the full scan timed out and the old single-call (limit) behaviour was used.
	let fallback = false;
	if (!result) {
		try {
			result = throwIfPluginFailure(
				await fetchComponents({
					currentPageOnly: p.currentPageOnly,
					limit: undefined,
				}),
			);
			// only a payload the plugin did not cut at its own limit is a stable full list
			if (result?.data && result.data.truncatedByLimit !== true)
				scanCache?.set(result);
		} catch (e) {
			const limit = p.limit && p.limit > 0 ? Math.floor(p.limit) : 0;
			if (!isScanTimeout(e) || limit === 0) throw e;
			// The same stalled loadAllPagesAsync would be awaited again by the limited scan: report the
			// first failure instead of doubling the wait.
			if ((e as { api?: unknown }).api === "loadAllPagesAsync") throw e;
			// Full scan did not finish in time (huge file): previous behaviour, the plugin
			// stops at offset+limit. Never cached, never claims a total.
			fallback = true;
			result = throwIfPluginFailure(
				await fetchComponents({
					currentPageOnly: p.currentPageOnly,
					limit: Math.max(0, Math.floor(p.offset ?? 0)) + limit,
				}),
			);
		}
	}
	const data = result?.data;
	if (!data) return null;
	let list = [...(data.components || []), ...(data.componentSets || [])];
	const q = p.query?.trim().toLowerCase();
	if (q) list = list.filter((c) => (c.name || "").toLowerCase().includes(q));
	const summary = list.map((c) => ({
		id: c.id ?? c.nodeId,
		name: c.name,
		key: c.key,
		type: c.type,
	}));
	return buildComponentSearchResult({
		list: summary,
		currentPageOnly: p.currentPageOnly,
		limit: p.limit,
		offset: Math.max(0, Math.floor(p.offset ?? 0)),
		// total is only claimed when the scan really was complete
		scanTruncated: fallback || data.truncatedByLimit === true,
	});
}

/** Short-lived holder for the stable full component list of one routed file (see runComponentSearch). */
export interface ComponentScanCache {
	get(): ComponentScanPayload | null;
	set(v: ComponentScanPayload): void;
}

/**
 * A plugin reply `{success:false, error, networkStalled?, ...}` becomes an Error whose message is the
 * plugin's text and whose networkStalled / api / waitedMs / restFallback properties carry the structured
 * fields, so `isScanTimeout` (and the fallback behind it) sees the flag. Any other reply passes through.
 */
export function throwIfPluginFailure<T>(reply: T): T {
	if (
		reply &&
		typeof reply === "object" &&
		(reply as { success?: unknown }).success === false
	) {
		const r = reply as Record<string, unknown>;
		const err = new Error(
			typeof r.error === "string" ? r.error : "Plugin reported failure",
		) as Error & Record<string, unknown>;
		if (r.networkStalled === true) err.networkStalled = true;
		if (typeof r.api === "string") err.api = r.api;
		if (typeof r.waitedMs === "number") err.waitedMs = r.waitedMs;
		if (typeof r.restFallback === "string") err.restFallback = r.restFallback;
		throw err;
	}
	return reply;
}

/**
 * True when a full component scan ran out of time: the structured flag networkStalled:true (checked
 * first), or, for an older plugin that sends only text, the bridge/UI "timed out" and the plugin's
 * "Figma did not answer in time" messages.
 */
export function isScanTimeout(e: unknown): boolean {
	if (e && typeof e === "object") {
		const o = e as { networkStalled?: unknown; fmcpExtra?: unknown };
		if (o.networkStalled === true) return true;
		const extra = o.fmcpExtra as
			| { networkStalled?: unknown }
			| null
			| undefined;
		if (extra && extra.networkStalled === true) return true;
	}
	return /timed out|did not answer in time/i.test(
		e instanceof Error ? e.message : String(e),
	);
}

// ────────────────────────────────────────────────────────────────────────────
// D4: library variable scan that always counts everything
// ────────────────────────────────────────────────────────────────────────────

export const LIBRARY_SCAN_BUDGET_MS = 24000;

/**
 * Plugin-side code for figma_get_library_variables.
 *
 * Default cost is the pre-1.10.2 one: the scan stops as soon as the `offset..offset+limit`
 * window is filled and ONE more match proves there is more (then: truncated, totalAtLeast,
 * next.offset; no total). `countAll:true` (opt-in) scans every collection and reports the
 * exact total. The time budget is checked before each collection (leaving room for the
 * slowest collection seen so far) and again after each fetch; when it runs out the reply
 * says scanIncomplete and `next` resumes at the first unscanned collection (fromCollection).
 * `now` is only for tests (the generated code reads Date.now()).
 */
export function buildLibraryVariablesCode(opts: {
	query?: string;
	collectionName?: string;
	libraryName?: string;
	limit: number;
	offset?: number;
	budgetMs?: number;
	/** Scan every collection and report the exact total (slower). */
	countAll?: boolean;
	/** Resume index into the (filtered) collection list; offset is then relative to it. */
	fromCollection?: number;
}): string {
	const limit = Math.max(1, Math.floor(opts.limit));
	const offset = Math.max(0, Math.floor(opts.offset ?? 0));
	const from = Math.max(0, Math.floor(opts.fromCollection ?? 0));
	const budget = Math.max(
		1000,
		Math.floor(opts.budgetMs ?? LIBRARY_SCAN_BUDGET_MS),
	);
	const q = opts.query ? opts.query.toLowerCase() : "";
	return `
				if (!figma.teamLibrary) return { success: false, error: "teamLibrary API not available" };
				var __t0 = Date.now();
				var cols = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
				var filtered = cols;
				${opts.collectionName ? `filtered = filtered.filter(function(c) { return c.name === ${JSON.stringify(opts.collectionName)}; });` : ""}
				${opts.libraryName ? `filtered = filtered.filter(function(c) { return c.libraryName === ${JSON.stringify(opts.libraryName)}; });` : ""}
				var results = [];
				var total = 0;
				var incomplete = false;
				var stoppedAt = -1;
				var more = false;
				var countAll = ${opts.countAll === true};
				var maxColMs = 0;
				outer:
				for (var ci = ${from}; ci < filtered.length; ci++) {
					if (Date.now() - __t0 + maxColMs * 1.5 > ${budget} && ci > ${from}) { incomplete = true; stoppedAt = ci; break; }
					var col = filtered[ci];
					var __t1 = Date.now();
					var vars = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(col.key);
					var __dt = Date.now() - __t1;
					if (__dt > maxColMs) maxColMs = __dt;
					if (Date.now() - __t0 > ${budget} && ci > ${from}) { incomplete = true; stoppedAt = ci; break; }
					for (var vi = 0; vi < vars.length; vi++) {
						var v = vars[vi];
						var nm = (v.name || "").toLowerCase();
						if (${JSON.stringify(q)} && nm.indexOf(${JSON.stringify(q)}) < 0) continue;
						if (total < ${offset}) { total++; continue; }
						if (results.length < ${limit}) {
							results.push({ name: v.name, key: v.key, resolvedType: v.resolvedType, collection: col.name, library: col.libraryName });
							total++;
							continue;
						}
						more = true;
						total++;
						if (!countAll) break outer;
					}
				}
				var returned = results.length;
				var out = { success: true, count: returned, variables: results, returned: returned, scope: "teamLibrary" };
				var nextBase = ${from} > 0 ? { fromCollection: ${from} } : {};
				if (incomplete) {
					out.truncated = true;
					out.scanIncomplete = true;
					out.totalAtLeast = total;
					var rem = [];
					for (var ri = stoppedAt; ri < filtered.length && rem.length < 20; ri++) rem.push(filtered[ri].name);
					out.remainingCollections = rem;
					// If matches beyond the window were already counted (countAll), they were not
					// returned: resuming at stoppedAt would skip them. Resume window-based instead.
					out.next = more
						? Object.assign({}, nextBase, { offset: ${offset} + returned })
						: { fromCollection: stoppedAt, offset: Math.max(0, ${offset} - total) };
					out.hint = "Tarama süre sınırında durdu; next ile kaldığı koleksiyondan devam edin (ya da collectionName / libraryName / query ile daraltın).";
				} else if (more) {
					out.truncated = true;
					if (countAll) out.total = total; else out.totalAtLeast = ${offset} + returned + 1;
					out.next = Object.assign({}, nextBase, { offset: ${offset} + returned });
				} else {
					out.truncated = false;
					out.total = total;
				}
				if (${from} > 0) out.fromCollection = ${from};
				if (${offset} > 0) out.offset = ${offset};
				return out;
			`;
}

// ────────────────────────────────────────────────────────────────────────────
// D5 / D6: mode handling for variable comparisons
// ────────────────────────────────────────────────────────────────────────────

interface ModeVariable {
	id?: string;
	name?: string;
	variableCollectionId?: string;
	valuesByMode?: Record<string, unknown>;
}
/** Figma serializes modes as { modeId, name }; older server types used { id, name }. Both are read. */
export interface ModeEntry {
	modeId?: string;
	id?: string;
	name?: string;
}
interface ModeCollection {
	id: string;
	defaultModeId?: string;
	modes?: ModeEntry[];
}

/** Mode id of a mode entry (`modeId` from the plugin, `id` tolerated). */
export function modeIdOf(m: ModeEntry): string | undefined {
	return m.modeId ?? m.id;
}

/**
 * Value of a variable for the requested mode (name, case-insensitive, or id).
 * Without `requestedMode` it is the collection's default mode (defaultModeId), or the
 * first mode when the collection does not say. `modeName` / `modeId` are the mode actually
 * used; `fallback` is true when the requested mode does not exist in the variable's
 * collection and the default one was used.
 */
export function pickModeValue(
	v: ModeVariable,
	collections: Map<string, ModeCollection>,
	requestedMode?: string,
): { value: unknown; modeName?: string; modeId?: string; fallback: boolean } {
	const vals = v.valuesByMode;
	if (!vals || typeof vals !== "object")
		return { value: undefined, fallback: false };
	const col = collections.get(v.variableCollectionId ?? "");
	const nameOf = (id: string) =>
		col?.modes?.find((m) => modeIdOf(m) === id)?.name;
	const defaultKey =
		col?.defaultModeId && col.defaultModeId in vals
			? col.defaultModeId
			: Object.keys(vals)[0];
	const dflt = (fallback: boolean) => ({
		value: defaultKey !== undefined ? vals[defaultKey] : undefined,
		modeName: defaultKey !== undefined ? nameOf(defaultKey) : undefined,
		modeId: defaultKey,
		fallback,
	});
	if (requestedMode) {
		const want = requestedMode.trim().toLowerCase();
		const mode = col?.modes?.find(
			(m) =>
				modeIdOf(m) === requestedMode || (m.name || "").toLowerCase() === want,
		);
		const id = mode ? modeIdOf(mode) : undefined;
		if (mode && id !== undefined && id in vals)
			return {
				value: vals[id],
				modeName: mode.name,
				modeId: id,
				fallback: false,
			};
		return dflt(true);
	}
	return dflt(false);
}

export interface AliasResolution {
	/** Final value after following VARIABLE_ALIAS links (an alias object when unresolved). */
	value: unknown;
	/** Names (or ids when unknown) of the variables followed, nearest first. */
	aliasChain: string[];
	/** Set when the chain could not be followed to a concrete value. */
	unresolved?: "missing" | "cycle" | "depth";
}

function isAlias(v: unknown): v is { type: "VARIABLE_ALIAS"; id: string } {
	return (
		!!v &&
		typeof v === "object" &&
		(v as Record<string, unknown>).type === "VARIABLE_ALIAS"
	);
}

/**
 * Follow alias links to a concrete value. Same collection: same mode id. Another collection:
 * the mode with the same NAME (mode ids differ between collections), else that collection's
 * default mode, else its first mode. Composed colors ({color, opacity}) get their alias
 * parts resolved too. Never throws; cycles and missing targets are reported.
 */
export function resolveAliasValue(
	value: unknown,
	origin: { collectionId?: string; modeId?: string; modeName?: string },
	variablesById: Map<string, ModeVariable>,
	collections: Map<string, ModeCollection>,
	maxDepth = 10,
): AliasResolution {
	const chain: string[] = [];
	const seen = new Set<string>();
	let cur = value;
	let curCol = origin.collectionId;
	let curModeId = origin.modeId;
	let curModeName = origin.modeName;
	for (let depth = 0; isAlias(cur); depth++) {
		const id = cur.id;
		if (depth >= maxDepth)
			return { value: cur, aliasChain: chain, unresolved: "depth" };
		if (seen.has(id))
			return { value: cur, aliasChain: chain, unresolved: "cycle" };
		seen.add(id);
		const target = variablesById.get(id);
		if (!target) {
			chain.push(id);
			return { value: cur, aliasChain: chain, unresolved: "missing" };
		}
		chain.push(target.name || id);
		const tCol = collections.get(target.variableCollectionId ?? "");
		const tVals = target.valuesByMode ?? {};
		let key: string | undefined;
		if (
			target.variableCollectionId === curCol &&
			curModeId !== undefined &&
			curModeId in tVals
		) {
			key = curModeId;
		} else if (curModeName) {
			const same = tCol?.modes?.find(
				(m) => (m.name || "").toLowerCase() === curModeName?.toLowerCase(),
			);
			const sid = same ? modeIdOf(same) : undefined;
			if (sid !== undefined && sid in tVals) key = sid;
		}
		if (key === undefined) {
			key =
				tCol?.defaultModeId && tCol.defaultModeId in tVals
					? tCol.defaultModeId
					: Object.keys(tVals)[0];
		}
		if (key === undefined)
			return { value: undefined, aliasChain: chain, unresolved: "missing" };
		cur = tVals[key];
		curCol = target.variableCollectionId;
		curModeId = key;
		curModeName =
			tCol?.modes?.find((m) => modeIdOf(m) === key)?.name ?? curModeName;
	}
	// composed color: resolve alias parts
	if (
		cur &&
		typeof cur === "object" &&
		"color" in (cur as object) &&
		"opacity" in (cur as object)
	) {
		const c = cur as { color: unknown; opacity: unknown };
		const origin2 = {
			collectionId: curCol,
			modeId: curModeId,
			modeName: curModeName,
		};
		const rc = resolveAliasValue(
			c.color,
			origin2,
			variablesById,
			collections,
			maxDepth,
		);
		const ro = resolveAliasValue(
			c.opacity,
			origin2,
			variablesById,
			collections,
			maxDepth,
		);
		const unresolved = rc.unresolved ?? ro.unresolved;
		return {
			value: { color: rc.value, opacity: ro.value },
			aliasChain: [...chain, ...rc.aliasChain, ...ro.aliasChain],
			...(unresolved ? { unresolved } : {}),
		};
	}
	return { value: cur, aliasChain: chain };
}

/** Distinct mode names across all collections. */
export function allModeNames(collections: Iterable<ModeCollection>): string[] {
	const names = new Set<string>();
	for (const c of collections)
		for (const m of c.modes ?? []) if (m.name) names.add(m.name);
	return [...names];
}

/** Same as the first-mode slice of get_token_browser summary, but counts what was left out. */
export function firstModeSlice(valuesByMode: unknown): {
	valuesByMode: unknown;
	modesOmitted: number;
} {
	const modes = valuesByMode as Record<string, unknown> | undefined;
	if (!modes || typeof modes !== "object")
		return { valuesByMode, modesOmitted: 0 };
	const keys = Object.keys(modes);
	if (keys.length === 0) return { valuesByMode: modes, modesOmitted: 0 };
	return {
		valuesByMode: { [keys[0]]: modes[keys[0]] },
		modesOmitted: keys.length - 1,
	};
}

/**
 * figma_export_nodes: a hint when EVERY node of an SVG_STRING export failed. exportAsync
 * returns a string for SVG_STRING and the plugin (<= 1.10.1) base64-encodes bytes, so each node
 * fails although nothing is wrong with the nodes. Undefined when the hint does not apply.
 */
export function exportFailureHint(
	format: string | undefined,
	exported: number,
	failed: number,
): string | undefined {
	if (format !== "SVG_STRING" || exported > 0 || failed === 0) return undefined;
	return "SVG_STRING exportu eklenti tarafinda desteklenmiyor olabilir (sonuc base64'e cevrilirken hata); dugumlerde sorun yok. format:'SVG' kullanin: base64 alani SVG metninin UTF-8 base64 halidir.";
}

/**
 * figma_export_nodes: the per-node result the AI receives. `svg` (the SVG text of an SVG_STRING
 * export) must be forwarded: dropping it made an SVG_STRING export look successful but empty.
 */
export function mapExportResults(
	results: Array<{
		nodeId: string;
		name?: string;
		format?: string;
		base64?: string;
		svg?: string;
		byteLength?: number;
		error?: string;
	}>,
): Array<Record<string, unknown>> {
	return results.map((r) => ({
		nodeId: r.nodeId,
		name: r.name,
		format: r.format,
		byteLength: r.byteLength,
		...(r.base64 && { base64: r.base64 }),
		...(typeof r.svg === "string" && { svg: r.svg }),
		...(r.error && { error: r.error }),
	}));
}
