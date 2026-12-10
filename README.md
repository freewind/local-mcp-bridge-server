# local-mcp-bridge-server

The local MCP server for [Gemini MCP Bridge](https://github.com/somebodil/gemini-mcp-bridge), the Chrome extension that lets Gemini on the web ([gemini.google.com](https://gemini.google.com)) use the tools of your computer.

The extension runs in Chrome and cannot touch your computer by itself. This server is the part that can: it runs commands, reads and writes files, and passes calls through to the other MCP servers you list. The extension reaches it at `http://127.0.0.1:7341/mcp`, or at the address of the computer the server runs on.

```bash
cd myproject && npx local-mcp-bridge-server
```

The folder you start it in is its working folder: commands start there, and relative paths (below). Node.js 20 or later. The first start creates the config file with a random token, then prints what to enter in the extension's options:

```
local-mcp-bridge-server 0.12.0
  URL:    http://127.0.0.1:7341/mcp
  Token:  3q2-...
  Config: /home/you/.config/local-mcp-bridge-server/config.json (new)
  Perf:   /home/you/.config/local-mcp-bridge-server/perf.log (when the extension's performance log is on)
  Folder: /home/you/myproject (the working folder: commands start here, and relative paths)
  Tools:  run_command, read_file, edit_file, list_directory
  Told:   /home/you/.gemini/GEMINI.md (Gemini's instruction files go to the AI, with what they import)
  Skills: 12 skills in ~/.agents/skills (sent to the AI)
```

Leave the window open while you use the extension. Every request shows up there as it comes (see *Log* below).

## Tools

| Tool | What it does |
|---|---|
| `run_command` | Runs a command line with `bash -c` (`cmd.exe` on Windows; `$SHELL` only when there is no bash), with a time limit (60 s by default, at most 600 s). Returns the exit code, stdout and stderr. Output over 2,000 characters is also saved whole to a file (stdout and stderr as they came, readable only by you, deleted a day later), and the result names it under the exit code with its number of lines; past 100,000 characters, the result keeps that many of the start and of the end of each of stdout and stderr, and says how much of the middle it cut. Gemini is told to write bash syntax only. It writes new files with it too: a here-document (`cat > FILE <<'GMB_EOF'` ... `GMB_EOF`) writes each line as it is, and code in another language goes into a file this way and runs in the same command, one round instead of two. A command line over 100 KB runs from a temporary script file (Linux takes at most 128 KiB in one argument). Every call also takes `intent`: what the command is for, in one short sentence in Chinese. The server writes it to its log next to the command, and refuses a call without it. |
| `read_file` | Reads a text file, whole or some of its lines, each line as its number, a tab and the line. |
| `edit_file` | Changes part of a text file: replaces `old_string`, which has to appear once in it (or everywhere, with `replace_all`), with `new_string`, and returns the changed lines with two around them. When `old_string` is not there or appears more than once, it says so, with the lines where it does, and changes nothing. A file with CRLF line ends keeps them. |
| `list_directory` | Lists a folder (at most 1000 entries); links show as what they point to. |
| `write_file` | Writes a text file, or adds to its end. Missing folders are created. |

Paths may be absolute, start with `~` (your home folder), or be relative to the working folder, the folder the server was started in. Only the starting folder changes: `$HOME` and `~` stay your home folder. The server also tells Gemini, in its MCP instructions, your operating system, your home folder, the working folder and your shell, so that Gemini writes paths and commands that work, and that each `run_command` starts anew in the working folder (a `cd` does not carry over to the next call). It also tells Gemini that "the workspace", when you say it in the chat, is the working folder, that read_file's line numbers are not part of the file, to change part of a file with `edit_file` instead of writing it again, and where the whole output of a long command is; it names only the tools that are on. `read_file` and `list_directory` say that they only read (MCP's `readOnlyHint`): the extension runs such calls of one reply side by side. To work in another folder, start the server there: the extension tells the AI with a message soon after (it asks the server again once its list is half a minute old, or at once with its **Refresh**).

## Gemini's own folder and instruction files

The server tells the AI, in its MCP instructions, where Gemini's own folder on your computer is, the one its agent on the command line (Gemini CLI) uses, and where the project's own instructions and skills are: in the working folder. Where the two differ, the project's come first.

| Folder | Instructions | Skills | The project's, in the working folder |
|---|---|---|---|
| `~/.gemini` | `~/.gemini/GEMINI.md` | `~/.agents/skills` (configurable via `skillsDir`) | `GEMINI.md`, `.gemini/skills` |

The two instruction files themselves go along, as they are when a conversation starts (the server reads them each time a client says hello): the AI has them from the first message, without a call of its own. A file that is not there, or is empty, is left out. For global skills (`~/.agents/skills/<name>/SKILL.md` by default, or `skillsDir` in `config.json`), the server also reads each skill's frontmatter `name` and `description` on each `initialize` and sends a compact index so the AI can read any matching `SKILL.md` with `read_file`.

**Imports.** A file may pull in others with `@` and a path, as the Gemini CLI reads them:

```markdown
# My instructions
@./style.md
@docs/testing.md
```

- The `@` stands at the start of the file or after a space, a tab or a line break; the path runs to the next of those and starts with `.`, `/` or a letter. It is relative to the folder of the file that holds it.
- The imported file takes the place of the `@path`, between two comments that name it (`<!-- Imported from: ./style.md -->` ... `<!-- End of import from: ./style.md -->`). It may import files too, five files deep; a file is taken once.
- An `@` in code (between backticks) is no import. A word after an `@` that names no file stays as written (`@someone`); a path that names no file leaves `<!-- Import failed: ./x.md - no such file -->`.
- **An import reaches only into the folder of the first file**, links followed: the project's `GEMINI.md` into the working folder, yours into `~/.gemini`. These files go to the AI of a chat page, that is to its maker's servers, and the `GEMINI.md` of a project someone else wrote must not pull in a key from your home folder.
- A file that is over 20,000 characters with what it imports is only named, for the AI to read with the tools.

