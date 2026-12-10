// Runs inside Cursor's window and calls Cursor's own inline diff service, so the hunks, the
// Keep / Undo buttons, the file bar and Ctrl+Z all behave exactly like Cursor's agent diffs.
// It only uses string IDs and method names, which survive Cursor's minification.
//
// The patch in Cursor's workbench file is only a small loader (src/cli/payload.ts). It
// registers "_agentDiff.load", which imports this file and calls activate() with:
//   createDecorator       the function that turns a service ID into a lookup key
//   commandsRegistry      the global list of commands
//   instantiationService  Cursor's service container, to get services at any time
//   state                 an object that lives as long as the window, shared by every load
//
// The extension calls "_agentDiff.load" each time it starts. A restart of the extension host,
// or an extension update, loads this file again into the same window, so activate() must be
// safe to run twice: it removes what the last load added, keeps what the window still needs,
// and sets everything up again at once, so diffs shown before the reload keep working.

// Cursor's internals have no types.
type Disposable = { dispose(): void };

interface WindowState {
  /** IDs of diffs this tool made. Kept across loads, so older diffs stay "ours". */
  ourDiffs?: Set<string>;
  /** IDs of the branch review diffs among them. */
  reviewDiffs?: Set<string>;
  /** Commands and listeners added by the last load. */
  disposables?: Disposable[];
  /** The code all inline diff handlers share, and its processOverlapEdit before this tool wrapped it. */
  editHandlerPrototype?: any;
  originalProcessOverlapEdit?: (...args: any[]) => any;
  /** The inline diff service's Keep / Undo methods before this tool wrapped them: from its class, and bound to it. */
  diffActionOriginals?: Record<string, { unbound: (...args: any[]) => any; bound: (...args: any[]) => any }>;
  /** Left by version 0.4.0, which turned Keep / Undo off per editor. Removed on load. */
  reviewEditorListener?: Disposable;
}

/** The style element that hides the Keep / Undo buttons while a branch review file is active. */
const REVIEW_STYLE_ID = "agent-diff-review-style";
/** Set on <body> while the active editor shows a branch review diff. */
const REVIEW_ACTIVE_CLASS = "agent-diff-review-active";
/**
 * Every Keep and Undo (buttons, shortcuts, Keep File, Keep All) ends in one of these methods of
 * Cursor's inline diff service, with the diff's ID first. (Cursor 3.32.)
 */
const DIFF_ACTIONS = ["acceptDiff", "rejectDiff", "acceptPartialDiff", "rejectPartialDiff"];
/**
 * While the active editor shows a branch review diff: hide the hunk's Keep / Undo, the top file bar's
 * Keep File / Undo File / Keep all changes, and the bottom bar's Undo / Keep / Keep all changes.
 * The arrows, "1 of 3", "2 / 5" and Review Next File stay. (Cursor 3.32 class names.)
 */
const REVIEW_STYLE = `
body.${REVIEW_ACTIVE_CLASS} .inline-diff-hover-container .partialHoverButton,
body.${REVIEW_ACTIVE_CLASS} .breadcrumbs-action-btn.anysphere-button,
body.${REVIEW_ACTIVE_CLASS} .breadcrumbs-action-btn.anysphere-outline-button,
body.${REVIEW_ACTIVE_CLASS} .pure-ai-prompt-bar .diff-review-primary-actions,
body.${REVIEW_ACTIVE_CLASS} .pure-ai-prompt-bar .gap-1\\.5 > .anysphere-text-button { display: none !important; }
`;
// The last rule is only the bottom bar's "Keep all changes", which sits beside "Review next file"
// in a "gap-1.5" row. The bar's "Cancel" (stop the agent) is a text button too, alone in a plain
// <div>, and must stay.

interface LoaderNames {
  createDecorator: (serviceId: string) => any;
  commandsRegistry: { registerCommand(id: string, handler: (accessor: any, ...args: any[]) => any): Disposable };
  instantiationService: { invokeFunction<T>(fn: (accessor: any) => T): T };
  state: WindowState;
}

