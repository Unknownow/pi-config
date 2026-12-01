/**
 * `relay_finish`: after local deliveries, brings the lead's branch to the repo's default branch in one pull request
 * (relay.json `delivery.finish: "pr"`), or only summarises it (`"manual"`). It never merges the PR, never pushes the
 * default branch or a protected branch, and never resets: on the default branch it pushes a new `relay/<date>-<n>` branch.
 */

import { type RelayConfig, repoPolicy } from "./config.ts";
import { currentBranch, defaultBranch, isLocal } from "./delivery.ts";
import { type Job, listJobs } from "./job.ts";
import { pushProblem, type GateRequest } from "../shared/git/push-guard.ts";
import { originRepo } from "../shared/git/merge-gate.ts";
import type { Run } from "./sh.ts";

export interface FinishDeps {
	run: Run;
	cfg: RelayConfig;
	/** The job store (`<git common dir>/pi/relay`): the delivered jobs are read from there. */
	root: string;
	/** The lead's checkout of the repo. */
	folder: string;
	/** Jobs of this session that still run or deliver into the folder (Engine.busyFor). */
	busy: string[];
	now?: () => Date;
}

const first = (s: string) => s.trim().split(/\r?\n/)[0] ?? "";
const slash = (p: string) => p.split("\\").join("/").replace(/\/+$/, "").toLowerCase();

/** The jobs whose squashed commit (deliveredSha) is one of `shas`, delivered into `folder`. */
function deliveredJobs(root: string, folder: string, shas: Set<string>): { job: Job; sha: string }[] {
	const out: { job: Job; sha: string }[] = [];
	for (const { job } of listJobs(root)) {
		const r = job.repos.find((x) => isLocal(x) && x.deliveredSha && shas.has(x.deliveredSha) && slash(x.deliverTo!.folder) === slash(folder));
		if (r) out.push({ job, sha: r.deliveredSha! });
	}
	return out;
}

/** A free `relay/<yyyy-mm-dd>-<n>` name: no local branch and no branch on origin has it. */
async function freeName(run: Run, folder: string, day: string): Promise<string> {
	for (let n = 1; ; n++) {
		const name = `relay/${day}-${n}`;
		if ((await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], folder)).code === 0) continue;
		if ((await run("git", ["ls-remote", "--exit-code", "--heads", "origin", name], folder)).code === 0) continue;
		return name;
	}
}

export async function finish(d: FinishDeps): Promise<{ text: string; url?: string } | { error: string }> {
	const { run, folder } = d;
	if (d.busy.length) return { error: `jobs of this session still run or deliver into ${folder}; finish after they are done:\n- ${d.busy.join("\n- ")}` };
	const branch = await currentBranch(run, folder);
	if (!branch) return { error: `${folder} has a detached HEAD` };
	const fetch = await run("git", ["fetch", "origin"], folder);
	if (fetch.code !== 0) return { error: `git fetch origin failed in ${folder}: ${first(fetch.stderr)}` };
	const def = await defaultBranch(run, folder);
	if (!def) return { error: `${folder}: no origin/HEAD, origin/main or origin/master to finish into` };
	const log = await run("git", ["log", "--reverse", "--format=%H%x09%s", `origin/${def}..refs/heads/${branch}`], folder);
	if (log.code !== 0) return { error: `git log failed in ${folder}: ${first(log.stderr)}` };
	const commits = log.stdout
		.split(/\r?\n/)
		.filter(Boolean)
		.map((l) => ({ sha: l.slice(0, l.indexOf("\t")), subject: l.slice(l.indexOf("\t") + 1) }));
	const jobs = deliveredJobs(d.root, folder, new Set(commits.map((c) => c.sha)));
	const commitLines = commits.map((c) => `- ${c.sha.slice(0, 10)} ${c.subject}`);
	const jobLines = jobs.map((j) => `- ${j.job.id}: ${j.job.title} (commit ${j.sha.slice(0, 10)})`);
	if (!commits.length) return { text: `relay_finish: ${branch} in ${folder} has no commits ahead of origin/${def}; nothing to finish.` };
	const summary = `${branch} in ${folder}: ${commits.length} commit(s) ahead of origin/${def}\n${commitLines.join("\n")}\nJobs:\n${jobLines.join("\n") || "- (none of relay's)"}`;
	if (d.cfg.delivery.finish === "manual") return { text: `relay_finish (manual): ${summary}\nReport this to the user; nothing was pushed.` };

	// finish "pr": push a branch that is not the default branch, then one PR into the default branch
	const protectedBranches = repoPolicy(d.cfg, folder).protectedBranches;
	const onDefault = branch === def;
	if (!onDefault && protectedBranches.includes(branch)) return { error: `${branch} is a protected branch; relay_finish pushes only a branch of its own or your worktree's branch` };
	let head = branch;
	if (onDefault) {
		head = await freeName(run, folder, (d.now?.() ?? new Date()).toISOString().slice(0, 10));
		// a new branch at the local head; nothing is checked out or reset
		const b = await run("git", ["branch", head, `refs/heads/${branch}`], folder);
		if (b.code !== 0) return { error: `git branch ${head} failed in ${folder}: ${first(b.stderr)}` };
	}
	const args = ["push", "origin", `refs/heads/${head}:refs/heads/${head}`];
	const gates: GateRequest[] = [];
	const problem = pushProblem(`git ${args.join(" ")}`, { branch, protectedBranches, gates });
	if (problem || head === def || gates.some((g) => g.kind === "protected-push" || g.kind === "merge")) return { error: `push of ${head} refused: ${problem ?? "the default or a protected branch"}` };
	const push = await run("git", args, folder);
	if (push.code !== 0) return { error: `git push origin ${head} failed: ${first(push.stderr || push.stdout)}` };
	const cleanup = onDefault ? `\nYour local ${def} keeps these commits; after the PR is squash-merged, git pull would conflict. Once it is merged and the user confirms, run: git -C ${folder} fetch origin && git -C ${folder} reset --keep origin/${def}` : "";
	const slug = await originRepo((c, a, w) => run(c, a, w), folder);
	if (!slug) return { text: `relay_finish: pushed ${head}; origin is not GitHub, so no PR was opened: open one from ${head} into ${def} by hand.\n${summary}${cleanup}` };
	let url = "";
	const view = await run("gh", ["pr", "view", head, "-R", slug, "--json", "url,state"], folder);
	if (view.code === 0) {
		try {
			const j = JSON.parse(view.stdout);
			if (j.state === "OPEN") url = String(j.url);
		} catch {
			// open a new one below
		}
	}
	if (!url) {
		const titles = jobs.map((j) => j.job.title);
		const title = (titles.length === 1 ? titles[0] : titles.length ? `relay: ${titles.length} jobs: ${titles.join("; ")}` : `relay: ${head} (${commits.length} commits)`).slice(0, 120);
		const body = `Jobs delivered by relay:\n${jobLines.join("\n") || "- (none)"}\n\nCommits:\n${commitLines.join("\n")}\n\nOpened by relay_finish.`;
		const create = await run("gh", ["pr", "create", "-R", slug, "--base", def, "--head", head, "--title", title, "--body", body], folder);
		if (create.code !== 0) return { error: `pushed ${head}, but gh pr create failed: ${first(create.stderr || create.stdout)}` };
		url = create.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
	}
	return { url, text: `relay_finish: PR ${url} from ${head} into ${def}.\n${summary}\nMerging needs the user's confirmation: ask them, then gh pr merge ${url} --squash.${cleanup}` };
}
