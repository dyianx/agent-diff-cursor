// "agent-diff compare --source <ref> [--destination <ref>] [--merged] [--worktree]": review a
// branch like a pull request, or one commit against another. See src/shared/compares.ts for what
// is compared with what, and how a review is kept.
//
// Run in a repository, it reviews that repository. Run in a folder that holds several
// repositories (a "metarepo"), it reviews every repository there that has the branch, together.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { WindowInfo, makePrivateFolder, toComparablePath } from "../shared/common";
import {
  ChangeKind,
  Compare,
  ComparedFile,
  Comparison,
  ReviewedRepo,
  currentHead,
  describeSides,
  getCompareFolder,
  getComparesFolder,
  gitText,
  isInside,
  isSwitching,
  listCompares,
  listReviewEdits,
  listUncommitted,
  markSwitching,
  readCompare,
  removeCompare,
  runGit,
  SWITCHING_FILE,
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
  /** Review in a new copy, deleted when the review ends. */
  worktree: boolean;
  /** Review in this worktree of the repository instead: its folder name or path. Made if missing, never deleted. */
  worktreeName?: string;
  /** Review the result of merging the source into the destination. */
  merged: boolean;
}

/** Git user for the merge preview commit, which is never on any branch. */
const PREVIEW_AUTHOR = ["-c", "user.name=agent-diff", "-c", "user.email=agent-diff@localhost"];
/** How much of a commit's first message line its label shows. */
const SUBJECT_LENGTH = 50;

/*
 * An in-place review is saved before anything is switched, with each repository's branch to go
 * back to, and marked as switching (SWITCHING_FILE) until every repository is switched back.
 * Until every switch is done it is saved as ended, so no Cursor window shows it; ending it saves
 * it as ended before switching back. Either way the mark says it is not over: "--end" switches
 * back what got switched.
 */
/** How long a review in copies may take to make them. An older one still marked was stopped midway. */
const MAKING_TIMEOUT_MS = 60 * 60 * 1000;
/** A review in a copy that no window has shown yet is kept this long, so Cursor or the user can still open it. */
const NOT_SHOWN_KEPT_MS = 24 * 60 * 60 * 1000;
/** Only one run at a time checks that the repositories are free and saves its review. */
const START_LOCK_FILE = "start.lock";
const START_LOCK_WAIT_MS = 10_000;
const START_LOCK_STALE_MS = 2 * 60 * 1000;
/** An in-place review that is open, or was stopped while switching. Either way it still has to switch back. */
const isOpenInPlace = (folder: string, compare: Compare | undefined): compare is Compare =>
  Boolean(compare) && compare!.mode === "in-place" && (!compare!.ended || isSwitching(folder));

/** A repository that has the branch, with everything worked out but not yet switched or copied. */
type PlannedRepo = Omit<ReviewedRepo, "previousHead">;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Git runs the post-checkout hook (husky, an install script) after switching or making a
 * worktree, and exits 1 when the hook fails, though the work is done. So what git did is checked,
 * not its exit code, and the hook's message goes in a note.
 */
const hookNote = (name: string, error: string) => {
  // Git's own lines about the switch come first; the hook's message is what follows.
  const gitLines = /^(Previous HEAD position was|HEAD is now at|Switched to|Your branch|Preparing worktree)/;
  const message = error.split("\n").map((line) => line.trim()).find((line) => line && !gitLines.test(line));
  return `${name}: done, but a git hook failed: ${message ?? "no message"}`;
};

/**
 * A name as it goes into a command printed for the user to paste: as it is when it is plain,
 * else in single quotes (a ' inside doubled), so PowerShell and other shells don't read $, ;,
 * & or ( in a branch name.
 */
