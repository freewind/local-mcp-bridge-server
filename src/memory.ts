// Gemini's own instruction files on this computer, for the server's MCP instructions: GEMINI.md of its folder in
// the home folder (~/.gemini) and of the working folder, as they are now, with what they import.
//
// An import is a path after an @, as the Gemini CLI reads them (its memory import processor): the @ at the start
// of the file or after a space, a tab or a line break; the path up to the next of those, starting with a ".", a
// "/" or a letter, and relative to the folder of the file that holds it. An @ in code (between backticks) is no
// import. Imports go five files deep; a file is taken once.
//
// The files go to the AI of a chat page, that is to its maker's servers, so an import reaches only into the folder
// the first file is in (links followed): GEMINI.md of a project someone else wrote must not pull in a key from the
// home folder.

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DEFAULT_SKILLS_DIR } from "./config.ts";
import { displayPath, formatSkillsIndex, loadSkillsIndex, resolveSkillsDir } from "./skills.ts";

const HOME_DIR = ".gemini";
export const FILE = "GEMINI.md";
/** Imports inside imports are read this deep; deeper, the @path stays as written. */
const MAX_DEPTH = 5;
/** An instruction file, with what it imports, longer than this is only named: the AI reads it with the tools. */
export const FILE_CHARS = 20_000;
/** A file larger than this is not an instruction file (nor an import of one). */
const READ_LIMIT = 1024 * 1024;

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
const isLetter = (c: string) => /^[A-Za-z]$/.test(c);

