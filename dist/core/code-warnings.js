/**
 * Static analyzer for figma_execute code — detects Plugin API gotchas AND
 * design-system discipline violations.
 *
 * v1.8.1+: Emits structured CodeWarning objects with SEVERE vs ADVISORY
 * severity. SEVERE warnings surface as _designSystemViolations in the
 * execute response (prominent, Claude-readable); ADVISORY warnings stay
 * in _warnings (legacy gotchas).
 *
 * Never blocks execution — the analyzer is advisory-only by design.
 * Claude reads the warnings and self-corrects on the next turn.
 */
/**
 * Returns a copy of `code` with comments blanked out. With `blankStrings`, the
 * contents of string / template literals are blanked too (quotes are kept), so
 * API-name patterns never match text that only appears inside a string or a
 * comment. Line breaks and offsets are preserved. Best-effort tokenizer: a regex
 * literal containing a quote can only make it blank MORE code (missed warning),
 * never invent a warning.
 *
 * KNOWN LIMITATION: a template literal is blanked as a whole, including the code inside
 * `${...}` and code that is only built as a string (`const src = \`figma.getNodeById(x)\``).
 * A sync API used only inside an interpolation is therefore NOT reported (false negative,
 * never a false positive). Tracking `${` / brace depth would make the tokenizer fragile
 * (nested templates, regex literals), so it is deliberately not done.
 */
