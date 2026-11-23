# TODO

The goal: every change an agent makes shows in Cursor as a diff you can keep or undo.

## Keep the hunks when Cursor closes

Today the hunks live only in the open Cursor window. Close Cursor and they are gone, while the
files on disk still hold the agent's changes.

- When Cursor starts, the extension goes through the saved snapshots
  (`%LOCALAPPDATA%\agent-diff\snapshots`). For each file in the open folders that still differs
  from its snapshot, it shows the hunks again.
- When you keep or undo part of a file, save the new "before" text as its snapshot, so a restart
  doesn't bring back hunks you already reviewed. When a file has no hunks left, delete its
  snapshot.
- Snapshots are deleted after a day. Keep the ones whose hunks still wait for review.

## Changes that don't show yet

- Files outside the folders open in Cursor. Check first whether Cursor's own agent shows diffs
  for those, and whether "review next file" goes to them.
- Shell commands in folders that aren't git repositories.
- Shell commands that change files git ignores.

## Smaller issues

- A diff brought back by Ctrl+Z is labelled as Cursor's own, not as agent-diff's. Its new ID is
  probably not in the extension's list of our diffs.
- Running the test copy of Cursor registers it as the program that opens `cursor://` links, so
  links and shortcuts can open the test copy. Starting the real Cursor should register it back.
  Test runs should avoid this.
