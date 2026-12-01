// node --experimental-strip-types --test boundary.test.ts
// Habits keeps its logic free of pi so tests run without it; only index.ts imports pi and agents.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";

const dir = new URL(".", import.meta.url);
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "index.ts");
const importsOf = (f: string) => [...fs.readFileSync(new URL(f, dir), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);

test("pure modules import no pi package, typebox or other extension but shared", () => {
	assert.ok(files.length >= 7);
	for (const f of files) {
		const bad = importsOf(f).filter((i) => i.startsWith("@earendil-works") || i === "typebox" || (i.startsWith("../") && !i.startsWith("../shared/")));
		assert.deepEqual(bad, [], `${f} imports ${bad.join(", ")}`);
	}
});

test("index.ts reaches the agents extension only through api.ts", () => {
	const bad = importsOf("index.ts").filter((i) => /\.\.\/agents\//.test(i) && !i.endsWith("/api.ts"));
	assert.deepEqual(bad, []);
});

test("README documents the formats", () => {
	const text = fs.readFileSync(new URL("README.md", dir), "utf8");
	for (const needle of ["run_tests", ".pi/habits.json", "flaky", "tests lock", "<N> more runs"]) assert.ok(text.includes(needle), needle);
});
