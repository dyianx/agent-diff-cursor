// What the Review panel and the Agent Changes panel share: the icon and colour of each file row,
// and opening a file at its first change.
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

/**
 * A row's text: the file's whole path (with "/"), the file name drawn in the highlight colour so
 * it stands out from its folders.
 */
export function pathLabel(filePath: string): vscode.TreeItemLabel {
  const label = filePath.split("\\").join("/");
  const nameStart = label.lastIndexOf("/") + 1;
  return { label, highlights: nameStart > 0 ? [[nameStart, label.length]] : [] };
}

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
