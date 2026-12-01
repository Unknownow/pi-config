// node --experimental-strip-types --import ../agents/test-hooks.ts --test prompt.test.ts
// The worker prompt's Workspace section: every repo of job.repos with worktree, branch, target, base and rules files.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { workerPrompt, workspaceSection } from "./steps/dispatch.ts";
import { cleanup, tmpDir } from "./test/helpers.ts";

const repo = (key: string, worktree: string, over = {}) => ({ key, main: worktree, worktree, target: "main", base: "abc123", branch: `wt/${key}`, ...over });

test("workspaceSection lists every repo with branch, target, base and rules files as path and size", () => {
	const root = tmpDir();
	const a = path.join(root, "a");
	const b = path.join(root, "b");
	fs.mkdirSync(a);
	fs.mkdirSync(b);
	fs.writeFileSync(path.join(a, "AGENTS.md"), "12345");
	fs.writeFileSync(path.join(a, "CLAUDE.md"), "12");
	const s = workspaceSection({ repos: [repo("a", a), repo("b", b, { target: "dev", base: "def456" })] } as any);
	assert.match(s, /^## Workspace/);
	assert.ok(s.includes(`- a: worktree ${a}, branch wt/a, target main, base abc123`));
	assert.match(s, /AGENTS\.md \(5 bytes\), .*CLAUDE\.md \(2 bytes\)/);
	assert.ok(s.includes("read them before changing this repo"));
	assert.ok(s.includes(`- b: worktree ${b}, branch wt/b, target dev, base def456`));
	assert.equal(s.split("rules files").length - 1, 1, "a repo without rules files has no rules line");
	cleanup(root);
});

test("workerPrompt includes the Workspace section for the start, a restart and a follow-up alike", () => {
	const root = tmpDir();
	const job: any = { cwd: root, briefVersion: 1, repos: [repo("a", root)] };
	const ctx = { relayDir: path.dirname(fileURLToPath(import.meta.url)), brief: () => "brief" };
	for (const extra of [undefined, "Restart: x", "Follow-up 1 on a finished job: y"]) assert.ok(workerPrompt(ctx, job, extra).includes("## Workspace"));
	cleanup(root);
});

test("workerPrompt appends the Code map block from the worktree: a range, a missing file, a range past the end, a repo prefix", () => {
	const a = tmpDir();
	const b = tmpDir();
	fs.mkdirSync(path.join(a, "src"));
	fs.writeFileSync(path.join(a, "src", "x.ts"), "one\ntwo\nthree\nfour\n");
	fs.writeFileSync(path.join(b, "y.ts"), "alpha\r\nbeta\r\n");
	const job: any = { cwd: a, briefVersion: 1, repos: [repo("D:/w/appA", a), repo("libB", b)] };
	const text = [
		"## Goal\nx",
		"## Code map",
		"- src/x.ts:2-3 the middle",
		"src/x.ts:4",
		"src/gone.ts:1-2",
		"src/x.ts:3-9",
		"LIBB: y.ts:1-2 b side",
		"nope: y.ts:1-1",
	].join("\n");
	const ctx = { relayDir: path.dirname(fileURLToPath(import.meta.url)), brief: () => text };
	const out = workerPrompt(ctx, job);
	assert.ok(out.indexOf("## Code map (preloaded)") > out.indexOf("## Goal"), "after the brief");
	assert.ok(out.includes("### src/x.ts:2-3 the middle (D:/w/appA)\n   2| two\n   3| three"));
	assert.ok(out.includes("### src/x.ts:4-4 (D:/w/appA)\n   4| four"));
	assert.ok(out.includes("### src/gone.ts:1-2 (D:/w/appA)\n(not found)"));
	assert.ok(out.includes("### src/x.ts:3-9 (D:/w/appA)\n(file has 4 lines)"));
	assert.ok(out.includes("### y.ts:1-2 b side (libB)\n   1| alpha\n   2| beta"));
	assert.ok(out.includes("### y.ts:1-1\n(repo nope not in this job)"));
	// rebuilt from the worktree every time
	fs.writeFileSync(path.join(a, "src", "x.ts"), "one\nTWO\nthree\nfour\n");
	assert.ok(workerPrompt(ctx, job, "Restart").includes("   2| TWO"));
	// no Code map, no block; a path outside the worktree is not read
	assert.ok(!workerPrompt({ ...ctx, brief: () => "## Goal\nx" }, job).includes("Code map (preloaded)"));
	assert.ok(workerPrompt({ ...ctx, brief: () => "## Code map\n../x.ts:1-1" }, job).includes("### ../x.ts:1-1 (D:/w/appA)\n(not found)"));
	cleanup(a);
	cleanup(b);
});
