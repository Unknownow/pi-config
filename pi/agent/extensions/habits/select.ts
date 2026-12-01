/** Which test files and commands to run (pure apart from file system reads; no pi imports). */

import * as fs from "node:fs";
import * as path from "node:path";
import { collectRepoDiff, defaultReviewBase, type RunGit } from "../shared/git/repo-diff.ts";
import type { Suite } from "./config.ts";

export const DEFAULT_TIMEOUT_MIN = 10;
const STRIP = "--experimental-strip-types";

/** One process to run: a command in a folder over some test files. */
export interface Group {
	name: string;
	/** Absolute. */
	cwd: string;
	command: string;
	/** Relative to `cwd`, `/` separators. */
	files: string[];
	timeoutMin: number;
}

const posix = (p: string) => p.replaceAll("\\", "/");
const TEST_FILE = /\.test\.[^./\\]+$/;
export const isTestFile = (f: string) => TEST_FILE.test(f);

const globRe = (base: string) => new RegExp(`^${base.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/** Whether `rel` (relative to a folder, `/` separators) matches a glob whose last path segment may hold `*`. */
export function globMatches(rel: string, glob: string): boolean {
	const g = posix(glob);
	const slash = g.lastIndexOf("/");
	const dir = slash < 0 ? "" : g.slice(0, slash);
	const rslash = rel.lastIndexOf("/");
	if ((rslash < 0 ? "" : rel.slice(0, rslash)) !== dir) return false;
	return globRe(g.slice(slash + 1)).test(rel.slice(rslash + 1));
}

/** Expands globs relative to `cwd` (last path segment only; a glob with no match gives nothing), as bin/test-all.js does. */
export function expandGlobs(cwd: string, globs: string[]): string[] {
	const files: string[] = [];
	for (const raw of globs) {
		const g = posix(raw);
		const slash = g.lastIndexOf("/");
		const dir = slash < 0 ? "" : g.slice(0, slash);
		const base = g.slice(slash + 1);
		if (!base.includes("*")) {
			if (fs.existsSync(path.join(cwd, g))) files.push(g);
			continue;
		}
		const re = globRe(base);
		let names: string[] = [];
		try {
			names = fs.readdirSync(path.join(cwd, dir));
		} catch {
			// a missing folder matches nothing
		}
		for (const n of names.sort()) if (re.test(n) && fs.statSync(path.join(cwd, dir, n), { throwIfNoEntry: false })?.isFile()) files.push(dir ? `${dir}/${n}` : n);
	}
	return files;
}

/** `files` entries (relative to `cwd`, globs allowed) as absolute paths; the entries that match nothing are `missing`. */
export function resolveFiles(cwd: string, files: string[]): { found: string[]; missing: string[] } {
	const found: string[] = [];
	const missing: string[] = [];
	for (const f of files) {
		const hits = expandGlobs(cwd, [path.isAbsolute(f) ? posix(path.relative(cwd, f)) : f]);
		if (hits.length) for (const h of hits) found.push(path.resolve(cwd, h));
		else missing.push(f);
	}
	return { found: [...new Set(found)], missing };
}

const defaultCommand = (file: string): string | undefined => {
	if (/\.test\.(ts|mts|cts)$/.test(file)) return `node ${STRIP} --test {files}`;
	if (/\.test\.(js|mjs|cjs)$/.test(file)) return "node --test {files}";
	return undefined;
};

/**
 * Groups absolute test files into processes: a file goes to the first suite whose cwd holds it and whose globs match it,
 * else to the default command of its extension, run in its own folder. `unmatched` has files no command covers.
 */
export function planGroups(files: string[], root: string, suites: Suite[]): { groups: Group[]; unmatched: string[] } {
	const groups = new Map<string, Group>();
	const unmatched: string[] = [];
	for (const file of files) {
		const suite = suites.find((s) => {
			const cwd = path.resolve(root, s.cwd);
			const rel = posix(path.relative(cwd, file));
			return !rel.startsWith("../") && !path.isAbsolute(rel) && s.globs.some((g) => globMatches(rel, g));
		});
		if (suite) {
			const cwd = path.resolve(root, suite.cwd);
			const g = groups.get(`s:${suite.name}`) ?? { name: suite.name, cwd, command: suite.command, files: [], timeoutMin: suite.timeoutMin ?? DEFAULT_TIMEOUT_MIN };
			g.files.push(posix(path.relative(cwd, file)));
			groups.set(`s:${suite.name}`, g);
			continue;
		}
		const command = defaultCommand(file);
		if (!command) {
			unmatched.push(file);
			continue;
		}
		const cwd = path.dirname(file);
		const key = `d:${cwd}:${command}`;
		const g = groups.get(key) ?? { name: path.basename(cwd), cwd, command, files: [], timeoutMin: DEFAULT_TIMEOUT_MIN };
		g.files.push(path.basename(file));
		groups.set(key, g);
	}
	return { groups: [...groups.values()], unmatched };
}

/** Every configured suite with the files its globs match; suites with no file are left out. */
export function allGroups(root: string, suites: Suite[]): Group[] {
	const out: Group[] = [];
	for (const s of suites) {
		const cwd = path.resolve(root, s.cwd);
		const files = expandGlobs(cwd, s.globs);
		if (files.length) out.push({ name: s.name, cwd, command: s.command, files, timeoutMin: s.timeoutMin ?? DEFAULT_TIMEOUT_MIN });
	}
	return out;
}

/** The test files of the changed files: a test file counts as itself, any other file brings the `*.test.*` files of its folder. Absolute, sorted. */
export function affectedTests(changed: string[], list: (dir: string) => string[] = (d) => safeReaddir(d)): string[] {
	const out = new Set<string>();
	const seen = new Map<string, string[]>();
	for (const f of changed) {
		if (isTestFile(f)) {
			out.add(path.resolve(f));
			continue;
		}
		const dir = path.dirname(path.resolve(f));
		let tests = seen.get(dir);
		if (!tests) {
			tests = list(dir).filter(isTestFile);
			seen.set(dir, tests);
		}
		for (const t of tests) out.add(path.join(dir, t));
	}
	return [...out].sort();
}

function safeReaddir(dir: string): string[] {
	try {
		return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
	} catch {
		return [];
	}
}

/** Changed files (absolute, existing): against the merge-base with the origin default branch, plus uncommitted and untracked files. */
export async function changedFiles(git: RunGit, cwd: string, exists: (p: string) => boolean = fs.existsSync): Promise<string[]> {
	const top = await git(cwd, "rev-parse", "--show-toplevel");
	if (top.code !== 0 || !top.stdout.trim()) return [];
	const base = await defaultReviewBase(git, cwd);
	const diff = await collectRepoDiff(git, cwd, base);
	if (!diff) return [];
	const root = top.stdout.trim();
	return [...new Set(diff.rootNames.map((n) => path.resolve(root, n)))].filter((f) => exists(f));
}
