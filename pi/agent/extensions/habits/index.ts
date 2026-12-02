/**
 * habits extension: owns every test run (run_tests), blocks direct test commands in bash, caps test runs,
 * nudges the model to batch independent read-only calls, and keeps long foreground bash calls from delaying the
 * user's steering messages. See README.md.
 */

import { execFile } from "node:child_process";
import * as path from "node:path";
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { acquireLock, ADVISOR_CAP_ENV, FORWARD_ENV, TOOLS_ENV, USAGE_FILE_ENV } from "../agents/api.ts";
import { BASE_CAP, Cap, isWorker } from "./cap.ts";
import { testCommandProblem } from "./classify.ts";
import { cachedConfig, loadRepoConfig } from "./config.ts";
import { flakyFile, readFlaky, repoKey } from "./flaky.ts";
import { Interrupter, interruptedText, LONG_SECONDS, longForegroundProblem } from "./long.ts";
import { Nudge, NUDGE_TEXT } from "./nudge.ts";
import { formatReport } from "./report.ts";
import { buildArgv, executePlan, recordHits, runProcess, Serial, spawnSpec, testEnv, withLock } from "./run.ts";
import { affectedTests, allGroups, changedFiles, type Group, planGroups, resolveFiles } from "./select.ts";

const git = (cwd: string, ...args: string[]): Promise<{ code: number; stdout: string }> =>
	new Promise((resolve) => {
		execFile("git", ["-C", cwd, ...args], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }, (err, stdout) => {
			resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout ?? "") });
		});
	});

const text = (t: string, extra: object = {}) => ({ content: [{ type: "text" as const, text: t }], details: undefined, ...extra });

