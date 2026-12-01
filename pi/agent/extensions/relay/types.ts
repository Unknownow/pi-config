/** The step contract and what a step may use. A new step is one module plus one entry in the engine's list. */

import type { RelayConfig } from "./config.ts";
import type { Job } from "./job.ts";
import type { Run } from "./sh.ts";
import type { DiffPart, Finding, HeldLock, ReviewResult, RunOptions } from "../agents/api.ts";

export type StepName = "dispatch" | "followup" | "work" | "judge" | "deliver" | "report" | "cleanup";

export interface Step {
	name: StepName;
	/** The next step, "wait" (parked until something resumes the job) or "end". The engine persists `job.state` before each step. */
	run(job: Job, ctx: StepCtx): Promise<StepName | "wait" | "end">;
}

export interface WtRepo {
	top: string;
	cwd: string;
}
export interface WtCreateReply {
	name: string;
	branch: string;
	cwd: string;
	setRoot: string;
	launched: boolean;
	text: string;
	repos: WtRepo[];
}
export interface WtRemoveReply {
	removed: boolean;
	paths: string[];
	backups: string[];
	kept: string[];
	warnings: string[];
}
export interface Wt {
	create(req: { name: string; bases: Record<string, string>; folders?: string[] }): Promise<WtCreateReply | { error: string }>;
	remove(req: { name: string; force?: boolean }): Promise<WtRemoveReply | { error: string }>;
	/** W3: a worktree of another repo in an existing set. */
	addRepo(req: { name: string; folder: string; base?: string }): Promise<{ path: string; branch: string } | { error: string }>;
}

export type Shell = (cmd: string, cwd: string, timeoutMs?: number) => Promise<{ code: number; out: string }>;

/** The worker as a step sees it. */
export interface WorkerState {
	alive: boolean;
	/** `agent_settled` seen since the last prompt. */
	settled: boolean;
	exited: boolean;
	/** The summary of a `done` message not yet taken. */
	done?: string;
	/** Prompts sent only to make it call report_done. */
	nudges: number;
	/** Open asks and approvals (answered ones are removed). */
	openAsks: string[];
}

export interface StepCtx {
	dir: string;
	cfg: RelayConfig;
	run: Run;
	shell: Shell;
	/** The current brief text, amendments included. */
	brief(): string;
	save(job: Job): void;
	log(kind: string, text: string): void;
	/** A one-line notice to the lead; never starts a turn. */
	notify(line: string): void;
	/** Starts a turn of the lead (a question, an approval, the cap, a plan flaw, a crash, PASS or delivery). */
	wake(text: string): void;
	isOwner(): boolean;
	/** The lead stopped the job (or its budget ended) while a step ran: the step must not push, merge or change state. */
	stopped(): boolean;
	/** The job's abort signal: it aborts when the job stops. */
	signal: AbortSignal;
	/** Waits for the machine-wide lock of a resource (agents' `acquireLock`); rejects with an AbortError when `signal` aborts. */
	lock(resource: string, signal: AbortSignal): Promise<HeldLock>;
	wt: Wt;
	/** Another job of this lead (in memory, or from disk): a stacked job reads its predecessor's state. */
	job(id: string): Job | undefined;
	worker: WorkerState;
	startWorker(job: Job, o: { prompt: string; resume?: boolean }): Promise<void>;
	/** Sends a prompt to the running worker and clears `settled`; a worker that is not running is restarted (`-c`) with it. */
	prompt(text: string): Promise<void>;
	/** Switches the running worker to another model ("provider/id"); false when it could not. */
	setWorkerModel(model: string): Promise<boolean>;
	stopWorker(): Promise<void>;
	/** Agents `runJudge` in full mode, with the job's knowledge servers, limits, trust and abort signal. */
	judge(req: JudgeCall): Promise<ReviewResult>;
	now(): number;
	relayDir: string;
	leadCwd: string;
	folders(): string[];
}

/** What a relay judge call passes to agents `runJudge`. */
export interface JudgeCall {
	/** The brief (with its version), the judge's spec. */
	spec: string;
	criteria: string;
	previousFindings?: Finding[];
	diff: DiffPart[];
	cwd: string;
}

/** What a relay critic call passes to agents `runCritic` (`about` is always "relay brief"). */
export interface CriticCall {
	document: string;
	criteria: string;
	cwd: string;
}

export type { RunOptions };
