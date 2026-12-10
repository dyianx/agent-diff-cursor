// The "Agent Changes" panel in the Explorer: the files whose agent edits (shown by agent-diff)
// wait for Keep or Undo in this window, with Keep and Undo on each row and for all of them.
// It shows only while some edit waits. Cursor's own agent edits are left to Cursor's chat.
import * as path from "node:path";
import * as vscode from "vscode";
import { DiffOriginal, PATCH_COMMANDS } from "../shared/common";
import { firstChangedLine, placeCursor, setRowLook } from "./file-rows";
import { CallDiffCode } from "./saved-diffs";

const VIEW_ID = "agentDiff.agentChanges";
/** Set while some edit waits, so the panel shows. */
const HAS_CHANGES_CONTEXT = "agentDiff.hasAgentChanges";
/** Diffs change in bursts (Keep File changes several things), so the list is read once they settle. */
const REFRESH_DELAY_MS = 200;

interface AgentFile {
  path: string;
  diffId: string;
  /** The text before the agent's edit, as Cursor holds it now (kept hunks are part of it). */
  original: string;
  isNewFile: boolean;
}

export class AgentChanges implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly treeChanged = new vscode.EventEmitter<AgentFile | undefined>();
  private files: AgentFile[] = [];
  private tree?: vscode.TreeView<AgentFile>;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly callDiffCode: CallDiffCode,
    private readonly log: vscode.OutputChannel,
    /** Told at once when a Keep or Undo here ends a file's diff (for its saved snapshot). */
    private readonly onDiffDone: (filePath: string, how: "kept" | "undone") => void = () => {},
  ) {}

  start(): void {
    this.tree = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this.makeTreeData() });
    this.disposables.push(this.tree, this.treeChanged);
    const register = (name: string, run: (file?: AgentFile) => Promise<void>) => this.disposables.push(vscode.commands.registerCommand(name, async (file?: AgentFile) => {
      try {
        await run(file);
      } catch (error) {
        void vscode.window.showErrorMessage(`Agent Diff: ${error instanceof Error ? error.message : error}`);
      }
    }));
    register("agentDiff.openAgentFile", (file) => (file ? this.openFile(file) : Promise.resolve()));
    register("agentDiff.keepAgentFile", (file) => this.finish(file ? [file] : [], PATCH_COMMANDS.keepFile));
    register("agentDiff.undoAgentFile", (file) => this.finish(file ? [file] : [], PATCH_COMMANDS.undoFile));
    register("agentDiff.keepAllAgentFiles", () => this.finish(this.files, PATCH_COMMANDS.keepFile));
    register("agentDiff.undoAllAgentFiles", async () => {
      const files = this.files;
      if (files.length === 0) return;
      const answer = await vscode.window.showWarningMessage(
        `Undo the agent's edits in ${files.length === 1 ? "1 file" : `${files.length} files`}?`,
        { modal: true, detail: "Each file goes back to its text from before the agent. Files the agent created are moved to the bin." },
        "Undo All",
      );
      if (answer === "Undo All") await this.finish(files, PATCH_COMMANDS.undoFile);
    });
    this.refreshSoon();
  }

  dispose(): void {
    clearTimeout(this.refreshTimer);
    for (const disposable of this.disposables) disposable.dispose();
    void vscode.commands.executeCommand("setContext", HAS_CHANGES_CONTEXT, false);
  }

  /** Read the list again once the diffs settle (a new diff, Keep, Undo). */
  refreshSoon(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  private async refresh(): Promise<void> {
    let originals: DiffOriginal[];
    try {
      originals = await this.callDiffCode<DiffOriginal[]>(PATCH_COMMANDS.originals);
    } catch (error) {
      this.log.appendLine(`Could not list the agent changes: ${error instanceof Error ? error.message : error}`);
      return;
    }
    if (!Array.isArray(originals)) return;
    this.files = originals
      .filter((diff) => !diff.isReview && typeof diff.diffId === "string")
      .map((diff) => ({ path: diff.path, diffId: diff.diffId!, original: diff.original, isNewFile: Boolean(diff.isNewFile) }))
      .sort((a, b) => vscode.workspace.asRelativePath(a.path).localeCompare(vscode.workspace.asRelativePath(b.path)));
    void vscode.commands.executeCommand("setContext", HAS_CHANGES_CONTEXT, this.files.length > 0);
    if (this.tree) this.tree.description = this.files.length === 1 ? "1 file" : `${this.files.length} files`;
    this.treeChanged.fire(undefined);
  }

  private makeTreeData(): vscode.TreeDataProvider<AgentFile> {
    return {
      onDidChangeTreeData: this.treeChanged.event,
      getChildren: (file) => (file ? [] : this.files),
      getTreeItem: (file) => {
        const relative = vscode.workspace.asRelativePath(file.path);
        const item = new vscode.TreeItem(path.basename(file.path));
        const folder = path.dirname(relative);
        item.description = folder === "." ? "" : folder.split(path.sep).join("/");
        setRowLook(item, file.isNewFile ? "added" : "changed", file.path.split(path.sep).join("/"));
        item.tooltip = `${relative} (${file.isNewFile ? "new file" : "changed"})`;
        item.contextValue = "agentFile";
        item.command = { command: "agentDiff.openAgentFile", title: "Open", arguments: [file] };
        return item;
      },
    };
  }

  /**
   * Opens a file at its first change. The text from before is read again: typing outside the hunks
   * and kept hunks change it after the list was read.
   */
  private async openFile(file: AgentFile): Promise<void> {
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(file.path), { preview: false });
    let latest: DiffOriginal | undefined;
    try {
      const originals = await this.callDiffCode<DiffOriginal[]>(PATCH_COMMANDS.originals);
      if (Array.isArray(originals)) latest = originals.find((diff) => diff.diffId === file.diffId);
    } catch {
      // The list's copy is good enough to place the cursor.
    }
    const isNewFile = latest ? Boolean(latest.isNewFile) : file.isNewFile;
    const original = latest ? latest.original : file.original;
    placeCursor(editor, firstChangedLine(isNewFile ? null : original, editor.document));
  }

  /** Keep File or Undo File on each file, then read the list again. */
  private async finish(files: AgentFile[], command: string): Promise<void> {
    const failed: string[] = [];
    for (const file of [...files]) {
      try {
        const result = await this.callDiffCode<{ done: boolean }>(command, file.diffId);
        if (!result?.done) this.log.appendLine(`${command} did nothing for ${file.path}: its diff is gone.`);
        else this.onDiffDone(file.path, command === PATCH_COMMANDS.undoFile ? "undone" : "kept");
      } catch (error) {
        // Go on with the other files, and say which ones failed at the end.
        failed.push(vscode.workspace.asRelativePath(file.path));
        this.log.appendLine(`${command} failed for ${file.path}: ${error instanceof Error ? error.message : error}`);
      }
    }
    this.refreshSoon();
    if (failed.length > 0) {
      void vscode.window.showErrorMessage(`agent-diff could not finish ${failed.join(", ")}. See the agent-diff output for why.`);
    }
  }
}
