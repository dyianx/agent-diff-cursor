// Runs in each Cursor window. At start it loads the diff code (dist/agent-diff-renderer.js)
// into the window through the small loader the patch adds to Cursor. Code inside Cursor's window
// cannot read files, so this extension then takes the CLI's requests from files in the private
// data folder, passes them to the diff code's commands, and writes the answers back as files.
// See the folder layout in common.ts.
//
// It also brings back the agent diffs a reload or restart lost (saved-diffs.ts), and shows a
// branch review when this window has its folder open (review.ts).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  CloseWindowResult,
  DIFFS_CHANGED_COMMAND,
  DiffInfo,
  EndReviewResult,
  HEARTBEAT_EVERY_MS,
  PATCH_COMMANDS,
  PATCH_VERSION,
  RENDERER_FILE_NAME,
  ShowResult,
  WINDOW_PROTOCOL,
  WindowInfo,
  WindowRequest,
  WindowResponse,
  WindowStatus,
  getRequestsFolder,
  getResponsesFolder,
  getWindowFile,
  getWindowFolder,
  isSafeId,
  makePrivateFolder,
  writeJsonFile,
} from "../shared/common";
import { Compare, findCompareForFolders, getCompareFolder, getComparesFolder, isInside, listCompares, listReviewEdits, readCompare, removeCompare, saveCompare } from "../shared/compares";
import { findCursorApp, installPatch, readPatchState } from "../cli/patcher";
import { listWindows } from "../cli/windows";
import { AgentChanges } from "./agent-changes";
import { registerRowColours } from "./file-rows";
import { Review, closeReviewWindow, findUnsavedInReview, revertDocuments } from "./review";
import { SavedDiffs, getWindowKey } from "./saved-diffs";

/** Safety net for missed file events: fs.watch on Windows can merge or drop them. */
const SCAN_EVERY_MS = 1_000;
/** Answers the CLI never picked up (it gave up first) are removed after this long. */
const OLD_RESPONSE_MS = 60_000;
/** At start, Cursor opens its other windows too: wait for them before saying a review copy has none. */
const LEFT_COPIES_CHECK_AFTER_MS = 20_000;
/** In each review folder, when a window last told about it, so the other windows don't tell again. */
const LEFT_COPY_NOTICE_FILE = "left-notice";
const LEFT_COPY_NOTICE_EVERY_MS = 60 * 60 * 1000;

let stopWindow: (() => void) | undefined;
/** Why the diff code can't work in this window. Empty when all is well. */
let problems: string[] = [];
let log: vscode.OutputChannel;
let savedDiffs: SavedDiffs | undefined;
/** The branch review this window shows, if any. */
let review: Review | undefined;
/** The Agent Changes panel. */
let agentChanges: AgentChanges | undefined;

/** One task at a time: the CLI's requests and the snapshot checks never run halfway through each other. */
let turn: Promise<unknown> = Promise.resolve();
function runInTurn<T>(task: () => Promise<T>): Promise<T> {
  const result = turn.then(task);
  turn = result.catch(() => {});
  return result;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  log = vscode.window.createOutputChannel("Agent Diff");
  context.subscriptions.push(log);

  const patchVersion = await getPatchVersion();
  log.appendLine(patchVersion === null ? "Cursor is not patched. Run: agent-diff install" : `Patch version ${patchVersion}.`);
  if (patchVersion !== PATCH_VERSION) {
    // Every Cursor update replaces the patched file, so this is the usual reason the tool stops working.
    const reason = patchVersion === null
      ? "Cursor is not patched. This happens after every Cursor update."
      : `Cursor has patch version ${patchVersion}, but this extension needs version ${PATCH_VERSION}.`;
    void offerToPatch(reason);
  } else {
    problems = await loadDiffCode(context);
    for (const problem of problems) log.appendLine(`Problem: ${problem}`);
    if (problems.length > 0) {
      void vscode.window.showWarningMessage(`Agent Diff can't show diffs in this Cursor version: ${problems.join("; ")}.`);
    }
  }
  const isDiffCodeReady = patchVersion === PATCH_VERSION && problems.length === 0;

  const window = startTakingRequests(patchVersion, log);
  stopWindow = window.stop;
  context.subscriptions.push({ dispose: stop });
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(window.saveWindowFile));

  savedDiffs = new SavedDiffs(window.windowId, runPatchCommand, runInTurn, log);
  context.subscriptions.push(savedDiffs);
  // The diff code calls this when diffs change.
  context.subscriptions.push(vscode.commands.registerCommand(DIFFS_CHANGED_COMMAND, () => {
    // The diff code already waited for the changes to settle: check now, so a window closed right
    // after Cursor's own Keep doesn't show the kept diff again at its next start.
    savedDiffs?.checkSoon(0);
    review?.diffsChanged();
    agentChanges?.refreshSoon();
  }));
  if (!isDiffCodeReady) return;
  context.subscriptions.push(registerRowColours());
  agentChanges = new AgentChanges(runPatchCommand, log);
  context.subscriptions.push(agentChanges);
  agentChanges.start();
  await savedDiffs.start();
  const compare = findCompareForFolders(getOpenFolders(), getWindowKey());
  if (compare) await showReview(compare, false);
  const leftCopiesTimer = setTimeout(() => void tellAboutLeftCopies().catch((error) => log.appendLine(`Could not look for review copies left behind: ${errorMessage(error)}`)), LEFT_COPIES_CHECK_AFTER_MS);
  context.subscriptions.push({ dispose: () => clearTimeout(leftCopiesTimer) });
}

