#!/usr/bin/env node
/**
 * Araç açıklaması bütçesi ölçümü (TypeScript AST).
 * Her registerTool çağrısındaki `description` + inputSchema içindeki `.describe("…")` metinleri;
 * `...SABIT` ile yayılan üst düzey sabitlerin describe metinleri kullanıldığı her araçta ayrıca sayılır.
 *
 * Kullanım: node scripts/measure-tool-descriptions.mjs [--json] [--file <yol>]...
 * Varsayılan dosyalar: src/local-plugin-only.ts src/tools/read-everything.ts
 * (+ src/core/depth-policy.ts: `depthSchema(...)` gibi fonksiyonla üretilen şemaların describe metni çözülür).
 * Çözülemeyen bir çağrı (tanımı taranan dosyalarda yok) `dynamic:true` ile işaretlenir.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ts = require("typescript");

/** read-everything.ts, ortak şemayı bağımlılık olarak alır; adı burada gerçek sabite çözülür. */
const ALIASES = { targetFileSchema: "TARGET_FILE_SCHEMA" };

export function measureSource(text, fileName = "x.ts", sharedConsts = new Map()) {
	const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const consts = sharedConsts;
	// Dosyalar arası paylaşılır: ortak sabit bir dosyada tanımlanıp ötekinde kullanılabilir.
	sharedConsts.strs ??= new Map();
	const strConsts = sharedConsts.strs;
	sharedConsts.fns ??= new Map();
	const fns = sharedConsts.fns;
	const strOf = (n) => {
		if (!n) return null;
		if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
		if (ts.isIdentifier(n) && strConsts.has(n.text)) return strConsts.get(n.text);
		if (ts.isParenthesizedExpression(n)) return strOf(n.expression);
		if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const a = strOf(n.left);
			const b = strOf(n.right);
			return a !== null && b !== null ? a + b : null;
		}
		if (ts.isTemplateExpression(n)) {
			let s = n.head.text;
			for (const sp of n.templateSpans) s += "${}" + sp.literal.text;
			return s;
		}
		return null;
	};
	// Üst düzey fonksiyonlar: `function f(){}` ve `const f = (...) => ...`
	for (const st of sf.statements) {
		if (ts.isFunctionDeclaration(st) && st.name) fns.set(st.name.text, st);
		if (ts.isVariableStatement(st)) {
			for (const d of st.declarationList.declarations) {
				if (
					ts.isIdentifier(d.name) &&
					d.initializer &&
					(ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
				) {
					fns.set(d.name.text, d.initializer);
				}
			}
		}
	}
	// Üst düzey const nesne sabitleri (spread hedefleri) ve düz metin sabitleri
	for (const st of sf.statements) {
		if (ts.isVariableStatement(st)) {
			for (const d of st.declarationList.declarations) {
				if (ts.isIdentifier(d.name) && d.initializer && (ts.isStringLiteral(d.initializer) || ts.isNoSubstitutionTemplateLiteral(d.initializer))) {
					strConsts.set(d.name.text, d.initializer.text);
				}
				if (ts.isIdentifier(d.name) && d.initializer && ts.isObjectLiteralExpression(d.initializer)) {
					consts.set(d.name.text, d.initializer);
				}
			}
		}
	}
	const describesIn = (node, seen = new Set()) => {
		const out = [];
		const visit = (n) => {
			if (
				ts.isCallExpression(n) &&
				ts.isPropertyAccessExpression(n.expression) &&
				n.expression.name.text === "describe" &&
				n.arguments.length
			) {
				const s = strOf(n.arguments[0]);
				out.push({ kind: "describe", text: s ?? "", dynamic: s === null });
			}
			// Yardımcı fonksiyonla üretilen şema (ör. depthSchema(1)): gövdedeki describe metinleri sayılır.
			if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
				const fname = n.expression.text;
				const fn = fns.get(fname);
				if (fn && !seen.has("fn:" + fname)) {
					const sub = describesIn(fn.body ?? fn, new Set([...seen, "fn:" + fname]));
					for (const e of sub) out.push({ ...e, via: fname });
				} else if (!fn && sf.text.includes("z.") && /Schema$/.test(fname)) {
					out.push({ kind: "describe", text: "", dynamic: true, via: fname });
				}
			}
			if (ts.isSpreadAssignment(n) && ts.isIdentifier(n.expression)) {
				const ref = ALIASES[n.expression.text] ?? n.expression.text;
				const c = consts.get(ref);
				if (c && !seen.has(ref)) {
					const sub = describesIn(c, new Set([...seen, ref]));
					for (const e of sub) out.push({ ...e, via: ref });
				}
			}
			ts.forEachChild(n, visit);
		};
		visit(node);
		return out;
	};
	const tools = [];
	const visit = (n) => {
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			(n.expression.name.text === "registerTool" || n.expression.name.text === "tool") &&
			n.arguments.length >= 2
		) {
			const nameArg = strOf(n.arguments[0]);
			const cfg = n.arguments.find((a) => ts.isObjectLiteralExpression(a));
			if (nameArg !== null && cfg) {
				const items = [];
				for (const p of cfg.properties) {
					if (ts.isPropertyAssignment(p) && p.name.getText() === "description") {
						const s = strOf(p.initializer);
						items.push({ kind: "description", text: s ?? "", dynamic: s === null });
					}
				}
				const sch = cfg.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "inputSchema");
				if (sch) items.push(...describesIn(sch.initializer));
				tools.push({
					name: nameArg,
					line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
					items,
					chars: items.reduce((a, i) => a + i.text.length, 0),
				});
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
	return tools;
}

/** Araç kaydı içermeyen, yalnız şema üreten yardımcı dosyalar. */
export const HELPER_FILES = ["src/core/depth-policy.ts"];

export function measureFiles(files, helperFiles = HELPER_FILES) {
	const tools = [];
	const shared = new Map();
	// Önce bütün dosyalardaki üst düzey sabitleri topla (dosyalar arası spread çözümü için).
	for (const f of [...files, ...helperFiles]) measureSource(readFileSync(f, "utf8"), f, shared);
	for (const f of files) {
		for (const t of measureSource(readFileSync(f, "utf8"), f, shared)) tools.push({ ...t, file: f });
	}
	return tools;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
	const args = process.argv.slice(2);
	const files = [];
	let json = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--json") json = true;
		else if (args[i] === "--file") files.push(args[++i]);
	}
	if (!files.length) files.push("src/local-plugin-only.ts", "src/tools/read-everything.ts");
	const tools = measureFiles(files);
	const total = tools.reduce((a, t) => a + t.chars, 0);
	if (json) {
		console.log(JSON.stringify({ total, toolCount: tools.length, tools }, null, 1));
	} else {
		console.log(`tools=${tools.length} total=${total}`);
		for (const t of [...tools].sort((a, b) => b.chars - a.chars)) console.log(`${String(t.chars).padStart(6)}  ${t.name}`);
	}
}
