// A branch review window ("agent-diff compare"). Its folder is a git worktree holding the
// destination branch with the source branch merged in (see src/shared/compares.ts). Each changed
// file shows as an inline diff against the destination, without Keep / Undo buttons: the review
// is for reading. A status bar item lists the files and ends the review.
import { spawn } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import { PATCH_COMMANDS, ShowResult, toComparablePath } from "../shared/common";
import { Compare, ComparedFile, listReviewEdits, runGit, saveCompare } from "../shared/compares";
import { readTextOrSkipReason } from "../shared/snapshots";
import { CallDiffCode } from "./saved-diffs";

/**
 * A file the merge deletes has no file to show a diff on. It opens as an empty page with this
 * scheme instead, with an inline diff on top, so all its lines show as removed (red).
 */
const DELETED_FILE_SCHEME = "agent-diff-deleted";

export async function startReview(compare: Compare, context: vscode.ExtensionContext, callDiffCode: CallDiffCode, log: vscode.OutputChannel): Promise<void> {
  void vscode.commands.executeCommand("setContext", "agentDiff.isReview", true);
  const toFull = (file: ComparedFile) => path.join(compare.worktree, ...file.path.split("/"));
  const readFromDestination = (file: ComparedFile): Buffer | null => {
    const result = runGit(compare.worktree, ["show", `${compare.destinationCommit}:${file.path}`]);
    return result.ok ? result.output : null;
  };

  try {
    await callDiffCode(PATCH_COMMANDS.reviewMode);
  } catch (error) {
    // Keep / Undo would still work. They only change this throwaway copy, but say so.
    const message = error instanceof Error ? error.message : String(error);
    log.appendLine(`Review mode failed: ${message}`);
    void vscode.window.showWarningMessage(`Agent Diff: ${message} The Keep / Undo buttons only change this review's copy.`);
  }

  // Show a file's diff when it opens. Cursor keeps diffs only while the window lives, so after a
  // reload they come back the same way.
  const shownFiles = new Set<string>();
  const showDiff = async (document: vscode.TextDocument) => {
    const uri = document.uri;
    const file = uri.scheme === DELETED_FILE_SCHEME
      ? compare.files.find((candidate) => candidate.kind === "deleted" && `/${candidate.path}` === uri.path)
      : uri.scheme === "file"
        ? compare.files.find((candidate) => candidate.kind !== "deleted" && toComparablePath(toFull(candidate)) === toComparablePath(uri.fsPath))
        : undefined;
    if (!file || shownFiles.has(file.path)) return;
    shownFiles.add(file.path);
    let before: string | null = null;
    if (file.kind !== "added") {
      const bytes = readFromDestination(file);
      const text = bytes ? readTextOrSkipReason(bytes, file.path) : { skipReason: "git could not read it" };
      if ("skipReason" in text) {
        log.appendLine(`No diff for ${file.path}: ${text.skipReason}`);
        return;
      }
      before = text.content;
    }
    try {
      await callDiffCode<ShowResult>(PATCH_COMMANDS.show, document.uri, before, { review: true });
    } catch (error) {
      shownFiles.delete(file.path);
      log.appendLine(`Could not show ${file.path}: ${error instanceof Error ? error.message : error}`);
    }
  };
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((document) => void showDiff(document)));

  // Registered before the first diff is shown, so a deleted file's empty page can open.
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(DELETED_FILE_SCHEME, {
    provideTextDocumentContent: () => "",
  }));
  for (const document of vscode.workspace.textDocuments) void showDiff(document);

  const openFile = async (file: ComparedFile) => {
    if (file.kind === "deleted") {
      await vscode.window.showTextDocument(vscode.Uri.from({ scheme: DELETED_FILE_SCHEME, path: `/${file.path}` }), { preview: false });
      return;
    }
    await vscode.window.showTextDocument(vscode.Uri.file(toFull(file)), { preview: false });
  };

  const fileOfActiveEditor = () => {
    const active = vscode.window.activeTextEditor?.document.uri;
    if (!active) return -1;
    return compare.files.findIndex((file) => active.scheme === DELETED_FILE_SCHEME
      ? `/${file.path}` === active.path
      : toComparablePath(toFull(file)) === toComparablePath(active.fsPath));
  };

  const title = `${compare.source} → ${compare.destination}`;
  const pickFile = async () => {
    const endItem = { label: "$(close) End review", description: "close this window and delete the review copy", file: undefined };
    const items = compare.files.map((file) => ({ label: file.path, description: file.kind, file }));
    const picked = await vscode.window.showQuickPick([...items, endItem], { title: `Review of ${title}: ${compare.files.length} file(s)`, placeHolder: "Open a changed file" });
    if (!picked) return;
    if (picked.file) await openFile(picked.file);
    else await endReview(compare, log);
  };

  const register = (name: string, run: () => Promise<void>) => context.subscriptions.push(vscode.commands.registerCommand(name, async () => {
    try {
      await run();
    } catch (error) {
      void vscode.window.showErrorMessage(`Agent Diff: ${error instanceof Error ? error.message : error}`);
    }
  }));
  register("agentDiff.reviewFiles", pickFile);
  register("agentDiff.nextReviewFile", async () => openFile(compare.files[(fileOfActiveEditor() + 1) % compare.files.length]));
  register("agentDiff.previousReviewFile", async () => {
    const index = fileOfActiveEditor();
    await openFile(compare.files[(index <= 0 ? compare.files.length : index) - 1]);
  });
  register("agentDiff.endReview", () => endReview(compare, log));

  const statusItem = vscode.window.createStatusBarItem("agentDiff.review", vscode.StatusBarAlignment.Left, 1000);
  statusItem.name = "Agent Diff review";
  statusItem.text = `$(git-compare) ${title} (${compare.files.length})`;
  statusItem.tooltip = `Reviewing ${compare.source} merged into ${compare.destination}. Click to pick a file or end the review.`;
  statusItem.command = "agentDiff.reviewFiles";
  statusItem.show();
  context.subscriptions.push(statusItem);

  // Start at the first file, unless Cursor brought back the editors of an earlier session.
  if (vscode.window.visibleTextEditors.length === 0) {
    const first = compare.files.find((file) => file.kind !== "deleted") ?? compare.files[0];
    if (first) await openFile(first);
  }
  log.appendLine(`Reviewing ${title}: ${compare.files.length} file(s) in ${compare.worktree}`);
}

