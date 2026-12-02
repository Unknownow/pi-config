import assert from "node:assert/strict";
import { test } from "node:test";
import { Interrupter, interruptedText, isBackground, longestWait, longForegroundProblem } from "./long.ts";

test("isBackground: job control, nohup, setsid; not &&, 2>&1, &>", () => {
	assert.equal(isBackground("node e2e.mjs > /tmp/x.log 2>&1 &"), true);
	assert.equal(isBackground("nohup node e2e.mjs > log"), true);
	assert.equal(isBackground("setsid make"), true);
	assert.equal(isBackground("a & b"), true);
	assert.equal(isBackground("cd x && node y > log 2>&1"), false);
	assert.equal(isBackground("node y &> log"), false);
	assert.equal(isBackground("node y |& tee log"), false);
});

test("longestWait: timeout and sleep with units and options", () => {
	assert.equal(longestWait("cd x; timeout 2400 node e2e.mjs"), 2400);
	assert.equal(longestWait("sleep 5 && timeout 3m make"), 180);
	assert.equal(longestWait("timeout -k 5 1h make"), 3600);
	assert.equal(longestWait("echo timeout; grep sleep file"), 0);
	assert.equal(longestWait("git log --since=timeout"), 0);
});

test("longForegroundProblem: blocks long waits in the foreground only", () => {
	assert.match(longForegroundProblem("timeout 2400 node e2e.mjs > log 2>&1", undefined) ?? "", /2400 s in the foreground/);
	assert.match(longForegroundProblem("npm ci", 600) ?? "", /600 s/);
	assert.equal(longForegroundProblem("npm ci", 120), undefined);
	assert.equal(longForegroundProblem("sleep 30; tail log", undefined), undefined);
	assert.equal(longForegroundProblem("nohup timeout 2400 node e2e.mjs > log 2>&1 &", 30), undefined);
	assert.equal(longForegroundProblem("ls", "600"), undefined);
});

test("interruptedText keeps the output and drops nothing else", () => {
	assert.match(interruptedText("line 1\n", 42_000), /^line 1\n\n\[habits\] Interrupted after 42 s/);
	assert.match(interruptedText("", 1000), /^\[habits\] Interrupted after 1 s/);
});

test("Interrupter: aborts old calls at once, young ones at the grace time, ignores ended ones", async () => {
	let now = 0;
	const it = new Interrupter(50, () => now);
	const aborted: string[] = [];
	it.start("old", () => aborted.push("old"));
	now = 100;
	it.start("young", () => aborted.push("young"));
	it.start("done", () => aborted.push("done"));
	assert.equal(it.end("done"), false);
	it.steer();
	assert.deepEqual(aborted, ["old"]);
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(aborted, ["old", "young"]);
	assert.equal(it.end("old"), true);
	assert.equal(it.end("old"), false);
	assert.equal(it.end("young"), true);
	assert.equal(it.size, 0);
});

test("Interrupter: a call that ends inside the grace time is not aborted", async () => {
	const it = new Interrupter(30);
	let hit = false;
	it.start("a", () => {
		hit = true;
	});
	it.steer();
	assert.equal(it.end("a"), false);
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(hit, false);
});
