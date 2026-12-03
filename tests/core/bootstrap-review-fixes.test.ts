/**
 * Dilim 1 bağımsız inceleme düzeltmeleri: includeGuide zod geçişi, GUIDE_HINT,
 * öz tutarlılığı, tam metin temizliği, aday sırası, üretici sıkılığı.
 */
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
	BootstrapInjector,
	GUIDE_SKILL_NAMES,
	includeGuideSchema,
} from "../../src/core/bootstrap-injector";
import { EMBEDDED_SKILLS_SUMMARY } from "../../src/core/embedded-skills";
import {
	candidateSkillRoots,
	defaultSkillReader,
} from "../../src/core/skill-guide";

const ROOT = resolve(__dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "generate-embedded-skills.mjs");
const size = (v: unknown) => JSON.stringify(v).length;
// local-plugin-only.ts kaydındaki şemayla aynı biçim: includeGuideSchema.optional()
const toolShape = z.object({ includeGuide: includeGuideSchema.optional() });

describe("includeGuide: gerçek zod şemasından işleyiciye (Ö4)", () => {
	it("araç kaydı bu şemayı kullanıyor", () => {
		const src = readFileSync(join(ROOT, "src", "local-plugin-only.ts"), "utf8");
		expect(src).toMatch(/includeGuide:\s*includeGuideSchema\s*\.optional\(\)/);
	});

	it.each([true, false, "true", "false", "bogus", "figma-canvas-ops", "full"])(
		"%j şemadan geçer",
		(v) => {
			expect(toolShape.safeParse({ includeGuide: v }).success).toBe(true);
		},
	);

	it("yoksa geçer; sayı ve null da şemadan geçer, işleyicide guide_error olur (çağrı düşmüyor)", () => {
		expect(toolShape.safeParse({}).success).toBe(true);
		for (const v of [1, 0, null]) {
			expect(toolShape.safeParse({ includeGuide: v }).success).toBe(true);
		}
		expect(toolShape.safeParse({ includeGuide: {} }).success).toBe(false);
		for (const v of [1, 0, null]) {
			const p = through(v);
			expect(p.guide_error?.message).toContain(String(v));
			expect(p.guide_error?.valid).toContain("full");
			expect(p.guide).toBeUndefined();
		}
	});

	it("JSON şemasında beş ad ve boolean görünmeye devam ediyor", () => {
		const js = JSON.stringify(z.toJSONSchema(toolShape));
		for (const n of GUIDE_SKILL_NAMES) expect(js).toContain(n);
		expect(js).toContain("boolean");
	});

	function through(v: unknown) {
		const parsed = toolShape.parse({ includeGuide: v });
		const inj = new BootstrapInjector({
			summary: "OZ",
			readSkill: (n) => `T ${n}`,
			mode: "essentials",
		});
		inj.getBootstrap();
		return inj.getBootstrap({ includeGuide: parsed.includeGuide });
	}

	it('"true" -> oz + indeks', () => {
		const p = through("true");
		expect(p.embedded_skills).toBe("OZ");
		expect(p.guide_index).toHaveLength(5);
		expect(p.guide_error).toBeUndefined();
	});

	it('"false" -> yalın yük', () => {
		const p = through("false");
		expect(p.embedded_skills).toBeUndefined();
		expect(p.guide_error).toBeUndefined();
	});

	it("true -> oz + indeks", () => {
		expect(through(true).guide_index).toHaveLength(5);
	});

	it('"bogus" -> guide_error, çağrı düşmez', () => {
		const p = through("bogus");
		expect(p.guide_error?.valid).toEqual([...GUIDE_SKILL_NAMES, "full"]);
		expect(p.critical_rules).toHaveLength(8);
	});

	it("ad -> tam metin", () => {
		expect(through("figma-canvas-ops").guide?.content).toBe(
			"T figma-canvas-ops",
		);
	});
});

describe("GUIDE_HINT ve yük boyutları (Ö3)", () => {
	const inj = () => new BootstrapInjector({ mode: "essentials" });

	it("ipucu: oz almadıysan includeGuide:true, canvas-ops ve orchestrator yönlendirmesi", () => {
		const i = inj();
		i.getBootstrap();
		const hint = i.getBootstrap().guide_hint;
		expect(hint).toContain("embedded_skills almadiysan");
		expect(hint).toContain("figma_get_status({includeGuide:true})");
		expect(hint).toContain('"figma-canvas-ops"');
		expect(hint).toContain('"fmcp-screen-orchestrator"');
		for (const n of GUIDE_SKILL_NAMES) expect(hint).toContain(n);
	});

	it("gerçek özle yalın yük <= 3000, ilk yük <= 10000", () => {
		const i = inj();
		const first = i.getBootstrap();
		const next = i.getBootstrap();
		expect(first.embedded_skills).toBe(EMBEDDED_SKILLS_SUMMARY);
		expect(size(first)).toBeLessThanOrEqual(10000);
		expect(size(next)).toBeLessThanOrEqual(3000);
	});
});

