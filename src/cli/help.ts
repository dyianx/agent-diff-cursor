// The help pages: "agent-diff help" lists the commands, "agent-diff help <command>" explains one,
// with every option it takes and examples. Text in <angle brackets> is a placeholder.

/** Lines are wrapped to this width, so the pages read well in an ordinary terminal. */
const WIDTH = 96;

interface CommandHelp {
  name: string;
  group: string;
  /** How it shows in the list of commands, and the one-line summary next to it. */
  listed: { usage: string; summary: string }[];
  /** First line of the command's own page. */
  title: string;
  usage: string[];
  /** Paragraphs. One that starts with two spaces is a line of code: printed as it is, right under the one before. */
  about: string[];
  options: [string, string][];
  examples: [string, string?][];
}

const QUIET: [string, string] = ["--quiet", "Print only warnings."];
const CURSOR: [string, string] = ["--cursor <folder>", "Cursor's install folder, when it isn't in the usual place (%LOCALAPPDATA%\\Programs\\cursor on Windows, /Applications/Cursor.app on macOS). The AGENT_DIFF_APP variable does the same."];
const NEVER_FAILS = "It never fails the agent: problems are printed as warnings and the exit code is 0, even for a wrong option.";
const STDIN_ABOUT = [
  'With --stdin, the files come from an agent hook\'s JSON on stdin: the "file_path", "filePath", "path" or "notebook_path" field, inside "tool_input" when there is one. Scripts can send a list instead (relative paths are taken from "cwd"):',
  '  {"cwd": "<folder>", "files": ["<file>", "<other-file>"]}',
];

