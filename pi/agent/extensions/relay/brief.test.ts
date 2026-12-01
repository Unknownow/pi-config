// node --experimental-strip-types --import ../agents/test-hooks.ts --test brief.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { amendmentsSince, appendAmendment, briefTitle, checkBrief, parseBrief, replaceBrief, stripAmendments, validateBrief } from "./brief.ts";

export const GOOD = `# Fix the thing

## Goal
Make x faster.

## Done when
- x runs in 10 ms
- tests pass

## Non-goals
- no UI

## Constraints
- keep the API

## Decisions (locked)
- use a map

## Design
Change x.ts.

## Scale
1000 items.

## Verify
npm test

## Targets
- D:/repo/app: main

## Authority
- merge: no
- publish: no
- comments: n/a
- delete: no
- formats: no
- deps: no
`;

test("a valid brief passes", () => {
	const r = checkBrief(GOOD);
	assert.ok("brief" in r, JSON.stringify(r));
	if (!("brief" in r)) return;
	assert.deepEqual(r.brief.targets, [{ repo: "D:/repo/app", branch: "main" }]);
	assert.equal(r.brief.authority.merge?.value, "no");
	assert.equal(r.brief.version, 1);
	assert.equal(briefTitle(GOOD), "Make x faster.");
});

test("a missing Authority key, merge yes without specifics, an empty Done when give errors", () => {
	const noKey = GOOD.replace("- deps: no\n", "");
	let r = checkBrief(noKey);
	assert.ok("errors" in r && r.errors.some((e) => e.includes('"deps" is missing')));
	r = checkBrief(GOOD.replace("- merge: no", "- merge: yes"));
	assert.ok("errors" in r && r.errors.some((e) => e.includes("merge: yes")));
	assert.ok(checkBrief(GOOD.replace("- merge: no", "- merge: yes (ff to main)")).hasOwnProperty("brief"));
	r = checkBrief(GOOD.replace("- x runs in 10 ms\n- tests pass\n", "nothing"));
	assert.ok("errors" in r && r.errors.some((e) => e.includes("Done when")));
	r = checkBrief(GOOD.replace("## Targets\n- D:/repo/app: main\n", ""));
	assert.ok("errors" in r && r.errors.some((e) => e.includes("Targets")));
});

test("deps yes needs no specifics; a bad Authority line is a format error", () => {
	assert.ok("brief" in checkBrief(GOOD.replace("- deps: no", "- deps: yes")));
	const p = parseBrief(GOOD.replace("- deps: no", "- deps: maybe"));
	assert.ok("errors" in p);
});

test("optional sections: Budget, Files, Depends on, Publish", () => {
	const text = `${GOOD.replace("- publish: no", "- publish: yes (npm publish)")}
## Budget
wall: 2h; tokens: 500k; size: large

## Files
- src/**
- docs/x.md

## Depends on
r1a2b3c

## Publish
- \`npm publish\`
`;
	const r = checkBrief(text);
	assert.ok("brief" in r, JSON.stringify(r));
	if (!("brief" in r)) return;
	assert.deepEqual(r.brief.budget, { wallMin: 120, tokens: 500_000, size: "large" });
	assert.deepEqual(r.brief.files, ["src/**", "docs/x.md"]);
	assert.equal(r.brief.dependsOn, "r1a2b3c");
	assert.deepEqual(r.brief.publish, ["npm publish"]);
	assert.ok("errors" in checkBrief(`${GOOD}\n## Publish\n- npm publish\n`), "Publish without publish: yes");
});

test("an amendment raises the version; the amendments are read back", () => {
	const a1 = appendAmendment(GOOD, "user", "also handle empty input");
	const a2 = appendAmendment(a1, "approval", "deps: package.json approved");
	const p = parseBrief(a2);
	assert.ok("version" in p);
	if (!("version" in p)) return;
	assert.equal(p.version, 3);
	assert.deepEqual(p.amendments.map((a) => [a.n, a.by]), [[1, "user"], [2, "approval"]]);
	assert.match(p.amendments[0].text, /empty input/);
	assert.equal(validateBrief(p).length, 0);
});

