// node --experimental-strip-types --import ../agents/test-hooks.ts --test engine.test.ts
// The engine end to end: the fake pi (RELAY_PI_BIN) as a scripted RPC worker, the scripted judge and critic as agents' runner, a fake worktree extension, real git repos with a bare origin.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { AGENTS_EXTENSION, FORWARD_EXTENSION } from "../agents/api.ts";
import { emptyJob, listJobs, readJob, writeJob } from "./job.ts";
import { git } from "./test/helpers.ts";
import { brief, waitFor, world } from "./test/env.ts";

const FAIL = (extra = "") => `- major - [bug] \`greeting.txt:1\` wrong greeting fix: auto\n  Why: it should say hello.\n  Fix: say hello.\n${extra}\nVERDICT: FAIL`;
const PASS = "- minor - [style] `greeting.txt:1` trailing space fix: auto\n  Why: x\n  Fix: y\n\nVERDICT: PASS";

async function finish(w: ReturnType<typeof world>, id: string, ms = 60_000) {
	const jr = w.engine.get(id)!;
	await waitFor(() => jr.ended, ms, `job ${id} to end (state ${jr.job.state}, wakes: ${w.wakes.join(" | ").slice(0, 400)})`);
	return jr;
}

test("dispatch -> FAIL -> fix -> PASS -> delivery to the bare remote -> report.md -> worker exit -> W2", async () => {
	const w = world();
	try {
		w.write({
			worker: [{ write: [{ file: "greeting.txt", content: "helo\n" }], done: "first try" }, { write: [{ file: "greeting.txt", content: "hello\n" }], done: "fixed" }],
			judge: [FAIL(), PASS],
		});
		// the lead has an uncommitted edit and a new file: both move into the job
		fs.writeFileSync(path.join(w.repo, "a.txt"), "a\nlead edit\n");
		fs.writeFileSync(path.join(w.repo, "lead-new.txt"), "new\n");
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge: "yes (fast-forward to main after PASS)" } }) });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		const jr = await finish(w, r.id);
		const job = readJob(jr.dir)!;
		assert.equal(job.state, "done");
		assert.equal(job.lastVerdict?.verdict, "PASS");
		assert.equal(job.lastVerdict?.round, 2);
		// worker and judge usage both count against the budget, each through agents costOf (350 weighted tokens a run x the model
		// multiplier): two worker turns on the normal worker (Sonnet, 0.6) and two judge runs (model "fake", 1.0)
		assert.equal(job.used.tokens, 2 * 350 * 0.6 + 2 * 350);
		// the bare remote's main has the job's files, including the lead's edits
		const check = path.join(path.dirname(w.script), "check");
		git(path.dirname(w.script), "clone", "-q", w.bare, check);
		assert.equal(fs.readFileSync(path.join(check, "greeting.txt"), "utf8"), "hello\n");
		assert.equal(fs.readFileSync(path.join(check, "a.txt"), "utf8"), "a\nlead edit\n");
		assert.ok(fs.existsSync(path.join(check, "lead-new.txt")));
		// the lead's checkout is clean again
		assert.equal(git(w.repo, "status", "--porcelain"), "");
		// the report
		const report = fs.readFileSync(path.join(jr.dir, "report.md"), "utf8");
		assert.ok(report.indexOf("## Approvals") < report.indexOf("## Overrides") && report.indexOf("## Overrides") < report.indexOf("## Done when"));
		assert.match(report, /merge\] fast-forward to main after PASS - by brief/);
		assert.match(report, /greeting\.txt exists/);
		assert.match(report, /merged/);
		// the worker exited, W2 ran once without force, no snapshot branch is left
		assert.equal(jr.worker?.exited, true);
		assert.equal(w.wtCalls.remove.length, 1);
		assert.equal(w.wtCalls.remove[0].force, undefined);
		assert.equal(git(w.repo, "branch", "--list", `relay/${r.id}/lead-edits`), "");
		// W1 was asked without a launch (the fake records the request) and for the lead's repo only
		assert.deepEqual(Object.keys(w.wtCalls.create[0].bases), [w.repo]);
		// notices: one FAIL notice; wakes: PASS and the report, none for the FAIL round
		assert.equal(w.notices.filter((n) => /round 2/.test(n)).length, 1);
		assert.ok(!w.wakes.some((x) => /FAIL/.test(x)));
		assert.ok(w.wakes.some((x) => /judge PASS/.test(x)));
		assert.ok(w.wakes.some((x) => /delivered/.test(x)));
		// the worker was spawned with the contract's arguments
		const rpc = w.calls().find((c) => c.mode === "rpc")!;
		for (const f of ["-ne", "-ns", "-np", "--session-dir"]) assert.ok(rpc.args.includes(f), f);
		assert.equal(rpc.env.RELAY_ROLE, "worker");
		const es = rpc.args.flatMap((a: string, i: number) => (rpc.args[i - 1] === "-e" ? [a] : []));
		assert.equal(es.length, 2);
		assert.match(es[0], /worker\.ts$/);
		assert.equal(es[1], AGENTS_EXTENSION);
		assert.ok(!rpc.args.includes("builtin:mcp"));
		// the worker's agents tools: explore, advisor (3 per job) and test_run, their usage in the job dir
		assert.equal(rpc.env.PI_AGENTS_TOOLS, "explore,advisor,test_run");
		assert.equal(rpc.env.PI_AGENTS_ADVISOR_CAP, "3");
		assert.equal(rpc.env.PI_AGENTS_USAGE_FILE, path.join(jr.dir, "agents-usage.jsonl"));
	} finally {
		w.end();
	}
});

