/** B1: output:"file" must surface depth/budget cut notes inline and never claim "complete" when data was cut. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizePluginPayload } from "../../src/core/data-access";
import { applyDepthNotice } from "../../src/core/depth-policy";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "fmcp-file-notes-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const tree = { node: { id: "1:1", name: "n", type: "FRAME", children: [] } };
const file = (data: unknown) =>
	finalizePluginPayload(data, "figma_get_design_context", {
		output: "file",
		dataDir: tmp,
	}) as any;

describe("output:file keeps cut notes in the inline response", () => {
	it("old plugin (depthClamped plugin-too-old) is copied verbatim and the hint is not 'complete'", () => {
		const data = applyDepthNotice(
			{ ...tree, depthClamped: { requested: 6, applied: 3 } },
			{ depth: 6, deepRead: true },
		);
		const res = file(data);
		expect(res.depthClamped).toMatchObject({
			requested: 6,
			applied: 3,
			reason: "plugin-too-old",
		});
		expect(res.hint).not.toContain("Eksiksiz");
		expect(res.hint).toContain("depthClamped");
		// the file still holds the same note
		expect(JSON.parse(readFileSync(res.filePath, "utf8")).depthClamped).toEqual(
			res.depthClamped,
		);
	});

	it("_budgetTruncated and _depthTruncated are copied verbatim", () => {
		const budget = {
			reason: "nodeBudget",
			limit: 20000,
			limitUnit: "nodes",
			nodesCut: 12,
			hint: "x",
		};
		const res = file({
			...tree,
			_budgetTruncated: budget,
			_depthTruncated: { depth: 3, nodes: 4 },
		});
		expect(res._budgetTruncated).toEqual(budget);
		expect(res._depthTruncated).toEqual({ depth: 3, nodes: 4 });
		expect(res.hint).not.toContain("Eksiksiz");
		expect(res.hint).toContain("_budgetTruncated");
	});

	it("no notes: no extra fields and the hint text is unchanged", () => {
		const res = file(tree);
		expect(res.depthClamped).toBeUndefined();
		expect(res._depthTruncated).toBeUndefined();
		expect(res._budgetTruncated).toBeUndefined();
		expect(res.hint).toBe(
			"Eksiksiz, kırpılmamış JSON dosyaya yazıldı (yanıtta veri yok). Dosyayı okuyarak devam edin; dosya sistemine erişiminiz yoksa maxKB (en çok 250) ya da daha dar kapsam (nodeId, depth) kullanın.",
		);
		expect(Object.keys(res).sort()).toEqual(
			["filePath", "hint", "output", "sizeKB", "success", "summary"].sort(),
		);
	});
});
