// Keeps agent diffs through a window reload or a Cursor restart.
//
// Cursor keeps inline diffs only in the open window. So the snapshot of each shown diff stays on
// disk while the diff waits for Keep or Undo, and this window keeps it up to date: when hunks are
// kept, or typing outside the hunks counts as kept, the snapshot takes the diff's new text from
// before; when the diff is done, the snapshot is deleted (and saved again if Ctrl+Z brings the
// diff back). When the window starts, each snapshot it showed is shown again.
//
// The snapshot keeps the key of the window that shows it (its workspace file, else its open
// folder, see makeWindowKey). Only that window keeps it up to date or shows it again: not a
// window with a parent folder open, nor a workspace window that lists the same folder, while the
// window that showed it reloads, or is closed and opened again later.
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { DiffOriginal, PATCH_COMMANDS, ShowResult, makeWindowKey, toComparablePath } from "../shared/common";
import { getComparesFolder, isInside, runGit } from "../shared/compares";
import { Snapshot, deleteSnapshot, listSnapshots, readFileForSnapshot, readSnapshot, saveSnapshot } from "../shared/snapshots";
import { findWindowForFile, listWindows } from "../cli/windows";

/** Safety net besides Cursor's change events: typing outside hunks changes no diff info. */
const CHECK_EVERY_MS = 5_000;
/** How often a diff that still waits marks its snapshot as not old (see deleteOldSnapshots). */
const STILL_OPEN_EVERY_MS = 24 * 60 * 60 * 1000;
/** How long after the agent's "snapshot" its edit's "show" is still waited for. */
const NEXT_EDIT_WAIT_MS = 30 * 60 * 1000;

export type CallDiffCode = <T>(command: string, ...args: unknown[]) => Promise<T>;
/** Runs one task at a time, shared with the CLI's requests, so a check never runs halfway through a "show". */
export type RunInTurn = <T>(task: () => Promise<T>) => Promise<T>;

const toLines = (text: string) => text.split(/\r\n|\r|\n/).join("\n");

/** The file as the agent's diff showed it: its text "after". */
type AfterText = { existed: boolean; content: string };

/**
 * A snapshot with the key of the window that shows its diff, and the file's text after the
 * agent's edit as last seen. Older snapshots have only that window's open folder, or neither.
 */
type WindowSnapshot = Snapshot & { windowFolder?: string; windowKey?: string; after?: AfterText };

/** The file on disk now, or undefined when it can't be read as text. */
function readAfterText(filePath: string): AfterText | undefined {
  const current = readFileForSnapshot(filePath);
  return "skipReason" in current ? undefined : { existed: current.existed, content: toLines(current.content) };
}

const isSameAfterText = (a: AfterText | undefined, b: AfterText | undefined) =>
  a !== undefined && b !== undefined && a.existed === b.existed && a.content === b.content;

/**
 * For older snapshots, which don't keep the text after: true when git has the file just as it is
 * on disk (tracked, not changed, not ignored), as after a branch switch or a stash. An agent's
 * edit that waits for review is most often not committed. Outside git: false.
 */
function isCommittedAsIs(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const result = runGit(path.dirname(filePath), ["status", "--porcelain", "--ignored", "--", path.basename(filePath)]);
  return result.ok && result.output.length === 0;
}

function getOpenFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath);
}

/** This window's key: the same over a reload, and different for each open window. */
export function getWindowKey(): string {
  const workspaceFile = vscode.workspace.workspaceFile;
  // A workspace that was never saved has an "untitled:" address instead of a file.
  const file = workspaceFile && (workspaceFile.scheme === "file" ? toComparablePath(workspaceFile.fsPath) : workspaceFile.toString());
  return makeWindowKey(file, getOpenFolders());
}

/** This window's open folder that holds the file. The deepest one wins, as in findWindowForFile. */
function findMyFolderFor(filePath: string): string | undefined {
  return getOpenFolders().filter((folder) => isInside(filePath, folder)).sort((a, b) => b.length - a.length)[0];
}

export class SavedDiffs implements vscode.Disposable {
  private isStarted = false;
  private checkTimer: NodeJS.Timeout | undefined;
  private soonTimer: NodeJS.Timeout | undefined;
  /** Snapshots deleted because their diff was done, by file. Ctrl+Z can bring the diff back. */
  private readonly doneSnapshots = new Map<string, WindowSnapshot>();
  /** Snapshots not shown again at start, as the file changed since (see showAgain): left alone. */
  private readonly notShownAgain = new Set<string>();

