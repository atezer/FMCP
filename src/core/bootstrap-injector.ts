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
import { EMBEDDED_SKILLS_SUMMARY } from "./embedded-skills.js";
import {
	type GuideSkillName,
	GUIDE_SKILL_NAMES,
	type IncludeGuide,
	type SkillReader,
	defaultSkillReader,
	isGuideSkillName,
	skillSourceLabel,
} from "./skill-guide.js";
import { FMCP_VERSION } from "./version.js";

export { GUIDE_SKILL_NAMES };
export type { IncludeGuide };

/**
 * figma_get_status `includeGuide` sema degeri. Sondaki z.string() katidir:
 * yanlis yazilmis ad, "true" metni, sayi ya da null zod'da dusmez, getBootstrap'a ulasir
 * (guide_error). JSON semasinda enum gorunmeye devam eder.
 */
export const includeGuideSchema = z.union([
	z.boolean(),
	z.enum(GUIDE_SKILL_NAMES),
	z.literal("full"),
	z.string(),
	// 1, 0, null ... de cagriyi dusurmesin: getBootstrap bunlari guide_error'a cevirir (boolean'a CEVRILMEZ).
	z.number(),
	z.null(),
]);

/** Critical rules (Katman 5 — 8 direktif) */
const CRITICAL_RULES = [
	"1. FIRST: DS kimligi (kayit active-ds; yoksa canli kesif), sonra figma_get_design_system_summary ile DS state kontrol et",
	"2. BLANK FILE: 0 component/0 variable tespit edilirse 4 secenek sun: (a) team library import, (b) figma_create_mini_ds, (c) template kopyala, (d) linter-off — secim yapilmadan createFrame YASAK",
	"3. POST-EXECUTE: Her figma_execute sonrasi _POST_EXECUTE_SCAN_BLOCKING flag'i kontrol, varsa kodu duzelt ve retry — 'dosyada DS yok, gecerli degil' diye SKIP ETME",
	"4. SCREENSHOT: returnMode 'file'/'summary'/'regions' kullan, 'base64' sadece kullanici explicit isterse",
	"5. DISCOVERY: maks 12 figma_get_* cagrisi sonra plan sun",
	"6. SCAN: Ekran tamamlandiginda figma_scan_ds_compliance(threshold=85) ZORUNLU, skor <85 ise duzelt",
	"7. NEGATIVE INTENT: Kullanici 'X atla', 'X'e bakma', 'X disinda' dediyse exclude_references state'e yaz",
	"8. SUPPRESSION: BLOCKING flag'i 'bu projede gecerli degil', 'simdilik skip' gibi rasyonellestirme YASAK — kok nedeni duzelt. Aksi halde server HARD_ERROR doner.",
];

const ANTI_PATTERNS = [
	"Ham createFrame + hardcoded fill/padding/fontSize — DS'siz uretim denemesi",
	"BLOCKING flag'i 'bu projede yok' diye skip etme",
	"base64 screenshot default kullanma (~30K token context)",
	"Discovery 12+ call (plan sunmadan)",
	"ask_user_input_v0 3+ soru ust uste",
];

export type BootstrapMode = "lean" | "essentials" | "full";

export type GuideContent = {
	skill?: GuideSkillName;
	chars?: number;
	content?: string;
	source: string;
	reason?: string;
	skills?: { skill: GuideSkillName; chars: number; content: string }[];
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
	guide_index?: { skill: GuideSkillName; chars?: number }[];
	guide?: GuideContent;
	guide_error?: { message: string; valid: readonly string[] };
};

export type BootstrapInjectorOptions = {
	/** Gomulu oz (test icin enjekte edilebilir). */
	summary?: string;
	/** Tam metin okuyucu (test icin enjekte edilebilir). */
	readSkill?: SkillReader;
	/** Kip; verilmezse FMCP_BOOTSTRAP ortam degiskeni okunur. */
	mode?: BootstrapMode;
};

const SELF_INSTRUCTION =
	"Bu directives'i oturum boyunca uygula. Kullanici explicit aksini soylemedikce sapma.";

const GUIDE_HINT = `Bu sohbette embedded_skills almadiysan once figma_get_status({includeGuide:true}) cagir. Oz yetmezse tam metin: includeGuide:"<ad>" (figma_execute ile yazmadan once "figma-canvas-ops", ekran kurmadan once "fmcp-screen-orchestrator"). Adlar: ${GUIDE_SKILL_NAMES.join("|")}.`;

const REMINDER =
	"Kurallar her figma_get_status yanitinda gelir; oturum boyunca gecerli.";

function resolveMode(explicit?: BootstrapMode): BootstrapMode {
	if (explicit) return explicit;
	const v = process.env.FMCP_BOOTSTRAP;
	return v === "lean" || v === "full" || v === "essentials" ? v : "essentials";
}

/**
 * Bootstrap injector — session-level state.
 */
export class BootstrapInjector {
	private firstCallMade = false;
	private toolCallCount = 0;
	private readonly summary: string;
	private readonly readSkill: SkillReader;
	private readonly modeOverride?: BootstrapMode;

	constructor(opts: BootstrapInjectorOptions = {}) {
		this.summary = opts.summary ?? EMBEDDED_SKILLS_SUMMARY;
		this.readSkill = opts.readSkill ?? defaultSkillReader;
		this.modeOverride = opts.mode;
	}

