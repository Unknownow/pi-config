// node --experimental-strip-types --test run.test.ts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { type FlakyList, readFlaky, recordFlaky, writeFlaky } from "./flaky.ts";
import { buildArgv, executePlan, findCmdShim, type LockLike, type ProcResult, recordHits, runProcess, Serial, spawnSpec, testEnv, withLock } from "./run.ts";
import type { Report } from "./report.ts";
import type { Group } from "./select.ts";

test("testEnv drops the relay variables and the named ones, keeps the rest", () => {
	const env = { PATH: "/bin", HOME: "/h", RELAY_ROLE: "worker", RELAY_JOB: "j", RELAY_JOB_DIR: "/j", PI_AGENTS_TOOLS: "ask", PI_AGENTS_USAGE_FILE: "/u", PI_AGENTS_ADVISOR_CAP: "2", FWD: "x", KEEP: "1" };
	const out = testEnv(env, ["PI_AGENTS_TOOLS", "PI_AGENTS_USAGE_FILE", "PI_AGENTS_ADVISOR_CAP", "FWD"], "linux");
	assert.deepEqual(out, { PATH: "/bin", HOME: "/h", KEEP: "1" });
	assert.ok("RELAY_ROLE" in env, "the input is not changed");
	assert.deepEqual(testEnv({ Relay_Role: "w", Path: "p", pi_agents_tools: "x" }, ["PI_AGENTS_TOOLS"], "win32"), { Path: "p" });
	assert.deepEqual(testEnv({ Relay_Role: "w" }, [], "linux"), { Relay_Role: "w" });
});

test("buildArgv: {files} expands per entry, node becomes the running node, spec reporter after --test", () => {
	assert.deepEqual(buildArgv("node --experimental-strip-types --test {files}", ["a.test.ts", "b/c.test.ts"], "NODE"), ["NODE", "--experimental-strip-types", "--test", "--test-reporter=spec", "a.test.ts", "b/c.test.ts"]);
	assert.deepEqual(buildArgv("node --test --test-reporter=tap {files}", ["a"], "NODE"), ["NODE", "--test", "--test-reporter=tap", "a"]);
	assert.deepEqual(buildArgv("pytest -q {files}", ["t.py"], "NODE"), ["pytest", "-q", "t.py"]);
	assert.deepEqual(buildArgv("npm  run test", [], "NODE"), ["npm", "run", "test"]);
});

test("spawnSpec: .cmd shims go through cmd.exe on win32 with quoted arguments, everything else directly", () => {
	const exists = (p: string) => p === path.join("C:\\bin", "npm.cmd");
	const env = { Path: "C:\\nowhere" + path.delimiter + "C:\\bin" };
	assert.equal(findCmdShim("npm", env, exists), path.join("C:\\bin", "npm.cmd"));
	assert.equal(findCmdShim("pytest", env, exists), undefined);
	const s = spawnSpec(["npm", "run", "a b"], env, "win32", exists);
	assert.equal(s.cmd, "cmd.exe");
	assert.deepEqual(s.args.slice(0, 3), ["/d", "/s", "/c"]);
	assert.equal(s.args[3], `""${path.join("C:\\bin", "npm.cmd")}" "run" "a b""`);
	assert.ok(s.verbatim);
	assert.deepEqual(spawnSpec(["pytest", "-q"], env, "win32", exists), { cmd: "pytest", args: ["-q"] });
	assert.deepEqual(spawnSpec([process.execPath, "-v"], env, "win32", exists), { cmd: process.execPath, args: ["-v"] });
	assert.deepEqual(spawnSpec(["npm", "test"], env, "linux", exists), { cmd: "npm", args: ["test"] });
});

test("Serial runs jobs one at a time in call order, and an aborted waiter keeps order", async () => {
	const q = new Serial();
	const log: string[] = [];
	const job = (name: string, ms: number) => async () => {
		log.push(`start ${name}`);
		await new Promise((r) => setTimeout(r, ms));
		log.push(`end ${name}`);
		return name;
	};
	const ac = new AbortController();
	const a = q.run(job("a", 40));
	const b = q.run(job("b", 5), ac.signal);
	const c = q.run(job("c", 5));
	ac.abort();
	await assert.rejects(b, { name: "AbortError" });
	assert.deepEqual(await Promise.all([a, c]), ["a", "c"]);
	assert.deepEqual(log, ["start a", "end a", "start c", "end c"]);
	const done = new AbortController();
	done.abort();
	await assert.rejects(q.run(job("d", 1), done.signal), { name: "AbortError" });
	assert.equal(await q.run(async () => 7), 7);
});

