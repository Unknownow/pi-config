// node --experimental-strip-types --test nudge.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { isSingleRead, Nudge, NUDGE_AFTER } from "./nudge.ts";

const call = (name: string, args: object = {}) => ({ type: "toolCall", id: "1", name, arguments: args });
const turn = (...calls: object[]) => ({ role: "assistant", content: [{ type: "text", text: "hi" }, ...calls] });

test("a turn is a single read when it has one read-only call", () => {
	assert.ok(isSingleRead(turn(call("read", { path: "a" }))));
	assert.ok(isSingleRead(turn(call("grep"))));
	assert.ok(isSingleRead(turn(call("find"))));
	assert.ok(isSingleRead(turn(call("ls"))));
	assert.ok(isSingleRead(turn(call("bash", { command: "git status && git log -3" }))));
	assert.ok(isSingleRead(turn(call("mcp__x__read", { path: "a" }))));
});

test("two calls, writes, other tools and no call are not single reads", () => {
	assert.ok(!isSingleRead(turn(call("read"), call("read"))));
	assert.ok(!isSingleRead(turn(call("edit", { path: "a" }))));
	assert.ok(!isSingleRead(turn(call("bash", { command: "rm -rf x" }))));
	assert.ok(!isSingleRead(turn(call("bash", { command: "git commit -m x" }))));
	assert.ok(!isSingleRead(turn(call("bash"))));
	assert.ok(!isSingleRead(turn(call("run_tests"))));
	assert.ok(!isSingleRead(turn()));
	assert.ok(!isSingleRead(undefined));
});

test("after 4 single-read turns take() fires once and the counter resets", () => {
	const n = new Nudge();
	for (let i = 0; i < NUDGE_AFTER - 1; i++) {
		n.turn(turn(call("read")));
		assert.equal(n.take(), false);
	}
	n.turn(turn(call("grep")));
	assert.equal(n.take(), true);
	assert.equal(n.take(), false);
	n.turn(turn(call("read")));
	assert.equal(n.take(), false);
});

test("any other turn resets the count", () => {
	const n = new Nudge();
	for (let i = 0; i < 3; i++) n.turn(turn(call("read")));
	n.turn(turn(call("read"), call("grep")));
	n.turn(turn(call("read")));
	assert.equal(n.take(), false);
	for (let i = 0; i < 3; i++) n.turn(turn(call("read")));
	n.turn({ role: "assistant", content: [{ type: "text", text: "done" }] });
	assert.equal(n.take(), false);
});
