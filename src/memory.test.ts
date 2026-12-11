import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { FILE_CHARS, findImports, instructionFile, instructionFilesThere, instructionNote } from "./memory.ts";

const WIN = process.platform === "win32";
// the real path, as the system gives it: imports are held to the real folder of the first file (/var is a link to
// /private/var on macOS, and the temp folder of Windows comes with a short name, RUNNER~1)
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "gmbs-memory-")));
after(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

describe("imports of an instruction file", () => {
  it("are paths after an @ at the start or after white space, starting with a dot, a slash or a letter", () => {
    const paths = (text: string) => findImports(text).map((i) => i.path);
    assert.deepEqual(paths("@./a.md and @../b.md\n@/abs/c.md\t@docs/d.md"), ["./a.md", "../b.md", "/abs/c.md", "docs/d.md"]);
    // an address, a decorator of another word, a number, an @ alone
    assert.deepEqual(paths("me@example.com x@./a.md @1st @ @-x"), []);
    // in code, between as many backticks as open it
    assert.deepEqual(paths("`@./inline.md` and ``a ` @./two.md``\n```\n@./fenced.md\n```\n@./real.md"), ["./real.md"]);
    const [imp] = findImports("see @./a.md now");
    assert.deepEqual([imp.start, imp.end], [4, 11]);
  });

  it("are replaced by the files they name, relative to the file that holds them, also inside those", async () => {
    write("p1/sub/deep.md", "deep text");
    write("p1/sub/part.md", "part with @./deep.md inside");
    const root = write("p1/GEMINI.md", "Top.\n@./sub/part.md\nEnd.\n");
    assert.equal(
      await instructionFile(root),
      "Top.\n<!-- Imported from: ./sub/part.md -->\npart with <!-- Imported from: ./deep.md -->\ndeep text\n<!-- End of import from: ./deep.md --> inside\n<!-- End of import from: ./sub/part.md -->\nEnd.\n",
    );
  });

  it("take a file once, and stop five files deep", async () => {
    write("p2/a.md", "A @./b.md");
    write("p2/b.md", "B @./a.md @./GEMINI.md");
    assert.equal(
      await instructionFile(write("p2/GEMINI.md", "@./a.md\n@./a.md")),
      "<!-- Imported from: ./a.md -->\nA <!-- Imported from: ./b.md -->\nB <!-- File already processed: ./a.md --> <!-- File already processed: ./GEMINI.md -->\n<!-- End of import from: ./b.md -->\n<!-- End of import from: ./a.md -->\n<!-- File already processed: ./a.md -->",
    );
    for (let i = 1; i <= 6; i++) write(`p3/n${i}.md`, i < 6 ? `${i} @./n${i + 1}.md` : "6");
    const deep = (await instructionFile(write("p3/GEMINI.md", "@./n1.md"))) ?? "";
    assert.ok(deep.includes("5 @./n6.md"), deep);
    assert.ok(!deep.includes("Imported from: ./n6.md"), deep);
  });

  it("say so when a path names no file, and leave a word that is no path as written", async () => {
    assert.equal(
      await instructionFile(write("p4/GEMINI.md", "@./missing.md, ask @alice or @docs/none.md; see https://x.test and @https://x.test/a.md")),
      "<!-- Import failed: ./missing.md, - no such file --> ask @alice or <!-- Import failed: docs/none.md; - no such file --> see https://x.test and <!-- Import failed: https://x.test/a.md - not a path -->",
    );
    // a folder, and a file that is not text
    mkdirSync(join(dir, "p4", "folder"));
    writeFileSync(join(dir, "p4", "bin.dat"), Buffer.from([1, 0, 2]));
    assert.equal(await instructionFile(write("p4/GEMINI.md", "@./folder @./bin.dat")), "<!-- Import failed: ./folder - not a file --> <!-- Import failed: ./bin.dat - not a text file -->");
  });

  it("reach only into the folder of the first file, links followed", async () => {
    write("secret.txt", "the key");
    write("p5/inner/ok.md", "inner @../../secret.txt");
    const root = write("p5/GEMINI.md", "@../secret.txt @./inner/ok.md");
    const out = (await instructionFile(root)) ?? "";
    assert.ok(!out.includes("the key"), out);
    assert.equal(out.split(`outside ${join(dir, "p5")} -->`).length - 1, 2, out);
    if (!WIN) {
      symlinkSync(join(dir, "secret.txt"), join(dir, "p5", "link.md"));
      const linked = (await instructionFile(write("p5/GEMINI.md", "@./link.md"))) ?? "";
      assert.match(linked, /^<!-- Import failed: \.\/link\.md - outside /);
    }
  });

  it("is not there when the file is missing, empty or a folder", async () => {
    assert.equal(await instructionFile(join(dir, "none", "GEMINI.md")), undefined);
    assert.equal(await instructionFile(write("p6/GEMINI.md", " \n")), undefined);
    assert.equal(await instructionFile(join(dir, "p6")), undefined);
  });
});

describe("what the AI is told about its own folder", () => {
  const FOLDER =
    "Your own folder on my computer is ~/.gemini: your standing instructions are in ~/.gemini/GEMINI.md, your global skills in ~/.agents/skills " +
    "(a folder for each skill, whose SKILL.md says when and how to use it). " +
    "In the working folder, GEMINI.md and .gemini/skills (where there are) are that project's own instructions and skills, and come first where they differ from yours.";

  it("names the folders, and nothing more when there are no files or they are turned off", async () => {
    const home = join(dir, "home0");
    const work = join(dir, "work0");
    mkdirSync(home);
    mkdirSync(work);
    assert.equal(await instructionNote(work, true, home), FOLDER);
    write("home0/.gemini/GEMINI.md", "Answer in Korean.\n");
    write("home0/.agents/skills/demo/SKILL.md", "---\nname: demo\ndescription: Demo skill.\n---\nBody\n");
    assert.equal(await instructionNote(work, false, home), FOLDER);
    assert.match(await instructionNote(work, true, home), /Available skills \(1 in ~\/\.agents\/skills; read ~\/\.agents\/skills\/<name>\/SKILL\.md when a task matches one\):\n- demo: Demo skill\.$/);
    assert.deepEqual(await instructionFilesThere(work, home), [join(home, ".gemini", "GEMINI.md")]);
  });

  it("gives the two instruction files as they are now, each between two lines that name it", async () => {
    const home = join(dir, "home1");
    const work = join(dir, "work1");
    write("home1/.gemini/GEMINI.md", "Answer in Korean.\n\n");
    write("work1/GEMINI.md", "Run npm test before you say it works.\n@./docs/style.md\n");
    write("work1/docs/style.md", "Two spaces.");
    assert.equal(
      await instructionNote(work, true, home),
      [
        FOLDER,
        "Your standing instructions, from ~/.gemini/GEMINI.md as it is now. Follow them:",
        "----- ~/.gemini/GEMINI.md -----",
        "Answer in Korean.",
        "----- end of ~/.gemini/GEMINI.md -----",
        "This project's instructions, from GEMINI.md in the working folder as it is now; they come first where they differ from yours. Follow them:",
        "----- GEMINI.md in the working folder -----",
        "Run npm test before you say it works.\n<!-- Imported from: ./docs/style.md -->\nTwo spaces.\n<!-- End of import from: ./docs/style.md -->",
        "----- end of GEMINI.md in the working folder -----",
      ].join("\n"),
    );
    assert.deepEqual(await instructionFilesThere(work, home), [join(home, ".gemini", "GEMINI.md"), join(work, "GEMINI.md")]);
    // as they are now: read again each time
    write("home1/.gemini/GEMINI.md", "Answer in French.");
    assert.match(await instructionNote(work, true, home), /\nAnswer in French\.\n/);
  });

  it("only names a file that is too long with what it imports, and gives one file once", async () => {
    const home = join(dir, "home2");
    write("home2/.gemini/GEMINI.md", `@./big.md\n`);
    write("home2/.gemini/big.md", "x".repeat(FILE_CHARS));
    const note = await instructionNote(join(dir, "nowhere"), true, home);
    assert.match(note, /\n~\/\.gemini\/GEMINI\.md has 20,0\d\d characters \(with what it imports\), too many to show here: read it before you start\.$/);
    assert.ok(!note.includes("xxxx"), note.slice(0, 600));
    // started in Gemini's own folder: its file is not the project's too
    write("home2/.gemini/GEMINI.md", "Mine.");
    const once = await instructionNote(join(home, ".gemini"), true, home);
    assert.equal(once.split("Mine.").length - 1, 1, once);
    assert.ok(!once.includes("in the working folder -----"), once);
  });

  it("supports configured instructionFilePaths, empty list, and customInstructions", async () => {
    const home = join(dir, "home3");
    const work = join(dir, "work3");
    write("home3/standing.md", "Standing rule.\n");
    write("work3/AGENTS.md", "Project rule.\n");
    const offWithCustom = await instructionNote(work, false, home, undefined, ["AGENTS.md"], "Be concise.");
    assert.match(offWithCustom, /----- custom instructions -----\nBe concise\.\n----- end of custom instructions -----$/);
    assert.doesNotMatch(offWithCustom, /Project rule\./);
    const customNote = await instructionNote(work, true, home, undefined, ["~/standing.md", "AGENTS.md", join(work, "AGENTS.md")], "Be concise.");
    assert.match(customNote, /----- custom instructions -----\nBe concise\./);
    assert.match(customNote, /Instructions from ~\/standing\.md as it is now\. Follow them:\n----- ~\/standing\.md -----\nStanding rule\./);
    assert.equal(customNote.split("Project rule.").length - 1, 1);
    assert.deepEqual(await instructionFilesThere(work, home, ["~/standing.md", "AGENTS.md", "missing.md"]), [
      join(home, "standing.md"),
      join(work, "AGENTS.md"),
    ]);
    const emptyNote = await instructionNote(work, true, home, undefined, []);
    assert.doesNotMatch(emptyNote, /Standing rule\.|Project rule\./);
  });
});