/**
 * A review in a copy ends only with End Review: closing its window leaves the copy, out of sight.
 * At start, one window says so for each such copy, and offers to open it or end it.
 */
async function tellAboutLeftCopies(): Promise<void> {
  const openFolders = listWindows().flatMap((window) => window.folders);
  for (const { folder, compare } of listCompares()) {
    if (!compare || compare.ended || compare.mode !== "worktree" || !compare.windowFolder) continue;
    if (openFolders.some((open) => isInside(compare.root, open))) continue;
    const noticeFile = path.join(folder, LEFT_COPY_NOTICE_FILE);
    try {
      if (Date.now() - fs.statSync(noticeFile).mtimeMs < LEFT_COPY_NOTICE_EVERY_MS) continue;
    } catch {
      // Never told yet.
    }
    try {
      fs.writeFileSync(noticeFile, "");
    } catch {
      continue; // The review folder went away.
    }
    void offerLeftCopy(folder, compare);
  }
}

async function offerLeftCopy(folder: string, compare: Compare): Promise<void> {
  const answer = await vscode.window.showInformationMessage(
    `Agent Diff: the review of ${compare.source} (${compare.repos.map((repo) => repo.name).join(", ")}) is still open in a copy, but no window shows it. The copy is in ${compare.root}.`,
    "Open It",
    "End Review",
  );
  const latest = readCompare(folder);
  if (!latest || latest.ended) return;
  if (answer === "Open It") {
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(latest.root), { forceNewWindow: true });
    return;
  }
  if (answer !== "End Review") return;
  if (listWindows().some((window) => window.folders.some((open) => isInside(latest.root, open)))) {
    void vscode.window.showInformationMessage(`Agent Diff: the review of ${latest.source} is open in a window now. End it there.`);
    return;
  }
  const edits = listReviewEdits(latest);
  if (edits.length > 0) {
    const sure = await vscode.window.showWarningMessage(
      `You changed ${edits.length} file(s) in the copy: ${edits.slice(0, 5).join(", ")}${edits.length > 5 ? ", ..." : ""}. Ending the review deletes the copy and those changes.`,
      { modal: true },
      "End Review",
    );
    if (sure !== "End Review") return;
  }
  const problem = removeCompare(folder, latest);
  if (problem) {
    log.appendLine(`warning: ${problem}`);
    void vscode.window.showWarningMessage(`Agent Diff: the review of ${latest.source} ended, but ${problem}. "agent-diff cleanup" tries again.`);
  } else {
    void vscode.window.showInformationMessage(`Agent Diff: review of ${latest.source} ended. Its copy is deleted.`);
  }
}

/**
 * Show a branch review in this window. One review at a time per window: when another one shows,
 * this throws at once, before anything starts, so a caller that doesn't wait for the returned
 * promise still hears it.
 */
function showReview(compare: Compare, isNew: boolean): Promise<void> {
  if (review) {
    if (review.compare.id === compare.id) return Promise.resolve();
    throw new Error(`This window already shows the review of ${review.compare.source}. End it first.`);
  }
  rememberWindowFolder(compare);
  const started = new Review(compare, runPatchCommand, log, () => {
    if (review === started) review = undefined;
  }, (kept) => {
    void Promise.resolve().then(() => showReview(kept, false)).catch((error) => void vscode.window.showErrorMessage(`Agent Diff: ${errorMessage(error)}`));
  });
  review = started;
  return started.start(isNew);
}

/**
 * The first window to show a review keeps it: save its key (and folder) in the review, so a
 * window with a parent folder open, or a workspace window that lists the same folder, doesn't
 * show the same review too after a reload.
 */