test("withLock holds the lock around fn, releases after, reports waiting once, and passes the lost-lock signal", async () => {
	let released = 0;
	const lostCtl = new AbortController();
	const held: LockLike = { signal: lostCtl.signal, lost: false, release: () => released++ };
	let waited = 0;
	const slow = (s: AbortSignal) => new Promise<LockLike>((resolve) => setTimeout(() => resolve(held), 40));
	const seen = await withLock({ acquire: slow, signal: new AbortController().signal, onWait: () => waited++, waitMs: 10 }, async (signal) => {
		assert.equal(released, 0);
		lostCtl.abort();
		return signal.aborted;
	});
	assert.equal(seen, true);
	assert.equal(waited, 1);
	assert.equal(released, 1);

	let w2 = 0;
	await withLock({ acquire: async () => ({ signal: new AbortController().signal, lost: false, release: () => released++ }), signal: new AbortController().signal, onWait: () => w2++, waitMs: 20 }, async () => {
		await new Promise((r) => setTimeout(r, 40));
	});
	assert.equal(w2, 0, "no waiting note when the lock was free");
	assert.equal(released, 2);

	await assert.rejects(withLock({ acquire: async () => ({ signal: new AbortController().signal, lost: false, release: () => released++ }), signal: new AbortController().signal }, async () => { throw new Error("x"); }), /x/);
	assert.equal(released, 3, "released when fn throws");
});

// ---- executePlan with a fake runner -------------------------------------------------------------

const root = path.resolve("/repo");
const group = (files: string[]): Group => ({ name: "s", cwd: path.join(root, "pkg"), command: "node --test {files}", files, timeoutMin: 1 });
const spec = (pass: number, fail: number, failing: { file: string; name: string }[] = []) =>
	`ℹ pass ${pass}\nℹ fail ${fail}\n${failing.length ? "✖ failing tests:\n\n" : ""}${failing.map((f) => `test at ${f.file}:1:1\n✖ ${f.name} (1ms)\n  Error: boom ${f.name}\n`).join("\n")}`;
const proc = (output: string, code: number | null, extra: Partial<ProcResult> = {}): ProcResult => ({ code, output, timedOut: false, aborted: false, seconds: 0.5, ...extra });
const opts = (run: (g: Group, files: string[]) => Promise<ProcResult>, extra: object = {}) => ({ run, root, changed: new Set<string>(), known: { tests: [] } as FlakyList, signal: new AbortController().signal, ...extra });

test("a passing suite runs once", async () => {
	const calls: string[][] = [];
	const { report, hits } = await executePlan([group(["a.test.ts"])], opts(async (_g, files) => (calls.push(files), proc(spec(3, 0), 0))));
	assert.equal(calls.length, 1);
	assert.equal(report.passed, 3);
	assert.equal(report.failed, 0);
	assert.deepEqual(hits, []);
});

test("a failing file is rerun once, alone; a pass on rerun is flaky", async () => {
	const calls: string[][] = [];
	const { report, hits } = await executePlan(
		[group(["a.test.ts", "b.test.ts"])],
		opts(async (_g, files) => {
			calls.push(files);
			return calls.length === 1 ? proc(spec(4, 1, [{ file: "b.test.ts", name: "racy" }]), 1) : proc(spec(2, 0), 0);
		}),
	);
	assert.deepEqual(calls, [["a.test.ts", "b.test.ts"], ["b.test.ts"]]);
	assert.equal(report.failed, 0);
	assert.equal(report.passed, 5);
	assert.deepEqual(report.flaky, [{ file: "pkg/b.test.ts", names: ["racy"] }]);
	assert.equal(hits[0].file, "pkg/b.test.ts");
	assert.match(hits[0].error, /boom racy/);
});

test("a file that fails twice is a failure, with the second run's failure lines; no third run", async () => {
	let n = 0;
	const { report, hits } = await executePlan([group(["a.test.ts"])], opts(async () => (n++, proc(spec(1, 1, [{ file: "a.test.ts", name: n === 1 ? "first" : "again" }]), 1))));
	assert.equal(n, 2);
	assert.equal(report.failed, 1);
	assert.deepEqual(report.failures.map((f) => [f.file, f.names]), [["pkg/a.test.ts", ["again"]]]);
	assert.deepEqual(hits, []);
});

test("a known flaky file that fails twice is not counted, unless its file changed", async () => {
	const known = recordFlaky({ tests: [] }, { file: "pkg/a.test.ts", names: ["x"], error: "e" }).list;
	const run = async () => proc(spec(1, 1, [{ file: "a.test.ts", name: "x" }]), 1);
	const quiet = await executePlan([group(["a.test.ts"])], opts(run, { known }));
	assert.equal(quiet.report.failed, 0);
	assert.deepEqual(quiet.report.known.map((k) => k.file), ["pkg/a.test.ts"]);
	assert.deepEqual(quiet.report.failures, []);
	const changed = await executePlan([group(["a.test.ts"])], opts(run, { known, changed: new Set(["pkg/a.test.ts"]) }));
	assert.equal(changed.report.failed, 1);
	assert.deepEqual(changed.report.known, []);
});

test("output without a failure list reruns every file and reports the tail per file", async () => {
	let n = 0;
	const { report } = await executePlan([group(["a.test.ts", "b.test.ts"])], opts(async () => (n++, proc(`crash\n${"x\n".repeat(100)}end`, 1))));
	assert.equal(n, 2);
	assert.equal(report.failures.length, 2);
	assert.ok(report.failures[0].lines.length <= 40);
	assert.equal(report.failures[0].lines.at(-1), "end");
});

