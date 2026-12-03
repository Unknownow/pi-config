# workspace

The session's working folder and everything around it: the folders added to the session (`/folders`, `--add-dir`) and
worktree sets (`/wt`), which run several pi sessions on the same repos without copying them. Git worktrees share one
object store, so a set of checkouts costs a few MB (plus whatever you build in them). It works on its own: the workflow
extension is not needed (it only reads the folder list).

(Before, this was the `worktree` extension and the workflow owned `/folders`. pi-config import deletes the old
`~/.pi/agent/extensions/worktree` copy, files with a sync record; a `~/.pi/agent/worktree.json` is still read, see Config.)

## Folders

| Command | What it does |
|---|---|
| `/folders add <path>` | Adds a folder to this session (relative to the working folder, `~` allowed) and reloads pi, so its skills and prompts load. Refused for a missing folder, the working folder and one already added. Inside a set, a git repo is attached as its worktree in the set (see Adding folders inside a set). |
| `/folders remove <path\|n>` | Removes an added folder by path or list number and reloads pi. |
| `/folders list` (or `/folders`) | The working folder and the added folders, numbered, with `(missing)` or `(not a git repo)`. |
| `pi --add-dir <path>` | Starts a session with extra folders (`;` separates several on Windows, `:` elsewhere). Applied when pi starts and on `/new`, not on a resume or a session switch; missing folders and the working folder are skipped with a warning. |

Tab completes everything: `/folders ` the subcommands, `add ` the subfolders of what you typed (one level per Tab,
`~` for home, hidden folders only after a typed `.`), `remove ` the added folders by number or path.

