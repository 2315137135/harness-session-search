import test from "node:test";
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundledSkillDirectory,
  installSkill,
  showSkill,
} from "../src/skill.js";

test("bundled skill installs references, preserves edits and supports explicit upgrades", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sess-skill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "skills", "sess");
  assert.match(showSkill(), /^---\nname: sess\n/);
  assert.equal(installSkill({ directory }).changed, true);
  assert.equal(readFileSync(join(directory, "SKILL.md"), "utf8"), showSkill());
  assert.match(
    readFileSync(join(directory, "references", "operations.md"), "utf8"),
    /sess index/,
  );
  assert.equal(installSkill({ directory }).changed, false);
  writeFileSync(join(directory, "SKILL.md"), "custom skill");
  assert.throws(() => installSkill({ directory }), /--force/);
  assert.equal(
    readFileSync(join(directory, "SKILL.md"), "utf8"),
    "custom skill",
  );
  assert.equal(installSkill({ directory, force: true }).changed, true);
  assert.equal(readFileSync(join(directory, "SKILL.md"), "utf8"), showSkill());
});

test("install replaces matching and broken symlinks without changing their targets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sess-skill-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "sess");
  const original = showSkill();
  symlinkSync(bundledSkillDirectory(), directory, "dir");
  assert.equal(installSkill({ directory }).changed, true);
  assert.equal(lstatSync(directory).isSymbolicLink(), false);
  assert.equal(showSkill(), original);
  rmSync(directory, { recursive: true });
  symlinkSync(join(root, "missing"), directory, "dir");
  assert.throws(() => installSkill({ directory }), /--force/);
  installSkill({ directory, force: true });
  assert.equal(lstatSync(directory).isDirectory(), true);
});
