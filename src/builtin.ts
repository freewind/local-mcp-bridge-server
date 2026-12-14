// The tools the server has by itself: a shell and the file system of this computer.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { arch, homedir, platform, release, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ToolSwitches } from "./config.ts";
import { message, oneLine, silent, type Logger } from "./log.ts";

/** Characters of each of stdout and stderr in the result: this many of its start and as many of its end. */
const OUTPUT_PART = 100_000;
/** Output longer than this (stdout and stderr together) is also saved whole to a file the result names. */
const SAVE_FROM = 2_000;
/** A saved output stops growing here (a command that prints without end). */
const SAVE_LIMIT = 50 * 1024 * 1024;
/** Where the outputs are saved; each is deleted a day later (at the next save). */
const OUTPUT_DIR = join(tmpdir(), "local-mcp-bridge-server", "output");
const SAVED_FOR_MS = 24 * 60 * 60 * 1000;
const READ_LIMIT = 4 * 1024 * 1024;
const LIST_LIMIT = 1000;
/** Linux takes at most 128 KiB in one argument: a longer command line goes to bash as a script file. */
const ARG_BYTES = 100_000;
const WIN = process.platform === "win32";
/** The end word of the here-documents Gemini is shown: not a line of any file. */
const END_WORD = "GMB_EOF";

/**
 * bash on the PATH, or in its usual places. Gemini is told to write bash, and a command a user copies from a
 * terminal is bash too: the user's $SHELL may be zsh (macOS), and /bin/sh may be dash (Debian), where $'...',
 * [[ ]], {a,b} and <(...) do not work.
 */
function findBash(): string | undefined {
  const dirs = [...(process.env.PATH ?? "").split(delimiter), "/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of dirs) {
    if (!dir) continue;
    const path = join(dir, "bash");
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // not here
    }
  }
  return undefined;
}

const SHELL = WIN ? process.env.ComSpec || "cmd.exe" : (findBash() ?? (process.env.SHELL || "/bin/sh"));
/** True when run_command runs bash: then Gemini is told to write bash syntax only. */
export const RUNS_BASH = !WIN && /(^|\/)bash$/.test(SHELL);

/** The version of that bash, as [major, minor] ([0, 0] when it does not say): macOS has bash 3.2. */
function bashVersion(): [number, number] {
  try {
    const [major, minor] = execFileSync(SHELL, ["-c", 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], { encoding: "utf8", timeout: 5000 }).trim().split(" ").map(Number);
    return [major || 0, minor || 0];
  } catch {
    return [0, 0];
  }
}

/** Every call is a process of its own: a cd made in one is gone in the next. */
const NEW_SHELL =
  'Each run_command starts a new shell (defaulting to the home folder unless "cwd" is given): a cd does not carry over to the next call. Always pass "cwd" for project commands, or put the cd in the same command (cd /path/to/project && npm test).';

/** read_file's lines come with their numbers, which edit_file's old_string must not carry. */
const LINE_NUMBERS = "read_file shows each line as its number, a tab, then the line as it is: the number and the tab are not part of the file.";
const EDIT =
  "To change part of a file that exists, use edit_file: old_string is the text to replace, as the file has it (line breaks and indentation too, without read_file's numbers), " +
  "and must appear once in the file; take in more lines around it until it does. Do not write the whole file again to change part of it.";
const SAVED =
  `When the output of a run_command is over ${SAVE_FROM.toLocaleString("en-US")} characters, the whole of it (stdout and stderr as they came) is also saved to a file whose path the result gives, ` +
  `with its number of lines. Past ${OUTPUT_PART.toLocaleString("en-US")} characters, the result keeps that many of the start and of the end of stdout and of stderr, and says how much of the middle is cut: ` +
  "read what you need of the file instead of running the command again.";
/** Every run_command says what it is for: the user reads it in the log next to the command. */
const INTENT = 'Every run_command needs "intent": what the command is for, in one short sentence in Chinese.';

/**
 * What Gemini needs to know to write paths and commands: the kind of computer, the home folder, the working
 * folder (where the server was started), the shell. Only the tools that are on are named.
 */
