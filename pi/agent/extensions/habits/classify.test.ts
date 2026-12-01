// node --experimental-strip-types --test classify.test.ts
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { findTestCommands, testCommandProblem } from "./classify.ts";

const cwd = path.resolve("/repo");
const yes = () => true;
const no = () => false;
const blocked = (cmd: string, suites = yes) => testCommandProblem(cmd, cwd, suites) !== undefined;

test("node --test is always blocked, with or without suites", () => {
	assert.ok(blocked("node --test a.test.js", no));
	assert.ok(blocked("node --experimental-strip-types --test *.test.ts", no));
	assert.ok(blocked("node --import ../agents/test-hooks.ts --test x.test.ts", no));
	assert.ok(blocked("FOO=1 timeout 60 node --test a.test.js | tail -5", no));
});

test("bin/test-all.js is blocked with the all: true hint, either slash", () => {
	for (const c of ["node bin/test-all.js", "node 'bin\\test-all.js' --json", "node ./bin/test-all.js", "cd /x && node /x/bin/test-all.js"]) {
		const why = testCommandProblem(c, cwd, no);
		assert.match(why ?? "", /run_tests with all: true/, c);
	}
});

test("other node calls and non-test commands run", () => {
	for (const c of ["node script.js --test", "node -e \"console.log('--test')\"", "node bin/sync.js", "ls", "git status", "echo node --test", "grep -rn 'node --test' .", "unity cmd editor_status", "git commit -m 'npm test'"]) {
		assert.equal(testCommandProblem(c, cwd, yes), undefined, c);
	}
});

test("other runners are blocked only when the repo has suites", () => {
	const runners = ["npm test", "npm run test:unit", "npm run-script test", "pnpm test", "yarn test", "npx vitest run", "pnpm dlx jest", "vitest", "jest --ci", "mocha x.js", "pytest -q", "python -m pytest", "python3 -m pytest tests", "dotnet test", "go test ./...", "cargo test"];
	for (const c of runners) {
		assert.ok(blocked(c, yes), c);
		assert.ok(!blocked(c, no), `${c} runs without suites`);
	}
	assert.ok(!blocked("npm run build", yes));
	assert.ok(!blocked("npm install", yes));
	assert.ok(!blocked("python script.py", yes));
	assert.ok(!blocked("cargo build", yes));
});

test("bash -c and sh -c are looked into, nested too", () => {
	assert.ok(blocked(`bash -c "node --test a.test.js"`, no));
	assert.ok(blocked(`sh -c 'cd x && node --test'`, no));
	assert.ok(blocked(`bash -lc "sh -c 'node bin/test-all.js'"`, no));
	assert.ok(!blocked(`bash -c "echo hi"`, no));
	assert.ok(blocked(`bash -c "npm test"`, yes));
});

test("a leading cd shifts the folder the runners are judged in", () => {
	const seen: string[] = [];
	const why = testCommandProblem("cd sub/dir && npm test", cwd, (d) => (seen.push(d), true));
	assert.ok(why);
	assert.deepEqual(seen, [path.resolve(cwd, "sub/dir")]);
	assert.equal(testCommandProblem("cd other && npm test", cwd, (d) => d === cwd), undefined);
});

test("the reason shows the run_tests call and names the cap", () => {
	const why = testCommandProblem("cd pi/agent/extensions/habits && node --experimental-strip-types --test *.test.ts", cwd, no)!;
	assert.match(why, /run_tests \{cwd: ".*pi\/agent\/extensions\/habits", files: \["\*\.test\.ts"\]\}/);
	assert.match(why, /\.pi\/habits\.json/);
	assert.match(why, /cap/);
	assert.match(testCommandProblem("node --test a.test.js b.test.js", cwd, no)!, /run_tests \{files: \["a\.test\.js","b\.test\.js"\]\}/);
	assert.match(testCommandProblem("node --test --test-reporter spec a.test.js", cwd, no)!, /files: \["a\.test\.js"\]/);
});

test("findTestCommands reports kind and folder", () => {
	const hits = findTestCommands("cd a && node --test x.test.js; cd ../b && npm test", cwd);
	assert.deepEqual(hits.map((h) => [h.kind, path.relative(cwd, h.dir).replaceAll("\\", "/")]), [["node-test", "a"], ["runner", "b"]]);
});

test("the check is cheap", () => {
	const t0 = process.hrtime.bigint();
	for (let i = 0; i < 200; i++) testCommandProblem("cd /x && git status && grep -rn foo src | head -20 && node --test a.test.js", cwd, yes);
	assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 / 200 < 5);
});
