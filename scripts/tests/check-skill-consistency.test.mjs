import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkCliReferences, checkToolNames } from "../check-skill-consistency.mjs";

const referenceFiles = [
  "references/discovery-and-identity.md",
  "references/registration.md",
  "references/activation-and-recovery.md",
  "references/repository-operations.md",
  "references/troubleshooting.md",
];
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(skillText, { registrySource, cliSource } = {}) {
  const root = mkdtempSync(join(tmpdir(), "skill-consistency-"));
  roots.push(root);
  const skillDir = join(root, "plugins/gpt-repo-mcp/skills/gpt-repo-mcp");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), skillText);
  for (const reference of referenceFiles) {
    const path = join(skillDir, reference);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }

  const cliPath = join(root, "src/cli/connect-gpt.ts");
  mkdirSync(join(root, "src/cli"), { recursive: true });
  writeFileSync(cliPath, cliSource ?? [
    "const usage = [",
    '  "  gpt-repo doctor",',
    '  "  gpt-repo config reload",',
    '].join("\\n");',
    'if (command.name === "doctor") { return; }',
    'if (args[0] !== "config") { throw new Error("unknown command"); }',
    'if (args[1] === "reload") { return; }',
  ].join("\n"));

  if (registrySource !== undefined) {
    const registryPath = join(root, "src/tools/registry.ts");
    mkdirSync(join(root, "src/tools"), { recursive: true });
    writeFileSync(registryPath, registrySource);
  }
  return root;
}

describe("skill consistency command and tool extraction", () => {
  it("rejects unknown nested config commands", () => {
    const root = makeRoot("Use connect-gpt config misspelled.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI command config misspelled");
  });

  it("does not treat a config subcommand as a top-level command", () => {
    const root = makeRoot("Use connect-gpt reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI command reload");
  });

  it("accepts an exact documented config command path", () => {
    const root = makeRoot("Use connect-gpt config reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it("normalizes repeated spaces in a documented command path", () => {
    const root = makeRoot("Use connect-gpt config  reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it("normalizes a wrapped documented command path", () => {
    const root = makeRoot("Use connect-gpt config\n  reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it("does not treat a paragraph break as command whitespace", () => {
    const root = makeRoot("Use connect-gpt config\n\n reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("skill references unknown CLI command");
  });

  it("fails closed when CLI source is missing", () => {
    const root = makeRoot("Use connect-gpt doctor.\n");
    rmSync(join(root, "src/cli/connect-gpt.ts"));
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain(
      "CLI source is missing; skill command references were not checked",
    );
  });

  it("fails closed when no CLI command paths can be extracted", () => {
    const root = makeRoot("Use connect-gpt doctor.\n");
    writeFileSync(join(root, "src/cli/connect-gpt.ts"), "const cli = unavailable;");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("CLI command-path extraction found no commands");
  });

  it("does not accept a command path found only in a comment", () => {
    const root = makeRoot("Use connect-gpt phantom.\n", {
      cliSource: [
        'const usage = ["  gpt-repo doctor"].join("\\n");',
        '// if (command.name === "phantom") { return; }',
      ].join("\n"),
    });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI command phantom");
  });

  it("fails closed when the canonical MCP registry cannot be extracted", () => {
    const root = makeRoot("Use `repo_real_tool`.\n", {
      registrySource: "export const CANONICAL_TOOL_ORDER = getToolNames();",
    });
    const failures = [];

    checkToolNames(root, failures);

    expect(failures).toContain(
      "canonical MCP tool names could not be extracted; skill references were not checked",
    );
  });

  it("does not accept a tool name found only in an array comment", () => {
    const root = makeRoot("Use `repo_phantom_tool`.\n", {
      registrySource: [
        "export const CANONICAL_TOOL_ORDER = [",
        '  "repo_real_tool",',
        '  // "repo_phantom_tool",',
        "] as const;",
      ].join("\n"),
    });
    const failures = [];

    checkToolNames(root, failures);

    expect(failures).toContain("skill references unknown MCP tool repo_phantom_tool");
  });

  it("fails when the canonical MCP registry is missing", () => {
    const root = makeRoot("Use `repo_real_tool`.\n");
    const failures = [];

    checkToolNames(root, failures);

    expect(failures).toContain(
      "canonical MCP tool registry is missing; skill references were not checked",
    );
  });
});
