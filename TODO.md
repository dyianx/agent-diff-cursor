# TODO

The goal: every change an agent makes shows in Cursor as a diff you can keep or undo.

## Comments on branch reviews

- An "Add comment to this line" action in a review window, kept with the review like the
  Viewed ticks.
- Post the comments to the pull request on GitHub or Bitbucket, through their APIs.

## Changes that don't show yet

- Files outside the folders open in Cursor. Check first whether Cursor's own agent shows diffs
  for those, and whether "review next file" goes to them.
- Shell commands in folders that aren't git repositories.
- Shell commands that change files git ignores.

## Smaller issues

- Retake docs/review.png and docs/agent-changes.png: the panels now show files in folders, not
  by their whole path.
- A diff brought back by Ctrl+Z is labelled as Cursor's own, not as agent-diff's. Its new ID is
  probably not in the extension's list of our diffs.
- Running a test copy of Cursor registers it as the program that opens `cursor://` links, and
  points the Start menu's `Cursor.lnk` at itself, so links and the shortcut open the test copy.
  Starting the real Cursor should register it back. Test runs should avoid this, or repair the
  shortcut afterwards.