function rememberWindowFolder(compare: Compare): void {
  if (compare.windowKey) return;
  const windowFolder = compare.windowFolder ?? getOpenFolders()
    .filter((folder) => isInside(compare.root, folder))
    .sort((a, b) => b.length - a.length)[0];
  if (!windowFolder) return;
  const windowKey = getWindowKey();
  compare.windowFolder = windowFolder;
  compare.windowKey = windowKey;
  const latest = readCompare(getCompareFolder(compare.id));
  if (!latest || latest.ended || latest.windowKey) return;
  try {
    saveCompare({ ...latest, windowFolder, windowKey });
  } catch (error) {
    log.appendLine(`Could not save which window shows the review: ${errorMessage(error)}`);
  }
}

/** A review folder the command line named: it must be in the data folder's compares folder. */
function readReviewFromRequest(requestPath: unknown): { folder: string; compare: Compare } {
  if (typeof requestPath !== "string" || !isInside(requestPath, getComparesFolder())) throw new Error("path must be a review folder.");
  const compare = readCompare(requestPath);
  if (!compare) throw new Error("No review in that folder.");
  return { folder: requestPath, compare };
}

/**
 * Cursor updates replace the patched file. Offer to patch it again from here, then to quit
 * Cursor. (A window reload would load the patch too, but Cursor checks its files against the
 * checksums it read at start, and would call itself corrupt until the next restart.)
 */
async function offerToPatch(reason: string): Promise<void> {
  const answer = await vscode.window.showWarningMessage(`Agent Diff: ${reason}`, "Re-apply Patch");
  if (answer !== "Re-apply Patch") return;
  try {
    const app = findCursorApp(vscode.env.appRoot);
    // Another window may have patched it already.
    const lines = readPatchState(app).patchVersion === PATCH_VERSION ? [] : installPatch(app);
    for (const line of lines) log.appendLine(line);
  } catch (error) {
    void vscode.window.showErrorMessage(`Agent Diff could not patch Cursor: ${errorMessage(error)} Close Cursor and run: agent-diff install`);
    return;
  }
  const quit = await vscode.window.showInformationMessage(
    "Agent Diff: Cursor is patched. Quit Cursor and start it again to load it.",
    "Quit Cursor",
  );
  if (quit === "Quit Cursor") await vscode.commands.executeCommand("workbench.action.quit");
}

export function deactivate(): void {
  stop();
}

function stop(): void {
  stopWindow?.();
  stopWindow = undefined;
}

/** Make this window's folder, then answer requests until `stop` is called. */
function startTakingRequests(patchVersion: number | null, log: vscode.OutputChannel): { stop: () => void; saveWindowFile: () => void; windowId: string } {
  const windowId = crypto.randomUUID();
  const requestsFolder = getRequestsFolder(windowId);
  const responsesFolder = getResponsesFolder(windowId);
  makePrivateFolder(requestsFolder);
  makePrivateFolder(responsesFolder);

  const startedAt = Date.now();
  let isStopped = false;
  const saveWindowFile = () => {
    if (isStopped) return;
    const info: WindowInfo = {
      protocol: WINDOW_PROTOCOL,
      windowId,
      pid: process.pid,
      folders: getOpenFolders(),
      windowKey: getWindowKey(),
      startedAt,
      heartbeatAt: Date.now(),
      patchVersion,
      problems,
    };
    try {
      writeJsonFile(getWindowFile(windowId), info);
    } catch (error) {
      log.appendLine(`Could not write window.json: ${errorMessage(error)}`);
    }
  };

  // One request at a time, oldest first: two "show" calls for one file must run in order.
  let isWorking = false;
  let shouldLookAgain = false;
  const takeRequests = async () => {
    if (isWorking) {
      shouldLookAgain = true;
      return;
    }
    isWorking = true;
    try {
      do {
        shouldLookAgain = false;
        for (const request of readWaitingRequests(requestsFolder, log)) {
          await answerRequest(request, responsesFolder, log);
        }
      } while (shouldLookAgain);
    } finally {
      isWorking = false;
    }
  };
  const lookForRequests = () => void takeRequests().catch((error) => log.appendLine(`Request failed: ${errorMessage(error)}`));

  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(requestsFolder, lookForRequests);
    watcher.on("error", (error) => log.appendLine(`Stopped watching for requests: ${errorMessage(error)}. Checking every second instead.`));
  } catch (error) {
    log.appendLine(`Could not watch for requests: ${errorMessage(error)}. Checking every second instead.`);
  }
  const scanTimer = setInterval(() => {
    lookForRequests();
    removeOldResponses(responsesFolder);
  }, SCAN_EVERY_MS);
  const heartbeatTimer = setInterval(saveWindowFile, HEARTBEAT_EVERY_MS);

  // window.json goes last: the CLI only writes requests once it is there.
  saveWindowFile();
  log.appendLine(`Taking requests in ${getWindowFolder(windowId)}`);

  const stop = () => {
    isStopped = true;
    watcher?.close();
    clearInterval(scanTimer);
    clearInterval(heartbeatTimer);
    fs.rmSync(getWindowFolder(windowId), { recursive: true, force: true });
  };
  return { stop, saveWindowFile, windowId };
}