export function activate({ createDecorator, commandsRegistry, instantiationService, state }: LoaderNames): void {
  for (const disposable of state.disposables ?? []) {
    try {
      disposable.dispose();
    } catch {
      // Already gone.
    }
  }
  const disposables: Disposable[] = [];
  state.disposables = disposables;
  const ourDiffs = (state.ourDiffs ??= new Set());
  const reviewDiffs = (state.reviewDiffs ??= new Set());

  // Asking again for the same ID returns the same key Cursor uses for that service.
  const services = {
    inlineDiffs: createDecorator("inlineDiffService"),
    textFiles: createDecorator("textFileService"),
    textModels: createDecorator("textModelService"),
    files: createDecorator("fileService"),
    editors: createDecorator("editorService"),
    codeEditors: createDecorator("codeEditorService"),
    commands: createDecorator("commandService"),
    nativeHost: createDecorator("nativeHostService"),
  };
  // The instantiation service gives a fresh accessor on each call, so services can be fetched
  // anywhere, also after an await. (A command's own accessor stops working at its first await.)
  const getService = (name: keyof typeof services): any => instantiationService.invokeFunction((accessor) => accessor.get(services[name]));

  const splitLines = (text: string) => text.split(/\r\n|\r|\n/);
  const haveSameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => line === b[i]);
  const isSameFile = (a: any, b: any) => a.toString() === b.toString();
  const makeId = () => globalThis.crypto && globalThis.crypto.randomUUID
    ? globalThis.crypto.randomUUID()
    : String(Date.now()) + Math.random().toString(16).slice(2);

  // Remember finished diffs too: Ctrl+Z can bring a diff back under the same ID.
  // Only the oldest finished ones are dropped, so the list can't grow forever. A diff still on
  // screen keeps its ID: a review diff that lost it would get Keep / Undo back, and its Undo
  // would write the branch's old text to disk.
  const rememberOurDiff = (diffId: string) => {
    ourDiffs.add(diffId);
    if (ourDiffs.size <= 1000) return;
    let liveIds: Set<string>;
    try {
      liveIds = new Set(getService("inlineDiffs").diffInfos.map((diff: any) => diff.diffId));
    } catch {
      return;
    }
    for (const oldest of [...ourDiffs]) {
      if (ourDiffs.size <= 1000) break;
      if (oldest === diffId || liveIds.has(oldest)) continue;
      ourDiffs.delete(oldest);
      reviewDiffs.delete(oldest);
    }
  };

  // One show per file at a time: a review show must not pass its check while an agent show for
  // the same file is still adding its diff, and then replace that diff.
  const showsInProgress = new Map<string, Promise<unknown>>();
  const oneShowPerFile = <T>(uri: any, task: () => Promise<T>): Promise<T> => {
    const key = uri.toString();
    const result = (showsInProgress.get(key) ?? Promise.resolve()).then(task);
    const done = result.catch(() => {});
    showsInProgress.set(key, done);
    void done.then(() => {
      if (showsInProgress.get(key) === done) showsInProgress.delete(key);
    });
    return result;
  };

  // Keep / Undo are hidden while the active editor shows a branch review diff. This follows the
  // diff, not the file: when the agent edits a file of the review, its diff replaces the review's
  // there, and must keep its Keep / Undo.
  let activeUri: any = null;
  const updateReviewClass = () => {
    let isReviewShown = false;
    try {
      isReviewShown = activeUri != null && getService("inlineDiffs").diffInfos.some((diff: any) => reviewDiffs.has(diff.diffId) && isSameFile(diff.uri, activeUri));
    } catch {
      // No inline diff service, so no diffs show.
    }
    document.body.classList.toggle(REVIEW_ACTIVE_CLASS, isReviewShown);
  };
  // An agent diff of this tool on the file, waiting for Keep or Undo.
  const hasAgentDiff = (uri: any) => getService("inlineDiffs").diffInfos.some((diff: any) =>
    ourDiffs.has(diff.diffId) && !reviewDiffs.has(diff.diffId) && isSameFile(diff.uri, uri));

  // Tell the extension when diffs change (a new diff, Keep, Undo), so it saves the snapshots of
  // the diffs still waiting. Grouped, since one Keep File changes many things at once.
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const tellExtensionSoon = () => {
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      try {
        // The extension may not have registered the command yet; its own regular check covers that.
        Promise.resolve(getService("commands").executeCommand("agentDiff.diffsChanged")).catch(() => {});
      } catch {
        // Same.
      }
    }, 300);
  };
  disposables.push({ dispose: () => clearTimeout(noticeTimer) });

  // What Cursor does when Undo finishes one of its own agent's diffs, done for ours.
  // Undo on a single hunk only changes the editor. Once Undo leaves no hunks (Undo File, or
  // Undo on the last hunk), the file is saved, or deleted if the agent created it.
  // Keep never saves: the agent's text is already on disk. (Checked against Cursor 3.29.)
  const listenForFinishedUndo = () => {
    const afterUndo = async ({ uri, diffId, inlineDiff }: { uri: any; diffId: string; inlineDiff: any }) => {
      if (!ourDiffs.has(diffId)) return;
      try {
        const textFiles = getService("textFiles");
        const wasNewFile = Boolean(inlineDiff) && inlineDiff.originalTextLines.length === 0;
        if (wasNewFile) {
          const files = getService("files");
          const editors = getService("editors");
          await textFiles.revert(uri, { soft: false }).catch(() => {});
          if (await files.exists(uri)) await files.del(uri, { useTrash: true });
          for (const editor of editors.findEditors(uri)) await editors.closeEditor(editor);
          return;
        }
        // Same options Cursor uses for its agent (reason 1 = an explicit save).
        await textFiles.save(uri, { reason: 1, force: true });
      } catch (error) {
        console.error("[agent-diff] could not finish Undo:", error);
      }
    };
    const inlineDiffs = getService("inlineDiffs");
    disposables.push(inlineDiffs.onDidRejectPartialDiff((event: any) => {
      if (!event.isDone) return;
      afterUndo({ uri: event.diffInfo.uri, diffId: event.diffInfo.diffId, inlineDiff: event.inlineDiff });
    }));
    disposables.push(inlineDiffs.onDidRejectDiff((event: any) => {
      afterUndo({ uri: event.uri, diffId: event.diffId, inlineDiff: event.inlineDiff });
    }));
  };

  // Cursor treats a text edit outside every hunk of an agent diff as already kept: it adds the
  // edit to the diff's original text, so the edit never shows as a hunk. That is also why
  // Ctrl+Z after Undo or Undo File brings the text back without its hunks. Cursor only does
  // this for diffs that belong to an agent chat, so the same steps are added here for ours.
  // (Copied from the agent-chat branch of Cursor's processOverlapEdit, Cursor 3.29.)
  const addEditOutsideHunksToOriginal = (handler: any, edit: any, eol: any) => {
    // Cursor's own edits while applying Keep or Undo are not user edits.
    if (handler.isApplyingPartialRejectEdit) return;
    const isCursorsOwnEdit = (handler.lastEdits || []).some((own: any) =>
      own.range.startLineNumber === edit.range.startLineNumber && own.range.startColumn === edit.range.startColumn &&
      own.range.endLineNumber === edit.range.endLineNumber && own.range.endColumn === edit.range.endColumn &&
      (own.text ?? "") === edit.text);
    if (isCursorsOwnEdit) return;

    const diff = handler.inlineDiff;
    const firstLine = edit.range.startLineNumber - diff.currentRange.startLineNumber + 1;
    const lastLine = edit.range.endLineNumber - diff.currentRange.startLineNumber + 1;
    // Cursor first trims edits that reach past the diff's lines. Those are rare, so they are
    // left to Cursor's normal handling instead.
    if (firstLine < 1 || lastLine > diff.newTextLines.length) return;

    let linesAddedAbove = 0;
    for (const change of handler.changes) {
      const addedStart = change.addedRange.startLineNumber;
      const addedEnd = change.addedRange.endLineNumberExclusive;
      if (firstLine < addedEnd && lastLine >= addedStart) return; // The edit touches a hunk.
      if (addedEnd <= firstLine) {
        const removedCount = change.removedLinesOriginalRange.endLineNumberExclusive - change.removedLinesOriginalRange.startLineNumber;
        linesAddedAbove += (addedEnd - addedStart) - removedCount;
      }
    }
    const originalFirstLine = firstLine - linesAddedAbove;
    const originalLastLine = lastLine - linesAddedAbove;
    if (originalFirstLine < 1 || originalLastLine > diff.originalTextLines.length) return;
    diff.originalTextLines = handler.applyEditToLines(diff.originalTextLines, {
      startLineIndex: originalFirstLine,
      endLineIndexInclusive: originalLastLine,
      startColumn: edit.range.startColumn,
      endColumn: edit.range.endColumn,
      text: edit.text,
      eol,
    });
  };

  // Cursor makes a new handler when Ctrl+Z brings a diff back, so the change goes on the code
  // all handlers share, and only acts on this tool's diffs. The first diff shows where that
  // code is; later loads wrap it again at once. Each load wraps Cursor's own function, never
  // an earlier wrapper, so the check runs once per edit.
  let isEditHandlingChanged = false;
  const changeEditHandling = (shared: any) => {
    if (isEditHandlingChanged) return;
    const processOverlapEdit = state.originalProcessOverlapEdit ?? (shared && shared.processOverlapEdit);
    if (typeof processOverlapEdit !== "function" || typeof shared.applyEditToLines !== "function") {
      console.error("[agent-diff] Cursor's diff code changed; edits outside hunks will show as hunks.");
      return;
    }
    isEditHandlingChanged = true;
    state.editHandlerPrototype = shared;
    state.originalProcessOverlapEdit = processOverlapEdit;
    shared.processOverlapEdit = function (this: any, edit: any, eol: any, ...rest: any[]) {
      try {
        // When the agent changes the file on disk, Cursor loads the new text into the editor
        // as an edit, with this flag set. That is the agent's change, not typing, so it must
        // stay a hunk. (Cursor 3.29, TextFileEditorModel.doUpdateTextModel.)
        const fileModel = getService("textFiles").files.get(this.inlineDiff.uri);
        const isReloadFromDisk = Boolean(fileModel && fileModel.ignoreDirtyOnModelContentChange);
        if (ourDiffs.has(this.inlineDiff.id) && !isReloadFromDisk) addEditOutsideHunksToOriginal(this, edit, eol);
      } catch (error) {
        console.error("[agent-diff] could not handle an edit:", error);
      }
      return processOverlapEdit.call(this, edit, eol, ...rest);
    };
  };

  // Set up at once, so diffs shown before this load keep working. When a Cursor service is
  // missing, "_agentDiff.health" reports it.
  try {
    listenForFinishedUndo();
  } catch (error) {
    console.error("[agent-diff] could not listen for Undo:", error);
  }
  try {
    disposables.push(getService("inlineDiffs").onDidChangeDiffInfos(() => {
      tellExtensionSoon();
      updateReviewClass();
    }));
  } catch (error) {
    console.error("[agent-diff] could not listen for diff changes:", error);
  }
  if (state.editHandlerPrototype) changeEditHandling(state.editHandlerPrototype);

  // A branch review shows changes that are already in the branch, so Keep and Undo do nothing
  // on its diffs. Each load wraps Cursor's own methods, never an earlier wrapper.
  //
  // Cursor creates this service when first used and hands out a stand-in that keeps a bound copy
  // of each method once read, so the methods are wrapped in two places: on the service's class
  // (for code that holds the service itself), and over the stand-in's copies. Setting them on the
  // stand-in would only reach the service; defineProperty reaches the copies.
  try {
    const inlineDiffs = getService("inlineDiffs");
    const servicePrototype = Object.getPrototypeOf(inlineDiffs);
    const originals = (state.diffActionOriginals ??= {});
    for (const name of DIFF_ACTIONS) {
      if (!originals[name]) {
        const unbound = servicePrototype?.[name];
        const bound = inlineDiffs[name];
        if (typeof unbound !== "function" || typeof bound !== "function") continue;
        originals[name] = { unbound, bound };
      }
      const { unbound, bound } = originals[name];
      servicePrototype[name] = function (this: any, diffId: string, ...rest: any[]) {
        if (reviewDiffs.has(diffId)) return undefined;
        return unbound.call(this, diffId, ...rest);
      };
      Object.defineProperty(inlineDiffs, name, {
        configurable: true,
        writable: true,
        value: (diffId: string, ...rest: any[]) => (reviewDiffs.has(diffId) ? undefined : bound(diffId, ...rest)),
      });
    }
  } catch (error) {
    console.error("[agent-diff] could not turn off Keep / Undo for reviews:", error);
  }
  // Version 0.4.0 turned Keep / Undo off per editor instead.
  state.reviewEditorListener?.dispose();
  delete state.reviewEditorListener;
  if (!document.getElementById(REVIEW_STYLE_ID)) {
    const style = document.createElement("style");
    style.id = REVIEW_STYLE_ID;
    document.head.appendChild(style);
  }
  document.getElementById(REVIEW_STYLE_ID)!.textContent = REVIEW_STYLE;

  // options.review: a branch review diff. Keep and Undo do nothing on it (see above). It never
  // replaces an agent diff that waits for Keep or Undo: the agent's edit is newer, and only that
  // diff can be kept or undone. The answer says so, and the review shows its diff later.
  const showDiff = async (uri: any, originalText: string | null, options?: { review?: boolean }) => {
    const isReview = Boolean(options && options.review);
    const waitsForAgentDiff = { diffId: null, changed: false, waitsForAgentDiff: true };
    if (isReview && hasAgentDiff(uri)) return waitsForAgentDiff;
    const inlineDiffs = getService("inlineDiffs");
    const textFiles = getService("textFiles");
    const textModels = getService("textModels");

    // The agent wrote to disk. Load that text into the editor before comparing, like Cursor does.
    await textFiles.files.resolve(uri, { reload: { async: false }, forceReadFromFile: true }).catch(() => {});
    const reference = await textModels.createModelReference(uri);
    try {
      // Checked again: the agent's diff may have come while the file loaded.
      if (isReview && hasAgentDiff(uri)) return waitsForAgentDiff;
      const currentLines: string[] = reference.object.textEditorModel.getLinesContent();
      // Only build on a diff this tool made. Cursor can leave old agent diffs behind with no
      // hunks, and their original text may be out of date. (Adding our diff still replaces any
      // other diff on the file: Cursor allows one per file.)
      const liveDiff = inlineDiffs.diffInfos.find((diff: any) => ourDiffs.has(diff.diffId) && reviewDiffs.has(diff.diffId) === isReview && isSameFile(diff.uri, uri));
      const liveHandler = liveDiff ? inlineDiffs.getHandlerByDiffId(liveDiff.diffId) : undefined;
      // A diff already on screen keeps its original. Cursor updates that original as hunks are
      // kept, so kept hunks do not come back. Cursor's own agent does the same on a second edit.
      const originalLines: string[] = liveHandler
        ? liveHandler.inlineDiff.originalTextLines.slice()
        : originalText == null ? [] : splitLines(originalText);

      if (liveDiff) inlineDiffs.remove(liveDiff.diffId, { shouldStorePrevState: false });
      if (haveSameLines(originalLines, currentLines)) return { diffId: null, changed: false };

      const handler = await inlineDiffs.addDecorationsOnlyDiff({
        uri,
        generationUUID: makeId(),
        currentRange: { startLineNumber: 1, endLineNumberExclusive: currentLines.length + 1 },
        originalTextLines: originalLines,
        newTextLines: currentLines,
        prompt: "<agent-diff>",
        attachedToPromptBar: false,
        // Cursor's file bar (with its file arrows and Review Next File) only lists diffs with this source.
        source: "speculative-full-file",
        createdAt: Date.now(),
        hideDeletionViewZones: false,
        hideDecorations: false,
      }, undefined, false);
      if (!handler) return { diffId: null, changed: true };
      rememberOurDiff(handler.id);
      if (isReview) reviewDiffs.add(handler.id);
      // Cursor told about the new diff before it was marked as a review diff.
      updateReviewClass();
      changeEditHandling(Object.getPrototypeOf(handler));
      return { diffId: handler.id, changed: true };
    } finally {
      reference.dispose();
    }
  };
  disposables.push(commandsRegistry.registerCommand("_agentDiff.show", (_accessor: any, uri: any, originalText: string | null, options?: { review?: boolean }) =>
    oneShowPerFile(uri, () => showDiff(uri, originalText, options))));

  // Stop showing agent diffs without changing any text (like Keep, but silent). Reviews stay.
  disposables.push(commandsRegistry.registerCommand("_agentDiff.clear", (_accessor: any, uri: any) => {
    const inlineDiffs = getService("inlineDiffs");
    let clearedCount = 0;
    for (const diff of inlineDiffs.diffInfos) {
      if (!ourDiffs.has(diff.diffId) || reviewDiffs.has(diff.diffId)) continue;
      if (uri && !isSameFile(diff.uri, uri)) continue;
      inlineDiffs.remove(diff.diffId, { shouldStorePrevState: false });
      clearedCount++;
    }
    return { cleared: clearedCount };
  }));

  disposables.push(commandsRegistry.registerCommand("_agentDiff.list", () => {
    return getService("inlineDiffs").diffInfos.map((diff: any) => ({
      path: diff.uri.fsPath,
      diffId: diff.diffId,
      isOurs: ourDiffs.has(diff.diffId),
      isReview: reviewDiffs.has(diff.diffId),
    }));
  }));

  // The text from before of each agent diff this tool shows. It changes as hunks are kept, and
  // as the user types outside the hunks. Review diffs are only marked, without text: git keeps theirs.
  disposables.push(commandsRegistry.registerCommand("_agentDiff.originals", () => {
    const inlineDiffs = getService("inlineDiffs");
    const originals: { path: string; original: string; isReview?: boolean; diffId?: string; isNewFile?: boolean }[] = [];
    for (const diff of inlineDiffs.diffInfos) {
      if (!ourDiffs.has(diff.diffId)) continue;
      if (reviewDiffs.has(diff.diffId)) {
        originals.push({ path: diff.uri.fsPath, original: "", isReview: true });
        continue;
      }
      const handler = inlineDiffs.getHandlerByDiffId(diff.diffId);
      if (!handler) continue;
      const lines: string[] = handler.inlineDiff.originalTextLines;
      originals.push({ path: diff.uri.fsPath, original: lines.join("\n"), diffId: diff.diffId, isNewFile: lines.length === 0 });
    }
    return originals;
  }));

  // Keep File and Undo File for the Agent Changes panel: the same service methods Cursor's own
  // buttons end in, so Undo saves the file (or deletes a file the agent created) as usual.
  // Only a diff still on screen: a row read before a Keep, an Undo or a new edit may name an old one.
  const isAgentDiff = (diffId: unknown) =>
    typeof diffId === "string" && ourDiffs.has(diffId) && !reviewDiffs.has(diffId) &&
    getService("inlineDiffs").diffInfos.some((diff: any) => diff.diffId === diffId);
  disposables.push(commandsRegistry.registerCommand("_agentDiff.keepFile", async (_accessor: any, diffId: string) => {
    if (!isAgentDiff(diffId)) return { done: false };
    await getService("inlineDiffs").acceptDiff(diffId);
    return { done: true };
  }));
  disposables.push(commandsRegistry.registerCommand("_agentDiff.undoFile", async (_accessor: any, diffId: string) => {
    if (!isAgentDiff(diffId)) return { done: false };
    await getService("inlineDiffs").rejectDiff(diffId);
    return { done: true };
  }));

  // Ending a review closes its window. Cursor's "Close Window" command can ask "Are you sure?"
  // first, which the user already answered by choosing End Review.
  disposables.push(commandsRegistry.registerCommand("_agentDiff.closeWindow", () => getService("nativeHost").closeWindow()));

  // While a branch review shows, the extension calls this when the active editor changes, with
  // its file (null when there is none).
  disposables.push(commandsRegistry.registerCommand("_agentDiff.reviewActive", (_accessor: any, uri: any) => {
    activeUri = uri ?? null;
    updateReviewClass();
  }));

  // Ending a review: remove its diffs without changing any text. With diffIds, only those.
  disposables.push(commandsRegistry.registerCommand("_agentDiff.clearReview", (_accessor: any, diffIds?: string[]) => {
    const inlineDiffs = getService("inlineDiffs");
    let clearedCount = 0;
    for (const diff of inlineDiffs.diffInfos) {
      if (!reviewDiffs.has(diff.diffId)) continue;
      if (Array.isArray(diffIds) && !diffIds.includes(diff.diffId)) continue;
      inlineDiffs.remove(diff.diffId, { shouldStorePrevState: false });
      clearedCount++;
    }
    if (!Array.isArray(diffIds)) activeUri = null;
    updateReviewClass();
    return { cleared: clearedCount };
  }));

  // Checks that the Cursor services and methods used above exist, so a Cursor update that
  // renamed one shows up as a clear message instead of a broken diff. Returns a list of
  // problems, empty when all is well.
  disposables.push(commandsRegistry.registerCommand("_agentDiff.health", () => {
    const problems: string[] = [];
    const tryService = (name: keyof typeof services) => {
      try {
        return getService(name);
      } catch {
        problems.push(`Cursor has no ${name} service`);
        return undefined;
      }
    };
    const needs = (service: any, label: string, members: string[]) => {
      if (!service) return;
      for (const member of members) {
        if (typeof service[member] !== "function") problems.push(`${label} has no ${member}`);
      }
    };
    const inlineDiffs = tryService("inlineDiffs");
    needs(inlineDiffs, "the inline diff service", ["addDecorationsOnlyDiff", "getHandlerByDiffId", "remove", "onDidRejectPartialDiff", "onDidRejectDiff", ...DIFF_ACTIONS]);
    if (inlineDiffs && !Array.isArray(inlineDiffs.diffInfos)) problems.push("the inline diff service has no diffInfos list");
    const textFiles = tryService("textFiles");
    needs(textFiles, "the text file service", ["save", "revert"]);
    needs(textFiles?.files, "the text file models", ["resolve", "get"]);
    needs(tryService("textModels"), "the text model service", ["createModelReference"]);
    needs(tryService("files"), "the file service", ["exists", "del"]);
    needs(tryService("editors"), "the editor service", ["findEditors", "closeEditor"]);
    return problems;
  }));
}
