# Project instructions

## Workflow extension backlog

- When a change to `pi/agent/extensions/workflow/` implements, rejects or adds an item of `docs/workflow-improvements.md`, update that file in the same commit: the item's row, the Status line and the "Effect measurement" row. The rules are in its section "Keeping this file current".
- A new idea or finding made while working on the extension is added as a new row with the next free ID, as an idea only, unless the user asked to implement it.

## Tests

- Run tests only when the user asks; `run_tests` with `all: true` runs every suite (a few minutes); people can still run `node bin/test-all.js`.
