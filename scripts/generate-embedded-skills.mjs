#!/usr/bin/env node
/**
 * Gomulu skill ozeti uretici.
 *
 * Bes SKILL.md dosyasinda <!-- EMBEDDED:START --> ve <!-- EMBEDDED:END -->
 * isaretleri arasini alir, sadelestirir, birlestirir ve
 * src/core/embedded-skills.ts dosyasina yazar.
 *
 * Kurallar:
 * - Isaretler ZORUNLU. Eksik dosya, eksik ya da ters sirali isaret = exit 1.
 * - Birlesik metin MAX_COMBINED_CHARS'i asarsa skill basina dokum yazilir, exit 1.
 * - Cikti deterministiktir (tarih/saat yok); CI "dosya degismedi" denetler.
 *
 * Kullanim:
 *   node scripts/generate-embedded-skills.mjs [--check] [--root <dizin>] [--out <dosya>]
 *   (ortam: FMCP_SKILLS_ROOT, FMCP_EMBEDDED_OUT)
 *
 * --check: dosyayi yazmadan uretir; mevcut dosyayla farkliysa exit 1.
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(__dirname, "..");

/** skill-guide.ts icindeki GUIDE_SKILL_NAMES ile ayni olmali (testle denetlenir). */
export const SKILL_NAMES = [
	"fmcp-intent-router",
	"fmcp-screen-orchestrator",
	"figma-canvas-ops",
	"fmcp-screen-recipes",
	"fmcp-project-rules",
];

export const MARKER_START = "<!-- EMBEDDED:START -->";
export const MARKER_END = "<!-- EMBEDDED:END -->";
export const MAX_COMBINED_CHARS = 8000;

export class GeneratorError extends Error {}

export function extractEmbedded(md, skillName) {
	const startIdx = md.indexOf(MARKER_START);
	const endIdx = md.indexOf(MARKER_END);
	if (startIdx === -1 || endIdx === -1) {
		throw new GeneratorError(
			`${skillName}: ${startIdx === -1 ? MARKER_START : MARKER_END} isareti yok`,
		);
	}
	if (endIdx < startIdx) {
		throw new GeneratorError(`${skillName}: EMBEDDED isaretleri ters sirada`);
	}
	const inner = md.slice(startIdx + MARKER_START.length, endIdx).trim();
	if (!inner) {
		throw new GeneratorError(`${skillName}: isaretler arasi bos`);
	}
	return inner;
}

export function minifyMarkdown(md) {
	return md
		.replace(/\r\n?/g, "\n")
		.replace(/<!--[\s\S]*?-->/g, "")
		.split("\n")
		.map((l) => l.replace(/[ \t]+$/, ""))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function estimateTokens(s) {
	return Math.ceil(s.length / 4);
}

export function escapeTemplateLiteral(s) {
	return s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

/**
 * @param {string} root skills/ klasorunu iceren dizin
 * @returns {{ sections: {name:string, chars:number, text:string}[], combined: string }}
 */
export function buildSections(root) {
	const sections = [];
	for (const name of SKILL_NAMES) {
		const rel = `skills/${name}/SKILL.md`;
		const full = join(root, rel);
		if (!existsSync(full)) {
			throw new GeneratorError(`${name}: dosya yok (${rel})`);
		}
		const text = minifyMarkdown(extractEmbedded(readFileSync(full, "utf8"), name));
		if (!text) throw new GeneratorError(`${name}: sadelestirme sonrasi bos`);
		if (text.includes("<!--")) {
			throw new GeneratorError(`${name}: ozde kapanmamis HTML yorumu`);
		}
		sections.push({ name, chars: text.length, text });
	}
	const combined = sections.map((s) => `### ${s.name}\n${s.text}`).join("\n\n");
	return { sections, combined };
}

export function renderOutput(combined) {
	const tokens = estimateTokens(combined);
	return `/**
 * Otomatik uretilmis gomulu skill ozeti (Claude Desktop icin).
 *
 * Uretici: scripts/generate-embedded-skills.mjs
 * Kaynak: ${SKILL_NAMES.map((n) => `skills/${n}/SKILL.md`).join(", ")}
 *
 * ELLE DUZENLEME. \`npm run generate:embedded-skills\` ile yeniden uret.
 * prepublishOnly kancasinda yeniden uretilir.
 */

export const EMBEDDED_SKILL_NAMES = ${JSON.stringify(SKILL_NAMES)} as const;

export const EMBEDDED_SKILLS_SUMMARY = \`${escapeTemplateLiteral(combined)}\`;

export const EMBEDDED_SKILLS_CHARS = ${combined.length};

export const EMBEDDED_SKILLS_TOKEN_ESTIMATE = ${tokens};
`;
}

/**
 * @param {{root?:string, out?:string, check?:boolean, log?:(s:string)=>void, err?:(s:string)=>void}} [opts]
 * @returns {number} exit kodu
 */
export function generate(opts = {}) {
	const root = resolve(opts.root ?? process.env.FMCP_SKILLS_ROOT ?? DEFAULT_ROOT);
	const out = resolve(
		opts.out ?? process.env.FMCP_EMBEDDED_OUT ?? join(root, "src/core/embedded-skills.ts"),
	);
	const log = opts.log ?? ((s) => console.log(s));
	const err = opts.err ?? ((s) => console.error(s));
	const tag = "[generate-embedded-skills]";

	let built;
	try {
		built = buildSections(root);
	} catch (e) {
		if (e instanceof GeneratorError) {
			err(`${tag} HATA: ${e.message}`);
			return 1;
		}
		throw e;
	}

	for (const s of built.sections) log(`${tag} ${s.name}: ${s.chars} karakter`);
	log(`${tag} Toplam: ${built.combined.length} karakter (sinir ${MAX_COMBINED_CHARS})`);

	if (built.combined.length > MAX_COMBINED_CHARS) {
		err(
			`${tag} HATA: birlesik metin ${built.combined.length} > ${MAX_COMBINED_CHARS}. Skill basina dokum:`,
		);
		for (const s of built.sections) err(`${tag}   ${s.name}: ${s.chars}`);
		return 1;
	}

	const output = renderOutput(built.combined);

	if (opts.check) {
		const current = existsSync(out) ? readFileSync(out, "utf8") : null;
		if (current !== output) {
			err(`${tag} --check: ${out} guncel degil; 'npm run generate:embedded-skills' kos.`);
			return 1;
		}
		log(`${tag} --check: guncel`);
		return 0;
	}

	writeFileSync(out, output, "utf8");
	log(`${tag} Yazildi: ${out}`);
	return 0;
}

function parseArgs(argv) {
	const o = { check: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--check") o.check = true;
		else if (a === "--root") o.root = argv[++i];
		else if (a === "--out") o.out = argv[++i];
	}
	return o;
}

function isDirectRun() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isDirectRun()) {
	process.exit(generate(parseArgs(process.argv.slice(2))));
}
