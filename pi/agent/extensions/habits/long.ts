/**
 * Long foreground commands (pure; no pi imports). A steering message reaches the model only after every tool call
 * of the turn has finished, so a bash call that blocks for minutes keeps the user waiting. Two parts:
 * - `longForegroundProblem`: blocks a bash call that asks to wait longer than LONG_SECONDS in the foreground.
 * - `Interrupter`: when the user steers, aborts the bash calls that have run for at least GRACE_MS (younger ones
 *   when they reach it), so the model sees the message at once.
 */

export const LONG_SECONDS = 120;
export const GRACE_MS = 10_000;

const HINT =
	"start it in the background with its output and exit code in files (`nohup sh -c '<cmd>; echo $? > /tmp/<name>.exit' > /tmp/<name>.log 2>&1 &`), then check it with short calls (`tail -n 20 /tmp/<name>.log; cat /tmp/<name>.exit`, each call under 60 s) and report progress. Steering messages from the user can only arrive between tool calls.";

/** Whether the command puts work in the background (`&` as job control, nohup, setsid, disown). */
export function isBackground(command: string): boolean {
	if (/(^|[\s;&|(])(nohup|setsid|disown)(\s|$)/.test(command)) return true;
	// `&` not part of `&&`, `>&`, `&>`, `|&`
	return /(?<![&>|<])&(?![&>])/.test(command);
}

const seconds = (n: string, unit: string | undefined): number => Number(n) * (unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86_400 : 1);

/** The longest wait the command asks for: `timeout <N>` or `sleep <N>` (with s/m/h/d suffixes), in seconds. */
export function longestWait(command: string): number {
	let max = 0;
	const re = /(?:^|[\s;&|(])(timeout|sleep)\s+(?:-[a-zA-Z]+(?:\s+\S+)?\s+)*(\d+(?:\.\d+)?)([smhd])?(?=\s|$|;|\))/g;
	for (const m of command.matchAll(re)) max = Math.max(max, seconds(m[2], m[3]));
	return max;
}

/** The block text for a bash call that would hold the turn for longer than LONG_SECONDS, else undefined. */
export function longForegroundProblem(command: string, timeout: unknown): string | undefined {
	if (isBackground(command)) return undefined;
	const asked = typeof timeout === "number" && Number.isFinite(timeout) ? timeout : 0;
	const wait = Math.max(asked, longestWait(command));
	if (wait <= LONG_SECONDS) return undefined;
	return `[habits] blocked: this bash call may wait ${Math.round(wait)} s in the foreground (limit ${LONG_SECONDS} s). Commands that can take longer than ~2 minutes must not block a tool call: ${HINT} A command that is really short: run it again with a timeout of ${LONG_SECONDS} s or less.`;
}

/** The error text of a bash call aborted because the user steered. */
export function interruptedText(output: string, ms: number): string {
	const head = output.trim() ? `${output.trimEnd()}\n\n` : "";
	return `${head}[habits] Interrupted after ${Math.round(ms / 1000)} s: the user sent a message while this command ran. Read it and answer first. If the command still has to run, ${HINT}`;
}

interface Running {
	started: number;
	abort: () => void;
	timer?: ReturnType<typeof setTimeout>;
}

/** Tracks running bash calls and aborts them when the user steers. */
export class Interrupter {
	private readonly running = new Map<string, Running>();
	private readonly hit = new Set<string>();

	private readonly graceMs: number;
	private readonly now: () => number;

	constructor(graceMs = GRACE_MS, now: () => number = Date.now) {
		this.graceMs = graceMs;
		this.now = now;
	}

	start(id: string, abort: () => void): void {
		this.running.set(id, { started: this.now(), abort });
	}

	/** Ends tracking; true when the call was aborted by `steer`. */
	end(id: string): boolean {
		const r = this.running.get(id);
		if (r?.timer) clearTimeout(r.timer);
		this.running.delete(id);
		return this.hit.delete(id);
	}

	/** The user steered: abort each running call now, or when it reaches the grace time. */
	steer(): void {
		for (const [id, r] of this.running) {
			if (r.timer) continue;
			const fire = () => {
				if (!this.running.has(id)) return;
				this.hit.add(id);
				r.abort();
			};
			const left = this.graceMs - (this.now() - r.started);
			if (left <= 0) fire();
			else r.timer = setTimeout(fire, left);
		}
	}

	get size(): number {
		return this.running.size;
	}
}