interface WaitingRequest {
  file: string;
  request: WindowRequest;
}

function readWaitingRequests(requestsFolder: string, log: vscode.OutputChannel): WaitingRequest[] {
  let names: string[];
  try {
    names = fs.readdirSync(requestsFolder);
  } catch {
    return [];
  }
  const waiting: WaitingRequest[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue; // Skips *.tmp files still being written.
    const file = path.join(requestsFolder, name);
    try {
      const request = JSON.parse(fs.readFileSync(file, "utf8")) as WindowRequest;
      // The ID names the answer file, so it must be the request file's own name.
      if (!isSafeId(request.id) || name !== `${request.id}.json`) throw new Error("bad request ID");
      waiting.push({ file, request });
    } catch (error) {
      // Files are renamed into place whole, so this file is broken, not half written.
      log.appendLine(`Removed an unreadable request ${name}: ${errorMessage(error)}`);
      fs.rmSync(file, { force: true });
    }
  }
  return waiting.sort((a, b) => a.request.createdAt - b.request.createdAt);
}

async function answerRequest({ file, request }: WaitingRequest, responsesFolder: string, log: vscode.OutputChannel): Promise<void> {
  // Remove the request first, so a crash while handling it can't make it run twice.
  try {
    fs.rmSync(file);
  } catch {
    return; // Already taken, or removed by the CLI when it gave up.
  }
  // The CLI has already given up on it.
  if (Date.now() > request.expiresAt) return;

  let response: WindowResponse;
  try {
    response = { id: request.id, ok: true, result: await runInTurn(() => handleRequest(request)) };
  } catch (error) {
    const message = errorMessage(error);
    log.appendLine(`${request.type} failed: ${message}`);
    response = { id: request.id, ok: false, error: message };
  }
  if (Date.now() > request.expiresAt) return;
  writeJsonFile(path.join(responsesFolder, `${request.id}.json`), response);
}

function removeOldResponses(responsesFolder: string): void {
  try {
    for (const name of fs.readdirSync(responsesFolder)) {
      const file = path.join(responsesFolder, name);
      if (Date.now() - fs.statSync(file).mtimeMs > OLD_RESPONSE_MS) fs.rmSync(file, { force: true });
    }
  } catch {
    // The folder is being removed, or another scan got there first.
  }
}

function getOpenFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
}

/**
 * Load the diff code into Cursor's window, then check that the Cursor services it uses exist.
 * Returns the problems found. Safe to run again in the same window: the diff code replaces
 * what an earlier load added.
 */
async function loadDiffCode(context: vscode.ExtensionContext): Promise<string[]> {
  const file = vscode.Uri.joinPath(context.extensionUri, "dist", RENDERER_FILE_NAME);
  let contentHash: string;
  try {
    contentHash = crypto.createHash("sha256").update(fs.readFileSync(file.fsPath)).digest("hex").slice(0, 12);
  } catch (error) {
    return [`missing ${file.fsPath}: ${errorMessage(error)}`];
  }
  // The same URL form Cursor uses for its own files. The hash makes a changed file a new URL,
  // so the window doesn't reuse the old copy it already imported.
  const url = `${file.with({ scheme: "vscode-file", authority: "vscode-app" }).toString()}?v=${contentHash}`;
  try {
    await vscode.commands.executeCommand(PATCH_COMMANDS.load, url);
  } catch (error) {
    return [`could not load the diff code into Cursor: ${errorMessage(error)}`];
  }
  try {
    const found = await vscode.commands.executeCommand<unknown>(PATCH_COMMANDS.health);
    return Array.isArray(found) ? found.map(String) : ["the health check gave no answer"];
  } catch (error) {
    return [`the health check failed: ${errorMessage(error)}`];
  }
}

