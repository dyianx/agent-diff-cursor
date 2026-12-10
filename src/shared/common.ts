// Things both the CLI and the Cursor extension need to agree on.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Bump when the loader added to Cursor changes, so `install` replaces an older copy. The diff
 * code itself ships in the extension (src/renderer), so changing it needs no bump.
 */
export const PATCH_VERSION = 8;

/** Commands added inside Cursor. The leading "_" hides them from the command palette. */
export const PATCH_COMMANDS = {
  /** Added by the loader in Cursor's workbench file. */
  version: "_agentDiff.version",
  load: "_agentDiff.load",
  /** Added by the renderer code the loader loads. */
  show: "_agentDiff.show",
  clear: "_agentDiff.clear",
  list: "_agentDiff.list",
  health: "_agentDiff.health",
  /** Tells the diff code the active editor's file, so it hides Keep / Undo while that file shows a branch review diff. */
  reviewActive: "_agentDiff.reviewActive",
  /** Removes every branch review diff from the window, or only the given diff IDs. */
  clearReview: "_agentDiff.clearReview",
  /** The text from before of each diff this tool shows, to keep the snapshots up to date. */
  originals: "_agentDiff.originals",
  /** Keep File or Undo File on one agent diff of this tool, by its ID (the Agent Changes panel). */
  keepFile: "_agentDiff.keepFile",
  undoFile: "_agentDiff.undoFile",
  /** Closes the window without Cursor's "Close this window?" question (for End Review). */
  closeWindow: "_agentDiff.closeWindow",
} as const;

/**
 * Registered by the extension. The diff code calls it whenever diffs change (Keep, Undo, a new
 * diff), so the extension saves the snapshots soon instead of at its next check.
 */
export const DIFFS_CHANGED_COMMAND = "agentDiff.diffsChanged";

/** The renderer code's file name. The loader only loads files with this name. */
export const RENDERER_FILE_NAME = "agent-diff-renderer.js";

/** Folder where the tool keeps snapshots, backups and the list of open Cursor windows. */
export function getDataFolder(): string {
  if (process.env.AGENT_DIFF_HOME) return process.env.AGENT_DIFF_HOME;
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "agent-diff");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "agent-diff");
  }
  const stateHome = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state");
  return path.join(stateHome, "agent-diff");
}

export const getWindowsFolder = () => path.join(getDataFolder(), "windows");
export const getSnapshotsFolder = () => path.join(getDataFolder(), "snapshots");
export const getBackupsFolder = () => path.join(getDataFolder(), "backups");
/** What git reported as changed before each shell command, until the command finishes. */
export const getCommandRunsFolder = () => path.join(getDataFolder(), "command-runs");

/** Create a folder only this user can open. Snapshots hold copies of the files an agent edits. */
export function makePrivateFolder(folder: string): void {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Older versions made the data folder with default rights, so fix it here too. Windows ignores
  // these modes; its folder under AppData is already private to the user.
  if (process.platform !== "win32") fs.chmodSync(getDataFolder(), 0o700);
}

/** Turn a path into a form that can be compared. Windows paths ignore case. */
export function toComparablePath(filePath: string): string {
  const fullPath = path.resolve(filePath);
  return process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
}

// The CLI and each Cursor window talk through files in the private data folder:
//   windows/<windowId>/window.json         written by the window, so the CLI can find it
//   windows/<windowId>/requests/<id>.json  written by the CLI
//   windows/<windowId>/responses/<id>.json written by the window
// Only the user's own programs can open the data folder, the same trust the snapshots rely on.

/** Bump when the request files or window.json change shape. */
export const WINDOW_PROTOCOL = 2;
/** How often a window rewrites window.json, and how old it may get before the CLI ignores it. */
export const HEARTBEAT_EVERY_MS = 5_000;
export const HEARTBEAT_LIMIT_MS = 15_000;

export const getWindowFolder = (windowId: string) => path.join(getWindowsFolder(), windowId);
export const getWindowFile = (windowId: string) => path.join(getWindowFolder(windowId), "window.json");
export const getRequestsFolder = (windowId: string) => path.join(getWindowFolder(windowId), "requests");
export const getResponsesFolder = (windowId: string) => path.join(getWindowFolder(windowId), "responses");

/** Request and window IDs end up in file names, so only plain IDs are accepted. */
export const isSafeId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id);

/**
 * Write to `<file>.tmp`, then rename it. A rename in one folder is atomic, so a reader never
 * sees half a file. Readers ignore `*.tmp` files.
 */
