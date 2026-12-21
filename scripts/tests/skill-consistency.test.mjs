import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkCliReferences, checkReferenceLinks } from "../check-skill-consistency.mjs";

function fixtureRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "skill-consistency-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillDir = join(root, "plugins/gpt-repo-mcp/skills/gpt-repo-mcp");
  mkdirSync(join(skillDir, "references"), { recursive: true });
  return { root, skillDir };
}

test("reference links stay inside the packaged references directory", (t) => {
  const { root, skillDir } = fixtureRoot(t);
  writeFileSync(join(skillDir, "references/valid.md"), "content");
  writeFileSync(join(root, "README.md"), "checkout-only file");
  writeFileSync(join(skillDir, "SKILL.md"), "[valid](references/valid.md) [escape](references/../../../../../README.md)");

  const failures = [];
  checkReferenceLinks(root, failures);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /outside references/);
});

test("CLI flags are checked against the command that accepts them", (t) => {
  const { root, skillDir } = fixtureRoot(t);
  mkdirSync(join(root, "src/cli"), { recursive: true });
  writeFileSync(join(root, "src/cli/connect-gpt.ts"), readFileSync("src/cli/connect-gpt.ts", "utf8"));
  writeFileSync(join(skillDir, "SKILL.md"), "`gpt-repo doctor --allow-non-git`");

  const failures = [];
  checkCliReferences(root, failures);
  assert.ok(failures.some((failure) => /--allow-non-git is not valid for doctor/.test(failure)));

  writeFileSync(join(skillDir, "SKILL.md"), "`gpt-repo add --allow-non-git`");
  const validFailures = [];
  checkCliReferences(root, validFailures);
  assert.equal(validFailures.length, 0);

  writeFileSync(join(skillDir, "SKILL.md"), [
    "`gpt-repo add --instance 123 --config /tmp/repo-config`",
    "`gpt-repo remove repo-id --instance 123 --config /tmp/repo-config`",
    "`gpt-repo config status --instance 123 --config /tmp/repo-config`",
    "`gpt-repo config reload --instance 123 --config /tmp/repo-config`",
    "`connect-gpt config status --instance 123 --config /tmp/repo-config`",
    "`gpt-repo doctor --config /tmp/repo-config`",
  ].join("\n"));
  const sharedFlagFailures = [];
  checkCliReferences(root, sharedFlagFailures);
  assert.deepEqual(sharedFlagFailures, []);

  writeFileSync(join(skillDir, "SKILL.md"), "`gpt-repo doctor --allow-non-git --config /tmp/repo-config`");
  const scopedFailures = [];
  checkCliReferences(root, scopedFailures);
  assert.ok(scopedFailures.some((failure) => /--allow-non-git is not valid for doctor/.test(failure)));
});
