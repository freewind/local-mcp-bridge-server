// The server's settings file: port, token, which built-in tools are on, and the MCP servers to pass through.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { NAME } from "./name.ts";

export type UpstreamConfig = (
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> }
) & { disabled?: boolean };

/** The built-in tools, by the name each has in the tool list. Which of them are on is the config's `tools`. */
export const BUILTIN_TOOLS = ["run_command", "read_file", "edit_file", "list_directory", "write_file", "DisplayMessage"] as const;
export type BuiltinName = (typeof BUILTIN_TOOLS)[number];
/** Every built-in tool by name: `on` is false only where the config says so. */
export type ToolSwitches = Record<BuiltinName, boolean>;

export const DEFAULT_PORT = 7341;
export const DEFAULT_SKILLS_DIR = "~/.agents/skills";
export const DEFAULT_INSTRUCTION_FILE_PATHS = ["~/.gemini/GEMINI.md", "GEMINI.md"] as const;

export interface Config {
  port: number;
  token: string;
  workDir?: string;
  tools: ToolSwitches;
  /** Folder of global skills (each at `<skillsDir>/<name>/SKILL.md`). */
  skillsDir?: string;
  /** Whether instruction files and skills index are included in MCP initialize instructions. */
  instructionFiles?: boolean;
  /** Explicit instruction file paths (~, absolute, or relative to workDir). */
  instructionFilePaths?: string[];
  /** Optional custom system instructions appended in MCP initialize. */
  customInstructions?: string;
  /** Same shape as the "mcpServers" of other MCP clients, so that an existing list can be copied in. */
  mcpServers: Record<string, UpstreamConfig>;
}

/** Where the config file is when no --config is given. */
export function defaultConfigPath(): string {
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), NAME, "config.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), NAME, "config.json");
}

export function validPort(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks what the user wrote, and says where it is wrong: a server must not start on a guess. */
function check(raw: Record<string, unknown>, path: string): void {
  const bad = (what: string) => {
    throw new Error(`${path}: ${what}`);
  };
  if (raw.port !== undefined && !validPort(raw.port)) bad(`"port" must be a number from 1 to 65535, not ${JSON.stringify(raw.port)}`);
  if (raw.token !== undefined && typeof raw.token !== "string") bad('"token" must be a string');
  if (raw.workDir !== undefined && typeof raw.workDir !== "string") bad('"workDir" must be a string');
  if (raw.tools !== undefined) {
    if (!isRecord(raw.tools)) bad(`"tools" must be an object like {${BUILTIN_TOOLS.map((n) => `"${n}": true`).join(", ")}}`);
    for (const [k, v] of Object.entries(raw.tools as Record<string, unknown>)) {
      if (!(BUILTIN_TOOLS as readonly string[]).includes(k)) bad(`"tools.${k}" is not a tool of this server (${BUILTIN_TOOLS.join(", ")})`);
      if (typeof v !== "boolean") bad(`"tools.${k}" must be true or false`);
    }
  }
  if (raw.skillsDir !== undefined && (typeof raw.skillsDir !== "string" || !raw.skillsDir.trim())) {
    bad('"skillsDir" must be a non-empty string');
  }
  if (raw.instructionFiles !== undefined && typeof raw.instructionFiles !== "boolean") {
    bad('"instructionFiles" must be true or false');
  }
  if (
    raw.instructionFilePaths !== undefined &&
    !(Array.isArray(raw.instructionFilePaths) && raw.instructionFilePaths.every((p) => typeof p === "string"))
  ) {
    bad('"instructionFilePaths" must be a list of strings');
  }
  if (raw.customInstructions !== undefined && typeof raw.customInstructions !== "string") {
    bad('"customInstructions" must be a string');
  }
  if (raw.mcpServers !== undefined) {
    if (!isRecord(raw.mcpServers)) bad('"mcpServers" must be an object of named servers');
    for (const [name, s] of Object.entries(raw.mcpServers as Record<string, unknown>)) {
      if (!isRecord(s)) bad(`"mcpServers.${name}" must be an object`);
      const entry = s as Record<string, unknown>;
      if (typeof entry.command !== "string" && typeof entry.url !== "string") bad(`"mcpServers.${name}" needs "command" (a program to start) or "url"`);
      if (entry.args !== undefined && !(Array.isArray(entry.args) && entry.args.every((a) => typeof a === "string"))) bad(`"mcpServers.${name}.args" must be a list of strings`);
    }
  }
}

/**
 * Reads the file, filling in what is missing. The file is written only on the first run or with a new token;
 * keys the server does not know (notes, "$schema") stay in it. Only its owner may read it.
 */
export function loadConfig(path: string, opts: { newToken?: boolean } = {}): { config: Config; created: boolean; raw: Record<string, unknown> } {
  const created = !existsSync(path);
  let raw: Record<string, unknown> = {};
  if (!created) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isRecord(parsed)) throw new Error("the file must hold one JSON object");
      raw = parsed;
    } catch (e) {
      throw new Error(`Cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    check(raw, path);
  }
  const tools = isRecord(raw.tools) ? (raw.tools as Partial<ToolSwitches>) : {};
  const keepToken = typeof raw.token === "string" && raw.token.length >= 16 && !opts.newToken;
  const config: Config = {
    port: (raw.port as number | undefined) ?? DEFAULT_PORT,
    token: keepToken ? (raw.token as string) : randomBytes(24).toString("base64url"),
    ...(typeof raw.workDir === "string" && raw.workDir.trim() ? { workDir: raw.workDir.trim() } : {}),
    // a tool not named in the file is on
    tools: Object.fromEntries(BUILTIN_TOOLS.map((n) => [n, tools[n] !== false])) as ToolSwitches,
    skillsDir: typeof raw.skillsDir === "string" ? raw.skillsDir.trim() : DEFAULT_SKILLS_DIR,
    instructionFiles: raw.instructionFiles !== false,
    instructionFilePaths: Array.isArray(raw.instructionFilePaths)
      ? (raw.instructionFilePaths as string[]).map((p) => p.trim()).filter(Boolean)
      : [...DEFAULT_INSTRUCTION_FILE_PATHS],
    customInstructions: typeof raw.customInstructions === "string" ? raw.customInstructions : "",
    mcpServers: (raw.mcpServers ?? {}) as Config["mcpServers"],
  };
  if (created || !keepToken) saveConfig(path, { ...raw, ...config });
  else if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  return { config, created, raw };
}

function saveConfig(path: string, config: Config & Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}
