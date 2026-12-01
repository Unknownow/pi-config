/** Step "dispatch": moves the lead's edits into a new set and starts the worker (S16 steps 4-9). */

import * as fs from "node:fs";
import * as path from "node:path";
import { type CodeMapEntry, parseBrief } from "../brief.ts";
import { repoPolicy } from "../config.ts";
import { deliveryMode, isLocal, localTargetProblem } from "../delivery.ts";
import { snapshotByRepo, writeFilesGuard } from "../files.ts";
import { gitOut } from "../sh.ts";
import { applySnapshot, dropSnapshotBranch, revertSnapshotted, snapshotEdits } from "../snapshot.ts";
import type { Job, RepoState } from "../job.ts";
import type { Step, StepCtx } from "../types.ts";

export const fwd = (p: string) => p.split("\\").join("/").replace(/\/+$/, "");
export const same = (a: string, b: string) => fwd(a).toLowerCase() === fwd(b).toLowerCase();

/** The repo top level a Targets key names: an existing folder (absolute, or relative to the lead's cwd), or the name of the lead's repo or of one of its added folders. */
export async function resolveRepo(ctx: Pick<StepCtx, "run" | "leadCwd" | "folders">, key: string): Promise<string | undefined> {
	const candidates = [path.isAbsolute(key) ? key : path.resolve(ctx.leadCwd, key), ...[ctx.leadCwd, ...ctx.folders()].filter((f) => path.basename(f).toLowerCase() === key.toLowerCase())];
	for (const c of candidates) {
		if (!fs.existsSync(c)) continue;
		const top = await ctx.run("git", ["rev-parse", "--show-toplevel"], c);
		if (top.code === 0 && top.stdout.trim()) return fwd(top.stdout.trim());
	}
	return undefined;
}

/** The "Workspace" section of a worker prompt: every repo of the job (worktree, branch, target, base) and its rules files by path and size. Built from `job.repos`, so repos added mid-job are in it. */
export function workspaceSection(job: Job): string {
	const lines = job.repos.map((r) => {
		const rules = ["AGENTS.md", "CLAUDE.md"].flatMap((f) => {
			try {
				const p = path.join(r.worktree, f);
				return fs.statSync(p).isFile() ? [`${fwd(p)} (${fs.statSync(p).size} bytes)`] : [];
			} catch {
				return [];
			}
		});
		return `- ${r.key}: worktree ${r.worktree}, branch ${r.branch}, target ${r.target}, base ${r.base}${rules.length ? `\n  rules files (read them before changing this repo): ${rules.join(", ")}` : ""}`;
	});
	return `## Workspace

This job's repos; change files only in these worktrees.
${lines.join("\n")}`;
}

/** Lines `start`-`end` of `rel` under `root` (numbered `NNNN| `), or why they cannot be shown: a missing file (or one outside `root`), or a range past the end. */
export function readCodeRange(root: string, rel: string, start: number, end: number): { lines: string[] } | { problem: string } {
	const full = path.resolve(root, rel);
	const inside = path.relative(path.resolve(root), full);
	if (inside.startsWith("..") || path.isAbsolute(inside)) return { problem: "(not found)" };
	let text: string;
	try {
		if (!fs.statSync(full).isFile()) return { problem: "(not found)" };
		text = fs.readFileSync(full, "utf8");
	} catch {
		return { problem: "(not found)" };
	}
	const all = text.split(/\r?\n/);
	if (all.at(-1) === "") all.pop();
	if (end > all.length) return { problem: `(file has ${all.length} lines)` };
	return { lines: all.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(4)}| ${l}`) };
}

/** The repo of `job` a Code map prefix names (its key or the key's folder name, case-insensitive, as a scoped Files glob); no prefix: the first repo. */
function codeMapRepo(job: Job, prefix: string | undefined): RepoState | undefined {
	if (prefix === undefined) return job.repos[0];
	const slash = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	const r = slash(prefix);
	return job.repos.find((x) => {
		const k = slash(x.key);
		return r === k || r === k.slice(k.lastIndexOf("/") + 1);
	});
}

/** The "Code map (preloaded)" block: each entry's lines, read from its repo's worktree now. */
export function codeMapBlock(job: Job, entries: CodeMapEntry[]): string {
	const parts = entries.map((e) => {
		const head = `### ${e.path}:${e.start}-${e.end}${e.note ? ` ${e.note}` : ""}`;
		const repo = codeMapRepo(job, e.repo);
		if (!repo) return `${head}\n(repo ${e.repo} not in this job)`;
		const r = readCodeRange(repo.worktree, e.path, e.start, e.end);
		return `${head}${job.repos.length > 1 ? ` (${repo.key})` : ""}\n${"problem" in r ? r.problem : r.lines.join("\n")}`;
	});
	return `## Code map (preloaded)

The lead read these ranges from your worktree; read from here instead of opening the files again.

${parts.join("\n\n")}`;
}

