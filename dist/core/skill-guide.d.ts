/**
 * Tam rehber okuyucu: figma_get_status({includeGuide}) icin skills/<ad>/SKILL.md
 * dosyalarini diskten okur. Paket `skills/` klasorunu tasir.
 *
 * Skill adi yalniz asagidaki bes sabit addan biri olabilir (yol gezinme yok).
 * Bu liste scripts/generate-embedded-skills.mjs icindeki SKILL_NAMES ile
 * ayni olmali; bir testle denetlenir.
 */
export declare const GUIDE_SKILL_NAMES: readonly ["fmcp-intent-router", "fmcp-screen-orchestrator", "figma-canvas-ops", "fmcp-screen-recipes", "fmcp-project-rules"];
export type GuideSkillName = (typeof GUIDE_SKILL_NAMES)[number];
/** true = oz + indeks, ad = tek skill'in tam metni, "full" = bes skill'in tam metni */
export type IncludeGuide = boolean | GuideSkillName | "full";
/** Enjekte edilebilir okuyucu: tam metni (frontmatter'siz) dondurur, okunamazsa firlatir. */
export type SkillReader = (name: GuideSkillName) => string;
export declare function isGuideSkillName(v: unknown): v is GuideSkillName;
export declare function stripFrontmatter(md: string): string;
/**
 * Tam metinden EMBEDDED oz blogunu ve HTML yorum satirlarini cikarir
 * (oz zaten ayri gelir; tam metinde tekrar tasinmaz).
 */
export declare function stripEmbeddedAndComments(md: string): string;
/** ESM altinda bu dosyanin dizini (file:// yigin satirindan); bulunamazsa undefined. */
export declare function moduleDirFromStack(stack?: string): string | undefined;
/** Paket `skills/` klasoru icin aday dizinler (ESM dist/core, ts-jest CJS, giris dosyasi). */
export declare function candidateSkillRoots(): string[];
/** Varsayilan okuyucu: aday dizinleri sirayla dener. */
export declare const defaultSkillReader: SkillReader;
/** Paket-ici goreli yol etiketi (kullanici yolu sizdirmaz). */
export declare function skillSourceLabel(name: GuideSkillName): string;
//# sourceMappingURL=skill-guide.d.ts.map