// node --experimental-strip-types --test select.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseSuites } from "./config.ts";
import { affectedTests, allGroups, changedFiles, expandGlobs, globMatches, isTestFile, planGroups, resolveFiles } from "./select.ts";

function tmp(files: string[]): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-select-"));
	for (const f of files) {
		fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
		fs.writeFileSync(path.join(dir, f), "");
	}
	return dir;
}

const suites = parseSuites(
	JSON.stringify({
		suites: [
			{ name: "ext", cwd: "pi/ext", command: "node --experimental-strip-types --test {files}", globs: ["*.test.ts", "git/*.test.ts"], timeoutMin: 3 },
			{ name: "bin", cwd: ".", command: "node --test {files}", globs: ["bin/a.test.js"] },
			{ nope: true },
		],
	}),
);

test("parseSuites keeps well formed entries and defaults cwd", () => {
	assert.equal(suites.length, 2);
	assert.equal(suites[0].timeoutMin, 3);
	assert.equal(parseSuites("not json").length, 0);
	assert.equal(parseSuites(JSON.stringify({ suites: [{ name: "x", command: "node a", globs: [] }] }))[0].cwd, ".");
});

test("globMatches: only the last segment holds *", () => {
	assert.ok(globMatches("a.test.ts", "*.test.ts"));
	assert.ok(globMatches("git/a.test.ts", "git/*.test.ts"));
	assert.ok(!globMatches("x/a.test.ts", "*.test.ts"));
	assert.ok(!globMatches("a.test.js", "*.test.ts"));
	assert.ok(globMatches("bin/a.test.js", "bin/a.test.js"));
});

test("expandGlobs and resolveFiles", () => {
	const dir = tmp(["a.test.ts", "b.test.ts", "c.ts", "git/d.test.ts"]);
	assert.deepEqual(expandGlobs(dir, ["*.test.ts", "git/*.test.ts", "none/*.ts", "c.ts", "missing.ts"]), ["a.test.ts", "b.test.ts", "git/d.test.ts", "c.ts"]);
	const r = resolveFiles(dir, ["*.test.ts", "nope.test.ts", "git\\d.test.ts"]);
	assert.deepEqual(r.found.map((f) => path.relative(dir, f).replaceAll("\\", "/")), ["a.test.ts", "b.test.ts", "git/d.test.ts"]);
	assert.deepEqual(r.missing, ["nope.test.ts"]);
});

test("planGroups: the first matching suite, else defaults in the file's folder", () => {
	const root = path.resolve("/repo");
	const p = (f: string) => path.join(root, f);
	const { groups, unmatched } = planGroups([p("pi/ext/a.test.ts"), p("pi/ext/git/b.test.ts"), p("bin/a.test.js"), p("other/x.test.ts"), p("other/y.test.mjs"), p("other/z.test.py")], root, suites);
	assert.deepEqual(unmatched, [p("other/z.test.py")]);
	const byName = (n: string) => groups.find((g) => g.name === n)!;
	assert.deepEqual(byName("ext").files, ["a.test.ts", "git/b.test.ts"]);
	assert.equal(byName("ext").cwd, path.join(root, "pi/ext"));
	assert.equal(byName("ext").timeoutMin, 3);
	assert.deepEqual(byName("bin").files, ["bin/a.test.js"]);
	assert.equal(byName("bin").timeoutMin, 10);
	const defaults = groups.filter((g) => g.cwd === path.join(root, "other"));
	assert.deepEqual(defaults.map((g) => [g.command, g.files]).sort(), [["node --experimental-strip-types --test {files}", ["x.test.ts"]], ["node --test {files}", ["y.test.mjs"]]].sort());
});

test("allGroups lists each suite with its matching files and skips empty ones", () => {
	const root = tmp(["pi/ext/a.test.ts", "pi/ext/git/b.test.ts"]);
	const groups = allGroups(root, suites);
	assert.deepEqual(groups.map((g) => g.name), ["ext"]);
	assert.deepEqual(groups[0].files, ["a.test.ts", "git/b.test.ts"]);
});

test("affectedTests: a test file is itself, another file brings the tests beside it", () => {
	const dir = tmp(["a.ts", "a.test.ts", "b.test.ts", "README.md", "sub/c.ts", "sub/c.test.js"]);
	const p = (f: string) => path.join(dir, f);
	assert.deepEqual(affectedTests([p("a.ts")]), [p("a.test.ts"), p("b.test.ts")]);
	assert.deepEqual(affectedTests([p("sub/c.test.js")]), [p("sub/c.test.js")]);
	assert.deepEqual(affectedTests([p("sub/c.ts"), p("a.test.ts")]), [p("a.test.ts"), p("sub/c.test.js")]);
	assert.deepEqual(affectedTests([p("nofolder/x.ts")]), []);
	assert.ok(isTestFile("x.test.ts") && !isTestFile("x.ts") && !isTestFile("test.ts"));
});

test("changedFiles: committed since the base, uncommitted and untracked; deleted files dropped", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-git-"));
	const g = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	g("init", "-q");
	fs.writeFileSync(path.join(dir, "a.ts"), "1");
	fs.writeFileSync(path.join(dir, "gone.ts"), "1");
	g("add", "-A");
	g("commit", "-qm", "one");
	fs.writeFileSync(path.join(dir, "a.ts"), "2");
	fs.rmSync(path.join(dir, "gone.ts"));
	fs.mkdirSync(path.join(dir, "sub"));
	fs.writeFileSync(path.join(dir, "sub", "new.ts"), "x");
	const git = async (cwd: string, ...args: string[]) => {
		try {
			return { code: 0, stdout: execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) };
		} catch {
			return { code: 1, stdout: "" };
		}
	};
	const names = (await changedFiles(git, path.join(dir, "sub"))).map((f) => path.relative(dir, f).replaceAll("\\", "/")).sort();
	assert.deepEqual(names, ["a.ts", "sub/new.ts"]);
	assert.deepEqual(await changedFiles(git, os.tmpdir()), []);
});