test("worker.extensions are in the -e list after worker.ts and agents; builtin:mcp and agents' mcp-forward only with knowledge", async () => {
	const w = world({ worker: { extensions: ["/x/ext.ts"] } }, undefined, { mcpServers: () => [{ name: "knowledge", config: { command: "node", args: [] } }] });
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		await finish(w, r.id);
		const rpc = w.calls().find((c) => c.mode === "rpc")!;
		const es = rpc.args.flatMap((a: string, i: number) => (rpc.args[i - 1] === "-e" ? [a] : []));
		assert.match(es[0], /worker\.ts$/);
		assert.equal(es[1], AGENTS_EXTENSION);
		assert.equal(es[2], "/x/ext.ts");
		assert.equal(es[3], "builtin:mcp");
		assert.equal(es[4], FORWARD_EXTENSION);
		assert.equal(es.length, 5);
		// the knowledge MCP is forwarded in agents' env variable, with relay.json's worker knowledge
		const fwd = JSON.parse(rpc.env.PI_AGENTS_MCP);
		assert.deepEqual(Object.keys(fwd), ["knowledge"]);
		assert.equal(fwd.knowledge.env.KNOWLEDGE_OFFLINE, "1");
	} finally {
		w.end();
	}
});

test("an edit to package.json is refused until relay_approve", async () => {
	const w = world();
	try {
		w.write({ worker: [{ write: [{ file: "package.json", content: '{"name":"x"}\n' }, { file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge: "yes (ff)" } }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		await waitFor(() => w.wakes.some((x) => /asks approval/.test(x)), 30_000, "the approval request");
		const wake = w.wakes.find((x) => /asks approval/.test(x))!;
		assert.match(wake, /\[deps\] package\.json/);
		const askId = /\((m?\w+)\) for/.exec(wake)![1];
		const jr = w.engine.get(r.id)!;
		// until approved, the file is untouched in the worktree
		assert.equal(fs.readFileSync(path.join(jr.job.repos[0].worktree, "package.json"), "utf8"), "{}\n");
		assert.deepEqual(w.engine.approve(r.id, askId, true, "needed for the greeting"), { ok: true, text: "approved" });
		assert.equal(jr.job.approvals.at(-1)?.category, "deps");
		assert.equal(jr.job.approvals.at(-1)?.by, "lead");
		assert.match(fs.readFileSync(path.join(jr.dir, "brief.md"), "utf8"), /## Amendment 1 \(approval\): \[deps\] package\.json approved/);
		await finish(w, r.id);
		assert.equal(readJob(jr.dir)?.state, "done");
		assert.match(fs.readFileSync(path.join(jr.dir, "report.md"), "utf8"), /\[deps\] package\.json - by lead/);
	} finally {
		w.end();
	}
});

test("askUser: publish is refused by relay_approve (ask the user first), other categories are accepted", async () => {
	const w = world({ askUser: ["publish"] });
	try {
		w.write({
			worker: [
				{ ask: { approval: { category: "publish", item: "npm publish", why: "release" } } },
				{ ask: { approval: { category: "deps", item: "left-pad", why: "needed" } }, write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" },
			],
			judge: [PASS],
		});
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => w.wakes.some((x) => /asks approval.*\[publish\]/.test(x)), 30_000, "the publish request");
		const pubId = /\((\w+)\) for \[publish\]/.exec(w.wakes.find((x) => /\[publish\]/.test(x))!)![1];
		const refused = w.engine.approve(r.id, pubId, true, "go");
		assert.ok("error" in refused && /ask the user first/.test(refused.error));
		// refusing needs no user: it unblocks the worker
		assert.deepEqual(w.engine.approve(r.id, pubId, false, "not now"), { ok: true, text: "refused" });
		await waitFor(() => w.wakes.some((x) => /asks approval.*\[deps\]/.test(x)), 40_000, "the deps request");
		const depsId = /\((\w+)\) for \[deps\]/.exec(w.wakes.find((x) => /\[deps\]/.test(x))!)![1];
		assert.deepEqual(w.engine.approve(r.id, depsId, true, "ok"), { ok: true, text: "approved" });
		await finish(w, r.id);
	} finally {
		w.end();
	}
});

test("a tests approval is recorded like the others: category and item unchanged, an amendment, a report line", async () => {
	const w = world();
	try {
		w.write({ worker: [{ ask: { approval: { category: "tests", item: "5 more runs", why: "the cap" } }, write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => w.wakes.some((x) => /asks approval.*\[tests\] 5 more runs/.test(x)), 30_000, "the tests request");
		const id = /\((\w+)\) for \[tests\]/.exec(w.wakes.find((x) => /\[tests\]/.test(x))!)![1];
		assert.deepEqual(w.engine.approve(r.id, id, true, "the failures look real"), { ok: true, text: "approved" });
		assert.equal(jr.job.approvals.at(-1)?.category, "tests");
		assert.equal(jr.job.approvals.at(-1)?.item, "5 more runs");
		assert.equal(readJob(jr.dir)?.approvals.at(-1)?.item, "5 more runs");
		assert.match(fs.readFileSync(path.join(jr.dir, "brief.md"), "utf8"), /## Amendment 1 \(approval\): \[tests\] 5 more runs approved/);
		await finish(w, r.id);
		const report = fs.readFileSync(path.join(jr.dir, "report.md"), "utf8");
		assert.match(report, /Extra test runs approved: 5/);
		assert.match(report, /None: no sensitive action was approved\./);
	} finally {
		w.end();
	}
});

test("the judge cap stops the job and wakes the lead; [plan] and crash each start a turn", async () => {
	const w = world({ caps: { judge: 3, escalate: 0, replans: 0 } });
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "x\n" }], done: "try" }], judge: [FAIL(), FAIL("- major - [plan] `brief` the Design contradicts a locked decision fix: user\n  Why: x\n  Fix: y"), FAIL()] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = await finish(w, r.id);
		assert.equal(jr.job.state, "stopped", jr.job.endReason);
		assert.match(jr.job.endReason ?? "", /judge cap/);
		assert.ok(w.wakes.some((x) => /plan flaw/.test(x)), "a [plan] finding wakes the lead");
		assert.ok(w.wakes.some((x) => /judge cap/.test(x)));
		assert.ok(fs.existsSync(path.join(jr.dir, "report.md")));
		assert.equal(w.wtCalls.remove.length, 0, "a stopped job keeps its set");
		assert.equal(jr.job.round, 3);
	} finally {
		w.end();
	}
	const c = world();
	try {
		c.write({ worker: [{ crash: true }] });
		const r = await c.engine.dispatch({ brief: brief({ repo: c.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		// a crash is restarted once (-c); the second one pauses the job and wakes the lead
		const jr = c.engine.get(r.id)!;
		await waitFor(() => jr.job.state === "paused", 30_000, "the job to pause after two crashes");
		assert.match(jr.job.paused?.why ?? "", /restarted once already/);
		assert.ok(c.wakes.some((x) => /again after a restart/.test(x)));
		assert.equal(c.calls().filter((x) => x.mode === "rpc").length, 2);
		assert.ok(c.calls().filter((x) => x.mode === "rpc")[1].args.includes("-c"));
		assert.equal(c.wtCalls.remove.length, 0);
	} finally {
		c.end();
	}
});

test("relay_stop aborts the worker, sets stopped and writes report.md", async () => {
	const w = world();
	try {
		w.write({ worker: [{ hang: true }] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => jr.job.state === "working" && jr.ws.alive, 30_000, "the worker to start");
		assert.deepEqual(await w.engine.stop(r.id), { ok: true });
		assert.equal(readJob(jr.dir)?.state, "stopped");
		assert.match(fs.readFileSync(path.join(jr.dir, "report.md"), "utf8"), /stopped/);
		assert.equal(jr.worker?.exited, true);
		assert.ok("error" in (await w.engine.stop(r.id)));
	} finally {
		w.end();
	}
});

test("relay_stop while the judge runs: no push, no merge, state stopped, the report says so", async () => {
	const w = world();
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [{ text: PASS, delayMs: 20_000 }] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge: "yes (ff)" } }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => jr.job.state === "judging" && jr.driving && w.calls().some((c) => c.mode === "json"), 30_000, "the judge to start");
		assert.deepEqual(await w.engine.stop(r.id), { ok: true });
		assert.equal(jr.driving, false);
		const job = readJob(jr.dir)!;
		assert.equal(job.state, "stopped");
		assert.equal(git(w.bare, "log", "--oneline", "main").split("\n").length, 1, "nothing merged");
		assert.equal(git(w.bare, "branch", "--list", `wt/${r.id}`), "", "nothing pushed");
		assert.match(fs.readFileSync(path.join(jr.dir, "report.md"), "utf8"), /stopped/);
		assert.ok(jr.ended);
	} finally {
		w.end();
	}
});

test("a PR-only delivery pushes the branch, keeps the set and never calls W2", async () => {
	const w = world();
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = await finish(w, r.id);
		const job = readJob(jr.dir)!;
		assert.equal(job.state, "done");
		assert.equal(job.repos[0].merged, undefined);
		assert.equal(job.repos[0].remoteBranch, `wt/${r.id}`);
		assert.equal(job.repos[0].remotePushed, git(job.repos[0].worktree, "rev-parse", "HEAD"));
		assert.equal(w.wtCalls.remove.length, 0);
		assert.ok(fs.existsSync(path.join(w.sets, r.id)), "the set is kept");
		assert.match(job.notes.join("\n"), /kept until the PR merges/);
		// main on the remote is untouched
		assert.equal(git(w.bare, "log", "--oneline", "main").split("\n").length, 1);
		assert.ok(git(w.bare, "branch", "--list", `wt/${r.id}`).includes(`wt/${r.id}`));
	} finally {
		w.end();
	}
});

test("dispatch refuses an incomplete brief and a conflicting lead edit keeps the edits", async () => {
	const w = world();
	try {
		const bad = await w.engine.dispatch({ brief: "## Goal\nx\n" });
		assert.ok("error" in bad && /not complete/.test(bad.error));
		// the lead's edit conflicts with a commit already on origin/main
		const other = path.join(path.dirname(w.script), "other");
		git(path.dirname(w.script), "clone", "-q", w.bare, other);
		fs.writeFileSync(path.join(other, "a.txt"), "someone else\n");
		git(other, "commit", "-q", "-am", "other");
		git(other, "push", "-q", "origin", "main");
		fs.writeFileSync(path.join(w.repo, "a.txt"), "lead version\n");
		git(w.repo, "fetch", "-q", "origin");
		w.write({ worker: [{ done: "x" }] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		const jr = await finish(w, r.id);
		assert.equal(jr.job.state, "failed");
		assert.match(jr.job.endReason ?? "", /do not apply.*a\.txt/);
		assert.equal(fs.readFileSync(path.join(w.repo, "a.txt"), "utf8"), "lead version\n", "the lead's edits are untouched");
		assert.equal(w.wtCalls.remove[0]?.force, true, "the new set is removed");
		assert.equal(w.calls().filter((c) => c.mode === "rpc").length, 0, "no worker was started");
	} finally {
		w.end();
	}
});

test("jobs are stored under the cwd repo's git folder", async () => {
	const w = world();
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r);
		if (!("id" in r)) return;
		await finish(w, r.id);
		assert.deepEqual(listJobs(w.jobRoot).map((j) => j.job.id), [r.id]);
		assert.ok(fs.existsSync(path.join(w.jobRoot, r.id, "brief.md")));
	} finally {
		w.end();
	}
});

test("defaultMerge is after-pass: a job with merge n/a merges after PASS; merge no does not merge", async () => {
	const w = world();
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "done" }], judge: [PASS] });
		const a = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge: "n/a" } }) });
		if (!("id" in a)) throw new Error(JSON.stringify(a));
		const jr = await finish(w, a.id);
		assert.equal(jr.job.repos[0].merged, true);
		assert.equal(readJob(jr.dir)?.state, "done");
		assert.equal(readJob(jr.dir)?.repos[0].merged, true);
	} finally {
		w.end();
	}
});

