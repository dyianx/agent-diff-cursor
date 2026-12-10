// Copies of files taken before an agent edits them. One JSON file per edited file.
//
// The CLI saves a snapshot before each edit. Once a Cursor window shows the diff, the snapshot
// is marked as shown and stays while the diff waits for Keep or Undo: the window keeps it up to
// date as hunks are kept, deletes it when the diff is done, and shows it again after a reload
// or a restart.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getSnapshotsFolder, makePrivateFolder, toComparablePath } from "./common";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Snapshots never shown in a window. */
const MAX_UNSHOWN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Shown snapshots whose folder was never opened in Cursor again. */
const MAX_SHOWN_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface Snapshot {
  path: string;
  /** `false` when the file did not exist yet, so the agent is creating it. */
  existed: boolean;
  content: string;
  takenAt: number;
  /** `true` once a window shows the diff. The window keeps the snapshot up to date from then on. */
  shown?: boolean;
  /** When the window last updated it, or showed it again at its start. */
  updatedAt?: number;
  /**
   * When "snapshot" kept it for the agent's next edit, as the diff still waited. If the diff is
   * kept or undone before that edit's "show", the window keeps the snapshot for it.
   */
  nextEditAt?: number;
}

function getSnapshotFile(filePath: string): string {
  const key = crypto.createHash("sha1").update(toComparablePath(filePath)).digest("hex").slice(0, 24);
  return path.join(getSnapshotsFolder(), `${key}.json`);
}

/** Read the file as it is now. Returns a reason instead when the file can't be shown as text. */
export function readFileForSnapshot(filePath: string): Snapshot | { skipReason: string } {
  if (!fs.existsSync(filePath)) return { path: filePath, existed: false, content: "", takenAt: Date.now() };
  const stats = fs.statSync(filePath);
  if (!stats.isFile()) return { skipReason: "not a file" };
  if (stats.size > MAX_FILE_BYTES) return { skipReason: "file is larger than 5 MB" };
  return readTextOrSkipReason(fs.readFileSync(filePath), filePath);
}

/** Text from file bytes, or why it can't be shown. Also used for files from git. */
export function readTextOrSkipReason(bytes: Buffer, filePath: string): Snapshot | { skipReason: string } {
  if (bytes.length > MAX_FILE_BYTES) return { skipReason: "file is larger than 5 MB" };
  if (bytes.subarray(0, 8000).includes(0)) return { skipReason: "file looks binary" };
  // Cursor's editor drops the byte order mark, so drop it here too or line 1 would always differ.
  const content = bytes.toString("utf8").replace(/^﻿/, "");
  return { path: filePath, existed: true, content, takenAt: Date.now() };
}

export function readSnapshot(filePath: string): Snapshot | undefined {
  try {
    return JSON.parse(fs.readFileSync(getSnapshotFile(filePath), "utf8"));
  } catch {
    return undefined;
  }
}

export function saveSnapshot(snapshot: Snapshot): void {
  makePrivateFolder(getSnapshotsFolder());
  const file = getSnapshotFile(snapshot.path);
  // Through a temporary file, so a window reading it at the same time never sees half of it.
  const tempFile = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(snapshot), { mode: 0o600 });
  fs.renameSync(tempFile, file);
}

export function deleteSnapshot(filePath: string): void {
  fs.rmSync(getSnapshotFile(filePath), { force: true });
}

/** Every readable snapshot. */
export function listSnapshots(): Snapshot[] {
  if (!fs.existsSync(getSnapshotsFolder())) return [];
  const snapshots: Snapshot[] = [];
  for (const name of fs.readdirSync(getSnapshotsFolder())) {
    if (!name.endsWith(".json")) continue;
    try {
      snapshots.push(JSON.parse(fs.readFileSync(path.join(getSnapshotsFolder(), name), "utf8")));
    } catch {
      // Being replaced right now, or broken; deleteOldSnapshots removes broken ones.
    }
  }
  return snapshots;
}

export function deleteAllSnapshots(): number {
  if (!fs.existsSync(getSnapshotsFolder())) return 0;
  const files = fs.readdirSync(getSnapshotsFolder()).filter((name) => name.endsWith(".json"));
  for (const name of files) fs.rmSync(path.join(getSnapshotsFolder(), name), { force: true });
  return files.length;
}

/** Old snapshots are forgotten, so the folder does not grow forever. */
export function deleteOldSnapshots(): void {
  if (!fs.existsSync(getSnapshotsFolder())) return;
  for (const name of fs.readdirSync(getSnapshotsFolder())) {
    const file = path.join(getSnapshotsFolder(), name);
    try {
      if (name.endsWith(".tmp")) {
        if (Date.now() - fs.statSync(file).mtimeMs > 60_000) fs.rmSync(file, { force: true });
        continue;
      }
      const snapshot: Snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
      const age = Date.now() - (snapshot.updatedAt ?? snapshot.takenAt);
      if (age > (snapshot.shown ? MAX_SHOWN_AGE_MS : MAX_UNSHOWN_AGE_MS)) fs.rmSync(file, { force: true });
    } catch {
      fs.rmSync(file, { force: true });
    }
  }
}