const COMMANDS: CommandHelp[] = [
  {
    name: "snapshot",
    group: "For agents",
    listed: [{ usage: "snapshot <file>...", summary: "Save files as they are now. Run before an edit." }],
    title: "save files as they are now, before an agent edits them.",
    usage: ["agent-diff snapshot <file>... [--quiet]", "agent-diff snapshot --stdin [--quiet]", "agent-diff snapshot --git [--stdin] [--quiet]"],
    about: [
      "Run it before an edit, then \"agent-diff show\" after it: the change between the two shows in Cursor. A file that doesn't exist yet counts as a new file.",
      "While an earlier change to a file still waits for Keep or Undo in Cursor, its snapshot is kept, so several edits show as one diff.",
      ...STDIN_ABOUT,
      "For shell commands, which don't say which files they change, use --git: git tells which files the command changed. Works in git repositories only.",
      NEVER_FAILS,
    ],
    options: [
      ["<file>...", "The files the agent is about to edit."],
      ["--stdin", "Take the files from a hook's JSON on stdin (see above)."],
      ["--git", "Remember what git already sees as changed, so \"show --git\" can find what a shell command changed. Needs no file names."],
      QUIET,
    ],
    examples: [
      ["agent-diff snapshot <file>"],
      ["agent-diff snapshot <file> <other-file>"],
      ["agent-diff snapshot --stdin --quiet", "a hook before Edit or Write"],
      ["agent-diff snapshot --git --stdin --quiet", "a hook before a shell command"],
    ],
  },
  {
    name: "show",
    group: "For agents",
    listed: [{ usage: "show <file>...", summary: "Show the changes since the snapshot in Cursor. Run after an edit." }],
    title: "show the changes since the snapshot as inline diffs in Cursor.",
    usage: ["agent-diff show <file>... [--open] [--quiet]", "agent-diff show --stdin [--open] [--quiet]", "agent-diff show --git [--stdin] [--open] [--quiet]"],
    about: [
      "Run it after an edit. The changes show in the Cursor window that has the file's folder open, with Keep and Undo for each change, as if Cursor's own agent had made them. A file with no changes left is forgotten.",
      ...STDIN_ABOUT,
      "After a shell command, use --git with \"snapshot --git\" before it. Works in git repositories only.",
      NEVER_FAILS,
    ],
    options: [
      ["<file>...", "The files the agent edited."],
      ["--open", "Also open each file in a tab, without taking focus."],
      ["--stdin", "Take the files from a hook's JSON on stdin (see above)."],
      ["--git", "Show every file the shell command changed since \"snapshot --git\". Needs no file names."],
      QUIET,
    ],
    examples: [
      ["agent-diff show <file>"],
      ["agent-diff show <file> --open"],
      ["agent-diff show --stdin --quiet", "a hook after Edit or Write"],
      ["agent-diff show --git --stdin --quiet", "a hook after a shell command"],
    ],
  },
  {
    name: "clear",
    group: "For agents",
    listed: [{ usage: "clear [<file>...]", summary: "Stop showing diffs and forget their snapshots." }],
    title: "stop showing this tool's diffs and forget their snapshots.",
    usage: ["agent-diff clear [<file>...] [--quiet]"],
    about: [
      "The files keep their current text: nothing is undone. With no file, it clears every diff this tool shows in every open window, and every snapshot. Branch reviews are not touched; end those with \"agent-diff compare --end\".",
      NEVER_FAILS,
    ],
    options: [["<file>...", "Only these files. Leave out for all of them."], QUIET],
    examples: [["agent-diff clear <file>"], ["agent-diff clear", "everything"]],
  },
  {
    name: "list",
    group: "For agents",
    listed: [{ usage: "list", summary: "List the inline diffs in open Cursor windows." }],
    title: "list the inline diffs in each open Cursor window.",
    usage: ["agent-diff list"],
    about: ["Each diff is marked \"this tool\" (an agent edit shown by agent-diff), \"review\" (a branch review) or \"Cursor\" (made by Cursor itself)."],
    options: [],
    examples: [["agent-diff list"]],
  },
  {
    name: "compare",
    group: "Reviewing branches",
    listed: [
      { usage: "compare --source <ref>", summary: "Review a branch or commit as inline diffs, like a pull request." },
      { usage: "compare --end", summary: "End the open reviews." },
    ],
    title: "review a branch like a pull request, as inline diffs in Cursor.",
    usage: ["agent-diff compare --source <ref> [--destination <ref>] [--merged] [--worktree [<name>]]", "agent-diff compare --end [--force]"],
    about: [
      "Each file the source changes shows as inline diffs, without Keep or Undo, plus a Review panel with a Viewed tick per file. Your checkout switches to the source (unless it is already there), and ending the review switches it back. If you have uncommitted changes, it stops and prints the git stash commands to put them aside.",
      "In a folder of several repositories, every repository that has the source joins the review.",
      "End the review in Cursor with End Review in the Review panel, or here with --end. With several repositories, each one's row has its own End Review, which ends the review of that repository only.",
      "With --worktree, closing the review's window doesn't end the review: its copy stays until you end it. \"agent-diff status\" lists the reviews and their copies, and \"agent-diff cleanup\" deletes the copies whose window is closed.",
    ],
    options: [
      ["--source <ref>", "What to review: a branch, a commit ID, a tag or HEAD. Required."],
      ["--destination <ref>", "What to compare against. Default: the main branch. Two branches compare against the point where the source split off; a commit on either side compares the two directly."],
      ["--merged", "Review the result of merging the source into the destination. Conflicts show git's conflict markers. Needs git 2.38 or newer."],
      ["--worktree", "Review in a new copy, in a new window. Your checkout stays as it is. The copy is deleted when the review ends, or by \"agent-diff cleanup\" once its window is closed."],
      ["--worktree <name>", "Review in a worktree you keep (folder name or path), so its .env and installed packages are reused. Made next to the repository if it doesn't exist. One repository at a time."],
      ["--end", "End the open reviews: switch back, or close and delete the copies."],
      ["--force", "With --end: end even with uncommitted changes, or typing not saved in the review window."],
      CURSOR,
    ],
    examples: [
      ["agent-diff compare --source <branch>"],
      ["agent-diff compare --source <branch> --destination <other-branch>"],
      ["agent-diff compare --source <commit-id> --destination <commit-id>"],
      ["agent-diff compare --source <branch> --merged"],
      ["agent-diff compare --source <branch> --worktree"],
      ["agent-diff compare --source <branch> --worktree <worktree-name>"],
      ["agent-diff compare --end"],
      ["agent-diff compare --end --force"],
    ],
  },
  {
    name: "cleanup",
    group: "Reviewing branches",
    listed: [{ usage: "cleanup", summary: "Delete review copies whose window is closed." }],
    title: "delete review copies left behind.",
    usage: ["agent-diff cleanup"],
    about: [
      "A review with --worktree keeps its copy until the review ends. Closing its window doesn't end it, so the copy stays, out of sight. This deletes the copies whose window is closed, unless you changed files in them, and what is left of ended reviews (a copy a program still held open). It says what it deleted and what it kept, and why.",
      "Not touched: reviews whose window is open, reviews in place or in a worktree you keep (they switched a checkout, so end them with \"agent-diff compare --end\"), and a copy made less than a day ago that no window has shown yet.",
      "\"agent-diff status\" lists every review, with its folder, whether its window is open, and your changes in it. In Cursor, a notice at start tells about each copy that no window shows, with Open It and End Review. The next \"agent-diff compare\" also deletes the copies left behind.",
    ],
    options: [],
    examples: [["agent-diff cleanup"]],
  },
  {
    name: "install",
    group: "Setup",
    listed: [{ usage: "install", summary: "Patch Cursor, install the extension, set up your agents." }],
    title: "patch Cursor, install the extension, and set up your agents.",
    usage: ["agent-diff install [--cursor <folder>] [--extensions-dir <folder>] [--skip-extension] [--agents <list>] [--scope global|project]"],
    about: [
      "Close Cursor completely first. Then it asks which agents should show their edits in Cursor, and whether for all projects or only the current folder (unless --agents answers that). Start Cursor again and run \"agent-diff status\" to check it worked.",
      "Every Cursor update removes the patch. Cursor then offers a \"Re-apply patch\" button; or close Cursor and run install again.",
    ],
    options: [
      CURSOR,
      ["--extensions-dir <folder>", "Cursor's extensions folder, when it uses another one."],
      ["--skip-extension", "Only patch Cursor; don't install the extension."],
      ["--agents <list>", "claude, opencode or none, joined by commas."],
      ["--scope global|project", "global: for all projects (default). project: only the current folder."],
    ],
    examples: [
      ["agent-diff install"],
      ["agent-diff install --agents claude,opencode"],
      ["agent-diff install --agents claude --scope project"],
      ["agent-diff install --cursor <folder>"],
    ],
  },
  {
    name: "setup",
    group: "Setup",
    listed: [{ usage: "setup", summary: "Set up your agents only. Cursor can stay open." }],
    title: "set up your agents to show their edits in Cursor.",
    usage: ["agent-diff setup [--agents <list>] [--scope global|project]"],
    about: [
      "Adds the hooks that run \"snapshot\" and \"show\" around each edit. Use it to change your choice later, or to set up another project. Cursor can stay open. Without --agents it asks.",
    ],
    options: [
      ["--agents <list>", "claude, opencode or none, joined by commas."],
      ["--scope global|project", "global: for all projects (default). project: only the current folder."],
    ],
    examples: [["agent-diff setup"], ["agent-diff setup --agents claude"], ["agent-diff setup --agents opencode --scope project"]],
  },
  {
    name: "uninstall",
    group: "Setup",
    listed: [{ usage: "uninstall", summary: "Remove the patch, the extension and the agents' hooks." }],
    title: "remove the patch, the extension and the agents' hooks.",
    usage: ["agent-diff uninstall [--cursor <folder>] [--extensions-dir <folder>] [--skip-extension]"],
    about: [
      "Close Cursor first. It removes the agents' hooks for all projects and for the current folder. It also deletes --worktree review copies whose window is closed, unless you changed files in them. A review that switched your checkout stays: end it first with \"agent-diff compare --end\".",
    ],
    options: [CURSOR, ["--extensions-dir <folder>", "Cursor's extensions folder, when it uses another one."], ["--skip-extension", "Leave the extension installed."]],
    examples: [["agent-diff uninstall"], ["agent-diff uninstall --cursor <folder>"]],
  },
  {
    name: "status",
    group: "Setup",
    listed: [{ usage: "status", summary: "Check that the patch, the extension and the windows work." }],
    title: "check that agent-diff works.",
    usage: ["agent-diff status [--cursor <folder>]"],
    about: ["Shows whether Cursor is patched, which open windows answer, any problem they report, and the open branch reviews: each one's folder, whether its window is open, and your changes in it."],
    options: [CURSOR],
    examples: [["agent-diff status"]],
  },
];

