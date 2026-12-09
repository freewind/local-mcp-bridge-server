// Global skills index for MCP instructions: scans <skillsDir>/*/SKILL.md, reads YAML frontmatter
// metadata (name, description), and formats a compact list so the AI knows which skills exist and where
// to read each one with read_file.

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_SKILLS_DIR } from "./config.ts";

/** Maximum SKILL.md size to inspect for frontmatter. */
const READ_LIMIT = 1024 * 1024;
/** Soft cap for the formatted skills index so instructions stay bounded even with huge skill collections. */
export const SKILLS_CHARS = 100_000;

export interface SkillMeta {
  /** Folder name under the skills directory (determines `<skillsDir>/<folder>/SKILL.md`). */
  folder: string;
  /** Frontmatter `name`, falling back to `folder`. */
  name: string;
  /** Frontmatter `description` collapsed onto one line. */
  description: string;
}

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** Expands `~` against `home`, or resolves a relative `skillsDir` against `work`. */
export function resolveSkillsDir(skillsDir = DEFAULT_SKILLS_DIR, home = homedir(), work = process.cwd()): string {
  const s = skillsDir.trim();
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) return join(home, s.slice(2));
  return isAbsolute(s) ? s : resolve(work, s);
}

/** Formats a path with `~` when it sits inside `home`. */
export function displayPath(path: string, home = homedir()): string {
  return inside(home, path) ? `~/${relative(home, path).replace(/\\/g, "/")}` : path;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\ntr])/g, (_, ch: string) => ({ '"': '"', "\\": "\\", n: "\n", t: "\t", r: "\r" })[ch] ?? ch);
  }
  return value;
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Extracts top-level `name` and `description` from YAML frontmatter (`--- ... ---`), supporting quoted
 * single-line strings, YAML block scalars (`|`, `>`), and indented multi-line continuations.
 */
export function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((line, i) => i > 0 && (line.trim() === "---" || line.trim() === "..."));
  if (end === -1) return {};
  const fm = lines.slice(1, end);
  const out: { name?: string; description?: string } = {};

  for (let i = 0; i < fm.length; i++) {
    const match = /^(name|description)\s*:\s*(.*)$/.exec(fm[i]);
    if (!match) continue;
    const key = match[1] as "name" | "description";
    const rest = match[2].trim();

    if (/^[|>][+-]?\d*$/.test(rest) || rest === "") {
      const collected: string[] = [];
      let indent = -1;
      while (i + 1 < fm.length) {
        const next = fm[i + 1];
        if (!next.trim()) {
          collected.push("");
          i++;
          continue;
        }
        const m = /^(\s+)(.*)$/.exec(next);
        if (!m) break;
        if (indent === -1) indent = m[1].length;
        if (m[1].length < indent) break;
        collected.push(next.slice(indent));
        i++;
      }
      const val = collapse(collected.join(" "));
      if (val) out[key] = val;
      continue;
    }

    const parts = [unquote(rest)];
    while (i + 1 < fm.length && /^\s+\S/.test(fm[i + 1])) {
      i++;
      parts.push(fm[i].trim());
    }
    const val = collapse(parts.join(" "));
    if (val) out[key] = val;
  }
  return out;
}

/** Scans `<skillsDir>/<name>/SKILL.md` (following directory symlinks) and returns metadata sorted by folder name. */
export async function loadSkillsIndex(skillsDir = DEFAULT_SKILLS_DIR, home = homedir(), work = process.cwd()): Promise<SkillMeta[]> {
  const root = resolveSkillsDir(skillsDir, home, work);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const found = await Promise.all(
    entries
      .filter((e) => !e.name.startsWith("."))
      .map(async (e): Promise<SkillMeta | undefined> => {
        const dir = join(root, e.name);
        const dirInfo = await stat(dir).catch(() => null);
        if (!dirInfo?.isDirectory()) return undefined;
        const skillFile = join(dir, "SKILL.md");
        const fileInfo = await stat(skillFile).catch(() => null);
        if (!fileInfo?.isFile() || fileInfo.size > READ_LIMIT) return undefined;
        const buf = await readFile(skillFile).catch(() => null);
        if (!buf || buf.subarray(0, 8192).includes(0)) return undefined;
        const meta = parseSkillFrontmatter(buf.toString("utf8"));
        return {
          folder: e.name,
          name: meta.name || e.name,
          description: meta.description || "",
        };
      }),
  );

  return found.filter((s): s is SkillMeta => s !== undefined).sort((a, b) => a.folder.localeCompare(b.folder, "en"));
}

/** Formats the skills index block for MCP instructions, returning `""` when `skills` is empty. */
export function formatSkillsIndex(skillsDir: string, skills: SkillMeta[], home = homedir(), work = process.cwd(), maxChars = SKILLS_CHARS): string {
  if (!skills.length) return "";
  const dir = displayPath(resolveSkillsDir(skillsDir, home, work), home);
  const header = `Available skills (${skills.length} in ${dir}; read ${dir}/<name>/SKILL.md with read_file when a task matches one):`;
  const lines = [header];
  let used = header.length;

  for (let i = 0; i < skills.length; i++) {
    const s = skills[i];
    const label = s.name && s.name !== s.folder ? `${s.folder} (${s.name})` : s.folder;
    const line = s.description ? `- ${label}: ${s.description}` : `- ${label}`;
    const note = `... (${skills.length - i} more skills in ${dir}; use list_directory to see all)`;
    if (used + 1 + line.length + 1 + note.length > maxChars && i > 0) {
      lines.push(note);
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }
  return lines.join("\n");
}
