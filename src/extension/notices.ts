// Notices that close themselves after a few seconds. Cursor decides on its own how long an
// extension's notice stays, and keeps it while its window has no focus. A progress notice is the
// only kind an extension can close, so a short notice is one: its bar fills, then it closes.
// Cursor shows it on one line, so keep the text short (no "Agent Diff:" first: Cursor names the
// extension as its source).
import * as vscode from "vscode";

const SHOW_FOR_MS = 8_000;
const STEPS = 16;

/** Show a notice that needs no answer, for 8 seconds. */
export function showBriefly(message: string): void {
  void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: message }, async (progress) => {
    for (let step = 0; step < STEPS; step++) {
      await new Promise((resolve) => setTimeout(resolve, SHOW_FOR_MS / STEPS));
      progress.report({ increment: 100 / STEPS });
    }
  });
}
