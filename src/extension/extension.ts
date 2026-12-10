// Runs in each Cursor window. The patched code inside Cursor cannot read files, so this
// extension takes the CLI's requests from files in the private data folder, passes them to the
// patched commands, and writes the answers back as files. See the folder layout in common.ts.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  DiffInfo,
  HEARTBEAT_EVERY_MS,
  PATCH_COMMANDS,
  PATCH_VERSION,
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

/** Safety net for missed file events: fs.watch on Windows can merge or drop them. */
const SCAN_EVERY_MS = 1_000;
/** Answers the CLI never picked up (it gave up first) are removed after this long. */
const OLD_RESPONSE_MS = 60_000;

let stopWindow: (() => void) | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel("Agent Diff");
  context.subscriptions.push(log);

  const patchVersion = await getPatchVersion();
  log.appendLine(patchVersion === null ? "Cursor is not patched. Run: agent-diff install" : `Patch version ${patchVersion}.`);
  if (patchVersion !== PATCH_VERSION) {
    // Every Cursor update replaces the patched file, so this is the usual reason the tool stops working.
    const reason = patchVersion === null
      ? "Cursor is not patched. This happens after every Cursor update."
      : `Cursor has patch version ${patchVersion}, but this extension needs version ${PATCH_VERSION}.`;
    void vscode.window.showWarningMessage(`Agent Diff: ${reason} Close Cursor and run: agent-diff install`);
  }

  const window = startTakingRequests(patchVersion, log);
  stopWindow = window.stop;
  context.subscriptions.push({ dispose: stop });
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(window.saveWindowFile));
}

export function deactivate(): void {
  stop();
}

function stop(): void {
  stopWindow?.();
  stopWindow = undefined;
}

/** Make this window's folder, then answer requests until `stop` is called. */
function startTakingRequests(patchVersion: number | null, log: vscode.OutputChannel): { stop: () => void; saveWindowFile: () => void } {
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
      startedAt,
      heartbeatAt: Date.now(),
      patchVersion,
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
  return { stop, saveWindowFile };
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
    response = { id: request.id, ok: true, result: await handleRequest(request) };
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
  if ((await getPatchVersion()) === null) {
    throw new Error("Cursor is not patched, or was updated since. Run: agent-diff install, then restart Cursor.");
  }
  return vscode.commands.executeCommand<T>(command, ...args);
}

async function handleRequest(request: WindowRequest): Promise<unknown> {
  switch (request.type) {
    case "status": {
      const status: WindowStatus = { patchVersion: await getPatchVersion(), folders: getOpenFolders(), editorVersion: vscode.version };
      return status;
    }
    case "list":
      return runPatchCommand<DiffInfo[]>(PATCH_COMMANDS.list);
    case "show": {
      if (typeof request.path !== "string" || !path.isAbsolute(request.path)) throw new Error("path must be an absolute path.");
      if (request.original !== null && typeof request.original !== "string") throw new Error("original must be text or null.");
      const uri = vscode.Uri.file(request.path);
      const result = await runPatchCommand<ShowResult>(PATCH_COMMANDS.show, uri, request.original);
      if (request.open && result.changed) {
        await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true });
      }
      return result;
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
