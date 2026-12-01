// node --experimental-strip-types --import ../agents/test-hooks.ts --test finish.test.ts
// relay_finish: one PR of the local deliveries into the default branch (a relay/<date>-<n> branch when the lead is on it), or a summary.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { finish } from "./finish.ts";
import { emptyJob, writeJob } from "./job.ts";
import { run as realRun, type Run } from "./sh.ts";
import { cleanup, git, makeRepo } from "./test/helpers.ts";

const fwd = (p: string) => p.split("\\").join("/");

/** A repo on main with a bare origin, two commits delivered locally by relay jobs (recorded in the job store), git and gh calls recorded. */
function setup(branch = "main") {
	const { dir, bare } = makeRepo({ "a.txt": "a\n" }, true);
	const folder = fwd(dir);
	if (branch !== "main") git(dir, "checkout", "-q", "-b", branch);
	const root = path.join(dir, ".git", "pi", "relay");
	const shas: string[] = [];
	for (const [i, title] of ["Add one", "Add two"].entries()) {
		fs.writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", title);
		const sha = git(dir, "rev-parse", "HEAD");
		shas.push(sha);
		const job = emptyJob(`rjob00${i}`, title, `rjob00${i}`, "normal", { wallMs: 1, tokens: 1 });
		job.state = "done";
		job.repos = [{ key: folder, main: folder, worktree: "x", target: branch, base: "", branch: `wt/rjob00${i}`, delivery: "local", deliverTo: { folder, branch }, deliveredSha: sha, merged: true }];
		writeJob(path.join(root, job.id), job);
	}
	const calls: string[][] = [];
	const run: Run = async (cmd, args, cwd, opts) => {
		calls.push([cmd, ...args]);
		if (cmd === "git" && args[0] === "remote" && args[1] === "get-url") return { code: 0, stdout: "https://github.com/acme/widget.git\n", stderr: "" };
		if (cmd === "gh") {
			if (args[0] === "pr" && args[1] === "view") return { code: 1, stdout: "", stderr: "no pull requests found" };
			if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/widget/pull/9\n", stderr: "" };
			return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
		}
		return realRun(cmd, args, cwd, opts);
	};
	return { dir, bare: bare!, folder, root, shas, calls, run, clean: () => cleanup(dir, bare) };
}

const pushes = (calls: string[][]) => calls.filter((c) => c[0] === "git" && c[1] === "push");

test("on the default branch: a new relay/<date>-<n> branch at the local head is pushed and one PR opened from it; main is never pushed, nothing is reset, nothing merged", async () => {
	const s = setup();
	try {
		// an earlier finish of the same day took -1 on origin
		git(s.dir, "push", "-q", "origin", "HEAD~2:refs/heads/relay/2026-12-02-1");
		const head = git(s.dir, "rev-parse", "main");
		const originMain = git(s.bare, "rev-parse", "main");
		const r = await finish({ run: s.run, cfg: parseConfig({}).config, root: s.root, folder: s.folder, busy: [], now: () => new Date("2026-12-02T10:00:00Z") });
		assert.ok(!("error" in r), JSON.stringify(r));
		if ("error" in r) return;
		assert.equal(r.url, "https://github.com/acme/widget/pull/9");
		assert.equal(git(s.bare, "rev-parse", "relay/2026-12-02-2"), head);
		assert.equal(git(s.bare, "rev-parse", "main"), originMain, "origin/main untouched");
		assert.deepEqual(pushes(s.calls).map((c) => c.slice(1)), [["push", "origin", "refs/heads/relay/2026-12-02-2:refs/heads/relay/2026-12-02-2"]]);
		assert.equal(git(s.dir, "rev-parse", "main"), head, "the local main keeps its commits");
		assert.equal(git(s.dir, "branch", "--show-current"), "main", "nothing checked out");
		const create = s.calls.find((c) => c[0] === "gh" && c[2] === "create")!;
		assert.equal(create[create.indexOf("--base") + 1], "main");
		assert.equal(create[create.indexOf("--head") + 1], "relay/2026-12-02-2");
		assert.match(create[create.indexOf("--title") + 1], /2 jobs: Add one; Add two/);
		const body = create[create.indexOf("--body") + 1];
		assert.match(body, /rjob000: Add one/);
		assert.match(body, /rjob001: Add two/);
		assert.ok(!s.calls.some((c) => c[0] === "gh" && c[2] === "merge"), "the tool never merges");
		assert.ok(!s.calls.some((c) => c[0] === "git" && ["reset", "stash", "checkout"].includes(c[1])));
		assert.match(r.text, /git -C .+ reset --keep origin\/main/);
		assert.match(r.text, /user's confirmation/);
	} finally {
		s.clean();
	}
});

test("on a worktree branch: that branch is pushed and the PR opened from it; no relay/ branch, no reset hint", async () => {
	const s = setup("wt/mine");
	try {
		const r = await finish({ run: s.run, cfg: parseConfig({}).config, root: s.root, folder: s.folder, busy: [] });
		assert.ok(!("error" in r), JSON.stringify(r));
		if ("error" in r) return;
		assert.deepEqual(pushes(s.calls).map((c) => c.slice(1)), [["push", "origin", "refs/heads/wt/mine:refs/heads/wt/mine"]]);
		assert.equal(git(s.bare, "rev-parse", "wt/mine"), git(s.dir, "rev-parse", "HEAD"));
		assert.equal(git(s.dir, "branch", "--list", "relay/*"), "");
		const create = s.calls.find((c) => c[0] === "gh" && c[2] === "create")!;
		assert.equal(create[create.indexOf("--head") + 1], "wt/mine");
		assert.equal(create[create.indexOf("--base") + 1], "main");
		assert.doesNotMatch(r.text, /reset --keep/);
	} finally {
		s.clean();
	}
});

test("refused while a job of this session runs or delivers into the repo; finish manual only summarises; a protected branch is never pushed", async () => {
	const s = setup();
	try {
		const busy = await finish({ run: s.run, cfg: parseConfig({}).config, root: s.root, folder: s.folder, busy: ["rabc123 (delivering): x"] });
		assert.ok("error" in busy && /still run or deliver/.test(busy.error) && /rabc123/.test(busy.error));
		const manual = await finish({ run: s.run, cfg: parseConfig({ delivery: { finish: "manual" } }).config, root: s.root, folder: s.folder, busy: [] });
		assert.ok(!("error" in manual), JSON.stringify(manual));
		if (!("error" in manual)) assert.match(manual.text, /2 commit\(s\) ahead of origin\/main[\s\S]*rjob000: Add one/);
		git(s.dir, "checkout", "-q", "-b", "release");
		const prot = await finish({ run: s.run, cfg: parseConfig({ repos: { "**": { protectedBranches: ["main", "release"] } } }).config, root: s.root, folder: s.folder, busy: [] });
		assert.ok("error" in prot && /protected/.test(prot.error), JSON.stringify(prot));
		assert.deepEqual(pushes(s.calls), []);
		assert.ok(!s.calls.some((c) => c[0] === "gh"));
	} finally {
		s.clean();
	}
});
