/**
 * Bootstrap Injector — figma_get_status yanitina gomulu yonerge.
 *
 * Strateji (v1.10.3):
 * - HER cagrida yalin yuk: critical_rules (8) + anti_patterns + guide_hint
 *   (<= ~3000 karakter). Kurallar sonraki cagrilarda da gelir.
 * - Surecteki ILK cagrida (varsayilan kip) ek olarak gomulu oz
 *   (embedded_skills, <= 8000 karakter).
 * - includeGuide: true -> oz + guide_index; "<skill-adi>" -> o skill'in tam
 *   metni (diskten); "full" -> bes skill'in tam metni (buyuk).
 * - FMCP_BOOTSTRAP ortam degiskeni: lean | essentials (varsayilan) | full.
 * - Her arac yanitina `_nextStep` ipucu (injectNextStep) eklenir.
 */
import { z } from "zod";
import { type GuideSkillName, GUIDE_SKILL_NAMES, type IncludeGuide, type SkillReader } from "./skill-guide.js";
export { GUIDE_SKILL_NAMES };
export type { IncludeGuide };
/**
 * figma_get_status `includeGuide` sema degeri. Sondaki z.string() katidir:
 * yanlis yazilmis ad, "true" metni, sayi ya da null zod'da dusmez, getBootstrap'a ulasir
 * (guide_error). JSON semasinda enum gorunmeye devam eder.
 */
export declare const includeGuideSchema: z.ZodUnion<readonly [z.ZodBoolean, z.ZodEnum<{
    "fmcp-intent-router": "fmcp-intent-router";
    "fmcp-screen-orchestrator": "fmcp-screen-orchestrator";
    "figma-canvas-ops": "figma-canvas-ops";
    "fmcp-screen-recipes": "fmcp-screen-recipes";
    "fmcp-project-rules": "fmcp-project-rules";
}>, z.ZodLiteral<"full">, z.ZodString, z.ZodNumber, z.ZodNull]>;
export type BootstrapMode = "lean" | "essentials" | "full";
export type GuideContent = {
    skill?: GuideSkillName;
    chars?: number;
    content?: string;
    source: string;
    reason?: string;
    skills?: {
        skill: GuideSkillName;
        chars: number;
        content: string;
    }[];
    note?: string;
};
export type BootstrapPayload = {
    version: string;
    self_instruction: string;
    critical_rules: string[];
    anti_patterns: string[];
    guide_hint: string;
    session_tool_count: number;
    reminder?: string;
    embedded_skills?: string;
    embedded_instructions_token_estimate?: number;
    guide_index?: {
        skill: GuideSkillName;
        chars?: number;
    }[];
    guide?: GuideContent;
    guide_error?: {
        message: string;
        valid: readonly string[];
    };
};
export type BootstrapInjectorOptions = {
    /** Gomulu oz (test icin enjekte edilebilir). */
    summary?: string;
    /** Tam metin okuyucu (test icin enjekte edilebilir). */
    readSkill?: SkillReader;
    /** Kip; verilmezse FMCP_BOOTSTRAP ortam degiskeni okunur. */
    mode?: BootstrapMode;
};
/**
 * Bootstrap injector — session-level state.
 */
export declare class BootstrapInjector {
    private firstCallMade;
    private toolCallCount;
    private readonly summary;
    private readonly readSkill;
    private readonly modeOverride?;
    constructor(opts?: BootstrapInjectorOptions);
    /**
     * figma_get_status icin yuk. Yalin cekirdek her cagrida gelir; oz/rehber
     * ilk cagrida (kipe gore) ya da includeGuide ile eklenir.
     */
    getBootstrap(opts?: {
        includeGuide?: IncludeGuide | string | number | null;
    }): BootstrapPayload;
    private addEssentials;
    private addFull;
    /**
     * Generate _nextStep hint for a given tool + result.
     * Claude-facing string directing the next logical action.
     */
    injectNextStep(toolName: string, result: unknown): string | undefined;
    reset(): void;
}
/** Singleton for server process lifetime */
export declare const bootstrapInjector: BootstrapInjector;
//# sourceMappingURL=bootstrap-injector.d.ts.map