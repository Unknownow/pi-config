/** Batching nudge: after several turns in a row whose only tool call is one read-only call, remind the model to batch (pure; no pi imports). */

import { readOnlyProblem } from "../shared/readonly-bash.ts";

export const NUDGE_AFTER = 4;
export const NUDGE_TEXT = "[habits] Several turns in a row made one read-only call each. Put independent reads, searches and git queries in ONE reply; pi runs them in parallel.";

const READ_TOOLS = /(^|__)(read|grep|find|ls)$/;
const BASH = /(^|__)bash$/;

interface Call {
	name?: string;
	arguments?: Record<string, unknown>;
}

/** Whether an assistant message made exactly one tool call and it only reads. */
export function isSingleRead(message: unknown): boolean {
	const content = (message as { role?: string; content?: unknown })?.content;
	if (!Array.isArray(content)) return false;
	const calls = content.filter((c: { type?: string }) => c?.type === "toolCall") as Call[];
	if (calls.length !== 1) return false;
	const { name = "", arguments: args } = calls[0];
	if (READ_TOOLS.test(name)) return true;
	if (BASH.test(name)) return typeof args?.command === "string" && readOnlyProblem(args.command) === null;
	return false;
}

export class Nudge {
	private count = 0;

	/** Record a finished turn. */
	turn(message: unknown): void {
		this.count = isSingleRead(message) ? this.count + 1 : 0;
	}

	/** True once when the threshold is reached; the counter then resets. */
	take(): boolean {
		if (this.count < NUDGE_AFTER) return false;
		this.count = 0;
		return true;
	}
}
