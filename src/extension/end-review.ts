// Deletes a branch review's copies once its window has closed. Started by the review window's
// extension, detached, as: node end-review.js <review folder> <extension host pid>.
// Windows can't delete files a running program still has open, so it waits for the window's
// extension host to exit, then tries a few times while Cursor lets go of the files.
import { readCompare, removeCompare } from "../shared/compares";

const WAIT_FOR_EXIT_MS = 120_000;
const TRIES = 10;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function main(): Promise<void> {
  const [compareFolder, pidText] = process.argv.slice(2);
  const pid = Number(pidText);
  if (!compareFolder || !pid) return;
  const giveUpAt = Date.now() + WAIT_FOR_EXIT_MS;
  while (isRunning(pid) && Date.now() < giveUpAt) await sleep(500);
  for (let attempt = 0; attempt < TRIES; attempt++) {
    await sleep(1000);
    if (!removeCompare(compareFolder, readCompare(compareFolder))) return;
  }
  // Still there: "agent-diff cleanup" or the next "agent-diff compare" removes it, since it is marked as ended.
}

void main();
