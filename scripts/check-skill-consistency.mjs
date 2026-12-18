import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const PLUGIN_ROOT = "plugins/gpt-repo-mcp";
const SKILL_DIR = `${PLUGIN_ROOT}/skills/gpt-repo-mcp`;
const REFERENCE_FILES = [
  "references/discovery-and-identity.md",
  "references/registration.md",
  "references/activation-and-recovery.md",
  "references/repository-operations.md",
  "references/troubleshooting.md"
];

/** Extracts the canonical MCP tool names exported by the server registry. */
function canonicalToolNames(source) {
  const match = source.match(/export const CANONICAL_TOOL_ORDER = \[([\s\S]*?)\] as const/);
  if (!match) {
    return null;
  }
  return [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
}

/** Extracts connect-gpt subcommands and flags documented in the CLI source. */
function cliContract(source) {
  const commands = new Set();
  const flags = new Set();
  // The shipped usage block is the authoritative command and flag contract.
  const usageBlock = source.match(/const usage = \[([\s\S]*?)\]\.join/);
  if (usageBlock) {
    for (const match of usageBlock[1].matchAll(/gpt-repo ([a-z-]+)/g)) {
      commands.add(match[1]);
    }
    for (const match of usageBlock[1].matchAll(/--([a-z-]+)/g)) {
      flags.add("--" + match[1]);
    }
  }
  // Command dispatch sites are the second source of truth. A command registered
  // in code but missing from the usage block must still be visible so a skill
  // reference to a removed or misspelled command does not pass CI.
  for (const match of source.matchAll(/command\.name === "([a-z-]+)"/g)) {
    commands.add(match[1]);
  }
  for (const match of source.matchAll(/args\[1\] === "([a-z-]+)"/g)) {
    commands.add(match[1]);
  }
  // Hand-parsed flag match sites complete the contract.
  for (const match of source.matchAll(/arg === "(--[a-z-]+)"/g)) {
    flags.add(match[1]);
  }
  for (const match of source.matchAll(/arg\.startsWith\("(--[a-z-]+)="/g)) {
    flags.add(match[1]);
  }
  return { commands, flags };
}

function readText(root, relativePath) {
  return readFileSync(join(root, relativePath), "utf8");
}

/** Collects MCP tool names and CLI references mentioned in skill markdown. */
function skillReferences(root) {
  const files = [
    `${SKILL_DIR}/SKILL.md`,
    ...REFERENCE_FILES.map((reference) => `${SKILL_DIR}/${reference}`)
  ];
  const toolNames = new Set();
  const cliTokens = new Set();
  for (const file of files) {
    const text = readText(root, file);
    for (const match of text.matchAll(/`([a-z_]+)`/g)) {
      toolNames.add(match[1]);
    }
    for (const match of text.matchAll(/connect-gpt ([a-z-]+)/g)) {
      cliTokens.add(match[1]);
    }
    // Require at least one letter after the dashes so YAML frontmatter and
    // markdown horizontal rules (---) are not mistaken for CLI flags.
    for (const match of text.matchAll(/--([a-z][a-z-]*)/g)) {
      cliTokens.add("--" + match[1]);
    }
  }
  return { files, toolNames, cliTokens };
}

function checkSkillStructure(root, failures) {
  const skillPath = join(root, `${SKILL_DIR}/SKILL.md`);
  if (!existsSync(skillPath)) {
    failures.push(`missing skill entry point at ${SKILL_DIR}/SKILL.md`);
    return;
  }
  const text = readText(root, `${SKILL_DIR}/SKILL.md`);
  if (!text.startsWith("---")) {
    failures.push("SKILL.md is missing YAML frontmatter");
  }
  if (!text.includes("name: gpt-repo-mcp")) {
    failures.push("SKILL.md frontmatter is missing the gpt-repo-mcp name");
  }
  if (!text.includes("description:")) {
    failures.push("SKILL.md frontmatter is missing a description");
  }
  if (!text.includes("<!-- activated-policy-identity -->")) {
    failures.push("SKILL.md is missing the release identity markers");
  }
  for (const reference of REFERENCE_FILES) {
    if (!existsSync(join(root, `${SKILL_DIR}/${reference}`))) {
      failures.push(`missing skill reference ${reference}`);
    }
  }
  const openaiYaml = join(root, `${SKILL_DIR}/agents/openai.yaml`);
  if (!existsSync(openaiYaml)) {
    failures.push("missing agents/openai.yaml");
  } else {
    const yaml = readText(root, `${SKILL_DIR}/agents/openai.yaml`);
    if (!yaml.includes("display_name:") || !yaml.includes("short_description:")) {
      failures.push("agents/openai.yaml is missing interface display_name or short_description");
    }
  }
}

function checkReferenceLinks(root, failures) {
  const text = readText(root, `${SKILL_DIR}/SKILL.md`);
  for (const match of text.matchAll(/\((references\/[^)]+)\)/g)) {
    if (!existsSync(join(root, `${SKILL_DIR}/${match[1]}`))) {
      failures.push(`SKILL.md links to a missing reference ${match[1]}`);
    }
  }
}

function checkToolNames(root, failures) {
  const registryPath = join(root, "src/tools/registry.ts");
  if (!existsSync(registryPath)) {
    return;
  }
  const names = canonicalToolNames(readText(root, "src/tools/registry.ts"));
  if (!names) {
    return;
  }
  const canonical = new Set(names);
  const { toolNames } = skillReferences(root);
  for (const name of toolNames) {
    if (name.startsWith("repo_") && !canonical.has(name)) {
      failures.push(`skill references unknown MCP tool ${name}`);
    }
  }
}

function checkCliReferences(root, failures) {
  const cliPath = join(root, "src/cli/connect-gpt.ts");
  if (!existsSync(cliPath)) {
    return;
  }
  const { commands, flags } = cliContract(readText(root, "src/cli/connect-gpt.ts"));
  if (commands.size === 0 && flags.size === 0) {
    failures.push("CLI contract extraction found no commands or flags");
    return;
  }
  const { cliTokens } = skillReferences(root);
  for (const token of cliTokens) {
    if (token.startsWith("--")) {
      if (!flags.has(token) && token !== "--help") {
        failures.push(`skill references unknown CLI flag ${token}`);
      }
    } else if (!commands.has(token)) {
      failures.push(`skill references unknown CLI command ${token}`);
    }
  }
}

function checkVersionParity(root, failures) {
  const manifestPath = join(root, `${PLUGIN_ROOT}/plugin.json`);
  const packagePath = join(root, "package.json");
  if (!existsSync(manifestPath) || !existsSync(packagePath)) {
    return;
  }
  const manifest = JSON.parse(readText(root, `${PLUGIN_ROOT}/plugin.json`));
  const pkg = JSON.parse(readText(root, "package.json"));
  if (manifest.version !== pkg.version) {
    failures.push(
      `plugin version ${manifest.version} does not match package version ${pkg.version}`
    );
  }
  if (manifest.name !== pkg.name) {
    failures.push(`plugin name ${manifest.name} does not match package name ${pkg.name}`);
  }
}

function checkCatalog(root, failures) {
  const catalogPath = join(root, ".agents/plugins/marketplace.json");
  if (!existsSync(catalogPath)) {
    return;
  }
  const catalog = JSON.parse(readText(root, ".agents/plugins/marketplace.json"));
  for (const plugin of catalog.plugins ?? []) {
    if (plugin.name === "gpt-repo-mcp") {
      const ref = plugin.source?.ref;
      if (!ref || !ref.startsWith("v")) {
        failures.push("catalog entry for gpt-repo-mcp does not pin an immutable release tag");
      }
    }
  }
}

function checkPackageInventory(root, failures) {
  const skillRoot = join(root, SKILL_DIR);
  if (!existsSync(skillRoot)) {
    return;
  }
  const allowed = new Set([
    "SKILL.md",
    "agents/openai.yaml",
    ...REFERENCE_FILES.map((reference) => reference)
  ]);
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        failures.push(`symbolic link in skill package: ${relative}`);
      } else if (entry.isDirectory()) {
        walk(join(dir, entry.name), relative);
      } else if (!allowed.has(relative)) {
        failures.push(`unexpected file in skill package: ${relative}`);
      }
    }
  };
  walk(SKILL_DIR, "");
}

export function checkSkillConsistency(root) {
  const failures = [];
  checkSkillStructure(root, failures);
  checkReferenceLinks(root, failures);
  checkToolNames(root, failures);
  checkCliReferences(root, failures);
  checkVersionParity(root, failures);
  checkCatalog(root, failures);
  checkPackageInventory(root, failures);
  return failures;
}

function main() {
  const root = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
  const failures = checkSkillConsistency(root);
  if (failures.length > 0) {
    process.stderr.write("Skill consistency check failed:\n");
    for (const failure of failures) {
      process.stderr.write(`- ${failure}\n`);
    }
    process.exit(1);
  }
  process.stdout.write("Skill consistency check passed.\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
