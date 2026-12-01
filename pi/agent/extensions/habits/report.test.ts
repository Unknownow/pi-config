// node --experimental-strip-types --test report.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatReport, MAX_FAILURE_LINES, parseTestOutput, type Report, trimLines } from "./report.ts";

const SPEC = `▶ suite
  ✔ ok one (0.5ms)
✔ suite (1ms)
✖ b.test.ts (3ms)
ℹ tests 4
ℹ suites 1
ℹ pass 2
ℹ fail 2
ℹ cancelled 0

\u001b[31m✖ failing tests:\u001b[39m

test at file:///D:/x/a.test.ts:5:1
✖ breaks (0.8ms)
  AssertionError [ERR_ASSERTION]: 1 !== 2
      at a.test.ts:6:3

test at b.test.ts:1:1
✖ other (0.2ms)
✖ b.test.ts (1ms)
  Error: boom
`;

test("parseTestOutput reads the spec reporter: counts, files, names, lines", () => {
	const p = parseTestOutput(SPEC);
	assert.equal(p.pass, 2);
	assert.equal(p.fail, 2);
	assert.equal(p.failures.length, 2);
	assert.equal(p.failures[0].file?.replaceAll("\\", "/").split("/").pop(), "a.test.ts");
	assert.deepEqual(p.failures[0].names, ["breaks"]);
	assert.match(p.failures[0].lines.join("\n"), /1 !== 2/);
	assert.deepEqual(p.failures[1].names, ["other", "b.test.ts"]);
});

const TAP = `TAP version 13
# Subtest: a.test.js
    # Subtest: fine
    ok 1 - fine
    # Subtest: bad
    not ok 2 - bad
      ---
      duration_ms: 0.4
      location: 'D:\\x\\a.test.js:3:1'
      error: 'nope'
      ...
not ok 1 - a.test.js
  ---
  duration_ms: 2
  ...
1..1
# tests 2
# pass 1
# fail 1
`;

test("parseTestOutput reads TAP: leaf failures only", () => {
	const p = parseTestOutput(TAP);
	assert.equal(p.pass, 1);
	assert.equal(p.fail, 1);
	assert.equal(p.failures.length, 1);
	assert.deepEqual(p.failures[0].names, ["bad"]);
	assert.match(p.failures[0].lines.join("\n"), /error: 'nope'/);
	assert.equal(p.failures[0].file?.split(/[\\/]/).pop(), "a.test.js");
});

test("no summary gives nulls and no failures", () => {
	assert.deepEqual(parseTestOutput("hello"), { pass: null, fail: null, failures: [] });
});

test("a failure is trimmed to about 40 lines", () => {
	const long = `ℹ pass 0\nℹ fail 1\n✖ failing tests:\n\ntest at a.test.ts:1:1\n✖ t (1ms)\n${Array.from({ length: 200 }, (_, i) => `  line ${i}`).join("\n")}\n`;
	const f = parseTestOutput(long).failures[0];
	assert.equal(f.lines.length, MAX_FAILURE_LINES + 1);
	assert.match(f.lines.at(-1)!, /more lines/);
	assert.deepEqual(trimLines(["a", "b"], 2), ["a", "b"]);
});

test("formatReport: counts, failures, known and flaky notes", () => {
	const base: Report = { passed: 5, failed: 0, seconds: 1.234, failures: [], known: [], flaky: [], problems: [], notes: [] };
	assert.equal(formatReport(base), "PASS: 5 passed, 0 failed in 1.2s");
	const out = formatReport({
		...base,
		failed: 1,
		failures: [{ file: "x/a.test.ts", names: ["breaks"], lines: ["boom"] }],
		known: [{ file: "x/k.test.ts", names: ["slow"] }],
		flaky: [{ file: "x/f.test.ts", names: ["racy"], change: "added" }],
		problems: ["suite s timed out after 1 min"],
	});
	assert.match(out, /^FAIL: 5 passed, 1 failed, 1 known flaky file failed \(not counted\)/);
	assert.match(out, /! suite s timed out/);
	assert.match(out, /✖ x\/a\.test\.ts: breaks\n {4}boom/);
	assert.match(out, /known flaky failure.*x\/k\.test\.ts: slow/);
	assert.match(out, /flaky \(failed, passed on rerun; added on the flaky list\): x\/f\.test\.ts: racy/);
});
