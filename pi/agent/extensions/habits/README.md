# habits

Global pi extension that keeps sessions from burning time on tests and on one-call-per-turn exploring. It loads in every normal session and in relay workers (`worker.extensions` in `pi/agent/relay.json`). It does five things:

1. **`run_tests` tool**: the one way to run tests.
2. **Guard**: direct test commands in `bash` are blocked.
3. **Cap**: at most 10 `run_tests` calls per request (per job in relay).
4. **Batching nudge**: a reminder after 4 turns that each made one read-only call.
5. **Long commands**: foreground `bash` waits over 120 s are blocked, and a running `bash` call is stopped when the user steers (see below).

Tests: `cd pi/agent/extensions/habits && node --experimental-strip-types --test *.test.ts`. Logic lives in modules without pi imports (`classify`, `select`, `config`, `flaky`, `cap`, `nudge`, `report`, `run`, `long`); only `index.ts` imports pi, `typebox` and `../agents/api.ts`.

## `run_tests`

| Parameter | Meaning |
|---|---|
| `files?: string[]` | Test files relative to `cwd`. The last path segment may hold `*`. |
| `all?: boolean` | Every suite in `.pi/habits.json`. Only when the task asks for a full run. |
| `cwd?: string` | Folder to work in; default the session folder. |

With neither `files` nor `all` it runs the **affected tests**: the changed files (against `defaultReviewBase`, i.e. the merge-base with the origin default branch, plus uncommitted and untracked files; existing files only) each bring the `*.test.*` files in their own folder, and a changed test file counts as itself. Nothing affected: "no affected tests", nothing runs, the cap is not used. `all: true` with no suite: "no suites configured in .pi/habits.json", cap not used.

A run:

1. waits in an in-process queue (calls of one process run in order), then takes the machine-wide lock `tests` (`acquireLock` from `agents/api.ts`, always with the abort signal; "waiting for the tests lock" is sent as progress after 1 s). Several pi processes (lead + workers) therefore never run tests at the same time.
2. runs each suite as one process, with a timeout (`timeoutMin`, default 10). A lost lock stops the run.
3. reruns each failing file **once**, alone. A pass on rerun means *flaky*: the file goes on the flaky list. A second failure is a failure. There is no other repeat, and no repeat parameter.
4. returns a short result: `PASS|FAIL: <n> passed, <n> failed in <s>s`, each failure trimmed to about 40 lines, flaky notes (which entries were added or updated: mention them in your report), problems (timeout, abort, lost lock).

A file on the flaky list that fails twice is a **known flaky failure**: it is shown but not counted, unless the changed files include that test file.

Test processes start with a cleaned environment: `process.env` without `RELAY_ROLE`, `RELAY_JOB`, `RELAY_JOB_DIR` and the variables named by `TOOLS_ENV`, `USAGE_FILE_ENV`, `ADVISOR_CAP_ENV` and `FORWARD_ENV` of `agents/api.ts`, so a test never behaves like a worker or loads agents tools.

### `.pi/habits.json`

At the git repo root (found by walking up from the cwd to the first folder with `.pi/habits.json` or `.git`; cached per cwd for the session). Tracked in the repo.

```json
{ "suites": [ { "name": "relay", "cwd": "pi/agent/extensions/relay",
    "command": "node --experimental-strip-types --import ../agents/test-hooks.ts --test {files}",
    "globs": ["*.test.ts"], "timeoutMin": 10 } ] }
```

- `cwd`: relative to the repo root, `/` separators.
- `command`: an argv string split on spaces, spawned **without a shell**. A first word `node` is run as the running node (`process.execPath`) and gets `--test-reporter=spec` after `--test` unless it sets a reporter. `{files}` expands to one argument per selected file, relative to `cwd`. Other first words (`pytest`, `npm`, ...) are spawned directly; on win32 a first word that resolves to a `.cmd` shim in `PATH` is spawned as `cmd.exe /d /s /c` with quoted arguments.
- `globs`: relative to `cwd`; only the last path segment may hold `*`. A file runs under the first suite whose cwd holds it and whose globs match it. `all: true` runs every suite on the files its globs match.
- `timeoutMin`: optional, default 10.

Without a matching suite: `.test.ts` runs `node --experimental-strip-types --test {files}`, `.test.js` / `.test.mjs` run `node --test {files}`, in the file's own folder. Other `.test.*` files are listed as "no command for".

### The flaky list

Machine-local, never in a repo: `~/.pi/agent/habits/flaky/<repo key>.json`. `<repo key>` is the first 12 hex digits of the SHA-1 of `git rev-parse --git-common-dir`, resolved against the cwd, with `/` separators and lower case on win32 (as `normaliseResource` in `agents/lock.ts`), so every worktree of one repo shares a list. It is written only while the `tests` lock is held, atomically (temp file + rename), entries sorted by file.

