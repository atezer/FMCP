import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUIDE_SKILL_NAMES } from "../../src/core/skill-guide";

const SCRIPT = join(
	__dirname,
	"..",
	"..",
	"scripts",
	"generate-embedded-skills.mjs",
);
const NAMES = [...GUIDE_SKILL_NAMES];

let root: string;
let out: string;

function skill(name: string, body: string) {
	const dir = join(root, "skills", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), body);
}
const marked = (inner: string) =>
	`---\nname: x\n---\n# T\n<!-- EMBEDDED:START -->\n${inner}\n<!-- EMBEDDED:END -->\n\n## Gövde\nuzun metin\n`;

function fillAll(inner = "## Öz\nkısa kural") {
	for (const n of NAMES) skill(n, marked(inner));
}

function run(...args: string[]) {
	return spawnSync(
		process.execPath,
		[SCRIPT, "--root", root, "--out", out, ...args],
		{
			encoding: "utf8",
		},
	);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "fmcp-gen-"));
	out = join(root, "out.ts");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("generate-embedded-skills", () => {
	it("uretici adlari skill-guide.ts ile ayni", () => {
		const names = JSON.parse(
			execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`import {SKILL_NAMES} from ${JSON.stringify(`file://${SCRIPT}`)};console.log(JSON.stringify(SKILL_NAMES))`,
				],
				{ encoding: "utf8" },
			),
		);
		expect(names).toEqual(NAMES);
	});

	it("isaretli dosyalardan uretir; <!-- kalmaz, basliklar duz satir", () => {
		fillAll("<!-- gizli not -->\n## Öz\nkural 1\n\n\n\nkural 2   ");
		const r = run();
		expect(r.status).toBe(0);
		const text = readFileSync(out, "utf8");
		expect(text).not.toContain("<!--");
		expect(text).toContain("### fmcp-intent-router\\n".replace("\\n", "\n"));
		expect(text).toContain("EMBEDDED_SKILL_NAMES");
		expect(text).toContain("EMBEDDED_SKILLS_CHARS");
		expect(text).not.toMatch(/gizli not/);
		expect(text).not.toMatch(/uzun metin/);
	});

	it("deterministik: iki uretim ayni, --check gecer", () => {
		fillAll();
		run();
		const a = readFileSync(out, "utf8");
		run();
		expect(readFileSync(out, "utf8")).toBe(a);
		expect(run("--check").status).toBe(0);
	});

	it("--check: dosya eskiyse exit 1 ve dosyayi degistirmez", () => {
		fillAll();
		run();
		const before = readFileSync(out, "utf8");
		skill(NAMES[0], marked("## Öz\nfarklı"));
		const r = run("--check");
		expect(r.status).toBe(1);
		expect(readFileSync(out, "utf8")).toBe(before);
	});

	it("--check: cikti dosyasi yoksa exit 1", () => {
		fillAll();
		expect(run("--check").status).toBe(1);
	});

	it("isaret yok -> exit 1 (sessiz yedek yok)", () => {
		fillAll();
		skill(NAMES[2], "# T\n## Essentials\nvar ama isaret yok\n");
		const r = run();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(NAMES[2]);
	});

	it("ters sirali isaret -> exit 1", () => {
		fillAll();
		skill(NAMES[1], "# T\n<!-- EMBEDDED:END -->\nx\n<!-- EMBEDDED:START -->\n");
		expect(run().status).toBe(1);
	});

	it("eksik dosya -> exit 1", () => {
		fillAll();
		rmSync(join(root, "skills", NAMES[4]), { recursive: true });
		const r = run();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(NAMES[4]);
	});

	it("butce asimi (>8000) -> skill basina dokum + exit 1, dosya yazilmaz", () => {
		fillAll("a".repeat(1700));
		const r = run();
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/8000/);
		for (const n of NAMES) expect(r.stderr).toContain(n);
		expect(() => readFileSync(out)).toThrow();
	});

	it("butce icinde (~7200) gecer", () => {
		fillAll("a".repeat(1400));
		expect(run().status).toBe(0);
	});
});
