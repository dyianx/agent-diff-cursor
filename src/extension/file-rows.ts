// What the Review panel and the Agent Changes panel share: the folder tree, the icon and colour
// of each file row, and opening a file at its first change.
import * as vscode from "vscode";

export type RowKind = "added" | "changed" | "deleted" | "renamed";

/**
 * Rows name their file with this scheme, not "file", so the colour given to each row's name shows
 * only in the panels, not in the Explorer or the tabs. The query is the change kind.
 */
const ROW_SCHEME = "agent-diff-row";

/** Each change kind's icon and colour (the colours are in extension/package.json). */
const KIND_LOOKS: Record<RowKind, { icon: string; color: string }> = {
  added: { icon: "add", color: "agentDiff.addedFile" },
  changed: { icon: "edit", color: "agentDiff.changedFile" },
  deleted: { icon: "trash", color: "agentDiff.deletedFile" },
  renamed: { icon: "arrow-right", color: "agentDiff.renamedFile" },
};

/** Colours each row's file name by its change kind. Registered once per window. */
export function registerRowColours(): vscode.Disposable {
  return vscode.window.registerFileDecorationProvider({
    provideFileDecoration: (uri) => {
      if (uri.scheme !== ROW_SCHEME) return undefined;
      const look = KIND_LOOKS[uri.query as RowKind];
      return look ? { color: new vscode.ThemeColor(look.color) } : undefined;
    },
  });
}

/** Gives a row its change icon and coloured name. `rowPath` only has to be unique in its panel. */
export function setRowLook(item: vscode.TreeItem, kind: RowKind, rowPath: string): void {
  const look = KIND_LOOKS[kind] ?? KIND_LOOKS.changed;
  item.iconPath = new vscode.ThemeIcon(look.icon, new vscode.ThemeColor(look.color));
  item.resourceUri = vscode.Uri.from({ scheme: ROW_SCHEME, path: rowPath.startsWith("/") ? rowPath : `/${rowPath}`, query: kind });
}

/** Files arranged in folders, as a panel shows them. */
export interface FolderTree<Item, Folder> {
  /** The rows at the top: folders, then files. */
  top: (Item | Folder)[];
  /** Each folder's rows: its folders, then its files. */
  childrenOf: Map<Folder, (Item | Folder)[]>;
  /** The folder each row is in. Rows at the top have none. */
  parentOf: Map<Item | Folder, Folder>;
  /** The files in the order the tree shows them, top to bottom. */
  inOrder: Item[];
}

/**
 * Puts files into a tree with one row per folder, folders first and then files, each sorted by
 * name, as the Explorer shows them. `partsOf` gives a file's folders and, last, its name.
 * `makeFolder` makes a folder's row from its path (its parts joined with "/") and its name.
 */
export function makeFolderTree<Item, Folder>(
  items: Item[],
  partsOf: (item: Item) => string[],
  makeFolder: (folderPath: string, name: string) => Folder,
): FolderTree<Item, Folder> {
  interface Draft {
    folders: Map<string, Draft>;
    files: { item: Item; name: string }[];
    row?: Folder;
  }
  const root: Draft = { folders: new Map(), files: [] };
  for (const item of items) {
    const parts = partsOf(item).filter((part) => part !== "");
    let draft = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let next = draft.folders.get(parts[i]);
      if (!next) {
        next = { folders: new Map(), files: [], row: makeFolder(parts.slice(0, i + 1).join("/"), parts[i]) };
        draft.folders.set(parts[i], next);
      }
      draft = next;
    }
    draft.files.push({ item, name: parts[parts.length - 1] ?? "" });
  }
  const tree: FolderTree<Item, Folder> = { top: [], childrenOf: new Map(), parentOf: new Map(), inOrder: [] };
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  const fill = (draft: Draft): (Item | Folder)[] => {
    const rows: (Item | Folder)[] = [];
    for (const name of [...draft.folders.keys()].sort(byName)) {
      const folder = draft.folders.get(name)!;
      rows.push(folder.row!);
      tree.childrenOf.set(folder.row!, fill(folder));
    }
    for (const file of [...draft.files].sort((a, b) => byName(a.name, b.name))) {
      rows.push(file.item);
      tree.inOrder.push(file.item);
    }
    if (draft.row) for (const row of rows) tree.parentOf.set(row, draft.row);
    return rows;
  };
  tree.top = fill(root);
  return tree;
}

/** A folder's row: its name with a folder icon, open at the start. */
export function folderItem(name: string, folderPath: string): vscode.TreeItem {
  const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.Expanded);
  item.iconPath = new vscode.ThemeIcon("folder");
  item.tooltip = folderPath;
  return item;
}

/** The last part of a path, with "/" or "\\" between folders. */
export const nameOf = (filePath: string) => filePath.split(/[\\/]/).pop() ?? filePath;

/** The first line (from 0) where the editor's text differs from `before`. `null`: there was no file. */
export function firstChangedLine(before: string | null, document: vscode.TextDocument): number {
  if (!before) return 0;
  const beforeLines = before.split(/\r\n|\r|\n/);
  const lastLine = document.lineCount - 1;
  for (let line = 0; line <= lastLine; line++) {
    if (line >= beforeLines.length || document.lineAt(line).text !== beforeLines[line]) return line;
  }
  // Every line is the same: lines were removed at the end, or nothing changed but the name or the
  // line endings (then the top of the file).
  return beforeLines.length > document.lineCount ? lastLine : 0;
}

/** Puts the cursor at the start of a line and scrolls it into view. */
export function placeCursor(editor: vscode.TextEditor, line: number): void {
  const position = new vscode.Position(line, 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}
