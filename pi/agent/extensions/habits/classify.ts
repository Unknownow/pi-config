/**
 * Recognises test commands in a bash call (pure; no pi imports). Parsing comes from shared/readonly-bash.ts.
 * `node --test` and `bin/test-all.js` are always test commands; the other runners count only when the repo has
 * a `.pi/habits.json` with suites, because only then can run_tests replace them.
 */

import * as path from "node:path";
import { parseCommands, unwrapCommand } from "../shared/readonly-bash.ts";

export interface TestHit {
	kind: "node-test" | "test-all" | "runner";
	/** The folder the command runs in (a leading `cd` shifts it). */
	dir: string;
	/** Test file arguments or globs as written (node --test only). */
	files: string[];
	/** Short text of the command, for the reason. */
	text: string;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const NODE_VALUE_FLAGS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C", "--input-type", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard", "--test-isolation"]);
const NODE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
const JS_RUNNERS = new Set(["vitest", "jest", "mocha"]);
const baseName = (w: string) => w.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
const nonFlag = (args: string[]) => args.filter((a) => !a.startsWith("-"));
const short = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

/** The flags of a `node` call before its script: whether `--test` is among them, the script, and the positionals after `--test`. */
function nodeArgs(args: string[]): { test: boolean; script?: string; rest: string[] } {
	let test = false;
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--test") test = true;
		else if (NODE_EVAL_FLAGS.has(a)) return { test, rest };
		else if (NODE_VALUE_FLAGS.has(a)) i++;
		else if (a.startsWith("-")) continue;
		else if (test) rest.push(a);
		else return { test, script: a, rest: args.slice(i + 1) };
	}
	return { test, rest };
}

/** The first non-flag word of `args`. */
const firstWord = (args: string[]): string | undefined => nonFlag(args)[0];

/** Whether the words (already unwrapped) start a runner other than node. */
function runnerName(name: string, args: string[]): string | undefined {
	const first = firstWord(args);
	if (name === "npm" && first && (first === "test" || first === "t" || first === "tst")) return "npm test";
	if (name === "npm" && (first === "run" || first === "run-script")) {
		const script = nonFlag(args)[1];
		if (script && /^test/.test(script)) return `npm run ${script}`;
	}
	if ((name === "pnpm" || name === "yarn") && first) {
		if (first === "test") return `${name} test`;
		if ((first === "run" || first === "run-script") && /^test/.test(nonFlag(args)[1] ?? "")) return `${name} run ${nonFlag(args)[1]}`;
	}
	if (name === "npx" && JS_RUNNERS.has(baseName(first ?? ""))) return `npx ${baseName(first!)}`;
	if (name === "pnpm" && first === "dlx" && JS_RUNNERS.has(baseName(nonFlag(args)[1] ?? ""))) return `pnpm dlx ${baseName(nonFlag(args)[1])}`;
	if (JS_RUNNERS.has(name) || name === "pytest") return name;
	if (/^(python|python3|py)(\d+(\.\d+)*)?$/.test(name) && args.some((a, i) => a === "-m" && baseName(args[i + 1] ?? "") === "pytest")) return "python -m pytest";
	if (name === "dotnet" && first === "test") return "dotnet test";
	if (name === "go" && first === "test") return "go test";
	if (name === "cargo" && first === "test") return "cargo test";
	return undefined;
}

/** A `cd` target worth following: a plain path, no variables, `-` or `~`. */
function cdTarget(words: string[]): string | undefined {
	const t = words[1];
	if (words[0] !== "cd" || !t || t.startsWith("-") || /[$~`]/.test(t)) return undefined;
	return t;
}

/** Every test command in `command` (shells' `-c` text included), each with the folder it runs in. */
export function findTestCommands(command: string, cwd: string, depth = 0): TestHit[] {
	const hits: TestHit[] = [];
	if (depth > 3) return hits;
	let dir = cwd;
	for (const cmd of parseCommands(command)) {
		const words = unwrapCommand(cmd.words);
		if (!words.length) continue;
		const cd = cdTarget(words);
		if (cd) {
			dir = path.resolve(dir, cd);
			continue;
		}
		const name = baseName(words[0]);
		const args = words.slice(1);
		const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
		if (SHELLS.has(name) && c >= 0) {
			if (args[c + 1] !== undefined) hits.push(...findTestCommands(args[c + 1], dir, depth + 1));
			continue;
		}
		const text = short(words.join(" "));
		if (name === "node" || name === "nodejs") {
			const n = nodeArgs(args);
			const script = n.script?.replaceAll("\\", "/");
			if (n.test) hits.push({ kind: "node-test", dir, files: n.rest, text });
			else if (script && /(^|\/)test-all\.js$/.test(script)) hits.push({ kind: "test-all", dir, files: [], text });
			continue;
		}
		const runner = runnerName(name, args);
		if (runner) hits.push({ kind: "runner", dir, files: [], text: runner });
	}
	return hits;
}

const posix = (p: string) => p.replaceAll("\\", "/");

/** The `run_tests` call that replaces a test command. */
function replacement(hit: TestHit, cwd: string): string {
	const parts: string[] = [];
	if (path.resolve(hit.dir) !== path.resolve(cwd)) parts.push(`cwd: ${JSON.stringify(posix(hit.dir))}`);
	if (hit.files.length) parts.push(`files: ${JSON.stringify(hit.files.map(posix))}`);
	return `run_tests {${parts.join(", ")}}`;
}

/**
 * Why a bash command may not run, or undefined. `hasSuites(dir)` says whether the repo of `dir` has a
 * `.pi/habits.json` with a suite (needed to block the runners other than node).
 */
export function testCommandProblem(command: string, cwd: string, hasSuites: (dir: string) => boolean, cap = 10): string | undefined {
	for (const hit of findTestCommands(command, cwd)) {
		if (hit.kind === "test-all") return `Direct "${hit.text}" is blocked: use run_tests with all: true (every suite from .pi/habits.json, under the machine-wide tests lock, flaky files rerun once). It counts against the cap of ${cap} run_tests calls per request (per job in relay).`;
		if (hit.kind === "runner" && !hasSuites(hit.dir)) continue;
		const how = hit.kind === "node-test" ? replacement(hit, cwd) : `run_tests {files: [...]} (or run_tests {} for the tests your changes affect)`;
		return `Direct test commands are blocked ("${hit.text}"): run_tests runs tests under the machine-wide tests lock, reruns a failing file once, and keeps a list of flaky tests. Use ${how}; suites and flags come from .pi/habits.json. run_tests calls are capped at ${cap} per request (per job in relay).`;
	}
	return undefined;
}