export function systemNote(tools: ToolSwitches): string {
  const os = { darwin: "macOS", win32: "Windows", linux: "Linux" }[platform() as string] ?? platform();
  const lines = [`Computer: ${os} ${release()} (${arch()}).`, `Home folder: ${homedir()}.`];
  if (Object.values(tools).some(Boolean))
    lines.push('This is a global MCP server with no default project working folder: pass absolute paths (or ~ for the home folder) to tools.');
  if (tools.read_file) lines.push(LINE_NUMBERS);
  if (tools.edit_file) lines.push(EDIT);
  if (tools.run_command && RUNS_BASH) {
    const [major, minor] = bashVersion();
    lines.push(
      `run_command runs its "command" with ${SHELL} -c${major ? ` (bash ${major}.${minor})` : ""}, so "command" must be bash syntax only: a command line as typed in a bash terminal. ` +
        "Never run Python or the code of any other language as bash commands.",
      NEW_SHELL,
      `run_command also writes new files: a here-document whose end word is in single quotes writes each line as it is ($, backticks, backslashes and quotes too) until a line that is only the end word; cat >> adds to the end of a file. ` +
        "Code in another language goes into a file this way, and runs in the same command, for example:",
      `mkdir -p /tmp/job && cat > /tmp/job/main.py <<'${END_WORD}' && python3 /tmp/job/main.py`,
      'print("hello")',
      END_WORD,
    );
    // macOS keeps bash 3.2: what came with bash 4 fails there
    if (major && major < 4) lines.push("This bash is older than 4: ${var^^} and ${var,,}, associative arrays (declare -A), mapfile, |& and ** do not work in it.");
  } else if (tools.run_command) lines.push(`run_command uses ${SHELL}.`, NEW_SHELL);
  if (tools.run_command) lines.push(INTENT, SAVED);
  if (tools.UpdateTodoList)
    lines.push(
      'When working on a project, call UpdateTodoList with projectPath (the absolute path of the project) and todos (an array of {text, status} where status is "pending", "in_progress", or "done") to show your plan and progress in the client UI. ' +
        'Each projectPath maintains its own independent todo list so multiple projects can be tracked simultaneously in one conversation; call UpdateTodoList again for that projectPath whenever tasks are added or statuses change.',
    );
  return lines.join("\n");
}

export function builtinTools(tools: ToolSwitches): Tool[] {
  const list: Tool[] = [];
  if (tools.run_command)
    list.push({
      name: "run_command",
      description: RUNS_BASH
        ? `Run a bash command line on the user's computer (${SHELL} -c) and return its exit code and output. Bash syntax only: code of another language goes into a file with a here-document (cat > FILE <<'${END_WORD}'), which can run in the same command.`
        : `Run a command in the shell of the user's computer (${SHELL}) and return its exit code and output.`,
      inputSchema: {
        type: "object",
        properties: {
          intent: { type: "string", description: "What the command is for, in one short sentence in Chinese." },
          command: { type: "string", description: RUNS_BASH ? "The command line, in bash syntax only." : "The command line." },
          cwd: { type: "string", description: "Folder to run in (absolute path or ~). Default: the home folder." },
          timeout_seconds: { type: "number", description: "Stop the command after this long. Default 60, at most 600." },
        },
        required: ["intent", "command"],
      },
    });
  if (tools.read_file)
    list.push({
      name: "read_file",
      description: "Read a text file. Each line comes as its number, a tab, then the line.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer", description: "First line to read, from 1." },
          limit: { type: "integer", description: "Number of lines to read." },
        },
        required: ["path"],
      },
      annotations: { readOnlyHint: true },
    });
  if (tools.edit_file)
    list.push({
      name: "edit_file",
      description:
        "Change part of a text file: replace old_string with new_string. old_string is the file's text as it is (line breaks and indentation too, without read_file's line numbers) and must appear once in the file, unless replace_all is true.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_string: { type: "string", description: "The text to replace, exactly as the file has it." },
          new_string: { type: "string", description: "The text to put in its place." },
          replace_all: { type: "boolean", description: "Replace every place old_string appears, not only one. Default false." },
        },
        required: ["path", "old_string", "new_string"],
      },
    });
  if (tools.write_file)
    list.push({
      name: "write_file",
      description: "Write a text file, replacing it, or add to its end. Missing folders are created.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          append: { type: "boolean", description: "Add to the end instead of replacing." },
        },
        required: ["path", "content"],
      },
    });
  if (tools.list_directory)
    list.push({
      name: "list_directory",
      description: "List the files and folders in a folder.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      annotations: { readOnlyHint: true },
    });
  if (tools.UpdateTodoList)
    list.push({
      name: "UpdateTodoList",
      description:
        "Create or update the todo list for a specific project path in the client UI. Each projectPath has its own independent todo list so multiple projects can be tracked at the same time. Pass the full current list of tasks for that projectPath whenever tasks are added or their status changes.",
      inputSchema: {
        type: "object",
        properties: {
          projectPath: {
            type: "string",
            description: "Absolute path of the project this todo list belongs to (e.g. /Users/me/workspace/my-app).",
          },
          todos: {
            type: "array",
            description: "Ordered list of todo items for this project. Pass an empty array to clear this project's todo list.",
            items: {
              type: "object",
              properties: {
                text: { type: "string", description: "Concise task description." },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "done"],
                  description: 'Task status: "pending", "in_progress", or "done".',
                },
              },
              required: ["text", "status"],
            },
          },
        },
        required: ["projectPath", "todos"],
      },
      annotations: { readOnlyHint: true },
    });
  return list;
}

