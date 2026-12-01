/**
 * Local and remote delivery (relay.json `delivery`, `repos.<key>.delivery`, Authority `merge: yes (main)`): which mode a repo
 * gets, the checks of the lead's folder at dispatch, and the "is the job's commit on the lead's branch" test that cleanup,
 * the restack and relay_finish use. Every git call goes through the `Run` the caller passes (tests fake it).
 */

import * as path from "node:path";
import type { AuthorityItem } from "./brief.ts";
import { type DeliveryMode, type RelayConfig, repoPolicy } from "./config.ts";
import type { Job, RepoState } from "./job.ts";
import type { Run } from "./sh.ts";
import type { Wt } from "./types.ts";

/** A repo delivered into the lead's folder; a repo without `deliverTo` is delivered remotely. */
export const isLocal = (r: RepoState): boolean => !!r.deliverTo && r.delivery !== "remote";

/** The repo's default branch name: `origin/HEAD`, else `origin/main`, else `origin/master` (workspace's findBase order), stripped to the name. */
export async function defaultBranch(run: Run, dir: string): Promise<string | undefined> {
	const head = await run("git", ["rev-parse", "--abbrev-ref", "origin/HEAD"], dir);
	const name = head.stdout.trim();
	if (head.code === 0 && name && name !== "origin/HEAD") return name.replace(/^origin\//, "");
	for (const b of ["main", "master"]) if ((await run("git", ["rev-parse", "--verify", "--quiet", `origin/${b}`], dir)).code === 0) return b;
	return undefined;
}

/** Authority `merge: yes (<specifics>)` sends the job to the default branch: the specifics, trimmed and lower-cased, are `main` or the default branch's name. */
export function mergesToMain(authority: AuthorityItem | undefined, def: string | undefined): boolean {
	if (authority?.value !== "yes" || !authority.specifics) return false;
	const s = authority.specifics.trim().toLowerCase();
	return s === "main" || (!!def && s === def.toLowerCase());
}

/** The delivery mode of a repo: remote when its policy says so or the brief's Authority has `merge: yes (main)`; else local. */
export async function deliveryMode(run: Run, cfg: RelayConfig, main: string, merge: AuthorityItem | undefined): Promise<DeliveryMode> {
	if (repoPolicy(cfg, main).delivery === "remote") return "remote";
	if (mergesToMain(merge, undefined)) return "remote"; // `main` always names the default branch
	if (merge?.value === "yes" && merge.specifics && mergesToMain(merge, await defaultBranch(run, main))) return "remote";
	return "local";
}

/** The branch checked out in `folder`; undefined on a detached HEAD. */
export async function currentBranch(run: Run, folder: string): Promise<string | undefined> {
	const r = await run("git", ["symbolic-ref", "--short", "-q", "HEAD"], folder);
	const b = r.stdout.trim();
	return r.code === 0 && b ? b : undefined;
}

/** Why `folder` cannot take a local delivery to `target`: a detached HEAD, or another branch checked out. Undefined when it can. */
export async function localTargetProblem(run: Run, key: string, folder: string, target: string): Promise<string | undefined> {
	const b = await currentBranch(run, folder);
	if (!b) return `Targets: ${key}: ${folder} has a detached HEAD; local delivery fast-forwards the branch checked out there. Check out ${target} first.`;
	if (b !== target) return `Targets: ${key} names branch ${target}, but ${folder} has ${b} checked out; local delivery goes to the checked-out branch. Make the Targets branch ${b}, or check out ${target}.`;
	return undefined;
}

const norm = (p: string) => path.resolve(p).split("\\").join("/").toLowerCase();

/** The uncommitted paths of `folder` (`git status --porcelain`, untracked files one by one), absolute. */
export async function uncommitted(run: Run, folder: string): Promise<string[]> {
	const r = await run("git", ["status", "--porcelain=v1", "-z", "-uall"], folder);
	if (r.code !== 0) return [];
	const out: string[] = [];
	const parts = r.stdout.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const e = parts[i];
		if (e.length < 4) continue;
		out.push(path.resolve(folder, e.slice(3)));
		// a rename or copy is followed by its source path
		if (/[RC]/.test(e.slice(0, 2)) && parts[i + 1]) out.push(path.resolve(folder, parts[++i]));
	}
	return out;
}

/** The uncommitted files of `folder` the lead did not edit in this session (`leadEdited`: absolute paths), relative to the folder. */
export async function foreignChanges(run: Run, folder: string, leadEdited: string[]): Promise<string[]> {
	const mine = new Set(leadEdited.map(norm));
	return (await uncommitted(run, folder)).filter((p) => !mine.has(norm(p))).map((p) => path.relative(folder, p).split("\\").join("/"));
}

export async function isAncestor(run: Run, dir: string, a: string, b: string): Promise<boolean> {
	return (await run("git", ["merge-base", "--is-ancestor", a, b], dir)).code === 0;
}

/** A local repo whose squashed commit is on the lead's branch (`git merge-base --is-ancestor <deliveredSha> <deliverTo.branch>`). */
export async function deliveredLocally(run: Run, r: RepoState): Promise<boolean> {
	if (!isLocal(r) || !r.deliveredSha) return false;
	return isAncestor(run, r.deliverTo!.folder, r.deliveredSha, `refs/heads/${r.deliverTo!.branch}`);
}

/**
 * Removes the set of a delivered job. Workspace refuses a plain remove when the set's commits are not on origin (a local
 * delivery), so the remove is forced (workspace backs the set up) only when every repo is local and its squashed commit is on
 * the lead's branch. After the remove, the job branch of every repo delivered locally is deleted (`branches`: the branch per
 * repo, default each repo's own); those branches are left out of the kept note.
 */
export async function removeDeliveredSet(run: Run, wt: Wt, name: string, repos: RepoState[], branches: string[] = repos.map((r) => r.branch)): Promise<{ removed: boolean; note: string }> {
	const delivered: boolean[] = [];
	for (const r of repos) delivered.push(await deliveredLocally(run, r));
	const force = repos.length > 0 && repos.every(isLocal) && delivered.every(Boolean);
	const rm = await wt.remove({ name, ...(force ? { force: true } : {}) });
	if ("error" in rm) return { removed: false, note: `set ${name} kept: ${rm.error}` };
	const gone: string[] = [];
	for (let i = 0; i < repos.length; i++) {
		if (!delivered[i]) continue;
		const b = branches[i];
		gone.push(b);
		if ((await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${b}`], repos[i].main)).code === 0) await run("git", ["branch", "-D", b], repos[i].main);
	}
	const kept = rm.kept.filter((k) => !gone.includes(k.slice(k.lastIndexOf(": ") + 2)) && !gone.includes(k));
	return { removed: true, note: kept.length ? `branches kept: ${kept.join(", ")}` : "" };
}

/** Every repo of the job is delivered locally (the "local job" of the report and the wake-up). */
export const localJob = (job: Job): boolean => job.repos.length > 0 && job.repos.every(isLocal);