test("merge no in the brief keeps the PR-only behaviour under the default", async () => {
	const w = world();
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "done" }], judge: [PASS] });
		const b = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge: "no" } }) });
		if (!("id" in b)) throw new Error(JSON.stringify(b));
		const jb = await finish(w, b.id);
		assert.notEqual(jb.job.repos[0].merged, true);
	} finally {
		w.end();
	}
});

// ---------------------------------------------------------------------------------------------- local delivery

const isJobDir = (n: string) => /^r[0-9a-z]{6}$/.test(n);
const jobDirs = (w: ReturnType<typeof world>) => (fs.existsSync(w.jobRoot) ? fs.readdirSync(w.jobRoot).filter(isJobDir) : []);
const commitFile = (dir: string, file: string, content: string, msg: string) => {
	fs.writeFileSync(path.join(dir, file), content);
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", msg);
};

test("local delivery: the set starts at the lead's local branch head; after PASS one squashed commit is fast-forwarded onto it, origin is untouched, the set is removed (forced only after the check) and the job branch deleted", async () => {
	const w = world({ delivery: { mode: "local" } });
	try {
		// a local commit origin does not have: the job starts on top of it
		commitFile(w.repo, "local.txt", "l\n", "local only");
		const head = git(w.repo, "rev-parse", "main");
		const origin = git(w.bare, "rev-parse", "main");
		let id = "";
		const removes: { force?: boolean; onBranch: boolean }[] = [];
		const remove = w.wt.remove;
		w.wt.remove = async (req) => {
			const sha = readJob(path.join(w.jobRoot, id))?.repos[0]?.deliveredSha;
			const onBranch = !!sha && git(w.repo, "branch", "--contains", sha).includes("main");
			removes.push({ force: req.force, onBranch });
			return remove(req);
		};
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge: "no" } }) });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		id = r.id;
		const jr = await finish(w, r.id);
		const job = readJob(jr.dir)!;
		assert.equal(job.state, "done", job.endReason);
		const repo = job.repos[0];
		assert.equal(w.wtCalls.create[0].bases[w.repo], head, "the base is the local head, not origin/main");
		assert.equal(repo.delivery, "local");
		assert.deepEqual(repo.deliverTo, { folder: w.repo, branch: "main" });
		assert.equal(git(w.repo, "rev-parse", "main"), repo.deliveredSha);
		assert.equal(git(w.repo, "rev-parse", "main~1"), head, "one squashed commit");
		assert.equal(git(w.repo, "log", "-1", "--format=%s|%b", "main"), `${job.title}|relay job ${r.id}`);
		assert.equal(fs.readFileSync(path.join(w.repo, "greeting.txt"), "utf8"), "hello\n");
		assert.equal(repo.merged, true);
		assert.equal(git(w.bare, "rev-parse", "main"), origin, "nothing pushed to origin");
		assert.equal(git(w.bare, "branch", "--list", `wt/${r.id}`), "");
		assert.deepEqual(removes, [{ force: true, onBranch: true }], "force only after the check passed");
		assert.equal(git(w.repo, "branch", "--list", `wt/${r.id}`), "", "the job branch is deleted");
		assert.match(fs.readFileSync(path.join(jr.dir, "report.md"), "utf8"), /delivered to .+ \(main\), commit [0-9a-f]{10}/);
		assert.ok(w.wakes.some((x) => /1\/1 repo\(s\) delivered locally/.test(x)), w.wakes.join(" | "));
		assert.ok(!job.notes.some((n) => /branches kept/.test(n)), job.notes.join("\n"));
	} finally {
		w.end();
	}
});