export function writeJsonFile(file: string, value: unknown): void {
  const tempFile = `${file}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tempFile, file);
}

/**
 * Tells Cursor windows apart, and stays the same over a reload: the window's workspace file when
 * it has one, else its open folders. Two windows can share a folder (a folder window, and a
 * workspace window that lists it), but Cursor opens one window per folder or workspace file.
 * `workspaceFile` is already comparable (see getWindowKey in saved-diffs.ts).
 */
export function makeWindowKey(workspaceFile: string | undefined, folders: string[]): string {
  return workspaceFile ? `workspace:${workspaceFile}` : `folders:${folders.map(toComparablePath).join("|")}`;
}

/** What each Cursor window writes to its window.json, so the CLI can reach it. */
export interface WindowInfo {
  protocol: typeof WINDOW_PROTOCOL;
  /** Random for each start of the extension. Not the pid: pids get reused. */
  windowId: string;
  /** The extension host's process. */
  pid: number;
  folders: string[];
  /** See makeWindowKey. Missing from older versions. */
  windowKey?: string;
  startedAt: number;
  /** Rewritten every few seconds, so the CLI can tell a stuck or closed window. */
  heartbeatAt: number;
  /** Version of the code added to Cursor, or `null` when Cursor is not patched. */
  patchVersion: number | null;
  /** Why the diff code can't work in this window. Empty when all is well. */
  problems: string[];
}

export type RequestType =
  | "status"
  | "list"
  | "show"
  | "clear"
  /** Open a folder in a new Cursor window (for branch reviews in a separate copy). */
  | "openFolder"
  /** Show the branch review in compares/<id> (path) in this window. */
  | "startReview"
  /** Stop showing that branch review. The CLI switches the branches back itself. */
  | "endReview"
  /** Close this window without asking (when a branch review is ended from the CLI). */
  | "closeWindow";

export interface WindowRequest {
  id: string;
  type: RequestType;
  createdAt: number;
  /** After this the CLI has given up, so the window skips the request. */
  expiresAt: number;
  /** For "show" (required), "clear" (only this file when given), "openFolder", "startReview" and "endReview" (required). */
  path?: string;
  /** For "show": text of the file before the agent edited it. `null` means the file did not exist. */
  original?: string | null;
  /** For "show": open the file in an editor tab without taking focus. */
  open?: boolean;
  /**
   * For "endReview" and "closeWindow": go on even when files have unsaved changes, and throw
   * those changes away. Without it, such files stop the request (see EndReviewResult).
   */
  force?: boolean;
}

/** The answer to "endReview". `ended: false`: nothing changed, because of the unsaved files listed. */
export interface EndReviewResult {
  ended: boolean;
  /** Files with unsaved changes in the review's repositories (absolute paths). */
  unsaved?: string[];
}

/** The answer to "closeWindow". `closed: false`: nothing changed, because of the unsaved files listed. */
export interface CloseWindowResult {
  closed: boolean;
  /** Files with unsaved changes in the window (absolute paths, or a name like "Untitled-1"). */
  unsaved?: string[];
}

export type WindowResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: string };

export interface ShowResult {
  diffId: string | null;
  /** `false` when the file is back to its original text, so nothing is shown. */
  changed: boolean;
  /**
   * For a branch review diff: the file shows an agent diff that waits for Keep or Undo, so the
   * review diff is not shown. The review shows it once the agent diff is done.
   */
  waitsForAgentDiff?: boolean;
}

export interface DiffInfo {
  path: string;
  diffId: string;
  /** `true` for diffs this tool made, `false` for Cursor's own agent diffs. */
  isOurs: boolean;
  /** `true` for diffs of a branch review. */
  isReview?: boolean;
}

/** A diff this tool shows for an agent, with its current text from before. */
export interface DiffOriginal {
  path: string;
  /** Lines joined with "\n". Empty for a branch review diff. */
  original: string;
  /** `true`: a branch review diff, listed only so the file's agent snapshot is not taken for done. */
  isReview?: boolean;
  /** For Keep File and Undo File. */
  diffId?: string;
  /** The agent created the file: its text from before has no lines at all. */
  isNewFile?: boolean;
}

export interface WindowStatus {
  /** Version of the code added to Cursor, or `null` when Cursor is not patched. */
  patchVersion: number | null;
  folders: string[];
  editorVersion: string;
  /** Why the diff code can't work in this window. Empty when all is well. */
  problems: string[];
}
