/**
 * The skill files of a skills directory, found the way pi's `loadSkillsFromDir` walks it (pi `dist/core/skills.js`): a
 * folder holding `SKILL.md` is one skill and the walk stops there; the root of the directory also takes its `.md` files;
 * dot folders and `node_modules` are skipped. Passing single files to pi (instead of the directory) lets this extension
 * drop a skill whose name pi already has. The ignore files inside a skills directory are not read.
 */
import * as fs from "node:fs";
import * as path from "node:path";

function entryKind(dir: string, e: fs.Dirent): "file" | "dir" | null {
	if (!e.isSymbolicLink()) return e.isDirectory() ? "dir" : e.isFile() ? "file" : null;
	try {
		const s = fs.statSync(path.join(dir, e.name));
		return s.isDirectory() ? "dir" : s.isFile() ? "file" : null;
	} catch {
		return null;
	}
}

function walk(dir: string, rootFiles: boolean, out: string[]): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	const kinds = entries.map((e) => entryKind(dir, e));
	if (entries.some((e, i) => e.name === "SKILL.md" && kinds[i] === "file")) {
		out.push(path.join(dir, "SKILL.md"));
		return;
	}
	for (const [i, e] of entries.entries()) {
		if (e.name.startsWith(".") || e.name === "node_modules") continue;
		const kind = kinds[i];
		if (kind === "dir") walk(path.join(dir, e.name), false, out);
		else if (kind === "file" && rootFiles && e.name.endsWith(".md")) out.push(path.join(dir, e.name));
	}
}

/** The candidate skill files under `dir` (a `.pi/skills` or `.agents/skills` folder), before the name check. */
export function skillFiles(dir: string): string[] {
	const out: string[] = [];
	if (fs.existsSync(dir)) walk(dir, true, out);
	return out;
}

/** The frontmatter `key: value` pairs at the top of a file; values lose surrounding quotes. */
function frontmatter(text: string): Record<string, string> {
	const m = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
	const out: Record<string, string> = {};
	for (const line of (m?.[1] ?? "").split(/\r?\n/)) {
		const kv = /^([\w-]+):\s*(.*?)\s*$/.exec(line);
		if (kv) out[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, "$2");
	}
	return out;
}

/**
 * The name pi gives the skill in `file` (frontmatter `name`, else the parent directory's name), or null when pi would not
 * load it: the file cannot be read or has no non-empty `description`.
 */
export function skillName(file: string): string | null {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const fm = frontmatter(text);
	if (!fm.description?.trim()) return null;
	return fm.name || path.basename(path.dirname(file));
}
