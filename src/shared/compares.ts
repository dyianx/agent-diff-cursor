// Branch reviews ("agent-diff compare"). Each review lives in its own folder:
//   compares/<id>/compare.json   what is compared, written by the CLI
//   compares/<id>/<repo name>/   a git worktree: the destination branch with the source merged in
// The worktree is opened in its own Cursor window, which shows every changed file as inline
// diffs against the destination branch. Ending the review deletes the folder.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { getDataFolder, toComparablePath } from "./common";

export const getComparesFolder = () => path.join(getDataFolder(), "compares");
const COMPARE_FILE_NAME = "compare.json";

export type ChangeKind = "added" | "changed" | "deleted";

export interface ComparedFile {
  /** Relative to the repository, with "/" between folders, as git writes it. */
  path: string;
  kind: ChangeKind;
}

export interface Compare {
  id: string;
  /** The repository the review was made from. */
  repo: string;
  /** The names as typed, e.g. "feature/login" and "main". */
  source: string;
  destination: string;
  sourceCommit: string;
  destinationCommit: string;
  /** The tree git made by merging the source into the destination. */
  mergedTree: string;
  worktree: string;
  files: ComparedFile[];
  createdAt: number;
  /** Set when the user ended the review, so leftovers are deleted without asking. */
  ended?: boolean;
}

export const getCompareFile = (compareFolder: string) => path.join(compareFolder, COMPARE_FILE_NAME);

export function readCompare(compareFolder: string): Compare | undefined {
  try {
    return JSON.parse(fs.readFileSync(getCompareFile(compareFolder), "utf8"));
  } catch {
    return undefined;
  }
}

export function saveCompare(compare: Compare): void {
  const file = getCompareFile(path.dirname(compare.worktree));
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

/** The review whose worktree is this folder, if it is one. */
export function findCompareForFolder(folder: string): Compare | undefined {
  const compareFolder = path.dirname(path.resolve(folder));
  if (toComparablePath(path.dirname(compareFolder)) !== toComparablePath(getComparesFolder())) return undefined;
  const compare = readCompare(compareFolder);
  return compare && toComparablePath(compare.worktree) === toComparablePath(folder) ? compare : undefined;
}

export function runGit(folder: string, args: string[]): { ok: boolean; output: Buffer; error: string; status: number | null } {
  const result = spawnSync("git", ["-C", folder, ...args], { maxBuffer: 512 * 1024 * 1024, windowsHide: true });
  if (result.error) return { ok: false, output: Buffer.alloc(0), error: result.error.message, status: null };
  return { ok: result.status === 0, output: result.stdout, error: result.stderr.toString("utf8").trim(), status: result.status };
}

/**
 * Files changed in the review window since it opened: the worktree's index holds the merge
 * preview, so git's unstaged and untracked files are the user's own changes.
 */
export function listReviewEdits(compare: Compare): string[] {
  if (!fs.existsSync(compare.worktree)) return [];
  const changed = runGit(compare.worktree, ["diff", "--name-only", "-z"]);
  const added = runGit(compare.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return [changed, added].flatMap((result) => (result.ok ? result.output.toString("utf8").split("\0").filter(Boolean) : []));
}

/** Delete the worktree and the review folder. Returns a problem, or undefined when all went. */
export function removeCompare(compareFolder: string, compare: Compare | undefined): string | undefined {
  if (compare && fs.existsSync(compare.repo)) {
    // Git also forgets the worktree this way. When it fails (files in use), the folder is removed below.
    runGit(compare.repo, ["worktree", "remove", "--force", compare.worktree]);
  }
  try {
    fs.rmSync(compareFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (error) {
    return `could not delete ${compareFolder}: ${error instanceof Error ? error.message : error}`;
  } finally {
    if (compare && fs.existsSync(compare.repo)) runGit(compare.repo, ["worktree", "prune"]);
  }
  return undefined;
}
