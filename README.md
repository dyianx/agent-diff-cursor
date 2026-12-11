# agent-diff-cursor

Show any coding agent's edits in Cursor as **inline diffs**: the same red and green hunks, the
same **Undo** / **Keep** buttons on each hunk, and the same **Undo File** / **Keep File** bar that
Cursor shows for its own agent. The agent can be OpenCode, Claude Code, a script, or anything
that can run a command.

![OpenCode, run in Cursor's terminal, adds discount codes to a small shop: its edits appear in cart.ts as red and green hunks with Undo and Keep buttons, and the new discounts.ts shows up in the Agent Changes panel. One hunk is undone, the others are kept, then Review Next File opens discounts.ts and Keep File keeps it.](docs/demo.gif)

It uses Cursor's own inline diff code, so the buttons, keyboard shortcuts (Ctrl+N, Ctrl+Shift+Y,
Ctrl+Enter), Ctrl+Z and "Review next file" all work as they do for Cursor's agent.

Cursor puts the file's buttons and arrows in a bar above the editor. To have them in a bar that
floats at the bottom middle of the editor instead, open Cursor Settings and set **Review Control
Location** to **Island**. The colours of the added and removed lines come from your colour theme
(`diffEditor.insertedLineBackground` and `diffEditor.removedLineBackground`), as for Cursor's own
agent; `workbench.colorCustomizations` in your settings can change them.

