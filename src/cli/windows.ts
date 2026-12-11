// Finds open Cursor windows (each one keeps a folder with a window.json) and sends them requests
// as files. See the folder layout in common.ts.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  HEARTBEAT_LIMIT_MS,
  RequestType,
  WINDOW_PROTOCOL,
  WindowInfo,
  WindowRequest,
  WindowResponse,
  getRequestsFolder,
  getResponsesFolder,
  getWindowFile,
  getWindowsFolder,
  isSafeId,
  toComparablePath,
  writeJsonFile,
} from "../shared/common";

/** Hooks run on every edit, so a window that doesn't answer must fail fast, not hang. */
const ANSWER_TIMEOUT_MS = 20_000;
/** How often to look for the answer, besides watching the folder. */
const POLL_EVERY_MS = 25;

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Windows that answer requests, newest first. Folders left behind by closed windows are removed. */
export function listWindows(): WindowInfo[] {
  if (!fs.existsSync(getWindowsFolder())) return [];
  const windows: WindowInfo[] = [];
  for (const entry of fs.readdirSync(getWindowsFolder(), { withFileTypes: true })) {
    const entryPath = path.join(getWindowsFolder(), entry.name);
    if (entry.isFile()) {
      // Older versions wrote "<pid>-<port>.json" files. This version can't talk to them.
      const oldPid = Number(/^(\d+)-\d+\.json$/.exec(entry.name)?.[1]);
      if (oldPid && !isProcessRunning(oldPid)) fs.rmSync(entryPath, { force: true });
      continue;
    }
    if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
    let info: WindowInfo;
    try {
      info = JSON.parse(fs.readFileSync(getWindowFile(entry.name), "utf8"));
    } catch {
      continue; // The window is starting and has not written window.json yet.
    }
    if (info.protocol !== WINDOW_PROTOCOL || info.windowId !== entry.name) continue;
    if (!isProcessRunning(info.pid)) {
      fs.rmSync(entryPath, { recursive: true, force: true });
      continue;
    }
    // Still running but not rewriting window.json: the extension host is stuck or closing.
    if (Date.now() - info.heartbeatAt > HEARTBEAT_LIMIT_MS) continue;
    windows.push(info);
  }
  return windows.sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * The path with drive letters made by subst, links and junctions followed to where the file
 * really is. A path that doesn't exist (a deleted file) gets its nearest existing folder's real
 * path, with the rest added back.
 */
export function toRealPath(filePath: string): string {
  const fullPath = path.resolve(filePath);
  const missingParts: string[] = [];
  let current = fullPath;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missingParts);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return fullPath;
      missingParts.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isPathInside(file: string, folder: string): boolean {
  return file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
}

interface WindowMatch {
  window: WindowInfo;
  /** The window's open folder that holds the file, as the window names it. */
  folder: string;
  /** The file's path inside that folder, as the window names it. */
  pathInWindow: string;
}

/**
 * The window whose open folder holds the file. The deepest folder wins. A folder the window
 * opened through a subst drive letter, a link or a junction holds the files under its real
 * path too.
 */
function findWindowMatch(filePath: string, windows: WindowInfo[]): WindowMatch | undefined {
  const file = toComparablePath(filePath);
  let realFile: string | undefined;
  let best: (WindowMatch & { length: number }) | undefined;
  for (const window of windows) {
    for (const folder of window.folders) {
      const comparableFolder = toComparablePath(folder);
      let match: WindowMatch | undefined;
      if (isPathInside(file, comparableFolder)) {
        match = { window, folder, pathInWindow: filePath };
      } else {
        realFile ??= toRealPath(filePath);
        const realFolder = toRealPath(folder);
        if (isPathInside(toComparablePath(realFile), toComparablePath(realFolder))) {
          match = { window, folder, pathInWindow: path.join(folder, path.relative(realFolder, realFile)) };
        }
      }
      if (match && (!best || comparableFolder.length > best.length)) best = { ...match, length: comparableFolder.length };
    }
  }
  return best;
}

/** The window whose open folder holds the file. The deepest folder wins. */
export function findWindowForFile(filePath: string, windows: WindowInfo[]): WindowInfo | undefined {
  return findWindowMatch(filePath, windows)?.window;
}

/**
 * The file's path as the window that holds it names it, so its snapshot, its diff and the
 * window's editor all use one path. The same path when no window holds it.
 */
export function toWindowPath(filePath: string, windows: WindowInfo[]): string {
  return findWindowMatch(filePath, windows)?.pathInWindow ?? filePath;
}

/** `force`, for "endReview" and "closeWindow": go on even when files have unsaved typing, which is thrown away. */
type RequestFields = Pick<WindowRequest, "path" | "original" | "open"> & { force?: boolean };

/** Write a request to the window's folder and wait for its answer. */
export async function callWindow<T>(window: WindowInfo, type: RequestType, fields: RequestFields = {}): Promise<T> {
  const id = crypto.randomUUID();
  const requestFile = path.join(getRequestsFolder(window.windowId), `${id}.json`);
  const responseFile = path.join(getResponsesFolder(window.windowId), `${id}.json`);
  const createdAt = Date.now();
  const request: WindowRequest = { id, type, createdAt, expiresAt: createdAt + ANSWER_TIMEOUT_MS, ...fields };
  try {
    writeJsonFile(requestFile, request);
  } catch (error) {
    // The window removed its folder after listWindows() read it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("The Cursor window closed before it answered.");
    throw error;
  }

  let response: WindowResponse | undefined;
  try {
    response = await waitForResponse(responseFile, getWindowFile(window.windowId));
  } finally {
    // When the window never took it, take it back so nobody runs it later.
    if (!response) fs.rmSync(requestFile, { force: true });
  }
  if (!response.ok) throw new Error(response.error);
  return response.result as T;
}

function waitForResponse(responseFile: string, windowFile: string): Promise<WindowResponse> {
  return new Promise((resolve, reject) => {
    let watcher: fs.FSWatcher | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    let isDone = false;
    const finish = (error: Error | undefined, response?: WindowResponse) => {
      if (isDone) return;
      isDone = true;
      watcher?.close();
      clearInterval(pollTimer);
      clearTimeout(giveUpTimer);
      if (error) reject(error);
      else resolve(response!);
    };
    const check = () => {
      if (isDone) return;
      let text: string;
      try {
        text = fs.readFileSync(responseFile, "utf8");
      } catch {
        // No answer yet. A closed window removes its folder, so stop waiting then.
        if (!fs.existsSync(windowFile)) finish(new Error("The Cursor window closed before it answered."));
        return;
      }
      fs.rmSync(responseFile, { force: true });
      try {
        finish(undefined, JSON.parse(text));
      } catch {
        finish(new Error("The Cursor window sent an answer that is not valid JSON."));
      }
    };
    try {
      watcher = fs.watch(path.dirname(responseFile), check);
      watcher.on("error", () => {}); // The poll below still runs.
    } catch {
      // The folder is gone; the first check reports it.
    }
    pollTimer = setInterval(check, POLL_EVERY_MS);
    giveUpTimer = setTimeout(() => finish(new Error("Cursor window did not answer. Is it still open?")), ANSWER_TIMEOUT_MS);
    check();
  });
}