	/**
	 * figma_get_status icin yuk. Yalin cekirdek her cagrida gelir; oz/rehber
	 * ilk cagrida (kipe gore) ya da includeGuide ile eklenir.
	 */
	getBootstrap(
		opts: { includeGuide?: IncludeGuide | string | number | null } = {},
	): BootstrapPayload {
		this.toolCallCount++;
		const isFirst = !this.firstCallMade;
		this.firstCallMade = true;
		const mode = resolveMode(this.modeOverride);

		const payload: BootstrapPayload = {
			version: FMCP_VERSION,
			self_instruction: SELF_INSTRUCTION,
			critical_rules: CRITICAL_RULES,
			anti_patterns: ANTI_PATTERNS,
			guide_hint: GUIDE_HINT,
			session_tool_count: this.toolCallCount,
		};
		if (!isFirst) payload.reminder = REMINDER;

		let ig = opts.includeGuide;
		// Bazi istemciler boolean'i metin olarak yollar.
		if (ig === "true") ig = true;
		else if (ig === "false") ig = false;
		if (ig === undefined || ig === false) {
			if (isFirst && mode === "essentials") this.addEssentials(payload);
			else if (isFirst && mode === "full") this.addFull(payload);
			return payload;
		}
		if (ig === true) {
			this.addEssentials(payload);
			payload.guide_index = GUIDE_SKILL_NAMES.map((skill) => {
				try {
					return { skill, chars: this.readSkill(skill).length };
				} catch {
					return { skill };
				}
			});
			return payload;
		}
		if (ig === "full") {
			this.addFull(payload);
			return payload;
		}
		// Ilk cagri adla ya da gecersiz adla gelse de varsayilan kipte oz kaybolmaz.
		if (isFirst && mode === "essentials") this.addEssentials(payload);
		if (isGuideSkillName(ig)) {
			try {
				const content = this.readSkill(ig);
				payload.guide = {
					skill: ig,
					chars: content.length,
					content,
					source: skillSourceLabel(ig),
				};
			} catch (e) {
				this.addEssentials(payload);
				payload.guide = {
					skill: ig,
					source: "essentials-fallback",
					reason: e instanceof Error ? e.message : String(e),
				};
			}
			return payload;
		}
		payload.guide_error = {
			message: `Bilinmeyen skill adi: ${String(ig).slice(0, 60)}`,
			valid: [...GUIDE_SKILL_NAMES, "full"],
		};
		return payload;
	}

	private addEssentials(payload: BootstrapPayload): void {
		payload.embedded_skills = this.summary;
		payload.embedded_instructions_token_estimate = Math.ceil(
			this.summary.length / 4,
		);
	}

	private addFull(payload: BootstrapPayload): void {
		try {
			const skills = GUIDE_SKILL_NAMES.map((skill) => {
				const content = this.readSkill(skill);
				return { skill, chars: content.length, content };
			});
			payload.guide = {
				source: "skills/*/SKILL.md",
				skills,
				note: `Buyuk yuk (~${skills.reduce((n, s) => n + s.chars, 0)} karakter). Gerekmedikce includeGuide:true (oz) ya da tek skill kullan.`,
			};
		} catch (e) {
			this.addEssentials(payload);
			payload.guide = {
				source: "essentials-fallback",
				reason: e instanceof Error ? e.message : String(e),
			};
		}
	}

	/**
	 * Generate _nextStep hint for a given tool + result.
	 * Claude-facing string directing the next logical action.
	 */
	injectNextStep(toolName: string, result: unknown): string | undefined {
		if (!result || typeof result !== "object") return undefined;
		const r = result as Record<string, unknown>;

		switch (toolName) {
			case "figma_get_status": {
				if (r.pluginConnected)
					return "resolve_ds_identity_registry_then_live_discovery_then_figma_get_design_system_summary";
				return "plugin_not_connected_ask_user_to_open_figma_plugin";
			}
			case "figma_get_design_system_summary": {
				const comps = (r.components as number | undefined) ?? 0;
				const sets = (r.componentSets as number | undefined) ?? 0;
				const vars =
					(r.variableCollections as unknown[] | undefined)?.length ?? 0;
				if (comps === 0 && sets === 0 && vars === 0) {
					return "BLANK_FILE_DIALOG_REQUIRED: 4 secenek sun (a) library import (b) figma_create_mini_ds (c) template (d) linter-off — secim yapmadan createFrame YASAK";
				}
				return "load_components_and_variables_via_team_library_api";
			}
			case "figma_execute": {
				if (
					r._POST_EXECUTE_SCAN_BLOCKING ||
					r._DESIGN_SYSTEM_VIOLATIONS_BLOCKING
				) {
					return "BLOCKING_detected — fix_unbound_nodes_and_retry — DO NOT rationalize or skip";
				}
				if (r._DISCOVERY_BUDGET_EXCEEDED_BLOCKING) {
					return "discovery_budget_exceeded — plan_sun_to_user_and_await_approval";
				}
				return "continue_with_next_section_or_call_figma_scan_ds_compliance_when_done";
			}
			case "figma_scan_ds_compliance":
			case "figma_validate_screen": {
				if (r.passed === false) {
					return "bind_violations_listed_in_samples_then_rescan";
				}
				return "ready_to_report_to_user_with_coverage_summary";
			}
			case "figma_capture_screenshot": {
				const mode = (r.mode as string | undefined) ?? "unknown";
				if (mode === "base64") {
					return "next_time_prefer_returnMode_file_or_summary_to_save_context";
				}
				return "continue_with_design_or_validation_flow";
			}
			case "figma_create_mini_ds": {
				if (r.success) {
					return "mini_ds_ready — call_figma_execute_to_build_screen_using_new_components_and_variables";
				}
				return "mini_ds_failed — report_error_to_user";
			}
			default:
				return undefined;
		}
	}

	reset(): void {
		this.firstCallMade = false;
		this.toolCallCount = 0;
	}
}

/** Singleton for server process lifetime */
export const bootstrapInjector = new BootstrapInjector();
