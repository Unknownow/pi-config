/** `.pi/habits.json`: the test suites of a repo. Pure apart from reading files (no pi imports). */

import * as fs from "node:fs";
import * as path from "node:path";

export interface Suite {
	name: string;
	/** Relative to the repo root, `/` separators. */
	cwd: string;
	/** argv string split on spaces; `{files}` expands to one entry per test file. */
	command: string;
	/** Relative to `cwd`; only the last path segment may hold `*`. */
	globs: string[];
	timeoutMin?: number;
}

export const CONFIG_FILE = path.join(".pi", "habits.json");

/** The suites in a habits.json text; entries that are not well formed are dropped. */
export function parseSuites(text: string): Suite[] {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return [];
	}
	const list = (raw as { suites?: unknown })?.suites;
	if (!Array.isArray(list)) return [];
	const out: Suite[] = [];
	for (const s of list) {
		if (!s || typeof s.name !== "string" || typeof s.command !== "string" || !s.command.trim() || !Array.isArray(s.globs)) continue;
		const globs = s.globs.filter((g: unknown): g is string => typeof g === "string");
		const timeoutMin = typeof s.timeoutMin === "number" && s.timeoutMin > 0 ? s.timeoutMin : undefined;
		out.push({ name: s.name, cwd: typeof s.cwd === "string" && s.cwd ? s.cwd.replaceAll("\\", "/") : ".", command: s.command.trim(), globs, ...(timeoutMin ? { timeoutMin } : {}) });
	}
	return out;
}

export interface RepoConfig {
	/** The first folder (walking up) with `.pi/habits.json` or `.git`; undefined outside any repo. */
	root?: string;
	suites: Suite[];
}

/** Walks up from `start` to the first folder with `.pi/habits.json` or `.git`. Checks existence only; no git spawn. */
export function loadRepoConfig(start: string, exists: (p: string) => boolean = fs.existsSync, read: (p: string) => string = (p) => fs.readFileSync(p, "utf8")): RepoConfig {
	let dir = path.resolve(start);
	for (;;) {
		const file = path.join(dir, CONFIG_FILE);
		if (exists(file)) {
			try {
				return { root: dir, suites: parseSuites(read(file)) };
			} catch {
				return { root: dir, suites: [] };
			}
		}
		if (exists(path.join(dir, ".git"))) return { root: dir, suites: [] };
		const up = path.dirname(dir);
		if (up === dir) return { suites: [] };
		dir = up;
	}
}

/** Caches `loadRepoConfig` per start folder for the life of the session. */
export function cachedConfig(load: (dir: string) => RepoConfig = loadRepoConfig): (dir: string) => RepoConfig {
	const cache = new Map<string, RepoConfig>();
	return (dir) => {
		const key = path.resolve(dir);
		let c = cache.get(key);
		if (!c) {
			c = load(key);
			cache.set(key, c);
		}
		return c;
	};
}
