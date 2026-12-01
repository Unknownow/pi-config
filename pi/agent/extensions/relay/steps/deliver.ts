/**
 * Step "deliver" (D14): rebase, accept, then per repo either remote delivery (push, open the pull request, merge within
 * Authority) or local delivery (squash into one commit, fast-forward the lead's branch in its folder); then publish.
 */

import { type AuthorityItem, parseBrief } from "../brief.ts";
import { repoPolicy } from "../config.ts";
import { dropSnapshotBranch } from "../snapshot.ts";
import { currentBranch, isAncestor, isLocal } from "../delivery.ts";
import { identityEnv } from "../sh.ts";
import { type Job, type RepoState, stackState } from "../job.ts";
import { gateCheck, originRepo } from "../../shared/git/merge-gate.ts";
import { type PushContext, pushProblem } from "../../shared/git/push-guard.ts";
import { backToWork, failRound, workAmendments } from "./loop.ts";
import { syncBase, upstreamOf } from "./sync-base.ts";
import type { Step, StepCtx } from "../types.ts";

const firstLine = (s: string) => s.trim().split(/\r?\n/)[0] ?? "";

/** The Verify lines that are commands: bullets and fenced lines; `<repo key>: <cmd>` runs in that repo, any other line in the first repo. */
export function verifyCommands(section: string, repoKeys: string[]): { repo?: string; cmd: string }[] {
	const out: { repo?: string; cmd: string }[] = [];
	for (const raw of section.split(/\r?\n/)) {
		let line = raw.replace(/^\s*[-*]\s+/, "").trim();
		if (!line || line.startsWith("```")) continue;
		line = line.replace(/^`+|`+$/g, "").trim();
		const m = /^(.+?):\s+(.+)$/.exec(line);
		const key = m && repoKeys.find((k) => k.toLowerCase() === m[1].trim().toLowerCase());
		out.push(key && m ? { repo: key, cmd: m[2] } : { cmd: line });
	}
	return out;
}

/** Whether delivery merges: Authority `merge` yes (or an approval), or the repo's policy is after-pass and Authority is not `no`. */
export function mergeAllowed(authority: AuthorityItem | undefined, hasApproval: boolean, policyMerge: "after-pass" | "pr-only"): boolean {
	if (authority?.value === "yes" || hasApproval) return true;
	return policyMerge === "after-pass" && authority?.value !== "no";
}

/**
 * `waiting` (local delivery): the job stays in `delivering` with a note; relay retries it (retryWaiting, relay_deliver).
 * `wake`: the lead is woken once per distinct note (else it only gets a notice).
 */
type Outcome = { kind: "amended" } | { kind: "done" } | { kind: "stopped" } | { kind: "fix"; reason: string } | { kind: "error"; error: string } | { kind: "retry" } | { kind: "waiting"; note: string; wake: boolean };

type Accepted = { ok: true } | { ok: false; fix?: string; error?: string; stopped?: true; waiting?: string };