test("local dispatch refuses a branch mismatch, a detached HEAD and foreign uncommitted changes before anything is created; the lead's own edits and allowDirty let it through", async () => {
	const w = world({ delivery: { mode: "local" } });
	try {
		w.write({ worker: [{ hang: true }] });
		const text = brief({ repo: w.repo });
		git(w.repo, "checkout", "-q", "-b", "feature");
		let r = await w.engine.dispatch({ brief: text });
		assert.ok("error" in r && /names branch main, but .+ has feature checked out/.test(r.error), JSON.stringify(r));
		git(w.repo, "checkout", "-q", "--detach");
		r = await w.engine.dispatch({ brief: text });
		assert.ok("error" in r && /detached HEAD/.test(r.error), JSON.stringify(r));
		git(w.repo, "checkout", "-q", "main");
		fs.writeFileSync(path.join(w.repo, "a.txt"), "user change\n");
		fs.writeFileSync(path.join(w.repo, "notes.txt"), "n\n");
		r = await w.engine.dispatch({ brief: text });
		assert.ok("error" in r, JSON.stringify(r));
		if (!("error" in r)) return;
		assert.match(r.error, /uncommitted changes the lead did not make; they would move into the job; tell the user before dispatching/);
		assert.match(r.error, /a\.txt/);
		assert.match(r.error, /notes\.txt/);
		// the lead edited a.txt itself: only notes.txt is foreign
		r = await w.engine.dispatch({ brief: text, leadEdited: [path.join(w.repo, "a.txt")] });
		assert.ok("error" in r && /notes\.txt/.test(r.error) && !/a\.txt/.test(r.error), JSON.stringify(r));
		assert.deepEqual(jobDirs(w), [], "nothing was created");
		assert.equal(w.wtCalls.create.length, 0);
		// the user agreed: every uncommitted change moves into the job, as before
		r = await w.engine.dispatch({ brief: text, allowDirty: true });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => jr.job.state === "working", 30_000, "the worker");
		assert.equal(git(w.repo, "status", "--porcelain"), "", "the lead's folder is clean");
		assert.equal(fs.readFileSync(path.join(jr.job.repos[0].worktree, "notes.txt"), "utf8"), "n\n");
		await w.engine.stop(r.id);
	} finally {
		w.end();
	}
});

