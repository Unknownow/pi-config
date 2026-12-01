// node --experimental-strip-types --import ../agents/test-hooks.ts --test deliver.test.ts
// Delivery (D14) on temp repos with bare remotes: rebase, accept, push rule, merge.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { defaultShell } from "./engine.ts";
import { emptyJob, type Job } from "./job.ts";
import { gateCheck } from "../shared/git/merge-gate.ts";
import { parseConfig } from "./config.ts";
import { run } from "./sh.ts";
import { jobDiffParts } from "./steps/loop.ts";
import { deliverStep, mergeAllowed, pushJobBranch, verifyCommands } from "./steps/deliver.ts";
import { removeDeliveredSet } from "./delivery.ts";
import { reportStep } from "./steps/report.ts";
import type { StepCtx } from "./types.ts";
import { git, makeRepo, tmpDir, cleanup } from "./test/helpers.ts";
import { brief } from "./test/env.ts";

const fwd = (p: string) => p.split("\\").join("/");

const stopped = { value: false };

interface Scenario {
	job: Job;
	ctx: StepCtx;
	prompts: string[];
	wakes: string[];
	logs: string[];
	locks: string[];
	repos: { main: string; bare: string; wt: string }[];
	push(i: number, file: string, content: string): void;
	commit(i: number, file: string, content: string): void;
	clean(): void;
}

