// "agent-diff compare --source A --destination B": review a branch like a pull request.
//
// Git merges A into B without touching your checkout (git merge-tree). That merge preview goes
// into a new worktree, which opens in a new Cursor window. There every changed file shows as an
// inline diff against B's latest commit, so you see what B will look like once A is merged, not
// where the two branches split. Conflicts stop it: fix them first, then compare again.
import * as crypto from "node:crypto";
import * as path from "node:path";
import { makePrivateFolder, toComparablePath } from "../shared/common";
import {
  ChangeKind,
  Compare,
  ComparedFile,
  getComparesFolder,
  listCompares,
  listReviewEdits,
  removeCompare,
  runGit,
  saveCompare,
} from "../shared/compares";
import { CursorApp, openFolderInCursor } from "./patcher";
import { callWindow, findWindowForFile, listWindows } from "./windows";

/** How long to wait for the review window to close when a review is ended from here. */
const CLOSE_TIMEOUT_MS = 20_000;

export class CompareError extends Error {}

function git(folder: string, args: string[], action: string): string {
  const result = runGit(folder, args);
  if (!result.ok) throw new CompareError(`${action} failed: ${result.error || `git exited with ${result.status}`}`);
  return result.output.toString("utf8");
}

function findCommit(repo: string, name: string): string {
  const result = runGit(repo, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
  if (!result.ok) {
    throw new CompareError(`No branch or commit named "${name}" in this repository. If it is only on the server, run "git fetch" first.`);
  }
  return result.output.toString("utf8").trim();
}

/** Merge the source into the destination in memory. Returns the merged tree, or throws on conflicts. */
function mergeInMemory(repo: string, source: string, destination: string, sourceCommit: string, destinationCommit: string): string {
  const result = runGit(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", destinationCommit, sourceCommit]);
  const lines = result.output.toString("utf8").split("\n");
  if (result.status === 1) {
    const conflicted = [...new Set(lines.slice(1).map((line) => line.trim()).filter(Boolean))];
    throw new CompareError([
      `Merging ${source} into ${destination} has conflicts in:`,
      ...conflicted.map((file) => `  ${file}`),
      `Fix the conflicts first (for example, merge ${destination} into ${source} and resolve them), then compare again.`,
    ].join("\n"));
  }
  if (!result.ok) throw new CompareError(`git could not merge ${source} into ${destination}: ${result.error}`);
  return lines[0].trim();
}

function listChangedFiles(repo: string, fromCommit: string, toTree: string): ComparedFile[] {
  // Without rename detection a moved file shows as deleted and added, so both sides can be reviewed.
  const parts = git(repo, ["diff", "--name-status", "--no-renames", "-z", fromCommit, toTree], "Listing the changed files").split("\0");
  const kinds: Record<string, ChangeKind> = { A: "added", D: "deleted" };
  const files: ComparedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    files.push({ path: parts[i + 1], kind: kinds[parts[i][0]] ?? "changed" });
  }
  return files;
}

/**
 * Remove reviews nobody has open any more. A review with changes of the user's is kept, unless
 * it was ended on purpose. Returns lines to print.
 */
export function removeLeftoverReviews(): string[] {
  const openFolders = listWindows().flatMap((window) => window.folders.map(toComparablePath));
  const lines: string[] = [];
  for (const { folder, compare } of listCompares()) {
    if (compare && openFolders.includes(toComparablePath(compare.worktree))) continue;
    if (compare && !compare.ended && listReviewEdits(compare).length > 0) {
      lines.push(`Kept the old review of ${compare.source} into ${compare.destination}: it has changes of yours. End it with: agent-diff compare --end --force`);
      continue;
    }
    const problem = removeCompare(folder, compare);
    if (problem) lines.push(`warning: ${problem}`);
  }
  return lines;
}

export async function startCompare(source: string, destination: string, cursorApp: () => CursorApp): Promise<string[]> {
  const top = runGit(process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new CompareError("Run compare inside a git repository.");
  const repo = path.resolve(top.output.toString("utf8").trim());
  const lines = removeLeftoverReviews();

  const sourceCommit = findCommit(repo, source);
  const destinationCommit = findCommit(repo, destination);
  const mergedTree = mergeInMemory(repo, source, destination, sourceCommit, destinationCommit);
  const files = listChangedFiles(repo, destinationCommit, mergedTree);
  if (files.length === 0) return [...lines, `No changes: merging ${source} into ${destination} changes no file.`];

  const id = crypto.randomBytes(4).toString("hex");
  const compareFolder = path.join(getComparesFolder(), id);
  makePrivateFolder(compareFolder);
  // The folder name shows in Cursor's title bar, so it is the repository's name.
  const worktree = path.join(compareFolder, path.basename(repo));
  try {
    git(repo, ["worktree", "add", "--detach", "--quiet", worktree, destinationCommit], "Making the review worktree");
    // Put the merge preview in: the index and the files become the merged tree, while HEAD stays
    // on the destination. Git then lists exactly the merge's changes as staged.
    git(worktree, ["read-tree", "-m", "-u", "HEAD", mergedTree], "Writing the merge preview");
  } catch (error) {
    removeCompare(compareFolder, { repo, worktree } as Compare);
    throw error;
  }
  const compare: Compare = { id, repo, source, destination, sourceCommit, destinationCommit, mergedTree, worktree, files, createdAt: Date.now() };
  saveCompare(compare);

  const counts = (["changed", "added", "deleted"] as const)
    .map((kind) => [kind, files.filter((file) => file.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${kind}`);
  lines.push(`Review of ${source} merged into ${destination}: ${files.length} file(s) (${counts.join(", ")}).`);
  lines.push(await openReviewWindow(repo, worktree, cursorApp));
  lines.push('End the review with "Agent Diff: End Review" in that window, or: agent-diff compare --end');
  return lines;
}

/** Ask the Cursor window that has the repository open to open the review in a new window. */
async function openReviewWindow(repo: string, worktree: string, cursorApp: () => CursorApp): Promise<string> {
  const window = findWindowForFile(repo, listWindows());
  if (window) {
    try {
      await callWindow(window, "openFolder", { path: worktree });
      return `Opened it in a new Cursor window: ${worktree}`;
    } catch {
      // Below.
    }
  }
  try {
    openFolderInCursor(cursorApp(), worktree);
    return `Opened it in a new Cursor window: ${worktree}`;
  } catch (error) {
    return `Open this folder in Cursor to review it: ${worktree} (${error instanceof Error ? error.message : error})`;
  }
}

/** End every open review: close its window, then delete it. */
export async function endCompares(force: boolean): Promise<string[]> {
  const compares = listCompares();
  if (compares.length === 0) return ["No review is open."];
  const lines: string[] = [];
  for (const { folder, compare } of compares) {
    const name = compare ? `${compare.source} into ${compare.destination}` : path.basename(folder);
    if (compare) {
      const edits = listReviewEdits(compare);
      if (edits.length > 0 && !force) {
        lines.push(`Kept the review of ${name}: you changed ${edits.join(", ")} in it. Add --force to delete those changes too.`);
        continue;
      }
      saveCompare({ ...compare, ended: true });
      const closeProblem = await closeReviewWindow(compare);
      if (closeProblem) {
        lines.push(`warning: ${closeProblem} It is deleted on the next compare.`);
        continue;
      }
    }
    const problem = removeCompare(folder, compare);
    lines.push(problem ? `warning: ${problem}` : `Ended the review of ${name}.`);
  }
  return lines;
}

async function closeReviewWindow(compare: Compare): Promise<string | undefined> {
  const isOpen = () => listWindows().find((window) => window.folders.some((folder) => toComparablePath(folder) === toComparablePath(compare.worktree)));
  const window = isOpen();
  if (!window) return undefined;
  try {
    await callWindow(window, "closeWindow");
  } catch (error) {
    return `could not close the review window (${error instanceof Error ? error.message : error}).`;
  }
  const giveUpAt = Date.now() + CLOSE_TIMEOUT_MS;
  while (Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    // The window removes its folder from the windows list as it closes.
    if (!isOpen()) {
      // Give Cursor a moment to let go of the files.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return undefined;
    }
  }
  return "the review window did not close.";
}

export function describeReviews(): string[] {
  return listCompares().map(({ folder, compare }) => compare
    ? `  ${compare.source} into ${compare.destination}: ${compare.worktree}`
    : `  (unreadable) ${folder}`);
}