/** The first prompt of a worker session: its rules, the job, the current brief; `extra` says why the session is new (a restart, a re-plan, a follow-up). */
export function workerPrompt(ctx: Pick<StepCtx, "relayDir" | "brief">, job: Job, extra?: string): string {
	const rules = fs.readFileSync(path.join(ctx.relayDir, "prompts", "worker.md"), "utf8");
	const p = parseBrief(ctx.brief());
	const version = "errors" in p ? job.briefVersion : p.version;
	job.workerVersion = version;
	const block = !("errors" in p) && p.codeMap?.length ? `\n\n${codeMapBlock(job, p.codeMap)}` : "";
	return `${rules}

# Your job (brief version ${version})

Work in ${job.cwd}. Finish with report_done.

${workspaceSection(job)}
${extra ? `
${extra}
` : ""}
${ctx.brief()}${block}`;
}

/** The lead's added folders that are Targets (W1 `folders`), and the repos' own mains. */
export const dispatchStep: Step = {
	name: "dispatch",
	async run(job, ctx) {
		const fail = async (why: string) => {
			job.endReason = why;
			job.state = "failed";
			ctx.save(job);
			return "report" as const;
		};
		const parsed = parseBrief(ctx.brief());
		if ("errors" in parsed) return fail(`brief unreadable: ${parsed.errors.join("; ")}`);
		const tops: { key: string; main: string; target: string; local: boolean; head?: string }[] = [];
		for (const t of parsed.targets) {
			const main = await resolveRepo(ctx, t.repo);
			if (!main) return fail(`Targets: "${t.repo}" is not a git repo (a folder, or the name of the lead's repo or an added folder)`);
			// local delivery: the set starts at the head of the branch checked out in the lead's folder (engine.dispatch checked it; a queued job checks again)
			const local = (await deliveryMode(ctx.run, ctx.cfg, main, parsed.authority.merge)) === "local";
			if (local) {
				const problem = await localTargetProblem(ctx.run, t.repo, main, t.branch);
				if (problem) return fail(problem);
			}
			const head = local ? await gitOut(ctx.run, main, ["rev-parse", "--verify", `refs/heads/${t.branch}`]).catch(() => "") : undefined;
			if (local && !head) return fail(`Targets: branch ${t.branch} not found in ${t.repo}`);
			tops.push({ key: t.repo, main, target: t.branch, local, ...(head ? { head } : {}) });
		}

		// a stacked job starts each repo at the head of its predecessor's pushed branch (D17); a merged predecessor means a plain start
		const stacked = new Map<string, NonNullable<RepoState["stackedOn"]>>();
		const pred = job.dependsOn ? ctx.job(job.dependsOn) : undefined;
		if (job.dependsOn && !pred) return fail(`Depends on: job ${job.dependsOn} was not found`);
		for (const t of tops) {
			const pr = pred?.repos.find((x) => same(x.main, t.main));
			if (!pred || !pr || pr.merged || (pr.mergedBefore && !pr.remoteBranch)) continue;
			if (isLocal(pr) !== t.local) return fail(`Depends on: predecessor ${pred.id} is delivered ${isLocal(pr) ? "locally" : "remotely"} in ${t.key} and this job ${t.local ? "locally" : "remotely"}; dispatch it after ${pred.id} is delivered`);
			if (t.local) {
				// a local predecessor has no pushed branch: the dependent starts at the head of its local job branch
				const head = await gitOut(ctx.run, t.main, ["rev-parse", "--verify", `refs/heads/${pr.branch}`]).catch(() => "");
				if (!head) return fail(`Depends on: the job branch ${pr.branch} of predecessor ${pred.id} was not found in ${t.key}`);
				stacked.set(t.main, { job: pred.id, branch: pr.branch, head });
				continue;
			}
			// never a quiet plain start: the dependent would not sit on its predecessor's work
			if (!pr.remoteBranch || !pr.remotePushed) return fail(`Depends on: predecessor ${pred.id} has not pushed its branch for ${t.key}`);
			await ctx.run("git", ["fetch", "origin"], t.main);
			const head = await gitOut(ctx.run, t.main, ["rev-parse", `origin/${pr.remoteBranch}`]).catch(() => "");
			if (!head) return fail(`Depends on: origin/${pr.remoteBranch} of predecessor ${pred.id} was not found in ${t.key}`);
			stacked.set(t.main, { job: pred.id, branch: pr.remoteBranch, head });
		}

		// 4: snapshot the lead's edits in each Target repo
		const snaps = new Map<string, Awaited<ReturnType<typeof snapshotEdits>>>();
		for (const t of tops) snaps.set(t.main, await snapshotEdits(ctx.run, t.main, job.id));
		const dropSnaps = async () => {
			for (const t of tops) if (snaps.get(t.main)) await dropSnapshotBranch(ctx.run, t.main, job.id);
		};

		// 5: the set
		const bases: Record<string, string> = {};
		for (const t of tops) {
			const st = stacked.get(t.main);
			bases[t.main] = t.local ? (st?.head ?? t.head!) : `origin/${st?.branch ?? t.target}`;
		}
		const lead = ctx.folders().map(fwd);
		const folders = lead.filter((f) => tops.some((t) => same(t.main, f)));
		const reply = await ctx.wt.create({ name: job.set, bases, ...(folders.length ? { folders } : {}) });
		if ("error" in reply) {
			await dropSnaps();
			return fail(`could not create the set: ${reply.error}`);
		}
		job.cwd = reply.cwd;

		// 6: base and branch per repo
		const repos: RepoState[] = [];
		for (const t of tops) {
			const entry = reply.repos.find((r) => same(r.top, t.main));
			if (!entry) {
				await dropSnaps();
				await ctx.wt.remove({ name: job.set, force: true });
				return fail(`the set has no worktree for ${t.key}`);
			}
			const st = stacked.get(t.main);
			const sha = st ? st.head : t.local ? t.head! : await gitOut(ctx.run, t.main, ["rev-parse", `origin/${t.target}`]).catch(() => "");
			const delivery = t.local ? { delivery: "local" as const, deliverTo: { folder: t.main, branch: t.target } } : { delivery: "remote" as const };
			repos.push({ key: t.key, main: t.main, worktree: fwd(entry.cwd), target: t.target, base: sha, branch: reply.branch, ...delivery, ...(st ? { stackedOn: st } : {}), ...(snaps.get(t.main) ? { leadEdits: snaps.get(t.main)! } : {}) });
		}
		job.repos = repos;
		ctx.save(job);

		// 7: apply the snapshots as the first job commit
		for (const r of repos) {
			if (!r.leadEdits) continue;
			const ap = await applySnapshot(ctx.run, r.worktree, r.leadEdits.sha);
			if (!ap.ok) {
				await ctx.wt.remove({ name: job.set, force: true });
				await dropSnaps();
				job.repos = [];
				return fail(`the lead's edits do not apply on ${isLocal(r) ? r.target : `origin/${r.target}`} (${ap.conflicts.join(", ") || ap.error}); commit or rebase them first. The edits are untouched.`);
			}
		}

		// 8: revert the lead's checkout, only now
		for (const r of repos) {
			if (!r.leadEdits) continue;
			const rev = await revertSnapshotted(ctx.run, r.main, r.leadEdits);
			if (rev.skipped.length) job.notes.push(`lead checkout ${r.key}: left as is: ${rev.skipped.map((s) => `${s.path} (${s.reason})`).join("; ")}`);
		}

		// the worker guard's facts
		const sensitive = [...new Set(repos.flatMap((r) => repoPolicy(ctx.cfg, r.main).sensitivePaths))];
		fs.writeFileSync(path.join(ctx.dir, "guard.json"), JSON.stringify({ sensitivePaths: sensitive }, null, 2));
		// ## Files: the brief's globs plus the paths of the lead's snapshot commit (the worker did not change those)
		writeFilesGuard(ctx.dir, parsed.sections.Files !== undefined ? (parsed.files ?? []) : undefined, snapshotByRepo(repos));

		// 9: the worker
		job.state = "working";
		ctx.save(job);
		await ctx.startWorker(job, { prompt: workerPrompt(ctx, job) });
		ctx.log("dispatch", `set ${job.set}, ${repos.length} repo(s) (${repos.map((r) => `${r.key}: ${isLocal(r) ? `local to ${r.target}` : "remote"}`).join(", ")}), worker started${stacked.size ? `, stacked on job ${job.dependsOn}` : ""}`);
		return "work";
	},
};