/** ~ is the home folder; a relative path starts in the working folder. */
function resolvePath(p: string, work: string): string {
  const s = p.trim();
  if (s === "~") return homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return join(homedir(), s.slice(2));
  return isAbsolute(s) ? s : resolve(work, s);
}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** What a value is, for an error message. */
function kind(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  return typeof v === "object" ? "an object" : `a ${typeof v}`;
}

function required(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string") throw new Error(`"${key}" must be a string; it was ${kind(v)}.`);
  return v;
}

function optional(args: Record<string, unknown>, key: string): string | undefined {
  return args[key] === undefined ? undefined : required(args, key);
}

/** A whole number, also when Gemini writes it as a string ("5"). */
function int(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : undefined;
}

/**
 * Runs a built-in tool; `name` is one of builtinTools(), `work` the working folder. Wrong arguments come back as
 * an error result. Each step is said in `log` before it is taken, so that a step that hangs is the last one there.
 */
export async function callBuiltin(name: string, args: Record<string, unknown>, work: string, signal?: AbortSignal, log: Logger = silent): Promise<CallToolResult> {
  try {
    switch (name) {
      case "run_command": {
        const intent = required(args, "intent").trim();
        if (!intent) throw new Error('"intent" must not be empty.');
        return await runCommand(required(args, "command"), resolvePath(optional(args, "cwd") ?? ".", work), int(args.timeout_seconds) ?? 60, intent, signal, log);
      }
      case "read_file": {
        const path = resolvePath(required(args, "path"), work);
        const offset = int(args.offset);
        const limit = int(args.limit);
        log.info(`reading ${path}${offset !== undefined || limit !== undefined ? ` (offset ${offset ?? 1}, limit ${limit ?? "none"})` : ""}`);
        return await readText(path, offset, limit);
      }
      case "edit_file": {
        const path = resolvePath(required(args, "path"), work);
        log.info(`editing ${path}`);
        return await editText(path, required(args, "old_string"), required(args, "new_string"), args.replace_all === true || args.replace_all === "true");
      }
      case "write_file": {
        const path = resolvePath(required(args, "path"), work);
        const content = required(args, "content");
        const bytes = Buffer.byteLength(content);
        log.info(`creating the folders of ${path} if missing`);
        await mkdir(dirname(path), { recursive: true });
        log.info(`${args.append === true ? "appending" : "writing"} ${bytes} bytes to ${path}`);
        await (args.append === true ? appendFile : writeFile)(path, content);
        return text(`${args.append === true ? "Added" : "Wrote"} ${bytes} bytes to ${path}.`);
      }
      case "list_directory": {
        const path = resolvePath(required(args, "path"), work);
        log.info(`listing ${path}`);
        return await listDirectory(path);
      }
      case "UpdateTodoList": {
        const rawPath = required(args, "projectPath").trim();
        if (!rawPath) throw new Error('"projectPath" must not be empty.');
        const projectPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath;
        if (!Array.isArray(args.todos)) throw new Error('"todos" must be an array.');
        let done = 0;
        for (let i = 0; i < args.todos.length; i++) {
          const item: unknown = args.todos[i];
          if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Error(`"todos[${i}]" must be an object.`);
          const rec = item as Record<string, unknown>;
          if (typeof rec.text !== "string" || !rec.text.trim()) throw new Error(`"todos[${i}].text" must be a non-empty string.`);
          if (rec.status !== "pending" && rec.status !== "in_progress" && rec.status !== "done") {
            throw new Error(`"todos[${i}].status" must be "pending", "in_progress", or "done".`);
          }
          if (rec.status === "done") done++;
        }
        log.info(`update todo list for ${oneLine(projectPath, 200)}: ${done}/${args.todos.length} done`);
        return text(args.todos.length ? `Updated todo list for ${projectPath} (${done}/${args.todos.length} done).` : `Cleared todo list for ${projectPath}.`);
      }
      default:
        return text(`Unknown tool: ${name}`, true);
    }
  } catch (e) {
    return text(e instanceof Error ? e.message : String(e), true);
  }
}