test("amendmentsSince lists what came after a version; stripAmendments drops them", () => {
	const a = appendAmendment(appendAmendment(GOOD, "user", "one"), "approval", "two");
	assert.deepEqual(amendmentsSince(a, 1).map((x) => x.n), [1, 2]);
	assert.deepEqual(amendmentsSince(a, 2).map((x) => x.n), [2]);
	assert.deepEqual(amendmentsSince(a, 3), []);
	const s = stripAmendments(a);
	assert.ok(!/Amendment/.test(s));
	const p = parseBrief(s);
	assert.ok("version" in p && p.version === 1);
});

test("a re-plan keeps the old amendments and only raises the version", () => {
	const old = appendAmendment(appendAmendment(GOOD, "user", "one"), "approval", "deps: package.json approved");
	const revised = GOOD.replace("Goal", "Goal").concat("\n## Amendment 1 (user): stale copy that must not be duplicated\n");
	const out = replaceBrief(old, revised, "re-plan 1: revised");
	const p = parseBrief(out);
	assert.ok("version" in p);
	if (!("version" in p)) return;
	assert.equal(p.version, 4);
	assert.deepEqual(p.amendments.map((a) => [a.n, a.by]), [[1, "user"], [2, "approval"], [3, "lead"]]);
	assert.ok(!/stale copy/.test(out));
	assert.match(p.amendments[1].text, /package\.json approved/);
	assert.equal(validateBrief(p).length, 0);
});

const withMap = (map: string) => `${GOOD}\n## Code map\n${map}\n`;

test("Code map: ranges, a single line, notes, a repo prefix and backticks parse", () => {
	const p = parseBrief(withMap("- src/a.ts:10-20 the parser\n`src/b.ts`:5\npi-config: docs/c.md:1-3 note: with a colon\n\nsrc/d.ts:7-7"));
	assert.ok("sections" in p, JSON.stringify(p));
	if (!("sections" in p)) return;
	assert.deepEqual(p.codeMap, [
		{ path: "src/a.ts", start: 10, end: 20, note: "the parser" },
		{ path: "src/b.ts", start: 5, end: 5 },
		{ repo: "pi-config", path: "docs/c.md", start: 1, end: 3, note: "note: with a colon" },
		{ path: "src/d.ts", start: 7, end: 7 },
	]);
	assert.ok("brief" in checkBrief(withMap("src/a.ts:1-600")));
	assert.equal((parseBrief(GOOD) as { codeMap?: unknown }).codeMap, undefined, "no section, no entries");
});

test("Code map: a note with ': ' after the range is not a repo prefix", () => {
	const p = parseBrief(withMap("src/a.ts:10-20 why: it matters"));
	assert.ok("sections" in p);
	if ("sections" in p) assert.deepEqual(p.codeMap, [{ path: "src/a.ts", start: 10, end: 20, note: "why: it matters" }]);
});

test("Code map: a line that does not parse is an error", () => {
	for (const bad of ["src/a.ts", "src/a.ts:abc", "src/a.ts:20-10", "src/a.ts:0-3", "just words"]) {
		const p = parseBrief(withMap(bad));
		assert.ok("errors" in p && p.errors.some((e) => e.startsWith("Code map: cannot read")), bad);
	}
});

test("Code map: over 600 lines in total, an absolute path and a .. path are validation errors", () => {
	let r = checkBrief(withMap("a.ts:1-400\nb.ts:1-201"));
	assert.ok("errors" in r && r.errors.some((e) => /601 lines in total/.test(e)), JSON.stringify(r));
	assert.ok("brief" in checkBrief(withMap("a.ts:1-400\nb.ts:1-200")));
	for (const p of ["../x.ts", "a/../../x.ts", "/etc/x.ts", "D:/x.ts", "C:\\x.ts"]) {
		r = checkBrief(withMap(`${p}:1-2`));
		assert.ok("errors" in r && r.errors.some((e) => /escapes the worktree/.test(e)), p);
	}
});