export function scrubCode(code, blankStrings) {
    let out = "";
    let i = 0;
    const n = code.length;
    while (i < n) {
        const c = code[i];
        const d = code[i + 1];
        if (c === "/" && d === "/") {
            while (i < n && code[i] !== "\n") {
                out += " ";
                i++;
            }
            continue;
        }
        if (c === "/" && d === "*") {
            const end = code.indexOf("*/", i + 2);
            const stop = end < 0 ? n : end + 2;
            for (; i < stop; i++)
                out += code[i] === "\n" ? "\n" : " ";
            continue;
        }
        if (c === '"' || c === "'" || c === "`") {
            out += c;
            i++;
            while (i < n && code[i] !== c) {
                if (code[i] === "\\" && i + 1 < n) {
                    out += blankStrings ? "  " : code.slice(i, i + 2);
                    i += 2;
                    continue;
                }
                if (c !== "`" && code[i] === "\n")
                    break;
                out += blankStrings ? (code[i] === "\n" ? "\n" : " ") : code[i];
                i++;
            }
            if (i < n && code[i] === c) {
                out += c;
                i++;
            }
            continue;
        }
        out += c;
        i++;
    }
    return out;
}
function pattern(id, label, replacement, re) {
    return { id, label, replacement, detect: (s) => re.test(s) };
}
const ROOT_FIND_RE = /\bfigma\s*\.\s*root\s*\.\s*(?:findAll|findOne|findAllWithCriteria|findWidgetNodesByWidgetId)\s*\(/;
const ROOT_ALIAS_DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*figma\s*\.\s*root\s*(?:;|\n|$)/g;
function rootFindWithoutLoadAll(s) {
    if (/\bloadAllPagesAsync\b/.test(s))
        return false;
    if (ROOT_FIND_RE.test(s))
        return true;
    for (const m of s.matchAll(ROOT_ALIAS_DECL_RE)) {
        const alias = m[1].replace(/\$/g, "\\$");
        if (new RegExp(`(?<![\\w$.])${alias}\\s*\\.\\s*(?:findAll|findOne|findAllWithCriteria|findWidgetNodesByWidgetId)\\s*\\(`).test(s)) {
            return true;
        }
    }
    return false;
}
/**
 * `.instances` / `.consumers` are also common property names on the caller's own report
 * objects (`stats.instances++`, `report.consumers.push(x)`). Those are writes / array
 * mutations, which the read-only Plugin API property never allows, so they are not flagged;
 * plain reads (`comp.instances`, `.instances.length`, `for (... of x.consumers)`) are.
 */
function userObjectSafe(prop) {
    return new RegExp(`(?<!(?:\\+\\+|--)\\s*[\\w$.]*)\\.${prop}\\b(?!\\s*(?:=(?!=)|\\+\\+|--|[-+*/%]=|\\.\\s*(?:push|unshift|splice|pop|shift|set|add|delete)\\s*\\())`);
}
const STYLE_SETTER_KINDS = [
    "fill",
    "stroke",
    "effect",
    "text",
    "grid",
];
export const SYNC_ONLY_APIS = [
    // Style lookups (typings: @deprecated ... throw under dynamic-page)
    pattern("getLocalPaintStyles", "getLocalPaintStyles(", "figma.getLocalPaintStylesAsync()", /\.getLocalPaintStyles\s*\(/),
    pattern("getLocalTextStyles", "getLocalTextStyles(", "figma.getLocalTextStylesAsync()", /\.getLocalTextStyles\s*\(/),
    pattern("getLocalEffectStyles", "getLocalEffectStyles(", "figma.getLocalEffectStylesAsync()", /\.getLocalEffectStyles\s*\(/),
    pattern("getLocalGridStyles", "getLocalGridStyles(", "figma.getLocalGridStylesAsync()", /\.getLocalGridStyles\s*\(/),
    pattern("getLocalCustomAnimationStyles", "getLocalCustomAnimationStyles(", "figma.getLocalCustomAnimationStylesAsync()", /\.getLocalCustomAnimationStyles\s*\(/),
    pattern("getStyleById", "figma.getStyleById(", "figma.getStyleByIdAsync(id)", /\.getStyleById\s*\(/),
    // Node lookup
    pattern("getNodeById", "figma.getNodeById(", "figma.getNodeByIdAsync(id)", /\.getNodeById\s*\(/),
    // Variables
    pattern("getVariableById", "figma.variables.getVariableById(", "figma.variables.getVariableByIdAsync(id)", /\.getVariableById\s*\(/),
    pattern("getVariableCollectionById", "figma.variables.getVariableCollectionById(", "figma.variables.getVariableCollectionByIdAsync(id)", /\.getVariableCollectionById\s*\(/),
    pattern("getLocalVariables", "figma.variables.getLocalVariables(", "figma.variables.getLocalVariablesAsync()", /\.getLocalVariables\s*\(/),
    pattern("getLocalVariableCollections", "figma.variables.getLocalVariableCollections(", "figma.variables.getLocalVariableCollectionsAsync()", /\.getLocalVariableCollections\s*\(/),
    // Library imports (typings only define the Async forms; the sync names no longer exist)
    pattern("importComponentByKey", "figma.importComponentByKey(", "figma.importComponentByKeyAsync(key)", /\bimportComponentByKey\s*\(/),
    pattern("importComponentSetByKey", "figma.importComponentSetByKey(", "figma.importComponentSetByKeyAsync(key)", /\bimportComponentSetByKey\s*\(/),
    pattern("importStyleByKey", "figma.importStyleByKey(", "figma.importStyleByKeyAsync(key)", /\bimportStyleByKey\s*\(/),
    pattern("importVariableByKey", "figma.variables.importVariableByKey(", "figma.variables.importVariableByKeyAsync(key)", /\bimportVariableByKey\s*\(/),
    // Instance / component
    pattern("mainComponent", "instance.mainComponent (okuma)", "await instance.getMainComponentAsync() (mainComponent dynamic-page'de yalniz yazilabilir)", /\.mainComponent\b(?!\s*=(?!=))/),
    pattern("instances", "component.instances", "await component.getInstancesAsync() (ComponentNode.instances ise)", userObjectSafe("instances")),
    pattern("consumers", "style.consumers", "await style.getStyleConsumersAsync() (BaseStyle.consumers ise)", userObjectSafe("consumers")),
    pattern("masterComponent", "instance.masterComponent", "await instance.getMainComponentAsync() (masterComponent is removed)", /\.masterComponent\b/),
    pattern("getFileThumbnailNode", "figma.getFileThumbnailNode(", "await figma.getFileThumbnailNodeAsync()", /\.getFileThumbnailNode\s*\(/),
    // Style id setters: read-only under dynamic-page
    ...STYLE_SETTER_KINDS.map((kind) => {
        const setter = `set${kind[0].toUpperCase()}${kind.slice(1)}StyleIdAsync`;
        return pattern(`${kind}StyleId=`, `node.${kind}StyleId = ...`, `await node.${setter}(styleId)`, new RegExp(`\\.${kind}StyleId\\s*=(?![=>])`));
    }),
    pattern("setRangeTextStyleId", "setRangeTextStyleId(", "await node.setRangeTextStyleIdAsync(start, end, styleId)", /\.setRangeTextStyleId\s*\(/),
    pattern("setRangeFillStyleId", "setRangeFillStyleId(", "await node.setRangeFillStyleIdAsync(start, end, styleId)", /\.setRangeFillStyleId\s*\(/),
    // Read-only properties under dynamic-page
    pattern("reactions=", "node.reactions = ...", "await node.setReactionsAsync(reactions)", /\.reactions\s*=(?![=>])/),
    pattern("vectorNetwork=", "node.vectorNetwork = ...", "await node.setVectorNetworkAsync(network)", /\.vectorNetwork\s*=(?![=>])/),
    pattern("currentPage=", "figma.currentPage = ...", "await figma.setCurrentPageAsync(page)", /\bfigma\s*\.\s*currentPage\s*=(?![=>])/),
    // Document-wide search needs every page loaded first
    {
        id: "rootFind",
        label: "figma.root.findAll/findOne/findAllWithCriteria",
        replacement: "await figma.loadAllPagesAsync() once before searching figma.root (or search figma.currentPage)",
        detect: rootFindWithoutLoadAll,
    },
];
/**
 * Analyze figma_execute code for common mistakes AND design-system discipline
 * violations. Returns an array of structured warnings.
 *
 * SEVERE categories (v1.8.1+):
 *   HARDCODED_COLOR        — SOLID fills without setBoundVariableForPaint
 *   NO_INSTANCE_USAGE      — 3+ createFrame without component instantiation
 *   HARDCODED_FONT_SIZE    — .fontSize without setTextStyleIdAsync
 *   HARDCODED_SPACING      — padding/itemSpacing/cornerRadius without setBoundVariable
 *   HAND_BUILT_SEPARATORS  — 2+ createRectangle without instance/binding
 *   NO_AUTO_LAYOUT         — createFrame without layoutMode
 *
 * ADVISORY categories (pre-v1.8.1 legacy gotchas):
 *   ORDERING               — FILL/ABSOLUTE set before appendChild
 *   SYNC_API               — sync style APIs in dynamic-page mode
 *   FONT_LOAD              — .characters= without loadFontAsync
 */
export function analyzeCodeForWarnings(rawCode) {
    const warnings = [];
    // `code`: comments removed, strings kept (literal values such as 'SOLID' matter).
    // `skel`: comments removed AND string contents blanked (API-name detection).
    const code = scrubCode(rawCode, false);
    const skel = scrubCode(rawCode, true);
    // ────────────────────────────────────────────────────────────────────
    // SECTION 1 — Plugin API gotchas (ADVISORY)
    // ────────────────────────────────────────────────────────────────────
    // 1a/1b. FILL / ABSOLUTE must be set AFTER the node is appended to its parent.
    // Judged per node variable: the assignment target must be a plain identifier.
    // Warns when that same variable is appended later than the assignment, or when
    // it is created in this code and never appended at all.
    const orderingChecks = [
        {
            re: /(?<![\w$.\])])([A-Za-z_$][\w$]*)\s*\.\s*layoutSizing(?:Horizontal|Vertical)\s*=(?![=>])\s*['"]FILL['"]/gi,
            message: "layoutSizingHorizontal/Vertical = 'FILL' appendChild'dan ONCE ayarlanmis. " +
                "Oncesinde hata verir. FILL'i appendChild SONRASINA tasi.",
        },
        {
            re: /(?<![\w$.\])])([A-Za-z_$][\w$]*)\s*\.\s*layoutPositioning\s*=(?![=>])\s*['"]ABSOLUTE['"]/gi,
            message: "layoutPositioning = 'ABSOLUTE' appendChild'dan ONCE ayarlanmis. " +
                "Parent layoutMode !== NONE kontrolu basarisiz olur. appendChild SONRA ayarla.",
        },
    ];
    for (const check of orderingChecks) {
        let flagged = false;
        for (const m of code.matchAll(check.re)) {
            if (isAssignedBeforeAppend(code, m[1], m.index ?? 0)) {
                flagged = true;
                break;
            }
        }
        if (flagged) {
            warnings.push({
                severity: "ADVISORY",
                category: "ORDERING",
                message: check.message,
            });
        }
    }
    // 1c. Sync-only APIs (throw under documentAccess "dynamic-page"). One shared
    // list (SYNC_ONLY_APIS) so skills/tests and this analyzer never disagree.
    for (const api of SYNC_ONLY_APIS) {
        if (api.detect(skel)) {
            warnings.push({
                severity: "ADVISORY",
                category: "SYNC_API",
                message: `Sync API '${api.label}' tespit edildi (dynamic-page modunda calismaz). Kullan: ${api.replacement}.`,
            });
        }
    }
    // 1d. Font not loaded before text modification (assignment only; `===` is a comparison)
    if ((/\.characters\s*\+?=(?![=>])/.test(skel) ||
        /\.insertCharacters\s*\(/.test(skel) ||
        /\.deleteCharacters\s*\(/.test(skel)) &&
        !skel.includes("loadFontAsync")) {
        warnings.push({
            severity: "ADVISORY",
            category: "FONT_LOAD",
            message: "Text icerik degisikligi (characters) tespit edildi, ancak loadFontAsync cagrisi yok. " +
                "Metin degistirmeden once 'await figma.loadFontAsync(node.fontName)' ekleyin.",
        });
    }
    // 1e. Plain objects carrying id + name + type together can be truncated by
    // older plugin versions when returned. Advisory only; wording stays true
    // after the plugin fix (JSON.stringify is always safe).
    if (/\breturn\b/.test(skel) && !/JSON\s*\.\s*stringify/.test(skel)) {
        if (hasObjectWithIdNameType(code)) {
            warnings.push({
                severity: "ADVISORY",
                category: "RESULT_SHAPE",
                message: "Dondurulen duz nesnelerde id + name + type birlikte bulunuyor. Bazi eklenti surumlerinde (<= 1.10.1) bu tur sonuclar kesilebilir. " +
                    "Garantili yol: sonucu JSON.stringify(...) ile dondur (ya da alanlari ayri dizilere bol). " +
                    "Eklentin guncel ise bu uyariyi yok sayabilirsin.",
            });
        }
    }
    // ────────────────────────────────────────────────────────────────────
    // SECTION 2 — Design System Discipline (SEVERE — v1.8.1+)
    // These warnings indicate Claude is bypassing DS tokens and instance reuse,
    // producing hand-built UI that ignores the configured design system.
    // ────────────────────────────────────────────────────────────────────
    // 2a. Hardcoded solid color literal — fills = [{type:'SOLID',color:{r:...,g:...,b:...}}]
    // Matches any code that constructs a SOLID paint with inline RGB values.
    const hardcodedSolidRegex = /type\s*:\s*['"]SOLID['"][\s\S]{0,200}?color\s*:\s*\{\s*r\s*:\s*[\d.]+/;
    if (hardcodedSolidRegex.test(code)) {
        // If the code ALSO uses setBoundVariableForPaint, it's probably binding the
        // variable and using the solid as a structure scaffold — allow it.
        if (!code.includes("setBoundVariableForPaint")) {
            warnings.push({
                severity: "SEVERE",
                category: "HARDCODED_COLOR",
                message: "❌ TOKEN DISIPLINI IHLALI: Hardcoded SOLID color tespit edildi ama setBoundVariableForPaint cagrisi yok. " +
                    "Design system token binding ZORUNLUDUR. Once 'figma_get_library_variables' ile variable key'leri al, " +
                    "sonra 'importVariableByKeyAsync' + 'setBoundVariableForPaint' kullan. " +
                    "Ornek: const v = await figma.variables.importVariableByKeyAsync('KEY'); " +
                    "const bound = figma.variables.setBoundVariableForPaint(fills[0], 'color', v); node.fills = [bound];",
            });
        }
    }
    // 2b. No-instance usage — 3+ createFrame but 0 component instantiation
    // v1.9.9+ (G17): Token-bound primitive fallback (DS Fallback Chain Rule 3 + Rule 24.3)
    // Eğer her createFrame için en az 1 binding (fill/padding/radius/textStyle) varsa,
    // bu meşru "token-bound primitive fallback" — BLOCKING değil, ADVISORY.
    const createFrameCount = (code.match(/figma\.createFrame\(\)/g) || []).length;
    const hasInstanceCreation = code.includes("importComponentByKeyAsync") ||
        code.includes("createInstance()") ||
        code.includes(".createInstance(") ||
        code.includes("importComponentSetByKeyAsync");
    const setBoundVariableCount = (code.match(/setBoundVariable\s*\(/g) || [])
        .length;
    const setBoundVariableForPaintCount = (code.match(/setBoundVariableForPaint\s*\(/g) || []).length;
    const setTextStyleCount = (code.match(/setTextStyleIdAsync\s*\(/g) || [])
        .length;
    const totalBindings = setBoundVariableCount + setBoundVariableForPaintCount + setTextStyleCount;
    const isTokenBoundPrimitive = createFrameCount > 0 && totalBindings >= createFrameCount;
    if (createFrameCount >= 3 && !hasInstanceCreation && !isTokenBoundPrimitive) {
        warnings.push({
            severity: "SEVERE",
            category: "NO_INSTANCE_USAGE",
            message: `❌ DS BILESEN KULLANIMI EKSIK: ${createFrameCount} adet createFrame() cagrisi tespit edildi ama ` +
                "hicbir component instance olusturulmamis (importComponentByKeyAsync / createInstance yok) " +
                "VE token binding de yok (setBoundVariable / setTextStyleIdAsync). " +
                "Design system bilesenleri varsa SIFIRDAN CIZME - once figma_search_assets ile mevcut DS " +
                "bileseni ara, sonra figma_instantiate_component veya importComponentByKeyAsync kullan. " +
                "Eger library components yoksa Rule 24 fallback chain: 24.1 REST API / 24.2 cache / " +
                "24.3 token-bound primitives (her createFrame icin setBoundVariable + setTextStyleIdAsync).",
        });
    }
    else if (createFrameCount >= 3 &&
        !hasInstanceCreation &&
        isTokenBoundPrimitive) {
        warnings.push({
            severity: "ADVISORY",
            category: "TOKEN_BOUND_PRIMITIVE_FALLBACK",
            message: `ℹ️ Token-bound primitive fallback (Rule 24.3) kullanildi: ${createFrameCount} frame, ` +
                `${totalBindings} binding (setBoundVariable+setTextStyleIdAsync). ` +
                "DS component library bos donduğunde bu mesru yol. Plugin post-execute scan " +
                "unbound node'lari ayri denetler — bu uyari bilgi amacli.",
        });
    }
    // 2c. Hardcoded fontSize without setTextStyleIdAsync.
    // A typography variable binding (setBoundVariable('fontSize', v)) is valid
    // modern usage (VariableBindableNodeField includes 'fontSize') and is not flagged.
    if (/\.fontSize\s*=(?![=>])\s*\d/.test(code) &&
        !code.includes("setTextStyleIdAsync") &&
        !/setBoundVariable\s*\(\s*['"]fontSize['"]/.test(code)) {
        warnings.push({
            severity: "SEVERE",
            category: "HARDCODED_FONT_SIZE",
            message: "❌ TIPOGRAFI DISIPLINI IHLALI: Hardcoded fontSize tespit edildi ama setTextStyleIdAsync cagrisi yok. " +
                "DS text style'lari ZORUNLUDUR. figma_import_style ile text style import et veya " +
                "getLocalTextStylesAsync() ile bul, sonra 'await textNode.setTextStyleIdAsync(style.id)' kullan. " +
                "Bu font family + size + weight + line-height'i TEK seferde baglar. " +
                "Not: tipografi degiskeni varsa node.setBoundVariable('fontSize', v) de gecerlidir (bu durumda uyari verilmez); " +
                "yalniz boyutu baglar, tam tipografi icin text style tercih edilir.",
        });
    }
    // 2d. Hardcoded padding/gap/radius without setBoundVariable.
    // Assigning 0 is a reset (e.g. cornerRadius = 0), not a hardcoded token value.
    const spacingAssignRegex = /\.(?:paddingTop|paddingBottom|paddingLeft|paddingRight|itemSpacing|counterAxisSpacing|topLeftRadius|topRightRadius|bottomLeftRadius|bottomRightRadius|cornerRadius)\s*=(?![=>])\s*(\d[\d._]*)/g;
    const hasNonZeroSpacing = [...code.matchAll(spacingAssignRegex)].some((m) => Number.parseFloat(m[1].replace(/_/g, "")) !== 0);
    if (hasNonZeroSpacing && !code.includes("setBoundVariable")) {
        warnings.push({
            severity: "SEVERE",
            category: "HARDCODED_SPACING",
            message: "❌ SPACING DISIPLINI IHLALI: Hardcoded padding/itemSpacing/cornerRadius tespit edildi ama " +
                "setBoundVariable cagrisi yok. DS spacing token'lari ZORUNLUDUR. " +
                "figma_get_library_variables ile spacing variable key'lerini al, importVariableByKeyAsync ile import et, " +
                "'node.setBoundVariable(\"paddingLeft\", variable)' kullan. " +
                "Yaygin DS spacing token'lari: spacing/100, spacing/200, spacing/300, spacing/400.",
        });
    }
    // 2e. Rectangle as separator without DS reference (often indicates hand-built dividers)
    const rectCount = (code.match(/figma\.createRectangle\(\)/g) || []).length;
    if (rectCount >= 2 &&
        !hasInstanceCreation &&
        !code.includes("setBoundVariableForPaint")) {
        warnings.push({
            severity: "SEVERE",
            category: "HAND_BUILT_SEPARATORS",
            message: `❌ ${rectCount} adet createRectangle() cagrisi tespit edildi (muhtemelen divider/separator icin). ` +
                "DS'de Divider/Separator bileseni varsa onu kullan, elle rectangle cizme. " +
                "Alternatif: frame border + setBoundVariableForPaint ile stroke token binding.",
        });
    }
    // 2f. No auto-layout — createFrame without layoutMode assignment
    if (createFrameCount >= 1 && !code.includes("layoutMode")) {
        warnings.push({
            severity: "SEVERE",
            category: "NO_AUTO_LAYOUT",
            message: `❌ RESPONSIVE EKSIK: ${createFrameCount} adet createFrame() cagrisi var ama hicbir layoutMode atamasi yok. ` +
                "Auto-layout olmayan frame'ler responsive degildir, icerige gore boyutlanmaz. " +
                "Her frame icin 'frame.layoutMode = \"VERTICAL\"' (veya HORIZONTAL) + primaryAxisSizingMode ekle.",
        });
    }
    return warnings;
}
function escapeRe(v) {
    return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** True when the node variable `ident` gets a FILL/ABSOLUTE assignment (at `at`) before it is in a parent. */
function isAssignedBeforeAppend(code, ident, at) {
    const id = escapeRe(ident);
    const appendRe = new RegExp(`\\.(?:appendChild|insertChild)\\s*\\([^;]*?(?<![\\w$])${id}(?![\\w$])`);
    const m = appendRe.exec(code);
    if (m)
        return m.index > at;
    // Never appended by name: only warn for nodes created in this code, and only
    // when the code appends nothing at all (a helper may append indirectly).
    const createdRe = new RegExp(`\\b(?:const|let|var)\\s+${id}\\s*=\\s*(?:await\\s+)?[^;\\n]*?(?:figma\\s*\\.\\s*create\\w+\\s*\\(|\\.createInstance\\s*\\(|\\.clone\\s*\\()`);
    return (createdRe.test(code) && !/\.(?:appendChild|insertChild)\s*\(/.test(code));
}
/**
 * True when some RETURNED-style object literal has the keys id, name and type TOGETHER WITH at
 * least one more key. The plugin cuts an id+name+type plain object down to just those three
 * (safeSerialize), so only the additional keys can be lost; `{ id, name, type }` alone loses
 * nothing. Destructuring patterns and parameter lists are never object literals:
 * `const { id, name, type, x } = n`, `({ id, name, type, x }) =>`, `function f({ id, name, type, x })`,
 * `({ id, name, type, x } = {})`, `for (const { ... } of xs)`.
 * A spread (`...rest`) counts as an additional key (it can carry anything).
 */
function hasObjectWithIdNameType(code) {
    const closers = { "{": "}", "(": ")", "[": "]" };
    const stack = [];
    const n = code.length;
    for (let i = 0; i < n; i++) {
        const c = code[i];
        if (c === '"' || c === "'" || c === "`") {
            i++;
            while (i < n && code[i] !== c) {
                if (code[i] === "\\")
                    i++;
                i++;
            }
            continue;
        }
        if (c === "{" || c === "(" || c === "[") {
            stack.push({ ch: c, open: i, segStart: i + 1, segments: [] });
        }
        else if (c === "," &&
            stack.length > 0 &&
            stack[stack.length - 1].ch === "{") {
            const f = stack[stack.length - 1];
            f.segments.push(code.slice(f.segStart, i));
            f.segStart = i + 1;
        }
        else if (c === "}" || c === ")" || c === "]") {
            const f = stack.pop();
            if (!f || closers[f.ch] !== c)
                continue;
            if (f.ch !== "{")
                continue;
            f.segments.push(code.slice(f.segStart, i));
            if (!isBindingPattern(code, f.open, i) &&
                segmentsHaveIdNameTypePlus(f.segments))
                return true;
        }
    }
    return false;
}
/** The `{ ... }` at [open, close] is a destructuring pattern / parameter list, not an object literal. */
function isBindingPattern(code, open, close) {
    if (/\b(?:const|let|var)\s*$/.test(code.slice(Math.max(0, open - 20), open)))
        return true;
    const after = code.slice(close + 1, close + 200);
    // `{...} = expr` (assignment / default value), `[{...}] = arr`
    if (/^\s*(?:\]\s*)?=(?![=>])/.test(after))
        return true;
    // parameter list: `({...}) =>`, `({...}, b) =>`, `function f({...}) {`
    if (/^\s*(?:,[^(){}]*)?\)\s*(?:=>|\{)/.test(after))
        return true;
    return false;
}
function segmentsHaveIdNameTypePlus(segments) {
    const keys = new Set();
    let extra = false;
    for (const raw of segments) {
        const t = raw.trim();
        if (!t)
            continue;
        if (t.startsWith("...")) {
            extra = true;
            continue;
        }
        const m = /^(?:"([^"]*)"|'([^']*)'|([A-Za-z_$][\w$]*))\s*(?::|\(|$)/.exec(t);
        const name = m ? (m[1] ?? m[2] ?? m[3]) : undefined;
        if (name === "id" || name === "name" || name === "type")
            keys.add(name);
        else
            extra = true;
    }
    return keys.size === 3 && extra;
}
//# sourceMappingURL=code-warnings.js.map