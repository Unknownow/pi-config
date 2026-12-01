/**
 * Spawns test commands and runs the groups of a plan: one process per suite, a failing file rerun once,
 * flaky notes. Also the in-process queue and the lock wrapper. No pi imports: the lock and the process runner
 * are passed in, so tests run without pi.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type FlakyList, isKnownFlaky, readFlaky, recordFlaky, writeFlaky } from "./flaky.ts";
import { type Failure, MAX_FAILURE_LINES, type Parsed, type Report, parseTestOutput, stripAnsi, trimLines } from "./report.ts";
import type { Group } from "./select.ts";

const posix = (p: string) => p.replaceAll("\\", "/");

// ---------------------------------------------------------------------------
// Environment and argv
// ---------------------------------------------------------------------------

/** Variables a test process must not inherit from a relay worker (and NODE_TEST_CONTEXT, which makes a nested `node --test` print machine output); the names of the agents extension come from the caller. */
export const BASE_DROP_ENV = ["RELAY_ROLE", "RELAY_JOB", "RELAY_JOB_DIR", "NODE_TEST_CONTEXT"];

/** `env` without the dropped names (case-insensitive on win32), so tests never act like a worker or load agents tools. */
export function testEnv(env: NodeJS.ProcessEnv, drop: string[], platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
	const names = new Set([...BASE_DROP_ENV, ...drop].map((n) => (platform === "win32" ? n.toUpperCase() : n)));
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(env)) if (!names.has(platform === "win32" ? k.toUpperCase() : k)) out[k] = v;
	return out;
}

/** The argv of a suite command: `{files}` becomes one entry per file, `node` becomes the running node, node's spec reporter is added after `--test`. */
export function buildArgv(command: string, files: string[], nodePath = process.execPath): string[] {
	const argv: string[] = [];
	for (const w of command.split(" ").filter(Boolean)) {
		if (w === "{files}") argv.push(...files);
		else argv.push(w);
	}
	if (argv[0] === "node") {
		argv[0] = nodePath;
		const t = argv.indexOf("--test");
		if (t >= 0 && !argv.some((a) => a.startsWith("--test-reporter"))) argv.splice(t + 1, 0, "--test-reporter=spec");
	}
	return argv;
}

export interface SpawnSpec {
	cmd: string;
	args: string[];
	verbatim?: boolean;
}

/** `name.cmd` in the PATH folders, or undefined. */
export function findCmdShim(name: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): string | undefined {
	if (/\.(cmd|bat)$/i.test(name)) return exists(name) || !/[\\/]/.test(name) ? name : undefined;
	if (/[\\/]/.test(name) || /\.[a-z0-9]+$/i.test(name)) return undefined;
	const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
	for (const dir of (pathKey ? env[pathKey] ?? "" : "").split(path.delimiter).filter(Boolean)) {
		const f = path.join(dir, `${name}.cmd`);
		if (exists(f)) return f;
	}
	return undefined;
}

const cmdQuote = (s: string) => `"${s.replaceAll('"', '""')}"`;

/** How to start an argv: directly, except on win32 where a `.cmd` shim runs through `cmd.exe /d /s /c` with quoted arguments. */
export function spawnSpec(argv: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): SpawnSpec {
	if (platform === "win32" && argv[0] !== process.execPath) {
		const shim = findCmdShim(argv[0], env, exists);
		if (shim) return { cmd: "cmd.exe", args: ["/d", "/s", "/c", `"${[shim, ...argv.slice(1)].map(cmdQuote).join(" ")}"`], verbatim: true };
	}
	return { cmd: argv[0], args: argv.slice(1) };
}

// ---------------------------------------------------------------------------
// Process
// ---------------------------------------------------------------------------

export interface ProcResult {
	code: number | null;
	/** stdout and stderr together (the tail when very long). */
	output: string;
	timedOut: boolean;
	aborted: boolean;
	/** Spawn failure. */
	error?: string;
	seconds: number;
}

const MAX_OUTPUT = 8 * 1024 * 1024;

