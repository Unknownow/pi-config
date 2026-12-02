# Global agent instructions

Applies in every repo. Project `AGENTS.md` files add to this.

## Tool output: print answers, not raw data

Everything a tool returns stays in context and is re-sent on every later call.

- Filter in the command (`grep`, `tail`, counts) or use `run_code` / `fetch_url` + `grep` and print only the result. Tests: pass/fail counts and failures. Builds and logs: errors. Diffs: `--stat` unless you need the lines.
- Read raw text only for the lines you are about to edit (offset/limit, targeted `grep -n`). If a result is too little, narrow the next query; don't print everything.
- Several tool calls in a row: use one `codemode` script and print only the answer.

## Delegation

- **explore**: use it to explore a folder, answer an open question or search several files ("where is X handled?", "how does Y flow?"), and for several independent lookups at once (one call, many queries). Read a file yourself only when you know its exact path. Check its `file:line` evidence before relying on it.
- **advisor**: only at a real decision point (approaches with real consequences) or when the same error keeps repeating. Never for routine steps or to check finished work.
- **judge**: optional before a risky commit or merge; fix blocker and major findings.

## Pace

- Keep working until you need the user's input, a tool result or an explorer's answer.
- Put independent tool calls in the same reply so they run in parallel (the habits extension nudges when you don't).
- Run a command in the foreground when it finishes within about 2 minutes (most commands): one call, a reliable exit code, automatic cleanup.
- A command that can take longer (e2e runs, long builds, watchers): start it in the background with output and exit code in files (`nohup sh -c '<cmd>; echo $? > /tmp/<name>.exit' > /tmp/<name>.log 2>&1 &`), then check it with short calls (each under 60 s) and report progress. A steering message from the user only arrives between tool calls, so a long foreground call keeps them waiting. Never sleep for minutes. The habits extension blocks foreground waits over 120 s and stops a running bash call when the user sends a message.

## Tests

- Run tests through `run_tests` (habits extension); a test it reports as flaky is reported, not investigated, unless the task asks.
