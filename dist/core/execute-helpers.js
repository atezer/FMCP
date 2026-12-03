/**
 * figma_execute helpers (v1.10.2): timeout resolution, error categorisation,
 * guarded success envelope, and a shared runner for server-generated code.
 * Pure / dependency-light so they can be unit tested without the MCP server.
 */
import { looksMutating } from "./mutation-detect.js";
import { writeDataFile } from "./data-access.js";
import { guardPluginPayload } from "./response-guard.js";
export const EXECUTE_TIMEOUT_MIN_MS = 3000;
export const EXECUTE_TIMEOUT_DEFAULT_MS = 15000;
/** Default when the code mutates the document or imports from a library. */
export const EXECUTE_TIMEOUT_WRITE_MS = 30000;
export const EXECUTE_TIMEOUT_MAX_MS = 30000;
const LIBRARY_PATTERN = /import\w*ByKeyAsync|teamLibrary|loadAllPagesAsync|loadFontAsync/;
/**
 * Timeout for figma_execute. No value → 15000 for reads, 30000 for code that mutates the
 * document or imports from a library. A given value is clamped to [3000, 30000] and the
 * clamp is reported (never silent).
 */
export function resolveExecuteTimeout(code, requested) {
    if (typeof requested !== "number" || !Number.isFinite(requested)) {
        const heavy = looksMutating(code) || LIBRARY_PATTERN.test(code);
        return {
            timeoutMs: heavy ? EXECUTE_TIMEOUT_WRITE_MS : EXECUTE_TIMEOUT_DEFAULT_MS,
            clamped: false,
            defaulted: true,
        };
    }
    const timeoutMs = Math.max(EXECUTE_TIMEOUT_MIN_MS, Math.min(requested, EXECUTE_TIMEOUT_MAX_MS));
    return timeoutMs === requested
        ? { timeoutMs, clamped: false, defaulted: false }
        : { timeoutMs, requested, clamped: true, defaulted: false };
}
/** Categorize figma_execute errors for actionable user feedback. */
export function categorizeExecuteError(message, durationMs, timeoutMs) {
    const raw = message ?? "";
    const msg = raw.toLowerCase();
    if (msg.includes("execution_state_unknown"))
        return "STATE_UNKNOWN";
    if (msg.includes("birden fazla figma dosyası bağlı"))
        return "TARGET_REQUIRED";
    if (msg.includes("timed out") ||
        msg.includes("timeout") ||
        // duration heuristic only when there is no message at all — a real runtime
        // error that happens to arrive near the limit must stay RUNTIME
        (raw.trim() === "" && durationMs >= timeoutMs * 0.9))
        return "TIMEOUT";
    if (msg.includes("syntax error") ||
        msg.includes("unexpected token") ||
        msg.includes("unexpected identifier"))
        return "SYNTAX";
    if (msg.includes("not connected") ||
        msg.includes("plugin bridge") ||
        msg.includes("websocket") ||
        msg.includes("bridge active"))
        return "CONNECTION";
    if (msg.includes("serialization") ||
        msg.includes("could not be serialized") ||
        msg.includes("circular"))
        return "SERIALIZATION";
    if (msg.includes("font") &&
        (msg.includes("not loaded") || msg.includes("loadfontasync")))
        return "FONT_NOT_LOADED";
    return "RUNTIME";
}
export function getErrorHint(category) {
    switch (category) {
        case "TIMEOUT":
            return "Islem cok uzun surdu. Kod Figma'da hala calisiyor olabilir — tekrar calistirmadan once sonucu oku (kopya olusmasin). Sonra timeout parametresini artir (max 30000ms) veya islemi daha kucuk parcalara bol.";
        case "STATE_UNKNOWN":
            return "Baglanti yanit gelmeden koptu; degisiklik uygulanmis olabilir. Kodu tekrar calistirmadan once ilgili node'lari okuyup durumu dogrula.";
        case "TARGET_REQUIRED":
            return "Birden fazla dosya bagli. figma_list_connected_files ile dosyalari gor, cagriyi fileKey ile tekrarla.";
        case "SYNTAX":
            return "JavaScript syntax hatasi. Kaçis karakterleri, eksik parantez veya reserved word kontrol et.";
        case "CONNECTION":
            return "Plugin bagli degil. Figma'da F-MCP ATezer Bridge plugin'ini ac ve 'Bridge active' gosterdigini dogrula.";
        case "SERIALIZATION":
            return "Sonuc JSON serialize edilemedi. Figma node objesi degil, plain object don: { id: node.id, name: node.name }";
        case "FONT_NOT_LOADED":
            return "Font yuklenmemis. Kodun basina await figma.loadFontAsync({family, style}) ekle.";
        case "RUNTIME":
            return "Kod calisma hatasi. Yaygin: yanlis sayfa (setCurrentPageAsync eksik), null node, undefined property.";
        default:
            return "Hata mesajini kontrol et.";
    }
}
/**
 * figma_execute never had a server-side size limit on success (only the WebSocket payload
 * cap): large results (e.g. JSON.stringify chunks read in several calls) are the established
 * way to read big data. So by default NOTHING is cut, at any size, byte for byte. A result
 * is cut only when the caller explicitly passes maxKB (any positive number), and
 * output:"file" always writes the complete result to a file.
 */
export function resolveExecuteMaxKB(maxKB) {
    return typeof maxKB === "number" && Number.isFinite(maxKB) && maxKB > 0
        ? maxKB
        : undefined;
}
const ENVELOPE_KEYS = new Set(["success", "error", "errorCategory", "hint"]);
/**
 * Guard the figma_execute success envelope. Payloads under the threshold are returned
 * untouched (same reference). Above it, top-level flags/metadata (`_…BLOCKING`,
 * `_warnings`, `_metrics`, `_nextStep`, success/error…) are split off first and only the
 * rest (the code's own result) is guarded, so BLOCKING signals can never be cut away.
 * A string result is never reduced to a stub: it is returned as a head slice of the
 * allowed size with `_page` (total / returned chars, how to get the rest).
 */