describe("öz tutarlılığı (Ö1/Ö2/K1/K2/K8)", () => {
	const sections = EMBEDDED_SKILLS_SUMMARY.split(/^### /m).filter(Boolean);

	it("öz toplamı <= 8000", () => {
		expect(EMBEDDED_SKILLS_SUMMARY.length).toBeLessThanOrEqual(8000);
	});

	it("beş bölüm var ve her biri kendi adıyla Tam metin satırıyla bitiyor", () => {
		expect(sections).toHaveLength(5);
		for (const sec of sections) {
			const name = sec.split("\n")[0].trim();
			expect(GUIDE_SKILL_NAMES as readonly string[]).toContain(name);
			expect(sec.trimEnd().split("\n").pop()).toBe(
				`Tam metin: figma_get_status({includeGuide:"${name}"})`,
			);
		}
	});

	it("## Öz başlığı gömülü metinde yok; LIBRARY_MISMATCH yok", () => {
		expect(EMBEDDED_SKILLS_SUMMARY).not.toMatch(/^## Öz/m);
		expect(EMBEDDED_SKILLS_SUMMARY).not.toContain("LIBRARY_MISMATCH");
	});

	it("DS sırası tek: kayıt, canlı keşif, ancak boşsa bir kez Hangi DS?", () => {
		const router = sections.find((s) => s.startsWith("fmcp-intent-router"))!;
		const orch = sections.find((s) =>
			s.startsWith("fmcp-screen-orchestrator"),
		)!;
		for (const t of [router, orch]) {
			expect(t).toContain("Hangi DS?");
			expect(t).toContain("figma_get_design_system_summary");
		}
		expect(router).not.toMatch(/önce "Hangi DS\?" diye sor/);
	});

	it("onay: yalnız yıkıcı işlem + yeni ekran özeti; kütüphane farkı sorusu", () => {
		const router = sections.find((s) => s.startsWith("fmcp-intent-router"))!;
		const orch = sections.find((s) =>
			s.startsWith("fmcp-screen-orchestrator"),
		)!;
		expect(router).not.toContain("Onay kapısı atlanmaz");
		expect(orch).toContain("yeni ekran kurmadan önce tek seferlik özet");
		expect(orch).toContain("kayıttakinden farklıysa hangisi diye sor");
	});

	it("K1: Bitiş hem scan(85) hem validate(80)", () => {
		const orch = sections.find((s) =>
			s.startsWith("fmcp-screen-orchestrator"),
		)!;
		expect(orch).toMatch(/figma_scan_ds_compliance` \(eşik 85\)/);
		expect(orch).toContain("minScore=80");
	});

	it("K2/K8: canvas-ops alias, fontSize, ağırlık, errorCategory", () => {
		const c = sections.find((s) => s.startsWith("figma-canvas-ops"))!;
		expect(c).toContain("Alias zincirini kendin çözme");
		expect(c).toContain("`fontSize`'a elle değer atama");
		expect(c).toContain("listAvailableFontsAsync");
		expect(c).toContain("errorCategory");
		expect(c).toContain("STATE_UNKNOWN");
	});

	it("kural 1 ve _nextStep özle uyumlu (önce DS kimliği)", () => {
		const i = new BootstrapInjector();
		const r1 = i.getBootstrap().critical_rules[0];
		expect(r1).toMatch(/DS kimligi/);
		const ns = i.injectNextStep("figma_get_status", { pluginConnected: true });
		expect(ns).toMatch(/registry_then_live_discovery/);
	});
});

describe("skill-guide (K3, K7)", () => {
	it("aday dizinler cwd/skills içermez", () => {
		const evil = mkdtempSync(join(tmpdir(), "fmcp-cwd-"));
		const spy = jest.spyOn(process, "cwd").mockReturnValue(evil);
		try {
			const roots = candidateSkillRoots();
			expect(roots).not.toContain(join(evil, "skills"));
			expect(roots.length).toBeGreaterThan(0);
		} finally {
			spy.mockRestore();
			rmSync(evil, { recursive: true, force: true });
		}
	});

	it("aday sırası: önce modülün kendi paketi (__dirname), sonra giriş dosyası", () => {
		const roots = candidateSkillRoots();
		expect(roots[0]).toBe(join(ROOT, "skills"));
	});

	it.each([...GUIDE_SKILL_NAMES])(
		"%s tam metni öz bloğu ve HTML yorumu taşımaz",
		(name) => {
			const t = defaultSkillReader(name);
			expect(t).not.toContain("EMBEDDED:");
			expect(t).not.toContain("<!--");
			expect(t.length).toBeGreaterThan(500);
		},
	);
});

describe("üretici sıkılığı (K4, K9)", () => {
	let root: string;
	const run = (...args: string[]) =>
		spawnSync(
			process.execPath,
			[SCRIPT, "--root", root, "--out", join(root, "o.ts"), ...args],
			{ encoding: "utf8" },
		);
	const put = (name: string, body: string) => {
		const d = join(root, "skills", name);
		mkdirSync(d, { recursive: true });
		writeFileSync(join(d, "SKILL.md"), body);
	};
	const ok = "<!-- EMBEDDED:START -->\n## Öz\nkural\n<!-- EMBEDDED:END -->\n";
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "fmcp-gen2-"));
		for (const n of GUIDE_SKILL_NAMES) put(n, ok);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("temiz girdi geçer; çıktıda ## Öz yok", () => {
		const r = run();
		expect(r.status).toBe(0);
		const out = readFileSync(join(root, "o.ts"), "utf8");
		expect(out).not.toContain("## Öz");
		expect(out).toContain("### fmcp-intent-router\nkural");
	});

	it("ikinci START/END çifti hata", () => {
		put("fmcp-project-rules", ok + "\n" + ok);
		const r = run();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("tam bir kez");
	});

	it("düzyazıda satır içi işaret anması sayılmaz", () => {
		put(
			"fmcp-project-rules",
			ok +
				"\nİşaret `<!-- EMBEDDED:START -->` ve `<!-- EMBEDDED:END -->` ile verilir.\n",
		);
		expect(run().status).toBe(0);
	});

	it("işaret eksikse hata", () => {
		put("fmcp-project-rules", "<!-- EMBEDDED:START -->\nx\n");
		expect(run().status).toBe(1);
	});

	it("bilinmeyen argümanda exit 2 ve dosya yazılmaz", () => {
		const r = run("--chek");
		expect(r.status).toBe(2);
		expect(() => readFileSync(join(root, "o.ts"))).toThrow();
	});
});
