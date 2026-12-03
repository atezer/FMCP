/**
 * Pure helpers for bridge/plugin version diagnostics (figma_get_status,
 * figma_plugin_diagnostics). No I/O — easy to unit test.
 *
 * Several bridge versions can run side by side on one machine (one per AI session);
 * this module only REPORTS that. It never kills or shuts down another bridge.
 */

export type VersionRelation = "older" | "newer" | "same" | "unknown";

/** Parse "1.10.1", "v1.10.1", "1.10.2-beta.1", "1.10.2+build" → numeric parts + prerelease string. */
function parseVersion(
	v: string | null | undefined,
): { parts: number[]; pre: string | null } | null {
	if (typeof v !== "string") return null;
	const m = v
		.trim()
		.replace(/^v/i, "")
		.match(/^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
	if (!m) return null;
	return { parts: m[1].split(".").map((n) => Number(n)), pre: m[2] ?? null };
}

/** Semver-style pre-release comparison: dot-separated ids, numeric ids compare numerically. */
function comparePre(a: string, b: string): -1 | 0 | 1 {
	const xa = a.split(".");
	const xb = b.split(".");
	for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
		const x = xa[i];
		const y = xb[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const nx = /^\d+$/.test(x);
		const ny = /^\d+$/.test(y);
		if (nx && ny) {
			if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
		} else if (nx !== ny) return nx ? -1 : 1;
		else if (x !== y) return x < y ? -1 : 1;
	}
	return 0;
}

/**
 * Numeric, dot-based version comparison. A pre-release suffix ("-beta") sorts
 * before the same release; two pre-releases compare by their identifiers; "+build"
 * metadata is ignored. Returns -1 / 0 / 1, or null when either side is unparsable.
 */
export function compareVersions(
	a: string | null | undefined,
	b: string | null | undefined,
): -1 | 0 | 1 | null {
	const pa = parseVersion(a);
	const pb = parseVersion(b);
	if (!pa || !pb) return null;
	const len = Math.max(pa.parts.length, pb.parts.length);
	for (let i = 0; i < len; i++) {
		const x = pa.parts[i] ?? 0;
		const y = pb.parts[i] ?? 0;
		if (x !== y) return x < y ? -1 : 1;
	}
	if (pa.pre === null && pb.pre === null) return 0;
	if (pa.pre === null) return 1;
	if (pb.pre === null) return -1;
	return comparePre(pa.pre, pb.pre);
}

/** How `version` relates to `reference` ("older" = `version` is older than `reference`). */
export function relationTo(
	version: string | null | undefined,
	reference: string,
): VersionRelation {
	const c = compareVersions(version, reference);
	if (c === null) return "unknown";
	return c < 0 ? "older" : c > 0 ? "newer" : "same";
}

export interface StatusFileInput {
	fileKey: string | null;
	fileName: string | null;
	pluginVersion: string | null;
}

export interface StatusSiblingInput {
	port: number;
	/** null when the sibling is too old to report a version on /status. */
	version: string | null;
	clients?: number;
}

export interface StatusReportInput {
	serverVersion: string;
	port: number;
	preferredPort: number;
	listening: boolean;
	startError: string | null;
	files: StatusFileInput[];
	siblings: StatusSiblingInput[];
	/** false → the sibling probe has not finished yet, so an empty list means "not known". */
	siblingsProbed?: boolean;
}

export interface StatusReport {
	bridges: Array<{
		port: number;
		version: string | null;
		self: boolean;
		clients?: number;
	}>;
	versionReport: {
		server: string;
		/** Present only when the sibling probe had not finished (empty siblings = unknown). */
		siblingsProbed?: boolean;
		plugins: Array<{
			fileName: string | null;
			fileKey: string | null;
			version: string | null;
			relation: VersionRelation;
			/** true while the plugin's "ready" handshake has not arrived yet. */
			handshake?: boolean;
		}>;
		siblings: Array<{
			port: number;
			version: string | null;
			relation: VersionRelation;
		}>;
	};
	/** Human-readable (designer-facing) next steps; empty when everything is consistent. */
	actions: string[];
	/** Legacy single-line warning about plugin/server mismatch (kept for old consumers). */
	versionWarning?: string;
	/** Only set when the bridge is not listening; null otherwise. */
	portHint: string | null;
}

const SERVER_OLDER_ACTION = (server: string, newer: string) =>
	`Bu AI oturumunun F-MCP sunucusu v${server}; daha yeni v${newer} mevcut. ` +
	`AI uygulamasındaki F-MCP (MCP) sunucusunu güncelleyip uygulamayı yeniden başlat; eski sunucu yeni düzeltmeleri içermez.`;

/** Build the version/sibling diagnostics shared by figma_get_status and figma_plugin_diagnostics. */
export function buildStatusReport(input: StatusReportInput): StatusReport {
	const { serverVersion, files, siblings } = input;
	const actions: string[] = [];

	const plugins = files.map((f) => {
		const handshake = f.pluginVersion === null && !f.fileKey;
		return {
			fileName: f.fileName,
			fileKey: f.fileKey,
			version: f.pluginVersion,
			relation: (f.pluginVersion
				? relationTo(f.pluginVersion, serverVersion)
				: "unknown") as VersionRelation,
			...(handshake && { handshake: true }),
		};
	});

	const siblingRows = siblings
		.map((s) => ({
			port: s.port,
			version: s.version,
			relation: (s.version
				? relationTo(s.version, serverVersion)
				: "unknown") as VersionRelation,
		}))
		.sort((a, b) => a.port - b.port);

	const bridges: StatusReport["bridges"] = [];
	if (input.listening) {
		bridges.push({ port: input.port, version: serverVersion, self: true });
	}
	for (const s of [...siblings].sort((a, b) => a.port - b.port)) {
		bridges.push({
			port: s.port,
			version: s.version,
			self: false,
			...(typeof s.clients === "number" && s.clients >= 0
				? { clients: s.clients }
				: {}),
		});
	}

	// --- plugin vs server (skip clients still in handshake: no version yet) ---
	const legacyParts: string[] = [];
	for (const p of plugins) {
		if (p.handshake) continue;
		const label = p.fileName || "?";
		if (p.version === null) {
			// "ready" arrived without a version → plugin predates v1.8.0
			legacyParts.push(`${label} (plugin v<1.8.0, server v${serverVersion})`);
			actions.push(
				`"${label}" dosyasındaki eklenti çok eski (v1.8.0 öncesi). Eklentiyi kapatıp f-mcp-plugin/ klasöründen yeniden içe aktar.`,
			);
		} else if (p.relation === "unknown") {
			actions.push(
				`"${label}" dosyasındaki eklentinin sürümü okunamadı ("${String(p.version).slice(0, 32)}"); sunucu v${serverVersion} ile uyumu doğrulanamadı. Eklentiyi kapatıp yeniden aç.`,
			);
		} else if (p.relation === "older") {
			legacyParts.push(
				`${label} (plugin v${p.version}, server v${serverVersion})`,
			);
			actions.push(
				`"${label}" dosyasındaki eklenti (v${p.version}) sunucudan (v${serverVersion}) eski. Eklentiyi kapatıp yeniden aç; yine eskiyse f-mcp-plugin/ klasöründen yeniden içe aktar.`,
			);
		} else if (p.relation === "newer") {
			legacyParts.push(
				`${label} (plugin v${p.version}, server v${serverVersion})`,
			);
			actions.push(
				`"${label}" dosyasındaki eklenti (v${p.version}) bu sunucudan (v${serverVersion}) yeni. Sunucu eski: AI uygulamasındaki F-MCP (MCP) sunucusunu güncelleyip uygulamayı yeniden başlat.`,
			);
		}
	}

	// --- sibling bridges with a different version (warn only; never kill) ---
	const newerSiblings = siblingRows.filter((s) => s.relation === "newer");
	const olderSiblings = siblingRows.filter((s) => s.relation === "older");
	const unknownSiblings = siblingRows.filter((s) => s.relation === "unknown");
	if (newerSiblings.length > 0) {
		const list = newerSiblings
			.map((s) => `port ${s.port} (v${s.version})`)
			.join(", ");
		// the newest of them, not just the one on the highest port
		const newest = newerSiblings.reduce((best, s) =>
			(compareVersions(s.version, best.version) ?? 0) > 0 ? s : best,
		);
		actions.push(
			`${SERVER_OLDER_ACTION(serverVersion, newest.version as string)} Daha yeni köprüler: ${list}.`,
		);
	}
	if (olderSiblings.length > 0) {
		const list = olderSiblings
			.map((s) => `port ${s.port} (v${s.version})`)
			.join(", ");
		actions.push(
			`Komşu portlarda daha eski F-MCP köprüsü çalışıyor: ${list}. Bunlar başka bir AI oturumuna ait olabilir ve eski davranışla çalışır; o oturumun F-MCP sunucusunu güncelleyip o AI uygulamasını yeniden başlat. Bu köprü onları kapatmaz.`,
		);
	}
	if (unknownSiblings.length > 0) {
		const list = unknownSiblings.map((s) => `port ${s.port}`).join(", ");
		actions.push(
			`Komşu portlarda sürümü bildirmeyen (çok eski) F-MCP köprüsü var: ${list}. O oturumun F-MCP sunucusunu güncelle. Bu köprü onları kapatmaz.`,
		);
	}

	const versionWarning =
		legacyParts.length > 0
			? `⚠️ Plugin version mismatch detected: ${legacyParts.join(", ")}. ` +
				(plugins.some((p) => !p.handshake && p.relation === "newer")
					? "The server is older than the plugin: update/restart the MCP server for this AI session. "
					: "") +
				(plugins.some(
					(p) => !p.handshake && (p.relation === "older" || p.version === null),
				)
					? "The plugin is older than the server: close and reopen (or re-import from f-mcp-plugin/) the plugin."
					: "")
			: undefined;

	// portHint only for a genuine "all ports in use" bind failure — not startup / takeover / EACCES
	const portHint =
		!input.listening && input.startError?.includes("All ports")
			? "All ports (5454-5470) are in use. Free a port or restart a stale instance."
			: null;

	return {
		bridges,
		versionReport: {
			server: serverVersion,
			...(input.siblingsProbed === false && { siblingsProbed: false }),
			plugins,
			siblings: siblingRows,
		},
		actions,
		...(versionWarning && { versionWarning: versionWarning.trim() }),
		portHint,
	};
}