/** Repos "R0", "R1", ... each with a bare origin and a job worktree on wt/r1 that already holds one worker commit (`greeting.txt`). */
function scenario(n: number, briefOver: Parameters<typeof brief>[0] = {}, cfgRaw: object = {}): Scenario {
	const sets = tmpDir("relay-sets-");
	const repos: Scenario["repos"] = [];
	const job = emptyJob("r1", "t", "r1", "normal", { wallMs: 1e9, tokens: 1e9 });
	for (let i = 0; i < n; i++) {
		const { dir, bare } = makeRepo({ "a.txt": "a\n", "b.txt": "b\n" }, true);
		const wt = path.join(sets, `w${i}`);
		git(dir, "worktree", "add", "-q", "-b", "wt/r1", wt, "origin/main");
		git(wt, "config", "core.autocrlf", "false");
		fs.writeFileSync(path.join(wt, "greeting.txt"), "hello\n");
		git(wt, "add", "-A");
		git(wt, "commit", "-q", "-m", "work");
		repos.push({ main: fwd(dir), bare: bare!, wt: fwd(wt) });
		job.repos.push({ key: `R${i}`, main: fwd(dir), worktree: fwd(wt), target: "main", base: git(dir, "rev-parse", "origin/main"), branch: "wt/r1", judgedTree: git(wt, "rev-parse", "HEAD^{tree}") });
	}
	job.state = "delivering";
	const text = brief({ repo: "R0", ...briefOver }).replace(/## Targets\n.*\n/, `## Targets\n${repos.map((_, i) => `- R${i}: main`).join("\n")}\n`);
	const prompts: string[] = [];
	const wakes: string[] = [];
	const logs: string[] = [];
	const locks: string[] = [];
	const cfg = parseConfig(cfgRaw).config;
	const ctx: StepCtx = {
		dir: sets,
		cfg,
		run,
		shell: defaultShell,
		brief: () => text,
		save() {},
		log: (k, t) => logs.push(`${k}: ${t}`),
		notify() {},
		wake: (t) => wakes.push(t),
		isOwner: () => true,
		stopped: () => stopped.value,
		signal: new AbortController().signal,
		lock: async (resource, signal) => {
			if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
			locks.push(`acquire ${resource}`);
			return { file: "", token: "", lost: false, signal, release: () => void locks.push(`release ${resource}`) };
		},
		wt: { create: async () => ({ error: "x" }), remove: async () => ({ error: "x" }) },
		worker: { alive: true, settled: true, exited: false, nudges: 0, openAsks: [] },
		startWorker: async () => {},
		prompt: async (t) => void prompts.push(t),
		stopWorker: async () => {},
		review: async () => ({ ok: false, text: "", turns: 0, usage: {} as any, toolCalls: [] }),
		now: () => 0,
		relayDir: "",
		leadCwd: repos[0].main,
		folders: () => [],
	};
	const other = (i: number) => {
		const d = path.join(sets, `other${i}`);
		if (!fs.existsSync(d)) git(sets, "clone", "-q", repos[i].bare, d);
		else git(d, "pull", "-q", "--rebase", "origin", "main");
		return d;
	};
	return {
		job,
		ctx,
		prompts,
		wakes,
		logs,
		locks,
		repos,
		push(i, file, content) {
			const d = other(i);
			fs.writeFileSync(path.join(d, file), content);
			git(d, "add", "-A");
			git(d, "commit", "-q", "-m", `upstream ${file}`);
			git(d, "push", "-q", "origin", "main");
		},
		commit(i, file, content) {
			fs.writeFileSync(path.join(repos[i].wt, file), content);
			git(repos[i].wt, "add", "-A");
			git(repos[i].wt, "commit", "-q", "-m", `more ${file}`);
			job.repos[i].judgedTree = git(repos[i].wt, "rev-parse", "HEAD^{tree}");
		},
		clean: () => cleanup(sets, ...repos.flatMap((r) => [r.main, r.bare])),
	};
}

const MERGE = { authority: { merge: "yes (fast-forward to main)" } };

test("verifyCommands and mergeAllowed", () => {
	assert.deepEqual(verifyCommands("- npm test\n- `R1: dotnet test`\n```\nnode build.js\n```", ["R0", "R1"]), [{ cmd: "npm test" }, { repo: "R1", cmd: "dotnet test" }, { cmd: "node build.js" }]);
	assert.equal(mergeAllowed({ value: "yes", specifics: "x" }, false, "pr-only"), true);
	assert.equal(mergeAllowed({ value: "no" }, false, "after-pass"), false);
	assert.equal(mergeAllowed({ value: "n/a" }, false, "after-pass"), true);
	assert.equal(mergeAllowed(undefined, false, "pr-only"), false);
	assert.equal(mergeAllowed({ value: "no" }, true, "pr-only"), true);
});

test("a clean rebase with no overlap and passing Verify is passedViaRebase; without GitHub the merge is a push to the target", async () => {
	const s = scenario(1, MERGE);
	try {
		s.push(0, "b.txt", "upstream change\n");
		const before = s.job.repos[0].judgedTree;
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		const r = s.job.repos[0];
		assert.equal(r.passedViaRebase?.from, before);
		assert.notEqual(r.acceptedTree, before);
		assert.equal(r.merged, true);
		assert.equal(git(s.repos[0].bare, "show", "main:greeting.txt"), "hello");
		assert.equal(git(s.repos[0].bare, "show", "main:b.txt"), "upstream change");
	} finally {
		s.clean();
	}
});

test("nothing new upstream: the judged tree is the accepted tree", async () => {
	const s = scenario(1, MERGE);
	try {
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		assert.equal(s.job.repos[0].acceptedTree, s.job.repos[0].judgedTree);
		assert.equal(s.job.repos[0].passedViaRebase, undefined);
	} finally {
		s.clean();
	}
});

test("an overlap, a conflict and a failed Verify each give a fix round, and nothing is pushed", async () => {
	for (const [name, setup, verify, expect] of [
		["overlap", (s: Scenario) => s.push(0, "greeting.txt", "hello\n"), undefined, /changed files you also changed \(greeting\.txt\)/],
		["conflict", (s: Scenario) => s.push(0, "greeting.txt", "different\n"), undefined, /conflicts in greeting\.txt/],
		["verify", (s: Scenario) => s.push(0, "b.txt", "x\n"), 'node -e "process.exit(3)"', /Verify failed in R0.*exited 3/s],
	] as const) {
		const s = scenario(1, { ...MERGE, ...(verify ? { verify } : {}) }, { verifyAfterRebase: true });
		try {
			setup(s);
			assert.equal(await deliverStep.run(s.job, s.ctx), "work", name);
			assert.match(s.prompts.join("\n"), expect, name);
			assert.equal(s.job.state, "working");
			assert.equal(s.job.round, 1);
			assert.equal(s.job.repos[0].merged, undefined);
			assert.equal(git(s.repos[0].bare, "branch", "--list", "wt/r1"), "", `${name}: nothing pushed`);
			// a conflict leaves no rebase in progress
			assert.equal(git(s.repos[0].wt, "status", "--porcelain"), "");
		} finally {
			s.clean();
		}
	}
});

test("a branch that changed after the judge is not accepted even when upstream did not move", async () => {
	const s = scenario(1, MERGE);
	try {
		s.job.repos[0].judgedTree = "not-the-head-tree";
		assert.equal(await deliverStep.run(s.job, s.ctx), "work");
		assert.match(s.prompts.join("\n"), /changed after the judge reviewed it/);
		assert.equal(s.job.repos[0].acceptedTree, undefined);
		assert.equal(s.job.repos[0].merged, undefined);
		assert.equal(git(s.repos[0].bare, "branch", "--list", "wt/r1"), "");
	} finally {
		s.clean();
	}
});

test("a stop while delivery runs means no push and no merge", async () => {
	const s = scenario(1, MERGE);
	try {
		stopped.value = true;
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		assert.equal(git(s.repos[0].bare, "branch", "--list", "wt/r1"), "");
		assert.equal(s.job.repos[0].merged, undefined);
		assert.equal(git(s.repos[0].bare, "log", "--oneline", "main").split("\n").length, 1);
	} finally {
		stopped.value = false;
		s.clean();
	}
});

test("the Verify run after a rebase takes the tests lock once and releases it, also when a command fails", async () => {
	for (const cmd of ['node -e "process.exit(0)"', 'node -e "process.exit(2)"']) {
		const s = scenario(1, { ...MERGE, verify: cmd }, { verifyAfterRebase: true });
		try {
			s.push(0, "b.txt", "up\n");
			await deliverStep.run(s.job, s.ctx);
			assert.deepEqual(s.locks, ["acquire tests", "release tests"], cmd);
		} finally {
			s.clean();
		}
	}
});

test("a stop while the tests lock is awaited: no push, no merge, no release, no delivery note", async () => {
	const s = scenario(1, { ...MERGE, verify: 'node -e "process.exit(0)"' }, { verifyAfterRebase: true });
	const aborted = new AbortController();
	aborted.abort();
	s.ctx.signal = aborted.signal;
	try {
		s.push(0, "b.txt", "up\n");
		stopped.value = true;
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		assert.deepEqual(s.locks, []);
		assert.ok(!s.job.notes.some((n) => n.startsWith("delivery stopped:")), s.job.notes.join("\n"));
		assert.equal(git(s.repos[0].bare, "branch", "--list", "wt/r1"), "");
		assert.equal(s.job.repos[0].merged, undefined);
	} finally {
		stopped.value = false;
		s.clean();
	}
});

test("a rejected first push is reported as a plain push failure, not as a lease failure", async () => {
	const s = scenario(1, MERGE);
	try {
		fs.mkdirSync(path.join(s.repos[0].bare, "hooks"), { recursive: true });
		fs.writeFileSync(path.join(s.repos[0].bare, "hooks", "pre-receive"), "#!/bin/sh\necho 'branch protection says no' >&2\nexit 1\n", { mode: 0o755 });
		const res = await pushJobBranch(s.ctx, s.job.repos[0], ["main"]);
		assert.ok(!res.ok && /git push failed/.test(res.error) && !/lease/.test(res.error), JSON.stringify(res));
	} finally {
		s.clean();
	}
});

test("the gate refuses a tree that was not accepted", async () => {
	const s = scenario(1, MERGE);
	try {
		const sha = git(s.repos[0].wt, "rev-parse", "HEAD");
		const g = await gateCheck(run, "protected-push", s.repos[0].wt, sha, { passedTrees: ["0000"], noMerge: false });
		assert.match(g.problem ?? "", /not judged/);
		const tree = git(s.repos[0].wt, "rev-parse", "HEAD^{tree}");
		assert.equal((await gateCheck(run, "protected-push", s.repos[0].wt, sha, { passedTrees: [tree], noMerge: false })).problem, null);
	} finally {
		s.clean();
	}
});

test("two repos: a failed Verify in B means no merge and no push anywhere; both accepted merge in Targets order", async () => {
	const s = scenario(2, { ...MERGE, verify: 'R1: node -e "process.exit(1)"' }, { verifyAfterRebase: true });
	try {
		s.push(1, "b.txt", "up\n");
		assert.equal(await deliverStep.run(s.job, s.ctx), "work");
		assert.match(s.prompts.join("\n"), /Verify failed in R1/);
		for (const r of s.repos) assert.equal(git(r.bare, "branch", "--list", "wt/r1"), "");
		assert.ok(s.job.repos.every((r) => !r.merged));
	} finally {
		s.clean();
	}
	const t = scenario(2, MERGE);
	try {
		t.push(0, "b.txt", "u0\n");
		t.push(1, "b.txt", "u1\n");
		assert.equal(await deliverStep.run(t.job, t.ctx), "report");
		assert.deepEqual(t.logs.filter((l) => l.startsWith("merged")), ["merged: R0 -> main", "merged: R1 -> main"]);
		for (const r of t.repos) assert.equal(git(r.bare, "show", "main:greeting.txt"), "hello");
	} finally {
		t.clean();
	}
});

test("two repos: R1's target moves after R0 merged: the retry skips R0 and delivers R1 with no fix round", async () => {
	const s = scenario(2, MERGE);
	try {
		const orig = s.ctx.run;
		let fired = false;
		let fetches = 0;
		s.ctx.run = async (c, a, d, o) => {
			// R1's second fetch is the one before its fast-forward check (after R0 merged): move its origin/main just before it, once
			if (!fired && c === "git" && a[0] === "fetch" && d === s.repos[1].wt && ++fetches === 2) {
				fired = true;
				s.push(1, "b.txt", "late" + String.fromCharCode(10));
			}
			return orig(c, a, d, o);
		};
		assert.equal(await deliverStep.run(s.job, s.ctx), "report", s.wakes.join(" | "));
		assert.equal(fired, true);
		assert.equal(s.job.round, 0);
		assert.deepEqual(s.prompts, []);
		assert.ok(s.job.repos.every((r) => r.merged));
		assert.deepEqual(s.logs.filter((l) => l.startsWith("merged")), ["merged: R0 -> main", "merged: R1 -> main"]);
		for (const r of s.repos) assert.equal(git(r.bare, "show", "main:greeting.txt"), "hello");
		assert.equal(git(s.repos[1].bare, "show", "main:b.txt"), "late");
	} finally {
		s.clean();
	}
});

test("two repos both rebased, then R0's target moves before its merge: R1 stays accepted, no fix round", async () => {
	const s = scenario(2, MERGE);
	try {
		s.push(0, "b.txt", "u0" + String.fromCharCode(10));
		s.push(1, "b.txt", "u1" + String.fromCharCode(10));
		const orig = s.ctx.run;
		let fired = false;
		let fetches = 0;
		s.ctx.run = async (c, a, d, o) => {
			// R0's second fetch is the one before its fast-forward check: move its origin/main just before it, once
			if (!fired && c === "git" && a[0] === "fetch" && d === s.repos[0].wt && ++fetches === 2) {
				fired = true;
				s.push(0, "a.txt", "late" + String.fromCharCode(10));
			}
			return orig(c, a, d, o);
		};
		assert.equal(await deliverStep.run(s.job, s.ctx), "report", s.wakes.join(" | "));
		assert.equal(fired, true);
		assert.equal(s.job.round, 0);
		assert.deepEqual(s.prompts, []);
		assert.ok(s.job.repos.every((r) => r.merged && r.passedViaRebase));
		for (const r of s.repos) assert.equal(git(r.bare, "show", "main:greeting.txt"), "hello");
		assert.equal(git(s.repos[0].bare, "show", "main:a.txt"), "late");
	} finally {
		s.clean();
	}
});

test("pushes: the first creates the branch, a later delivery rebases and pushes with force-with-lease, someone else's push makes the lease fail", async () => {
	const s = scenario(1, { authority: { merge: "no" } });
	try {
		const r = s.job.repos[0];
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		const first = git(s.repos[0].wt, "rev-parse", "HEAD");
		assert.equal(r.remotePushed, first);
		assert.equal(r.remoteBranch, "wt/r1");
		assert.equal(git(s.repos[0].bare, "rev-parse", "wt/r1"), first);
		assert.equal(r.merged, undefined, "pr-only: no merge");

		// origin/main moves; the job delivers again: rebase, then a lease push
		s.push(0, "b.txt", "moved\n");
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		const second = git(s.repos[0].wt, "rev-parse", "HEAD");
		assert.notEqual(second, first);
		assert.equal(r.remotePushed, second);
		assert.equal(git(s.repos[0].bare, "rev-parse", "wt/r1"), second);

		// someone else pushes to the job branch; origin/main moves again
		const other = path.join(s.ctx.dir, "intruder");
		git(s.ctx.dir, "clone", "-q", "-b", "wt/r1", s.repos[0].bare, other);
		fs.writeFileSync(path.join(other, "intruder.txt"), "x\n");
		git(other, "add", "-A");
		git(other, "commit", "-q", "-m", "intruder");
		git(other, "push", "-q", "origin", "wt/r1");
		const theirs = git(s.repos[0].bare, "rev-parse", "wt/r1");
		s.push(0, "a.txt", "moved again\n");
		assert.equal(await deliverStep.run(s.job, s.ctx), "wait");
		assert.match(s.wakes.join("\n"), /lease failed/);
		assert.equal(git(s.repos[0].bare, "rev-parse", "wt/r1"), theirs, "never overwritten");
		assert.equal(r.remotePushed, second, "remotePushed still names relay's own last push");
		assert.equal(s.job.state, "delivering");
	} finally {
		s.clean();
	}
});

test("retrying delivery after it stopped past a rebase does not start a fix round", async () => {
	const s = scenario(1, { authority: { merge: "no" } });
	try {
		const r = s.job.repos[0];
		s.push(0, "b.txt", "moved\n");
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		assert.ok(r.passedViaRebase);
		const pushed = r.remotePushed!;
		// someone else adds a commit to the job branch, and the lease fails on the next delivery (after origin/main moves)
		const other = path.join(s.ctx.dir, "intruder");
		git(s.ctx.dir, "clone", "-q", "-b", "wt/r1", s.repos[0].bare, other);
		fs.writeFileSync(path.join(other, "x.txt"), "x\n");
		git(other, "add", "-A");
		git(other, "commit", "-q", "-m", "intruder");
		git(other, "push", "-q", "origin", "wt/r1");
		// a retry with nothing moved: the lease fails again (the branch is not what relay pushed), and delivery waits
		assert.equal(await deliverStep.run(s.job, s.ctx), "wait");
		assert.equal(s.job.round, 0);
		// the branch is put back to what relay pushed; the retry delivers, with no fix round and no prompt
		git(s.repos[0].bare, "update-ref", "refs/heads/wt/r1", pushed);
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		assert.equal(s.job.round, 0);
		assert.deepEqual(s.prompts, []);
	} finally {
		s.clean();
	}
});

test("the first push refuses a branch that already exists on origin, and never the target or a protected branch", async () => {
	const s = scenario(1, MERGE);
	try {
		git(s.repos[0].wt, "push", "-q", "origin", "HEAD:wt/r1");
		const r = s.job.repos[0];
		const res = await pushJobBranch(s.ctx, r, ["main"]);
		assert.ok(!res.ok && /already exists/.test(res.error));
		r.remoteBranch = "main";
		const t = await pushJobBranch(s.ctx, r, ["main"]);
		assert.ok(!t.ok && /protected branch or the target/.test(t.error));
	} finally {
		s.clean();
	}
});

/** Runs real git, except: origin reads as a GitHub URL and `gh` is answered by `gh(args)`. Every gh call is recorded. */
function githubOrigin(s: Scenario, gh: (args: string[]) => { code: number; stdout?: string; stderr?: string }): string[][] {
	const calls: string[][] = [];
	const real = s.ctx.run;
	s.ctx.run = async (cmd, args, cwd, opts) => {
		if (cmd === "git" && args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return { code: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
		if (cmd === "gh") {
			calls.push(args);
			const r = gh(args);
			return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
		}
		return real(cmd, args, cwd, opts);
	};
	return calls;
}

test("GitHub origin: gh repo view <slug> (no -R), the PR is opened and squash-merged, nothing is pushed to the target", async () => {
	const s = scenario(1, MERGE);
	try {
		const mainBefore = git(s.repos[0].bare, "rev-parse", "main");
		const head = () => git(s.repos[0].wt, "rev-parse", "HEAD");
		const calls = githubOrigin(s, (a) => {
			if (a[0] === "repo") return a.includes("-R") ? { code: 1, stderr: "unknown shorthand flag: 'R' in -R" } : { code: 0, stdout: '{"name":"widget"}' };
			if (a[0] === "pr" && a[1] === "view" && a.includes("headRefOid,state")) return { code: 0, stdout: JSON.stringify({ headRefOid: head(), state: "OPEN" }) };
			if (a[0] === "pr" && a[1] === "view") return { code: 1, stderr: "no pull requests found" };
			if (a[0] === "pr" && a[1] === "create") return { code: 0, stdout: "https://github.com/acme/widget/pull/7\n" };
			if (a[0] === "pr" && a[1] === "merge") return { code: 0 };
			return { code: 1, stderr: `unexpected gh ${a.join(" ")}` };
		});
		assert.equal(await deliverStep.run(s.job, s.ctx), "report");
		assert.deepEqual(calls[0], ["repo", "view", "acme/widget", "--json", "name"]);
		assert.ok(calls.some((a) => a[0] === "pr" && a[1] === "create"));
		assert.ok(calls.some((a) => a[0] === "pr" && a[1] === "merge" && a.includes("--squash")));
		assert.equal(s.job.repos[0].pr, "https://github.com/acme/widget/pull/7");
		assert.equal(s.job.repos[0].merged, true);
		assert.equal(git(s.repos[0].bare, "rev-parse", "main"), mainBefore, "no direct push to main");
	} finally {
		s.clean();
	}
});

test("GitHub origin but gh repo view fails: delivery stops with an error and pushes nothing", async () => {
	const s = scenario(1, MERGE);
	try {
		const mainBefore = git(s.repos[0].bare, "rev-parse", "main");
		const calls = githubOrigin(s, () => ({ code: 1, stderr: "HTTP 401: Bad credentials" }));
		assert.equal(await deliverStep.run(s.job, s.ctx), "wait");
		assert.match(s.job.notes.at(-1) ?? "", /delivery stopped: could not reach GitHub for R0 \(gh repo view failed: HTTP 401: Bad credentials\); relay_deliver retries/);
		assert.equal(s.job.repos[0].merged, undefined);
		assert.equal(s.job.repos[0].remoteBranch, undefined, "the job branch was not pushed either");
		assert.equal(git(s.repos[0].bare, "rev-parse", "main"), mainBefore);
		assert.ok(calls.every((a) => a[0] === "repo"));
		assert.ok(s.logs.some((l) => /gh repo view acme\/widget failed: HTTP 401/.test(l)), s.logs.join("\n"));
	} finally {
		s.clean();
	}
});

test("GitHub origin, PR could not be opened: no fallback push to the target", async () => {
	const s = scenario(1, MERGE);
	try {
		const mainBefore = git(s.repos[0].bare, "rev-parse", "main");
		githubOrigin(s, (a) => (a[0] === "repo" ? { code: 0, stdout: "{}" } : { code: 1, stderr: "nope" }));
		assert.equal(await deliverStep.run(s.job, s.ctx), "wait");
		assert.match(s.job.notes.at(-1) ?? "", /no pull request in R0/);
		assert.equal(s.job.repos[0].merged, undefined);
		assert.equal(git(s.repos[0].bare, "rev-parse", "main"), mainBefore);
	} finally {
		s.clean();
	}
});

test("a follow-up that merged or rebased onto a moved target: the diff and the Files names hold only its own edits", async () => {
	for (const how of ["merge", "rebase"]) {
		const s = scenario(1);
		try {
			const r = s.job.repos[0];
			r.followBase = git(r.worktree, "rev-parse", "HEAD");
			s.push(0, "up.txt", "u\n");
			s.push(0, "a.txt", "a2\n");
			git(r.worktree, "fetch", "-q", "origin");
			if (how === "merge") git(r.worktree, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-edit", "origin/main");
			else git(r.worktree, "-c", "user.name=t", "-c", "user.email=t@t", "rebase", "-q", "origin/main");
			s.commit(0, "b2.txt", "b\n");
			const [part] = await jobDiffParts(s.job, s.ctx);
			assert.deepEqual(part.names, ["b2.txt"], how);
			assert.ok(!part.full.includes("up.txt") && !part.full.includes("greeting.txt"), how);
		} finally {
			s.clean();
		}
	}
});

test("a follow-up with no newer upstream keeps followBase as its diff base", async () => {
	const s = scenario(1);
	try {
		const r = s.job.repos[0];
		r.followBase = git(r.worktree, "rev-parse", "HEAD");
		s.push(0, "up.txt", "u\n");
		s.commit(0, "b2.txt", "b\n");
		const [part] = await jobDiffParts(s.job, s.ctx);
		assert.equal(part.base, r.followBase);
		assert.deepEqual(part.names, ["b2.txt"]);
	} finally {
		s.clean();
	}
});

/** Makes every repo of the scenario a local delivery into its main checkout (on main); returns every git and gh call made from here on. */
function local(s: Scenario): string[][] {
	for (const r of s.job.repos) {
		r.delivery = "local";
		r.deliverTo = { folder: r.main, branch: "main" };
	}
	const calls: string[][] = [];
	const real = s.ctx.run;
	s.ctx.run = async (cmd, args, cwd, opts) => {
		calls.push([cmd, ...args]);
		return real(cmd, args, cwd, opts);
	};
	return calls;
}

test("local delivery: rebase onto the lead's moved branch, one squashed commit (title, job id in the body), ff of the lead's branch; no fetch, push or gh; merge: no does not hold it", async () => {
	const s = scenario(1, { authority: { merge: "no" } });
	try {
		const calls = local(s);
		const main = s.repos[0].main;
		s.commit(0, "c.txt", "c\n");
		// the lead commits on its branch meanwhile
		fs.writeFileSync(path.join(main, "b.txt"), "lead\n");
		git(main, "commit", "-qam", "lead work");
		const leadHead = git(main, "rev-parse", "main");
		const originMain = git(s.repos[0].bare, "rev-parse", "main");
		assert.equal(await deliverStep.run(s.job, s.ctx), "report", s.wakes.join(" | "));
		const r = s.job.repos[0];
		assert.equal(r.merged, true);
		assert.equal(git(main, "rev-parse", "main"), r.deliveredSha);
		assert.equal(git(main, "rev-parse", "main~1"), leadHead, "one commit on top of the lead's branch");
		assert.equal(git(main, "log", "-1", "--format=%s|%b", "main"), "t|relay job r1");
		assert.equal(fs.readFileSync(path.join(main, "greeting.txt"), "utf8"), "hello\n", "the lead's working tree has the job's files");
		assert.equal(fs.readFileSync(path.join(main, "c.txt"), "utf8"), "c\n");
		assert.ok(r.passedViaRebase);
		assert.ok(!calls.some((c) => c[0] === "gh"), "no gh call");
		assert.ok(!calls.some((c) => c[0] === "git" && (c[1] === "push" || c[1] === "fetch")), calls.map((c) => c.join(" ")).join("\n"));
		assert.equal(git(s.repos[0].bare, "rev-parse", "main"), originMain, "origin untouched");
		assert.equal(git(s.repos[0].bare, "branch", "--list", "wt/r1"), "", "nothing pushed");
		assert.equal(s.job.waiting, undefined);
	} finally {
		s.clean();
	}
});

test("local delivery: conflicting uncommitted changes in the lead's folder make the job wait (one wake, nothing touched); the retry after the folder is clean delivers", async () => {
	const s = scenario(1);
	try {
		local(s);
		const main = s.repos[0].main;
		s.commit(0, "a.txt", "job\n");
		fs.writeFileSync(path.join(main, "a.txt"), "lead dirty\n");
		const mainBefore = git(main, "rev-parse", "main");
		assert.equal(await deliverStep.run(s.job, s.ctx), "wait");
		assert.match(s.job.waiting?.note ?? "", /conflicting uncommitted changes: a\.txt/);
		assert.equal(s.wakes.length, 1);
		assert.match(s.wakes[0], /^relay job r1 is waiting: your folder has conflicting uncommitted changes: a\.txt/);
		assert.equal(fs.readFileSync(path.join(main, "a.txt"), "utf8"), "lead dirty\n", "the lead's change is untouched");
		assert.equal(git(main, "rev-parse", "main"), mainBefore);
		assert.equal(s.job.repos[0].merged, undefined);
		assert.equal(s.job.round, 0, "no fix round");
		const squashed = git(s.repos[0].wt, "rev-parse", "HEAD");
		assert.equal(git(s.repos[0].wt, "rev-list", "--count", `${s.job.repos[0].base}..HEAD`), "1");
		// still dirty: waits again, without a second wake
		assert.equal(await deliverStep.run(s.job, s.ctx), "wait");
		assert.equal(s.wakes.length, 1);
		// the user puts the file back: the retry delivers the same squashed commit
		git(main, "checkout", "--", "a.txt");
		assert.equal(await deliverStep.run(s.job, s.ctx), "report", s.wakes.join(" | "));
		assert.equal(s.job.repos[0].merged, true);
		assert.equal(s.job.repos[0].deliveredSha, squashed);
		assert.equal(git(main, "rev-parse", "main"), squashed);
		assert.equal(fs.readFileSync(path.join(main, "a.txt"), "utf8"), "job\n");
		assert.equal(s.job.waiting, undefined);
	} finally {
		s.clean();
	}
});

test("local delivery: a single worker commit that already has the job title gets the job id in its body", async () => {
	const s = scenario(1);
	try {
		local(s);
		const main = s.repos[0].main;
		git(s.repos[0].wt, "commit", "-q", "--amend", "-m", "t");
		s.job.repos[0].judgedTree = git(s.repos[0].wt, "rev-parse", "HEAD^{tree}");
		assert.equal(await deliverStep.run(s.job, s.ctx), "report", s.wakes.join(" | "));
		assert.equal(git(main, "log", "-1", "--format=%s|%b", "main"), "t|relay job r1");
		assert.equal(git(main, "rev-parse", "main"), s.job.repos[0].deliveredSha);
	} finally {
		s.clean();
	}
});

test("report: a waiting job that is stopped or fails waits no more", async () => {
	for (const state of ["stopped", "failed"] as const) {
		const s = scenario(1);
		try {
			const saved: (Job["waiting"] | "none")[] = [];
			s.ctx.save = (j) => void saved.push(j.waiting ?? "none");
			s.job.state = state;
			s.job.waiting = { note: "your folder has conflicting uncommitted changes: a.txt" };
			await reportStep.run(s.job, s.ctx);
			assert.equal(s.job.waiting, undefined, state);
			assert.deepEqual(saved, ["none"], `${state}: saved without waiting`);
		} finally {
			s.clean();
		}
	}
});

test("removeDeliveredSet: force only after every squashed commit is on the lead's branch; then the job branch is deleted and left out of the kept note", async () => {
	const s = scenario(1);
	try {
		local(s);
		const r = s.job.repos[0];
		const main = s.repos[0].main;
		const sha = git(s.repos[0].wt, "rev-parse", "HEAD");
		r.deliveredSha = sha;
		r.merged = true;
		const removes: { name: string; force?: boolean; onBranch: boolean }[] = [];
		const wt = {
			create: async () => ({ error: "x" }),
			addRepo: async () => ({ error: "x" }),
			remove: async (req: { name: string; force?: boolean }) => {
				const onBranch = (await run("git", ["merge-base", "--is-ancestor", sha, "main"], main)).code === 0;
				removes.push({ ...req, onBranch });
				// a forced remove is only allowed once the check passed
				if (req.force) assert.equal(onBranch, true, "force: true before the commit is on the lead's branch");
				git(main, "worktree", "remove", "--force", s.repos[0].wt);
				return { removed: true, paths: [], backups: [], kept: [`w0: ${r.branch}`], warnings: [] };
			},
		};
		// not on the branch yet: no force, the branch stays
		let out = await removeDeliveredSet(run, wt, "r1", s.job.repos);
		assert.equal(removes[0].force, undefined);
		assert.match(out.note, /branches kept: w0: wt\/r1/);
		assert.notEqual(git(main, "branch", "--list", "wt/r1"), "");
		// on the branch: forced, and the job branch is deleted
		git(main, "worktree", "add", "-q", s.repos[0].wt, "wt/r1");
		git(main, "merge", "-q", "--ff-only", sha);
		out = await removeDeliveredSet(run, wt, "r1", s.job.repos);
		assert.equal(removes[1].force, true);
		assert.equal(out.note, "");
		assert.equal(git(main, "branch", "--list", "wt/r1"), "");
	} finally {
		s.clean();
	}
});