/** Where code is in a text: between backticks, as many at the end as at the start. */
function codeRegions(content: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of content.matchAll(/(`+)([\s\S]*?)\1/g)) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** The imports of a text: where each @path starts and ends, and the path. */
export function findImports(content: string): { start: number; end: number; path: string }[] {
  const code = codeRegions(content);
  const out: { start: number; end: number; path: string }[] = [];
  for (let i = content.indexOf("@"); i >= 0; i = content.indexOf("@", i)) {
    if (i > 0 && !isSpace(content[i - 1])) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < content.length && !isSpace(content[j])) j++;
    const path = content.slice(i + 1, j);
    const first = path[0] ?? "";
    if ((first === "." || first === "/" || isLetter(first)) && !code.some(([a, b]) => i >= a && i < b)) out.push({ start: i, end: j, path });
    i = j;
  }
  return out;
}

/** `path` is `dir` or in it. */
const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** A text file's content, or why it is not one. */
async function readText(path: string): Promise<{ text: string } | { error: string }> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { error: "not a file" };
    if (info.size > READ_LIMIT) return { error: `${info.size} bytes, too large` };
    const buf = await readFile(path);
    if (buf.subarray(0, 8192).includes(0)) return { error: "not a text file" };
    return { text: buf.toString("utf8") };
  } catch (e) {
    return { error: (e as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : e instanceof Error ? e.message : String(e) };
  }
}

/**
 * `content` (of a file in `base`) with each import replaced by the file it names, between two comments that say
 * so. `root`: the folder imports may reach into; `seen`: the files taken already (real paths).
 */
async function withImports(content: string, base: string, root: string, seen: Set<string>, depth: number): Promise<string> {
  if (depth >= MAX_DEPTH) return content;
  let out = "";
  let at = 0;
  for (const imp of findImports(content)) {
    out += content.slice(at, imp.start);
    at = imp.end;
    const failed = (why: string) => `<!-- Import failed: ${imp.path} - ${why} -->`;
    if (/^(file|https?):\/\//.test(imp.path)) {
      out += failed("not a path");
      continue;
    }
    const full = resolve(base, imp.path);
    const real = await realpath(full).catch(() => null);
    if (real === null) {
      // a word after an @ that names no file is most often no import at all (@someone): it stays as written
      out += /[/\\]/.test(imp.path) || imp.path.startsWith(".") ? failed("no such file") : content.slice(imp.start, imp.end);
      continue;
    }
    if (!inside(root, real)) {
      out += failed(`outside ${root}`);
      continue;
    }
    if (seen.has(real)) {
      out += `<!-- File already processed: ${imp.path} -->`;
      continue;
    }
    const got = await readText(real);
    if ("error" in got) {
      out += failed(got.error);
      continue;
    }
    seen.add(real);
    const text = await withImports(got.text, dirname(real), root, seen, depth + 1);
    out += `<!-- Imported from: ${imp.path} -->\n${text.replace(/\s+$/, "")}\n<!-- End of import from: ${imp.path} -->`;
  }
  return out + content.slice(at);
}

/** An instruction file with what it imports; undefined when it is not there, cannot be read or is empty. */
export async function instructionFile(path: string): Promise<string | undefined> {
  const real = await realpath(path).catch(() => null);
  if (real === null) return undefined;
  const got = await readText(real);
  if ("error" in got || !got.text.trim()) return undefined;
  const root = dirname(real);
  return withImports(got.text, root, root, new Set([real]), 0);
}

/** A path as the AI is told it: with ~ for the home folder. */
const short = (path: string, home: string) => (inside(home, path) ? `~${sep}${relative(home, path)}`.replace(/\\/g, "/") : path);

/** Resolve a configured instruction file path (~, absolute, or relative to workDir). */
export function resolveInstructionPath(rawPath: string, home = homedir(), work = process.cwd()): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(home, trimmed.slice(2));
  return resolve(work, trimmed);
}

/**
 * What the AI is told about its instructions and skills: where its own folder and the project's are, optional custom
 * instructions, and the instruction files themselves where there are (`files` false: where they are only). The AI has
 * them from the first message this way, without a call of its own.
 */
export async function instructionNote(
  work: string,
  files = true,
  home = homedir(),
  skillsDir = DEFAULT_SKILLS_DIR,
  instructionFilePaths?: readonly string[],
  customInstructions = "",
): Promise<string> {
  const own = join(home, HOME_DIR, FILE);
  const project = join(work, FILE);
  const ownName = short(own, home);
  const skillsDisplay = displayPath(resolveSkillsDir(skillsDir, home, work), home);
  const lines = [
    `Your own folder on my computer is ~/${HOME_DIR}: your standing instructions are in ${ownName}, your global skills in ${skillsDisplay} ` +
      "(a folder for each skill, whose SKILL.md says when and how to use it). " +
      `In the working folder, ${FILE} and ${HOME_DIR}/skills (where there are) are that project's own instructions and skills, and come first where they differ from yours.`,
  ];
  const custom = customInstructions.trim();
  if (custom) {
    lines.push("Custom instructions from the user. Follow them:", "----- custom instructions -----", custom, "----- end of custom instructions -----");
  }
  if (!files) return lines.join("\n");

  const rawPaths = instructionFilePaths === undefined ? [own, project] : instructionFilePaths;
  const resolvedPaths = rawPaths
    .map((p) => (instructionFilePaths === undefined ? p : resolveInstructionPath(p, home, work)))
    .filter((p): p is string => Boolean(p));

  const [ownReal, projectReal] = await Promise.all([realpath(own).catch(() => own), realpath(project).catch(() => project)]);
  const unique: Array<{ path: string; real: string }> = [];
  const seenReal = new Set<string>();
  for (const p of resolvedPaths) {
    const real = await realpath(p).catch(() => p);
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    unique.push({ path: p, real });
  }

  const [fileTexts, skills] = await Promise.all([
    Promise.all(unique.map((u) => instructionFile(u.path))),
    loadSkillsIndex(skillsDir, home, work),
  ]);

  unique.forEach((u, idx) => {
    const text = fileTexts[idx];
    if (text === undefined) return;
    const isOwn = u.real === ownReal;
    const isProject = !isOwn && u.real === projectReal;
    const name = isOwn ? ownName : isProject ? `${FILE} in the working folder` : short(u.path, home);
    if (text.length > FILE_CHARS) {
      lines.push(`${name} has ${text.length.toLocaleString("en-US")} characters (with what it imports), too many to show here: read it before you start.`);
      return;
    }
    const intro = isOwn
      ? `Your standing instructions, from ${ownName} as it is now.`
      : isProject
        ? `This project's instructions, from ${FILE} in the working folder as it is now; they come first where they differ from yours.`
        : `Instructions from ${name} as it is now.`;
    lines.push(`${intro} Follow them:`, `----- ${name} -----`, text.replace(/\s+$/, ""), `----- end of ${name} -----`);
  });

  const skillsIndex = formatSkillsIndex(skillsDir, skills, home, work);
  if (skillsIndex) lines.push(skillsIndex);
  return lines.join("\n");
}

/** Which instruction files exist and are readable right now, for the lines the server prints when it starts. */
export async function instructionFilesThere(
  work: string,
  home = homedir(),
  instructionFilePaths?: readonly string[],
): Promise<string[]> {
  const rawPaths = instructionFilePaths === undefined ? [join(home, HOME_DIR, FILE), join(work, FILE)] : instructionFilePaths;
  const found: string[] = [];
  const seenReal = new Set<string>();
  for (const raw of rawPaths) {
    const p = instructionFilePaths === undefined ? raw : resolveInstructionPath(raw, home, work);
    if (!p) continue;
    const key = await realpath(p).catch(() => p);
    if (seenReal.has(key)) continue;
    seenReal.add(key);
    if ((await instructionFile(p)) !== undefined) found.push(p);
  }
  return found;
}