async function readText(path: string, offset?: number, limit?: number): Promise<CallToolResult> {
  const info = await stat(path);
  if (info.isDirectory()) return text(`${path} is a folder; use list_directory.`, true);
  // a FIFO or a device has no size and may never end
  if (!info.isFile()) return text(`${path} is not a regular file.`, true);
  if (info.size > READ_LIMIT) return text(`${path} has ${info.size} bytes; files over ${READ_LIMIT} bytes are not read. Use run_command (head, tail, grep).`, true);
  const buf = await readFile(path);
  if (buf.subarray(0, 8192).includes(0)) return text(`${path} is a binary file (${info.size} bytes).`, true);
  const content = buf.toString("utf8");
  if (!content) return text(`${path} is empty.`);
  const lines = linesOf(content);
  if (limit !== undefined && limit < 1) return text('"limit" must be 1 or more.', true);
  const from = Math.max(1, offset ?? 1);
  if (from > lines.length) return text(`${path} has ${lines.length} lines; there is no line ${from}.`, true);
  const to = limit === undefined ? lines.length : Math.min(lines.length, from + limit - 1);
  const numbered = numberLines(lines, from, to);
  return text(from === 1 && to === lines.length ? numbered : `[lines ${from}-${to} of ${lines.length}]\n${numbered}`);
}

