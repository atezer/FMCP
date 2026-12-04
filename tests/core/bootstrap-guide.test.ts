import {
	BootstrapInjector,
	GUIDE_SKILL_NAMES,
} from "../../src/core/bootstrap-injector";
import {
	defaultSkillReader,
	stripFrontmatter,
} from "../../src/core/skill-guide";

const FAKE_SUMMARY = "x".repeat(8000);
const fakeReader = (name: string) => `FULL TEXT of ${name}\n`.repeat(3).trim();
const size = (v: unknown) => JSON.stringify(v).length;

function make(mode?: "lean" | "essentials" | "full", readSkill = fakeReader) {
	return new BootstrapInjector({ summary: FAKE_SUMMARY, readSkill, mode });
}

describe("getBootstrap — boyut ve icerik", () => {
	it("yalin yuk <= 3000 karakter ve 8 kural + anti-pattern icerir", () => {
		const inj = make();
		inj.getBootstrap();
		const lean = inj.getBootstrap();
		expect(size(lean)).toBeLessThanOrEqual(3000);
		expect(lean.critical_rules).toHaveLength(8);
		expect(lean.anti_patterns.length).toBeGreaterThan(0);
		expect(lean.guide_hint).toContain("includeGuide");
		expect(lean.session_tool_count).toBe(2);
		expect(lean.embedded_skills).toBeUndefined();
		expect(lean.reminder).not.toMatch(/initial/i);
	});

	it("ilk cagri oz (8000 sinirinda bile) ile <= 10000 karakter", () => {
		const first = make().getBootstrap();
		expect(first.embedded_skills).toHaveLength(8000);
		expect(first.embedded_instructions_token_estimate).toBe(2000);
		expect(size(first)).toBeLessThanOrEqual(10000);
	});

	it("ikinci cagri da critical_rules icerir, oz tekrarlanmaz", () => {
		const inj = make();
		inj.getBootstrap();
		const second = inj.getBootstrap();
		expect(second.critical_rules).toHaveLength(8);
		expect(second.embedded_skills).toBeUndefined();
	});

	it("reset() ilk cagri davranisini geri getirir", () => {
		const inj = make();
		inj.getBootstrap();
		inj.reset();
		expect(inj.getBootstrap().embedded_skills).toBeDefined();
	});
});

describe("includeGuide", () => {
	it("true: ilk cagri olmasa da oz + guide_index verir", () => {
		const inj = make();
		inj.getBootstrap();
		const p = inj.getBootstrap({ includeGuide: true });
		expect(p.embedded_skills).toHaveLength(8000);
		expect(p.guide_index).toHaveLength(5);
		expect(p.guide_index?.[0].chars).toBe(
			fakeReader(GUIDE_SKILL_NAMES[0]).length,
		);
	});

	it("true: okuyucu bozuksa indeks karakter sayisiz gelir", () => {
		const inj = make("essentials", () => {
			throw new Error("x");
		});
		const p = inj.getBootstrap({ includeGuide: true });
		expect(p.guide_index?.every((g) => g.chars === undefined)).toBe(true);
	});

	it("ad: tam metin (sahte okuyucu), oz eklenmez", () => {
		const inj = make();
		inj.getBootstrap();
		const p = inj.getBootstrap({ includeGuide: "figma-canvas-ops" });
		expect(p.guide).toMatchObject({
			skill: "figma-canvas-ops",
			content: fakeReader("figma-canvas-ops"),
			source: "skills/figma-canvas-ops/SKILL.md",
		});
		expect(p.guide?.chars).toBe(p.guide?.content?.length);
		expect(p.embedded_skills).toBeUndefined();
		expect(p.critical_rules).toHaveLength(8);
	});

	it("ad: okunamazsa oz + essentials-fallback + neden", () => {
		const inj = make("essentials", () => {
			throw new Error("ENOENT");
		});
		inj.getBootstrap();
		const p = inj.getBootstrap({ includeGuide: "fmcp-project-rules" });
		expect(p.guide?.source).toBe("essentials-fallback");
		expect(p.guide?.reason).toContain("ENOENT");
		expect(p.embedded_skills).toHaveLength(8000);
	});

	it("full: bes skill'in tam metni", () => {
		const p = make("lean").getBootstrap({ includeGuide: "full" });
		expect(p.guide?.skills).toHaveLength(5);
		expect(p.guide?.note).toMatch(/Buyuk/);
	});

	it("bilinmeyen ad: firlatmaz, guide_error + gecerli adlar; yol gezinme reddedilir", () => {
		const inj = make();
		const p = inj.getBootstrap({ includeGuide: "../../etc/passwd" as never });
		expect(p.guide_error?.valid).toEqual([...GUIDE_SKILL_NAMES, "full"]);
		expect(p.guide).toBeUndefined();
	});

	it("varsayilan okuyucu yol gezinmeyi reddeder", () => {
		expect(() => defaultSkillReader("../x" as never)).toThrow(/unknown skill/);
	});
});

