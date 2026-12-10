# agent-diff-cursor

Show any coding agent's edits in Cursor as **inline diffs**: the same red and green hunks, the
same **Undo** / **Keep** buttons on each hunk, and the same **Undo File** / **Keep File** bar that
Cursor shows for its own agent. The agent can be OpenCode, Claude Code, a script, or anything
that can run a command.

It uses Cursor's own inline diff code, so the buttons, keyboard shortcuts (Ctrl+N, Ctrl+Shift+Y,
Ctrl+Enter), Ctrl+Z and "Review next file" all work as they do for Cursor's agent.

It can also show a whole branch as inline diffs, to review it like a pull request (see
[Reviewing a branch](#reviewing-a-branch)).

The npm package is `agent-diff-cursor`; the command it installs is `agent-diff`.

This is an independent tool. It is not made by, or affiliated with, Cursor or Anysphere.

## How it works

1. Before editing a file, the agent runs `agent-diff snapshot <file>`.
   This saves the file's current text.
2. The agent edits the file on disk.
3. The agent runs `agent-diff show <file>`.
   The open Cursor window shows the changes as inline diffs.

Cursor has no public way to add inline diffs, so `install` does two things:

- It adds a small loader (about ten lines) to Cursor's `workbench.desktop.main.js`. The loader
  only finds two of Cursor's internal names and loads the real diff code, which ships in the
  extension. It also updates the file's checksum in `product.json` so Cursor does not report a
  corrupt install. The original files are backed up first.
- It installs a small extension (`local.agent-diff`). When a Cursor window starts, the extension
  loads the diff code into it through the loader. The command line then reaches each open window
  through files in the tool's private data folder: it writes a request file, and the window
  writes back an answer. No network port is opened.

Because the diff code ships in the extension, an update to it only needs the new extension and
a window reload, not `install`.

## Install

Needs Node.js 18 or newer.

```powershell
npm install -g agent-diff-cursor
```

Close Cursor completely, then run:

```powershell
agent-diff install
```

It patches Cursor, then asks which agents should show their edits in Cursor (Claude Code,
OpenCode, or both), and whether for all projects or only the current folder. It adds the hooks
for you (see [Using it from an agent](#using-it-from-an-agent)). To answer without questions, pass
`--agents claude,opencode` (or `none`) and `--scope global` or `--scope project`.

Start Cursor again. Check that it worked:

```powershell
agent-diff status
```

Options:

- `--cursor <folder>` if Cursor is not in the default place
  (`%LOCALAPPDATA%\Programs\cursor` on Windows, `/Applications/Cursor.app` on macOS).
  You can also set `AGENT_DIFF_APP`.
- `--extensions-dir <folder>` if Cursor uses a different extensions folder.
- `--skip-extension` to only patch Cursor.

**After every Cursor update, the patch has to be applied again.** An update replaces the
patched file. When Cursor starts without the patch, the extension shows a warning with a
**Re-apply Patch** button. It patches Cursor and then offers **Quit Cursor**: start Cursor again
to load the patch. (Only a full restart works. After a window reload Cursor would still check the
old file and report a corrupt install.) You can also close Cursor and run `install` again.
`status` tells you when the patch is missing.

If a Cursor update renamed something the diff code uses, the extension says what is missing,
and `status` prints it too.

To set up the agents again later, or in another project, run `agent-diff setup` in that
folder. It asks the same questions, and Cursor can stay open.

To remove it: close Cursor and run `agent-diff uninstall`. It removes the patch, the extension,
and the agents' hooks for all projects and for the current folder.

## Commands

| Command | What it does |
|---|---|
| `snapshot <file>...` | Save the files as they are now. Run before editing. A missing file counts as a new file. |
| `show <file>... [--open]` | Show the changes since the snapshot in Cursor. `--open` also opens the file in a tab without taking focus. |
| `clear [<file>...]` | Stop showing this tool's diffs and forget the snapshots. No file means all of them. |
| `list` | List the inline diffs in each open Cursor window, marked "this tool", "review" or "Cursor". |
| `status` | Show whether Cursor is patched, which windows are reachable, and the open branch reviews. |
| `compare --source <ref> --destination <ref>` | Review a branch as inline diffs in a new window. See below. |
| `compare --end [--force]` | End the open branch reviews. |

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

## Using it from an agent

Any agent with "before tool" and "after tool" hooks can call the two commands. Set it up for
one project, or once in your global agent settings for every project.

`agent-diff install` and `agent-diff setup` do this for you. This is what they add, if you'd
rather do it by hand:

- **Claude Code:** the hooks from
  [examples/claude-code/settings.json](examples/claude-code/settings.json), in
  `~/.claude/settings.json` for all projects, or in `.claude/settings.local.json` for one project
  (your personal settings, not shared with your team). Other hooks in the file stay as they are,
  and the old file is saved in `%LOCALAPPDATA%\agent-diff\backups\agent-settings` first:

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
- **Anything else:** run `snapshot` on the files before the edit, and `show` on the same files
  after it.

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

Several edits in a row are fine. If a file still has a diff on screen, a new `snapshot` keeps the
first one, so the hunks cover all the edits. Hunks you already kept stay kept.

## Reviewing a branch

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
3. Each changed file shows red and green lines against `main`. There are no Keep / Undo
   buttons: it is for reading. Added files are all green; deleted files open as all red lines.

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

## How it behaves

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

## Limits

- A branch review shows the merge result only. You can't comment on lines or post to GitHub or
  Bitbucket yet.
- Cursor only. Tested with Cursor 3.29 and 3.32 on Windows. The patch looks for two of
  Cursor's internal names and stops with a clear message if a Cursor version changed them.
  The diff code checks the rest when a window starts.
- Patching Cursor's files is not supported by Cursor. If something looks wrong, run
  `uninstall` and restart Cursor.
- Snapshots are kept in `%LOCALAPPDATA%\agent-diff\snapshots` (macOS:
  `~/Library/Application Support/agent-diff`, Linux: `~/.local/state/agent-diff`). Only your user
  can open this folder.
  A snapshot is deleted when its file has no hunks left, after `clear`, or after 30 days (7 days
  if it was never shown).
  Branch reviews are kept in `compares\` in the same folder until they are ended.
  The requests the command line sends to Cursor windows go in the same folder
  (`windows\<window id>\`), never in your project, and are deleted once answered.
  Set `AGENT_DIFF_HOME` to use another folder.

## Building from source

```powershell
npm install
npm run build
npm link
```

`npm link` puts the `agent-diff` command on your PATH from this folder.