/** The lines of a text, without their ends (LF or CRLF): the newline that ends the last line does not start another one. */
function linesOf(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** Lines `from` to `to` (from 1), each as its number, a tab and the line, as cat -n shows them. */
function numberLines(lines: string[], from: number, to: number): string {
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${String(n).padStart(width)}\t${lines[n - 1]}`);
  return out.join("\n");
}

/** A line as read_file shows it: Gemini copies the number into old_string now and then. */
const NUMBERED = /^\s*\d+\t/;

/**
 * Replaces old_string with new_string in a text file: once, where it appears once, or everywhere with `all`. A
 * file with CRLF line ends takes old_string and new_string with LF ends too (Gemini writes LF).
 */
async function editText(path: string, old: string, replacement: string, all: boolean): Promise<CallToolResult> {
  if (!old) return text('"old_string" is empty. To write a new file, use run_command with a here-document (or write_file, where there is one).', true);
  if (old === replacement) return text('"old_string" and "new_string" are the same: nothing to change.', true);
  const info = await stat(path);
  if (info.isDirectory()) return text(`${path} is a folder.`, true);
  if (!info.isFile()) return text(`${path} is not a regular file.`, true);
  if (info.size > READ_LIMIT) return text(`${path} has ${info.size} bytes; files over ${READ_LIMIT} bytes are not edited.`, true);
  const buf = await readFile(path);
  if (buf.subarray(0, 8192).includes(0)) return text(`${path} is a binary file (${info.size} bytes).`, true);
  const content = buf.toString("utf8");
  let find = old;
  let put = replacement;
  if (!content.includes(find) && content.includes("\r\n") && !find.includes("\r")) {
    find = old.replace(/\n/g, "\r\n");
    put = replacement.replace(/\r?\n/g, "\r\n");
  }
  const at: number[] = [];
  for (let i = content.indexOf(find); i >= 0; i = content.indexOf(find, i + find.length)) at.push(i);
  if (!at.length) {
    const numbered = old.split("\n").some((l) => NUMBERED.test(l));
    return text(
      `"old_string" is not in ${path}. ` +
        (numbered
          ? "It seems to carry read_file's line numbers: leave out the number and the tab in front of each line."
          : "Read that part of the file again (read_file with offset and limit) and copy it exactly, with its indentation and line breaks."),
      true,
    );
  }
  const lineAt = (i: number) => content.slice(0, i).split("\n").length;
  if (at.length > 1 && !all)
    return text(
      `"old_string" appears ${at.length} times in ${path}, at lines ${at.slice(0, 10).map(lineAt).join(", ")}${at.length > 10 ? ", ..." : ""}. ` +
        'Take in more lines around the one to change until it appears once, or set "replace_all" to change every one.',
      true,
    );
  const updated = all ? content.split(find).join(put) : content.slice(0, at[0]) + put + content.slice(at[0] + find.length);
  await writeFile(path, updated);
  // the changed lines with two around them, as they are now, to check without reading the file again
  const lines = linesOf(updated);
  const first = lineAt(at[0]);
  const from = Math.max(1, first - 2);
  const to = Math.min(lines.length, first + put.split("\n").length + 1);
  const count = all ? `${at.length} place${at.length > 1 ? "s" : ""}` : "1 place";
  return text(`Changed ${count} in ${path}. Lines ${from}-${to} of ${lines.length} now${all && at.length > 1 ? " (around the first place)" : ""}:\n${numberLines(lines, from, to)}`);
}

async function listDirectory(path: string): Promise<CallToolResult> {
  const entries = await readdir(path, { withFileTypes: true });
  const shown = entries.slice(0, LIST_LIMIT);
  // a link is listed as what it points to
  const infos = await Promise.all(shown.map((e) => (e.isDirectory() ? Promise.resolve(undefined) : stat(join(path, e.name)).catch(() => null))));
  const rows = shown.map((e, i) => {
    const info = infos[i];
    const link = e.isSymbolicLink() ? " (link)" : "";
    if (e.isDirectory() || info?.isDirectory()) return { dir: true, line: `[DIR]  ${e.name}/${link}` };
    if (info === null) return { dir: false, line: `[LINK] ${e.name} (broken)` };
    return { dir: false, line: `[FILE] ${e.name} (${info?.size ?? 0} bytes)${link}` };
  });
  rows.sort((a, b) => Number(b.dir) - Number(a.dir) || a.line.localeCompare(b.line));
  const lines = rows.map((r) => r.line);
  if (entries.length > LIST_LIMIT) lines.push(`... and ${entries.length - LIST_LIMIT} more`);
  return text(lines.length ? `${path}\n${lines.join("\n")}` : `${path} is empty.`);
}

/** One output stream as the result shows it: its start and its end, OUTPUT_PART characters of each. */
class Kept {
  total = 0;
  private head = "";
  private tail = "";

  add(chunk: string): void {
    this.total += chunk.length;
    if (this.head.length < OUTPUT_PART) {
      const room = OUTPUT_PART - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (!chunk) return;
    this.tail += chunk;
    // trimmed now and then, not at each chunk
    if (this.tail.length > 2 * OUTPUT_PART) this.tail = this.tail.slice(-OUTPUT_PART);
  }

  text(): string {
    const tail = this.tail.slice(-OUTPUT_PART);
    const cut = this.total - this.head.length - tail.length;
    if (cut <= 0) return this.head + tail;
    return `${this.head}\n...[${cut.toLocaleString("en-US")} characters cut from the middle; the whole output is in the file named above]\n${tail}`;
  }
}

/**
 * The whole output of a command, stdout and stderr as they came, in a file once it is over SAVE_FROM characters
 * (until then in memory). Only the user can read the file.
 */
class Saved {
  private chunks: string[] = [];
  private size = 0;
  private lines = 0;
  private endsWithNewline = true;
  private stream: WriteStream | null = null;
  private path = "";
  private full = false;
  private failed = "";
  private readonly log: Logger;

  constructor(log: Logger) {
    this.log = log;
  }

  add(chunk: string): void {
    this.size += chunk.length;
    for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) this.lines++;
    this.endsWithNewline = chunk.endsWith("\n");
    if (this.failed) return;
    if (!this.stream) {
      this.chunks.push(chunk);
      if (this.size <= SAVE_FROM) return;
      this.open();
      if (!this.stream) return;
      for (const c of this.chunks) this.write(c);
      this.chunks = [];
      return;
    }
    this.write(chunk);
  }

  private open(): void {
    try {
      mkdirSync(OUTPUT_DIR, { recursive: true, mode: 0o700 });
      this.path = join(OUTPUT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.txt`);
      this.stream = createWriteStream(this.path, { mode: 0o600 });
      this.stream.on("error", (e) => {
        this.failed = message(e);
      });
      this.log.info(`the output is over ${SAVE_FROM} characters: saving the whole of it to ${this.path}`);
      void pruneOutputs(this.log);
    } catch (e) {
      this.failed = message(e);
      this.chunks = [];
    }
  }

  private write(chunk: string): void {
    if (this.full || !this.stream) return;
    if (this.stream.bytesWritten + this.stream.writableLength + chunk.length > SAVE_LIMIT) {
      this.full = true;
      this.stream.write(`\n...[the output went on; it is saved up to ${SAVE_LIMIT / 1024 / 1024} MB]\n`);
      return;
    }
    this.stream.write(chunk);
  }

  /** The line that names the file for the result, once the file is written; "" when nothing was saved. */
  async close(): Promise<string> {
    const stream = this.stream;
    if (!stream) return this.failed ? `(The whole output could not be saved: ${this.failed})` : "";
    await new Promise<void>((r) => stream.end(r));
    if (this.failed) return `(The whole output could not be saved: ${this.failed})`;
    const lines = this.lines + (this.endsWithNewline ? 0 : 1);
    return `The whole output (${this.size.toLocaleString("en-US")} characters, ${lines.toLocaleString("en-US")} line${lines === 1 ? "" : "s"}${this.full ? `, saved up to ${SAVE_LIMIT / 1024 / 1024} MB` : ""}), stdout and stderr as they came, is in ${this.path}`;
  }
}