describe("FMCP_BOOTSTRAP kipleri", () => {
	const saved = process.env.FMCP_BOOTSTRAP;
	afterEach(() => {
		if (saved === undefined) delete process.env.FMCP_BOOTSTRAP;
		else process.env.FMCP_BOOTSTRAP = saved;
	});
	const fromEnv = () =>
		new BootstrapInjector({ summary: FAKE_SUMMARY, readSkill: fakeReader });

	it("lean: oz kendiliginden gelmez", () => {
		process.env.FMCP_BOOTSTRAP = "lean";
		const p = fromEnv().getBootstrap();
		expect(p.embedded_skills).toBeUndefined();
		expect(size(p)).toBeLessThanOrEqual(3000);
	});

	it("essentials ve gecersiz deger: ilk cagrida oz", () => {
		process.env.FMCP_BOOTSTRAP = "essentials";
		expect(fromEnv().getBootstrap().embedded_skills).toBeDefined();
		process.env.FMCP_BOOTSTRAP = "bogus";
		expect(fromEnv().getBootstrap().embedded_skills).toBeDefined();
		delete process.env.FMCP_BOOTSTRAP;
		expect(fromEnv().getBootstrap().embedded_skills).toBeDefined();
	});

	it("full: ilk cagrida tam rehber, ikincide yalin", () => {
		process.env.FMCP_BOOTSTRAP = "full";
		const inj = fromEnv();
		expect(inj.getBootstrap().guide?.skills).toHaveLength(5);
		expect(inj.getBootstrap().guide).toBeUndefined();
	});

	it("full: okunamazsa oz yedegi", () => {
		process.env.FMCP_BOOTSTRAP = "full";
		const inj = new BootstrapInjector({
			summary: FAKE_SUMMARY,
			readSkill: () => {
				throw new Error("boom");
			},
		});
		const p = inj.getBootstrap();
		expect(p.guide?.source).toBe("essentials-fallback");
		expect(p.embedded_skills).toBeDefined();
	});
});

describe("skill-guide", () => {
	it("frontmatter'i soyar", () => {
		expect(stripFrontmatter("---\nname: a\n---\n# H\nbody\n")).toBe(
			"# H\nbody",
		);
		expect(stripFrontmatter("# H\nbody")).toBe("# H\nbody");
	});

	it("varsayilan okuyucu gercek skill dosyasini diskten okur", () => {
		const text = defaultSkillReader("fmcp-project-rules");
		expect(text.length).toBeGreaterThan(100);
		expect(text.startsWith("---")).toBe(false);
	});
});

describe("getBootstrap — ilk cagri adla gelirse oz kaybolmaz", () => {
	it("essentials kipinde ilk cagri skill adiyla: tam metin + oz", () => {
		const first = make().getBootstrap({ includeGuide: "figma-canvas-ops" });
		expect(first.guide?.skill).toBe("figma-canvas-ops");
		expect(first.embedded_skills).toHaveLength(8000);
	});

	it("essentials kipinde ilk cagri gecersiz adla: hata notu + oz", () => {
		const first = make().getBootstrap({
			includeGuide: "yok" as unknown as true,
		});
		expect(first.guide_error).toBeDefined();
		expect(first.embedded_skills).toHaveLength(8000);
	});

	it("lean kipinde ilk cagri skill adiyla: oz eklenmez", () => {
		const first = make("lean").getBootstrap({
			includeGuide: "figma-canvas-ops",
		});
		expect(first.guide?.content).toBeDefined();
		expect(first.embedded_skills).toBeUndefined();
	});

	it("ikinci cagri skill adiyla: yalniz tam metin", () => {
		const inj = make();
		inj.getBootstrap();
		const second = inj.getBootstrap({ includeGuide: "figma-canvas-ops" });
		expect(second.guide?.content).toBeDefined();
		expect(second.embedded_skills).toBeUndefined();
	});
});

describe("moduleDirFromStack", () => {
	it("ESM yigin satirindaki file:// adresinden dizini cikarir", () => {
		const { moduleDirFromStack } = require("../../src/core/skill-guide");
		const stack =
			"Error\n    at candidateSkillRoots (file:///opt/pkg%20x/dist/core/skill-guide.js:40:15)";
		expect(moduleDirFromStack(stack)).toBe("/opt/pkg x/dist/core");
		expect(
			moduleDirFromStack("Error\n    at x (/a/b/skill-guide.ts:1:1)"),
		).toBeUndefined();
	});
});
