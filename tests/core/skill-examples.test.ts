/**
 * Skill code examples must not teach Plugin API usage that throws under
 * documentAccess "dynamic-page". Uses the same SYNC_ONLY_APIS list as the
 * figma_execute static analyzer (src/core/code-warnings.ts).
 *
 * Wrong-example convention: a line inside a fenced block that contains a
 * marker (❌, YASAK, KÖTÜ, WRONG, BAD) is skipped, and a fence whose info
 * string contains "wrong" or "bad" (e.g. ```js wrong) is skipped entirely.
 * Tables outside fences (the "❌ YASAK | ✅ ZORUNLU" lists) are never scanned.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SYNC_ONLY_APIS, scrubCode } from "../../src/core/code-warnings";

const ROOT = join(__dirname, "..", "..");
const LANGS = new Set(["js", "javascript", "ts", "typescript"]);
const MARKER = /❌|YASAK|KÖTÜ|WRONG|\bBAD\b/;

function markdownFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...markdownFiles(p));
		else if (name.endsWith(".md")) out.push(p);
	}
	return out;
}

export interface Block {
	file: string;
	line: number;
	code: string;
}

export function extractBlocks(file: string, text: string): Block[] {
	const blocks: Block[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = /^\s*(`{3,})\s*([A-Za-z]*)\s*(.*)$/.exec(lines[i]);
		if (!open) continue;
		const fence = open[1];
		const lang = open[2].toLowerCase();
		const rest = open[3].toLowerCase();
		const body: string[] = [];
		let j = i + 1;
		for (; j < lines.length; j++) {
			if (new RegExp(`^\\s*${fence}\\s*$`).test(lines[j])) break;
			body.push(lines[j]);
		}
		if (LANGS.has(lang) && !/wrong|bad/.test(rest)) {
			blocks.push({
				file,
				line: i + 2,
				code: body.filter((l) => !MARKER.test(l)).join("\n"),
			});
		}
		i = j;
	}
	return blocks;
}

const files = [
	...markdownFiles(join(ROOT, "skills")),
	...["commands", "agents"].flatMap((d) => {
		try {
			return markdownFiles(join(ROOT, d));
		} catch {
			return [];
		}
	}),
];
const blocks = files.flatMap((f) => extractBlocks(f, readFileSync(f, "utf8")));

describe("skill code examples (dynamic-page safe)", () => {
	it("finds fenced js/ts blocks to check", () => {
		expect(blocks.length).toBeGreaterThan(20);
	});

	it("extractor skips marked wrong examples", () => {
		const md = [
			"```js",
			"await figma.getNodeByIdAsync(id);",
			"figma.getNodeById(id); // ❌ YASAK",
			"```",
			"```js wrong",
			"figma.getNodeById(id);",
			"```",
		].join("\n");
		const b = extractBlocks("x.md", md);
		expect(b).toHaveLength(1);
		expect(b[0].code).not.toContain("figma.getNodeById(");
	});

	it("flags a sync-only API in an unmarked block (self-check)", () => {
		const [b] = extractBlocks("x.md", "```js\nconst n = figma.getNodeById(id);\n```");
		const skel = scrubCode(b.code, true);
		expect(SYNC_ONLY_APIS.some((a) => a.detect(skel))).toBe(true);
	});

	it("no skill example uses an API that throws under dynamic-page", () => {
		const problems: string[] = [];
		for (const b of blocks) {
			const skel = scrubCode(b.code, true);
			for (const api of SYNC_ONLY_APIS) {
				if (api.detect(skel)) {
					problems.push(
						`${b.file.replace(`${ROOT}/`, "")}:${b.line} uses ${api.label} -> ${api.replacement}`,
					);
				}
			}
		}
		expect(problems).toEqual([]);
	});
});