function killTree(pid: number | undefined, child: { kill(): boolean }): void {
	if (process.platform === "win32" && pid) {
		try {
			spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
			return;
		} catch {
			// fall through
		}
	}
	child.kill();
}

/** Runs one process to its end, a timeout or an abort; never rejects. */
export function runProcess(spec: SpawnSpec, o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }): Promise<ProcResult> {
	const t0 = Date.now();
	return new Promise((resolve) => {
		let output = "";
		let timedOut = false;
		let aborted = false;
		let done = false;
		const finish = (r: Partial<ProcResult>) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			o.signal?.removeEventListener("abort", onAbort);
			resolve({ code: null, output, timedOut, aborted, seconds: (Date.now() - t0) / 1000, ...r });
		};
		if (o.signal?.aborted) return resolve({ code: null, output: "", timedOut: false, aborted: true, seconds: 0 });
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(spec.cmd, spec.args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: spec.verbatim });
		} catch (e) {
			return resolve({ code: null, output: "", timedOut: false, aborted: false, error: (e as Error).message, seconds: 0 });
		}
		const onData = (b: Buffer) => {
			output += b.toString("utf8");
			if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT);
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		const onAbort = () => {
			aborted = true;
			killTree(child.pid, child);
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killTree(child.pid, child);
		}, o.timeoutMs);
		o.signal?.addEventListener("abort", onAbort, { once: true });
		child.on("error", (e) => finish({ error: e.message }));
		child.on("close", (code) => finish({ code }));
	});
}

// ---------------------------------------------------------------------------
// Queue and lock
// ---------------------------------------------------------------------------

/** Runs async jobs one at a time, in call order; a call that aborts while it waits gives up its place. */
export class Serial {
	private tail: Promise<void> = Promise.resolve();

	async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const prev = this.tail;
		let release!: () => void;
		this.tail = new Promise<void>((r) => (release = r));
		try {
			await new Promise<void>((resolve, reject) => {
				if (signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
				const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
				signal?.addEventListener("abort", onAbort, { once: true });
				prev.then(() => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				});
			});
		} catch (e) {
			void prev.then(release); // the next call still waits for the job ahead
			throw e;
		}
		try {
			return await fn();
		} finally {
			release();
		}
	}
}

export interface LockLike {
	signal: AbortSignal;
	readonly lost: boolean;
	release(): void;
}

/** Holds the lock (acquire passed in) while `fn` runs; `onWait` fires once when the lock is not free after `waitMs`. `fn` gets a signal that aborts on `signal` or a lost lock. */
export async function withLock<T>(o: { acquire: (signal: AbortSignal) => Promise<LockLike>; signal: AbortSignal; onWait?: () => void; waitMs?: number }, fn: (signal: AbortSignal, held: LockLike) => Promise<T>): Promise<T> {
	const timer = setTimeout(() => o.onWait?.(), o.waitMs ?? 1000);
	let held: LockLike;
	try {
		held = await o.acquire(o.signal);
	} finally {
		clearTimeout(timer);
	}
	try {
		return await fn(AbortSignal.any([o.signal, held.signal]), held);
	} finally {
		held.release();
	}
}

// ---------------------------------------------------------------------------
// Running a plan
// ---------------------------------------------------------------------------

export interface PlanOptions {
	/** Runs the group's command over `files` (relative to the group's cwd). */
	run: (group: Group, files: string[]) => Promise<ProcResult>;
	root: string;
	/** Repo-root-relative paths of the changed files. */
	changed: Set<string>;
	known: FlakyList;
	signal: AbortSignal;
}

export interface FlakyHit {
	file: string;
	names: string[];
	error: string;
}

const baseOf = (p: string) => path.basename(posix(p));

/** The files of `files` that some failure names (by file name); empty when no failure says which. */
function failingFiles(files: string[], failures: Failure[]): string[] {
	const names = new Set(failures.map((f) => (f.file ? baseOf(f.file) : "")).filter(Boolean));
	return files.filter((f) => names.has(baseOf(f)));
}

