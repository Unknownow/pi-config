/** The run_tests cap: counting runs and reading the lead's approvals (pure apart from file access; no pi imports). */

import * as fs from "node:fs";
import * as path from "node:path";

export const BASE_CAP = 10;
const MORE = /^(\d+) more runs?$/i;

/** Extra runs granted by approvals: the sum of N over `{category: "tests", item: "<N> more runs"}`. */
export function extraRuns(approvals: unknown): number {
	if (!Array.isArray(approvals)) return 0;
	let sum = 0;
	for (const a of approvals) {
		if (a?.category !== "tests" || typeof a.item !== "string") continue;
		const m = MORE.exec(a.item.trim());
		if (m && Number(m[1]) > 0) sum += Number(m[1]);
	}
	return sum;
}

/** Whether this process is a relay worker with a job folder. */
export const isWorker = (env: NodeJS.ProcessEnv = process.env) => env.RELAY_ROLE === "worker" && !!env.RELAY_JOB_DIR;

export interface CapState {
	used: number;
	allowed: number;
}

/**
 * Counts runs. In a relay worker the count lives in `<jobDir>/habits-tests.json` (a restart keeps it) and the cap
 * grows with the job's approvals, re-read on every check; elsewhere it is in memory and `reset` clears it.
 */
export class Cap {
	private memory = 0;
	private readonly jobDir?: string;

	constructor(jobDir?: string) {
		this.jobDir = jobDir;
	}

	get worker(): boolean {
		return !!this.jobDir;
	}

	state(): CapState {
		if (!this.jobDir) return { used: this.memory, allowed: BASE_CAP };
		let used = 0;
		let approvals: unknown;
		try {
			const n = JSON.parse(fs.readFileSync(path.join(this.jobDir, "habits-tests.json"), "utf8"))?.used;
			if (Number.isInteger(n) && n > 0) used = n;
		} catch {
			// no count yet
		}
		try {
			approvals = JSON.parse(fs.readFileSync(path.join(this.jobDir, "job.json"), "utf8"))?.approvals;
		} catch {
			// no job.json: base cap
		}
		return { used, allowed: BASE_CAP + extraRuns(approvals) };
	}

	/** Counts one run that starts now. */
	start(): void {
		if (!this.jobDir) {
			this.memory++;
			return;
		}
		const file = path.join(this.jobDir, "habits-tests.json");
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ used: this.state().used + 1 }));
		fs.renameSync(tmp, file);
	}

	/** A new user prompt: the in-memory count starts again. A relay job's count never resets. */
	reset(): void {
		if (!this.jobDir) this.memory = 0;
	}

	/** The block text when the cap is reached, else undefined. */
	problem(): string | undefined {
		const { used, allowed } = this.state();
		if (used < allowed) return undefined;
		if (this.jobDir) return `test-run cap reached (${used} of ${allowed}): call ask_lead with approval {category: "tests", item: "<N> more runs", why: "<which tests, why more runs are needed>"}. If ask_lead refuses the category, or you do not need more runs, report_done and list what is unverified.`;
		return `test-run cap reached (${used} of ${allowed}): stop running tests and report to the user what is unverified.`;
	}
}