export function findCommandHelp(name: string): CommandHelp | undefined {
  return COMMANDS.find((command) => command.name === name);
}

/** Wraps text to the page width, starting each line after `indent` spaces. */
function wrap(text: string, indent: number, width = WIDTH): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && indent + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.map((text) => " ".repeat(indent) + text);
}

/** Two columns: the left one as wide as its longest entry (up to a limit), the right one wrapped. */
function columns(rows: [string, string][], indent = 2, fixedWidth?: number): string[] {
  const leftWidth = fixedWidth ?? Math.min(Math.max(...rows.map(([left]) => left.length)), 26);
  const rightStart = indent + leftWidth + 3;
  const lines: string[] = [];
  for (const [left, right] of rows) {
    const wrapped = wrap(right, rightStart);
    if (left.length > leftWidth) {
      lines.push(" ".repeat(indent) + left, ...wrapped);
    } else {
      lines.push(" ".repeat(indent) + left.padEnd(leftWidth + 3) + (wrapped[0] ?? "").trimStart(), ...wrapped.slice(1));
    }
  }
  return lines;
}

export function mainHelp(): string {
  const lines = ["agent-diff: show any agent's edits as Cursor inline diffs, with Keep and Undo.", "", "Usage: agent-diff <command> [options]"];
  const rowsOf = (group: string) => COMMANDS.filter((command) => command.group === group)
    .flatMap((command) => command.listed.map(({ usage, summary }) => [usage, summary] as [string, string]));
  // One column width for every group, so the summaries line up down the whole page.
  const width = Math.max(...COMMANDS.flatMap((command) => command.listed.map(({ usage }) => usage.length)));
  for (const group of [...new Set(COMMANDS.map((command) => command.group))]) {
    lines.push("", group, ...columns(rowsOf(group), 2, width));
  }
  lines.push("", 'Run "agent-diff help <command>" for its options and examples.');
  return lines.join("\n");
}