/** Close the window, then delete the review copy once the window has let go of its files. */
async function endReview(compare: Compare, log: vscode.OutputChannel): Promise<void> {
  const inWorktree = (uri: vscode.Uri) => uri.scheme === "file" && toComparablePath(uri.fsPath).startsWith(toComparablePath(compare.worktree) + path.sep);
  const unsaved = vscode.workspace.textDocuments.filter((document) => document.isDirty && inWorktree(document.uri));
  const edits = [...new Set([...listReviewEdits(compare), ...unsaved.map((document) => path.relative(compare.worktree, document.uri.fsPath))])];
  if (edits.length > 0) {
    const answer = await vscode.window.showWarningMessage(
      `You changed ${edits.length} file(s) in this review: ${edits.slice(0, 5).join(", ")}${edits.length > 5 ? ", ..." : ""}. Ending the review deletes those changes.`,
      { modal: true },
      "End Review",
    );
    if (answer !== "End Review") return;
  }
  await closeReviewWindow(compare, log);
}

/** Used by End Review and by the CLI's "compare --end". */
export async function closeReviewWindow(compare: Compare, log: vscode.OutputChannel): Promise<void> {
  log.appendLine(`Ending the review of ${compare.source} → ${compare.destination}.`);
  saveCompare({ ...compare, ended: true });
  // Unsaved edits would make Cursor ask to save them while closing.
  for (const document of vscode.workspace.textDocuments) {
    if (!document.isDirty) continue;
    await vscode.window.showTextDocument(document, { preview: false });
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
  // A small helper deletes the folder after this window (and so this process) is gone. It runs
  // on Cursor's own Node.js, so nothing else needs to be installed.
  const helper = path.join(__dirname, "end-review.js");
  try {
    spawn(process.execPath, [helper, path.dirname(compare.worktree), String(process.pid)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    }).unref();
  } catch (error) {
    // The next "agent-diff compare" deletes it then.
    log.appendLine(`Could not start the clean-up: ${error instanceof Error ? error.message : error}`);
  }
  try {
    await vscode.commands.executeCommand(PATCH_COMMANDS.closeWindow);
  } catch {
    // Cursor's own command, which may ask first.
    await vscode.commands.executeCommand("workbench.action.closeWindow");
  }
}
