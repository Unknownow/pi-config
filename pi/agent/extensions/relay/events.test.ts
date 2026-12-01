// node --experimental-strip-types --import ../agents/test-hooks.ts --test events.test.ts
// Lead mode is off inside a relay job's worktree set (a worker's) and /relay on refuses there; a user's worktree set is like a main checkout.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Activation, inJobSet, SET_REASON } from "./events.ts";
import { cleanup, git, tmpDir } from "./test/helpers.ts";

/** A set folder `<root>/<name>` holding `.pi-set.json`, with a subfolder to start the session in. */
function makeSet(name: string): { root: string; set: string; sub: string } {
	const root = tmpDir();
	const set = path.join(root, name);
	const sub = path.join(set, "repo", "src");
	fs.mkdirSync(sub, { recursive: true });
	fs.writeFileSync(path.join(set, ".pi-set.json"), "{}");
	return { root, set, sub };
}

test("a job set without a reachable job store (the name is a job id): not eligible, decide is off, /relay on refuses", async () => {
	for (const name of ["r1a2b3c", "r1a2b3c-f2"]) {
		const { root, sub } = makeSet(name);
		try {
			const act = new Activation({ active: () => true, cwd: sub, role: undefined });
			assert.equal(act.eligible(), false, name);
			assert.equal(await act.decide(), false);
			assert.equal(act.reason, SET_REASON);
			assert.match(act.reason, /relay job's worktree set/);
			assert.deepEqual(await act.turnOn(), { ok: false, why: SET_REASON });
		} finally {
			cleanup(root);
		}
	}
});

test("a user's set (a name that is no job id): eligible and on; /relay on works", async () => {
	const { root, sub } = makeSet("myset");
	try {
		const act = new Activation({ active: () => true, cwd: sub, role: undefined });
		assert.equal(act.eligible(), true);
		assert.equal(await act.decide(), true);
		const off = new Activation({ active: () => false, cwd: sub, role: undefined });
		assert.deepEqual(await off.turnOn(), { ok: true });
		// a worker is never a lead, in any set
		const worker = new Activation({ active: () => true, cwd: sub, role: "worker" });
		assert.equal(await worker.decide(), false);
	} finally {
		cleanup(root);
	}
});

test("a set in a git repo: a job-id name is a job set only when the job store has that job's folder", () => {
	const { root, set } = makeSet("r9z8y7x");
	try {
		git(set, "init", "-q", "-b", "main");
		assert.equal(inJobSet(set), false, "the store has no r9z8y7x: a user's set that happens to look like a job id");
		fs.mkdirSync(path.join(set, ".git", "pi", "relay", "r9z8y7x"), { recursive: true });
		assert.equal(inJobSet(set), true);
	} finally {
		cleanup(root);
	}
});

test("a multi-repo set root (not a git repo): the job store is found through a worktree under it", () => {
	const { root, set } = makeSet("r1b2c3d-f1");
	try {
		const main = path.join(root, "main");
		fs.mkdirSync(main);
		git(main, "init", "-q", "-b", "main");
		git(main, "commit", "-q", "--allow-empty", "-m", "i");
		git(main, "worktree", "add", "-q", "-b", "wt/r1b2c3d-f1", path.join(set, "app"));
		assert.equal(inJobSet(path.join(set, "app")), false, "no job folder in the main repo's store");
		fs.mkdirSync(path.join(main, ".git", "pi", "relay", "r1b2c3d"), { recursive: true });
		assert.equal(inJobSet(path.join(set, "app")), true);
		assert.equal(inJobSet(set), true, "from the set root too");
	} finally {
		cleanup(root);
	}
});

test("outside a set: eligible and on", async () => {
	const root = tmpDir();
	const act = new Activation({ active: () => true, cwd: root, role: undefined });
	assert.equal(act.eligible(), true);
	assert.equal(await act.decide(), true);
	cleanup(root);
});