test("local delivery waits on conflicting uncommitted changes in the lead's folder, wakes the lead once, and retryWaiting delivers once the folder is clean", async () => {
	const w = world({ delivery: { mode: "local" } });
	try {
		w.write({ worker: [{ write: [{ file: "a.txt", content: "job\n" }], done: "ok" }], judge: [{ text: PASS, delayMs: 1500 }] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => jr.job.state === "working", 30_000, "the worker");
		// the user changes a.txt after the dispatch (the snapshot is taken)
		fs.writeFileSync(path.join(w.repo, "a.txt"), "user dirty\n");
		const waitWake = /relay job r[0-9a-z]{6} is waiting: your folder has conflicting uncommitted changes: a\.txt/;
		await waitFor(() => w.wakes.some((x) => waitWake.test(x)), 60_000, "the waiting wake");
		await waitFor(() => !jr.driving, 10_000, "the deliver step to park");
		assert.equal(jr.job.state, "delivering");
		assert.equal(jr.ended, false);
		assert.equal(fs.readFileSync(path.join(w.repo, "a.txt"), "utf8"), "user dirty\n", "untouched");
		assert.deepEqual(await w.engine.retryWaiting(), [r.id]);
		assert.equal(jr.job.state, "delivering", "still dirty: still waiting");
		assert.equal(w.wakes.filter((x) => waitWake.test(x)).length, 1, "one wake per note");
		git(w.repo, "checkout", "--", "a.txt");
		await w.engine.retryWaiting();
		await finish(w, r.id);
		assert.equal(readJob(jr.dir)?.state, "done");
		assert.equal(fs.readFileSync(path.join(w.repo, "a.txt"), "utf8"), "job\n");
		assert.equal(readJob(jr.dir)?.waiting, undefined);
	} finally {
		w.end();
	}
});

test("local restack: a dependent stacked on a local predecessor's job branch waits until the predecessor's commit is on the lead's branch, then is rebased --onto it and delivered", async () => {
	const w = world({ delivery: { mode: "local" } });
	try {
		// the predecessor: a local job that passed and is delivering (another lead's); its job branch holds one commit
		const pid = "rpred01";
		const tmpWt = path.join(w.sets, "pred");
		git(w.repo, "worktree", "add", "-q", "-b", `wt/${pid}`, tmpWt, "main");
		commitFile(tmpWt, "pred.txt", "p\n", "pred work");
		git(w.repo, "worktree", "remove", "--force", tmpWt);
		const predHead = git(w.repo, "rev-parse", `wt/${pid}`);
		const pred = emptyJob(pid, "pred", pid, "normal", { wallMs: 1e9, tokens: 1e9 });
		pred.state = "delivering";
		pred.repos = [{ key: w.repo, main: w.repo, worktree: tmpWt, target: "main", base: git(w.repo, "rev-parse", "main"), branch: `wt/${pid}`, delivery: "local", deliverTo: { folder: w.repo, branch: "main" } }];
		writeJob(path.join(w.jobRoot, pid), pred);

		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo, extra: `\n## Depends on\n${pid}\n` }) });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		const jr = w.engine.get(r.id)!;
		await waitFor(() => w.notices.some((n) => n.includes(`${r.id} is waiting: stacked on job ${pid}`)), 60_000, "the stacked wait");
		await waitFor(() => !jr.driving, 10_000, "the deliver step to park");
		assert.equal(w.wtCalls.create[0].bases[w.repo], predHead, "starts at the predecessor's local job branch head");
		assert.equal(jr.job.repos[0].stackedOn?.head, predHead);
		assert.equal(jr.job.state, "delivering");
		assert.ok(!w.wakes.some((x) => /is waiting/.test(x)), "a stacked wait is a notice, not a wake");

		// the predecessor is delivered: the lead's branch moved on, then took the predecessor's squashed commit
		commitFile(w.repo, "other.txt", "o\n", "lead work");
		git(w.repo, "cherry-pick", predHead);
		const squashed = git(w.repo, "rev-parse", "main");
		assert.notEqual(squashed, predHead);
		pred.state = "done";
		pred.repos[0].merged = true;
		pred.repos[0].deliveredSha = squashed;
		writeJob(path.join(w.jobRoot, pid), pred);

		await w.engine.retryWaiting();
		await finish(w, r.id);
		const job = readJob(jr.dir)!;
		assert.equal(job.state, "done", job.endReason);
		assert.equal(job.repos[0].stackedOn, undefined, "stackedOn is dropped");
		assert.equal(git(w.repo, "rev-parse", "main"), job.repos[0].deliveredSha);
		assert.equal(git(w.repo, "rev-parse", "main~1"), squashed, "one commit on top of the predecessor's");
		assert.equal(git(w.repo, "show", "main:greeting.txt"), "hello");
		assert.equal(git(w.repo, "show", "main:pred.txt"), "p");
		assert.equal(git(w.repo, "show", "main:other.txt"), "o");
		assert.equal(git(w.repo, "diff", "--name-only", "main~1", "main"), "greeting.txt", "the predecessor's commit is not replayed");
	} finally {
		w.end();
	}
});