test("a timeout is a failed suite and is not rerun; an abort stops the plan", async () => {
	let n = 0;
	const t = await executePlan([group(["a.test.ts"]), group(["b.test.ts"])], opts(async () => (n++, proc("", null, { timedOut: true }))));
	assert.equal(n, 2, "one run per suite");
	assert.equal(t.report.failed, 2);
	assert.match(t.report.problems[0], /timed out after 1 min/);
	let m = 0;
	const a = await executePlan([group(["a.test.ts"]), group(["b.test.ts"])], opts(async () => (m++, proc("", null, { aborted: true }))));
	assert.equal(m, 1);
	assert.match(a.report.problems[0], /stopped/);
});

test("recordHits writes the list once and marks the report rows", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-hits-"));
	const file = path.join(dir, "k.json");
	writeFlaky(file, recordFlaky({ tests: [] }, { file: "pkg/old.test.ts", names: ["o"], error: "e" }).list);
	const report: Report = { passed: 1, failed: 0, seconds: 0, failures: [], known: [], flaky: [{ file: "pkg/old.test.ts", names: ["o"] }, { file: "pkg/new.test.ts", names: ["n"] }], problems: [], notes: [] };
	recordHits(file, [{ file: "pkg/old.test.ts", names: ["o"], error: "e" }, { file: "pkg/new.test.ts", names: ["n"], error: "e" }], report);
	assert.deepEqual(report.flaky.map((f) => f.change), ["updated", "added"]);
	assert.equal(readFlaky(file).tests.length, 2);
	assert.equal(readFlaky(file).tests.find((t) => t.file === "pkg/old.test.ts")?.count, 2);
	assert.ok(report.notes.length === 1);
});

// ---- real processes -----------------------------------------------------------------------------

test("runProcess and executePlan with real node --test: pass, flaky and failing files", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-real-"));
	const w = (f: string, s: string) => fs.writeFileSync(path.join(dir, f), s);
	w("ok.test.js", `require("node:test").test("fine", () => {});\n`);
	w("flaky.test.js", `const fs = require("node:fs"); const m = ${JSON.stringify(path.join(dir, "marker"))};\nrequire("node:test").test("racy", () => { if (!fs.existsSync(m)) { fs.writeFileSync(m, "1"); throw new Error("first time"); } });\n`);
	w("bad.test.js", `require("node:test").test("always bad", () => { throw new Error("nope"); });\n`);
	const g: Group = { name: "real", cwd: dir, command: "node --test {files}", files: ["ok.test.js", "flaky.test.js", "bad.test.js"], timeoutMin: 1 };
	const env = testEnv(process.env, []);
	const { report, hits } = await executePlan([g], {
		run: (grp, files) => runProcess(spawnSpec(buildArgv(grp.command, files), env), { cwd: grp.cwd, env, timeoutMs: 60_000 }),
		root: dir,
		changed: new Set(),
		known: { tests: [] },
		signal: new AbortController().signal,
	});
	assert.deepEqual(report.failures.map((f) => [f.file, f.names]), [["bad.test.js", ["always bad"]]]);
	assert.deepEqual(report.flaky.map((f) => [f.file, f.names]), [["flaky.test.js", ["racy"]]]);
	assert.equal(hits.length, 1);
	assert.equal(report.failed, 1);
	assert.equal(report.passed, 2);
});

test("runProcess: timeout, abort and a missing program", async () => {
	const sleep = { cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"] };
	const t = await runProcess(sleep, { cwd: os.tmpdir(), env: process.env, timeoutMs: 300 });
	assert.ok(t.timedOut);
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 200);
	const a = await runProcess(sleep, { cwd: os.tmpdir(), env: process.env, timeoutMs: 30_000, signal: ac.signal });
	assert.ok(a.aborted);
	const m = await runProcess({ cmd: "definitely-not-a-program-xyz", args: [] }, { cwd: os.tmpdir(), env: process.env, timeoutMs: 5000 });
	assert.ok(m.error);
	const ok = await runProcess({ cmd: process.execPath, args: ["-e", "console.log('out'); console.error('err')"] }, { cwd: os.tmpdir(), env: process.env, timeoutMs: 5000 });
	assert.equal(ok.code, 0);
	assert.match(ok.output, /out/);
	assert.match(ok.output, /err/);
});

test("a first failure that names no file is not recorded as flaky when the rerun passes", async () => {
	let n = 0;
	const { report, hits } = await executePlan([group(["a.test.ts", "b.test.ts"])], opts(async () => (n++, n === 1 ? proc("crash", 1) : proc(spec(2, 0), 0))));
	assert.equal(n, 2);
	assert.deepEqual(hits, []);
	assert.deepEqual(report.flaky, []);
	assert.equal(report.failed, 0);
	assert.ok(report.notes.some((x) => /without naming/.test(x)));
});
