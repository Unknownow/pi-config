/** The machine-local flaky list: `~/.pi/agent/habits/flaky/<repo key>.json`, shared by every worktree of a repo (pure apart from file access; no pi imports). */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface FlakyEntry {
	/** Repo-root-relative path of the test file, `/` separators. */
	file: string;
	names: string[];
	firstSeen: string;
	lastSeen: string;
	count: number;
	/** The first 5 lines of the failure that passed on rerun. */
	error: string;
}

export interface FlakyList {
	tests: FlakyEntry[];
}

export const FLAKY_DIR = path.join(os.homedir(), ".pi", "agent", "habits", "flaky");

/** Short hash of `git rev-parse --git-common-dir` output, normalised as agents/lock.ts does (resolved, `/`, lower case on win32). */
export function repoKey(commonDirOut: string, cwd: string, platform: NodeJS.Platform = process.platform): string {
	let p = path.resolve(cwd, commonDirOut.trim()).replaceAll("\\", "/");
	if (platform === "win32") p = p.toLowerCase();
	return createHash("sha1").update(p).digest("hex").slice(0, 12);
}

export const flakyFile = (key: string, dir = FLAKY_DIR) => path.join(dir, `${key}.json`);

export function readFlaky(file: string): FlakyList {
	try {
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		if (Array.isArray(j?.tests)) return { tests: j.tests.filter((t: FlakyEntry) => t && typeof t.file === "string" && Array.isArray(t.names)) };
	} catch {
		// missing or unreadable: empty list
	}
	return { tests: [] };
}

/** Temp file + rename, entries sorted by file so diffs stay small. */
export function writeFlaky(file: string, list: FlakyList): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const sorted = { tests: [...list.tests].sort((a, b) => a.file.localeCompare(b.file)).map((t) => ({ ...t, names: [...t.names].sort() })) };
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(sorted, null, 2)}\n`);
	fs.renameSync(tmp, file);
}

/** The first 5 lines of an error text. */
export const errorHead = (text: string) => text.split(/\r?\n/).slice(0, 5).join("\n");

/** Adds or updates the entry of `file`; returns the new list and whether the entry was `added` or `updated`. */
export function recordFlaky(list: FlakyList, hit: { file: string; names: string[]; error: string; now?: Date }): { list: FlakyList; change: "added" | "updated" } {
	const now = (hit.now ?? new Date()).toISOString();
	const old = list.tests.find((t) => t.file === hit.file);
	if (!old) return { list: { tests: [...list.tests, { file: hit.file, names: [...new Set(hit.names)], firstSeen: now, lastSeen: now, count: 1, error: errorHead(hit.error) }] }, change: "added" };
	const entry: FlakyEntry = { ...old, names: [...new Set([...old.names, ...hit.names])], lastSeen: now, count: old.count + 1, error: errorHead(hit.error) };
	return { list: { tests: list.tests.map((t) => (t === old ? entry : t)) }, change: "updated" };
}

export const isKnownFlaky = (list: FlakyList, file: string) => list.tests.some((t) => t.file === file);