async function getPatchVersion(): Promise<number | null> {
  try {
    const version = await vscode.commands.executeCommand<number>(PATCH_COMMANDS.version);
    return typeof version === "number" ? version : null;
  } catch {
    return null;
  }
}

/** Call a patched command, with a clear message when the patch is missing. */
async function runPatchCommand<T>(command: string, ...args: unknown[]): Promise<T> {
  const patchVersion = await getPatchVersion();
  if (patchVersion === null) {
    throw new Error("Cursor is not patched, or was updated since. Run: agent-diff install, then restart Cursor.");
  }
  if (patchVersion !== PATCH_VERSION) {
    throw new Error(`Cursor has patch version ${patchVersion}, but this extension needs version ${PATCH_VERSION}. Close Cursor and run: agent-diff install`);
  }
  if (problems.length > 0) throw new Error(`agent-diff can't show diffs in this Cursor version: ${problems.join("; ")}.`);
  return vscode.commands.executeCommand<T>(command, ...args);
}

async function handleRequest(request: WindowRequest): Promise<unknown> {
  switch (request.type) {
    case "status": {
      const status: WindowStatus = { patchVersion: await getPatchVersion(), folders: getOpenFolders(), editorVersion: vscode.version, problems };
      return status;
    }
    case "list":
      return runPatchCommand<DiffInfo[]>(PATCH_COMMANDS.list);
    case "show": {
      if (typeof request.path !== "string" || !path.isAbsolute(request.path)) throw new Error("path must be an absolute path.");
      if (request.original !== null && typeof request.original !== "string") throw new Error("original must be text or null.");
      const uri = vscode.Uri.file(request.path);
      const result = await runPatchCommand<ShowResult>(PATCH_COMMANDS.show, uri, request.original);
      if (result.changed) {
        savedDiffs?.markShown(request.path);
        // Cursor shows one diff per file, so this agent diff replaced the review's, if any.
        review?.agentDiffShown(request.path);
        agentChanges?.refreshSoon();
      }
      if (request.open && result.changed) {
        await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true });
      }
      return result;
    }
    case "openFolder": {
      // Only the folder of an open branch review: the CLI uses this to open a review next to this window.
      const isReviewFolder = typeof request.path === "string" && listCompares().some(({ compare }) =>
        compare && !compare.ended && isInside(request.path!, compare.root) && isInside(compare.root, request.path!));
      if (!isReviewFolder) throw new Error("Only branch review folders can be opened this way.");
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(request.path!), { forceNewWindow: true });
      return { opened: true };
    }
    case "startReview": {
      const { compare } = readReviewFromRequest(request.path);
      if (compare.ended || !getOpenFolders().some((folder) => isInside(compare.root, folder))) throw new Error("This window doesn't have that review's folder open.");
      // Throws here when another review shows. Not awaited after that: opening the first file
      // can take a while, and the CLI is waiting.
      const starting = showReview(compare, true);
      void starting.catch((error) => void vscode.window.showErrorMessage(`Agent Diff: ${errorMessage(error)}`));
      return { started: true };
    }
    case "endReview": {
      const { compare } = readReviewFromRequest(request.path);
      // The CLI switches the branches back next, under any unsaved changes.
      const unsaved = findUnsavedInReview(compare);
      if (unsaved.length > 0 && !request.force) {
        const kept: EndReviewResult = { ended: false, unsaved: unsaved.map((document) => document.fileName) };
        return kept;
      }
      if (review && review.compare.id === compare.id) await review.stop();
      await revertDocuments(unsaved);
      const ended: EndReviewResult = { ended: true };
      return ended;
    }
    case "closeWindow": {
      if (!review || review.compare.mode !== "worktree") throw new Error("Only a branch review window can be closed this way.");
      const compare = review.compare;
      // Closing throws away every unsaved change in this window.
      const unsaved = vscode.workspace.textDocuments.filter((document) => document.isDirty);
      if (unsaved.length > 0 && !request.force) {
        const kept: CloseWindowResult = { closed: false, unsaved: unsaved.map((document) => document.fileName) };
        return kept;
      }
      // After the answer is written, so the CLI hears back before this window goes.
      setTimeout(() => void closeReviewWindow(compare, log), 300);
      const closed: CloseWindowResult = { closed: true };
      return closed;
    }
    case "clear": {
      const uri = typeof request.path === "string" ? vscode.Uri.file(request.path) : undefined;
      return runPatchCommand<{ cleared: number }>(PATCH_COMMANDS.clear, uri);
    }
    default:
      throw new Error(`Unknown request: ${String((request as { type: unknown }).type)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