async function accept(job: Job, repo: RepoState, ctx: StepCtx, verify: string): Promise<Accepted> {
	const git = (...args: string[]) => ctx.run("git", args, repo.worktree);
	const local = isLocal(repo);
	// local delivery never reads origin: its upstream is the lead's branch
	if (!local) {
		const fetch = await git("fetch", "origin");
		if (fetch.code !== 0) return { ok: false, error: `git fetch failed in ${repo.key}: ${firstLine(fetch.stderr)}` };
	}
	// a local repo stacked on a predecessor waits until the predecessor's squashed commit is on the lead's branch
	if (local && repo.stackedOn) {
		const pred = ctx.job(repo.stackedOn.job);
		const pr = pred?.repos.find((x) => x.main.toLowerCase() === repo.main.toLowerCase());
		const delivered = pr?.deliveredSha ? await isAncestor(ctx.run, repo.worktree, pr.deliveredSha, repo.deliverTo!.branch) : false;
		if (!delivered) return { ok: false, waiting: `stacked on job ${repo.stackedOn.job}, which is not delivered to ${repo.deliverTo!.branch} yet; it is delivered after that job` };
	}
	// the worker may have rebased the branch itself: start from where it sits now
	const up0 = upstreamOf(repo, ctx);
	await syncBase(repo, ctx, local && repo.stackedOn ? { ...up0, stack: "merged", upstream: up0.target } : up0);
	// a stacked repo rebases onto its predecessor's branch while that is open, and --onto the target once it merged (D17);
	// a local stacked repo gets here only after its predecessor was delivered
	const up = upstreamOf(repo, ctx);
	const stack = local && repo.stackedOn ? "merged" : up.stack;
	const tgt = stack === "open" ? up.upstream : up.target;
	const upstream = firstLine((await git("rev-parse", "--verify", "--quiet", `${tgt}^{commit}`)).stdout);
	if (!upstream) return { ok: false, error: `${tgt} not found in ${repo.key}` };
	const headTree = firstLine((await git("rev-parse", "HEAD^{tree}")).stdout);
	if (upstream === repo.base && stack !== "merged") {
		// nothing new upstream: the judged tree is the tree to deliver, and only that
		// (a retry after delivery stopped past a rebase: HEAD is the tree relay accepted then)
		if (repo.passedViaRebase && headTree === repo.acceptedTree && headTree !== repo.judgedTree) return { ok: true };
		if (headTree !== repo.judgedTree) return { ok: false, fix: `The branch of ${repo.key} changed after the judge reviewed it. Report_done again so the current tree is judged.` };
		repo.acceptedTree = headTree;
		delete repo.passedViaRebase;
		return { ok: true };
	}
	const jobFiles = (await git("diff", "--name-only", `${repo.base}..HEAD`)).stdout.split(/\r?\n/).filter(Boolean);
	const upFiles = new Set((await git("diff", "--name-only", `${repo.base}..${upstream}`)).stdout.split(/\r?\n/).filter(Boolean));
	const rebaseArgs = stack === "merged" ? ["rebase", "--onto", up.target, repo.stackedOn!.head] : ["rebase", tgt];
	const rebase = await ctx.run("git", ["-c", "user.name=relay", "-c", "user.email=relay@localhost", ...rebaseArgs], repo.worktree);
	if (rebase.code !== 0) {
		const conflicts = (await git("diff", "--name-only", "--diff-filter=U")).stdout.split(/\r?\n/).filter(Boolean);
		await git("rebase", "--abort");
		return { ok: false, fix: `Rebasing ${repo.key} onto ${tgt} conflicts in ${conflicts.join(", ") || "some files"}. Rebase your branch onto ${tgt}${stack === "merged" ? ` (git rebase --onto ${up.target} ${repo.stackedOn!.head})` : ""}, resolve the conflicts, and report_done again.` };
	}
	repo.base = upstream;
	// the cut point of a later --onto: the predecessor's head this branch now sits on
	if (stack === "open") repo.stackedOn!.head = upstream;
	if (stack === "merged") {
		// the predecessor merged: this repo is a plain job on the target from here on, and its PR has to follow
		delete repo.stackedOn;
		if (!local) repo.retarget = true;
	}
	const overlap = jobFiles.filter((f) => upFiles.has(f));
	if (overlap.length) return { ok: false, fix: `${up.target} changed files you also changed (${overlap.join(", ")}). The rebase went through, but check that your change still fits what is upstream now, ${verify.trim() ? "run Verify, " : ""}and report_done again.` };
	const newTree = firstLine((await git("rev-parse", "HEAD^{tree}")).stdout);
	if (newTree !== repo.judgedTree) {
		// the rerun is opt-in (`verifyAfterRebase`); off, the command list is empty
		const cmds = (ctx.cfg.verifyAfterRebase ? verifyCommands(verify, job.repos.map((r) => r.key)) : []).filter((c) => (c.repo ?? job.repos[0].key) === repo.key);
		if (cmds.length) {
			// the Verify run holds the machine-wide tests lock, as run_tests does
			const waiting = setTimeout(() => ctx.log("tests-lock", "waiting for the tests lock"), 1000);
			const lock = await ctx.lock("tests", ctx.signal).catch((e: unknown) => { if (ctx.stopped()) return undefined; throw e; }).finally(() => clearTimeout(waiting));
			if (!lock) return { ok: false, stopped: true };
			try {
				for (const c of cmds) {
					const r = await ctx.shell(c.cmd, repo.worktree);
					if (r.code !== 0) return { ok: false, fix: `After rebasing onto ${up.target}, Verify failed in ${repo.key}: \`${c.cmd}\` exited ${r.code}.\n\n${r.out.slice(-3000)}` };
				}
			} finally {
				lock.release();
			}
		}
		repo.passedViaRebase = { from: repo.judgedTree ?? "" };
	}
	repo.acceptedTree = newTree;
	return { ok: true };
}

