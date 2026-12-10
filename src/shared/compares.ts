// Branch reviews ("agent-diff compare"). Each changed file shows as inline diffs. What it is
// compared with depends on what was named (see Comparison):
//   two branches   like a pull request page: the branch against where it split off from the
//                  destination (the merge base)
//   a commit       (an ID, a tag or HEAD) on either side: the two compared directly
//   --merged       the result of merging the source into the destination, against the destination
//
// A review covers one repository, or several when it is started in a folder that holds many
// (a "metarepo"): every repository there that has the branch joins the same review.
//
// Two ways to hold the files:
//   in place   each repository's own checkout switches to the branch. End Review switches it
//              back. The review shows in the Cursor window that has the folder open. With
//              "--worktree <name>" the same happens in one of the repository's own worktrees
//              (made and kept if it doesn't exist), so its set-up (.env, installed packages)
//              is reused; it is never deleted.
//   worktree   each repository gets a git worktree (a separate copy) in the data folder:
//                compares/<id>/<folder name>/            one repository
//                compares/<id>/<folder name>/<repo>/     several repositories
//              It opens in its own Cursor window; End Review closes it and deletes the copies.
// Either way the review's details are in compares/<id>/compare.json.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { getDataFolder, toComparablePath } from "./common";

export const getComparesFolder = () => path.join(getDataFolder(), "compares");
export const getCompareFolder = (id: string) => path.join(getComparesFolder(), id);
const COMPARE_FILE_NAME = "compare.json";

export type ChangeKind = "added" | "changed" | "deleted" | "renamed";
export type ReviewMode = "in-place" | "worktree";
/**
 * merge-base  two branches: the source against where it split off from the destination
 * direct      a commit on either side: the source against the destination itself
 * merged      --merged: a commit holding the merge of the source into the destination, against
 *             the destination. Files that would conflict keep git's conflict markers.
 */
export type Comparison = "merge-base" | "direct" | "merged";

export interface ComparedFile {
  /** Relative to the repository, with "/" between folders, as git writes it. */
  path: string;
  kind: ChangeKind;
  /** A renamed file's path before, read for its diff. */
  oldPath?: string;
}

export interface ReviewedRepo {
  /** How the review names it: its folder relative to the review's folder, or the folder's own name. */
  name: string;
  /** The user's repository. */
  repo: string;
  /** Where the review's files are: the repository itself or a worktree of the user's (in place), or the review's copy. */
  folder: string;
  /** The names used in this repository, e.g. "feature-x" or "origin/feature-x", and "origin/main". */
  source: string;
  destination: string;
  /** How to show them: the name for a branch, the short ID and first message line for a commit. */
  sourceLabel: string;
  destinationLabel: string;
  sourceCommit: string;
  destinationCommit: string;
  comparison: Comparison;
  /** The "before" side of every diff: the merge base, or the destination itself. */
  baseCommit: string;
  /** What the review checks out: the source, or with --merged the merge preview commit. */
  checkoutCommit: string;
  /**
   * In place: what the checkout was on before the review, to switch back to. Missing when the
   * source was already checked out, so nothing was switched.
   */
  previousHead?: { name: string; isBranch: boolean };
  files: ComparedFile[];
  /** Files that conflict when the source is merged into the destination. With --merged they hold git's conflict markers. */
  conflicts: string[];
}

/** "feature -> main", or "feature merged into main" for a merge preview. */
export function describeSides(repo: ReviewedRepo): string {
  return repo.comparison === "merged"
    ? `${repo.sourceLabel} merged into ${repo.destinationLabel}`
    : `${repo.sourceLabel} -> ${repo.destinationLabel}`;
}

/** What the diffs are against, in a few words. */
export function describeComparison(repo: ReviewedRepo): string {
  if (repo.comparison === "merged") return `the result of merging it, compared with ${repo.destinationLabel}`;
  if (repo.comparison === "direct") return `compared directly with ${repo.destinationLabel}`;
  return `compared with where it split off from ${repo.destinationLabel}`;
}

