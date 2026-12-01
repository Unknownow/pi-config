/** Steps "report" and "cleanup" (S20). */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseBrief } from "../brief.ts";
import { parseFindings } from "../../shared/findings.ts";
import { isLocal, localJob, removeDeliveredSet } from "../delivery.ts";
import type { Job } from "../job.ts";
import type { Step, StepCtx } from "../types.ts";

/** How the job ended, for the event and the first line of the notice. */
export function howEnded(job: Job): "delivered" | "stopped" | "failed" {
	if (job.state === "done") return "delivered";
	return job.state === "failed" ? "failed" : "stopped";
}

function minors(dir: string, round: number): string[] {
	try {
		const text = fs.readFileSync(path.join(dir, "judge", `round-${round}.md`), "utf8");
		return parseFindings(text)
			.filter((f) => f.severity === "minor")
			.map((f) => `- ${f.head}`);
	} catch {
		return [];
	}
}

/** report.md: Approvals, Overrides, Done-when with evidence, Decision log, open minor findings, PR and merge state (or why the job stopped). */
export function buildReport(job: Job, brief: string, dir: string): string {
	const parsed = parseBrief(brief);
	const done = "errors" in parsed ? [] : (parsed.sections["Done when"] ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[-*]\s/.test(l));
	const out: string[] = [`# Report: ${job.title}`, `Job ${job.id} - ${howEnded(job)}${job.endReason ? ` - ${job.endReason}` : ""}`, ""];

	out.push("## Approvals");
	const sensitive = job.approvals.filter((x) => x.category !== "tests");
	if (sensitive.length === 0) out.push("None: no sensitive action was approved.");
	for (const a of sensitive.filter((x) => !x.followup)) out.push(`- [${a.category}] ${a.item} - by ${a.by} (${a.reason}) at ${a.at}`);
	const extraRuns = job.approvals.filter((x) => x.category === "tests" && !x.followup).reduce((n, a) => n + Number(/^(\d+) more runs?$/i.exec(a.item.trim())?.[1] ?? 0), 0);
	if (job.approvals.some((x) => x.category === "tests")) out.push(`Extra test runs approved: ${extraRuns}`);
	out.push("");

	out.push("## Overrides");
	if (job.overrides.length === 0) out.push("None.");
	for (const o of job.overrides) out.push(`- ${o.decision}: overridden for finding "${o.finding}" - ${o.reason}`);
	out.push("");

	out.push("## Done when");
	const v = job.lastVerdict;
	const evidence = v ? `judge ${v.verdict} in round ${v.round} on brief version ${v.briefVersion} (judge/round-${v.round}.md)` : "no judge verdict";
	for (const d of done) out.push(`${d} - ${evidence}`);
	if (job.doneSummary) out.push("", `Worker's summary: ${job.doneSummary}`);
	out.push("");

	out.push("## Decision log");
	out.push(`- judge rounds: ${v?.round ?? 0}; escalated rounds: ${job.escalated}; re-plans: ${job.replans}`);
	out.push(`- budget used: ${Math.round(job.used.wallMs / 60_000)} min, ${job.used.tokens} weighted tokens`);
	for (const n of job.notes) out.push(`- ${n}`);
	out.push("");

	out.push("## Open minor findings");
	const m = v ? minors(dir, v.round) : [];
	out.push(...(m.length ? m : ["None."]));
	out.push("");

	out.push("## State");
	for (const r of job.repos) {
		if (isLocal(r)) {
			const to = r.deliverTo!;
			out.push(`- ${r.key}: ${r.deliveredSha ? `delivered to ${to.folder} (${to.branch}), commit ${r.deliveredSha.slice(0, 10)}` : `not delivered (local delivery to ${to.folder}, ${to.branch})`}${r.passedViaRebase ? ", passed via rebase" : ""}`);
			continue;
		}
		const bits = [`${r.key}: ${r.target}`, r.pr ? `PR ${r.pr}` : r.remoteBranch ? `branch ${r.remoteBranch} pushed, no PR` : "not pushed", r.merged ? "merged" : "not merged", r.passedViaRebase ? "passed via rebase" : ""].filter(Boolean);
		out.push(`- ${bits.join(", ")}`);
	}
	if (!job.repos.length) out.push("- no repos (the job ended before its set was created)");
	for (let n = 1; n <= (job.followups ?? 0); n++) {
		out.push("", `## Follow-up ${n}`, job.followupTexts?.[n - 1] ?? "(no text recorded)", "", "Approvals:");
		const own = job.approvals.filter((a) => a.followup === n);
		if (!own.length) out.push("None.");
		for (const a of own) out.push(`- [${a.category}] ${a.item} - by ${a.by} (${a.reason}) at ${a.at}`);
		if (n === job.followups) out.push("", v ? `Result: judge ${v.verdict} in round ${v.round} (judge/round-${v.round}.md)` : "Result: no judge verdict for this follow-up.");
	}
	return `${out.join("\n")}\n`;
}

export const reportStep: Step = {
	name: "report",
	async run(job, ctx) {
		if (job.state !== "failed" && job.state !== "stopped") job.state = "done";
		const text = buildReport(job, ctx.brief(), ctx.dir);
		const file = path.join(ctx.dir, "report.md");
		fs.writeFileSync(file, text);
		// a job that was waiting for the lead's folder and then stopped or failed waits no more
		delete job.waiting;
		ctx.save(job);
		const how = howEnded(job);
		const merged = job.repos.filter((r) => r.merged).length;
		ctx.wake(`relay job ${job.id} ${how}: ${job.title}\n${job.endReason ?? `${merged}/${job.repos.length} repo(s) ${localJob(job) ? "delivered locally" : "merged"}${job.repos.some((r) => r.pr) ? ", PR " + job.repos.filter((r) => r.pr).map((r) => r.pr).join(", ") : ""}`}\nReport: ${file}`);
		return "cleanup";
	},
};

export const cleanupStep: Step = {
	name: "cleanup",
	async run(job, ctx) {
		await ctx.stopWorker();
		const delivered = job.state === "done";
		const allMerged = job.repos.length > 0 && job.repos.every((r) => r.merged);
		if (delivered && allMerged) {
			// a local delivery's set is removed with force only once every squashed commit is on the lead's branch; its job branches are deleted then
			const r = await removeDeliveredSet(ctx.run, ctx.wt, job.set, job.repos);
			if (r.note) {
				job.notes.push(r.note);
				ctx.notify(`relay job ${job.id}: ${r.removed ? `set removed, ${r.note}` : r.note}`);
			}
		} else if (delivered) {
			job.notes.push(`set ${job.set} kept until the PR merges`);
		}
		ctx.save(job);
		ctx.log("cleanup", delivered ? (allMerged ? "set removed" : "set kept until the PR merges") : "set kept");
		return "end";
	},
};
