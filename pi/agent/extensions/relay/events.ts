/** Relay's lead-mode activation: relay.json `active` (the default, off unless set), `/relay on`, `RELAY_ROLE` and job-set detection. Relay and flow are switched by hand; they do not ask each other. */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { JOB_ID } from "./job.ts";

/** The folder that holds the `.pi-set.json` of the set `cwd` is in (a job's or a user's), or undefined outside any set. */
export function setFolder(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	for (;;) {
		if (fs.existsSync(path.join(dir, ".pi-set.json"))) return dir;
		const up = path.dirname(dir);
		if (up === dir) return undefined;
		dir = up;
	}
}

/** True when `cwd` or a parent folder holds a `.pi-set.json`: any worktree set, a job's or a user's. */
export function inAnySet(cwd: string): boolean {
	return setFolder(cwd) !== undefined;
}

const commonDir = (dir: string): string | undefined => {
	try {
		const c = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
		return c || undefined;
	} catch {
		return undefined;
	}
};

/** The job store (`<git common dir>/pi/relay`) of a set folder: through the folder itself, or (a multi-repo set root, not a git repo) through a worktree under it. */
function storeOf(set: string): string | undefined {
	let common = commonDir(set);
	if (!common) {
		try {
			for (const e of fs.readdirSync(set, { withFileTypes: true })) {
				if (!e.isDirectory() || !fs.existsSync(path.join(set, e.name, ".git"))) continue;
				common = commonDir(path.join(set, e.name));
				if (common) break;
			}
		} catch {
			// an unreadable set root: no store
		}
	}
	return common ? path.join(common, "pi", "relay") : undefined;
}

/**
 * True when `cwd` is in a relay job's set: the set folder's name is a job id (a follow-up set `<id>-f<N>` too) with a folder in
 * the job store. When the store cannot be found, a name that matches the job id pattern counts as a job set.
 */
export function inJobSet(cwd: string): boolean {
	const set = setFolder(cwd);
	if (!set) return false;
	const name = path.basename(set);
	if (!JOB_ID.test(name)) return false;
	const store = storeOf(set);
	if (!store) return true;
	return fs.existsSync(path.join(store, name.replace(/-f\d+$/, "")));
}

export const SET_REASON = "relay: this session is inside a relay job's worktree set (a worker's); lead mode off (run the lead from your own checkout or worktree set)";

export type Mode = "undecided" | "on" | "off";

export interface ActivationDeps {
	/** relay.json `active`: whether lead mode starts on (default false; `/relay on` turns it on anyway). */
	active: () => boolean;
	cwd: string;
	role: string | undefined;
}

/** Lead mode: decided lazily and once. */
export class Activation {
	mode: Mode = "undecided";
	/** Why lead mode is off, for a notice. */
	reason = "";
	private readonly d: ActivationDeps;
	private jobSet: boolean | undefined;

	constructor(d: ActivationDeps) {
		this.d = d;
	}

	/** In a relay job's set (computed once): lead mode stays off there. A user's worktree set is not one. */
	get inJobSet(): boolean {
		this.jobSet ??= inJobSet(this.d.cwd);
		return this.jobSet;
	}

	/** Lead mode can still come on: not a worker or reviewer, relay.json active, not a job's worktree. */
	eligible(): boolean {
		return !this.d.role && this.d.active() && !this.inJobSet;
	}

	/** Decides once; true when lead mode is on. */
	decide(): Promise<boolean> {
		if (this.mode === "undecided") {
			if (this.d.role) this.set("off", "a relay worker or reviewer process");
			else if (!this.d.active()) this.set("off", "relay is off by default; /relay on turns it on");
			else if (this.inJobSet) this.set("off", SET_REASON);
			else this.set("on", "");
		}
		return Promise.resolve(this.mode === "on");
	}

	private set(mode: Mode, reason: string) {
		this.mode = mode;
		this.reason = reason;
	}

	/** `/relay on`: turns lead mode on for this session whatever relay.json `active` says; refused for workers and inside a relay job's set. */
	async turnOn(): Promise<{ ok: true } | { ok: false; why: string }> {
		if (this.d.role) return { ok: false, why: "relay workers do not run a lead" };
		if (this.inJobSet) return { ok: false, why: SET_REASON };
		this.set("on", "");
		return { ok: true };
	}

	turnOff(): void {
		this.set("off", "relay off");
	}
}
