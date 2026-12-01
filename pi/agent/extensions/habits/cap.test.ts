// node --experimental-strip-types --test cap.test.ts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { BASE_CAP, Cap, extraRuns, isWorker } from "./cap.ts";

const approval = (category: string, item: string) => ({ category, item, at: "", by: "lead", reason: "" });

test("extraRuns sums `<N> more runs` of category tests and ignores the rest", () => {
	assert.equal(extraRuns([approval("tests", "5 more runs"), approval("tests", "1 more run"), approval("tests", "10 More Runs")]), 16);
	assert.equal(extraRuns([approval("tests", "lots more runs"), approval("tests", "0 more runs"), approval("files", "5 more runs"), approval("tests", "5 more runs please")]), 0);
	assert.equal(extraRuns(undefined), 0);
	assert.equal(extraRuns([null, 3, {}]), 0);
});

test("isWorker needs the role and the job folder", () => {
	assert.ok(isWorker({ RELAY_ROLE: "worker", RELAY_JOB_DIR: "/j" }));
	assert.ok(!isWorker({ RELAY_ROLE: "worker" }));
	assert.ok(!isWorker({ RELAY_JOB_DIR: "/j" }));
	assert.ok(!isWorker({}));
});

test("session cap: blocks at 10, reset clears, text tells the agent to stop and report", () => {
	const cap = new Cap();
	for (let i = 0; i < BASE_CAP; i++) {
		assert.equal(cap.problem(), undefined, `run ${i + 1}`);
		cap.start();
	}
	const why = cap.problem()!;
	assert.match(why, /cap reached \(10 of 10\)/);
	assert.match(why, /report to the user what is unverified/);
	assert.doesNotMatch(why, /ask_lead/);
	cap.reset();
	assert.equal(cap.problem(), undefined);
});

test("worker cap: count persists in the job folder, approvals raise it, text asks the lead", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-cap-"));
	const cap = new Cap(dir);
	for (let i = 0; i < BASE_CAP; i++) cap.start();
	const why = cap.problem()!;
	assert.match(why, /cap reached \(10 of 10\)/);
	assert.match(why, /ask_lead with approval \{category: "tests", item: "<N> more runs"/);
	assert.match(why, /report_done and list what is unverified/);
	cap.reset();
	assert.ok(cap.problem(), "a job's count never resets");
	assert.ok(new Cap(dir).problem(), "a restarted worker keeps the count");
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "habits-tests.json"), "utf8")).used, 10);

	fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ v: 1, approvals: [approval("tests", "3 more runs"), approval("tests", "2 more runs"), approval("deps", "9 more runs")] }));
	assert.deepEqual(cap.state(), { used: 10, allowed: 15 });
	assert.equal(cap.problem(), undefined);
	for (let i = 0; i < 5; i++) cap.start();
	assert.match(cap.problem()!, /\(15 of 15\)/);
});
