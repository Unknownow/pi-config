// node --experimental-strip-types --test flaky.test.ts
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { errorHead, flakyFile, isKnownFlaky, readFlaky, recordFlaky, repoKey, writeFlaky } from "./flaky.ts";

test("repoKey: resolved against cwd, `/` separators, lower case on win32 only", () => {
	assert.equal(repoKey("D:\\Works\\Repo\\.git", "C:\\x", "win32"), repoKey("d:/works/repo/.git\n", "/other", "win32"));
	assert.notEqual(repoKey("/A/.git", "/", "linux"), repoKey("/a/.git", "/", "linux"));
	assert.equal(repoKey(".git", path.resolve("/r"), "linux"), repoKey(path.resolve("/r/.git"), "/z", "linux"));
	assert.match(repoKey(".git", "/r"), /^[0-9a-f]{12}$/);
});

test("recordFlaky adds, then updates with a count and the first 5 error lines", () => {
	const t1 = new Date("2026-01-01T00:00:00Z");
	const t2 = new Date("2026-01-02T00:00:00Z");
	const a = recordFlaky({ tests: [] }, { file: "x/a.test.ts", names: ["one"], error: "1\n2\n3\n4\n5\n6\n7", now: t1 });
	assert.equal(a.change, "added");
	assert.equal(a.list.tests[0].error, "1\n2\n3\n4\n5");
	assert.equal(errorHead("a\r\nb"), "a\nb");
	const b = recordFlaky(a.list, { file: "x/a.test.ts", names: ["two", "one"], error: "boom", now: t2 });
	assert.equal(b.change, "updated");
	assert.deepEqual(b.list.tests[0], { file: "x/a.test.ts", names: ["one", "two"], firstSeen: t1.toISOString(), lastSeen: t2.toISOString(), count: 2, error: "boom" });
	assert.ok(isKnownFlaky(b.list, "x/a.test.ts"));
	assert.ok(!isKnownFlaky(b.list, "x/b.test.ts"));
});

test("writeFlaky sorts entries, writes atomically and readFlaky reads them back", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "habits-flaky-"));
	const file = flakyFile("abc", path.join(dir, "deep", "flaky"));
	assert.deepEqual(readFlaky(file), { tests: [] });
	let list = recordFlaky({ tests: [] }, { file: "z.test.ts", names: ["b", "a"], error: "e" }).list;
	list = recordFlaky(list, { file: "a.test.ts", names: ["n"], error: "e" }).list;
	writeFlaky(file, list);
	assert.deepEqual(fs.readdirSync(path.dirname(file)), ["abc.json"], "no temp file left");
	const back = readFlaky(file);
	assert.deepEqual(back.tests.map((t) => t.file), ["a.test.ts", "z.test.ts"]);
	assert.deepEqual(back.tests[1].names, ["a", "b"]);
	fs.writeFileSync(file, "{broken");
	assert.deepEqual(readFlaky(file), { tests: [] });
});