  constructor(
    private readonly windowId: string,
    private readonly callDiffCode: CallDiffCode,
    private readonly runInTurn: RunInTurn,
    private readonly log: vscode.OutputChannel,
  ) {}

  dispose(): void {
    clearInterval(this.checkTimer);
    clearTimeout(this.soonTimer);
  }

  /** Show the saved diffs again, then keep the snapshots up to date. */
  async start(): Promise<void> {
    await this.runInTurn(async () => {
      for (const snapshot of this.findMySnapshots()) await this.showAgain(snapshot);
    });
    this.isStarted = true;
    this.checkTimer = setInterval(() => this.checkSoon(0), CHECK_EVERY_MS);
  }

  /** After the CLI's "show": from now on this window keeps the snapshot. */
  markShown(filePath: string): void {
    const snapshot: WindowSnapshot | undefined = readSnapshot(filePath);
    this.notShownAgain.delete(toComparablePath(filePath));
    if (snapshot) {
      const windowKey = getWindowKey();
      // The edit "snapshot" kept it for is shown now.
      saveSnapshot({ ...snapshot, shown: true, windowFolder: findMyFolderFor(filePath), windowKey, after: readAfterText(filePath), updatedAt: Date.now(), nextEditAt: undefined } as WindowSnapshot);
    }
    this.checkSoon(300);
  }

  /**
   * After Keep or Undo from the Agent Changes panel: the diff is done, so its snapshot goes now,
   * not at the next check. A window closed right after Keep All would otherwise show the kept
   * diffs again at its next start.
   */
  diffDone(filePath: string, how: "kept" | "undone"): void {
    const file = toComparablePath(filePath);
    const snapshot = this.findMySnapshots().find((mine) => toComparablePath(mine.path) === file);
    if (snapshot) this.finishSnapshot(snapshot, how);
  }

  /**
   * The snapshot of a diff that is done: deleted, unless the agent's "snapshot" kept it for its
   * next edit meanwhile. Then that edit's "show" needs it, so it is kept, unshown: with the
   * agent's text after a Keep, or the text from before after an Undo. When the caller doesn't
   * know which, the file tells: after an Undo it holds the text from before again.
   */
  private finishSnapshot(snapshot: WindowSnapshot, how?: "kept" | "undone"): void {
    this.doneSnapshots.set(toComparablePath(snapshot.path), snapshot);
    const isWaitedFor = snapshot.nextEditAt !== undefined && Date.now() - snapshot.nextEditAt < NEXT_EDIT_WAIT_MS;
    if (!isWaitedFor) {
      deleteSnapshot(snapshot.path);
      return;
    }
    const before = { existed: snapshot.existed, content: toLines(snapshot.content) };
    const isUndone = !snapshot.after || (how ? how === "undone" : isSameAfterText(readAfterText(snapshot.path), before));
    const start = isUndone ? { existed: snapshot.existed, content: snapshot.content } : snapshot.after!;
    saveSnapshot({ path: snapshot.path, existed: start.existed, content: start.content, takenAt: Date.now() });
    this.log.appendLine(`Kept the snapshot for the agent's next edit: ${snapshot.path}`);
  }