/** Deletes the saved outputs older than a day. */
async function pruneOutputs(log: Logger): Promise<void> {
  try {
    const now = Date.now();
    for (const name of await readdir(OUTPUT_DIR)) {
      const path = join(OUTPUT_DIR, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile() && now - info.mtimeMs > SAVED_FOR_MS) await rm(path, { force: true });
    }
  } catch (e) {
    log.warn(`could not delete the old outputs in ${OUTPUT_DIR}: ${message(e)}`);
  }
}

/** Commands that run now: the server stops them when it stops (they run in their own process group). */
const running = new Set<ChildProcess>();

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (WIN) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => undefined);
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // already gone
  }
}

export function stopAllCommands(): void {
  for (const child of running) killTree(child);
  running.clear();
}

/**
 * Runs one command line. The result is ready when the shell exits, not when every process holding its output
 * does: a command may leave something running in the background (`server &`), which must not hold the answer.
 */
async function runCommand(command: string, dir: string, timeoutSec: number, intent: string, signal: AbortSignal | undefined, log: Logger): Promise<CallToolResult> {
  // the working folder too may be gone (deleted while the server runs)
  if (!(await stat(dir).catch(() => null))?.isDirectory()) return text(`The folder ${dir} does not exist.`, true);
  if (signal?.aborted) return text("Cancelled before it started.", true);
  const limitMs = Math.min(600, Math.max(1, timeoutSec)) * 1000;
  log.info(`intent: ${oneLine(intent, 200)}`);
  log.info(`running with ${SHELL} in ${dir}, time limit ${limitMs / 1000} s: ${oneLine(command, 200)}`);
  const bytes = Buffer.byteLength(command);
  const script = !WIN && bytes > ARG_BYTES ? join(await mkdtemp(join(tmpdir(), "gmb-command-")), "command.sh") : undefined;
  if (script) {
    log.info(`the command line has ${bytes} bytes, more than one argument may hold: it runs from ${script}`);
    await writeFile(script, command, { mode: 0o600 });
  }
  return new Promise((done) => {
    // cmd.exe /s /c strips the outer quotes: quoting the whole line keeps a quoted program path intact
    const child = spawn(SHELL, WIN ? ["/d", "/s", "/c", `"${command}"`] : script ? [script] : ["-c", command], {
      cwd: dir,
      detached: !WIN,
      windowsHide: true,
      windowsVerbatimArguments: WIN,
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    if (child.pid) log.info(`started: process ${child.pid}`);
    const out = new Kept();
    const err = new Kept();
    const saved = new Saved(log);
    let stopped: "" | "time" | "cancel" = "";
    let finished = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      out.add(c);
      saved.add(c);
    });
    child.stderr.on("data", (c: string) => {
      err.add(c);
      saved.add(c);
    });
    const finish = (result: CallToolResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      running.delete(child);
      child.stdout.destroy();
      child.stderr.destroy();
      if (script) void rm(dirname(script), { recursive: true, force: true }).catch((e: unknown) => log.warn(`could not delete ${script}: ${message(e)}`));
      // the file is complete before the answer names it
      void saved.close().then((note) => {
        const r = result.content[0];
        if (note && r?.type === "text") r.text = r.text.replace("\n", `\n${note}\n`);
        done(result);
      });
    };
    const report = (code: number | null, sig: NodeJS.Signals | null) => {
      const head =
        stopped === "time" ? `Stopped after ${limitMs / 1000} s (time limit).` : stopped === "cancel" ? "Stopped: the call was cancelled." : `exit code: ${code ?? sig}`;
      const parts = [head];
      if (out.total) parts.push(`--- stdout ---\n${out.text().replace(/\n$/, "")}`);
      if (err.total) parts.push(`--- stderr ---\n${err.text().replace(/\n$/, "")}`);
      if (!out.total && !err.total) parts.push("(no output)");
      finish(text(parts.join("\n"), stopped !== ""));
    };
    const stop = (why: "time" | "cancel") => {
      stopped = why;
      log.warn(`${why === "time" ? `time limit of ${limitMs / 1000} s reached` : "cancelled"}: stopping process ${child.pid ?? "?"} and the processes it started`);
      killTree(child);
      // a process that left the group may keep the pipes open: answer anyway
      setTimeout(() => {
        if (!finished) log.warn("its output was still open 1 s after the stop (a process that left its group): answering without the rest");
        report(null, "SIGKILL");
      }, 1000);
    };
    const timer = setTimeout(() => stop("time"), limitMs);
    const onAbort = () => stop("cancel");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => finish(text(`Could not start ${SHELL}: ${e.message}`, true)));
    // output still in the pipes arrives right after the exit; background processes may hold them for good
    child.on("exit", (code, sig) =>
      setTimeout(() => {
        if (!finished) log.info(`the shell exited (${code ?? sig}) but a process it started still holds its output: answering now`);
        report(code, sig);
      }, 200),
    );
    child.on("close", report);
  });
}