const quoteName = (name: string) => (/^[A-Za-z0-9._/~^:+=-]+$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`);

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
  // A worktree of a repository found here (say api-review, made by --worktree review) is the
  // same repository: keep one folder each, the main checkout (its .git is a folder) first.
  const byRepository = new Map<string, string>();
  for (const repo of repos) {
    const commonFolder = gitText(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const key = commonFolder ? toComparablePath(path.resolve(commonFolder)) : toComparablePath(repo);
    const kept = byRepository.get(key);
    const isMain = (folder: string) => fs.statSync(path.join(folder, ".git"), { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (!kept || (!isMain(kept) && isMain(repo))) byRepository.set(key, repo);
  }
  return { root, repos: repos.filter((repo) => [...byRepository.values()].includes(repo)) };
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

/** The repository's worktrees, the main one first. */
function listWorktreeFolders(repo: string): string[] {
  const output = gitText(repo, ["worktree", "list", "--porcelain"]) ?? "";
  return output.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => path.resolve(line.slice("worktree ".length)));
}

/**
 * The worktree "--worktree <name>" names: by path, or by folder name, either the whole name
 * ("kraken-slot-2") or what follows the repository's name ("slot-2" for kraken-slot-2). When
 * there is none, it is made next to the main one as <repo>-<name>, at the commit checked out
 * there, and kept after the review.
 */
function findWorktree(repo: string, name: string): { folder: string; exists: boolean } {
  const folders = listWorktreeFolders(repo);
  const main = folders[0] ?? repo;
  const fullName = `${path.basename(main)}-${name}`;
  const sameName = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const isPath = path.isAbsolute(name) || /[\\/]/.test(name) || name === "." || name === "..";
  const wantedPath = isPath ? path.resolve(name) : undefined;
  const matches = (folder: string) => wantedPath
    ? toComparablePath(folder) === toComparablePath(wantedPath)
    : sameName(path.basename(folder), name) || sameName(path.basename(folder), fullName);
  // Git still lists a worktree whose folder was deleted by hand until it is pruned.
  const found = folders.find((folder) => matches(folder) && fs.existsSync(folder));
  if (found && toComparablePath(found) === toComparablePath(main)) {
    throw new CompareError(`--worktree ${quoteName(name)} is the repository's main folder, ${main}. To review there, leave out --worktree.`);
  }
  if (found) return { folder: found, exists: true };

  const folder = wantedPath ?? path.join(path.dirname(main), fullName);
  if (fs.existsSync(folder) && fs.readdirSync(folder).length > 0) {
    throw new CompareError(`${folder} is not a worktree of this repository, and is not empty. Pick another name, or one of: ${folders.map((existing) => path.basename(existing)).join(", ")}.`);
  }
  return { folder, exists: false };
}

/** Make the worktree findWorktree named, at the commit checked out in the repository, and keep it. */
function makeWorktree(repo: string, name: string, folder: string, notes: string[]): void {
  // A path git still has for a deleted worktree needs --force, as git itself says. Only that
  // path: "git worktree prune" would also forget worktrees on a drive that is not plugged in.
  const isListed = listWorktreeFolders(repo).some((existing) => toComparablePath(existing) === toComparablePath(folder));
  const made = runGit(repo, ["worktree", "add", ...(isListed ? ["--force"] : []), "--detach", "--quiet", folder, "HEAD"]);
  if (!made.ok) {
    const top = fs.existsSync(folder) ? gitText(folder, ["rev-parse", "--show-toplevel"]) : undefined;
    const isMade = top !== undefined && toComparablePath(path.resolve(top)) === toComparablePath(folder)
      && listWorktreeFolders(repo).some((existing) => toComparablePath(existing) === toComparablePath(folder));
    if (!isMade) throw new CompareError(`Could not make the worktree ${folder}: ${made.error}`);
    notes.push(hookNote(path.basename(folder), made.error));
  }
  notes.push(`Made the worktree ${folder}. It stays after the review: set it up once (.env, install), and later reviews with --worktree ${quoteName(name)} reuse it.`);
}

