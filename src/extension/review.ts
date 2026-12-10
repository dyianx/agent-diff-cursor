// A branch review ("agent-diff compare") in this Cursor window. See src/shared/compares.ts.
//
// Each changed file shows as inline diffs against where the branch split off, with Cursor's
// own arrows between changes and its file bar (file arrows, Review Next File), but without
// Keep / Undo: the changes are already in the branch. A "Review" panel in the Explorer lists
// the files by repository, each with a Viewed tick.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { PATCH_COMMANDS, ShowResult } from "../shared/common";
import {
  Compare,
  ComparedFile,
  ReviewedRepo,
  currentHead,
  describeComparison,
  describeSides,
  findReviewFile,
  fullPathOf,
  getCompareFolder,
  isInside,
  listReviewEdits,
  markSwitching,
  readCompare,
  removeCompare,
  removeCopy,
  runGit,
  saveCompare,
  switchBack,
  viewedKey,
} from "../shared/compares";
import { readTextOrSkipReason } from "../shared/snapshots";
import { firstChangedLine, folderItem, makeFolderTree, nameOf, placeCursor, setRowLook } from "./file-rows";
import { showBriefly } from "./notices";
import { CallDiffCode } from "./saved-diffs";

/**
 * A file the branch deletes has no file to show a diff on. It opens as an empty page with this
 * scheme instead, with an inline diff on top, so all its lines show as removed (red). The path
 * is "/<repo name>/<file path>".
 */
const DELETED_FILE_SCHEME = "agent-diff-deleted";
const VIEW_ID = "agentDiff.review";
/**
 * Cursor's file bar shows its file arrows and Review Next File only when several files have
 * diffs, so a review adds every file's diff at the start. Bigger reviews add a file's diff when
 * it opens, to keep the window quick.
 */
const SHOW_ALL_UP_TO = 300;

/** A row of the panel: a repository, a folder in it (its path, with "/"), or a file. */
type ReviewNode = { repo: ReviewedRepo; file?: ComparedFile; folder?: string };

export class Review {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly shownFiles = new Set<string>();
  /** Diffs being added now, so openFile can wait for one another caller started. */
  private readonly diffsBeingAdded = new Map<string, Promise<void>>();
  /** Each shown file's diff, so ending one repository's review removes only its diffs. */
  private readonly diffIds = new Map<string, string>();
  /** Files whose diff waits until the agent diff on them is kept or undone. */
  private readonly filesWaitingForAgent = new Map<string, ReviewNode>();
  private readonly viewed: Set<string>;
  /** The ticks as last read or saved, so a save writes only what changed here. */
  private savedViewed: Set<string>;
  private readonly treeChanged = new vscode.EventEmitter<ReviewNode | undefined>();
  private tree?: vscode.TreeView<ReviewNode>;
  private statusItem?: vscode.StatusBarItem;
  private isStopped = false;

  constructor(
    readonly compare: Compare,
    private readonly callDiffCode: CallDiffCode,
    private readonly log: vscode.OutputChannel,
    /** Called once the review no longer shows in this window. */
    private readonly onStopped: () => void,
    /** End Review could not switch every repository back, so the review stays: show it again. */
    private readonly onKept: (kept: Compare) => void,
  ) {
    this.viewed = new Set(compare.viewed ?? []);
    this.savedViewed = new Set(this.viewed);
    // The panel needs the same node objects every time it asks.
    this.isMulti = compare.repos.length > 1;
    this.repoNodes = compare.repos.map((repo) => ({ repo }));
    for (const repoNode of this.repoNodes) {
      const repo = repoNode.repo;
      const tree = makeFolderTree<ReviewNode, ReviewNode>(
        repo.files.map((file) => ({ repo, file })),
        (node) => node.file!.path.split("/"),
        (folder) => ({ repo, folder }),
      );
      this.fileNodes.set(repo, tree.inOrder);
      this.childNodes.set(repoNode, tree.top);
      for (const [folder, rows] of tree.childrenOf) this.childNodes.set(folder, rows);
      for (const [row, folder] of tree.parentOf) this.parentNodes.set(row, folder);
      if (this.isMulti) for (const row of tree.top) this.parentNodes.set(row, repoNode);
    }
  }

  /** Several repositories: each gets a row, with its folders and files under it. */
  private readonly isMulti: boolean;
  private readonly repoNodes: ReviewNode[];
  /** Each repository's files, in the order the panel shows them. */
  private readonly fileNodes = new Map<ReviewedRepo, ReviewNode[]>();
  /** The rows under each repository and folder. */
  private readonly childNodes = new Map<ReviewNode, ReviewNode[]>();
  /** The row each row is under, so the panel can show a file's row. */
  private readonly parentNodes = new Map<ReviewNode, ReviewNode>();

