/**
 * MCP `tools/list` her oturumda bütün araç açıklamalarını ve parametre `.describe()` metinlerini
 * modele yükler. Bu test o toplamın (scripts/measure-tool-descriptions.mjs, TypeScript AST) bütçeyi
 * aşmamasını ve sürüm tarihçesinin açıklamalara geri sızmamasını korur.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

type Item = { kind: string; text: string; dynamic?: boolean; via?: string };
type Tool = { name: string; chars: number; items: Item[] };

/** v1.10.3 ölçümü (37.156; depthSchema describe'ları dahil) + ~%0,7 pay. Artırmak yerine yeni metni kısalt. */
const TOTAL_BUDGET = 37400;
/** Tek bir araç açıklamasının üst sınırı. */
const MAX_DESCRIPTION = 1000;

function measure(): { total: number; toolCount: number; tools: Tool[] } {
	const script = join(
		__dirname,
		"..",
		"..",
		"scripts",
		"measure-tool-descriptions.mjs",
	);
	const r = spawnSync(process.execPath, [script, "--json"], {
		cwd: join(__dirname, "..", ".."),
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.status !== 0) throw new Error(`ölçüm betiği başarısız: ${r.stderr}`);
	return JSON.parse(r.stdout);
}

describe("araç açıklamaları bütçesi", () => {
	const m = measure();

	it("ölçüm gerçekten araçları buluyor (boş geçmesin)", () => {
		expect(m.toolCount).toBeGreaterThanOrEqual(70);
		expect(m.tools.some((t) => t.name === "figma_execute")).toBe(true);
		expect(m.tools.some((t) => t.name === "figma_get_reactions")).toBe(true);
	});

	it(`toplam açıklama + describe karakteri <= ${TOTAL_BUDGET}`, () => {
		expect(m.total).toBeLessThanOrEqual(TOTAL_BUDGET);
	});

	it("her araç açıklaması sınırın altında", () => {
		for (const t of m.tools) {
			for (const i of t.items) {
				if (i.kind === "description") {
					expect({ tool: t.name, len: i.text.length }).toEqual({
						tool: t.name,
						len: Math.min(i.text.length, MAX_DESCRIPTION),
					});
				}
			}
		}
	});

	it("açıklamalarda sürüm notu (v1.9.8+, v1.8.0: ...) yok", () => {
		const bad: string[] = [];
		for (const t of m.tools) {
			for (const i of t.items) {
				if (/\bv\d+\.\d+/.test(i.text))
					bad.push(`${t.name}: ${i.text.slice(0, 80)}`);
			}
		}
		expect(bad).toEqual([]);
	});

	it("metinler ölçülebiliyor (dinamik ifade yok)", () => {
		const dyn = m.tools.flatMap((t) =>
			t.items.filter((i) => i.dynamic).map(() => t.name),
		);
		expect(dyn).toEqual([]);
	});

	it("fonksiyonla üretilen şemalar (depthSchema) çözülüp sayılıyor", () => {
		const via = m.tools.filter((t) =>
			t.items.some((i) => i.via === "depthSchema" && i.text.length > 0),
		);
		expect(via.map((t) => t.name).sort()).toEqual([
			"figma_get_design_context",
			"figma_get_file_data",
		]);
	});

	it("ortak hedef-dosya metni kısa ve tek tip", () => {
		const shared = new Set<string>();
		for (const t of m.tools) {
			for (const i of t.items) {
				if (i.via === "TARGET_FILE_SCHEMA") shared.add(i.text);
			}
		}
		expect(shared.size).toBe(2);
		for (const s of shared) expect(s.length).toBeLessThanOrEqual(80);
	});
});