test("remote delivery is chosen by Authority merge: yes (main) and by the repo's delivery remote; other merge text stays local", async () => {
	for (const [name, merge, perRepo] of [
		["authority", "yes (main)", false],
		["per-repo", "n/a", true],
		["other text", "yes (fast-forward to main)", false],
	] as const) {
		const w = world({ delivery: { mode: "local" } });
		try {
			if (perRepo) w.cfg.repos[w.repo] = { delivery: "remote" };
			const before = git(w.repo, "rev-parse", "main");
			const origin = git(w.bare, "rev-parse", "main");
			w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }], judge: [PASS] });
			const r = await w.engine.dispatch({ brief: brief({ repo: w.repo, authority: { merge } }) });
			assert.ok("id" in r, JSON.stringify(r));
			if (!("id" in r)) return;
			const jr = await finish(w, r.id);
			const repo = readJob(jr.dir)!.repos[0];
			assert.equal(repo.merged, true, name);
			if (name === "other text") {
				assert.equal(repo.delivery, "local", name);
				assert.equal(git(w.bare, "rev-parse", "main"), origin, `${name}: nothing pushed`);
				assert.equal(git(w.repo, "rev-parse", "main"), repo.deliveredSha, `${name}: delivered to the lead's branch`);
			} else {
				assert.equal(repo.delivery, "remote", name);
				assert.equal(repo.deliverTo, undefined, name);
				assert.equal(git(w.bare, "show", "main:greeting.txt"), "hello", `${name}: merged on origin`);
				assert.equal(git(w.repo, "rev-parse", "main"), before, `${name}: the lead's branch is not touched`);
			}
		} finally {
			w.end();
		}
	}
});