  /** The files under a repository's or a folder's row. */
  private filesUnder(node: ReviewNode): ReviewNode[] {
    if (node.file) return [node];
    return (this.childNodes.get(node) ?? []).flatMap((child) => this.filesUnder(child));
  }

  private get files(): ReviewNode[] {
    return this.compare.repos.flatMap((repo) => this.fileNodes.get(repo)!);
  }

  private nodeFor(repo: ReviewedRepo, file: ComparedFile): ReviewNode {
    return this.fileNodes.get(repo)!.find((node) => node.file === file) ?? { repo, file };
  }

  /** `isNew`: the review was just started, so open its panel and first file. */
  async start(isNew: boolean): Promise<void> {
    void vscode.commands.executeCommand("setContext", "agentDiff.isReview", true);

    // Registered before the first diff is shown, so a deleted file's empty page can open.
    this.disposables.push(vscode.workspace.registerTextDocumentContentProvider(DELETED_FILE_SCHEME, { provideTextDocumentContent: () => "" }));
    this.disposables.push(vscode.workspace.onDidOpenTextDocument((document) => void this.showDiffFor(document.uri)));
    for (const document of vscode.workspace.textDocuments) void this.showDiffFor(document.uri);
    if (this.files.length <= SHOW_ALL_UP_TO) {
      // One at a time, so the window stays quick; Cursor loads each file to compare it.
      void (async () => {
        for (const node of this.files) await this.showDiff(node, this.uriOf(node));
      })();
    }
    this.disposables.push(vscode.window.onDidChangeActiveTextEditor(() => this.tellDiffCodeAboutActiveEditor()));
    this.tellDiffCodeAboutActiveEditor();

    this.tree = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this.makeTreeData(), showCollapseAll: true });
    this.disposables.push(this.tree, this.treeChanged);
    this.disposables.push(this.tree.onDidChangeCheckboxState((event) => {
      for (const [node, state] of event.items) {
        const files = this.filesUnder(node);
        for (const item of files) {
          const key = viewedKey(item.repo, item.file!);
          if (state === vscode.TreeItemCheckboxState.Checked) this.viewed.add(key);
          else this.viewed.delete(key);
        }
      }
      this.saveViewed();
    }));

    this.statusItem = vscode.window.createStatusBarItem("agentDiff.review", vscode.StatusBarAlignment.Left, 1000);
    this.statusItem.name = "Agent Diff review";
    this.statusItem.command = "agentDiff.reviewFiles";
    this.disposables.push(this.statusItem);
    this.updateCounts();
    this.statusItem.show();

    const register = (name: string, run: (...args: any[]) => Promise<void>) => this.disposables.push(vscode.commands.registerCommand(name, async (...args: any[]) => {
      try {
        await run(...args);
      } catch (error) {
        void vscode.window.showErrorMessage(`Agent Diff: ${error instanceof Error ? error.message : error}`);
      }
    }));
    register("agentDiff.reviewFiles", () => this.pickFile());
    register("agentDiff.nextReviewFile", () => this.openNext(1));
    register("agentDiff.previousReviewFile", () => this.openNext(-1));
    register("agentDiff.openReviewFile", (node: ReviewNode) => (node?.file ? this.openFile(node) : Promise.resolve()));
    register("agentDiff.endReview", () => this.end());
    register("agentDiff.endReviewOfRepo", (node: ReviewNode) => (node && !node.file && !node.folder ? this.endRepo(node.repo) : Promise.resolve()));

    // Also in a window just opened for the review, which has no file open yet.
    if (isNew || vscode.window.visibleTextEditors.length === 0) {
      void vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      const first = this.files.find((node) => node.file!.kind !== "deleted") ?? this.files[0];
      if (first) await this.openFile(first);
    }
    const total = this.files.length;
    this.log.appendLine(`Reviewing ${this.compare.source} (${this.compare.mode}): ${total} file(s) in ${this.compare.repos.map((repo) => repo.name).join(", ")}`);
  }

  private makeTreeData(): vscode.TreeDataProvider<ReviewNode> {
    return {
      onDidChangeTreeData: this.treeChanged.event,
      getChildren: (node) => {
        if (node) return this.childNodes.get(node) ?? [];
        if (this.isMulti) return this.repoNodes;
        return this.repoNodes[0] ? this.childNodes.get(this.repoNodes[0]) ?? [] : [];
      },
      getTreeItem: (node) => {
        if (node.folder !== undefined) return folderItem(nameOf(node.folder), node.folder);
        if (!node.file) {
          const item = new vscode.TreeItem(node.repo.name, vscode.TreeItemCollapsibleState.Expanded);
          const viewedCount = node.repo.files.filter((file) => this.viewed.has(viewedKey(node.repo, file))).length;
          item.description = `${describeSides(node.repo)}  ${viewedCount}/${node.repo.files.length}`;
          item.iconPath = new vscode.ThemeIcon("repo");
          item.contextValue = "reviewRepo";
          item.tooltip = `${node.repo.repo}\n${node.repo.sourceLabel}: ${describeComparison(node.repo)}`;
          return item;
        }
        const file = node.file;
        const item = new vscode.TreeItem(nameOf(file.path));
        if (file.oldPath) item.description = `from ${file.oldPath}`;
        setRowLook(item, file.kind, `/review/${node.repo.name}/${file.path}`);
        item.tooltip = file.oldPath ? `${file.oldPath} -> ${file.path} (renamed)` : `${file.path} (${file.kind})`;
        item.checkboxState = this.viewed.has(viewedKey(node.repo, file))
          ? { state: vscode.TreeItemCheckboxState.Checked, tooltip: "Viewed" }
          : { state: vscode.TreeItemCheckboxState.Unchecked, tooltip: "Mark as viewed" };
        item.command = { command: "agentDiff.openReviewFile", title: "Open", arguments: [node] };
        return item;
      },
      getParent: (node) => this.parentNodes.get(node),
    };
  }

  private updateCounts(): void {
    const total = this.files.length;
    const viewedCount = this.files.filter((node) => this.viewed.has(viewedKey(node.repo, node.file!))).length;
    if (this.statusItem) {
      this.statusItem.text = `$(git-compare) ${this.compare.source} ${viewedCount}/${total} viewed`;
      this.statusItem.tooltip = `Reviewing ${this.compare.source} in ${this.compare.repos.map((repo) => repo.name).join(", ")}. Click to pick a file or end the review.`;
    }
    if (this.tree) this.tree.description = `${this.compare.source}: ${viewedCount}/${total} viewed`;
  }

  private saveViewed(): void {
    // Read it again first: the command line may have ended the review meanwhile.
    const latest = readCompare(getCompareFolder(this.compare.id));
    if (!latest || latest.ended) {
      void this.stopEndedElsewhere();
      return;
    }
    // Only the ticks changed here, over the list on disk: another window may show the review and tick files too.
    const viewed = new Set(latest.viewed ?? []);
    for (const key of this.viewed) if (!this.savedViewed.has(key)) viewed.add(key);
    for (const key of this.savedViewed) if (!this.viewed.has(key)) viewed.delete(key);
    try {
      saveCompare({ ...latest, viewed: [...viewed] });
      this.compare.viewed = [...viewed];
      this.savedViewed = new Set(viewed);
      this.viewed.clear();
      for (const key of viewed) this.viewed.add(key);
    } catch (error) {
      this.log.appendLine(`Could not save the Viewed ticks: ${error instanceof Error ? error.message : error}`);
    }
    this.updateCounts();
    this.treeChanged.fire(undefined);
  }

  private findNode(uri: vscode.Uri): ReviewNode | undefined {
    if (uri.scheme === DELETED_FILE_SCHEME) {
      for (const repo of this.compare.repos) {
        const prefix = `/${repo.name}/`;
        if (!uri.path.startsWith(prefix)) continue;
        const file = repo.files.find((candidate) => candidate.kind === "deleted" && candidate.path === uri.path.slice(prefix.length));
        if (file) return this.nodeFor(repo, file);
      }
      return undefined;
    }
    const found = uri.scheme === "file" ? findReviewFile(this.compare, uri.fsPath) : undefined;
    return found ? this.nodeFor(found.repo, found.file) : undefined;
  }

  /** The diff code hides Keep / Undo while this file shows a review diff (not an agent diff). */
  private tellDiffCodeAboutActiveEditor(): void {
    const uri = vscode.window.activeTextEditor?.document.uri ?? null;
    void this.callDiffCode(PATCH_COMMANDS.reviewActive, uri).catch(() => {});
  }

  /** An agent diff now shows on this file instead of its review diff. */
  agentDiffShown(filePath: string): void {
    const node = this.findNode(vscode.Uri.file(filePath));
    if (!node) return;
    const key = viewedKey(node.repo, node.file!);
    this.shownFiles.delete(key);
    this.filesWaitingForAgent.set(key, node);
  }

  /** Diffs changed (Keep, Undo): show the review diffs that waited for an agent diff to be done. */
  diffsChanged(): void {
    if (this.isStopped) return;
    for (const [key, node] of [...this.filesWaitingForAgent]) {
      this.filesWaitingForAgent.delete(key);
      void this.showDiff(node, this.uriOf(node));
    }
  }

  private async showDiffFor(uri: vscode.Uri): Promise<void> {
    const node = this.findNode(uri);
    if (node) await this.showDiff(node, uri);
  }

  /**
   * Show a file's diff. Cursor keeps diffs only while the window lives, so after a reload they are
   * shown again. A diff being added already is waited for, so a caller can place the cursor after it.
   */
  private showDiff(node: ReviewNode, uri: vscode.Uri): Promise<void> {
    if (this.isStopped) return Promise.resolve();
    const key = viewedKey(node.repo, node.file!);
    const beingAdded = this.diffsBeingAdded.get(key);
    if (beingAdded) return beingAdded;
    if (this.shownFiles.has(key)) return Promise.resolve();
    this.shownFiles.add(key);
    const done = this.addDiff(node, uri, key).finally(() => this.diffsBeingAdded.delete(key));
    this.diffsBeingAdded.set(key, done);
    return done;
  }

  private async addDiff(node: ReviewNode, uri: vscode.Uri, key: string): Promise<void> {
    const before = this.readBefore(node);
    if (before === undefined) return;
    try {
      const shown = await this.callDiffCode<ShowResult>(PATCH_COMMANDS.show, uri, before, { review: true });
      if (shown?.waitsForAgentDiff) {
        this.shownFiles.delete(key);
        this.filesWaitingForAgent.set(key, node);
        return;
      }
      // The review, or this repository's review, ended while this diff was being added: take it away again.
      const isGone = this.isStopped || !this.compare.repos.includes(node.repo);
      if (isGone && shown?.diffId) await this.callDiffCode(PATCH_COMMANDS.clearReview, [shown.diffId]);
      else if (shown?.diffId) this.diffIds.set(key, shown.diffId);
    } catch (error) {
      this.shownFiles.delete(key);
      this.log.appendLine(`Could not show ${key}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** The file's text before the branch: null for an added file, undefined when there is no diff to show. */
  private readBefore(node: ReviewNode): string | null | undefined {
    const { repo, file } = node as Required<ReviewNode>;
    if (file.kind === "added") return null;
    const oldPath = file.oldPath ?? file.path;
    const result = runGit(repo.repo, ["show", `${repo.baseCommit}:${oldPath}`]);
    const text = result.ok ? readTextOrSkipReason(result.output, oldPath) : { skipReason: "git could not read it" };
    if ("skipReason" in text) {
      this.log.appendLine(`No diff for ${viewedKey(repo, file)}: ${text.skipReason}`);
      return undefined;
    }
    return text.content;
  }

  private uriOf(node: ReviewNode): vscode.Uri {
    return node.file!.kind === "deleted"
      ? vscode.Uri.from({ scheme: DELETED_FILE_SCHEME, path: `/${node.repo.name}/${node.file!.path}` })
      : vscode.Uri.file(fullPathOf(node.repo, node.file!));
  }

  /** Opens a file of the review at its first change, as a review on GitHub does. */
  private async openFile(node: ReviewNode): Promise<void> {
    const uri = this.uriOf(node);
    const editor = await vscode.window.showTextDocument(uri, { preview: false });
    if (this.tree?.visible) void this.tree.reveal(node, { select: true, focus: false }).then(undefined, () => {});
    // Left alone, the cursor ended on the last line of a change (Cursor 3.34): wait for the diff, then place it.
    await this.showDiff(node, uri);
    const before = node.file!.kind === "deleted" ? null : this.readBefore(node);
    placeCursor(editor, firstChangedLine(before ?? null, editor.document));
  }

  /** The next file not ticked Viewed (or the previous file), in the panel's order. */
  private async openNext(step: 1 | -1): Promise<void> {
    const files = this.files;
    if (files.length === 0) return;
    const uri = vscode.window.activeTextEditor?.document.uri;
    const current = uri ? this.findNode(uri) : undefined;
    // From a file outside the review, Next goes to the first file and Previous to the last.
    let index = current ? files.indexOf(current) : -1;
    if (index === -1 && step === -1) index = files.length;
    for (let tries = 0; tries < files.length; tries++) {
      index = (index + step + files.length) % files.length;
      const node = files[index];
      if (step === -1 || !this.viewed.has(viewedKey(node.repo, node.file!))) return this.openFile(node);
    }
    return this.openFile(files[(index + step + files.length) % files.length]);
  }

  private async pickFile(): Promise<void> {
    type Item = vscode.QuickPickItem & { node?: ReviewNode; end?: boolean };
    const items: Item[] = [];
    for (const repo of this.compare.repos) {
      if (this.compare.repos.length > 1) items.push({ label: repo.name, kind: vscode.QuickPickItemKind.Separator });
      for (const node of this.fileNodes.get(repo)!) {
        const file = node.file!;
        const isViewed = this.viewed.has(viewedKey(repo, file));
        const description = file.oldPath ? `renamed from ${file.oldPath}` : file.kind;
        items.push({ label: `${isViewed ? "$(check)" : "$(circle-large-outline)"} ${file.path}`, description, node });
      }
    }
    items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
    const endDescription = this.compare.mode === "in-place" ? "switch the branches back" : "close this window and delete the copy";
    items.push({ label: "$(close) End review", description: endDescription, end: true });
    const picked = await vscode.window.showQuickPick(items, { title: `Review of ${this.compare.source}: ${this.files.length} file(s)`, placeHolder: "Open a changed file" });
    if (!picked) return;
    if (picked.node) await this.openFile(picked.node);
    else if (picked.end) await this.end();
  }

  /**
   * The review was ended from the command line or another window (its folder is gone, or it is
   * marked as ended): only stop showing it here.
   */
  private async stopEndedElsewhere(): Promise<void> {
    if (this.isStopped) return;
    this.log.appendLine(`The review of ${this.compare.source} was already ended.`);
    await this.stop();
    showBriefly(`The review of ${this.compare.source} was already ended.`);
  }

  /** End Review: switch the branches back (in place), or close the window and delete the copy. */
  async end(): Promise<void> {
    const latest = readCompare(getCompareFolder(this.compare.id));
    if (!latest || latest.ended) return this.stopEndedElsewhere();
    const ending = reposToEnd(this.compare);
    const unsaved = findUnsavedInReview(this.compare);
    const edits = listReviewEdits(this.compare);
    if (this.compare.mode === "in-place") {
      if (unsaved.length > 0) {
        void vscode.window.showWarningMessage(`Agent Diff: save or undo your changes to ${unsaved.map((document) => path.basename(document.uri.fsPath)).join(", ")} first. Ending the review switches the branches back.`);
        return;
      }
      if (edits.length > 0) {
        const answer = await vscode.window.showWarningMessage(
          `These files have changes that are not committed: ${edits.slice(0, 5).join(", ")}${edits.length > 5 ? ", ..." : ""}. End Review switches each repository back to the branch it was on; git keeps the changes when it can, and stops when it can't.`,
          { modal: true },
          "End Review",
        );
        if (answer !== "End Review") return;
      }
      this.log.appendLine(`Ending the review of ${this.compare.source}.`);
      // Marked first: a window closed before every repository is back leaves a review "--end" can still finish.
      markSwitching(getCompareFolder(this.compare.id));
      saveCompare({ ...(readCompare(getCompareFolder(this.compare.id)) ?? this.compare), ended: true });
      // Remove the diffs first, so switching branches doesn't look like edits to them.
      await this.stop();
      const problems = switchBack(this.compare);
      const notBack = problems.length > 0 ? this.compare.repos.filter((repo) => !isSwitchedBack(repo)) : [];
      if (notBack.some(canSwitchBackLater)) {
        // Keep the review, so End Review can switch back once the way is clear. The repositories
        // that did switch back have nothing left to do. (Same as "agent-diff compare --end".)
        const repos = this.compare.repos.map((repo) => (isSwitchedBack(repo) ? { ...repo, previousHead: undefined } : repo));
        const kept: Compare = { ...(readCompare(getCompareFolder(this.compare.id)) ?? this.compare), repos, ended: false };
        saveCompare(kept);
        this.log.appendLine(`Kept the review of ${this.compare.source}: some repositories could not switch back.`);
        for (const problem of problems) this.log.appendLine(`  ${problem}`);
        void vscode.window.showWarningMessage(
          `Agent Diff: the review of ${this.compare.source} is kept: ${problems.join("; ")}. Commit or stash what is in the way, then press End Review again.`,
          "Show Details",
        ).then((answer) => { if (answer) this.log.show(true); });
        this.onKept(kept);
        return;
      }
      if (problems.length > 0) {
        // What these repositories were on is gone (a branch deleted during the review, or one
        // with no commits yet), so a retry can't help: end anyway and say where they are.
        const leftOn = notBack.map((repo) => `${repo.name} is left on ${currentHead(repo.folder)?.name ?? "the review's commit"} (${repo.previousHead!.name} no longer exists)`);
        for (const line of [...problems, ...leftOn]) this.log.appendLine(`warning: ${line}`);
        void vscode.window.showWarningMessage(`Agent Diff: the review ended, but ${[...problems, ...leftOn].join("; ")}. Switch it yourself to where you want it.`);
      } else {
        // Notifications join lines into one, and branch names can be long, so with several
        // repositories the list goes to the output panel, one repository per line.
        const back = ending.map((repo) => `  ${repo.name} -> ${repo.previousHead!.name}`);
        const [only] = ending;
        if (ending.length === 0) {
          this.log.appendLine(`Review of ${this.compare.source} ended. Nothing was switched.`);
          showBriefly(`Review of ${this.compare.source} ended.`);
        } else {
          this.log.appendLine(`Review of ${this.compare.source} ended. Switched back:`);
          for (const line of back) this.log.appendLine(line);
          if (ending.length === 1) {
            showBriefly(`Review of ${this.compare.source} ended. Switched ${only.name} back to ${only.previousHead!.name}.`);
          } else {
            void vscode.window.showInformationMessage(`Agent Diff: review of ${this.compare.source} ended. Switched ${ending.length} repositories back.`, "Show Branches")
              .then((answer) => { if (answer) this.log.show(true); });
          }
        }
      }
      const problem = removeCompare(getCompareFolder(this.compare.id), this.compare);
      if (problem) this.log.appendLine(problem);
      return;
    }
    const changed = [...new Set([...edits, ...unsaved.map((document) => path.basename(document.uri.fsPath))])];
    if (changed.length > 0) {
      const answer = await vscode.window.showWarningMessage(
        `You changed ${changed.length} file(s) in this review: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ", ..." : ""}. Ending the review deletes those changes.`,
        { modal: true },
        "End Review",
      );
      if (answer !== "End Review") return;
    }
    await closeReviewWindow(this.compare, this.log);
  }

  /**
   * End Review of one repository of several, from its row in the panel. In place it switches that
   * repository back; in a copy it closes its files and deletes its copy. The other repositories
   * stay in review, and the last one ends the whole review.
   */
  private async endRepo(repo: ReviewedRepo): Promise<void> {
    if (this.isStopped || !this.compare.repos.includes(repo)) return;
    if (this.compare.repos.length === 1) return this.end();
    const compareFolder = getCompareFolder(this.compare.id);
    const latest = readCompare(compareFolder);
    if (!latest || latest.ended) return this.stopEndedElsewhere();
    // A repository whose folder holds the other ones (a metarepo that is a repository too), or,
    // in a copy, the folder this window has open: it can only end with the whole review.
    const holdsOthers = this.compare.repos.some((other) => other !== repo && isInside(other.folder, repo.folder));
    if (holdsOthers || (this.compare.mode === "worktree" && isInside(this.compare.root, repo.folder))) {
      void vscode.window.showWarningMessage(`Agent Diff: ${repo.name} holds the other repositories of this review, so it ends with the whole review (End Review at the top of the panel).`);
      return;
    }
    const isInRepo = (filePath: string) => isInside(filePath, repo.folder);
    const unsaved = vscode.workspace.textDocuments.filter((document) => document.isDirty && document.uri.scheme === "file" && isInRepo(document.uri.fsPath));
    const edits = listReviewEdits(this.compare).filter((edit) => edit.startsWith(`${repo.name}/`));

    if (this.compare.mode === "in-place") {
      if (repo.previousHead && unsaved.length > 0) {
        void vscode.window.showWarningMessage(`Agent Diff: save or undo your changes to ${unsaved.map((document) => path.basename(document.uri.fsPath)).join(", ")} first. Ending the review of ${repo.name} switches it back.`);
        return;
      }
      if (edits.length > 0) {
        const answer = await vscode.window.showWarningMessage(
          `These files have changes that are not committed: ${edits.slice(0, 5).join(", ")}${edits.length > 5 ? ", ..." : ""}. Ending the review of ${repo.name} switches it back to the branch it was on; git keeps the changes when it can, and stops when it can't.`,
          { modal: true },
          "End Review",
        );
        if (answer !== "End Review") return;
      }
      this.log.appendLine(`Ending the review of ${this.compare.source} in ${repo.name}.`);
      // The diffs go first, so switching the branch doesn't look like edits to them.
      const dropped = await this.dropRepo(repo);
      const problems = switchBack({ ...this.compare, repos: [repo] });
      if (problems.length > 0 && !isSwitchedBack(repo) && canSwitchBackLater(repo)) {
        // It stays in the review, so its End Review can switch it back once the way is clear.
        this.putRepoBack(dropped);
        for (const problem of problems) this.log.appendLine(`  ${problem}`);
        void vscode.window.showWarningMessage(`Agent Diff: ${repo.name} stays in the review: ${problems.join("; ")}. Commit or stash what is in the way, then end its review again.`);
        return;
      }
      this.forgetRepo(compareFolder, repo);
      if (problems.length > 0) {
        const leftOn = `${repo.name} is left on ${currentHead(repo.folder)?.name ?? "the review's commit"} (${repo.previousHead!.name} no longer exists)`;
        for (const line of [...problems, leftOn]) this.log.appendLine(`warning: ${line}`);
        void vscode.window.showWarningMessage(`Agent Diff: the review of ${repo.name} ended, but ${[...problems, leftOn].join("; ")}. Switch it yourself to where you want it.`);
      } else {
        const back = repo.previousHead ? ` Switched it back to ${repo.previousHead.name}.` : "";
        this.log.appendLine(`Review of ${this.compare.source} ended in ${repo.name}.${back}`);
        showBriefly(`Review of ${repo.name} ended.${back}`);
      }
      return;
    }

    const changed = [...new Set([...edits, ...unsaved.map((document) => `${repo.name}/${path.relative(repo.folder, document.uri.fsPath).split(path.sep).join("/")}`)])];
    if (changed.length > 0) {
      const answer = await vscode.window.showWarningMessage(
        `You changed ${changed.length} file(s) in the copy of ${repo.name}: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ", ..." : ""}. Ending its review deletes the copy and those changes.`,
        { modal: true },
        "End Review",
      );
      if (answer !== "End Review") return;
    }
    this.log.appendLine(`Ending the review of ${this.compare.source} in ${repo.name}: deleting its copy.`);
    await revertDocuments(unsaved);
    await this.dropRepo(repo);
    // Its files are about to be deleted: close their tabs, so Cursor doesn't keep them open as missing files.
    const copyTabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === "file" && isInRepo(tab.input.uri.fsPath));
    if (copyTabs.length > 0) await vscode.window.tabGroups.close(copyTabs).then(undefined, () => false);
    const problem = removeCopy(compareFolder, repo);
    this.forgetRepo(compareFolder, repo);
    if (problem) {
      // What is left goes with the rest of the review's folder when the review ends.
      this.log.appendLine(`warning: ${problem}`);
      void vscode.window.showWarningMessage(`Agent Diff: the review of ${repo.name} ended, but ${problem}. It is deleted when the whole review ends.`);
    } else {
      showBriefly(`Review of ${repo.name} ended. Its copy is deleted.`);
    }
  }

  /** Stop showing one repository of the review: its rows, its diffs and its deleted files' pages. */
  private async dropRepo(repo: ReviewedRepo): Promise<{ repo: ReviewedRepo; index: number; node: ReviewNode }> {
    const index = this.compare.repos.indexOf(repo);
    this.compare.repos.splice(index, 1);
    const nodeIndex = this.repoNodes.findIndex((node) => node.repo === repo);
    const [node] = this.repoNodes.splice(nodeIndex, 1);
    const keys = repo.files.map((file) => viewedKey(repo, file));
    // A diff being added now sees the repository is gone and takes itself away.
    await Promise.all(keys.map((key) => this.diffsBeingAdded.get(key)).filter(Boolean));
    const ids: string[] = [];
    for (const key of keys) {
      const id = this.diffIds.get(key);
      if (id) ids.push(id);
      this.diffIds.delete(key);
      this.shownFiles.delete(key);
      this.filesWaitingForAgent.delete(key);
    }
    if (ids.length > 0) {
      try {
        await this.callDiffCode(PATCH_COMMANDS.clearReview, ids);
      } catch (error) {
        this.log.appendLine(`Could not remove the diffs of ${repo.name}: ${error instanceof Error ? error.message : error}`);
      }
    }
    const prefix = `/${repo.name}/`;
    const deletedFileTabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === DELETED_FILE_SCHEME && tab.input.uri.path.startsWith(prefix));
    if (deletedFileTabs.length > 0) await vscode.window.tabGroups.close(deletedFileTabs).then(undefined, () => false);
    this.updateCounts();
    this.treeChanged.fire(undefined);
    return { repo, index, node };
  }

  /** Undo dropRepo: the repository could not switch back, so it stays in the review. */
  private putRepoBack(dropped: { repo: ReviewedRepo; index: number; node: ReviewNode }): void {
    this.compare.repos.splice(dropped.index, 0, dropped.repo);
    this.repoNodes.splice(dropped.index, 0, dropped.node);
    this.updateCounts();
    this.treeChanged.fire(undefined);
    const nodes = this.fileNodes.get(dropped.repo)!;
    for (const document of vscode.workspace.textDocuments) void this.showDiffFor(document.uri);
    if (this.files.length <= SHOW_ALL_UP_TO) {
      void (async () => {
        for (const node of nodes) await this.showDiff(node, this.uriOf(node));
      })();
    }
  }

  /** The review's record forgets the repository, so "agent-diff compare --end" leaves it alone too. */
  private forgetRepo(compareFolder: string, repo: ReviewedRepo): void {
    const now = readCompare(compareFolder) ?? this.compare;
    try {
      saveCompare({
        ...now,
        repos: now.repos.filter((other) => other.folder !== repo.folder),
        viewed: (now.viewed ?? []).filter((key) => !key.startsWith(`${repo.name}/`)),
      });
    } catch (error) {
      this.log.appendLine(`Could not save the review without ${repo.name}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Stop showing the review in this window. Changes nothing on disk. */
  async stop(): Promise<void> {
    if (this.isStopped) return;
    this.isStopped = true;
    try {
      await this.callDiffCode(PATCH_COMMANDS.clearReview);
    } catch (error) {
      this.log.appendLine(`Could not remove the review's diffs: ${error instanceof Error ? error.message : error}`);
    }
    void vscode.commands.executeCommand("setContext", "agentDiff.isReview", false);
    this.filesWaitingForAgent.clear();
    // The empty pages of deleted files mean nothing without the review.
    const deletedFileTabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === DELETED_FILE_SCHEME);
    if (deletedFileTabs.length > 0) await vscode.window.tabGroups.close(deletedFileTabs).then(undefined, () => false);
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.onStopped();
  }
}

