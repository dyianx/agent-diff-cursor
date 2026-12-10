# agent-diff-cursor

Show any coding agent's edits in Cursor as **inline diffs**: the same red and green hunks, the
same **Undo** / **Keep** buttons on each hunk, and the same **Undo File** / **Keep File** bar that
Cursor shows for its own agent. The agent can be OpenCode, Claude Code, a script, or anything
that can run a command.

It uses Cursor's own inline diff code, so the buttons, keyboard shortcuts (Ctrl+N, Ctrl+Shift+Y,
Ctrl+Enter), Ctrl+Z and "Review next file" all work as they do for Cursor's agent.

![An agent's edit to cart.ts shown in Cursor: removed lines in red, added lines in green, Undo and Keep buttons on a hunk, and Undo File and Keep File at the top](docs/inline-diff.png)

It can also show a whole branch as inline diffs, to review it like a pull request.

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

- Cursor. Tested with Cursor 3.29 and 3.32 on Windows. The code has paths for macOS and Linux,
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

`install` asks two questions:

- Which agents should show their edits in Cursor: Claude Code, OpenCode, both, or none.
- For all projects, or only the current folder.

To answer without questions, pass `--agents claude,opencode` (or `none`) and `--scope global` or
`--scope project`.

To change it later, or to set up another project, run `agent-diff setup` in that folder. It asks
the same questions, and Cursor can stay open.

This is what `setup` adds, if you'd rather do it by hand:

- **Claude Code:** the hooks from
  [examples/claude-code/settings.json](examples/claude-code/settings.json), in
  `~/.claude/settings.json` for all projects, or in `.claude/settings.local.json` for one project
  (your personal settings, not shared with your team). Other hooks in the file stay as they are.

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
  in `~/.config/opencode/plugins/` for all projects, or in `.opencode/plugins/` for one project.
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

Diffs still waiting for review come back after a window reload or after you close and start
Cursor again.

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
agent-diff compare --source feature --destination main
```

Run it inside the repository. It shows what merging `feature` into `main` would change, the way
a pull request does:

1. Git merges the two in memory (`git merge-tree`). Your checkout and your branches are not
   touched. If the merge has conflicts, it stops and lists the files; fix them first (for
   example, merge `main` into `feature`), then compare again.
2. It makes a copy of the repository with the merge result in it (a git worktree, in the tool's
   data folder, never in your project), and opens it in a new Cursor window.
3. Each changed file shows red and green lines against `main`. Each change keeps Cursor's
   arrows and "1 of 3" to go to the next and previous change, but has no Keep / Undo buttons, and
   their shortcuts do nothing: the changes are already in the branch. Added files are all green;
   deleted files open as all red lines.

In the review window:

- The status bar shows `feature → main (3)`. Click it, or run **Agent Diff: Review Files**, to
  pick a file. **Alt+F5** and **Shift+Alt+F5** go to the next and previous changed file.
- **Agent Diff: End Review** (also in that list) closes the window and deletes the copy. If you
  changed files in it, it asks first.

From the command line, `agent-diff compare --end` does the same for every open review. It keeps a
review you changed files in, unless you add `--force`.

If you close a review window yourself, its copy stays until the next `compare`, which deletes it
(unless you changed files in it).

Any git name works for `--source` and `--destination`: a branch, a tag, a commit, or a remote
branch such as `origin/main`. It doesn't fetch; run `git fetch` first if you need the latest.

### Commands

| Command | What it does |
|---|---|
| `snapshot <file>...` | Save the files as they are now. Run before editing. A missing file counts as a new file. |
| `show <file>... [--open]` | Show the changes since the snapshot in Cursor. `--open` also opens the file in a tab without taking focus. |
| `clear [<file>...]` | Stop showing this tool's diffs and forget the snapshots. No file means all of them. |
| `list` | List the inline diffs in each open Cursor window, marked "this tool", "review" or "Cursor". |
| `status` | Show whether Cursor is patched, which windows are reachable, and the open branch reviews. |
| `compare --source <ref> --destination <ref>` | Review a branch as inline diffs in a new window. |
| `compare --end [--force]` | End the open branch reviews. |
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
| Copies of both files as they were before | `backups/<Cursor version>-<commit>/` in the data folder | So the originals can always be put back. |
| The extension `local.agent-diff` | Cursor's extensions folder | It holds the diff code, loads it into each window, and answers the command line. |
| Hooks or a plugin for each agent you chose | See [Configure](#configure) | So the agent runs `snapshot` and `show`. The old settings file is copied to `backups/agent-settings/` in the data folder first. |
| For a one-project setup: one line in the repository's `.git/info/exclude` | Your project's `.git` folder | So git ignores the settings file or plugin it added. This file is local and never committed. |
| Snapshots of files before an agent edits them | `snapshots/` in the data folder | The "before" text of each diff. |
| A list of changed files before each shell command | `command-runs/` in the data folder | To find out what the command changed. |
| One folder per open Cursor window, with request and answer files | `windows/` in the data folder | How the command line talks to Cursor windows. |
| Review copies of your repository (git worktrees) | `compares/` in the data folder | One per branch review, until it is ended. |

The data folder is `%LOCALAPPDATA%\agent-diff` on Windows,
`~/Library/Application Support/agent-diff` on macOS, and `~/.local/state/agent-diff` on Linux.
Only your user can open it. Set `AGENT_DIFF_HOME` to use another folder.

What it does not do:

- It opens no network port and sends nothing over the network.
- It writes nothing into your project's files, apart from the agent settings above when you
  choose a one-project setup. Review copies live in the data folder.
- It does not change your branches or your checkout. `compare` only reads them, and makes its
  copy with `git worktree add`, which ending the review removes again.

Clean-up:

- A snapshot is deleted when its file has no hunks left, after `clear`, or after 30 days (7 days
  if it was never shown).
- Request and answer files are deleted once answered.
- A review copy is deleted when you end the review, or on the next `compare` if you closed its
  window yourself.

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

It shows whether Cursor is patched, which windows are reachable, and any open branch reviews.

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
folder). It also deletes review copies whose window is closed, unless you changed files in them.
Then remove the command:

```powershell
npm uninstall -g agent-diff-cursor
```

The data folder (snapshots and backups) stays. Delete it by hand if you don't need it.

## Limits

- Cursor only. Tested with Cursor 3.29 and 3.32 on Windows. The patch looks for two of Cursor's
  internal names and stops with a clear message if a Cursor version changed them. The diff code
  checks the rest when a window starts.
- Patching Cursor's files is not supported by Cursor.
- A branch review shows the merge result only. You can't comment on lines or post to GitHub or
  Bitbucket yet.
- See [TODO.md](TODO.md) for changes that don't show as diffs yet.

## Building from source

```powershell
npm install
npm run build
npm link
```

`npm link` puts the `agent-diff` command on your PATH from this folder. Then run
`agent-diff install` as above.