export default function habits(pi: ExtensionAPI) {
	const cap = new Cap(isWorker() ? process.env.RELAY_JOB_DIR : undefined);
	const configFor = cachedConfig();
	const nudge = new Nudge();
	const queue = new Serial();
	const env = testEnv(process.env, [TOOLS_ENV, USAGE_FILE_ENV, ADVISOR_CAP_ENV, FORWARD_ENV]);
	const interrupter = new Interrupter();

	// A steering message waits until every tool call of the turn has finished: stop long bash calls so it arrives now.
	pi.on("input", async (event: { streamingBehavior?: string; source?: string }) => {
		if (event.streamingBehavior === "steer" && event.source !== "extension") interrupter.steer();
		return { action: "continue" as const };
	});

	// The built-in bash, run with an abort signal of its own that `interrupter` can fire.
	const bashBase = createBashToolDefinition(process.cwd());
	pi.registerTool({
		...bashBase,
		promptGuidelines: [
			...(bashBase.promptGuidelines ?? []),
			`Run bash commands in the foreground when they finish within about ${LONG_SECONDS / 60} minutes. Anything that can take longer (e2e runs, long builds, watchers): start it in the background with output in a log file, then check the log with short calls; a foreground wait over ${LONG_SECONDS} s is blocked, and a running bash call is stopped when the user sends a message.`,
		],
		async execute(id, params, signal, onUpdate, ctx) {
			const settings = (pi.getSettings?.() ?? {}) as { shellPath?: string; shellCommandPrefix?: string };
			const def = createBashToolDefinition(ctx?.cwd ?? process.cwd(), { shellPath: settings.shellPath, commandPrefix: settings.shellCommandPrefix });
			const own = new AbortController();
			const forward = () => own.abort();
			if (signal?.aborted) own.abort();
			else signal?.addEventListener("abort", forward, { once: true });
			const started = Date.now();
			interrupter.start(id, forward);
			try {
				return await def.execute(id, params, own.signal, onUpdate, ctx);
			} catch (err) {
				if (interrupter.end(id) && !signal?.aborted) {
					const out = err instanceof Error ? err.message.replace(/(\n\n)?Command aborted$/, "") : "";
					throw new Error(interruptedText(out, Date.now() - started));
				}
				throw err;
			} finally {
				interrupter.end(id);
				signal?.removeEventListener("abort", forward);
			}
		},
	});

	pi.on("before_agent_start", async (event: { messageType?: string }) => {
		if (event.messageType !== "custom") cap.reset();
	});

	pi.on("tool_call", async (event: { toolName: string; input?: Record<string, unknown> }, ctx: { cwd: string }) => {
		if (/(^|__)bash$/.test(event.toolName)) {
			const command = String(event.input?.command ?? "");
			const why = testCommandProblem(command, ctx.cwd, (dir) => configFor(dir).suites.length > 0, BASE_CAP) ?? longForegroundProblem(command, event.input?.timeout);
			if (why) return { block: true, reason: why };
		} else if (event.toolName === "run_tests") {
			const why = cap.problem();
			if (why) return { block: true, reason: why };
		}
		return undefined;
	});

	pi.on("turn_end", async (event: { message?: unknown }) => {
		nudge.turn(event.message);
	});

	pi.on("tool_result", async (event: { content?: { type: string }[]; structuredContent?: unknown; parentToolCallId?: string }) => {
		if (event.parentToolCallId || !nudge.take()) return undefined; // a nested call's result never reaches the transcript
		return { content: [...(event.content ?? []), { type: "text" as const, text: NUDGE_TEXT }], ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}) };
	});

	pi.registerTool({
		name: "run_tests",
		label: "Run tests",
		description:
			"Run tests. The only way to run tests: direct test commands in bash are blocked. With no arguments it runs the test files that your changed files affect (changes against the origin default branch, plus uncommitted and untracked files: the *.test.* files next to each changed file). It holds a machine-wide tests lock, reruns a failing file once (a pass on rerun is recorded as flaky), and returns pass and fail counts with each failure trimmed to about 40 lines. Suites and flags come from .pi/habits.json. Calls are capped per request.",
		promptSnippet: "run_tests: run the tests your changes affect (or files / all); the only way to run tests",
		promptGuidelines: [
			"Use run_tests for every test run instead of bash; run it once after your changes, not after each edit, and run only the tests of what you changed.",
			"Use run_tests with all: true only when the task asks for a full run; fix a failure it reports instead of rerunning in a loop.",
		],
		parameters: Type.Object({
			files: Type.Optional(Type.Array(Type.String(), { description: "Test files relative to cwd; the last path segment may hold *" })),
			all: Type.Optional(Type.Boolean({ description: "Run every suite configured in .pi/habits.json. Use only when the task asks for a full run." })),
			cwd: Type.Optional(Type.String({ description: "Folder to work in; default the session folder" })),
		}),
		async execute(_id, params: { files?: string[]; all?: boolean; cwd?: string }, abort, onUpdate, ctx) {
			const signal = abort ?? new AbortController().signal;
			const cwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
			const cfg = loadRepoConfig(cwd);
			const root = cfg.root ?? cwd;
			const notes: string[] = [];
			const changed = await changedFiles(git, cwd).catch(() => [] as string[]);
			const rel = (f: string) => path.relative(root, f).replaceAll("\\", "/");

			let groups: Group[];
			if (params.all) {
				if (!cfg.suites.length) return text("no suites configured in .pi/habits.json");
				groups = allGroups(root, cfg.suites);
				if (!groups.length) return text("no test files match the suites in .pi/habits.json");
			} else {
				let files: string[];
				if (params.files?.length) {
					const r = resolveFiles(cwd, params.files);
					if (r.missing.length) notes.push(`not found: ${r.missing.join(", ")}`);
					files = r.found;
				} else {
					files = affectedTests(changed);
					if (!files.length) return text(`no affected tests (${changed.length} changed file${changed.length === 1 ? "" : "s"}, none with a *.test.* file beside it)`);
				}
				const plan = planGroups(files, root, cfg.suites);
				if (plan.unmatched.length) notes.push(`no command for: ${plan.unmatched.map(rel).join(", ")}`);
				groups = plan.groups;
				if (!groups.length) return text(["no tests to run", ...notes].join("\n"));
			}

			const why = cap.problem();
			if (why) throw new Error(why);
			cap.start();

			const result = await queue.run(
				() =>
					withLock(
						{
							acquire: (s) => acquireLock("tests", { signal: s }),
							signal,
							onWait: () => onUpdate?.({ content: [{ type: "text", text: "waiting for the tests lock" }], details: undefined }),
						},
						async (runSignal, held) => {
							const common = await git(root, "rev-parse", "--git-common-dir");
							const listFile = flakyFile(repoKey(common.code === 0 && common.stdout.trim() ? common.stdout : root, root));
							const { report, hits } = await executePlan(groups, {
								run: (g, files) => runProcess(spawnSpec(buildArgv(g.command, files), env), { cwd: g.cwd, env, timeoutMs: g.timeoutMin * 60_000, signal: runSignal }),
								root,
								changed: new Set(changed.map(rel)),
								known: readFlaky(listFile),
								signal: runSignal,
							});
							if (held.lost) report.problems.push("the tests lock was lost while running; results may be incomplete");
							recordHits(listFile, hits, report);
							report.notes.unshift(...notes);
							return report;
						},
					),
				signal,
			);
			const bad = result.failed > 0 || result.failures.length > 0 || result.problems.length > 0;
			return text(formatReport(result), { isError: bad });
		},
	});
}