/** In place: the repository is on what it was on before the review (or has nothing to switch back). */
function isSwitchedBack(repo: ReviewedRepo): boolean {
  const now = currentHead(repo.folder);
  return !repo.previousHead || !fs.existsSync(repo.folder) || (now?.isBranch === repo.previousHead.isBranch && now.name === repo.previousHead.name);
}

/** What the repository was on before the review still exists, so switching back can work once the way is clear. */
function canSwitchBackLater(repo: ReviewedRepo): boolean {
  const before = repo.previousHead!;
  return runGit(repo.folder, ["rev-parse", "--verify", "--quiet", before.isBranch ? `refs/heads/${before.name}` : `${before.name}^{commit}`]).ok;
}

/** The repositories ending the review changes: in place, only those it switched (they are switched back). */
function reposToEnd(compare: Compare): ReviewedRepo[] {
  return compare.mode === "in-place" ? compare.repos.filter((repo) => repo.previousHead) : compare.repos;
}

/** Open files with unsaved changes in the repositories that ending the review changes. */
export function findUnsavedInReview(compare: Compare): vscode.TextDocument[] {
  const repos = reposToEnd(compare);
  return vscode.workspace.textDocuments.filter((document) =>
    document.isDirty && document.uri.scheme === "file" && repos.some((repo) => isInside(document.uri.fsPath, repo.folder)));
}

