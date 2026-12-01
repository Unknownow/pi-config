/** Reads node's test output (spec or TAP reporter) and formats the short result (pure; no pi imports). */

export const MAX_FAILURE_LINES = 40;
const MAX_FAILURES_SHOWN = 8;

export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

export interface Failure {
	/** Test file as printed (a path or a bare name); undefined when the output does not say. */
	file?: string;
	names: string[];
	/** Output lines of the failure, at most MAX_FAILURE_LINES (plus a note line when cut). */
	lines: string[];
}

export interface Parsed {
	pass: number | null;
	fail: number | null;
	failures: Failure[];
}

/** First `max` lines, with a note when more were cut. */
export function trimLines(lines: string[], max = MAX_FAILURE_LINES): string[] {
	const kept = lines.slice(0, max);
	return lines.length > max ? [...kept, `... ${lines.length - max} more lines`] : kept;
}

const trimBlank = (lines: string[]) => {
	let a = 0;
	let b = lines.length;
	while (a < b && !lines[a].trim()) a++;
	while (b > a && !lines[b - 1].trim()) b--;
	return lines.slice(a, b);
};

const fileOf = (at: string) => at.replace(/^file:\/\/\/?/, "").replace(/:\d+:\d+\s*$/, "").trim();

/** Counts and failures from the output of a node test run. */
export function parseTestOutput(raw: string): Parsed {
	const text = stripAnsi(raw);
	const num = (label: string) => {
		const m = new RegExp(`^\\s*(?:ℹ |# )${label} (\\d+)\\s*$`, "m").exec(text);
		return m ? Number(m[1]) : null;
	};
	const out: Parsed = { pass: num("pass"), fail: num("fail"), failures: [] };
	const lines = text.split(/\r?\n/);
	const at = lines.findIndex((l) => /^\s*(?:[ℹ✖] )?failing tests:\s*$/.test(l));
	if (at >= 0) {
		let cur: Failure | undefined;
		for (const line of lines.slice(at + 1)) {
			const t = /^\s*test at (.+?)\s*$/.exec(line);
			if (t) {
				cur = { file: fileOf(t[1]), names: [], lines: [] };
				out.failures.push(cur);
				continue;
			}
			if (!cur) continue;
			const f = /^\s*✖ (.+?)(?: \([\d.]+ms\))?\s*$/.exec(line);
			if (f && !cur.names.includes(f[1])) cur.names.push(f[1]);
			cur.lines.push(line);
		}
		for (const f of out.failures) f.lines = trimLines(trimBlank(f.lines));
		return out;
	}
	// TAP: a leaf `not ok` and the indented lines under it
	const indent = (l: string) => /^\s*/.exec(l)![0].length;
	const isOk = (l: string) => /^\s*(not )?ok \d+/.test(l);
	for (let i = 0; i < lines.length; i++) {
		const m = /^(\s*)not ok \d+ - (.+?)(?: # .*)?$/.exec(lines[i]);
		if (!m) continue;
		let end = i + 1;
		while (end < lines.length && !(isOk(lines[end]) && indent(lines[end]) <= m[1].length)) end++;
		const block = lines.slice(i, end);
		// subtests are printed before their parent: a deeper `not ok` since the previous result at this level means the parent only repeats it
		let child = false;
		for (let j = i - 1; j >= 0 && !(isOk(lines[j]) && indent(lines[j]) <= m[1].length); j--) if (/^\s*not ok \d+/.test(lines[j])) child = true;
		if (child) continue;
		const file = /^\s*(?:location|file): '?(.+?)'?\s*$/m.exec(block.join("\n"))?.[1];
		out.failures.push({ file: file ? fileOf(file) : undefined, names: [m[2]], lines: trimLines(trimBlank(block)) });
	}
	return out;
}

export interface Report {
	passed: number;
	failed: number;
	seconds: number;
	failures: { file: string; names: string[]; lines: string[] }[];
	/** Failed twice, on the flaky list, and not changed by this work. */
	known: { file: string; names: string[] }[];
	flaky: { file: string; names: string[]; change?: "added" | "updated" }[];
	problems: string[];
	notes: string[];
}

/** The short result text: counts, failures (each at most ~40 lines), flaky notes. */
export function formatReport(r: Report): string {
	const bad = r.failed > 0 || r.failures.length > 0 || r.problems.length > 0;
	const out: string[] = [`${bad ? "FAIL" : "PASS"}: ${r.passed} passed, ${r.failed} failed${r.known.length ? `, ${r.known.length} known flaky file${r.known.length === 1 ? "" : "s"} failed (not counted)` : ""} in ${r.seconds.toFixed(1)}s`];
	for (const p of r.problems) out.push(`! ${p}`);
	for (const f of r.failures.slice(0, MAX_FAILURES_SHOWN)) {
		out.push(`✖ ${f.file}${f.names.length ? `: ${f.names.slice(0, 5).join("; ")}${f.names.length > 5 ? ` (+${f.names.length - 5} more)` : ""}` : ""}`);
		for (const l of f.lines) out.push(`    ${l.trimEnd()}`);
	}
	if (r.failures.length > MAX_FAILURES_SHOWN) out.push(`... ${r.failures.length - MAX_FAILURES_SHOWN} more failing files`);
	for (const k of r.known) out.push(`known flaky failure (on the flaky list, file not changed): ${k.file}${k.names.length ? `: ${k.names.slice(0, 3).join("; ")}` : ""}`);
	for (const f of r.flaky) out.push(`flaky (failed, passed on rerun${f.change ? `; ${f.change} on the flaky list` : ""}): ${f.file}${f.names.length ? `: ${f.names.slice(0, 3).join("; ")}` : ""}`);
	for (const n of r.notes) out.push(n);
	return out.join("\n");
}