/** The push rule: the first push creates the branch; later pushes are force-with-lease against what relay itself pushed. */
export async function pushJobBranch(ctx: StepCtx, repo: RepoState, protectedBranches: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
	const rb = repo.remoteBranch ?? repo.branch;
	if (protectedBranches.includes(rb) || rb === repo.target) return { ok: false, error: `${rb} is a protected branch or the target; relay pushes only its own job branch` };
	const first = !repo.remotePushed;
	if (first) {
		const exists = await ctx.run("git", ["ls-remote", "--exit-code", "--heads", "origin", rb], repo.worktree);
		if (exists.code === 0) return { ok: false, error: `${rb} already exists on origin; relay does not overwrite a branch it did not push (delete it, or change the job)` };
	}
	const args = first ? ["push", "origin", `HEAD:${rb}`] : ["push", `--force-with-lease=${rb}:${repo.remotePushed}`, "origin", `HEAD:${rb}`];
	const ctxPush: PushContext = { branch: repo.branch, protectedBranches, gates: [], ...(first ? {} : { lease: { remoteBranch: rb, remotePushed: repo.remotePushed!, target: repo.target } }) };
	const problem = pushProblem(`git ${args.join(" ")}`, ctxPush);
	if (problem) return { ok: false, error: `push refused: ${problem}` };
	const r = await ctx.run("git", args, repo.worktree);
	if (r.code !== 0) {
		const stale = !first && /stale info/i.test(r.stderr);
		return { ok: false, error: stale ? `the lease failed: ${rb} on origin was changed by someone else since relay's last push (${repo.remotePushed?.slice(0, 10)}); relay does not overwrite it` : `git push failed: ${firstLine(r.stderr)}` };
	}
	repo.remoteBranch = rb;
	repo.remotePushed = firstLine((await ctx.run("git", ["rev-parse", "HEAD"], repo.worktree)).stdout);
	return { ok: true };
}

/**
 * The GitHub slug of the repo's origin: `{}` when origin is not GitHub (delivery merges with a fast-forward push), `{slug}` when gh
 * reaches it, `{error}` when origin is GitHub but gh cannot reach it: never a direct push to the target then.
 * `gh repo view` takes the repo as an argument; it has no -R flag.
 */
export async function github(ctx: StepCtx, repo: RepoState): Promise<{ slug?: string; error?: string }> {
	const slug = await originRepo((c, a, d) => ctx.run(c, a, d), repo.worktree);
	if (!slug) return {};
	const v = await ctx.run("gh", ["repo", "view", slug, "--json", "name"], repo.worktree);
	if (v.code === 0) return { slug };
	const why = firstLine(v.stderr) || `exit ${v.code}`;
	ctx.log("gh", `${repo.key}: gh repo view ${slug} failed: ${why}`);
	return { error: `could not reach GitHub for ${repo.key} (gh repo view failed: ${why}); relay_deliver retries` };
}

async function ensurePr(ctx: StepCtx, job: Job, repo: RepoState, slug: string, goal: string, base: string): Promise<string | undefined> {
	const rb = repo.remoteBranch ?? repo.branch;
	const view = await ctx.run("gh", ["pr", "view", rb, "-R", slug, "--json", "url,state"], repo.worktree);
	if (view.code === 0) {
		try {
			const j = JSON.parse(view.stdout);
			if (j.state === "OPEN") return String(j.url);
		} catch {
			// create a new one below
		}
	}
	const create = await ctx.run("gh", ["pr", "create", "-R", slug, "--base", base, "--head", rb, "--title", job.title, "--body", `${goal}\n\nrelay job ${job.id}`], repo.worktree);
	if (create.code !== 0) return undefined;
	return create.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
}