test("a follow-up on a locally delivered job does not show as delivered before its own delivery", async () => {
	const w = world({ delivery: { mode: "local" } });
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }, { hang: true }], judge: [PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		await finish(w, r.id);
		const old = w.engine.get(r.id)!.job.repos[0].deliveredSha;
		assert.ok(old);
		const f = await w.engine.followup(r.id, "add more.txt");
		assert.ok("ok" in f, JSON.stringify(f));
		await waitFor(() => w.engine.get(r.id)!.job.set === `${r.id}-f1` && w.engine.get(r.id)!.job.state === "working", 60_000, "the follow-up's set");
		const jr = w.engine.get(r.id)!;
		assert.equal(jr.job.repos[0].deliveredSha, undefined);
		assert.equal(jr.job.repos[0].merged, undefined);
		assert.equal(git(w.repo, "rev-parse", "main"), old, "the old delivery stays on the lead's branch");
		assert.deepEqual(await w.engine.stop(r.id), { ok: true });
	} finally {
		w.end();
	}
});

test("a follow-up on a locally delivered job starts at the current head of the lead's branch and is delivered locally again", async () => {
	const w = world({ delivery: { mode: "local" } });
	try {
		w.write({ worker: [{ write: [{ file: "greeting.txt", content: "hello\n" }], done: "ok" }, { write: [{ file: "more.txt", content: "more\n" }], done: "more" }], judge: [PASS, PASS] });
		const r = await w.engine.dispatch({ brief: brief({ repo: w.repo }) });
		assert.ok("id" in r, JSON.stringify(r));
		if (!("id" in r)) return;
		await finish(w, r.id);
		// the lead works on after the delivery
		commitFile(w.repo, "lead2.txt", "l\n", "lead after");
		const head2 = git(w.repo, "rev-parse", "main");
		const f = await w.engine.followup(r.id, "add more.txt");
		assert.ok("ok" in f, JSON.stringify(f));
		const jr = await finish(w, r.id);
		const job = readJob(jr.dir)!;
		assert.equal(job.state, "done", job.endReason);
		const create = w.wtCalls.create.find((c) => c.name === `${r.id}-f1`);
		assert.equal(create?.bases[w.repo], head2, "the new set starts at the lead's branch head, not origin/main");
		assert.deepEqual(job.repos[0].deliverTo, { folder: w.repo, branch: "main" });
		assert.equal(job.repos[0].delivery, "local");
		assert.equal(git(w.repo, "rev-parse", "main~1"), head2);
		assert.equal(git(w.repo, "rev-parse", "main"), job.repos[0].deliveredSha);
		assert.equal(git(w.repo, "show", "main:more.txt"), "more");
		assert.equal(git(w.repo, "branch", "--list", `wt/${r.id}-f1`), "", "the follow-up's job branch is deleted too");
	} finally {
		w.end();
	}
});
