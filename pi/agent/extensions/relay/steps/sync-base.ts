/** A worker may rebase its branch itself: onto a newer upstream (origin/<target>, or the lead's branch in local delivery), or --onto the target after its stacked predecessor merged.
 * syncBase moves repo.base (and the stack) to where the branch now sits, so the judge diff, the Files check,
 * the overlap check and the restack do not count or replay upstream commits as the job's own. */
import { isLocal } from "../delivery.ts";
import { type RepoState, stackState } from "../job.ts";
import type { StepCtx } from "../types.ts";

const first = (s: string) => s.split(/\r?\n/)[0]?.trim() ?? "";

/**
 * The refs a repo is delivered against: `target` is the lead's branch (`deliverTo.branch`) in local delivery and `origin/<target>`
 * otherwise; `upstream` is the predecessor's branch while a stacked repo's predecessor is open, else `target`.
 */
export function upstreamOf(repo: RepoState, ctx: Pick<StepCtx, "job">): { target: string; upstream: string; stack: "none" | "open" | "merged" } {
	const stack = stackState(repo, repo.stackedOn ? ctx.job(repo.stackedOn.job) : undefined);
	const local = isLocal(repo);
	const target = local ? repo.deliverTo!.branch : `origin/${repo.target}`;
	const open = stack === "open" ? (local ? repo.stackedOn!.branch : `origin/${repo.stackedOn!.branch}`) : undefined;
	return { target, upstream: open ?? target, stack };
}

export async function syncBase(repo: RepoState, ctx: StepCtx, up = upstreamOf(repo, ctx)): Promise<void> {
	// a follow-up diffs against its own start, which the worker's rebases do not move
	if (repo.followBase) return;
	const git = (...args: string[]) => ctx.run("git", args, repo.worktree);
	const isAncestor = async (a: string, b: string) => (await git("merge-base", "--is-ancestor", a, b)).code === 0;
	const stack = up.stack;
	if (stack === "merged" && !(await isAncestor(repo.stackedOn!.head, "HEAD"))) {
		// the branch no longer carries the predecessor's commits: it was rebased --onto the target already
		const mb = first((await git("merge-base", "HEAD", up.target)).stdout);
		if (!mb) return;
		repo.base = mb;
		delete repo.stackedOn;
		if (!isLocal(repo)) repo.retarget = true;
		return;
	}
	const mb = first((await git("merge-base", "HEAD", up.upstream)).stdout);
	if (!mb || mb === repo.base || !(await isAncestor(repo.base, mb))) return;
	repo.base = mb;
	if (stack === "open") repo.stackedOn!.head = mb;
}

/** The diff base of a follow-up: its start (`followBase`) while the branch carries no newer upstream. After the worker
 * merged or rebased onto a newer origin/<target>, it is the tree of followBase merged with that upstream (`git merge-tree`),
 * so the judge diff and the Files check count only the follow-up's own edits, not the upstream files it took in. */
export async function followDiffBase(repo: RepoState, ctx: StepCtx, up = upstreamOf(repo, ctx)): Promise<string> {
	const fb = repo.followBase ?? repo.base;
	const git = (...args: string[]) => ctx.run("git", args, repo.worktree);
	const mb = first((await git("merge-base", "HEAD", up.upstream)).stdout);
	if (!mb || (await git("merge-base", "--is-ancestor", mb, fb)).code === 0) return fb;
	// exit 1 is a merge with conflicts: the tree still holds markers there, so those files count as the follow-up's (its resolution)
	const mt = await git("merge-tree", "--write-tree", fb, mb);
	const tree = first(mt.stdout);
	return (mt.code === 0 || mt.code === 1) && /^[0-9a-f]{40,64}$/.test(tree) ? tree : fb;
}
