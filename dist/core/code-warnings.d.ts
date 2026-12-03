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
/** Warning severity — SEVERE violates DS discipline; ADVISORY is a gotcha hint. */
export type WarningSeverity = "SEVERE" | "ADVISORY";
export interface CodeWarning {
    severity: WarningSeverity;
    category: string;
    message: string;
}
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
export declare function scrubCode(code: string, blankStrings: boolean): string;
/**
 * A Plugin API usage that throws (or does not exist) under the manifest setting
 * `"documentAccess": "dynamic-page"`. Source of truth: @figma/plugin-typings
 * (`@deprecated ... will throw` notes, read-only/write-only notes, and the
 * "you must first call loadAllPagesAsync" notes). `detect` receives code with
 * comments AND string contents blanked (see scrubCode).
 *
 * Shared with tests/core/skill-examples.test.ts so skill examples can never
 * teach an API this analyzer would warn about.
 */
export interface SyncOnlyApi {
    /** Stable id used in tests. */
    id: string;
    /** What the AI wrote, for the warning message. */
    label: string;
    /** The async / supported replacement, for the warning message. */
    replacement: string;
    detect: (scrubbed: string) => boolean;
}
export declare const SYNC_ONLY_APIS: readonly SyncOnlyApi[];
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
export declare function analyzeCodeForWarnings(rawCode: string): CodeWarning[];
//# sourceMappingURL=code-warnings.d.ts.map