/** Throw away the unsaved changes of these files. */
export async function revertDocuments(documents: readonly vscode.TextDocument[]): Promise<void> {
  for (const document of documents) {
    if (!document.isDirty) continue;
    await vscode.window.showTextDocument(document, { preview: false });
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
}

/** For a review in a separate copy: close the window, then delete the copy (End Review, and the CLI's "compare --end"). */
export async function closeReviewWindow(compare: Compare, log: vscode.OutputChannel): Promise<void> {
  log.appendLine(`Ending the review of ${compare.source}.`);
  const compareFolder = getCompareFolder(compare.id);
  // Its folder is gone when the command line already ended it.
  const latest = readCompare(compareFolder);
  if (latest) saveCompare({ ...latest, ended: true });
  // Unsaved edits would make Cursor ask to save them while closing.
  await revertDocuments(vscode.workspace.textDocuments);
  // A small helper deletes the copies after this window (and so this process) is gone. It runs
  // on Cursor's own Node.js, so nothing else needs to be installed.
  const helper = path.join(__dirname, "end-review.js");
  try {
    spawn(process.execPath, [helper, compareFolder, String(process.pid)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    }).unref();
  } catch (error) {
    // "agent-diff cleanup" or the next "agent-diff compare" deletes it then.
    log.appendLine(`Could not start the clean-up: ${error instanceof Error ? error.message : error}`);
  }
  try {
    await vscode.commands.executeCommand(PATCH_COMMANDS.closeWindow);
  } catch {
    // Cursor's own command, which may ask first.
    await vscode.commands.executeCommand("workbench.action.closeWindow");
  }
}
