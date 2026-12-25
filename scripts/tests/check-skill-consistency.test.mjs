import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import {
  checkCliReferences,
  checkSkillConsistency,
  checkToolNames,
} from "../check-skill-consistency.mjs";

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

function makeCompleteRoot(skillText = [
  "---",
  "name: gpt-repo-mcp",
  "description: checker fixture",
  "---",
  "<!-- activated-policy-identity -->",
  "Release SemVer: 1.2.3 (unreleased — checker fixture)",
].join("\n")) {
  const root = makeRoot(skillText, {
    registrySource: 'export const CANONICAL_TOOL_ORDER = ["repo_known_tool"] as const;',
  });
  const packageManifest = { name: "gpt-repo-mcp", version: "1.2.3" };
  writeFileSync(join(root, "package.json"), JSON.stringify(packageManifest));
  const pluginManifestPath = join(root, "plugins/gpt-repo-mcp/plugin.json");
  mkdirSync(dirname(pluginManifestPath), { recursive: true });
  writeFileSync(pluginManifestPath, JSON.stringify(packageManifest, null, 2) + "\n");
  const openaiYamlPath = join(
    root,
    "plugins/gpt-repo-mcp/skills/gpt-repo-mcp/agents/openai.yaml",
  );
  mkdirSync(dirname(openaiYamlPath), { recursive: true });
  writeFileSync(openaiYamlPath, "display_name: GPT Repo MCP\nshort_description: Test fixture\n");
  writeCodexCatalog(root, []);
  return root;
}

function setSkillReleaseMarkers(root, versions) {
  const skillPath = join(root, "plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md");
  const lines = readFileSync(skillPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("Release SemVer"));
  const identityLine = lines.indexOf("<!-- activated-policy-identity -->");
  if (identityLine < 0) throw new Error("Fixture is missing its activated policy marker.");
  lines.splice(identityLine + 1, 0, ...versions.map((version) => `Release SemVer: ${version}`));
  writeFileSync(skillPath, lines.join("\n"));
}

function writeCodexCatalog(root, plugins) {
  writeCodexCatalogText(root, JSON.stringify({
    name: "danielbyon-gpt-repo-mcp",
    interface: { displayName: "GPT Repo MCP" },
    plugins,
  }));
}

function writeCodexCatalogText(root, text) {
  const catalogPath = join(root, ".agents/plugins/marketplace.json");
  mkdirSync(dirname(catalogPath), { recursive: true });
  writeFileSync(catalogPath, text);
}