export interface Compare {
  id: string;
  mode: ReviewMode;
  /**
   * The folder the review's Cursor window has open. In place: the repository or metarepo
   * folder. Worktree: the folder in the data folder that holds the copies.
   */
  root: string;
  /** The names as typed. `destination` is missing when each repository's main branch is used. */
  source: string;
  destination?: string;
  repos: ReviewedRepo[];
  /** Files ticked "Viewed" in the review panel, as "<repo name>/<path>". */
  viewed: string[];
  createdAt: number;
  /** Set when the review was ended, so what is left of it is deleted without asking. */
  ended?: boolean;
  /**
   * The open folder of the Cursor window that showed the review first. From then on it shows
   * only in a window with exactly this folder open, not also in one with a parent folder open.
   */
  windowFolder?: string;
  /**
   * The key of that window (see makeWindowKey): only it shows the review, not also a workspace
   * window that lists the same folder. Older reviews have only windowFolder.
   */
  windowKey?: string;
}

export const getCompareFile = (compareFolder: string) => path.join(compareFolder, COMPARE_FILE_NAME);

/**
 * A file in a review's folder that says it is not over even when it is saved as ended. In place
 * it is there from before the first switch until every repository is switched back, so a run
 * stopped midway (Ctrl-C, a closed terminal or window) can still be ended with "--end". In a
 * copy it is there while the copies are being made.
 */
export const SWITCHING_FILE = "switching";
export const isSwitching = (compareFolder: string) => fs.existsSync(path.join(compareFolder, SWITCHING_FILE));
export const markSwitching = (compareFolder: string) => fs.writeFileSync(path.join(compareFolder, SWITCHING_FILE), "");

/** A full commit ID (SHA-1 or SHA-256), never a name or anything git could read as an option. */
const isCommitId = (value: unknown) => typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);

/** The commits a review gives to git. A file edited by hand to hold anything else is not trusted. */
const hasCommitIds = (repo: ReviewedRepo) =>
  [repo.baseCommit, repo.sourceCommit, repo.destinationCommit, repo.checkoutCommit].every(isCommitId)
  && (!repo.previousHead || (typeof repo.previousHead.name === "string" && !repo.previousHead.name.startsWith("-")));

export function readCompare(compareFolder: string): Compare | undefined {
  try {
    const compare = JSON.parse(fs.readFileSync(getCompareFile(compareFolder), "utf8"));
    // Reviews made by older versions have no "repos" list. They can only be deleted, as can one
    // whose commits are not commit IDs.
    if (!Array.isArray(compare.repos) || !compare.repos.every(hasCommitIds)) return undefined;
    // The review is saved back where it was read from, whatever "id" the file says (or lacks).
    compare.id = path.basename(compareFolder);
    return compare;
  } catch {
    return undefined;
  }
}