`--no-instruction-files` leaves the files out (the AI is still told where they are). The first lines the server prints say which files it found (`Told:`). Gemini MCP Bridge before 0.11.0 read the two files by itself: to it the server sends neither.

## Options

```
local-mcp-bridge-server [--port <n>] [--config <file>] [--skills-dir <dir>] [--no-instruction-files] [--new-token]
local-mcp-bridge-server token | perf-log
```

`token` shows the URL and the token again, `perf-log` the extension's performance log (below).

The config file is `~/.config/local-mcp-bridge-server/config.json` (on Windows `%APPDATA%\local-mcp-bridge-server\config.json`). Only your user can read it.

```json
{
  "port": 7341,
  "token": "…",
  "tools": { "run_command": true, "read_file": true, "edit_file": true, "list_directory": true, "write_file": true },
  "skillsDir": "~/.agents/skills",
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "other": { "url": "http://127.0.0.1:9000/mcp", "headers": { "Authorization": "Bearer …" } }
  }
}
```

The server writes this file only on the first start and with a new token; keys it does not know stay in it. A wrong value (a port that is not a number, a server without `command` or `url`, a tool that is not one of the five built-in ones) stops the start with a message that names it.

`tools` turns each built-in tool on or off by its name; a tool not named there is on. The server tells the AI only about the tools that are on.

`mcpServers` has the shape other MCP clients use, so an existing list can be copied in: stdio servers (`command`, `args`, `env`, `cwd`) and Streamable HTTP servers (`url`, `headers`). Their tools appear with the server's name in front, as `playwright__browser_navigate`. `"disabled": true` leaves one out. A server that stops is started again at its next call (after a short wait that grows while it keeps failing).

## Log

While it runs, the server writes to stdout each request as it comes, each step of the work, and the reply as it goes out, all under the number of the request. Something going wrong is a `WARN` or `ERROR` line at once: a tool that failed (with why), wrong arguments, a body that is not JSON (HTTP 400), any reply with an error status (with what it said), a refused request, a file tool still running after 5 seconds, a call the extension gave up on, a reply that had nowhere to go.

```
14:33:50.923 INFO  #1 ← tools/call run_command {"command":"mkdir -p /tmp/job && cat > /tmp/job/main.py <<'GMB_EOF' && python3 /tmp/job/main.py\nprint(\"hello\")\nGMB_EOF"} · 215 bytes from 127.0.0.1
14:33:50.929 INFO  #1 running with /bin/bash in /home/you, time limit 60 s: mkdir -p /tmp/job && cat > /tmp/job/main.py <<'GMB_EOF' && python3 /tmp/job/main.py print("hello") GMB_EOF
14:33:50.930 INFO  #1 started: process 49314
14:33:51.084 INFO  #1 run_command done (155 ms): 33 characters: exit code: 0 --- stdout --- hello
14:33:51.086 INFO  #1 → HTTP 200, 108 bytes, 164 ms
14:33:51.090 INFO  #2 ← tools/call read_file {} · 91 bytes from 127.0.0.1
14:33:51.090 ERROR #2 read_file failed (0 ms): "path" must be a string; it was nothing.
14:33:52.143 ERROR #8 the connection closed after 1011 ms, before the reply was sent: the extension gave up or went away
```

A string argument over 200 characters (the content of a file) shows as its start and its length; a result, as its length and its start.

## Performance log

When the extension's *Performance log* option is on (off by default; it is for finding out why a page is slow), the extension sends its lines to this server every ten seconds, and the server appends them to `perf.log` next to the config file. `local-mcp-bridge-server perf-log` shows the file. Past 1 MB it becomes `perf.log.1` and a new one begins. Only your user can read it.

The lines say which clicks, keys and frames took long on the page and how much of that time was the extension's own work, and every minute how much time the extension took. They carry names and numbers only, no text of the page. The same lines are on the extension's options page, with **Copy**.

## Safety

- The server listens on every address of the computer, not on `127.0.0.1` alone: a browser elsewhere reaches it too (on the host of a virtual machine through a forwarded port, through an SSH tunnel, on another computer of your network). It does not look at where a request comes from. It refuses a request unless both hold:
  - It carries the token: `Authorization: Bearer <token>`.
  - It has no `Origin`, or a `chrome-extension://` one. Web pages always send their own `Origin`.
- Whoever has the token can run commands as you. Keep it like a password. `--new-token` replaces it.
- The token is the only lock, and it travels unencrypted. On a network you do not trust (a café, a shared office), close the port to other computers with the firewall of your system, or send it through an SSH tunnel.
- The extension runs a call as soon as Gemini writes it, unless you set that tool to *Ask* there (Gemini MCP Bridge 0.12.0 and later; before, every call waited for your **Run**). What Gemini writes can come from a web page or a document it read ("prompt injection"): set `run_command` and `edit_file` (and `write_file`) to *Ask* in the extension unless you watch closely. `tools` in the config file turns the tools off on this side.
- Your instruction files go to the maker of the AI. The server sends `GEMINI.md` of `~/.gemini` and of the working folder to the client, which puts them into the chat (see [above](#geminis-own-folder-and-instruction-files)). Keep in them only what you would paste into the chat yourself, or start the server with `--no-instruction-files`.

## Development

```bash
npm install
npm run check   # types, lint, tests (tools, HTTP checks, pass-through servers, config, command line)
npm run smoke   # build, then run dist/cli.js as users do: --version, token, start, tools/list
npm start       # build and run dist/cli.js
```

## License

MIT
