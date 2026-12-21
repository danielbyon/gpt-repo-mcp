import { afterEach, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkCliReferences, checkReferenceLinks } from "../check-skill-consistency.mjs";

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "skill-consistency-"));
  roots.push(root);
  const skillDir = join(root, "plugins/gpt-repo-mcp/skills/gpt-repo-mcp");
  mkdirSync(join(skillDir, "references"), { recursive: true });
  return { root, skillDir };
}

test("reference links stay inside the packaged references directory", () => {
  const { root, skillDir } = fixtureRoot();
  writeFileSync(join(skillDir, "references/valid.md"), "content");
  writeFileSync(join(root, "README.md"), "checkout-only file");
  writeFileSync(join(skillDir, "SKILL.md"), "[valid](references/valid.md) [escape](references/../../../../../README.md)");

  const failures = [];
  checkReferenceLinks(root, failures);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatch(/outside references/);
});

test("CLI flags are checked against the command that accepts them", () => {
  const { root, skillDir } = fixtureRoot();
  mkdirSync(join(root, "src/cli"), { recursive: true });
  writeFileSync(join(root, "src/cli/connect-gpt.ts"), readFileSync("src/cli/connect-gpt.ts", "utf8"));
  writeFileSync(join(skillDir, "SKILL.md"), "`gpt-repo doctor --allow-non-git`");

  const failures = [];
  checkCliReferences(root, failures);
  expect(failures.some((failure) => /--allow-non-git is not valid for doctor/.test(failure))).toBe(true);

  writeFileSync(join(skillDir, "SKILL.md"), "`gpt-repo add --allow-non-git`");
  const validFailures = [];
  checkCliReferences(root, validFailures);
  expect(validFailures).toHaveLength(0);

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
  expect(sharedFlagFailures).toEqual([]);

  writeFileSync(join(skillDir, "SKILL.md"), "`gpt-repo doctor --allow-non-git --config /tmp/repo-config`");
  const scopedFailures = [];
  checkCliReferences(root, scopedFailures);
  expect(scopedFailures.some((failure) => /--allow-non-git is not valid for doctor/.test(failure))).toBe(true);
});
