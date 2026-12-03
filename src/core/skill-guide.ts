/**
 * Tam rehber okuyucu: figma_get_status({includeGuide}) icin skills/<ad>/SKILL.md
 * dosyalarini diskten okur. Paket `skills/` klasorunu tasir.
 *
 * Skill adi yalniz asagidaki bes sabit addan biri olabilir (yol gezinme yok).
 * Bu liste scripts/generate-embedded-skills.mjs icindeki SKILL_NAMES ile
 * ayni olmali; bir testle denetlenir.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const GUIDE_SKILL_NAMES = [
	"fmcp-intent-router",
	"fmcp-screen-orchestrator",
	"figma-canvas-ops",
	"fmcp-screen-recipes",
	"fmcp-project-rules",
] as const;

export type GuideSkillName = (typeof GUIDE_SKILL_NAMES)[number];

/** true = oz + indeks, ad = tek skill'in tam metni, "full" = bes skill'in tam metni */
export type IncludeGuide = boolean | GuideSkillName | "full";

/** Enjekte edilebilir okuyucu: tam metni (frontmatter'siz) dondurur, okunamazsa firlatir. */
export type SkillReader = (name: GuideSkillName) => string;

export function isGuideSkillName(v: unknown): v is GuideSkillName {
	return (
		typeof v === "string" &&
		(GUIDE_SKILL_NAMES as readonly string[]).includes(v)
	);
}

export function stripFrontmatter(md: string): string {
	const text = md.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
	if (!text.startsWith("---\n")) return text.trim();
	const end = text.indexOf("\n---", 4);
	if (end === -1) return text.trim();
	const after = text.indexOf("\n", end + 4);
	return (after === -1 ? "" : text.slice(after + 1)).trim();
}

/**
 * Tam metinden EMBEDDED oz blogunu ve HTML yorum satirlarini cikarir
 * (oz zaten ayri gelir; tam metinde tekrar tasinmaz).
 */
export function stripEmbeddedAndComments(md: string): string {
	return md
		.replace(
			/^<!-- EMBEDDED:START -->[ \t]*\n[\s\S]*?^<!-- EMBEDDED:END -->[ \t]*$/gm,
			"",
		)
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** ESM altinda bu dosyanin dizini (file:// yigin satirindan); bulunamazsa undefined. */
export function moduleDirFromStack(
	stack = new Error().stack ?? "",
): string | undefined {
	const m = /(file:\/\/\S+?\/core\/skill-guide\.[cm]?js)/.exec(stack);
	if (!m) return undefined;
	try {
		return dirname(fileURLToPath(m[1]));
	} catch {
		return undefined;
	}
}

/** Paket `skills/` klasoru icin aday dizinler (ESM dist/core, ts-jest CJS, giris dosyasi). */
export function candidateSkillRoots(): string[] {
	const dirs: string[] = [];
	// CJS (ts-jest) ve derlenmis dist/core: __dirname = <kok>/{src,dist}/core
	if (typeof __dirname !== "undefined") {
		dirs.push(resolve(__dirname, "..", "..", "skills"));
	}
	// ESM (dist/core): bu modulun kendi konumu. import.meta ts-jest (CJS) altinda
	// derlenmedigi icin yigin izindeki file:// adresinden okunur; giris dosyasindan
	// ve calisma dizininden bagimsizdir.
	const own = moduleDirFromStack();
	if (own) dirs.push(resolve(own, "..", "..", "skills"));
	// Yedek: giris dosyasi <kok>/dist/local-plugin-only.js (npx sembolik baglantisi cozulur)
	const entry = process.argv[1];
	if (entry) {
		try {
			const real = dirname(realpathSync(entry));
			dirs.push(resolve(real, "..", "skills"), resolve(real, "skills"));
		} catch {
			// giris yolu cozulemedi; sonraki aday
		}
	}
	// cwd adayi yok: baska bir projenin skills/ klasorunu rehber diye sunabilirdi.
	return dirs;
}

/** Varsayilan okuyucu: aday dizinleri sirayla dener. */
export const defaultSkillReader: SkillReader = (name) => {
	if (!isGuideSkillName(name))
		throw new Error(`unknown skill: ${String(name)}`);
	let lastErr: unknown;
	for (const root of candidateSkillRoots()) {
		try {
			return stripEmbeddedAndComments(
				stripFrontmatter(readFileSync(join(root, name, "SKILL.md"), "utf8")),
			);
		} catch (e) {
			lastErr = e;
		}
	}
	const code =
		(lastErr as NodeJS.ErrnoException | undefined)?.code ?? "read error";
	throw new Error(`${skillSourceLabel(name)} okunamadi (${code})`);
};

/** Paket-ici goreli yol etiketi (kullanici yolu sizdirmaz). */
export function skillSourceLabel(name: GuideSkillName): string {
	return `skills/${name}/SKILL.md`;
}