```json
{ "tests": [ { "file": "pi/agent/extensions/relay/rpc.test.ts", "names": ["restart"],
    "firstSeen": "2026-12-01T10:00:00.000Z", "lastSeen": "2026-12-01T11:00:00.000Z",
    "count": 2, "error": "first 5 lines of the failure" } ] }
```

`file` is relative to the repo root. `count` is the number of times it failed and then passed on rerun.

## Guard on `bash`

A `bash` call is blocked when any command in it (after `&&`, `;`, pipes, `$(...)`, wrappers like `timeout`/`env`, and inside `bash -c` / `sh -c` text, recursively) is:

- always: `node ... --test ...`, and `node bin/test-all.js` (either slash direction; the reason says "use run_tests with all: true");
- when the repo of the command's folder has a `.pi/habits.json` with at least one suite (only then can `run_tests` replace them): `npm test`, `npm run test*`, `pnpm|yarn test`, `npx|pnpm dlx` + `vitest|jest|mocha`, `vitest`, `jest`, `mocha`, `pytest`, `python -m pytest`, `dotnet test`, `go test`, `cargo test`.

A leading `cd <dir>` moves the folder the config is looked up from. The reason says how to rewrite the call, e.g. `cd <dir> && node ... --test <glob>` becomes `run_tests {cwd: "<dir>", files: ["<glob>"]}`. Other `node <script>` calls and the `unity` CLI run as before. The check parses the text only (no git, no file reads beyond the cached config lookup). Habits spawns tests through `child_process`, never through `bash`, so it is never blocked.

## Cap

10 `run_tests` calls. The count goes up when a run starts; "no affected tests" and "no suites" calls do not count. The next call is blocked at the `tool_call` event.

- **Normal session**: counted in memory; the count resets at every new user prompt (`before_agent_start`), so the cap limits a loop within one request and never blocks tests the user asks for. The block says: stop running tests and report to the user what is unverified.
- **Relay worker** (`RELAY_ROLE=worker` and `RELAY_JOB_DIR` set): the count is per job, in `$RELAY_JOB_DIR/habits-tests.json`, so a worker restart does not reset it. Every approval in `$RELAY_JOB_DIR/job.json` `approvals` with `category: "tests"` and item `<N> more runs` (matches `/^(\d+) more runs?$/i`, N > 0) raises the cap by N; the file is re-read on every check, other items in the category add nothing. The block tells the worker to `ask_lead` with approval `{category: "tests", item: "<N> more runs", why}`, or to `report_done` and list what is unverified.

## Batching nudge

On `turn_end`, a turn counts as a "single read" when the assistant made exactly one tool call and it is `read`, `grep`, `find`, `ls`, or a `bash` call that `readOnlyProblem` (shared/readonly-bash.ts) accepts. After 4 such turns in a row the next `tool_result` gets one line appended: "[habits] Several turns in a row made one read-only call each. Put independent reads, searches and git queries in ONE reply; pi runs them in parallel." The counter then resets; any other turn resets it too.

## Long commands (`long.ts`)

pi delivers a steering message only after every tool call of the turn has finished, so a `bash` call that blocks for minutes (e.g. `timeout 2400 node e2e.mjs`) keeps the user waiting. Rule of thumb: foreground for commands that finish within ~2 minutes, background + short log checks for anything longer.

- **Block**: a `bash` call whose `timeout` parameter, or a `timeout <N>` / `sleep <N>` in the command (`s/m/h/d` suffixes), is over 120 s is blocked, unless the command backgrounds work (`&` as job control, `nohup`, `setsid`, `disown`). The reason tells the model how to background it and check the log.
- **Interrupt**: habits registers `bash` itself (the built-in `createBashToolDefinition`, with `shellPath` and `shellCommandPrefix` from the settings, plus one prompt guideline) to give each call an abort signal of its own. On an `input` event with `streamingBehavior: "steer"` (not from an extension; relay's RPC steers count), each running `bash` call that has run for 10 s is aborted, and younger ones when they reach 10 s. The model gets the output so far plus a note to read the message and background the command if it still has to run. Esc and the agent's own abort work as before. Another extension that registers `bash` would replace this one.

## Not covered

`test_run` runners, the `unity` CLI and Unity/device tests are neither matched nor blocked. Judge, critic, explore and `test_run` subagents start with `--no-extensions` and do not load habits. Relay's own Verify reruns after a delivery rebase take the `tests` lock too (`relay/steps/deliver.ts`).