export function saveCompare(compare: Compare): void {
  const file = getCompareFile(getCompareFolder(compare.id));
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(compare, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Every review folder, with its compare.json when it can be read. */
export function listCompares(): { folder: string; compare?: Compare }[] {
  if (!fs.existsSync(getComparesFolder())) return [];
  return fs.readdirSync(getComparesFolder(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const folder = path.join(getComparesFolder(), entry.name);
      return { folder, compare: readCompare(folder) };
    });
}

/** True when the file or folder is the folder itself or inside it. */
export function isInside(filePath: string, folder: string): boolean {
  const file = toComparablePath(filePath);
  const parent = toComparablePath(folder);
  return file === parent || file.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/**
 * The review a window with these folders shows: the one it showed before (the same window key,
 * or for an older review its window folder is one of them), or one not shown anywhere yet whose
 * folder is one of them, or inside one.
 */
export function findCompareForFolders(folders: string[], windowKey: string | undefined): Compare | undefined {
  const isOpen = (folder: string) => folders.some((open) => toComparablePath(open) === toComparablePath(folder));
  return listCompares()
    .map(({ compare }) => compare)
    .filter((compare): compare is Compare => Boolean(compare) && !compare!.ended)
    .filter((compare) => compare.windowKey ? compare.windowKey === windowKey
      : compare.windowFolder ? isOpen(compare.windowFolder)
      : folders.some((folder) => isInside(compare.root, folder)))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** The repository and the file inside it, for a file of the review. */
export function findReviewFile(compare: Compare, filePath: string): { repo: ReviewedRepo; file: ComparedFile } | undefined {
  for (const repo of compare.repos) {
    if (!isInside(filePath, repo.folder)) continue;
    const relative = path.relative(repo.folder, filePath).split(path.sep).join("/");
    const file = repo.files.find((candidate) => candidate.kind !== "deleted" && (process.platform === "win32"
      ? candidate.path.toLowerCase() === relative.toLowerCase()
      : candidate.path === relative));
    if (file) return { repo, file };
  }
  return undefined;
}

export const fullPathOf = (repo: ReviewedRepo, file: ComparedFile) => path.join(repo.folder, ...file.path.split("/"));
export const viewedKey = (repo: ReviewedRepo, file: ComparedFile) => `${repo.name}/${file.path}`;

export function runGit(folder: string, args: string[]): { ok: boolean; output: Buffer; error: string; status: number | null } {
  const result = spawnSync("git", ["-C", folder, ...args], { maxBuffer: 512 * 1024 * 1024, windowsHide: true });
  if (result.error) return { ok: false, output: Buffer.alloc(0), error: result.error.message, status: null };
  return { ok: result.status === 0, output: result.stdout, error: result.stderr.toString("utf8").trim(), status: result.status };
}

export const gitText = (folder: string, args: string[]): string | undefined => {
  const result = runGit(folder, args);
  return result.ok ? result.output.toString("utf8").trim() : undefined;
};

/** Tracked files with changes that are not committed. These stop git from switching branches. */
export function listUncommitted(folder: string): string[] {
  // A submodule on another commit is left out: switching doesn't mind it, and stash can't put it aside.
  const result = runGit(folder, ["status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=all"]);
  if (!result.ok) return [];
  const entries = result.output.toString("utf8").split("\0");
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    files.push(entry.slice(3));
    // A rename or copy ("R  new", "C  new") is followed by the old name, with no status letters.
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") i++;
  }
  return files;
}

/** What the checkout is on now: a branch, or a commit when no branch is checked out. */
export function currentHead(folder: string): { name: string; isBranch: boolean } | undefined {
  const branch = gitText(folder, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (branch) return { name: branch, isBranch: true };
  const commit = gitText(folder, ["rev-parse", "HEAD"]);
  return commit ? { name: commit, isBranch: false } : undefined;
}

/**
 * Files changed during the review, as "<repo name>/<path>". In place these are the uncommitted
 * changes in each repository the review switched (the others aren't switched back, so their
 * changes are not in the way). In a worktree, everything that differs from the branch.
 * Another repository of the review inside this one (a metarepo that is itself a repository) is
 * not an edit: its copy or its switched branch shows there as a new or changed folder.
 */
export function listReviewEdits(compare: Compare): string[] {
  const edits: string[] = [];
  for (const repo of compare.repos) {
    const isOtherRepo = (file: string) => {
      const full = path.join(repo.folder, ...file.split("/").filter(Boolean));
      return compare.repos.some((other) => other !== repo && isInside(full, other.folder));
    };
    if (!fs.existsSync(repo.folder)) continue;
    if (compare.mode === "in-place" && !repo.previousHead) continue;
    const changed = compare.mode === "in-place"
      ? listUncommitted(repo.folder)
      : [
        ...(gitText(repo.folder, ["diff", "--name-only", "HEAD"]) ?? "").split("\n"),
        ...(gitText(repo.folder, ["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n"),
      ].filter(Boolean);
    edits.push(...changed.filter((file) => !isOtherRepo(file)).map((file) => `${repo.name}/${file}`));
  }
  return edits;
}

/**
 * In place: switch each repository back to what it was on before the review. Returns the
 * problems, one line each; repositories that switched back are not mentioned.
 */
export function switchBack(compare: Compare): string[] {
  if (compare.mode !== "in-place") return [];
  const problems: string[] = [];
  for (const repo of compare.repos) {
    const before = repo.previousHead;
    if (!before || !fs.existsSync(repo.folder)) continue;
    const now = currentHead(repo.folder);
    if (now && now.isBranch === before.isBranch && now.name === before.name) continue;
    const result = runGit(repo.folder, before.isBranch ? ["switch", before.name] : ["switch", "--detach", before.name]);
    // A failing post-checkout hook makes git exit 1 after switching: what counts is where it is now.
    const after = result.ok ? undefined : currentHead(repo.folder);
    const isBack = after && after.isBranch === before.isBranch && after.name === before.name;
    if (!result.ok && !isBack) problems.push(`${repo.name}: could not switch back to ${before.name}: ${result.error.split("\n")[0]}`);
  }
  return problems;
}

/** How deep in a review's folder copies are looked for, and how many folders at most. */
const COPY_SEARCH_DEPTH = 4;
const COPY_SEARCH_LIMIT = 500;

/** The copies (git worktrees) in a review's folder, each with the repository it belongs to. */
function findCopies(compareFolder: string): { repo: string; folder: string }[] {
  const copies: { repo: string; folder: string }[] = [];
  let level = [compareFolder];
  let seen = 0;
  for (let depth = 0; depth <= COPY_SEARCH_DEPTH && level.length > 0 && seen < COPY_SEARCH_LIMIT; depth++) {
    const next: string[] = [];
    for (const folder of level) {
      if (++seen > COPY_SEARCH_LIMIT) break;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      // A copy has a .git file (a repository of the user's has a .git folder).
      if (entries.some((entry) => entry.name === ".git" && entry.isFile())) {
        const commonFolder = gitText(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        if (commonFolder) copies.push({ repo: path.basename(commonFolder) === ".git" ? path.dirname(commonFolder) : commonFolder, folder });
      }
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") next.push(path.join(folder, entry.name));
      }
    }
    level = next;
  }
  return copies;
}

/** Reviews made by version 0.4.0 had one worktree, named in "repo" and "worktree". */
function readOldWorktree(compareFolder: string): { repo: string; folder: string }[] {
  try {
    const old = JSON.parse(fs.readFileSync(getCompareFile(compareFolder), "utf8"));
    return typeof old.repo === "string" && typeof old.worktree === "string" ? [{ repo: old.repo, folder: old.worktree }] : [];
  } catch {
    return [];
  }
}

/**
 * Delete one copy of a worktree review whose other copies stay (End Review of one repository).
 * Returns a problem, or undefined when it went.
 */
export function removeCopy(compareFolder: string, repo: ReviewedRepo): string | undefined {
  // Only a copy inside the review's own folder: never a worktree of the user's.
  if (!isInside(repo.folder, compareFolder) || isInside(compareFolder, repo.folder)) return `${repo.folder} is not a copy of this review`;
  // Git also forgets the worktree this way. When it fails (files in use), the folder is removed below.
  if (fs.existsSync(repo.repo)) runGit(repo.repo, ["worktree", "remove", "--force", repo.folder]);
  try {
    fs.rmSync(repo.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (error) {
    return `could not delete ${repo.folder}: ${error instanceof Error ? error.message : error}`;
  } finally {
    if (fs.existsSync(repo.repo)) runGit(repo.repo, ["worktree", "prune"]);
  }
  return undefined;
}

/**
 * Delete what the review left on disk: in a worktree review the copies, in place only
 * compare.json. Returns a problem, or undefined when all went.
 */
export function removeCompare(compareFolder: string, compare: Compare | undefined): string | undefined {
  // Only copies inside the review's own folder: never a worktree of the user's.
  // With no record (stopped before it was saved, or unreadable), each copy's .git file names its repository.
  const repos = (compare?.mode === "worktree" ? compare.repos : compare ? [] : [...readOldWorktree(compareFolder), ...findCopies(compareFolder)])
    .filter((repo) => typeof repo.folder === "string" && typeof repo.repo === "string" && isInside(repo.folder, compareFolder) && !isInside(compareFolder, repo.folder));
  for (const repo of repos) {
    // Git also forgets the worktree this way. When it fails (files in use), the folder is removed below.
    if (fs.existsSync(repo.repo)) runGit(repo.repo, ["worktree", "remove", "--force", repo.folder]);
  }
  try {
    fs.rmSync(compareFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (error) {
    return `could not delete ${compareFolder}: ${error instanceof Error ? error.message : error}`;
  } finally {
    for (const repo of repos) if (fs.existsSync(repo.repo)) runGit(repo.repo, ["worktree", "prune"]);
  }
  return undefined;
}