/** A usage line too long for the page goes on over more lines, breaking only between options. */
function wrapUsage(usage: string): string[] {
  const parts: string[] = [];
  let part = "";
  let depth = 0;
  for (const char of usage) {
    if (char === " " && depth === 0) {
      if (part) parts.push(part);
      part = "";
      continue;
    }
    if (char === "[") depth++;
    if (char === "]") depth--;
    part += char;
  }
  if (part) parts.push(part);
  // Lines after the first start under the first option.
  const continueAt = 2 + parts.slice(0, 2).join(" ").length + 1;
  const lines: string[] = [];
  let line = "  " + parts.slice(0, 2).join(" ");
  for (const word of parts.slice(2)) {
    if (line.length + 1 + word.length > WIDTH && line.trim().length > 0 && line.length > continueAt) {
      lines.push(line);
      line = " ".repeat(continueAt) + word;
    } else {
      line += " " + word;
    }
  }
  lines.push(line);
  return lines;
}

export function commandHelp(command: CommandHelp): string {
  const lines = [`agent-diff ${command.name}: ${command.title}`, "", "Usage", ...command.usage.flatMap(wrapUsage)];
  for (const paragraph of command.about) {
    if (paragraph.startsWith("  ")) lines.push(paragraph);
    else lines.push("", ...wrap(paragraph, 0));
  }
  if (command.options.length > 0) lines.push("", "Options", ...columns(command.options));
  lines.push("", "Examples");
  const longest = Math.max(...command.examples.map(([example]) => example.length));
  for (const [example, note] of command.examples) lines.push(note ? `  ${example.padEnd(longest)}   (${note})` : `  ${example}`);
  return lines.join("\n");
}