async function deliverOnce(job: Job, ctx: StepCtx, attempt: number): Promise<Outcome> {
	const parsed = parseBrief(ctx.brief());
	if ("errors" in parsed) return { kind: "error", error: `brief unreadable: ${parsed.errors.join("; ")}` };
	const verify = parsed.sections.Verify ?? "";
	if (workAmendments(job, ctx.brief()).length) return { kind: "amended" };
	// 1-3: every repo is accepted before anything is pushed
	for (const repo of job.repos) {
		if (repo.merged) continue; // merged earlier in this delivery (a retry): its state is final
		const a = await accept(job, repo, ctx, verify);
		ctx.save(job);
		if (!a.ok && a.stopped) return { kind: "stopped" };
		if (!a.ok && a.waiting) return { kind: "waiting", note: a.waiting, wake: false };
		if (!a.ok) return a.fix ? { kind: "fix", reason: a.fix } : { kind: "error", error: a.error ?? "delivery failed" };
	}
	if (ctx.stopped()) return { kind: "stopped" };
	if (workAmendments(job, ctx.brief()).length) return { kind: "amended" };
	// push each repo, then PRs
	const slugs = new Map<string, string | undefined>();
	for (const repo of job.repos) {
		if (repo.merged || isLocal(repo)) continue; // a local repo is never pushed
		if (ctx.stopped() || !ctx.isOwner()) return { kind: "stopped" };
		const pol = repoPolicy(ctx.cfg, repo.main);
		const gh = await github(ctx, repo);
		if (gh.error) return { kind: "error", error: gh.error };
		const slug = gh.slug;
		slugs.set(repo.key, slug);
		// the predecessor merged and this repo was restacked: the PR follows to the target before the push (D17)
		if (repo.retarget) {
			if (repo.pr && !slug) return { kind: "error", error: `could not reach GitHub to retarget the PR of ${repo.key} to ${repo.target}; relay_deliver retries` };
			if (slug && repo.pr) {
				const ed = await ctx.run("gh", ["pr", "edit", repo.pr, "-R", slug, "--base", repo.target], repo.worktree);
				if (ed.code !== 0) return { kind: "error", error: `gh pr edit --base ${repo.target} failed in ${repo.key}: ${firstLine(ed.stderr)}` };
			}
			delete repo.retarget;
			ctx.log("retarget", `${repo.key}: PR now targets ${repo.target}`);
		}
		const p = await pushJobBranch(ctx, repo, pol.protectedBranches);
		ctx.save(job);
		if (!p.ok) return { kind: "error", error: p.error };
		if (slug) {
			const pr = await ensurePr(ctx, job, repo, slug, parsed.sections.Goal ?? job.title, repo.stackedOn && stackState(repo, ctx.job(repo.stackedOn.job)) === "open" ? repo.stackedOn.branch : repo.target);
			if (pr) repo.pr = pr;
			else ctx.notify(`relay job ${job.id}: pushed ${repo.remoteBranch} but could not open a pull request in ${repo.key}`);
			ctx.save(job);
		}
	}
	// merge, in Targets order, only when every repo is accepted and pushed (they are)
	const mergeApproved = job.approvals.some((a) => a.category === "merge");
	for (const repo of job.repos) {
		if (ctx.stopped() || !ctx.isOwner()) return { kind: "stopped" };
		// an amendment since the PASS holds the merge: nothing merges until the new brief version is judged
		if (!repo.merged && workAmendments(job, ctx.brief()).length) return { kind: "amended" };
		// local delivery: the fast-forward of the lead's branch always happens after PASS (merge: no and pr-only are remote rules)
		if (isLocal(repo)) {
			if (repo.merged) continue;
			const out = await deliverLocal(job, repo, ctx, attempt);
			if (out) return out;
			continue;
		}
		const pol = repoPolicy(ctx.cfg, repo.main);
		// a stacked repo merges only after its predecessor did: its PR waits against the predecessor's branch
		if (repo.stackedOn && stackState(repo, ctx.job(repo.stackedOn.job)) === "open") {
			ctx.log("stacked", `${repo.key}: PR is stacked on ${repo.stackedOn.branch} (job ${repo.stackedOn.job}); it merges after that one`);
			continue;
		}
		if (repo.merged || !mergeAllowed(parsed.authority.merge, mergeApproved, pol.merge)) continue;
		const slug = slugs.get(repo.key);
		const tree = repo.acceptedTree ?? "";
		if (slug && !repo.pr) return { kind: "error", error: `no pull request in ${repo.key}; relay does not push to ${repo.target} directly on GitHub; relay_deliver retries` };
		if (slug && repo.pr) {
			const gate = await gateCheck((c, a, d) => ctx.run(c, a, d), "merge", repo.worktree, repo.pr, { passedTrees: [tree], noMerge: false, repo: slug });
			if (gate.problem) return { kind: "error", error: `merge refused in ${repo.key}: ${gate.problem}` };
			const sha = firstLine((await ctx.run("git", ["rev-parse", "HEAD"], repo.worktree)).stdout);
			const m = await ctx.run("gh", ["pr", "merge", repo.pr, "-R", slug, "--squash", "--match-head-commit", sha], repo.worktree);
			if (m.code !== 0) return { kind: "error", error: `gh pr merge failed in ${repo.key}: ${firstLine(m.stderr)}` };
			repo.merged = true;
		} else {
			// origin is not GitHub: a fast-forward push to the target
			await ctx.run("git", ["fetch", "origin"], repo.worktree);
			const sha = firstLine((await ctx.run("git", ["rev-parse", "HEAD"], repo.worktree)).stdout);
			const ff = await ctx.run("git", ["merge-base", "--is-ancestor", `origin/${repo.target}`, sha], repo.worktree);
			if (ff.code !== 0) {
				if (attempt >= 3) return { kind: "error", error: `origin/${repo.target} keeps moving in ${repo.key}; gave up after ${attempt} rebases` };
				return { kind: "retry" };
			}
			const gate = await gateCheck((c, a, d) => ctx.run(c, a, d), "protected-push", repo.worktree, sha, { passedTrees: [tree], noMerge: false });
			if (gate.problem) return { kind: "error", error: `merge refused in ${repo.key}: ${gate.problem}` };
			const push = await ctx.run("git", ["push", "origin", `${sha}:${repo.target}`], repo.worktree);
			if (push.code !== 0) return { kind: "error", error: `push to ${repo.target} failed in ${repo.key}: ${firstLine(push.stderr)}` };
			repo.merged = true;
		}
		ctx.save(job);
		ctx.log("merged", `${repo.key} -> ${repo.target}`);
	}
	// publish, only with `publish: yes`, only after every merge
	if (parsed.publish?.length && parsed.authority.publish?.value === "yes" && job.repos.every((r) => r.merged || !mergeAllowed(parsed.authority.merge, mergeApproved, repoPolicy(ctx.cfg, r.main).merge))) {
		for (const cmd of parsed.publish) {
			if (ctx.stopped() || !ctx.isOwner()) return { kind: "stopped" };
			const r = await ctx.shell(cmd, job.repos[0].worktree);
			ctx.log("publish", `${cmd} -> ${r.code}`);
			if (r.code !== 0) return { kind: "error", error: `publish command failed (${r.code}): ${cmd}\n${r.out.slice(-1000)}` };
		}
	}
	for (const r of job.repos) if (r.leadEdits) await dropSnapshotBranch(ctx.run, r.main, job.id);
	return { kind: "done" };
}

