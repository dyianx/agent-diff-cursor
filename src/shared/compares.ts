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

export type ChangeKind = "added" | "changed" | "deleted";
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
}

export const getCompareFile = (compareFolder: string) => path.join(compareFolder, COMPARE_FILE_NAME);

export function readCompare(compareFolder: string): Compare | undefined {
  try {
    const compare = JSON.parse(fs.readFileSync(getCompareFile(compareFolder), "utf8"));
    // Reviews made by older versions have no "repos" list. They can only be deleted.
    return Array.isArray(compare.repos) ? compare : undefined;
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

/** The review a window with these folders shows: one whose folder is one of them, or inside one. */
export function findCompareForFolders(folders: string[]): Compare | undefined {
  return listCompares()
    .map(({ compare }) => compare)
    .filter((compare): compare is Compare => Boolean(compare) && !compare!.ended)
    .filter((compare) => folders.some((folder) => isInside(compare.root, folder)))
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
  const result = runGit(folder, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  if (!result.ok) return [];
  return result.output.toString("utf8").split("\0").filter(Boolean).map((line) => line.slice(3));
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
 */
export function listReviewEdits(compare: Compare): string[] {
  const edits: string[] = [];
  for (const repo of compare.repos) {
    if (!fs.existsSync(repo.folder)) continue;
    if (compare.mode === "in-place" && !repo.previousHead) continue;
    const changed = compare.mode === "in-place"
      ? listUncommitted(repo.folder)
      : [
        ...(gitText(repo.folder, ["diff", "--name-only", "HEAD"]) ?? "").split("\n"),
        ...(gitText(repo.folder, ["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n"),
      ].filter(Boolean);
    edits.push(...changed.map((file) => `${repo.name}/${file}`));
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
    if (!result.ok) problems.push(`${repo.name}: could not switch back to ${before.name}: ${result.error.split("\n")[0]}`);
  }
  return problems;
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
 * Delete what the review left on disk: in a worktree review the copies, in place only
 * compare.json. Returns a problem, or undefined when all went.
 */
export function removeCompare(compareFolder: string, compare: Compare | undefined): string | undefined {
  const repos: { repo: string; folder: string }[] = compare?.mode === "worktree" ? compare.repos : compare ? [] : readOldWorktree(compareFolder);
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