export function guardExecuteEnvelope(enriched, toolName = "figma_execute", opts = {}) {
    const customKB = resolveExecuteMaxKB(opts.maxKB);
    const limitKB = customKB ?? Number.POSITIVE_INFINITY;
    let json;
    try {
        json = JSON.stringify(enriched);
    }
    catch {
        return enriched; // unserializable → caller's JSON.stringify reports it as before
    }
    const size = json?.length ?? 0;
    const wantsFile = opts.output === "file" && !!opts.dataDir && json !== undefined;
    if (!wantsFile && size <= limitKB * 1024)
        return enriched;
    const envelope = {};
    let body = {};
    if (enriched !== null &&
        typeof enriched === "object" &&
        !Array.isArray(enriched)) {
        const b = {};
        for (const [k, v] of Object.entries(enriched)) {
            if ((k.startsWith("_") && k !== "_postExecuteScan") ||
                ENVELOPE_KEYS.has(k))
                envelope[k] = v;
            else
                b[k] = v;
        }
        body = b;
    }
    else {
        body = { result: enriched };
    }
    if (wantsFile) {
        try {
            const written = writeDataFile(enriched, toolName, opts.dataDir, opts.hint);
            return {
                ...envelope,
                output: "file",
                filePath: written.filePath,
                sizeKB: written.sizeKB,
                summary: written.summary,
                _page: {
                    truncated: false,
                    originalSizeKB: Math.round((size / 1024) * 10) / 10,
                    message: "Eksiksiz sonuç dosyaya yazıldı (yanıtta yok). BLOCKING/uyarı bayrakları yukarıda kaldı.",
                },
            };
        }
        catch (err) {
            envelope._outputWarning = `output:"file" yazılamadı (${err instanceof Error ? err.message : String(err)}); satır içi yanıt döndü.`;
            if (size <= limitKB * 1024)
                return { ...envelope, ...body };
        }
    }
    const originalSizeKB = Math.round(size / 1024);
    const marker = {
        originalSizeKB,
        hint: `Yanıt, istediğiniz maxKB sınırına (${Math.round(limitKB)} KB) kırpıldı. Eksiksiz sonuç için maxKB vermeyin (varsayılan: kırpma yok) ya da output:'file' kullanın.`,
    };
    const nextHint = { output: "file" };
    const b = body;
    if (typeof b.result === "string") {
        const str = b.result;
        const overhead = Math.max(0, size - str.length);
        const budget = Math.max(1000, limitKB * 1024 - overhead - 1024);
        const head = str.slice(0, budget);
        return {
            ...envelope,
            ...b,
            result: head,
            _truncated: marker,
            _page: {
                truncated: true,
                unit: "chars",
                total: str.length,
                returned: head.length,
                originalSizeKB,
                next: nextHint,
                message: `String sonucun ilk ${head.length} / ${str.length} karakteri döndü. Tamamı için output:'file' kullanın ya da kodda JSON.stringify parçalarını (offset/limit) ayrı çağrılarda döndürün.`,
            },
        };
    }
    const guardedBody = guardPluginPayload(body, toolName, false, {
        maxKB: limitKB,
        wrapArray: true,
    });
    const g = guardedBody && typeof guardedBody === "object"
        ? guardedBody
        : { result: guardedBody };
    const out = { ...envelope, ...g };
    const truncated = JSON.stringify(g) !== JSON.stringify(body);
    if (truncated) {
        out._truncated = marker;
        if (!out._page)
            out._page = {
                truncated: true,
                originalSizeKB,
                next: nextHint,
                message: marker.hint,
            };
    }
    return out;
}
function failure(base, message, durationMs, timeoutMs) {
    let category = "RUNTIME";
    let hint = "Hata mesajini kontrol et.";
    try {
        category = categorizeExecuteError(message, durationMs, timeoutMs);
        hint = getErrorHint(category);
    }
    catch {
        /* safe fallback */
    }
    return {
        content: [
            {
                type: "text",
                text: JSON.stringify({
                    ...base,
                    success: false,
                    error: message,
                    errorCategory: category,
                    hint,
                    ...(category === "TIMEOUT" && { mayStillBeRunning: true }),
                    _metrics: { durationMs, timeoutMs },
                }),
            },
        ],
        isError: true,
    };
}
/**
 * Run server-generated plugin code and turn the outcome into an MCP result:
 * plugin `success:false` (or a thrown bridge error) → isError + errorCategory + hint
 * (+ mayStillBeRunning on TIMEOUT); success → `{success:true, ...result}` ("spread",
 * default) or the raw result ("raw"). `shape` can post-process a successful result.
 */
export async function runGeneratedCode(conn, code, opts) {
    const startTime = Date.now();
    let result;
    try {
        result = await conn.executeCodeViaUI(code, opts.timeout);
    }
    catch (err) {
        return failure({}, err instanceof Error ? err.message : String(err), Date.now() - startTime, opts.timeout);
    }
    if (typeof result === "object" &&
        result !== null &&
        result.success === false) {
        const r = result;
        return failure(r, String(r.error || "Unknown plugin error"), Date.now() - startTime, opts.timeout);
    }
    const shaped = opts.shape ? opts.shape(result) : result;
    const payload = opts.mode === "raw"
        ? (shaped ?? {})
        : { success: true, ...shaped };
    return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
    };
}
//# sourceMappingURL=execute-helpers.js.map