/** Squashes the job's commits on `repo.base` into one commit (the job title, the job id in the body) in the job's worktree; returns its sha. */
async function squash(job: Job, repo: RepoState, ctx: StepCtx): Promise<{ sha: string } | { error: string }> {
	const git = (args: string[], env?: Record<string, string>) => ctx.run("git", args, repo.worktree, env ? { env } : undefined);
	const count = Number(firstLine((await git(["rev-list", "--count", `${repo.base}..HEAD`])).stdout) || "0");
	const subject = firstLine((await git(["log", "-1", "--format=%s"])).stdout);
	const body = (await git(["log", "-1", "--format=%b"])).stdout;
	const parent = firstLine((await git(["rev-parse", "HEAD^"])).stdout);
	// already squashed (a retry): keep the commit, so its sha stays the one a dependent may have started from
	if (count > 0 && !(count === 1 && parent === repo.base && subject === job.title && body.split(/\r?\n/).some((l) => l.trim() === `relay job ${job.id}`))) {
		const reset = await git(["reset", "--soft", repo.base]);
		if (reset.code !== 0) return { error: `git reset --soft failed in the job worktree of ${repo.key}: ${firstLine(reset.stderr)}` };
		const c = await git(["commit", "-q", "--no-verify", "--allow-empty", "-m", job.title, "-m", `relay job ${job.id}`], await identityEnv(ctx.run, repo.worktree));
		if (c.code !== 0) return { error: `git commit of the squashed job failed in ${repo.key}: ${firstLine(c.stderr || c.stdout)}` };
	}
	const sha = firstLine((await git(["rev-parse", "HEAD"])).stdout);
	return sha ? { sha } : { error: `no HEAD in the job worktree of ${repo.key}` };
}