describe("skill consistency command and tool extraction", () => {
  it("accepts a reference link with a fragment when its file exists", () => {
    const root = makeCompleteRoot([
      "---",
      "name: gpt-repo-mcp",
      "description: checker fixture",
      "---",
      "See [troubleshooting](references/troubleshooting.md#diagnose-the-failure-layer).",
      "<!-- activated-policy-identity -->",
      "Release SemVer: 1.2.3 (unreleased — checker fixture)",
    ].join("\n"));

    expect(checkSkillConsistency(root)).toEqual([]);
  });

  it("still rejects a missing reference file when its link has a fragment", () => {
    const root = makeCompleteRoot([
      "---",
      "name: gpt-repo-mcp",
      "description: checker fixture",
      "---",
      "See [missing](references/missing.md#diagnose-the-failure-layer).",
      "<!-- activated-policy-identity -->",
      "Release SemVer: 1.2.3 (unreleased — checker fixture)",
    ].join("\n"));

    expect(checkSkillConsistency(root)).toContain(
      "SKILL.md links to a missing reference references/missing.md#diagnose-the-failure-layer",
    );
  });

  it("rejects plugin manifest formatting that version generation cannot preserve", () => {
    const root = makeCompleteRoot();
    const pluginManifestPath = join(root, "plugins/gpt-repo-mcp/plugin.json");
    const canonical = readFileSync(pluginManifestPath, "utf8");
    expect(canonical.endsWith("\n")).toBe(true);

    writeFileSync(pluginManifestPath, canonical.trimEnd());

    expect(checkSkillConsistency(root)).toContain(
      "plugin manifest must use canonical JSON formatting required for deterministic version generation",
    );
  });

  it("accepts canonical CRLF plugin manifest formatting", () => {
    const root = makeCompleteRoot();
    const pluginManifestPath = join(root, "plugins/gpt-repo-mcp/plugin.json");
    const canonical = readFileSync(pluginManifestPath, "utf8");
    writeFileSync(pluginManifestPath, canonical.replaceAll("\n", "\r\n"));

    expect(checkSkillConsistency(root)).toEqual([]);
  });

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

  it.each([
    ["valid lowercase command", "gpt-repo doctor.", null],
    ["valid lowercase config subcommand", "gpt-repo config status.", null],
    ["mixed-case command", "gpt-repo Doctor.", "skill references unknown CLI command Doctor"],
    ["mixed-case config subcommand", "gpt-repo config Status.", "skill references unknown CLI command config Status"],
    ["unknown mixed-case config subcommand", "gpt-repo config Stats.", "skill references unknown CLI command config Stats"],
    ["capitalized prose after the CLI name", "gpt-repo README.", null],
  ])("checks the exact spelling of each %s", (_label, skillText, expected) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    if (expected === null) {
      expect(failures).toEqual([]);
    } else {
      expect(failures).toContain(expected);
    }
  });

  it.each([
    ["prose after an isolated CLI name", "Install gpt-repo\n\nRead the installation guide.", null],
    ["lowercase command after a paragraph break", "Run gpt-repo\n\ndoctor.", "skill separates gpt-repo from a CLI command with a paragraph break"],
    ["mixed-case command after a paragraph break", "Run gpt-repo\n\nDoctor.", "skill separates gpt-repo from a CLI command with a paragraph break"],
    ["mixed-case config command after a paragraph break", "Run gpt-repo\n\nConfig status.", "skill separates gpt-repo from a CLI command with a paragraph break"],
    ["paragraph break inside a config command path", "Run gpt-repo\n\nconfig\n\nStatus.", "skill separates gpt-repo from a CLI command with a paragraph break"],
    ["mixed-case typo in a fenced example", [String.fromCharCode(96).repeat(3) + "sh", "gpt-repo", "", "Doctro", String.fromCharCode(96).repeat(3)].join("\n"), "skill separates gpt-repo from a CLI command with a paragraph break"],
    ["mixed-case typo after an explicit config option", "Run gpt-repo --config ./repo.yaml\n\nDoctro.", "skill separates gpt-repo from a CLI command with a paragraph break"],
    ["lowercase typo after an explicit config option", "Run gpt-repo --config ./repo.yaml\n\ndoctro.", "skill separates gpt-repo from a CLI command with a paragraph break"],
  ])("classifies %s before paragraph-break validation", (_label, skillText, expected) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    if (expected === null) {
      expect(failures).toEqual([]);
    } else {
      expect(failures).toContain(expected);
    }
  });

  it("accepts config add and separates adjacent command flags", async () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = await makeRoot("Use connect-gpt list; connect-gpt config add --instance 7.\n", { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it.each(["connect-gpt doctor", "gpt-repo --config=example.json doctor"])(
    "checks flags on the second invocation of %s",
    (second) => {
      const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
      const root = makeRoot('Use connect-gpt list; ' + second + ' --instance 7.\n', { cliSource });
      const failures = [];
      checkCliReferences(root, failures);
      expect(failures).toEqual(["CLI flag --instance is not valid for doctor"]);
    }
  );

  it.each(["\n", "\r\n"])("binds wrapped flags to the right command with %j", (eol) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot([
      "gpt-repo doctor",
      "  --instance 7; connect-gpt config",
      "  reload",
      "  --instance 8",
      "connect-gpt doctor",
      "",
      "--instance 9",
      "gpt-repo config status",
      "  --allow-non-git --typo",
    ].join(eol), { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([
      "skill references unknown CLI flag --typo",
      "CLI flag --instance is not valid for doctor",
      "CLI flag --allow-non-git is not valid for config status",
    ]);
  });

  it.each(["\n", "\r\n"])("keeps positional and config arguments across a soft break with %j", (eol) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot([
      "gpt-repo remove",
      "  repo-id --allow-non-git",
      "gpt-repo --config",
      '  "my config.json" doctro',
      "connect-gpt --config",
      "  'my config.json' config reload --instance 7",
      "connect-gpt --config",
      "",
      '  "my config.json" doctor',
    ].join(eol), { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([
      "skill separates connect-gpt from a CLI command with a paragraph break",
      "skill references unknown CLI command doctro",
      "CLI flag --allow-non-git is not valid for remove",
    ]);
  });

  it.each([
    'gpt-repo --config "my config.json"',
    "connect-gpt --config='my config.json'",
    "connect-gpt --config 'my config.json'",
    'gpt-repo --config="my --local config.json"',
  ])("keeps the command and flags after %s", (prefix) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot([
      prefix + " add /repo --allow-non-git",
      prefix + " doctro",
      prefix + " doctor --instance 7",
      prefix + " doctor\n\nA separate paragraph.",
    ].join("\n"), { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([
      "skill references unknown CLI command doctro",
      "CLI flag --instance is not valid for doctor",
    ]);
  });

  it.each([
    'gpt-repo --config "my config.json doctro',
    'gpt-repo --config=my-config.json" doctro',
    'gpt-repo --config my doctor" doctro',
  ])("rejects malformed config quoting in %s", (skillText) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toContain("skill has a malformed quoted --config path");
  });

  it.each([
    ["unknown command", "**gpt-repo doctro**", /unknown CLI command doctro/],
    ["invalid flag", "**gpt-repo doctor** --instance 7", /CLI flag --instance is not valid for doctor/],
  ])("checks command boundaries inside Markdown emphasis (%s)", (_label, commandText, expected) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(commandText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([expect.stringMatching(expected)]);
  });

  it.each([
    ["flag-like text in a post-command config path", 'gpt-repo doctor --config "my --local config.json"', []],
    ["an unknown flag after the config path", 'gpt-repo doctor --config "my --local config.json" --typo', ["skill references unknown CLI flag --typo"]],
  ])("checks only actual flags after post-command --config (%s)", (_label, commandText, expectedUnknownFlags) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(commandText, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures.filter(failure => failure.startsWith("skill references unknown CLI flag")))
      .toEqual(expectedUnknownFlags);
  });

  it.each(["--MODE", "--Mode"])("rejects case-mismatched CLI flag %s", (flag) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot("gpt-repo doctor " + flag, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI flag " + flag);
  });

  it("keeps a wrapped quoted config path with a pipe and checks the following command", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot('gpt-repo --config\n  "my|config.json" doctro', { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI command doctro");
  });

  const escapedDoubleQuote = String.fromCharCode(92, 34);
  it.each([
    ["keeps an escaped quoted config path out of flag scanning", `gpt-repo --config "my ${escapedDoubleQuote}--bogus${escapedDoubleQuote} config.json" doctor --allow-non-git`, []],
    ["checks a real flag after an escaped quoted config path", `gpt-repo doctor --config "my ${escapedDoubleQuote}--bogus${escapedDoubleQuote} config.json" --local`, ["skill references unknown CLI flag --local"]],
  ])("masks escaped config quotes and preserves following flags (%s)", (_label, commandText, expectedUnknownFlags) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(commandText, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures.filter(failure => failure.startsWith("skill references unknown CLI flag")))
      .toEqual(expectedUnknownFlags);
  });

  it("rejects an unterminated escaped quoted config path", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(`gpt-repo --config "my ${escapedDoubleQuote}--bogus config.json doctor`, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill has a malformed quoted --config path");
  });

  it.each([
    ["Markdown table cells", "|gpt-repo doctro|diagnostics|", "unknown CLI command doctro"],
    ["escaped HTML closing tags", "&lt;/gpt-repo doctro&gt;", "unknown CLI command doctro"],
    ["longer command prefixes", "|gpt-repo doctor2|", "unknown CLI command doctor2"],
  ])("checks commands at %s boundaries", (_label, skillText, expected) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toContain(`skill references ${expected}`);
  });

  it.each([
    ["raw", "<code>gpt-repo doctro</code>"],
    ["escaped", "&lt;code&gt;gpt-repo doctro&lt;/code&gt;"],
    ["double-escaped", "&amp;lt;code&amp;gt;gpt-repo doctro&amp;lt;/code&amp;gt;"],
  ])("checks misspelled commands before %s code closers", (_label, skillText) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toContain("skill references unknown CLI command doctro");
  });

  it.each([
    ["raw", "<code>gpt-repo doctor</code>"],
    ["escaped", "&lt;code&gt;gpt-repo doctor&lt;/code&gt;"],
    ["double-escaped", "&amp;lt;code&amp;gt;gpt-repo doctor&amp;lt;/code&amp;gt;"],
  ])("accepts the documented command before %s code closers", (_label, skillText) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([]);
  });

  it.each([
    ["raw", "<code>gpt-repo doctor2</code>"],
    ["escaped", "&lt;code&gt;gpt-repo doctor2&lt;/code&gt;"],
    ["double-escaped", "&amp;lt;code&amp;gt;gpt-repo doctor2&amp;lt;/code&amp;gt;"],
  ])("rejects longer unknown command names before %s code closers", (_label, skillText) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toContain("skill references unknown CLI command doctor2");
  });

  it.each([
    ["raw", "<code>gpt-repo doctor</code>; use --instance 7 with remove.", false],
    ["escaped", "&lt;code&gt;gpt-repo doctor&lt;/code&gt;; use --instance 7 with remove.", false],
    ["double-escaped", "&amp;lt;code&amp;gt;gpt-repo doctor&amp;lt;/code&amp;gt;; use --instance 7 with remove.", false],
    ["raw", "<code>gpt-repo doctor --instance 7</code>.", true],
    ["escaped", "&lt;code&gt;gpt-repo doctor --instance 7&lt;/code&gt;.", true],
    ["double-escaped", "&amp;lt;code&amp;gt;gpt-repo doctor --instance 7&amp;lt;/code&amp;gt;.", true],
  ])("bounds option checks at the %s code closer", (_label, skillText, invalid) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures.some(failure => failure.includes("CLI flag --instance is not valid for doctor"))).toBe(invalid);
  });

  it.each([
    ["description in next cell", "|gpt-repo doctor|The --instance option selects a server.|", false],
    ["invalid option in invocation cell", "|gpt-repo doctor --instance 7|diagnostics|", true],
    ["description in an unwrapped table cell", "Command | Description\n------- | -----------\ngpt-repo doctor | See --instance", false],
    ["invalid option in an unwrapped invocation cell", "Command | Description\n------- | -----------\ngpt-repo doctor --instance 7 | diagnostics", true],
    ["first cell of the next row", "Command | Description\n------- | -----------\nGuide | gpt-repo doctor\n  --instance 7 | Notes", false],
  ])("bounds invocation flags to a Markdown table cell (%s)", (_label, skillText, invalid) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures.some(failure => failure.includes("CLI flag --instance is not valid for doctor"))).toBe(invalid);
  });

  it.each([["LF", "\n"], ["CRLF", "\r\n"]])(
    "keeps inline-code delimiters inside their Markdown table cell (%s)",
    (_label, lineEnding) => {
      const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
      const tick = String.fromCharCode(96);
      const cases = [
        [`| Notes | Command |${lineEnding}| --- | --- |${lineEnding}| Literal ${tick} | gpt-repo doctor ${tick} --instance 7 |`, true],
        [`| Notes | Command |${lineEnding}| --- | --- |${lineEnding}| Literal ${tick} | gpt-repo doctor | See ${tick} --instance |`, false],
      ];

      for (const [skillText, invalid] of cases) {
        const root = makeRoot(skillText, { cliSource });
        const failures = [];
        checkCliReferences(root, failures);
        expect(failures.some(failure => failure.includes("CLI flag --instance is not valid for doctor"))).toBe(invalid);
      }
    },
  );

  it.each([
    ["prose after an indented close", [String.fromCharCode(96).repeat(3) + "sh", "gpt-repo doctor", "  " + String.fromCharCode(96).repeat(3), "The --instance option selects a server."].join("\n"), false],
    ["an invalid option inside the example", [String.fromCharCode(96).repeat(3) + "sh", "gpt-repo doctor --instance 7", String.fromCharCode(96).repeat(3)].join("\n"), true],
  ])("limits options to the fenced example (%s)", (_label, skillText, invalid) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures.some(failure => failure.includes("CLI flag --instance is not valid for doctor"))).toBe(invalid);
  });

  it("keeps shell pipes inside a fenced argument when checking command flags", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const skillText = [
      String.fromCharCode(96).repeat(3) + "sh",
      "gpt-repo remove 'office|lab' --allow-non-git",
      String.fromCharCode(96).repeat(3),
    ].join("\n");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("CLI flag --allow-non-git is not valid for remove");
  });

  it("does not treat flag-like text in a quoted display name as a CLI flag", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot('gpt-repo add ./plugin --name "Display --local name".\n', { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it("still checks real flags after a quoted display name", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot('gpt-repo add ./plugin --name "Display --local name" --local.\n', { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI flag --local");
  });

  it.each([
    ["prose after a single-backtick command", "Use `gpt-repo doctor`; the `--instance` option is for supported commands.", false],
    ["a real flag inside the command span", "Use `gpt-repo doctor --instance 7`.", true],
    ["a shorter backtick run inside a double-backtick span", "Use ``gpt-repo doctor `literal` ``; the `--instance` option is for supported commands.", false],
    ["an invalid flag after a shorter run inside a double-backtick span", "Use ``gpt-repo doctor `literal` --instance 7``.", true],
    ["an unmatched earlier run does not hide a later command span", "A literal `` marker. Use `gpt-repo doctor`; the `--instance` option is for supported commands.", false],
    ["an escaped first tick leaves a matching opener in the run", "A literal \\``gpt-repo doctor`; the `--instance` option is for supported commands.", false],
    ["a triple-backtick inline span at line start bounds prose flags", "```gpt-repo doctor```; mention `--instance`.", false],
    ["a triple-backtick inline span at line start checks its real flag", "```gpt-repo doctor --instance 7```.", true],
  ])("bounds command flags at the matching inline-code delimiter (%s)", (_label, skillText, invalid) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(`${skillText}\n`, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures.some(failure => failure.includes("CLI flag --instance is not valid for doctor"))).toBe(invalid);
  });

  it.each([
    ["LF prose after the wrapped command span", "Use `gpt-repo\ndoctor`; the `--instance` option is for supported commands.", false],
    ["CRLF prose after the wrapped command span", "Use `gpt-repo\r\ndoctor`; the `--instance` option is for supported commands.", false],
    ["LF invalid flag inside the wrapped command span", "Use `gpt-repo\ndoctor --instance 7`.", true],
    ["CRLF invalid flag inside the wrapped command span", "Use `gpt-repo\r\ndoctor --instance 7`.", true],
    ["LF prose after a wrapped line-start triple-backtick span", "```Example `\ngpt-repo\ndoctor```; see `--instance`.", false],
    ["CRLF prose after a wrapped line-start triple-backtick span", "```Example `\r\ngpt-repo\r\ndoctor```; see `--instance`.", false],
    ["LF invalid flag inside a wrapped line-start triple-backtick span", "```Example `\ngpt-repo\ndoctor --instance 7```.", true],
    ["CRLF invalid flag inside a wrapped line-start triple-backtick span", "```Example `\r\ngpt-repo\r\ndoctor --instance 7```.", true],
  ])("bounds flags in a soft-wrapped inline command (%s)", (_label, skillText, invalid) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(`${skillText}\n`, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures.some(failure => failure.includes("CLI flag --instance is not valid for doctor"))).toBe(invalid);
  });

  it.each([
    ["suffix text", fence => `${fence} suffix text`],
    ["tab indentation", fence => `\t${fence}`],
  ])("keeps a malformed fence closer from hiding a command flag after a pipe (%s)", (_label, closer) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const fence = String.fromCharCode(96).repeat(3);
    const root = makeRoot([
      `${fence}sh`,
      closer(fence),
      "| gpt-repo remove ./repo | --allow-non-git | notes",
    ].join("\n"), { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("CLI flag --allow-non-git is not valid for remove");
  });

  it.each([["LF", "\n"], ["CRLF", "\r\n"]])(
    "stops a fenced invocation at a valid closing fence (%s)",
    (_label, lineEnding) => {
      const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
      const fence = String.fromCharCode(96).repeat(3);
      const root = makeRoot([
        `${fence}sh`,
        "gpt-repo remove ./repo",
        `   ${fence}   `,
        "   The --allow-non-git option is shown in this guide.",
      ].join(lineEnding), { cliSource });
      const failures = [];

      checkCliReferences(root, failures);

      expect(failures).not.toContain("CLI flag --allow-non-git is not valid for remove");
    }
  );

  it("rejects an unterminated quoted path and a command separated from its path by a paragraph", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot('gpt-repo --config "unfinished\nconnect-gpt --config="my config.json"\n\ndoctor', { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([
      "skill has a malformed quoted --config path",
      "skill separates connect-gpt from a CLI command with a paragraph break",
    ]);
  });

  it("accepts --instance only for commands that support it", async () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    for (const command of ["add", "config add", "remove", "config remove", "config status", "config reload"]) {
      const root = await makeRoot(`Use connect-gpt ${command} --instance 7.\n`, { cliSource });
      const failures = [];

      checkCliReferences(root, failures);

      expect(failures).toEqual([]);
    }

    const root = await makeRoot("Use connect-gpt doctor --instance 7.\n", { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures.join("\n")).toContain("CLI flag --instance is not valid for doctor");
  });

  it("accepts an exact documented config command path", () => {
    const root = makeRoot("Use connect-gpt config reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it("normalizes whitespace in command-specific flag lookup", async () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = await makeRoot("Use connect-gpt config   remove --instance 7.\n", { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual([]);
  });

  it.each([
    ["space-form supported command", "Use connect-gpt --config ./repo.yaml doctor.\n", false],
    ["space-form misspelled command", "Use connect-gpt --config ./repo.yaml doctro.\n", true],
    ["equals-form supported command", "Use connect-gpt --config=./repo.yaml doctor.\n", false],
    ["equals-form misspelled command", "Use connect-gpt --config=./repo.yaml doctro.\n", true],
  ])("checks a command after a leading global option (%s)", async (_label, skillText, invalid) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = await makeRoot(skillText, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures.some((failure) => failure.includes("unknown CLI command"))).toBe(invalid);
  });

  it.each([
    ["space-form config path", "Use gpt-repo config --config ./repo.yaml status --instance 7.\n", []],
    ["equals-form quoted config path", 'Use gpt-repo config --config="my --local repo.yaml" reload --instance 7.\n', []],
    ["unknown nested command", "Use gpt-repo config --config ./repo.yaml statu5.\n", ["skill references unknown CLI command config statu5"]],
    ["command-specific flag", "Use gpt-repo config --config ./repo.yaml status --allow-non-git.\n", ["CLI flag --allow-non-git is not valid for config status"]],
  ])("checks a global config option between config and subcommand (%s)", (_label, skillText, expectedFailures) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toEqual(expectedFailures);
  });

  it("rejects a malformed config path between config and subcommand", () => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot('Use gpt-repo config --config "my repo.yaml status.\n', { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill has a malformed quoted --config path");
  });

  it.each([
    ["LF after config option", "Use gpt-repo config --config ./repo.yaml\n\nstatus --instance 7.\n"],
    ["CRLF after config option", "Use gpt-repo config --config ./repo.yaml\r\n\r\nstatus --instance 7.\r\n"],
    ["LF before config option", "Use gpt-repo config\n\n--config ./repo.yaml status --instance 7.\n"],
    ["CRLF before config option", "Use gpt-repo config\r\n\r\n--config ./repo.yaml status --instance 7.\r\n"],
  ])("rejects a paragraph break in nested config syntax (%s)", (_label, skillText) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(skillText, { cliSource });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill separates gpt-repo from a CLI command with a paragraph break");
  });

  it.each([
    ["top-level command", "Use connect-gpt doctor2.\n", "doctor2"],
    ["nested command", "Use connect-gpt config reload2.\n", "config reload2"],
  ])("rejects a digit-suffixed %s reference", (_label, skillText, token) => {
    const root = makeRoot(skillText);
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain(`skill references unknown CLI command ${token}`);
  });

  it("rejects a digit-suffixed CLI flag instead of accepting its prefix", () => {
    const root = makeRoot("Use --config2.\n", {
      cliSource: [
        "const usage = [",
        '  "  gpt-repo doctor --config",',
        '].join("\\n");',
        'if (command.name === "doctor") { return; }',
      ].join("\n"),
    });
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain("skill references unknown CLI flag --config2");
  });

  it("rejects a digit-suffixed MCP tool name instead of skipping it", () => {
    const root = makeRoot("Use `repo_known_tool2`.\n", {
      registrySource: 'export const CANONICAL_TOOL_ORDER = ["repo_known_tool"] as const;',
    });
    const failures = [];

    checkToolNames(root, failures);

    expect(failures).toContain("skill references unknown MCP tool repo_known_tool2");
  });

  it("extracts complete digit-bearing CLI command and flag names from source", () => {
    const root = makeRoot("Use connect-gpt inspect2 with --json2.\n", {
      cliSource: [
        "const usage = [",
        '  "  gpt-repo inspect2 --json2",',
        '].join("\\n");',
        'if (command.name === "inspect2") { return; }',
        'if (arg === "--json2") { return; }',
      ].join("\n"),
    });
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

  it("does not treat Markdown horizontal rules as CLI flags", () => {
    const root = makeRoot("---\nname: gpt-repo-mcp\n---\nUse connect-gpt doctor.\n");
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

  it.each(["\n", "\r\n"])("keeps flags in the next Markdown list item separate %j", (eol) => {
    const cliSource = readFileSync(join(process.cwd(), "src/cli/connect-gpt.ts"), "utf8");
    const root = makeRoot(["- Run gpt-repo doctor", "- The --instance option selects a server."].join(eol), { cliSource });
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([]);
  });

  it.each(["\n", "\r\n"])("does not join an indented line across a whitespace-only blank line %j", (eol) => {
    const root = makeRoot(["gpt-repo", "  ", "  doctor"].join(eol));
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toContain("skill separates gpt-repo from a CLI command with a paragraph break");
  });

  it("rejects a paragraph break between connect-gpt and its command", () => {
    const root = makeRoot("Use connect-gpt\n\n config reload.\n");
    const failures = [];

    checkCliReferences(root, failures);

    expect(failures).toContain(
      "skill separates connect-gpt from a CLI command with a paragraph break",
    );
  });

  it.each(["connect-gpt", "gpt-repo"])("checks top-level and nested %s commands", (alias) => {
    const root = makeRoot([
      `Use ${alias} doctor or ${alias} config\n  reload.`,
      `Use ${alias} missing2 or ${alias} config missing2.`,
      `Unrelated: prefix-${alias} phantom, ${alias}-mcp phantom, path/${alias} phantom.`,
    ].join("\n"));
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toEqual([
      "skill references unknown CLI command missing2",
      "skill references unknown CLI command config missing2",
    ]);
  });

  it("uses the same paragraph-break checks for the gpt-repo alias", () => {
    const root = makeRoot("Use gpt-repo\n\n doctor. Then gpt-repo config\n\n reload.\n");
    const failures = [];
    checkCliReferences(root, failures);
    expect(failures).toHaveLength(2);
    expect(failures).toContain(
      "skill separates gpt-repo from a CLI command with a paragraph break",
    );
    expect(failures).toContainEqual(expect.stringContaining("skill references unknown CLI command"));
  });

  it("only exempts repo_id when it is a field reference", () => {
    const options = {
      registrySource: 'export const CANONICAL_TOOL_ORDER = ["repo_known_tool"] as const;',
    };
    const accepted = makeRoot([
      "Pass the `repo_id` field. Set parameter `repo_id`.",
      "Record the returned `repo_id`.",
    ].join("\n"), options);
    const rejected = makeRoot([
      "Invoke `repo_id` as a tool. Use `repo_id`.",
      "Pass the `repo_id2` field. Set parameter `repo_phantom`.",
    ].join("\n"), options);
    const failures = [];
    checkToolNames(accepted, failures);
    expect(failures).toEqual([]);
    checkToolNames(rejected, failures);
    expect(failures).toEqual([
      "skill references unknown MCP tool repo_id",
      "skill references unknown MCP tool repo_id2",
      "skill references unknown MCP tool repo_phantom",
    ]);
    const mixed = makeRoot("Pass the `repo_id` field. Invoke `repo_id` as a tool.", options);
    const mixedFailures = [];
    checkToolNames(mixed, mixedFailures);
    expect(mixedFailures).toEqual(["skill references unknown MCP tool repo_id"]);
  });

  it.each([
    ["unknown empty-object call", "`repo_phantom({})`", ["skill references unknown MCP tool repo_phantom"]],
    ["known empty-object call", "`repo_known_tool({})`", []],
    ["standalone repo_id field", "The `repo_id` field.", []],
    ["repo_id call syntax", "Invoke `repo_id({})` as a tool.", ["skill references unknown MCP tool repo_id"]],
  ])("checks MCP references in %s", (_label, skillText, expected) => {
    const root = makeRoot(skillText, {
      registrySource: 'export const CANONICAL_TOOL_ORDER = ["repo_known_tool"] as const;',
    });
    const failures = [];
    checkToolNames(root, failures);
    expect(failures).toEqual(expected);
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

  it("reports missing required Skill files without throwing", () => {
    const root = makeCompleteRoot();
    const skillPath = join(root, "plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md");
    rmSync(skillPath);

    expect(checkSkillConsistency(root)).toContain(
      "missing skill entry point at plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md",
    );
  });

  it("reports a missing required reference without throwing", () => {
    const root = makeCompleteRoot();
    const referencePath = join(
      root,
      "plugins/gpt-repo-mcp/skills/gpt-repo-mcp/references/troubleshooting.md",
    );
    rmSync(referencePath);

    expect(checkSkillConsistency(root)).toContain(
      "missing skill reference references/troubleshooting.md",
    );
  });

  it.each([
    ["package.json", "root package.json is missing; version parity was not checked"],
    [
      "plugins/gpt-repo-mcp/plugin.json",
      "plugin manifest is missing; version parity was not checked",
    ],
  ])("reports missing required manifest %s", (relativePath, expectedFailure) => {
    const root = makeCompleteRoot();
    rmSync(join(root, relativePath));

    expect(checkSkillConsistency(root)).toContain(expectedFailure);
  });

  it.each([
    ["unreleased source", "1.2.3 (unreleased — checker fixture)"],
    ["released source", "1.2.3"],
  ])("accepts a matching Skill Release SemVer marker in %s form", (_form, version) => {
    const root = makeCompleteRoot();
    setSkillReleaseMarkers(root, [version]);

    expect(checkSkillConsistency(root)).toEqual([]);
  });

  it("reports a missing Skill Release SemVer marker", () => {
    const root = makeCompleteRoot();
    setSkillReleaseMarkers(root, []);

    expect(checkSkillConsistency(root)).toContain(
      "Skill must contain exactly one Release SemVer marker",
    );
  });

  it("reports duplicate Skill Release SemVer markers", () => {
    const root = makeCompleteRoot();
    setSkillReleaseMarkers(root, ["1.2.3", "1.2.3"]);

    expect(checkSkillConsistency(root)).toContain(
      "Skill must contain exactly one Release SemVer marker",
    );
  });

  it("counts an indented duplicate Skill Release SemVer marker", () => {
    const root = makeCompleteRoot();
    const skillPath = join(root, "plugins/gpt-repo-mcp/skills/gpt-repo-mcp/SKILL.md");
    const skill = readFileSync(skillPath, "utf8");
    writeFileSync(skillPath, `${skill}\n  Release SemVer: 1.2.3`);

    expect(checkSkillConsistency(root)).toContain(
      "Skill must contain exactly one Release SemVer marker",
    );
  });

  it("reports a malformed Skill Release SemVer marker", () => {
    const root = makeCompleteRoot();
    setSkillReleaseMarkers(root, ["01.2.3"]);

    expect(checkSkillConsistency(root)).toContain(
      "Skill Release SemVer marker is malformed; expected X.Y.Z with an optional unreleased annotation",
    );
  });

  it("reports a Skill Release SemVer marker that differs from both manifests", () => {
    const root = makeCompleteRoot();
    setSkillReleaseMarkers(root, ["1.2.4"]);

    expect(checkSkillConsistency(root)).toContain(
      "Skill Release SemVer 1.2.4 does not match package/plugin versions 1.2.3/1.2.3",
    );
  });

  it("accepts an empty bootstrap catalog", () => {
    const root = makeCompleteRoot();
    writeCodexCatalog(root, []);

    expect(checkSkillConsistency(root)).toEqual([]);
  });

  it("reports a missing Codex catalog instead of treating it as bootstrap", () => {
    const root = makeCompleteRoot();
    rmSync(join(root, ".agents/plugins/marketplace.json"));

    expect(checkSkillConsistency(root)).toContain(
      "Codex catalog is missing at .agents/plugins/marketplace.json",
    );
  });

  it("reports an unreadable Codex catalog instead of treating it as bootstrap", () => {
    const root = makeCompleteRoot();
    writeCodexCatalogText(root, "{ invalid JSON");

    expect(checkSkillConsistency(root)).toContain("Codex catalog could not be read as JSON");
  });

  it.each([
    ["null root", null],
    ["array root", []],
    ["missing plugins", {}],
    ["null plugins", { plugins: null }],
    ["object plugins", { plugins: {} }],
    ["string plugins", { plugins: "gpt-repo-mcp" }],
  ])("rejects malformed Codex catalog structure: %s", (_label, catalog) => {
    const root = makeCompleteRoot();
    writeCodexCatalogText(root, JSON.stringify(catalog));

    expect(checkSkillConsistency(root)).toContain(
      "Codex catalog must be an object with a plugins array",
    );
  });

  it.each([
    ["missing marketplace name", {
      interface: { displayName: "GPT Repo MCP" },
      plugins: [],
    }],
    ["wrong marketplace name", {
      name: "other-marketplace",
      interface: { displayName: "GPT Repo MCP" },
      plugins: [],
    }],
    ["missing display name", {
      name: "danielbyon-gpt-repo-mcp",
      plugins: [],
    }],
    ["wrong display name", {
      name: "danielbyon-gpt-repo-mcp",
      interface: { displayName: "Other Plugin" },
      plugins: [],
    }],
  ])("rejects an empty catalog without the stable marketplace identity: %s", (_label, catalog) => {
    const root = makeCompleteRoot();
    writeCodexCatalogText(root, JSON.stringify(catalog));

    expect(checkSkillConsistency(root)).toContain(
      "Codex catalog has the wrong stable marketplace name or display name",
    );
  });

  it.each([
    ["unnamed row", [{ name: "other" }, {}]],
    ["empty name", [{ name: "" }]],
    ["non-object row", ["gpt-repo-mcp"]],
    ["missing supported entry", [{ name: "another-plugin" }]],
    ["duplicate supported entries", [
      { name: "gpt-repo-mcp", source: { ref: "v1.2.3" } },
      { name: "gpt-repo-mcp", source: { ref: "v1.2.4" } },
    ]],
  ])("rejects malformed or ambiguous populated catalogs: %s", (_label, plugins) => {
    const root = makeCompleteRoot();
    writeCodexCatalog(root, plugins);

    const failures = checkSkillConsistency(root);
    if (plugins.some((plugin) => !plugin || typeof plugin !== "object"
        || typeof plugin.name !== "string" || plugin.name.length === 0)) {
      expect(failures).toContain("Codex catalog plugins must be objects with nonempty string names");
    } else {
      expect(failures).toContain(
        "nonempty Codex catalog must contain exactly one gpt-repo-mcp entry",
      );
    }
  });

  it("accepts a final SemVer tag in the catalog", () => {
    const root = makeCompleteRoot();
    writeCodexCatalog(root, [
      { name: "gpt-repo-mcp", source: { ref: "v1.2.3" } },
    ]);

    expect(checkSkillConsistency(root)).toEqual([]);
  });

  it.each([undefined, null, 12, "v1", "v01.2.3", "v1.2.3\n"])(
    "rejects a non-final catalog release ref %#",
    (ref) => {
      const root = makeCompleteRoot();
      writeCodexCatalog(root, [
        { name: "gpt-repo-mcp", source: { ref } },
      ]);

      expect(checkSkillConsistency(root)).toContain(
        "catalog entry for gpt-repo-mcp does not use a final vX.Y.Z release tag",
      );
    },
  );

  it("does not exempt unsupported --help references", () => {
    const skillText = [
      "---",
      "name: gpt-repo-mcp",
      "description: checker fixture",
      "---",
      "<!-- activated-policy-identity -->",
      "Release SemVer: 1.2.3 (unreleased — checker fixture)",
      "Check `connect-gpt --help` before use.",
    ].join("\n");
    const root = makeCompleteRoot(skillText);

    expect(checkSkillConsistency(root)).toContain(
      "skill references unknown CLI flag --help",
    );
  });
});