const exitProblem = (r: ProcResult, g: Group): string | undefined => {
	if (r.timedOut) return `suite ${g.name} timed out after ${g.timeoutMin} min`;
	if (r.aborted) return `suite ${g.name} was stopped (aborted or the tests lock was lost)`;
	if (r.error) return `suite ${g.name} could not run: ${r.error}`;
	return undefined;
};

const tailLines = (text: string) => stripAnsi(text).split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-MAX_FAILURE_LINES);

/** Runs the groups one after another; a file that fails is rerun once, and one that then passes is flaky. */
export async function executePlan(groups: Group[], o: PlanOptions): Promise<{ report: Report; hits: FlakyHit[] }> {
	const report: Report = { passed: 0, failed: 0, seconds: 0, failures: [], known: [], flaky: [], problems: [], notes: [] };
	const hits: FlakyHit[] = [];
	const key = (g: Group, file: string) => posix(path.relative(o.root, path.resolve(g.cwd, file)));

	for (const g of groups) {
		if (o.signal.aborted) {
			report.problems.push("stopped before suite " + g.name);
			break;
		}
		const r1 = await o.run(g, g.files);
		report.seconds += r1.seconds;
		const problem1 = exitProblem(r1, g);
		if (problem1) {
			report.problems.push(problem1);
			report.failed++;
			if (r1.aborted) break;
			continue;
		}
		const p1: Parsed = parseTestOutput(r1.output);
		if (r1.code === 0 && (p1.fail ?? 0) === 0) {
			report.passed += p1.pass ?? 0;
			continue;
		}
		const total = (p1.pass ?? 0) + (p1.fail ?? 0);
		const named = failingFiles(g.files, p1.failures);
		const again = named.length ? named : g.files;
		const r2 = await o.run(g, again);
		report.seconds += r2.seconds;
		const problem2 = exitProblem(r2, g);
		if (problem2) report.problems.push(`rerun of ${again.length} file${again.length === 1 ? "" : "s"} in ${g.name}: ${problem2}`);
		const p2: Parsed = parseTestOutput(r2.output);
		const ok2 = !problem2 && r2.code === 0 && (p2.fail ?? 0) === 0;
		const still = ok2 ? [] : failingFiles(again, p2.failures);
		const stillFailing = ok2 ? [] : still.length ? still : again;
		let failedTests = 0;
		for (const f of again) {
			const first = p1.failures.filter((x) => x.file && baseOf(x.file) === baseOf(f));
			const names = first.flatMap((x) => x.names);
			if (!stillFailing.includes(f)) {
				if (!first.length) {
					report.notes.push(`suite ${g.name}: the first run failed without naming ${f}; it passed on rerun, not recorded as flaky`);
					continue;
				}
				hits.push({ file: key(g, f), names, error: first.flatMap((x) => x.lines).join("\n") || `failed in the first run of ${g.name}` });
				report.flaky.push({ file: key(g, f), names });
				continue;
			}
			const second = p2.failures.filter((x) => x.file && baseOf(x.file) === baseOf(f));
			const use = second.length ? second : first;
			const fnames = use.flatMap((x) => x.names);
			const lines = use.length ? use.flatMap((x) => x.lines) : tailLines(r2.output);
			const fk = key(g, f);
			failedTests += Math.max(1, fnames.length);
			if (isKnownFlaky(o.known, fk) && !o.changed.has(fk)) report.known.push({ file: fk, names: fnames });
			else {
				report.failures.push({ file: fk, names: fnames, lines: trimLines(lines) });
				report.failed += Math.max(1, fnames.length);
			}
		}
		report.passed += Math.max(0, total - failedTests);
	}
	return { report, hits };
}

/** Records flaky hits in the list file (call while holding the tests lock); marks the report's flaky rows added or updated. */
export function recordHits(file: string, hits: FlakyHit[], report: Report, now = new Date()): void {
	if (!hits.length) return;
	let list = readFlaky(file);
	for (const h of hits) {
		const r = recordFlaky(list, { ...h, error: h.error, now });
		list = r.list;
		const row = report.flaky.find((f) => f.file === h.file);
		if (row) row.change = r.change;
	}
	writeFlaky(file, list);
	report.notes.push(`flaky list updated: ${file} (mention the flaky files in your report)`);
}