  checkSoon(delayMs = 300): void {
    if (!this.isStarted) return;
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => {
      void this.runInTurn(() => this.updateSnapshots()).catch((error) => this.log.appendLine(`Could not save the diffs: ${error instanceof Error ? error.message : error}`));
    }, delayMs);
  }

  /**
   * Shown snapshots this window keeps: not of a review copy, and shown by this window (the same
   * window key). An older snapshot with only a window folder: when this window has just that
   * folder open. One with neither: when no other window with a deeper folder has the file (the
   * CLI sends files there).
   */
  private findMySnapshots(): WindowSnapshot[] {
    const snapshots: WindowSnapshot[] = listSnapshots().filter((snapshot) => snapshot.shown);
    if (snapshots.length === 0) return [];
    const comparesFolder = toComparablePath(getComparesFolder()) + path.sep;
    const windowKey = getWindowKey();
    let windows: ReturnType<typeof listWindows> | undefined;
    return snapshots.filter((snapshot) => {
      if (toComparablePath(snapshot.path).startsWith(comparesFolder)) return false;
      if (snapshot.windowKey) return snapshot.windowKey === windowKey;
      if (snapshot.windowFolder) return makeWindowKey(undefined, [snapshot.windowFolder]) === windowKey;
      windows ??= listWindows();
      return findWindowForFile(snapshot.path, windows)?.windowId === this.windowId;
    });
  }

  private async showAgain(snapshot: WindowSnapshot): Promise<void> {
    const current = readFileForSnapshot(snapshot.path);
    const isSame = !("skipReason" in current) && current.existed === snapshot.existed && toLines(current.content) === toLines(snapshot.content);
    if ("skipReason" in current || isSame) {
      deleteSnapshot(snapshot.path);
      return;
    }
    // Only over the text the agent's diff showed. After a branch switch or a stash the file holds
    // text the agent never wrote, and Undo would write the old text over it. The snapshot is left
    // as it is: switching back shows it again at the next start, else it is forgotten after 30
    // days. Older snapshots don't know that text: they are not shown over a file git has as is.
    const after = { existed: current.existed, content: toLines(current.content) };
    const isAgentText = snapshot.after ? isSameAfterText(snapshot.after, after) : !isCommittedAsIs(snapshot.path);
    if (!isAgentText) {
      this.notShownAgain.add(toComparablePath(snapshot.path));
      this.log.appendLine(`Not shown again, the file changed since: ${snapshot.path}`);
      return;
    }
    try {
      const result = await this.callDiffCode<ShowResult>(PATCH_COMMANDS.show, vscode.Uri.file(snapshot.path), snapshot.existed ? snapshot.content : null);
      if (!result.changed) {
        deleteSnapshot(snapshot.path);
        return;
      }
      this.log.appendLine(`Showed the saved diff again: ${snapshot.path}`);
      // Its folder is open again, so it isn't old (see deleteOldSnapshots). Once per start: an
      // older snapshot also gets this window's key, as this window keeps it from now on.
      saveSnapshot({
        ...snapshot,
        windowFolder: snapshot.windowFolder ?? findMyFolderFor(snapshot.path),
        windowKey: snapshot.windowKey ?? getWindowKey(),
        after,
        updatedAt: Date.now(),
      } as WindowSnapshot);
    } catch (error) {
      this.log.appendLine(`Could not show the saved diff of ${snapshot.path}: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async updateSnapshots(): Promise<void> {
    const snapshots = this.findMySnapshots();
    if (snapshots.length === 0 && this.doneSnapshots.size === 0) return;
    const originals = await this.callDiffCode<DiffOriginal[]>(PATCH_COMMANDS.originals);
    if (!Array.isArray(originals)) return;
    for (const snapshot of snapshots) {
      if (this.notShownAgain.has(toComparablePath(snapshot.path))) continue;
      const isSnapshotFile = (diff: DiffOriginal) => toComparablePath(diff.path) === toComparablePath(snapshot.path);
      // A branch review diff on the file doesn't count: it never replaces an agent diff (the
      // diff code refuses), so with no agent diff left the agent's edit was kept or undone, and
      // the review shows its own diff again.
      const live = originals.find((diff) => !diff.isReview && isSnapshotFile(diff));
      if (!live) {
        // Kept or undone, or cleared: nothing waits for review any more.
        this.finishSnapshot(snapshot);
        continue;
      }
      // The text after changes too: the user types and saves, or the agent edits again.
      const after = readAfterText(snapshot.path) ?? snapshot.after;
      const isChanged = live.original !== toLines(snapshot.content) || !isSameAfterText(after, snapshot.after);
      // A window open for weeks: the diff still waits, so it isn't old. Once a day at most.
      const isOld = Date.now() - (snapshot.updatedAt ?? snapshot.takenAt) > STILL_OPEN_EVERY_MS;
      if (!isChanged && !isOld) continue;
      // A file the agent created has no text from before, until some of it is kept.
      saveSnapshot({ ...snapshot, content: live.original, existed: snapshot.existed || live.original !== "", after, updatedAt: Date.now() } as WindowSnapshot);
    }
    // Ctrl+Z after Keep or Undo brings the diff back (the diff code lists only diffs this tool
    // made): save its snapshot again, so a reload shows it too.
    for (const diff of originals) {
      if (diff.isReview) continue;
      const file = toComparablePath(diff.path);
      const done = this.doneSnapshots.get(file);
      if (!done) continue;
      this.doneSnapshots.delete(file);
      // The agent took a new snapshot meanwhile: that one counts.
      if (readSnapshot(diff.path)) continue;
      saveSnapshot({ ...done, content: diff.original, existed: done.existed || diff.original !== "", windowKey: getWindowKey(), after: readAfterText(diff.path), updatedAt: Date.now() } as WindowSnapshot);
      this.log.appendLine(`Saved the diff again after it came back: ${diff.path}`);
    }
  }
}