**The list.** The extension keeps the added folders (absolute, forward slashes, in the order added) in memory and saves
them as the public `session-folders` entry `{ "v": 1, "cwd": "<working folder, forward slashes>", "folders": [...] }`
(contract K1; builder `foldersEntry` and `sameFolders` in `../shared/session-folders.ts`). It is the only writer of that
entry (`boundary.test.ts` greps every extension for `appendEntry` with it) and appends one only when the list changed.
Readers (agents' judge and runner guard, the workflow, relay) use `foldersForCwd`: the newest entry, only when it names
the current working folder. At session start the list is seeded from that entry. A session saved before this extension
owned the list (no `session-folders` entry yet) takes the `folders` of the newest `workflow-state` entry once (read
only) and writes them as an entry.

**Follow rule (K1b).** At session start (not reload), when the newest entry names another working folder than the
current one, each added folder inside a git repo is replaced by the same path in the one worktree of that repo that sits
next to the working folder's repo (same parent folder), if it exists. Plain folders, folders without exactly one such
worktree and missing targets stay. A result equal to the working folder is dropped. A notice lists the moves. `/wt new`,
`/wt use` and `/wt done` write the new session's entry themselves (below), so the rule is only a fallback for sessions
moved by hand.

**Prompt.** Every turn sets the `workspace` system prompt section, also without added folders (a section deleted and
re-added would move): the working folder, the added folders that exist, the rules files (`AGENTS.md`, `CLAUDE.md`) of
the added folders with their paths and sizes and the instruction to read them before planning or changing anything
there (`addedFolderRules: "full"` loads their text into the prompt instead), the hint to use absolute paths and
`git -C <folder>`, and "The judge reviews every git repo listed here". Skills (`.pi/skills`, `.agents/skills`) and
prompts (`.pi/prompts`) of the added folders are added through `resources_discover`; a skill whose name pi already has (loaded for the session, or from an earlier added folder or skills dir) is left out, so pi does not warn about duplicates. The status bar shows `+N folders`.

## Worktree sets

| Command | What it does |
|---|---|
| `/wt new [NAME]` | Without NAME the name is automatic: the smallest `w1`..`w999` with no set folder and no `wt/w<N>` branch in any repo. With a UI an input shows it as the default (Enter accepts it, Esc cancels); without a UI it is used directly. Creates one worktree per git repo of this session (the working folder and every added folder) under `<root>/NAME/<repo>` on branch `wt/NAME`, starting from `origin/<default branch>` with no upstream. Links or copies the gitignored files, then opens a new Windows Terminal window (or a new VS Code terminal when pi runs in one, see VS Code) running pi in the working repo's worktree with `--add-dir` set to the other worktrees. Folders that are not git repos are passed through unchanged. The new session's file holds a `session-folders` entry with these folders (the worktrees for repos, plain folders unchanged), so it starts with them. The current session is not changed. |
| `/wt open [NAME]` | Reopens an existing set (without NAME, pick one from a list): starts pi on the set's newest earlier session (or a new one) in the set's working repo (the only repo, or the one named like this session's repo, otherwise you pick one), with `--add-dir` for the other repos, through the same launch path as `/wt new`. Refuses from a session inside that set and when another live pi session uses the set. When you quit an interactive pi session inside a set that still exists, a reminder is printed to stderr with how to reopen or remove it; nothing is ever deleted on quit. |
| `/wt use [NAME]` | Moves this conversation into a free workspace (a set no other live session uses), or back to the original folders (`/wt use original`, or pick `original folders`). Without NAME, pick from the free sets, `original folders` (inside a set) or `+ new workspace` (asks for a name and creates it). The conversation is copied into a new session file in the target repo, pi switches to it, and a message lists the new paths. The copy gets a `session-folders` entry: an added folder whose repo is in the target set moves to the same path in its worktree there; going back to the original folders, worktrees move back to the main checkouts (`mainRepoOf`); plain folders and other repos stay. Refused while a flow is executing (the workflow cancels the switch), for a set in use (`<set> is in use by pi <pid>`) and for the set this session already runs in. |
| `/wt unlink PATH` | Inside a set: removes the link `PATH` (relative to the repo, for example `node_modules`) in every repo of the set, never its target, so the workspace can install its own packages. The `.git/info/exclude` lines stay. |
| `/wt list` | Lists every set under `<root>` with its state (`delivered`, `has-work`, `in-use`, `broken` or `leftover`, and why, see Cleanup) and, per repo: branch, changed files, ahead/behind (or "not pushed: N commits" against the base branch when there is no upstream), whether `unity/Library` exists, and whether a Unity Editor is open for it (from one `unity status` call; `unknown` if it fails). |
| `/wt update [NAME]` | Brings a set up to date (without NAME: the set this session runs in, otherwise pick one from a list). For every repo (in parallel) it fetches, then: puts the set's branch back when the repo sits on a detached HEAD at a commit of the base branch (what `gh pr merge --delete-branch` leaves behind); fast-forwards a branch with no commits of its own to the base branch (`origin/HEAD`, `main` or `master`); resets a branch whose work was merged as a PR on GitHub (squash or rebase merge, found with `gh`; needs a clean tree); rebases unpushed own commits onto the base branch. Commits that are already pushed are never rebased (that would need a force push), a conflicting rebase is aborted and the branch is left as before, and other detached HEADs are reported and left alone. Uncommitted changes are allowed for a fast-forward (git refuses when it would overwrite one) but block a rebase or reset. |
| `/wt remove [NAME]` | Removes one set (without NAME, pick one from a list), see Cleanup. A `delivered` set (everything is in the base branch or in a merged PR) is removed after one confirmation. A set with work (`has-work`) is only removed after a second, explicit question that shows the commits and changes it would discard; they are backed up first. Refuses a set that is `in-use` (another live pi session, this session, or an open Unity Editor) or `broken`, and refuses without a UI. Removes the links first (never their targets), runs `git worktree remove`, then deletes the set's branch. Deletes the worktree's `Library/` with it. |
| `/wt rename [OLD] [NEW]` | Renames an unused, unpushed workspace (a picker and an input with the next free name when arguments are missing). Refused when NEW is a bad name or exists, OLD is in use or is this session's workspace, `wt/OLD` has an upstream or exists on `origin` (`branch is pushed; renaming would break its pull request`), or `wt/NEW` exists in a repo. Per repo it runs `git worktree move` and `git branch -m`; on a failure the repos already done are put back. `.pi-set.json` moves along with the new branch name. |
| `/wt clean` | Removes everything that is safe to remove in one go, see Cleanup. Fetches each original repo once, then lists what it will remove and what it keeps (with the reason) and asks once. |
| `/wt done` | Runs inside a worktree session: refuses while a Unity Editor is open in the set (a failing `unity status` only adds a warning), moves this conversation to the original folders (like `/wt use original`, added folders back to the main checkouts), then removes the set the session ran in with the same questions as `/wt remove`. If the set cannot be removed (it has work and you decline, or it is in use) the conversation stays in the original folders and the set is kept. |

While a `/wt` command or the automatic update runs, a widget above the editor shows a spinner, the current stage, the git command running now with its folder, and the elapsed time. It is hidden while a dialog is open and removed when the command ends.

## Automatic update

When an interactive pi session starts (or resumes) inside a set, the extension runs the same update as
`/wt update` for every repo of the set (in parallel), with one difference: a repo with uncommitted changes is
skipped. So a clean set follows `main` by itself, a repo left on a detached HEAD by a merged PR gets its
branch back, a branch delivered as a PR on GitHub is reset to `main`, and unpushed own commits are rebased
onto `main` (clean tree only; a conflict aborts the rebase and is reported; pushed commits are never
touched). The set's branch is also put back before each prompt, so a merge during the session does not
leave the repos detached. Headless pi processes (subagents, `pi -p`) never update, so they cannot move
files under a session that is working in the set. The fetches run before the session takes input (15 s
timeout per fetch, no credential dialog), so startup takes a few seconds longer. Nothing is shown when every
repo was already current; otherwise one line per repo. Turn it off with `"autoUpdate": false` in
`workspace.json`, or only the rebase with `"rebaseUnpushed": false`.

`NAME`: lowercase letters, digits, `.`, `_`, `-` (max 40, starts with a letter or digit).

Nothing is created unless every check passes (remote and base branch found, target folder free,
branch free, no two repos with the same folder name). If a step fails after worktrees were created,
the ones this run created are removed again (links first, then `git worktree remove --force` and
`git branch -D`, only for what this run made).

## Gitignored files

For every repo, each configured path that exists in the original repo and not yet in the worktree is:

- **linked** (`link`): a junction on Windows, a symlink elsewhere. Needs no extra disk space. Defaults:
  `.pi/git`, `.pi/npm`, `node_modules`. Only folders can be linked.
- **copied** (`copy`, never overwriting): defaults `unity/Assets/IecGenerated` and
  `unity/Assets/IecGenerated.meta`.

Unity's `Library/` is never touched: a worktree session does not get one.

## Config

`~/.pi/agent/workspace.json`, every key optional. No file means the defaults below. Without `workspace.json` the old
`~/.pi/agent/worktree.json` is read, with a notice once per pi process to rename it.

| Key | Default | Meaning |
|---|---|---|
| `root` | `<parent of the working repo>/wt` | Where sets are created. Absolute, no spaces or `;`. |
| `branchPrefix` | `wt/` | Branch is `<branchPrefix><name>`. |
| `launch` | `window` | `window`, `tab` (adds a tab to the newest Windows Terminal window) or `none` (print the command). |
| `piCommand` | `` | Empty: `~/.pi/agent/bin/pi.cmd` on Windows if it exists, otherwise `pi`. |
| `link` | see above | Paths (relative to each repo) to junction-link. |
| `copy` | see above | Paths (relative to each repo) to copy. |
| `vscode` | `true` | Open the new session in a VS Code terminal when pi runs in a VS Code terminal with the bridge installed. `false` always uses Windows Terminal. |
| `unityGuard` | `true` | Turns the Unity guard on or off in worktree sessions. |
| `autoUpdate` | `true` | Fast-forward the set's repos when a session starts inside it (see Automatic update). |
| `rebaseUnpushed` | `true` | Let the automatic update rebase unpushed own commits onto the base branch. `false` turns off only the automatic rebase; `/wt update` still rebases. |
| `addFolderWorktree` | `true` | `/folders add` inside a set attaches the repo's worktree in the set (created on the set's branch if missing). `false` attaches the folder as given. |
| `addedFolderRules` | `paths` | Rules files of added folders in the `workspace` prompt section: `paths` lists their paths and sizes, `full` loads their text. (It was a workflow.json key; that one is ignored now.) |
| `backupDays` | `30` | Days a backup ref of discarded work is kept; `/wt clean` deletes older ones. `0` keeps them until you delete them. |

## Running sessions and workspaces

Every interactive pi session with this extension writes `<agentDir>/live/<pid>.json` (cwd, added folders, set root, busy, the workflow's phase and stage from its `workflow:status` event), every 30 s and on each change, and deletes it on exit. A file counts when it is under 120 s old and its pid is alive; readers delete files of dead pids. The session list is the left side of the shared dock below the editor (`../shared/dock.ts`): workspace publishes `dock:lines {v:1, key:"wt-sessions", side:"left", lines}` and the dock owner draws it, next to relay's job column when relay is loaded (layout rule in `../shared/README.md`; alone, the list uses the full width as before). It lists the other live sessions one per line as `label: state` (at most 8; the last line is `+N more` when there are more).

`/wt new` writes `<set>/.pi-set.json` (`{ v, created, branch, repos: [{ main, dir }] }`). Sets made by older versions have none and work as before.

A workspace is a pool entry, not tied to a session: any session can `/wt use` a free one and move on to another or back home.

## Cleanup

`/wt list` and the removal commands sort a set into one state:

| State | Meaning |
|---|---|
| `delivered` | Every repo is clean and its work is in the base branch, or a merged PR (found with `gh`, which covers squash and rebase merges done on GitHub) has the repo's HEAD as its head commit. Safe to remove. |
| `has-work` | A repo has uncommitted changes or commits that are neither in the base branch nor in a merged PR, the set's branch holds such commits while the worktree sits elsewhere (for example a detached HEAD), a git call failed, or the base branch cannot be found. Removed only after an explicit discard. |
| `in-use` | Another live pi session runs in the set, this session does, or a Unity Editor is open in it. Never removed. |
| `broken` | A repo folder has no registered worktree or no original repo, a repo listed in `.pi-set.json` is missing, or a set without any repo folder holds files that are not a worktree. Never removed; fix it by hand. |
| `leftover` | No worktree is left, only empty folders and `.pi-set.json`. Safe to remove. |

`in-use` beats `broken`, `broken` beats `has-work`, `has-work` beats `delivered`; `leftover` is only a set without any repo folder.

**One removal path.** `/wt remove`, `/wt clean` and `/wt done` all run the same steps per repo: remove the links (never their targets), `git worktree remove`, then `git branch -D` of the set's branch (delivered work is proven, a discard has its backup; without a discard a branch with commits that the worktree's HEAD lacks is kept). A repo whose worktree is already gone is skipped, so running a command again finishes an interrupted removal. On Windows a folder that git could not delete because a process holds it is left to a detached sweeper that deletes only empty folders.

**Discard with backup.** For a `has-work` set, `/wt remove` shows up to 10 commits per repo and the number of changed files, and says that files git does not track are not backed up and will be lost. Before anything is deleted it writes `refs/wt-backup/<set>/<dir>/<yyyymmdd-hhmmss>` for the commits `...-branch` for the set's branch when it holds commits HEAD lacks, and `...-wip` for the tracked changes (`git stash create`), then removes with `--force`. A failing backup stops the removal. The report prints how to restore: `git -C <repo> switch -c <branch> <ref>` and `git -C <repo> stash apply <ref>-wip`. Backups older than `backupDays` are deleted by `/wt clean`.

**`/wt clean`** removes in one confirmation: `delivered` and `leftover` sets, stale worktree entries (`git worktree prune`, only entries whose folder is gone), local `<branchPrefix>*` branches that no worktree has checked out and whose tip is in the base branch or is the head of a merged PR, and expired backup refs. An idle workspace with no work counts as `delivered`, so `/wt clean` also removes unused pool workspaces; `/wt new` (or `+ new workspace` in `/wt use`) makes a new one when needed. Sets that are kept are listed with the reason, for example `w3: game has 2 unpushed commits; /wt remove w3 to discard`. Without a UI it only reports. Remote branches `origin/<branchPrefix>*` that match a merged PR and are not checked out are offered in a second, separate confirmation (also when the first one was declined) and deleted with a plain `git push origin --delete` (no force flag), only while `git ls-remote` still shows the tip that was checked; a branch that moved is kept. One failure does not stop the rest; the report lists what was removed, kept and failed.

pi session files are never deleted by any command.

## Shared files

Links such as `node_modules` and `.pi/git` point into the original repo. In a set, tool calls that would change the original through a link are refused (under the same `unityGuard` switch): `npm`/`pnpm`/`yarn` installs while `node_modules` is linked, recursive deletes (`rm -r`, `rmdir /s`, `Remove-Item -Recurse`, `rimraf`, `del /s`) naming a linked path, and `edit`/`write` inside a linked path. The message says to run `/wt unlink <path>`.

Git calls that fail because another process holds a git lock (`index.lock`, `cannot lock ref`) are retried after 1 s and after 3 s.

## Launching

Windows: `wt.exe -w new new-tab -d <cwd> --title "pi NAME" <pi> --session <file> --add-dir "A\;B"`. Windows Terminal
reads `;` as its own separator, so the extension escapes it. If `wt.exe` is not found, it falls
back to `cmd /c start`. On macOS and Linux nothing is started; the command is printed.

The process starts in the original repo (`<cwd>` above), not in the set, so no pi process holds a workspace folder. pi starts on a session file (`--session`): `/wt new` writes a header-only file whose cwd is the set's working repo, `/wt open` uses the newest earlier session of that folder or makes a new one, and pi moves to the file's own cwd.

## VS Code

When pi runs in a VS Code terminal, `/wt new` opens the session in a new focused terminal tab (titled `pi NAME`) of the same VS Code window instead of Windows Terminal. This needs the bundled `pi-terminal-bridge` extension in `vscode/`. It listens on a local named pipe and sets `PI_VSCODE_TERMINAL` (the pipe path) for every terminal of its window. pi sends it one JSON line `{name, cwd, shellPath, shellArgs}`.

Install: run `pi-config vscode` from the pi-config repo (or `./pi-config.sh vscode`). `pi-config setup` does it too when `code` is on PATH. Or by hand:

```
cd ~/.pi/agent/extensions/workspace/vscode
npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license -o "$TEMP/pi-terminal-bridge.vsix"
code --install-extension "$TEMP/pi-terminal-bridge.vsix" --force
```

Reload the VS Code window, then open a new terminal (terminals opened earlier lack the variable).

If the bridge fails, `/wt new` falls back to Windows Terminal and says why. If pi runs in VS Code but `PI_VSCODE_TERMINAL` is missing, it falls back and adds a hint. `vscode: false` or `launch: "none"` disables the bridge.

## Unity

Only the session in the original folder drives the open Unity Editor. A session that runs inside a
worktree set gets a system prompt section saying so, and the guard refuses `bash` calls with a
`unity` command, and `run_code` calls whose code runs one, that drive an Editor or run a project
(`command`, `cmd`, `recompile`, `list`, `job`, `mcp`, `run`, `test`, `build`, `pipeline`) unless
`--project-path` is inside the set. Any `UNITY_PROJECT_PATH=` assignment is refused. `unity status`,
`install` and similar pass. Sessions outside `<root>` are not restricted.

The guard reads command text only; it is not a sandbox. `cd` in the text is ignored when resolving
a relative `--project-path`, and commands built at runtime or started from a script file are not seen.

## Adding folders inside a set

In a session inside a set, `/folders add <path>` for a git repo attaches that repo's worktree in the set, not the original checkout (`/folders add` calls `worktreeForFolder` in `add-folder.ts` directly; the old `workflow:folder-add` event is gone). If a worktree of that repo already sits under the set, it is reused. Otherwise one is created like `/wt new` does: branch `<branchPrefix><set>` from the remote's default branch, gitignored files linked or copied, and the repo added to `.pi-set.json`; a progress line shows while it fetches and creates. A subfolder maps to the same subfolder in the worktree if it exists there, otherwise to the worktree root. Plain folders, folders already in the set and sessions outside a set are left alone. If the worktree cannot be created (target folder taken, branch already exists, no remote, git failure), nothing is added, nothing is left behind and the error is shown. `addFolderWorktree: false` turns this off.

## Contracts

- **W1. `worktree:create` event.** `pi.events.emit("worktree:create", { v: 1, name, folders?, bases?, claim })`: another extension asks for a set. The optional `bases` (object: source repo top level, forward slashes -> remote ref such as `origin/feat/x`) names the ref a repo's worktree starts from instead of the default branch; a ref that does not resolve is an error (`base <ref> not found in <top>`). The base is stored in `<set>/.pi-set.json` (`repos[].base`), and `/wt status`, update, remove and the delivered check read it; sets without one keep using `origin/HEAD`, `main` or `master`. The optional `folders` (array of strings) limits which of the session's added folders go into the set (compared without trailing slashes, case-insensitive on Windows; unknown entries are ignored; the working repo is always included); without it all added folders are used. The listener (registered at session start, claims synchronously) runs what `/wt new <name>` runs, with the name given so there is no prompt, and opens the terminal. The claim resolves to `{ name, branch, cwd, setRoot, launched, text, repos }` (`repos`: `{ top, cwd }` for every git repo in the set, the original top level and its worktree root, forward slashes) (`launched` false when the terminal could not open; `text` says why) or `{ error }` (bad name, not in a git repo, a failed step). Creating fetches, so give it a long timeout. Payload check: `create-event.ts`. The optional `launch: "none"` creates the set without opening a terminal or session: the reply has `launched: false` and `text: "created, not launched"`; any other value is an error. `/wt new` always launches.
- **W2. `worktree:remove` event.** `pi.events.emit("worktree:remove", { v: 1, name, force?, claim })`: remove a set with no dialog (`removeForEvent` in `manage.ts`). It fetches, then classifies the set: `in-use` and `broken` are always refused (even with `force`); a set with work (uncommitted, unpushed or an unmerged pushed branch) is refused unless `force: true`, which first writes the same backup refs as `/wt remove`; a delivered or leftover set is removed. The claim resolves to `{ removed, paths, backups, kept, warnings }` (`kept`: `<repo dir>: <branch>` for branches that were not deleted because they are ahead of HEAD or `branch -D` failed; `warnings` has "Unity Editor state unknown" when `unity status` failed) or `{ error }`.
- **W3. `worktree:add-repo` event.** `pi.events.emit("worktree:add-repo", { v: 1, name, folder, base?, claim })`: add the repo of `folder` to the existing set `name` (`addRepoToSet` in `add-folder.ts`), starting at `base` (a remote ref) when given. The claim resolves to `{ path, branch }` (`path`: the folder in the set, `branch`: the set branch) or `{ error }` (unknown set, not a git repo, repo already in the set).

## Relationship to the other extensions

Workspace imports only its own files and `../shared/` (`boundary.test.ts`), and no other extension imports it.

- **workflow** (being retired) only reads the folder list (`foldersForCwd`), never writes the entry or the `workspace`
  prompt section; its own `workflowRepos` section lists the repos a flow edited beyond the added folders. Workspace
  listens to its `workflow:status` event (K4) for the running-sessions list and reads its old `workflow-state` entry
  only to migrate a session (see Folders).
- **agents** reads the entry for the judge's repos and the runner guard's allowed folders.
- **relay** drives sets through the W1-W3 events and reads the entry.

## Limits

- If `wt/<name>` already exists in a newly added repo without a worktree, `/folders add` refuses; remove or rename that branch first.
- Terminals opened before the VS Code extension activated use Windows Terminal.
- If VS Code does not answer within 3 s the fallback opens, and the VS Code terminal can still appear late.
- Any process of the same user can ask the bridge to open a terminal running any program.
- Paths with spaces or `;` are not supported.
- Absolute paths inside tracked settings still point at the original folders.
- A branch can be checked out in only one worktree.
- Avoid `git gc` in the original repos while worktrees exist. `/wt clean` prunes only worktree entries whose folder is gone.
- The shared-file guard refuses recursive deletes of a link and of any folder that holds one (`rm -rf .`, `Remove-Item -Recurse <repo>`); it cannot see paths built at run time (variables, scripts).
- `node_modules` is shared with the original; a worktree that changes `package.json` should install its own.
- An added folder that is a subfolder of a repo is replaced by that repo's worktree root.
- Pushes to `main` stay blocked by each repo's own hook.
- pi is launched in the original repo (`--session` moves it to the set), so extensions that use `process.cwd()` see the original repo, not the workspace.
- `/wt clean` and the delivered check look at the 20 latest merged PRs of a branch name; without `gh` a squash merge is not recognised and the set counts as `has-work`.
- The running-sessions list sees only sessions on this machine, and only those that run this extension with a UI.
- Plain (non-git) folders come back only through the session's saved folders.
- The folder list is kept per working folder: after `/tree` jumps to a branch with another entry, run `/reload` to pick it up.
- On Windows, a pi started inside a set by an older version keeps that folder locked by its parent processes until pi exits (sessions launched by this version start in the original repo). `/wt done` treats that as removed and starts a detached cleanup that deletes the leftover empty folders (only empty folders, never files) for up to 2 minutes. If it cannot, delete them by hand.
- The progress spinner pauses while gitignored files are copied (a synchronous copy).

## Tests

```
node --experimental-strip-types --test *.test.ts
node --test vscode/request.test.js
```

## Completions

Every command and argument completes (`commands.ts`, tested in `commands.test.ts`). `/wt ` offers the subcommands with a description; `open`, `use`, `update`, `remove` and `rename` then list the set names (`use` also `original`; after `rename OLD ` the new name is free text); `unlink ` lists the linked paths of this session's set. `new`, `list`, `clean` and `done` take no argument to complete. `/folders`: see Folders.
