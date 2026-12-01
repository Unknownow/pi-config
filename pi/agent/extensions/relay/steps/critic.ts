/** relay_critic (S17, S24): one agents critic round on a brief before dispatch, counted per draft. */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ReviewResult } from "../../agents/api.ts";
import { checkBrief, parseBrief } from "../brief.ts";
import type { RelayConfig } from "../config.ts";
import { DRAFT_ID, draftDir, newId } from "../job.ts";
import { BRIEF_CRITERIA } from "../reviews.ts";
import type { CriticCall } from "../types.ts";
import { readCodeRange } from "./dispatch.ts";

export interface CriticDeps {
	cfg: RelayConfig;
	/** `<job root>`; drafts live in `<root>/drafts/<draft>/`. */
	root: string;
	/** Agents `runCritic` with relay's settings (Engine.critic). */
	critic: (req: CriticCall) => Promise<ReviewResult>;
	cwd: string;
}

export interface CriticResult {
	draft: string;
	round: number;
	/** The findings text, or the reason nothing ran. */
	text: string;
	ran: boolean;
	counts?: { blocker: number; major: number; minor: number; locked: number; authority: number };
}

const lastSegment = (s: string) => s.split("\\").join("/").replace(/\/+$/, "").split("/").pop()!.toLowerCase();

/** Code map entries that point at a missing file or past its end, in the lead's repo `cwd`. Entries of other repos (by last path segment, as scoped Files globs) are skipped. */
export function codeMapProblems(brief: string, cwd: string): string[] {
	const p = parseBrief(brief);
	if ("errors" in p || !p.codeMap?.length) return [];
	const here = path.basename(cwd).toLowerCase();
	const first = p.targets[0] ? lastSegment(p.targets[0].repo) : undefined;
	const out: string[] = [];
	for (const e of p.codeMap) {
		if ((e.repo === undefined ? first : lastSegment(e.repo)) !== here) continue;
		const r = readCodeRange(cwd, e.path, e.start, e.end);
		if ("problem" in r) out.push(`${e.repo ? `${e.repo}: ` : ""}${e.path}:${e.start}-${e.end} ${r.problem}`);
	}
	return out;
}

/** Rounds already saved for a draft. */
export function draftRounds(root: string, draft: string): number {
	try {
		return fs.readdirSync(path.join(draftDir(root, draft), "critic")).filter((f) => /^round-\d+\.md$/.test(f)).length;
	} catch {
		return 0;
	}
}

/**
 * One critic round. A call without `draft` starts a new draft; a call with one continues it and counts its round, whatever the title says.
 * At `caps.critic` the critic does not run. Each round's cost (`weightedCost`, failed tries included) is saved as `critic/round-N.json`;
 * dispatch with the draft id adds it to the job's tokens.
 */
export async function criticRound(d: CriticDeps, brief: string, draft?: string): Promise<CriticResult | { error: string }> {
	if (draft !== undefined && !DRAFT_ID.test(draft)) return { error: `unknown draft "${draft}"` };
	const id = draft ?? newId("d", (x) => fs.existsSync(draftDir(d.root, x)));
	const done = draftRounds(d.root, id);
	if (done >= d.cfg.caps.critic) return { draft: id, round: done, ran: false, text: `cap reached (${done} critic rounds on draft ${id}); decide and log: dispatch with overrides for any locked decision you keep against a finding` };
	const parsed = checkBrief(brief);
	const problems = codeMapProblems(brief, d.cwd);
	const incomplete = [
		"errors" in parsed ? `\nThe brief is incomplete (relay_dispatch will refuse it): ${parsed.errors.join("; ")}` : "",
		problems.length ? `\nThe Code map has entries that do not exist in the lead's checkout: ${problems.join("; ")}` : "",
	].join("");
	const round = done + 1;
	const call: CriticCall = { document: brief, criteria: `${BRIEF_CRITERIA}\nThis is draft ${id}, round ${round} of ${d.cfg.caps.critic}.${incomplete}`, cwd: d.cwd };
	let res = await d.critic(call);
	let cost = res.weightedCost;
	if (!res.ok) {
		res = await d.critic(call);
		cost += res.weightedCost;
	}
	const dir = path.join(draftDir(d.root, id), "critic");
	fs.mkdirSync(dir, { recursive: true });
	if (!res.ok) {
		// a failed round is not a round, but what it cost still counts
		const failed = path.join(dir, `failed-${round}.json`);
		const before = fs.existsSync(failed) ? Number(JSON.parse(fs.readFileSync(failed, "utf8")).weightedCost) || 0 : 0;
		fs.writeFileSync(failed, JSON.stringify({ weightedCost: before + cost }));
		return { error: `the critic failed twice (draft ${id}; pass it back to retry): ${res.error ?? "no output"}` };
	}
	fs.writeFileSync(path.join(dir, `round-${round}.md`), `${res.text}\n`);
	fs.writeFileSync(path.join(dir, `round-${round}.json`), JSON.stringify({ weightedCost: cost, model: res.model }));
	fs.writeFileSync(path.join(draftDir(d.root, id), "brief.md"), brief);
	const f = res.findings;
	const tagged = (t: string) => f.filter((x) => x.head.toLowerCase().includes(`[${t}]`)).length;
	return { draft: id, round, ran: true, text: res.text, counts: { blocker: f.filter((x) => x.severity === "blocker").length, major: f.filter((x) => x.severity === "major").length, minor: f.filter((x) => x.severity === "minor").length, locked: tagged("locked"), authority: tagged("authority") } };
}