/** The files a refused `git merge --ff-only` names (git lists them indented under "would be overwritten by merge"). */
export function overwrittenFiles(out: string): string[] {
	return out
		.split(/\r?\n/)
		.filter((l) => /^\s+\S/.test(l) && !/^\s*(Please|Aborting|hint:)/.test(l))
		.map((l) => l.trim());
}

/**
 * Local delivery of one accepted repo: one squashed commit, then `git merge --ff-only <sha>` in the lead's folder (the only
 * write there: no stash, reset, checkout or force). A refused fast-forward makes the job wait; a moved branch is rebased again.
 */
async function deliverLocal(job: Job, repo: RepoState, ctx: StepCtx, attempt: number): Promise<Outcome | undefined> {
	const to = repo.deliverTo!;
	if (ctx.stopped() || !ctx.isOwner()) return { kind: "stopped" };
	const sq = await squash(job, repo, ctx);
	if ("error" in sq) return { kind: "error", error: sq.error };
	ctx.save(job);
	const on = await currentBranch(ctx.run, to.folder);
	if (on !== to.branch) return { kind: "waiting", note: `your folder ${to.folder} has ${on ? `branch ${on}` : "a detached HEAD"} checked out, not ${to.branch}; check out ${to.branch} there, then relay_deliver ${job.id}`, wake: true };
	if (!(await isAncestor(ctx.run, to.folder, to.branch, sq.sha))) {
		// the branch moved since the rebase: rebase again
		if (attempt < 3) return { kind: "retry" };
		return { kind: "waiting", note: `${to.branch} in ${to.folder} keeps moving; relay retries`, wake: true };
	}
	const ff = await ctx.run("git", ["merge", "--ff-only", sq.sha], to.folder);
	if (ff.code !== 0) {
		const files = overwrittenFiles(`${ff.stderr}\n${ff.stdout}`);
		if (files.length) return { kind: "waiting", note: `your folder has conflicting uncommitted changes: ${files.join(", ")}`, wake: true };
		if (!(await isAncestor(ctx.run, to.folder, to.branch, sq.sha)) && attempt < 3) return { kind: "retry" };
		return { kind: "waiting", note: `git merge --ff-only in ${to.folder} failed: ${firstLine(ff.stderr || ff.stdout)}`, wake: true };
	}
	repo.merged = true;
	repo.deliveredSha = sq.sha;
	ctx.save(job);
	ctx.log("delivered", `${repo.key} -> ${to.folder} (${to.branch}) ${sq.sha.slice(0, 10)}`);
	return undefined;
}

export const deliverStep: Step = {
	name: "deliver",
	async run(job, ctx) {
		if (!ctx.isOwner()) {
			ctx.log("lost", "this lead no longer owns the job; not delivering");
			return "wait";
		}
		let out: Outcome = { kind: "retry" };
		for (let attempt = 1; out.kind === "retry"; attempt++) out = await deliverOnce(job, ctx, attempt);
		if (out.kind === "waiting") {
			// once per distinct note: a wake (the lead tells the user) or a notice
			const fresh = job.waiting?.note !== out.note;
			job.waiting = { note: out.note };
			ctx.save(job);
			if (fresh) {
				ctx.log("waiting", out.note);
				if (out.wake) ctx.wake(`relay job ${job.id} is waiting: ${out.note}\nTell the user; relay retries after your turns, and relay_deliver ${job.id} retries now.`);
				else ctx.notify(`relay job ${job.id} is waiting: ${out.note}`);
			}
			return "wait";
		}
		if (job.waiting) {
			delete job.waiting;
			ctx.save(job);
		}
		if (out.kind === "done") return "report";
		if (out.kind === "stopped") return ctx.isOwner() ? "report" : "wait"; // a lead that lost the job writes nothing
		if (out.kind === "amended") return backToWork(job, ctx, job.lastVerdict?.briefVersion ?? job.briefVersion);
		if (out.kind === "fix") {
			const next = await failRound(job, ctx, "Delivery needs a fix", out.reason);
			return next;
		}
		job.notes.push(`delivery stopped: ${out.error}`);
		ctx.save(job);
		ctx.log("delivery-stopped", out.error);
		ctx.wake(`relay job ${job.id}: delivery stopped: ${out.error}\nFix the cause, then relay_deliver ${job.id} retries.`);
		return "wait";
	},
};
