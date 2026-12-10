// The "Agent Changes" panel in the Explorer: the files whose agent edits (shown by agent-diff)
// wait for Keep or Undo in this window. Clicking one opens it at its first change. It has no Keep
// or Undo of its own, so nothing keeps every change at once: the edits are kept or undone in the
// file, with Cursor's own buttons. It shows only while some edit waits. Cursor's own agent edits
// are left to Cursor's chat.
import * as path from "node:path";
import * as vscode from "vscode";
import { DiffOriginal, PATCH_COMMANDS } from "../shared/common";
import { firstChangedLine, folderItem, makeFolderTree, nameOf, placeCursor, setRowLook } from "./file-rows";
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

interface AgentFolder {
  /** The folder's path as the panel shows it, with "/". */
  folder: string;
  name: string;
}

type AgentRow = AgentFile | AgentFolder;

/**
 * A file's folders and name in the panel: relative to the workspace. A file outside it gets its
 * whole folder as one row, not one row for each folder from the drive's root.
 */
function partsOf(file: AgentFile): string[] {
  const relative = vscode.workspace.asRelativePath(file.path);
  return path.isAbsolute(relative) ? [path.dirname(relative).split(path.sep).join("/"), path.basename(relative)] : relative.split(/[\\/]/);
}

export class AgentChanges implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly treeChanged = new vscode.EventEmitter<AgentRow | undefined>();
  private files: AgentFile[] = [];
  private rows: { top: AgentRow[]; childrenOf: Map<AgentFolder, AgentRow[]> } = { top: [], childrenOf: new Map() };
  private tree?: vscode.TreeView<AgentRow>;
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly callDiffCode: CallDiffCode,
    private readonly log: vscode.OutputChannel,
  ) {}

  start(): void {
    this.tree = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this.makeTreeData() });
    this.disposables.push(this.tree, this.treeChanged);
    this.disposables.push(vscode.commands.registerCommand("agentDiff.openAgentFile", async (file?: AgentFile) => {
      if (!file) return;
      try {
        await this.openFile(file);
      } catch (error) {
        void vscode.window.showErrorMessage(`Agent Diff: ${error instanceof Error ? error.message : error}`);
      }
    }));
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
      .map((diff) => ({ path: diff.path, diffId: diff.diffId!, original: diff.original, isNewFile: Boolean(diff.isNewFile) }));
    this.rows = makeFolderTree<AgentFile, AgentFolder>(this.files, partsOf, (folder, name) => ({ folder, name }));
    void vscode.commands.executeCommand("setContext", HAS_CHANGES_CONTEXT, this.files.length > 0);
    if (this.tree) this.tree.description = this.files.length === 1 ? "1 file" : `${this.files.length} files`;
    this.treeChanged.fire(undefined);
  }

  private makeTreeData(): vscode.TreeDataProvider<AgentRow> {
    return {
      onDidChangeTreeData: this.treeChanged.event,
      getChildren: (row) => (!row ? this.rows.top : "folder" in row ? this.rows.childrenOf.get(row) ?? [] : []),
      getTreeItem: (row) => {
        if ("folder" in row) {
          const item = folderItem(row.name, row.folder);
          // The list is made again after each change; the ID keeps a folder open or closed.
          item.id = `folder:${row.folder}`;
          return item;
        }
        const file = row;
        const relative = vscode.workspace.asRelativePath(file.path);
        const item = new vscode.TreeItem(nameOf(file.path));
        setRowLook(item, file.isNewFile ? "added" : "changed", file.path.split(path.sep).join("/"));
        item.tooltip = `${relative} (${file.isNewFile ? "new file" : "changed"})`;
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
}
