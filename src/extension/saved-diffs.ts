// Keeps agent diffs through a window reload or a Cursor restart.
//
// Cursor keeps inline diffs only in the open window. So the snapshot of each shown diff stays on
// disk while the diff waits for Keep or Undo, and this window keeps it up to date: when hunks are
// kept, or typing outside the hunks counts as kept, the snapshot takes the diff's new text from
// before; when the diff is done, the snapshot is deleted. When the window starts, each snapshot
// it showed is shown again.
//
// The snapshot keeps the open folder of the window that shows it. Only a window with that folder
// open keeps it up to date or shows it again: a window with a parent folder open must not take it
// while the window that showed it reloads, or is closed and opened again later.
import * as path from "node:path";
import * as vscode from "vscode";
import { DiffOriginal, PATCH_COMMANDS, ShowResult, toComparablePath } from "../shared/common";
import { getComparesFolder, isInside } from "../shared/compares";
import { Snapshot, deleteSnapshot, listSnapshots, readFileForSnapshot, readSnapshot, saveSnapshot } from "../shared/snapshots";
import { findWindowForFile, listWindows } from "../cli/windows";

/** Safety net besides Cursor's change events: typing outside hunks changes no diff info. */
const CHECK_EVERY_MS = 5_000;

export type CallDiffCode = <T>(command: string, ...args: unknown[]) => Promise<T>;
/** Runs one task at a time, shared with the CLI's requests, so a check never runs halfway through a "show". */
export type RunInTurn = <T>(task: () => Promise<T>) => Promise<T>;

const toLines = (text: string) => text.split(/\r\n|\r|\n/).join("\n");

/** A snapshot with the open folder of the window that shows its diff. Older snapshots have none. */
type WindowSnapshot = Snapshot & { windowFolder?: string };

const isSameFolder = (a: string, b: string) => toComparablePath(a) === toComparablePath(b);

function getOpenFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath);
}

/** This window's open folder that holds the file. The deepest one wins, as in findWindowForFile. */
function findMyFolderFor(filePath: string): string | undefined {
  return getOpenFolders().filter((folder) => isInside(filePath, folder)).sort((a, b) => b.length - a.length)[0];
}

export class SavedDiffs implements vscode.Disposable {
  private isStarted = false;
  private checkTimer: NodeJS.Timeout | undefined;
  private soonTimer: NodeJS.Timeout | undefined;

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
    const windowFolder = findMyFolderFor(filePath);
    const isMine = snapshot?.windowFolder !== undefined && windowFolder !== undefined && isSameFolder(snapshot.windowFolder, windowFolder);
    if (snapshot && (!snapshot.shown || !isMine)) saveSnapshot({ ...snapshot, shown: true, windowFolder, updatedAt: Date.now() } as WindowSnapshot);
    this.checkSoon(300);
  }

  checkSoon(delayMs = 300): void {
    if (!this.isStarted) return;
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => {
      void this.runInTurn(() => this.updateSnapshots()).catch((error) => this.log.appendLine(`Could not save the diffs: ${error instanceof Error ? error.message : error}`));
    }, delayMs);
  }

  /**
   * Shown snapshots this window keeps: not of a review copy, and shown by a window with this
   * window's folder open. An older snapshot with no window folder: when no other window with a
   * deeper folder has the file (the CLI sends files there).
   */
  private findMySnapshots(): WindowSnapshot[] {
    const snapshots: WindowSnapshot[] = listSnapshots().filter((snapshot) => snapshot.shown);
    if (snapshots.length === 0) return [];
    const comparesFolder = toComparablePath(getComparesFolder()) + path.sep;
    const openFolders = getOpenFolders();
    let windows: ReturnType<typeof listWindows> | undefined;
    return snapshots.filter((snapshot) => {
      if (toComparablePath(snapshot.path).startsWith(comparesFolder)) return false;
      if (snapshot.windowFolder) return openFolders.some((folder) => isSameFolder(folder, snapshot.windowFolder!));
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
    try {
      const result = await this.callDiffCode<ShowResult>(PATCH_COMMANDS.show, vscode.Uri.file(snapshot.path), snapshot.existed ? snapshot.content : null);
      if (!result.changed) {
        deleteSnapshot(snapshot.path);
        return;
      }
      this.log.appendLine(`Showed the saved diff again: ${snapshot.path}`);
      // An older snapshot: this window keeps it from now on.
      if (!snapshot.windowFolder) saveSnapshot({ ...snapshot, windowFolder: findMyFolderFor(snapshot.path) } as WindowSnapshot);
    } catch (error) {
      this.log.appendLine(`Could not show the saved diff of ${snapshot.path}: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async updateSnapshots(): Promise<void> {
    const snapshots = this.findMySnapshots();
    if (snapshots.length === 0) return;
    const originals = await this.callDiffCode<DiffOriginal[]>(PATCH_COMMANDS.originals);
    if (!Array.isArray(originals)) return;
    for (const snapshot of snapshots) {
      const isSnapshotFile = (diff: DiffOriginal) => toComparablePath(diff.path) === toComparablePath(snapshot.path);
      const live = originals.find((diff) => !diff.isReview && isSnapshotFile(diff));
      // A branch review diff shows on the file instead. It never replaces an agent diff, but if
      // it did, the agent's edit still waits for Keep or Undo: keep its snapshot for the next start.
      if (!live && originals.some((diff) => diff.isReview && isSnapshotFile(diff))) continue;
      if (!live) {
        // Kept or undone, or cleared: nothing waits for review any more.
        deleteSnapshot(snapshot.path);
        continue;
      }
      if (live.original === toLines(snapshot.content)) continue;
      // A file the agent created has no text from before, until some of it is kept.
      saveSnapshot({ ...snapshot, content: live.original, existed: snapshot.existed || live.original !== "", updatedAt: Date.now() });
    }
  }
}
