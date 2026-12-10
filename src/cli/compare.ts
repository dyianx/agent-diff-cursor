// "agent-diff compare --source <ref> [--destination <ref>] [--merged] [--worktree]": review a
// branch like a pull request, or one commit against another. See src/shared/compares.ts for what
// is compared with what, and how a review is kept.
//
// Run in a repository, it reviews that repository. Run in a folder that holds several
// repositories (a "metarepo"), it reviews every repository there that has the branch, together.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { makePrivateFolder, toComparablePath } from "../shared/common";
import {
  ChangeKind,
  Compare,
  ComparedFile,
  Comparison,
  ReviewedRepo,
  currentHead,
  describeSides,
  getCompareFolder,
  gitText,
  isInside,
  listCompares,
  listReviewEdits,
  listUncommitted,
  removeCompare,
  runGit,
  saveCompare,
  switchBack,
} from "../shared/compares";
import { CursorApp, openFolderInCursor } from "./patcher";
import { callWindow, findWindowForFile, listWindows } from "./windows";

/** How long to wait for a review window to close when a review is ended from here. */
const CLOSE_TIMEOUT_MS = 20_000;
/** How deep to look for repositories inside a metarepo folder. */
const SEARCH_DEPTH = 3;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", "out", "target", "vendor", ".venv"]);

export class CompareError extends Error {}

export interface CompareOptions {
  source: string;
  destination?: string;
  worktree: boolean;
  /** Review the result of merging the source into the destination. */
  merged: boolean;
}

/** Git user for the merge preview commit, which is never on any branch. */
const PREVIEW_AUTHOR = ["-c", "user.name=agent-diff", "-c", "user.email=agent-diff@localhost"];
/** How much of a commit's first message line its label shows. */
const SUBJECT_LENGTH = 50;

/** A repository that has the branch, with everything worked out but not yet switched or copied. */
type PlannedRepo = Omit<ReviewedRepo, "folder" | "previousHead">;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The repositories this review covers: the one the folder is in, and any inside the folder. */
function findRepositories(folder: string): { root: string; repos: string[] } {
  const top = gitText(folder, ["rev-parse", "--show-toplevel"]);
  const root = top ? path.resolve(top) : path.resolve(folder);
  const repos = top ? [root] : [];
  const search = (dir: string, depth: number) => {
    if (depth > SEARCH_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_FOLDERS.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, ".git"))) repos.push(child);
      search(child, depth + 1);
    }
  };
  search(root, 1);
  return { root, repos };
}

