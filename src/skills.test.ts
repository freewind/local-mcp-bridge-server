import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { formatSkillsIndex, loadSkillsIndex, parseSkillFrontmatter, resolveSkillsDir } from "./skills.ts";

const WIN = process.platform === "win32";
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "gmbs-skills-")));
after(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

describe("skills frontmatter", () => {
  it("extracts name and description from single-line, quoted, block scalar, and multiline YAML", () => {
    assert.deepEqual(parseSkillFrontmatter("---\nname: ast-grep\ndescription: Structural search\n---\n# Body\n"), {
      name: "ast-grep",
      description: "Structural search",
    });
    assert.deepEqual(parseSkillFrontmatter('\uFEFF---\r\nname: "quoted"\r\ndescription: \'It\'\'s fine: colons work\'\r\n---\r\n'), {
      name: "quoted",
      description: "It's fine: colons work",
    });
    assert.deepEqual(
      parseSkillFrontmatter("---\nname: folded\ndescription: >\n  Line one\n  line two\n---\n"),
      { name: "folded", description: "Line one line two" },
    );
    assert.deepEqual(
      parseSkillFrontmatter("---\nname: wrapped\ndescription: First part\n  second part\n---\n"),
      { name: "wrapped", description: "First part second part" },
    );
    assert.deepEqual(parseSkillFrontmatter("# No frontmatter\n"), {});
  });
});

describe("skills directory index", () => {
  it("resolves ~ and relative paths", () => {
    assert.equal(resolveSkillsDir("~/.agents/skills", "/Users/alice", "/work"), join("/Users/alice", ".agents", "skills"));
    assert.equal(resolveSkillsDir("local-skills", "/Users/alice", "/work"), join("/work", "local-skills"));
  });

  it("loads skills sorted by folder, follows symlinks, and skips hidden or non-skill entries", async () => {
    const home = join(dir, "home");
    write("home/.agents/skills/zeta/SKILL.md", "---\nname: zeta\ndescription: Last skill\n---\n");
    write("home/.agents/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: First skill\n---\n");
    write("home/.agents/skills/.hidden/SKILL.md", "---\nname: hidden\ndescription: Ignored\n---\n");
    write("home/.agents/skills/.DS_Store", "junk");
    mkdirSync(join(home, ".agents", "skills", "empty-dir"), { recursive: true });

    if (!WIN) {
      write("external-skill/SKILL.md", "---\nname: linked\ndescription: Linked skill\n---\n");
      symlinkSync(join(dir, "external-skill"), join(home, ".agents", "skills", "linked"));
      symlinkSync(join(dir, "does-not-exist"), join(home, ".agents", "skills", "broken-link"));
    }

    const skills = await loadSkillsIndex("~/.agents/skills", home, dir);
    assert.deepEqual(
      skills.map((s) => s.folder),
      WIN ? ["alpha", "zeta"] : ["alpha", "linked", "zeta"],
    );
    const formatted = formatSkillsIndex("~/.agents/skills", skills, home, dir);
    assert.match(formatted, /^Available skills \(\d+ in ~\/\.agents\/skills; read ~\/\.agents\/skills\/<name>\/SKILL\.md with read_file when a task matches one\):/);
    assert.ok(formatted.includes("- alpha: First skill"));
    if (!WIN) assert.ok(formatted.includes("- linked: Linked skill"));
    assert.ok(formatted.includes("- zeta: Last skill"));
  });

  it("returns empty list for a missing directory and truncates safely at maxChars", async () => {
    assert.deepEqual(await loadSkillsIndex(join(dir, "missing"), dir, dir), []);
    const many = Array.from({ length: 10 }, (_, i) => ({ folder: `skill-${i}`, name: `skill-${i}`, description: "x".repeat(40) }));
    const cut = formatSkillsIndex("~/.agents/skills", many, dir, dir, 280);
    assert.match(cut, /\.\.\. \(\d+ more skills in ~\/\.agents\/skills; use list_directory to see all\)$/);
  });
});