![An agent's edit to cart.ts shown in Cursor: removed lines in red, added lines in green, Undo and Keep buttons on a hunk, Undo File and Keep File at the top, and the Agent Changes panel listing the three files the agent changed or created, in their folders](docs/agent-changes.png)

It can also show a whole branch as inline diffs, to review it like a pull request
([Reviewing a branch](#reviewing-a-branch)).

The npm package is `agent-diff-cursor`; the command it installs is `agent-diff`.

It has three parts, and each needs the other two:

1. **A command-line tool**, `agent-diff`. You and your agents run it: `snapshot`, `show`,
   `compare` and the others.
2. **A Cursor extension**, `local.agent-diff`. `agent-diff install` installs it from the npm
   package (it is not in the marketplace). It holds the diff code, loads it into each Cursor
   window, and answers the command-line tool.
3. **A small patch** to one of Cursor's files (about ten lines). Extensions normally can't reach
   Cursor's inline diff code; the patch lets this extension load its diff code there. That's
   why the diffs look and work exactly like Cursor's own.

This is an independent tool. It is not made by, or affiliated with, Cursor or Anysphere. It works
by patching one of Cursor's files, which Cursor does not support. Read
[What it changes on your computer](#what-it-changes-on-your-computer) before you install it.

## Requirements

- Cursor. Tested with Cursor 3.29 to 3.34 on Windows. The code has paths for macOS and Linux,
  but they are not tested yet.
- Node.js 18 or newer.
- git, for changes made by shell commands and for reviewing branches.

## Install

```powershell
npm install -g agent-diff-cursor
```

Close Cursor completely, then run:

```powershell
agent-diff install
```

It patches Cursor and installs the extension, then asks which agents to set up (see
[Configure](#configure)). Start Cursor again and check that it worked:

```powershell
agent-diff status
```

Options:

- `--cursor <folder>` if Cursor is not in the default place
  (`%LOCALAPPDATA%\Programs\cursor` on Windows, `/Applications/Cursor.app` on macOS).
  You can also set `AGENT_DIFF_APP`.
- `--extensions-dir <folder>` if Cursor uses a different extensions folder.
- `--skip-extension` to only patch Cursor.

## Configure

`install` asks which agents should show their edits in Cursor: Claude Code, OpenCode, both, or
none. They are set up for all projects.

To answer without the question, pass `--agents claude,opencode` (or `none`).

To change it later, run `agent-diff setup`. It asks the same question, and Cursor can stay open.

This is what `setup` adds, if you'd rather do it by hand:

- **Claude Code:** the hooks from
  [examples/claude-code/settings.json](examples/claude-code/settings.json), in
  `~/.claude/settings.json`. Other hooks in the file stay as they are.

  ```json
  {
    "hooks": {
      "PreToolUse": [
        { "matcher": "Edit|Write|MultiEdit|NotebookEdit",
          "hooks": [{ "type": "command", "command": "agent-diff snapshot --stdin --quiet" }] },
        { "matcher": "Bash|PowerShell",
          "hooks": [{ "type": "command", "command": "agent-diff snapshot --git --stdin --quiet" }] }],
      "PostToolUse": [
        { "matcher": "Edit|Write|MultiEdit|NotebookEdit",
          "hooks": [{ "type": "command", "command": "agent-diff show --stdin --quiet" }] },
        { "matcher": "Bash|PowerShell",
          "hooks": [{ "type": "command", "command": "agent-diff show --git --stdin --quiet" }] }],
      "PostToolUseFailure": [
        { "matcher": "Bash|PowerShell",
          "hooks": [{ "type": "command", "command": "agent-diff show --git --stdin --quiet" }] }]
    }
  }
  ```

- **OpenCode:** the plugin [examples/opencode/agent-diff.ts](examples/opencode/agent-diff.ts),
  in `~/.config/opencode/plugins/`.
  It covers edits and shell commands, and was checked against OpenCode 2.4.1.
- **Any other agent:** have it run `agent-diff snapshot` on the files before an edit, and
  `agent-diff show` on the same files after it. See [Use](#use).

## Use

### Agent edits

Once an agent is set up, there is nothing to do: its edits show up in the open Cursor window as
inline diffs. Keep or undo them as you would for Cursor's own agent.

What the hooks do for each edit:

1. Before editing a file, the agent runs `agent-diff snapshot <file>`, which saves the file's
   current text.
2. The agent edits the file on disk.
3. The agent runs `agent-diff show <file>`, and the Cursor window that has the file's folder open
   shows the changes as inline diffs.

Several edits in a row are fine. If a file still has a diff on screen, a new `snapshot` keeps the
first one, so the hunks cover all the edits. Hunks you already kept stay kept.

**The Agent Changes panel.** While some agent edit waits for Keep or Undo, the Explorer shows an
**Agent Changes** panel that lists those files: a green plus for a file the agent created, a light
blue pencil for a changed one, in their folders, one row per folder. Click a file to open it
at its first change. The panel has no Keep or Undo of its own, on purpose: there
is no one button that keeps every change at once. Keep or undo each change, or the whole file, in
the file itself, with Cursor's buttons. The panel hides once every edit is kept or undone.
Cursor's own agent edits are not listed; they stay in Cursor's chat.

Diffs still waiting for review come back after a window reload or after you close and start
Cursor again, in the window that showed them. A file that changed meanwhile (another branch, a
stash) gets its diff back at a later start, once it holds the agent's text again; diffs not
shown for 30 days are forgotten.

### Changes made by shell commands

An agent can also change files by running a script or a command such as `sed`. A command doesn't
say which files it will change, so for commands the hooks use `--git` instead of file names:

- `agent-diff snapshot --git` before the command remembers which files git already sees as
  changed, and copies them.
- `agent-diff show --git` after the command asks git again and shows every file the command
  changed. For a file that was unchanged before, the text from before is git's saved copy.

This works in git repositories only. It doesn't see files that git ignores, or files outside the
repository. If two agents run commands in the same repository at the same time, a file one of
them changes can show up under the other one's command; it is still shown, just as part of the
other command.

### Reviewing a branch

```powershell
agent-diff compare --source feature
```

Run it inside the repository. It shows what `feature` changes, the way a pull request page
does: each changed file shows red and green lines against the commit where `feature` split off
from the main branch (`git merge-base`). Changes made on the main branch since then don't show.

1. It switches your checkout to `feature`, so the files you review are the ones you can run,
   test and search. If `feature` is already checked out, nothing is switched, and your
   uncommitted changes stay (they show in the diffs too). Otherwise, if you have uncommitted
   changes, it stops and prints the commands to put them aside (`git stash push`), to run the
   review again, and to get them back (`git stash pop`) afterwards. Or use `--worktree` (below).
2. The Cursor window that has the folder open shows the review. Nothing new opens.
3. Each changed file shows as inline diffs. Added files are all green; deleted files open as an
   empty page with all their lines in red. A renamed file is compared with its old name, so only
   what changed besides the move shows.

![A review of the branch feature/discounts against dev in two repositories, shop-api and shop-web: the Review panel groups the files by repository and folder, an icon for changed, added or deleted, and cart.ts shows its changes as inline diffs without Keep or Undo](docs/review.png)

`--destination <branch>` compares with another branch instead of the main branch (`origin/HEAD`,
then `main` or `master`). A remote branch such as `origin/feature` works too; with no local
branch it gets one, like `git switch` does. It doesn't fetch; run `git fetch` first if you need
the latest.

If the merge into the destination would have conflicts, it lists the files as a warning. The
review still opens.

**Commits.** A commit ID, a tag or `HEAD` works on either side, for example
`--source HEAD --destination 4f2a9c1`. Then the two are compared directly, whichever is older,
not from where they split off. A commit shows as its short ID and the first line of its message:
`HEAD 8b25a1a "Feature X" -> 402fbf7 "First version"`.

**`--merged`: the result of merging.** A pull request page shows your branch, but what lands in
the destination is the merge. `--merged` reviews that instead: git merges the source into the
destination without touching any branch (`git merge-tree`), puts the result in a commit that is
on no branch, and the review checks that out. Each file shows against the destination, so the
diffs list what the merge adds, while the files around them include everything the destination
got since the branch split off. Run and test it to see whether the branch still works after
merging. Files the merge conflicts in keep git's conflict markers (`<<<<<<< main` ...
`>>>>>>> feature`), and the command lists them. Edits made during a `--merged` review are on no
branch. Needs git 2.38 or newer.

**Moving around.** Cursor's own controls stay:

- the arrows and "1 of 3" on each change, to go to the next and previous change in the file;
- the file bar above the editor (or at the bottom, with Review Control Location set to Island),
  with "‹ 2 of 5 Files ›" to go to the next and previous changed file, and **Review next file**.

What's gone is **Keep** and **Undo**, on the changes, in the file bar (**Keep File**, **Undo
File**, **Keep all changes**) and in the bottom bar. Their shortcuts do nothing on review diffs:
the changes are already in the branch.

If an agent edits a file of the review, its edit shows as a normal agent diff, with Keep and
Undo. Once you keep or undo it, the review's diff comes back.

**The Review panel.** The Explorer gets a **Review** panel that lists the changed files, each with
a **Viewed** tick, like a pull request page. An icon and colour show what happened to each file: a
green plus for added, a light blue pencil for changed, a red bin for deleted, and a purple arrow for
renamed (with the old name beside it). The files sit in their folders, one row per folder, as in
the Explorer: `app` holds `icons`, which holds `help.svg`. Opening a file puts the cursor on its
first change. The status bar shows `feature 2/5 viewed`. **Alt+F5** opens the next file you
haven't ticked; **Shift+Alt+F5** goes to the previous file. The ticks are kept until the review
ends.

**Several repositories at once.** Run it in a folder that holds several repositories (a
"metarepo"), and every repository that has a branch named `feature` joins the review; the others
are left out, and it says so. Each one compares with its own main branch. The Review panel groups
the files by repository. Useful when a feature is split into one pull request per repository.

Each repository's row has its own **End Review** button when you point at it. It ends the
review of that repository only: in place it switches it back, with `--worktree` it closes its
files and deletes its copy. The other repositories stay in the review, and ending the last one
ends the whole review. A repository whose folder holds the others (a metarepo that is a git
repository itself) ends only with the whole review.

**Ending the review.** **Agent Diff: End Review** (in the panel's title bar, or the list behind the
status bar) removes the diffs and switches each repository back to the branch it was on. If you
have uncommitted changes, it asks first; git keeps them when it can. From the command line,
`agent-diff compare --end` does the same for every open review, and refuses when there are
uncommitted changes unless you add `--force`. It also stops when a file in the review window
has typing that is not saved; `--force` throws that typing away. If a repository can't switch
back (say, a file in the way), the review stays: clear the way as it says, then run
`agent-diff compare --end` again. If you stashed changes before the review, run the
`git stash pop` it printed.

**`--worktree`: review in a separate copy.** With `--worktree`, your checkout is left as it is.
The tool makes a copy of each repository on the branch (a git worktree, in the tool's data
folder, never in your project), and opens it in a new Cursor window. Ending the review closes the
window and deletes the copies; if you changed files in them, it asks first. Closing the window
yourself doesn't end the review, so the copies stay. To keep them from piling up out of sight:

- When Cursor starts and a review copy has no window open, a notice says so, with **Open It** and
  **End Review**.
- `agent-diff status` lists every review: its folder, whether its window is open, and how many
  files you changed in it.
- `agent-diff cleanup` deletes the copies whose window is closed, unless you changed files in
  them, and says what it deleted and what it kept. The next `compare` does the same.

A fresh copy only has the files git tracks: no `.env`, no `node_modules`, no build output. It's
fine for reading, but running the code there means setting it up first.

**`--worktree <name>`: review in a worktree you keep.** To run the code without setting it up for
each review, give the worktree a name:

```powershell
agent-diff compare --source feature --worktree review
```

- If the repository has a worktree with that folder name (`review`, or `myapp-review` for a
  repository named `myapp`), or at that path, the review uses it. A worktree you already have
  works the same way: `--worktree myapp-slot-2`.
- If not, it makes one next to the repository (`../myapp-review`) and keeps it after the
  review. Set it up once (copy `.env`, install the packages); later reviews with the same name
  reuse it.
- The review switches that worktree to the branch, just like an in-place review switches your
  checkout: it stops with the `git stash` advice if the worktree has uncommitted changes, and End
  Review switches it back. The worktree, and everything git ignores in it, stays.
- It shows in the Cursor window that has the worktree open, or opens one.
- Git puts a branch in one worktree at a time. If the branch is checked out in your main folder,
  the worktree gets the same commit without the branch, and the command says so.
- One repository at a time for now: in a folder of several repositories, review in place or with
  `--worktree` without a name.

### Commands

Run `agent-diff help` for the list, and `agent-diff help <command>` (or `agent-diff <command>
--help`) for a command's options and examples.

| Command | What it does |
|---|---|
| `snapshot <file>...` | Save the files as they are now. Run before editing. A missing file counts as a new file. |
| `show <file>... [--open]` | Show the changes since the snapshot in Cursor. `--open` also opens the file in a tab without taking focus. |
| `clear [<file>...]` | Stop showing this tool's diffs and forget the snapshots. No file means all of them. |
| `list` | List the inline diffs in each open Cursor window, marked "this tool", "review" or "Cursor". |
| `status` | Show whether Cursor is patched, which windows are reachable, and the open branch reviews: each one's folder, whether its window is open, and your changes in it. |
| `compare --source <ref> [--destination <ref>] [--merged] [--worktree [<name>]]` | Review a branch as inline diffs, like a pull request, or one commit against another. `--merged` reviews the result of merging. `--worktree` reviews in a new copy; `--worktree <name>` in a worktree you keep. In a folder of several repositories, reviews every one that has the branch. |
| `compare --end [--force]` | End the open branch reviews: switch the branches back, or close and delete the copies. |
| `cleanup` | Delete the `--worktree` review copies whose window is closed, unless you changed files in them. Says what it deleted and what it kept. |
| `install`, `setup`, `uninstall` | See [Install](#install), [Configure](#configure) and [Uninstall](#uninstall). |

`snapshot`, `show` and `clear` never fail the agent. Problems are printed as warnings and the
exit code is 0. Add `--quiet` to print only warnings.

`snapshot` and `show` also take `--stdin`: they read an agent hook's JSON from stdin and use the
file path in it (the `file_path`, `filePath`, `path` or `notebook_path` field, inside
`tool_input` when there is one). Scripts can send a list instead:
`{"cwd": "...", "files": ["a.ts", "b.ts"]}`. Relative paths are taken from the JSON's `cwd`.
When a script runs the command through a shell, send file names this way, not as arguments,
so a file name can never be run as a command.

Files are matched to the Cursor window that has their folder open. Files larger than 5 MB and
binary files are skipped.

### How it compares with Cursor's own agent

Compared step by step with Cursor 3.29's own agent in a test copy of Cursor:

| Action | Cursor's agent | This tool |
|---|---|---|
| Hunks, buttons and file bar after an edit | Same | Same |
| **Undo** on one hunk | Changes the editor, does not save | Same |
| **Undo** on the last hunk, or **Undo File** | Restores the old text and saves | Same |
| Undo on a file the agent created | Deletes the file and closes its tab | Same |
| **Keep** / **Keep File** | Removes the hunks, does not save | Same |
| Ctrl+Z after **Keep** or **Keep File** | The hunks come back | Same |
| Ctrl+Z right after the edit | Puts the old text back in the editor (unsaved), hunks disappear | Same |
| Ctrl+Z after **Undo** or **Undo File** | The text comes back, but not as hunks | Same |
| Typing outside the hunks | Counts as kept, no new hunk | Same |
| A second edit to the same file | Merges into the hunks on screen | Same |
| Window reload, or closing and starting Cursor | Hunks come back | Same: the hunks still waiting for review come back. Hunks you kept stay kept. |
| Cursor's agent window ("Agents" view) | No inline diffs | Same |

Cursor's own chat panel ("1 File · Undo · Keep · Review") only lists Cursor's agent edits, so
this tool's diffs do not appear there.

## What it changes on your computer

Everything the tool writes, and where:

| What | Where | Why |
|---|---|---|
| A small loader (about ten lines) added to the end of Cursor's `workbench.desktop.main.js` | Cursor's install folder, under `resources/app/out/vs/workbench/` | Cursor has no public way to add inline diffs. The loader finds two of Cursor's internal names and loads the diff code from the extension. |
| The checksum of that file in Cursor's `product.json` | Cursor's install folder, under `resources/app/` | Without it, Cursor reports a corrupt install. |
| Copies of both files as they were before | `%LOCALAPPDATA%\agent-diff\backups\<Cursor version>-<commit>\` | So the originals can always be put back. |
| The extension `local.agent-diff` | Cursor's extensions folder | It holds the diff code, loads it into each window, and answers the command line. |
| Hooks or a plugin for each agent you chose | See [Configure](#configure) | So the agent runs `snapshot` and `show`. The old settings file is copied to `%LOCALAPPDATA%\agent-diff\backups\agent-settings\` first. |
| For a one-project setup: one line in the repository's `.git/info/exclude` | Your project's `.git` folder | So git ignores the settings file or plugin it added. This file is local and never committed. |
| Snapshots of files before an agent edits them | `%LOCALAPPDATA%\agent-diff\snapshots\` | The "before" text of each diff. |
| A list of changed files before each shell command | `%LOCALAPPDATA%\agent-diff\command-runs\` | To find out what the command changed. |
| One folder per open Cursor window, with request and answer files | `%LOCALAPPDATA%\agent-diff\windows\` | How the command line talks to Cursor windows. |
| One folder per branch review: which files changed, the branch each repository was on, the Viewed ticks | `%LOCALAPPDATA%\agent-diff\compares\` | Until the review ends. |
| With `--worktree`: copies of your repositories (git worktrees) | `%LOCALAPPDATA%\agent-diff\compares\` | Until the review ends. |

These paths are for Windows. On macOS `%LOCALAPPDATA%\agent-diff` is
`~/Library/Application Support/agent-diff`, and on Linux `~/.local/state/agent-diff`.
Only your user can open this folder. Set `AGENT_DIFF_HOME` to use another one.

What it does not do:

- It opens no network port and sends nothing over the network.
- It writes nothing into your project's files, apart from the agent settings above when you
  choose a one-project setup. Review copies live in `%LOCALAPPDATA%\agent-diff\compares\`.
- It does not change your branches, except for `compare` without `--worktree`, or with
  `--worktree <name>`: that switches your checkout (or that worktree) to the reviewed branch or
  commit (never with uncommitted changes), may make a local branch for a remote one, and
  switches back when the review ends. `--worktree <name>` may also make that worktree next to
  your repository, and keeps it. A `--merged` review adds one commit to the repository that is
  on no branch; git deletes it on its own some time after the review ends. With `--worktree`
  it makes its copies with `git worktree add`, which ending the review removes again.

Clean-up:

- A snapshot is deleted when its file has no hunks left, after `clear`, or after 30 days (7 days
  if it was never shown).
- Request and answer files are deleted once answered.
- A review's folder is deleted when you end the review. A `--worktree` copy whose window you
  closed yourself stays until you end its review, run `agent-diff cleanup`, or run the next
  `compare`; the last two keep it if you changed files in it. When Cursor starts, a notice
  tells about each such copy.

### How the pieces talk to each other

1. When a Cursor window starts, the extension loads the diff code into it through the loader.
   The diff code uses Cursor's own inline diff service, which is why the hunks, buttons and
   shortcuts are Cursor's own.
2. The extension writes a `window.json` file in `windows/<window id>/` with the folders that
   window has open, and updates it every few seconds.
3. `agent-diff show` finds the window that has the file's folder open, writes a request file
   there, and waits for the answer file.
4. The extension reads the request, shows the diff, and writes the answer.

Because the diff code ships in the extension, an update to it only needs the new extension and a
window reload, not `install`.

## After a Cursor update

**An update replaces the patched file, so the patch has to be applied again.** When Cursor
starts without the patch, the extension shows a warning with a **Re-apply Patch** button. It
patches Cursor and then offers **Quit Cursor**. Start Cursor again to load the patch.

Only a full restart works. After a window reload, Cursor would still check the old file and say
the install "appears to be corrupt".

You can also close Cursor and run `agent-diff install` again.

If a Cursor update renamed something the diff code uses, the extension says what is missing, and
`status` prints it too. Then this tool needs an update for that Cursor version.

## Troubleshooting

Start with:

```powershell
agent-diff status
```

It shows whether Cursor is patched, which windows are reachable, and any open branch reviews,
with each one's folder and whether its window is open.

- **Cursor says the installation "appears to be corrupt".** Cursor's files were patched or
  unpatched while it was running. Quit Cursor completely and start it again. If the notice stays,
  close Cursor and run `agent-diff install` again, which sets the checksum.
- **"No Cursor window with the extension is open."** Open the project folder in Cursor. If a
  window is open but not listed, check that the `local.agent-diff` extension is installed and
  turned on, then reload the window.
- **An edit does not show as a diff.** Run `agent-diff list` to see what each window has.
  Check that:
  - the file is inside a folder open in Cursor,
  - it isn't binary or larger than 5 MB,
  - for shell commands, the folder is a git repository and git doesn't ignore the file.
- **Something else looks wrong.** Run `agent-diff uninstall` and restart Cursor. That puts
  Cursor back as it was.

## Uninstall

Close Cursor, then run:

```powershell
agent-diff uninstall
```

It removes the patch, the extension, and the agents' hooks (for all projects and for the current
folder). It also deletes `--worktree` review copies whose window is closed, unless you changed
files in them. A review that switched your checkout stays: end it first with
`agent-diff compare --end`.
Then remove the command:

```powershell
npm uninstall -g agent-diff-cursor
```

`%LOCALAPPDATA%\agent-diff` (snapshots and backups) stays. Delete it by hand if you don't need it.

## Limits

- Cursor only. Tested with Cursor 3.29 to 3.34 on Windows. The patch looks for two of Cursor's
  internal names and stops with a clear message if a Cursor version changed them. The diff code
  checks the rest when a window starts.
- Patching Cursor's files is not supported by Cursor.
- A branch review shows the branch's own changes. You can't comment on lines or post to GitHub
  or Bitbucket yet.
- One branch review per Cursor window, and per checkout or worktree.
- See [TODO.md](TODO.md) for changes that don't show as diffs yet.

## Building from source

```powershell
npm install
npm run build
npm link
```

`npm link` puts the `agent-diff` command on your PATH from this folder. Then run
`agent-diff install` as above.

## Releasing

Set the new version in `package.json`, `extension/package.json` and `package-lock.json`, commit,
and push a tag named after it (`v0.8.0`). The
[publish workflow](.github/workflows/publish.yml) checks that the tag matches `package.json`,
builds, and stages the version on npm. It goes live once you approve it, with 2FA, under
**Staged Packages** on npmjs.com or with `npm stage approve <stage-id>` (`npm stage reject`
drops it). npm trusts the workflow directly (a "trusted publisher" in the package's npm
settings), so no npm token is needed, and the workflow cannot approve on its own.