/** The ref to use for a name in this repository: the name itself, or the same branch on origin. */
function findRef(repo: string, name: string): { ref: string; commit: string } | undefined {
  for (const ref of [name, `origin/${name}`]) {
    const commit = gitText(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (commit) return { ref, commit };
  }
  return undefined;
}

/** The branch pull requests go into: origin's main branch, else a local main or master. */
function findMainBranch(repo: string): { ref: string; commit: string } | undefined {
  const originHead = gitText(repo, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  for (const name of [originHead, "origin/main", "origin/master", "main", "master"]) {
    if (!name) continue;
    const commit = gitText(repo, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);
    if (commit) return { ref: name, commit };
  }
  return undefined;
}

/** A local or remote branch, as opposed to a commit ID, a tag or HEAD. */
function isBranch(repo: string, ref: string): boolean {
  return ["refs/heads/", "refs/remotes/"].some((prefix) => runGit(repo, ["show-ref", "--verify", "--quiet", `${prefix}${ref}`]).ok);
}

/** A branch by its name; a commit by its short ID and first message line, after the name typed (HEAD, a tag) if that was not the ID. */
function labelOf(repo: string, ref: string, commit: string, refIsBranch: boolean): string {
  if (refIsBranch) return ref;
  const shortId = gitText(repo, ["rev-parse", "--short", commit]) ?? commit.slice(0, 7);
  let subject = gitText(repo, ["log", "-1", "--format=%s", commit]) ?? "";
  if (subject.length > SUBJECT_LENGTH) subject = `${subject.slice(0, SUBJECT_LENGTH - 3)}...`;
  const named = commit.startsWith(ref.toLowerCase()) ? shortId : `${ref} ${shortId}`;
  return subject ? `${named} "${subject}"` : named;
}

/**
 * The merge of the source into the destination, made without touching any checkout or branch:
 * git merge-tree builds the merged files, and commit-tree puts them in a commit with both as
 * parents. Files that conflict keep git's conflict markers, as a real merge would leave them.
 */
function makeMergePreview(repo: string, name: string, destination: { ref: string; commit: string }, source: { ref: string; commit: string }): { commit: string; conflicts: string[] } {
  // By name, so the conflict markers say "<<<<<<< main" and ">>>>>>> feature", not commit IDs.
  const merge = runGit(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", destination.ref, source.ref]);
  // 0: merged cleanly. 1: merged with conflicts. Anything else: git before 2.38, or an error.
  if (merge.status !== 0 && merge.status !== 1) {
    throw new CompareError(`${name}: git could not build the merge preview (--merged needs git 2.38 or newer): ${merge.error.split("\n")[0]}`);
  }
  const [tree, ...names] = merge.output.toString("utf8").split("\n").map((line) => line.trim());
  const conflicts = merge.status === 1 ? [...new Set(names.filter(Boolean))] : [];
  const message = `agent-diff merge preview: ${source.ref} into ${destination.ref}`;
  const commit = gitText(repo, [...PREVIEW_AUTHOR, "commit-tree", tree, "-p", destination.commit, "-p", source.commit, "-m", message]);
  if (!commit) throw new CompareError(`${name}: git could not make the merge preview commit.`);
  return { commit, conflicts };
}

function listChangedFiles(repo: string, fromCommit: string, toCommit: string): ComparedFile[] {
  // Without rename detection a moved file shows as deleted and added, so both sides can be read.
  const output = runGit(repo, ["diff", "--name-status", "--no-renames", "-z", fromCommit, toCommit]);
  if (!output.ok) throw new CompareError(`git could not list the changed files in ${repo}: ${output.error}`);
  const parts = output.output.toString("utf8").split("\0");
  const kinds: Record<string, ChangeKind> = { A: "added", D: "deleted" };
  const files: ComparedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ path: parts[i + 1], kind: kinds[parts[i][0]] ?? "changed" });
  return files;
}

/** Files a merge would conflict in. Empty when it merges cleanly, or git is too old to tell. */
function findConflicts(repo: string, destinationCommit: string, sourceCommit: string): string[] {
  const result = runGit(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", destinationCommit, sourceCommit]);
  if (result.status !== 1) return [];
  return [...new Set(result.output.toString("utf8").split("\n").slice(1).map((line) => line.trim()).filter(Boolean))];
}

/** Work out each repository's part of the review. Lines for repositories left out go in `notes`. */
function planRepos(root: string, repos: string[], options: CompareOptions, notes: string[]): PlannedRepo[] {
  const planned: PlannedRepo[] = [];
  for (const repo of repos) {
    const name = repo === root ? path.basename(root) : path.relative(root, repo).split(path.sep).join("/");
    const source = findRef(repo, options.source);
    if (!source) {
      if (repos.length > 1) notes.push(`Left out ${name}: no branch or commit ${options.source}.`);
      continue;
    }
    let destination = options.destination ? findRef(repo, options.destination) : undefined;
    if (options.destination && !destination) notes.push(`${name} has no branch or commit ${options.destination}; using its main branch.`);
    destination ??= findMainBranch(repo);
    if (!destination) {
      notes.push(`Left out ${name}: it has no main branch to compare with. Pass --destination <branch>.`);
      continue;
    }
    const sourceIsBranch = isBranch(repo, source.ref);
    const destinationIsBranch = isBranch(repo, destination.ref);
    const sourceLabel = labelOf(repo, source.ref, source.commit, sourceIsBranch);
    const destinationLabel = labelOf(repo, destination.ref, destination.commit, destinationIsBranch);

    let comparison: Comparison;
    let baseCommit: string;
    let checkoutCommit = source.commit;
    let conflicts: string[] = [];
    if (options.merged) {
      const preview = makeMergePreview(repo, name, destination, source);
      comparison = "merged";
      baseCommit = destination.commit;
      checkoutCommit = preview.commit;
      conflicts = preview.conflicts;
    } else if (sourceIsBranch && destinationIsBranch) {
      comparison = "merge-base";
      const splitPoint = gitText(repo, ["merge-base", destination.commit, source.commit]);
      if (!splitPoint) {
        notes.push(`Left out ${name}: ${sourceLabel} and ${destinationLabel} have no commit in common.`);
        continue;
      }
      baseCommit = splitPoint;
      conflicts = findConflicts(repo, destination.commit, source.commit);
    } else {
      // A commit was named: compare exactly those two, whichever is older.
      comparison = "direct";
      baseCommit = destination.commit;
    }

    const files = listChangedFiles(repo, baseCommit, checkoutCommit);
    if (files.length === 0) {
      const nothing = {
        "merge-base": `${sourceLabel} has no changes that ${destinationLabel} doesn't have`,
        direct: `${sourceLabel} and ${destinationLabel} have the same files`,
        merged: `merging ${sourceLabel} into ${destinationLabel} changes nothing`,
      }[comparison];
      notes.push(`Left out ${name}: ${nothing}.`);
      continue;
    }
    planned.push({
      name,
      repo,
      source: source.ref,
      destination: destination.ref,
      sourceLabel,
      destinationLabel,
      sourceCommit: source.commit,
      destinationCommit: destination.commit,
      comparison,
      baseCommit,
      checkoutCommit,
      files,
      conflicts,
    });
  }
  return planned;
}

/** The git command that puts the review's branch in this repository's checkout, and a note when it does more. */
function planSwitch(repo: string, ref: string): { args: string[]; note?: string } {
  const exists = (fullRef: string) => runGit(repo, ["show-ref", "--verify", "--quiet", fullRef]).ok;
  if (exists(`refs/heads/${ref}`)) return { args: ["switch", ref] };
  if (exists(`refs/remotes/${ref}`)) {
    const branch = ref.slice(ref.indexOf("/") + 1);
    if (!exists(`refs/heads/${branch}`)) return { args: ["switch", "--track", ref], note: `made the local branch ${branch} from ${ref}` };
    const sameCommit = gitText(repo, ["rev-parse", branch]) === gitText(repo, ["rev-parse", ref]);
    if (sameCommit) return { args: ["switch", branch] };
    return { args: ["switch", "--detach", ref], note: `your branch ${branch} is not the same as ${ref}, so ${ref} is checked out without a branch` };
  }
  return { args: ["switch", "--detach", ref] };
}

function stashAdvice(dirty: { repo: PlannedRepo; files: string[] }[], options: CompareOptions): string {
  const command = `agent-diff compare --source ${options.source}${options.destination ? ` --destination ${options.destination}` : ""}${options.merged ? " --merged" : ""}`;
  return [
    "These repositories have changes that are not committed, so their checkout can't be switched:",
    ...dirty.map(({ repo, files }) => `  ${repo.name}: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", ..." : ""}`),
    "",
    "Put the changes aside with git stash, then run the same compare again:",
    ...dirty.map(({ repo }) => `  git -C "${repo.repo}" stash push -m "before reviewing ${options.source}"`),
    `  ${command}`,
    "",
    "When the review is over (End Review switches each repository back), get them back with:",
    ...dirty.map(({ repo }) => `  git -C "${repo.repo}" stash pop`),
    "",
    "Or review in a separate copy, which leaves your checkout as it is:",
    `  ${command} --worktree`,
  ].join("\n");
}

/**
 * Switch each repository to what the review shows. One that already has it checked out stays as
 * it is, uncommitted changes and all. On a failure, switch back the ones already done and stop.
 */
function switchInPlace(planned: PlannedRepo[], options: CompareOptions, notes: string[]): ReviewedRepo[] {
  const needsSwitch = (plan: PlannedRepo) => gitText(plan.repo, ["rev-parse", "HEAD"]) !== plan.checkoutCommit;
  const toSwitch = new Set(planned.filter(needsSwitch));
  const dirty = [...toSwitch].map((repo) => ({ repo, files: listUncommitted(repo.repo) })).filter(({ files }) => files.length > 0);
  if (dirty.length > 0) throw new CompareError(stashAdvice(dirty, options));

  const done: ReviewedRepo[] = [];
  for (const plan of planned) {
    if (!toSwitch.has(plan)) {
      done.push({ ...plan, folder: plan.repo });
      continue;
    }
    const previousHead = currentHead(plan.repo);
    // The merge preview is on no branch, so it is checked out by its ID.
    const { args, note } = plan.comparison === "merged" ? { args: ["switch", "--detach", plan.checkoutCommit], note: undefined } : planSwitch(plan.repo, plan.source);
    const result = runGit(plan.repo, args);
    if (!result.ok) {
      const problems = switchBack({ mode: "in-place", repos: done } as Compare);
      throw new CompareError([
        `Could not switch ${plan.name} to ${plan.source}: ${result.error}`,
        ...(done.length > 0 ? [`Switched ${done.map((repo) => repo.name).join(", ")} back.`] : []),
        ...problems,
        `If untracked files are in the way, put them aside with: git -C "${plan.repo}" stash push --include-untracked`,
        `Or review in a separate copy with --worktree.`,
      ].join("\n"));
    }
    if (note) notes.push(`${plan.name}: ${note}.`);
    // A local branch can be ahead of or behind origin's; the review shows what is checked out.
    const checkedOut = gitText(plan.repo, ["rev-parse", "HEAD"]) ?? plan.checkoutCommit;
    if (checkedOut === plan.checkoutCommit) {
      done.push({ ...plan, folder: plan.repo, previousHead });
    } else {
      const files = listChangedFiles(plan.repo, plan.baseCommit, checkedOut);
      done.push({ ...plan, sourceCommit: checkedOut, checkoutCommit: checkedOut, files, folder: plan.repo, previousHead });
    }
  }
  return done;
}

function makeWorktrees(id: string, root: string, planned: PlannedRepo[]): { reviewRoot: string; repos: ReviewedRepo[] } {
  const compareFolder = getCompareFolder(id);
  makePrivateFolder(compareFolder);
  // The folder name shows in Cursor's title bar, so it is the repository's or metarepo's name.
  const reviewRoot = path.join(compareFolder, path.basename(root));
  const repos: ReviewedRepo[] = [];
  try {
    for (const plan of planned) {
      const folder = plan.repo === root ? reviewRoot : path.join(reviewRoot, ...plan.name.split("/"));
      const result = runGit(plan.repo, ["worktree", "add", "--detach", "--quiet", folder, plan.checkoutCommit]);
      if (!result.ok) throw new CompareError(`Could not make a copy of ${plan.name}: ${result.error}`);
      repos.push({ ...plan, folder });
    }
  } catch (error) {
    removeCompare(compareFolder, { mode: "worktree", repos } as unknown as Compare);
    throw error;
  }
  return { reviewRoot, repos };
}

/**
 * Remove what is left of reviews nobody has open any more: copies of worktree reviews, and
 * reviews that were ended. A worktree review with changes of the user's is kept. In-place reviews
 * stay until they are ended, since they still have to switch the branches back.
 */
export function removeLeftoverReviews(): string[] {
  const openFolders = listWindows().flatMap((window) => window.folders);
  const lines: string[] = [];
  for (const { folder, compare } of listCompares()) {
    if (compare && !compare.ended) {
      if (compare.mode === "in-place") continue;
      if (openFolders.some((open) => isInside(compare.root, open))) continue;
      if (listReviewEdits(compare).length > 0) {
        lines.push(`Kept the old review of ${compare.source}: it has changes of yours. End it with: agent-diff compare --end --force`);
        continue;
      }
    }
    const problem = removeCompare(folder, compare);
    if (problem) lines.push(`warning: ${problem}`);
  }
  return lines;
}

export async function startCompare(options: CompareOptions, cursorApp: () => CursorApp): Promise<string[]> {
  const lines = removeLeftoverReviews();
  const notes: string[] = [];
  const { root, repos: found } = findRepositories(process.cwd());
  if (found.length === 0) throw new CompareError(`No git repository in ${root}.`);
  const planned = planRepos(root, found, options, notes);
  if (planned.length === 0) {
    const missing = notes.length > 0 ? notes : [`No branch or commit named "${options.source}".`];
    throw new CompareError([...missing, `Nothing to review. If the branch is only on the server, run "git fetch" first.`].join("\n"));
  }

  if (!options.worktree) {
    const busy = listCompares().map(({ compare }) => compare)
      .filter((compare): compare is Compare => Boolean(compare) && !compare!.ended && compare!.mode === "in-place")
      .find((compare) => compare.repos.some((repo) => planned.some((plan) => toComparablePath(plan.repo) === toComparablePath(repo.repo))));
    if (busy) {
      throw new CompareError(`${busy.repos.map((repo) => repo.name).join(", ")} is already in the review of ${busy.source}. End it first (agent-diff compare --end), or add --worktree.`);
    }
  }

  const id = crypto.randomBytes(4).toString("hex");
  let compare: Compare;
  if (options.worktree) {
    const { reviewRoot, repos } = makeWorktrees(id, root, planned);
    compare = { id, mode: "worktree", root: reviewRoot, source: options.source, destination: options.destination, repos, viewed: [], createdAt: Date.now() };
  } else {
    const repos = switchInPlace(planned, options, notes);
    makePrivateFolder(getCompareFolder(id));
    compare = { id, mode: "in-place", root, source: options.source, destination: options.destination, repos, viewed: [], createdAt: Date.now() };
  }
  saveCompare(compare);

  const total = compare.repos.reduce((sum, repo) => sum + repo.files.length, 0);
  lines.push(`Review of ${options.source}${compare.mode === "worktree" ? " in a separate copy" : ""}: ${plural(total, "file")} in ${compare.repos.length} ${compare.repos.length === 1 ? "repository" : "repositories"}.`);
  for (const repo of compare.repos) {
    const counts = (["changed", "added", "deleted"] as const)
      .map((kind) => [kind, repo.files.filter((file) => file.kind === kind).length] as const)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => `${count} ${kind}`);
    const how = repo.comparison === "direct" ? ", compared directly" : "";
    lines.push(`  ${repo.name}: ${describeSides(repo)}${how}, ${plural(repo.files.length, "file")} (${counts.join(", ")})`);
  }
  for (const note of notes) lines.push(`  ${note}`);
  for (const repo of compare.repos) {
    if (compare.mode === "in-place" && !repo.previousHead) lines.push(`  ${repo.name}: already checked out, nothing switched.`);
  }
  for (const repo of compare.repos) {
    if (repo.conflicts.length === 0) continue;
    lines.push(repo.comparison === "merged"
      ? `  ${repo.name}: the merge conflicts in ${repo.conflicts.join(", ")}. Those files show git's conflict markers.`
      : `  warning: merging ${repo.sourceLabel} into ${repo.destinationLabel} in ${repo.name} would conflict in ${repo.conflicts.join(", ")}.`);
  }
  lines.push(await showReview(compare, root, cursorApp));
  lines.push('End the review with "Agent Diff: End Review" in Cursor, or: agent-diff compare --end');
  return lines;
}

/** In place: tell the window that has the folder open. Worktree: open the copy in a new window. */
async function showReview(compare: Compare, root: string, cursorApp: () => CursorApp): Promise<string> {
  const windows = listWindows();
  // An in-place review shows in the window that has the folder open. A copy opens in a new
  // window, which any open window can do.
  const anyWindow = windows.find((candidate) => candidate.folders.length > 0) ?? windows[0];
  const window = findWindowForFile(root, windows) ?? (compare.mode === "worktree" ? anyWindow : undefined);
  const problems: string[] = [];
  if (window) {
    try {
      if (compare.mode === "in-place") {
        await callWindow(window, "startReview", { path: getCompareFolder(compare.id) });
        return `It shows in the Cursor window that has ${window.folders.join(", ")} open.`;
      }
      await callWindow(window, "openFolder", { path: compare.root });
      return `Opened it in a new Cursor window: ${compare.root}`;
    } catch (error) {
      problems.push(`the open Cursor window said: ${error instanceof Error ? error.message : error}`);
    }
  }
  try {
    openFolderInCursor(cursorApp(), compare.root);
    return `Opened ${compare.root} in a new Cursor window.`;
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return `Open this folder in Cursor to see the review: ${compare.root} (${problems.join("; ")})`;
  }
}

/** End every open review. */
export async function endCompares(force: boolean): Promise<string[]> {
  const compares = listCompares();
  if (compares.length === 0) return ["No review is open."];
  const lines: string[] = [];
  for (const { folder, compare } of compares) {
    if (!compare) {
      const problem = removeCompare(folder, undefined);
      lines.push(problem ? `warning: ${problem}` : `Deleted an old review: ${folder}`);
      continue;
    }
    const name = `the review of ${compare.source}`;
    const edits = compare.ended ? [] : listReviewEdits(compare);
    if (edits.length > 0 && !force) {
      lines.push(compare.mode === "in-place"
        ? `Kept ${name}: ${edits.join(", ")} have changes that are not committed. Commit or stash them, or add --force to switch back anyway (git keeps the changes when it can).`
        : `Kept ${name}: you changed ${edits.join(", ")} in it. Add --force to delete those changes too.`);
      continue;
    }
    saveCompare({ ...compare, ended: true });
    if (compare.mode === "in-place") {
      // The window stops showing the review first, so switching branches doesn't look like edits.
      const window = findWindowForFile(compare.root, listWindows());
      if (window) await callWindow(window, "endReview", { path: folder }).catch(() => {});
      const problems = switchBack(compare);
      for (const problem of problems) lines.push(`warning: ${problem}`);
    } else {
      const closeProblem = await closeReviewWindow(compare);
      if (closeProblem) {
        lines.push(`warning: ${closeProblem} Its copy is deleted on the next compare.`);
        continue;
      }
    }
    const problem = removeCompare(folder, compare);
    lines.push(problem ? `warning: ${problem}` : `Ended ${name}.`);
  }
  return lines;
}

async function closeReviewWindow(compare: Compare): Promise<string | undefined> {
  const isOpen = () => listWindows().find((window) => window.folders.some((folder) => toComparablePath(folder) === toComparablePath(compare.root)));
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
  return listCompares().map(({ folder, compare }) => {
    if (!compare) return `  (from an older version, delete with agent-diff compare --end) ${folder}`;
    const how = compare.mode === "in-place" ? "in place" : "separate copy";
    return `  ${compare.source} (${how}${compare.ended ? ", ended" : ""}): ${compare.repos.map((repo) => repo.name).join(", ")} in ${compare.root}`;
  });
}