function listChangedFiles(repo: string, fromCommit: string, toCommit: string): ComparedFile[] {
  // A renamed file's diff is read against its old path. Copies (when the user's git settings turn
  // on copy finding) are new files.
  const output = runGit(repo, ["diff", "--name-status", "--find-renames", "-z", fromCommit, toCommit]);
  if (!output.ok) throw new CompareError(`git could not list the changed files in ${repo}: ${output.error}`);
  const parts = output.output.toString("utf8").split("\0");
  const kinds: Record<string, ChangeKind> = { A: "added", D: "deleted" };
  const files: ComparedFile[] = [];
  for (let i = 0; i + 1 < parts.length;) {
    const status = parts[i][0];
    if (status === "R" || status === "C") {
      if (i + 2 >= parts.length) break;
      files.push(status === "R" ? { path: parts[i + 2], kind: "renamed", oldPath: parts[i + 1] } : { path: parts[i + 2], kind: "added" });
      i += 3;
    } else {
      files.push({ path: parts[i + 1], kind: kinds[status] ?? "changed" });
      i += 2;
    }
  }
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
      folder: repo,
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

/**
 * The git command that puts the review's branch in this repository's checkout, and a note when it
 * does more. Anything that is not a branch is checked out by its commit ID: a name like HEAD or
 * HEAD~1 means another commit in another worktree.
 */
function planSwitch(repo: string, ref: string, commit: string): { args: string[]; note?: string } {
  const exists = (fullRef: string) => runGit(repo, ["show-ref", "--verify", "--quiet", fullRef]).ok;
  if (exists(`refs/heads/${ref}`)) return { args: ["switch", ref] };
  if (exists(`refs/remotes/${ref}`)) {
    const branch = ref.slice(ref.indexOf("/") + 1);
    if (!exists(`refs/heads/${branch}`)) return { args: ["switch", "--track", ref], note: `made the local branch ${branch} from ${ref}` };
    const sameCommit = gitText(repo, ["rev-parse", branch]) === gitText(repo, ["rev-parse", ref]);
    if (sameCommit) return { args: ["switch", branch] };
    return { args: ["switch", "--detach", ref], note: `your branch ${branch} is not the same as ${ref}, so ${ref} is checked out without a branch` };
  }
  return { args: ["switch", "--detach", commit] };
}

function stashAdvice(dirty: { repo: PlannedRepo; files: string[] }[], options: CompareOptions): string {
  const base = `agent-diff compare --source ${quoteName(options.source)}${options.destination ? ` --destination ${quoteName(options.destination)}` : ""}${options.merged ? " --merged" : ""}`;
  const command = options.worktreeName === undefined ? base : `${base} --worktree ${quoteName(options.worktreeName)}`;
  return [
    "These repositories have changes that are not committed, so their checkout can't be switched:",
    ...dirty.map(({ repo, files }) => `  ${repo.name}: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", ..." : ""}`),
    "",
    "Put the changes aside with git stash, then run the same compare again:",
    ...dirty.map(({ repo }) => `  git -C ${quoteName(repo.folder)} stash push -m ${quoteName(`before reviewing ${options.source}`)}`),
    `  ${command}`,
    "",
    "When the review is over (End Review switches each repository back), get them back with:",
    ...dirty.map(({ repo }) => `  git -C ${quoteName(repo.folder)} stash pop`),
    "",
    "Or review in a separate copy, which leaves your checkout as it is:",
    `  ${base} --worktree`,
  ].join("\n");
}

/**
 * Switch each repository to what the review shows. One that already has it checked out stays as
 * it is, uncommitted changes and all. On a failure, switch back the ones already done and stop.
 */
function switchInPlace(planned: PlannedRepo[], options: CompareOptions, notes: string[]): ReviewedRepo[] {
  const needsSwitch = (plan: PlannedRepo) => gitText(plan.folder, ["rev-parse", "HEAD"]) !== plan.checkoutCommit;
  const toSwitch = new Set(planned.filter(needsSwitch));
  const dirty = [...toSwitch].map((repo) => ({ repo, files: listUncommitted(repo.folder) })).filter(({ files }) => files.length > 0);
  if (dirty.length > 0) throw new CompareError(stashAdvice(dirty, options));

  const done: ReviewedRepo[] = [];
  for (const plan of planned) {
    if (!toSwitch.has(plan)) {
      done.push({ ...plan });
      continue;
    }
    const previousHead = currentHead(plan.folder);
    // The merge preview is on no branch, so it is checked out by its ID.
    let { args, note } = plan.comparison === "merged" ? { args: ["switch", "--detach", plan.checkoutCommit], note: undefined as string | undefined } : planSwitch(plan.folder, plan.source, plan.checkoutCommit);
    let result = runGit(plan.folder, args);
    // Git puts a branch in one worktree at a time. Elsewhere, its commit is checked out without it.
    if (!result.ok && !args.includes("--detach") && /already (checked out|used by worktree)/i.test(result.error)) {
      args = ["switch", "--detach", plan.checkoutCommit];
      note = `${plan.source} is checked out in another worktree, so this one has its commit without the branch`;
      result = runGit(plan.folder, args);
    }
    if (!result.ok) {
      const now = currentHead(plan.folder);
      if (now && (now.name !== previousHead?.name || now.isBranch !== previousHead?.isBranch)) {
        notes.push(hookNote(plan.name, result.error));
        result = { ...result, ok: true };
      }
    }
    if (!result.ok) {
      const problems = switchBack({ mode: "in-place", repos: done } as Compare);
      throw new CompareError([
        `Could not switch ${plan.name} to ${plan.source}: ${result.error}`,
        ...(done.length > 0 ? [`Switched ${done.map((repo) => repo.name).join(", ")} back.`] : []),
        ...problems,
        `If untracked files are in the way, put them aside with: git -C ${quoteName(plan.folder)} stash push --include-untracked`,
        `Or review in a separate copy with --worktree.`,
      ].join("\n"));
    }
    if (note) notes.push(`${plan.name}: ${note}.`);
    // A local branch can be ahead of or behind origin's; the review shows what is checked out.
    const checkedOut = gitText(plan.folder, ["rev-parse", "HEAD"]) ?? plan.checkoutCommit;
    if (checkedOut === plan.checkoutCommit) {
      done.push({ ...plan, previousHead });
    } else {
      const files = listChangedFiles(plan.repo, plan.baseCommit, checkedOut);
      done.push({ ...plan, sourceCommit: checkedOut, checkoutCommit: checkedOut, files, previousHead });
    }
  }
  return done;
}

function makeWorktrees(start: Omit<Compare, "root" | "repos">, root: string, planned: PlannedRepo[], notes: string[]): { reviewRoot: string; repos: ReviewedRepo[] } {
  const compareFolder = getCompareFolder(start.id);
  makePrivateFolder(compareFolder);
  // The folder name shows in Cursor's title bar, so it is the repository's or metarepo's name.
  const reviewRoot = path.join(compareFolder, path.basename(root));
  const folderOf = (plan: PlannedRepo) => (plan.repo === root ? reviewRoot : path.join(reviewRoot, ...plan.name.split("/")));
  // Saved first with every copy it will make, marked and as ended so no window shows it: a run
  // stopped midway leaves a record that lets the clean-up remove each copy with git.
  markSwitching(compareFolder);
  saveCompare({ ...start, root: reviewRoot, repos: planned.map((plan) => ({ ...plan, folder: folderOf(plan) })), ended: true });
  const repos: ReviewedRepo[] = [];
  try {
    for (const plan of planned) {
      const folder = folderOf(plan);
      const result = runGit(plan.repo, ["worktree", "add", "--detach", "--quiet", folder, plan.checkoutCommit]);
      if (!result.ok) {
        if (gitText(folder, ["rev-parse", "HEAD"]) !== plan.checkoutCommit || !isInside(gitText(folder, ["rev-parse", "--show-toplevel"]) ?? "", folder)) {
          throw new CompareError(`Could not make a copy of ${plan.name}: ${result.error}`);
        }
        notes.push(hookNote(plan.name, result.error));
      }
      repos.push({ ...plan, folder });
    }
  } catch (error) {
    // Every planned copy, also the one that failed halfway.
    removeCompare(compareFolder, { mode: "worktree", repos: planned.map((plan) => ({ ...plan, folder: folderOf(plan) })) } as unknown as Compare);
    throw error;
  }
  return { reviewRoot, repos };
}

/**
 * Remove what is left of reviews nobody has open any more: copies of worktree reviews, and
 * reviews that were ended. A worktree review with changes of the user's is kept. In-place reviews
 * stay until they are ended, since they still have to switch the branches back.
 * With `tellAll` ("agent-diff cleanup") it also says what it deleted and every review it kept.
 */
export function removeLeftoverReviews(tellAll = false): string[] {
  const openFolders = listWindows().flatMap((window) => window.folders);
  const lines: string[] = [];
  const kept = (line: string) => {
    if (tellAll) lines.push(line);
  };
  for (const { folder, compare } of listCompares()) {
    if (compare?.ended && isOpenInPlace(folder, compare)) {
      lines.push(`The review of ${compare.source} was stopped while it switched branches. Switch them back with: agent-diff compare --end`);
      continue;
    }
    // Another run may be making these copies right now.
    if (compare?.ended && compare.mode === "worktree" && isSwitching(folder) && Date.now() - compare.createdAt < MAKING_TIMEOUT_MS) {
      kept(`Kept the review of ${compare.source}: its copies are being made.`);
      continue;
    }
    if (compare && !compare.ended) {
      if (compare.mode === "in-place") {
        kept(`Kept the review of ${compare.source} in ${compare.root}: it switched your checkout, so only "agent-diff compare --end" ends it.`);
        continue;
      }
      if (openFolders.some((open) => isInside(compare.root, open))) {
        kept(`Kept the review of ${compare.source}: its window is open (${compare.root}).`);
        continue;
      }
      // No window has shown it yet: Cursor may still be opening it, or the user was told to open it.
      if (!compare.windowFolder && Date.now() - compare.createdAt < NOT_SHOWN_KEPT_MS) {
        kept(`Kept the review of ${compare.source}: it was made less than a day ago and no window has shown it yet (${compare.root}).`);
        continue;
      }
      if (listReviewEdits(compare).length > 0) {
        lines.push(`Kept the old review of ${compare.source}: it has changes of yours (${compare.root}). To delete them, run: agent-diff compare --end --force (this ends every open review, and deletes the changes made in their copies)`);
        continue;
      }
    }
    const problem = removeCompare(folder, compare);
    if (problem) lines.push(`warning: ${problem}`);
    else if (tellAll) lines.push(compare && !compare.ended ? `Deleted the copy of the review of ${compare.source}: ${compare.root}` : `Deleted what was left of an ended review: ${folder}`);
  }
  if (tellAll && lines.length === 0) lines.push("No review copies to clean up.");
  return lines;
}

const isProcessRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Take the lock that lets one run at a time check the repositories and save its review. Waits a
 * few seconds for another run. A lock whose run is gone, or that is old, was left behind and is
 * taken over. Returns the function that gives it back (safe to call twice).
 */
async function takeStartLock(): Promise<() => void> {
  makePrivateFolder(getComparesFolder());
  const file = path.join(getComparesFolder(), START_LOCK_FILE);
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), id: crypto.randomBytes(4).toString("hex") });
  const giveUpAt = Date.now() + START_LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(file, mine, { flag: "wx", mode: 0o600 });
      return () => {
        // Only our own lock: never one another run took over after ours was taken for left behind.
        try {
          if (fs.readFileSync(file, "utf8") === mine) fs.rmSync(file, { force: true });
        } catch {
          // Already gone.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let text = "";
    let age = 0;
    try {
      text = fs.readFileSync(file, "utf8");
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      continue; // Given back meanwhile.
    }
    let owner: { pid?: number } = {};
    try {
      owner = JSON.parse(text);
    } catch {
      // Being written right now, or broken: only its age tells.
    }
    const isLeftBehind = age > START_LOCK_STALE_MS || (typeof owner.pid === "number" && !isProcessRunning(owner.pid));
    if (isLeftBehind) {
      // Remove it only if it is still the same lock, not one a third run just took.
      try {
        if (fs.readFileSync(file, "utf8") === text) fs.rmSync(file, { force: true });
      } catch {
        // Gone already.
      }
      continue;
    }
    if (Date.now() > giveUpAt) {
      throw new CompareError("Another agent-diff compare is starting a review right now. Wait for it to finish, then run this again.");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function startCompare(options: CompareOptions, cursorApp: () => CursorApp): Promise<string[]> {
  const lines = removeLeftoverReviews();
  const notes: string[] = [];
  const { root, repos: found } = findRepositories(process.cwd());
  if (found.length === 0) throw new CompareError(`No git repository in ${root}.`);
  const useCopy = options.worktree && options.worktreeName === undefined;
  if (options.worktreeName !== undefined && found.length > 1) {
    throw new CompareError([
      `--worktree ${options.worktreeName} works in one repository for now, and ${root} has ${found.length}.`,
      "Run it inside one of them, or review them all in place (no --worktree) or in new copies (--worktree without a name).",
    ].join("\n"));
  }
  const planned = planRepos(root, found, options, notes);
  if (planned.length === 0) {
    const missing = notes.length > 0 ? notes : [`No branch or commit named "${options.source}".`];
    throw new CompareError([...missing, `Nothing to review. If the branch is only on the server, run "git fetch" first.`].join("\n"));
  }

  const toMake: PlannedRepo[] = [];
  if (options.worktreeName !== undefined) {
    // Only found here: a run the checks below refuse leaves no new worktree behind.
    for (const plan of planned) {
      const { folder, exists } = findWorktree(plan.repo, options.worktreeName);
      plan.folder = folder;
      if (!exists) toMake.push(plan);
    }
  }

  // Held from the check that the repositories are free until this run's review is saved, so two
  // runs started at once can't both pass it.
  const releaseLock = useCopy ? () => {} : await takeStartLock();
  const id = crypto.randomBytes(4).toString("hex");
  let compare: Compare;
  try {
    if (!useCopy) {
      const busy = listCompares().filter(({ folder, compare }) => isOpenInPlace(folder, compare)).map(({ compare }) => compare!)
        .find((compare) => compare.repos.some((repo) => planned.some((plan) => toComparablePath(plan.folder) === toComparablePath(repo.folder))));
      if (busy) {
        throw new CompareError(`${busy.repos.map((repo) => repo.name).join(", ")} is already in the review of ${busy.source}. End it first (agent-diff compare --end), or add --worktree.`);
      }
      // One review per window: another review of this same folder (other repositories of a
      // metarepo) would have nowhere to show.
      const reviewRoot = options.worktreeName !== undefined ? planned[0]?.folder : root;
      const sameFolder = reviewRoot && listCompares().filter(({ folder, compare }) => isOpenInPlace(folder, compare)).map(({ compare }) => compare!)
        .find((compare) => toComparablePath(compare.root) === toComparablePath(reviewRoot));
      if (sameFolder) {
        throw new CompareError(`${reviewRoot} already shows the review of ${sameFolder.source}. End it first (agent-diff compare --end), or add --worktree.`);
      }
    }
    for (const plan of toMake) makeWorktree(plan.repo, options.worktreeName!, plan.folder, notes);

    if (useCopy) {
      const start = { id, mode: "worktree" as const, source: options.source, destination: options.destination, viewed: [], createdAt: Date.now() };
      const { reviewRoot, repos } = makeWorktrees(start, root, planned, notes);
      compare = { ...start, root: reviewRoot, repos };
      saveCompare(compare);
      fs.rmSync(path.join(getCompareFolder(id), SWITCHING_FILE), { force: true });
    } else {
      // In a named worktree, the review's folder is that worktree (one repository only).
      const reviewRoot = options.worktreeName !== undefined ? planned[0].folder : root;
      const start = { id, mode: "in-place" as const, root: reviewRoot, source: options.source, destination: options.destination, viewed: [], createdAt: Date.now() };
      // Saved before switching, so "--end" can switch back whatever got done (see SWITCHING_FILE).
      const compareFolder = getCompareFolder(id);
      makePrivateFolder(compareFolder);
      markSwitching(compareFolder);
      const pending: Compare = {
        ...start,
        repos: planned.map((plan) => ({ ...plan, previousHead: gitText(plan.folder, ["rev-parse", "HEAD"]) !== plan.checkoutCommit ? currentHead(plan.folder) : undefined })),
        ended: true,
      };
      saveCompare(pending);
      releaseLock();
      let repos: ReviewedRepo[];
      try {
        repos = switchInPlace(planned, options, notes);
      } catch (error) {
        // switchInPlace switched back what it did. If anything is still off, keep the review for "--end".
        if (switchBack(pending).length === 0) removeCompare(compareFolder, pending);
        throw error;
      }
      compare = { ...start, repos };
      // The mark stays until the repositories are switched back.
      saveCompare(compare);
    }
  } finally {
    releaseLock();
  }

  const total = compare.repos.reduce((sum, repo) => sum + repo.files.length, 0);
  const where = compare.mode === "worktree" ? " in a separate copy" : options.worktreeName !== undefined ? ` in the worktree ${compare.root}` : "";
  lines.push(`Review of ${options.source}${where}: ${plural(total, "file")} in ${compare.repos.length} ${compare.repos.length === 1 ? "repository" : "repositories"}.`);
  for (const repo of compare.repos) {
    const counts = (["changed", "added", "deleted", "renamed"] as const)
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
    if (repo.comparison !== "merged") {
      lines.push(`  warning: merging ${repo.sourceLabel} into ${repo.destinationLabel} in ${repo.name} would conflict in ${repo.conflicts.join(", ")}.`);
      continue;
    }
    // A file deleted on one side or a binary file can't hold markers: git keeps the destination's
    // version, so the file is the same as the destination's and is not in the review.
    const shown = repo.conflicts.filter((file) => repo.files.some((changed) => changed.path === file));
    const hidden = repo.conflicts.filter((file) => !shown.includes(file));
    if (shown.length > 0) lines.push(`  ${repo.name}: the merge conflicts in ${shown.join(", ")}. Those files show git's conflict markers.`);
    if (hidden.length > 0) {
      const what = shown.length > 0 ? `${hidden.join(", ")} also conflict` : `the merge conflicts in ${hidden.join(", ")}`;
      lines.push(`  ${repo.name}: ${what}, but they can't hold conflict markers: the merge keeps ${repo.destinationLabel}'s version, so they don't show in the review.`);
    }
  }
  lines.push(await showReview(compare, root, cursorApp));
  lines.push('End the review with "Agent Diff: End Review" in Cursor, or: agent-diff compare --end');
  return lines;
}

/**
 * Show the review in the Cursor window that has its folder open. When none has (a copy, a named
 * worktree, or a closed window), ask any open window to open the folder in a new one: the
 * extension there finds the review and shows it.
 */
async function showReview(compare: Compare, root: string, cursorApp: () => CursorApp): Promise<string> {
  const windows = listWindows();
  const problems: string[] = [];
  if (compare.mode === "in-place") {
    const showing = findReviewWindow(compare, windows);
    if (showing) {
      try {
        await callWindow(showing, "startReview", { path: getCompareFolder(compare.id) });
        return `It shows in the Cursor window that has ${showing.folders.join(", ")} open.`;
      } catch (error) {
        problems.push(`the Cursor window said: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
  const opener = findWindowForFile(root, windows) ?? windows.find((candidate) => candidate.folders.length > 0) ?? windows[0];
  if (opener) {
    try {
      await callWindow(opener, "openFolder", { path: compare.root });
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

/**
 * The window that shows an in-place review: the one with exactly the folder it was first shown
 * in open, else the one whose open folder holds the review's folder most closely.
 */
function findReviewWindow(compare: Compare, windows: WindowInfo[]): WindowInfo | undefined {
  // A workspace window can list the same folder: the window key tells them apart.
  const byKey = compare.windowKey ? windows.find((window) => window.windowKey === compare.windowKey) : undefined;
  if (byKey) return byKey;
  const windowFolder = compare.windowFolder;
  const exact = windowFolder
    ? windows.find((window) => window.folders.some((folder) => toComparablePath(folder) === toComparablePath(windowFolder)))
    : undefined;
  return exact ?? findWindowForFile(compare.root, windows);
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
        ? `Kept ${name}: ${edits.join(", ")} ${edits.length === 1 ? "has" : "have"} changes that are not committed. Commit or stash them, or add --force to switch back anyway (git keeps the changes when it can).`
        : `Kept ${name}: you changed ${edits.join(", ")} in it. Add --force to delete those changes too.`);
      continue;
    }
    const keptUnsaved = (unsaved: string[]) => `Kept ${name}: ${unsaved.join(", ")} ${unsaved.length === 1 ? "has" : "have"} typing that is not saved in Cursor. Save it, or add --force to throw it away.`;
    if (compare.mode === "in-place") {
      // The window stops showing the review first, so switching branches doesn't look like edits.
      // No answer (the window closed, or is slow) doesn't keep the review: it must stay endable.
      const window = findReviewWindow(compare, listWindows());
      const answer = window ? await callWindow<EndAnswer>(window, "endReview", { path: folder, force }).catch(() => undefined) : undefined;
      if (answer?.ended === false) {
        lines.push(keptUnsaved(answer.unsaved ?? []));
        continue;
      }
      // Marked first: a run stopped before every repository is back leaves a review "--end" can still finish.
      markSwitching(folder);
      saveCompare({ ...(readCompare(folder) ?? compare), ended: true });
      const problems = switchBack(compare);
      const isBack = (repo: ReviewedRepo) => {
        const now = currentHead(repo.folder);
        return !repo.previousHead || !fs.existsSync(repo.folder) || (now?.isBranch === repo.previousHead.isBranch && now.name === repo.previousHead.name);
      };
      // A retry can only help when what the repository was on still exists (a branch deleted
      // during the review, or one with no commits yet, never comes back), and not with --force.
      const canRetry = (repo: ReviewedRepo) => !force && runGit(repo.folder, ["rev-parse", "--verify", "--quiet",
        repo.previousHead!.isBranch ? `refs/heads/${repo.previousHead!.name}` : `${repo.previousHead!.name}^{commit}`]).ok;
      const notBack = problems.length > 0 ? compare.repos.filter((repo) => !isBack(repo)) : [];
      if (!notBack.some(canRetry)) {
        for (const problem of problems) lines.push(`warning: ${problem}`);
        for (const repo of notBack) {
          const now = currentHead(repo.folder);
          const why = force ? "" : ` (${repo.previousHead!.name} no longer exists)`;
          lines.push(`warning: ${repo.name} is left on ${now?.name ?? "the review's commit"}${why}. Switch it yourself to where you want it.`);
        }
      } else {
        // Keep the review, so "--end" can switch back once the user has cleared the way. The
        // repositories that did switch back have nothing left to do.
        const repos = compare.repos.map((repo) => (isBack(repo) ? { ...repo, previousHead: undefined } : repo));
        const kept: Compare = { ...(readCompare(folder) ?? compare), repos, ended: false };
        saveCompare(kept);
        lines.push(`Kept ${name}: some repositories could not switch back.`);
        // The window stopped showing it above: show it there again, so End Review is back.
        if (window) {
          const shown = await callWindow(window, "startReview", { path: folder }).then(() => undefined, (error) => error instanceof Error ? error.message : String(error));
          if (shown !== undefined) lines.push(`  The Cursor window could not show it again (${shown}). Reload that window to see it.`);
        }
        for (const problem of problems) lines.push(`  ${problem}`);
        lines.push("Commit or stash what is in the way (git stash push --include-untracked), then run again: agent-diff compare --end");
        lines.push("Or end it and leave them where they are: agent-diff compare --end --force (this ends every open review, without asking)");
        continue;
      }
    } else {
      const { problem: closeProblem, unsaved } = await closeReviewWindow(compare, force);
      if (unsaved) {
        lines.push(keptUnsaved(unsaved));
        continue;
      }
      if (closeProblem) {
        // A window that closed has marked it ended itself, and its helper may be deleting the
        // folder by now: only a review the window didn't take is marked here.
        try {
          saveCompare({ ...(readCompare(folder) ?? compare), ended: true });
        } catch {
          // The folder is gone already.
        }
        lines.push(`warning: ${closeProblem} Its copy is deleted by "agent-diff cleanup", or the next compare.`);
        continue;
      }
    }
    const problem = removeCompare(folder, compare);
    lines.push(problem ? `warning: ${problem}` : `Ended ${name}.`);
  }
  return lines;
}

/** What a window answers to "endReview" and "closeWindow". An older window leaves these out, which means it went ahead. */
interface EndAnswer {
  ended?: boolean;
  closed?: boolean;
  /** The files with unsaved typing, when it did not go ahead because of them. */
  unsaved?: string[];
}

/**
 * Close the window of a review in a copy. `unsaved` is set when the window stayed open because
 * of typing that is not saved (only without `force`), `problem` when it could not be closed.
 */
async function closeReviewWindow(compare: Compare, force: boolean): Promise<{ problem?: string; unsaved?: string[] }> {
  const isOpen = () => listWindows().find((window) => window.folders.some((folder) => toComparablePath(folder) === toComparablePath(compare.root)));
  const window = isOpen();
  if (!window) return {};
  try {
    const answer = await callWindow<EndAnswer | undefined>(window, "closeWindow", { force });
    if (answer?.closed === false) return { unsaved: answer.unsaved ?? [] };
  } catch (error) {
    return { problem: `could not close the review window (${error instanceof Error ? error.message : error}).` };
  }
  const giveUpAt = Date.now() + CLOSE_TIMEOUT_MS;
  while (Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    // The window removes its folder from the windows list as it closes.
    if (!isOpen()) {
      // Give Cursor a moment to let go of the files.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {};
    }
  }
  return { problem: "the review window did not close." };
}

export function describeReviews(): string[] {
  const openFolders = listWindows().flatMap((window) => window.folders);
  return listCompares().map(({ folder, compare }) => {
    if (!compare) return `  (from an older version, delete with agent-diff compare --end) ${folder}`;
    const how = compare.mode === "in-place" ? "in place" : "separate copy";
    const state = compare.ended ? (isOpenInPlace(folder, compare) ? ", stopped while switching branches" : isSwitching(folder) ? ", making its copies" : ", ended") : "";
    const line = `  ${compare.source} (${how}${state}): ${compare.repos.map((repo) => repo.name).join(", ")} in ${compare.root}`;
    if (compare.ended) return line;
    const isWindowOpen = openFolders.some((open) => isInside(compare.root, open));
    const edits = listReviewEdits(compare);
    const changes = edits.length === 0 ? "" : compare.mode === "in-place"
      ? `, ${plural(edits.length, "file")} not committed`
      : `, you changed ${plural(edits.length, "file")} in it`;
    const hint = compare.mode === "worktree" && !isWindowOpen
      ? edits.length === 0 ? " (delete it with: agent-diff cleanup)" : " (open it, or delete it and your changes with: agent-diff compare --end --force)"
      : "";
    return `${line}\n    ${isWindowOpen ? "window open" : "no window open"}${changes}${hint}`;
  });
}
