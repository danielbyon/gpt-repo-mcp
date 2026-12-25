import { readFileSync, existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import ts from "typescript";

const PLUGIN_ROOT = "plugins/gpt-repo-mcp";
const SKILL_DIR = `${PLUGIN_ROOT}/skills/gpt-repo-mcp`;
const CODEX_MARKETPLACE_NAME = "danielbyon-gpt-repo-mcp";
const CODEX_MARKETPLACE_DISPLAY_NAME = "GPT Repo MCP";
const REFERENCE_FILES = [
  "references/discovery-and-identity.md",
  "references/registration.md",
  "references/activation-and-recovery.md",
  "references/repository-operations.md",
  "references/troubleshooting.md"
];

function parseTypeScript(source, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS,
  );
  return sourceFile.parseDiagnostics.length === 0 ? sourceFile : null;
}

function findVariable(sourceFile, name) {
  const matches = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && node.name.text === name) {
      matches.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return matches.length === 1 ? matches[0] : null;
}

function unwrapExpression(node) {
  while (node && (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
      || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  return node;
}

function stringArray(node) {
  const array = unwrapExpression(node);
  if (!array || !ts.isArrayLiteralExpression(array)
      || !array.elements.every(ts.isStringLiteral)) {
    return null;
  }
  return array.elements.map((element) => element.text);
}

/** Extracts canonical MCP tool names from actual string members in the registry. */
function canonicalToolNames(source) {
  const sourceFile = parseTypeScript(source, "registry.ts");
  if (!sourceFile) {
    return null;
  }
  const declaration = findVariable(sourceFile, "CANONICAL_TOOL_ORDER");
  return declaration ? stringArray(declaration.initializer) : null;
}

function usageStrings(sourceFile) {
  const declaration = findVariable(sourceFile, "usage");
  const initializer = unwrapExpression(declaration?.initializer);
  if (!initializer || !ts.isCallExpression(initializer)
      || initializer.arguments.length !== 1
      || !ts.isPropertyAccessExpression(initializer.expression)
      || initializer.expression.name.text !== "join") {
    return null;
  }
  return stringArray(initializer.expression.expression);
}

function isProperty(node, objectName, propertyName) {
  return ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === objectName
    && node.name.text === propertyName;
}

function isArgumentAt(node, index) {
  return ts.isElementAccessExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "args"
    && node.argumentExpression && ts.isNumericLiteral(node.argumentExpression)
    && node.argumentExpression.text === String(index);
}

/** Extracts CLI paths and flags from actual TypeScript expressions and usage strings. */
function cliContract(source) {
  const commands = new Set();
  const flags = new Set();
  const addFlags = new Set();
  const sourceFile = parseTypeScript(source, "connect-gpt.ts");
  if (!sourceFile) {
    return { commands, flags };
  }

  const usage = usageStrings(sourceFile);
  if (!usage) {
    return { commands, flags };
  }
  for (const line of usage) {
    for (const match of line.matchAll(/(?<![\w./-])(?:connect-gpt|gpt-repo) ([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)?)/g)) {
      commands.add(match[1]);
    }
    for (const match of line.matchAll(/--([a-z][a-z0-9-]*)/g)) {
      flags.add(`--${match[1]}`);
    }
  }

  const visit = (node) => {
    if (ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        && ts.isStringLiteral(node.right)) {
      if (isProperty(node.left, "command", "name")
          && /^[a-z][a-z0-9-]*$/.test(node.right.text)) {
        commands.add(node.right.text);
      }
      if (isArgumentAt(node.left, 1) && /^[a-z][a-z0-9-]*$/.test(node.right.text)) {
        commands.add(`config ${node.right.text}`);
      }
      if (ts.isIdentifier(node.left) && node.left.text === "arg"
          && /^--[a-z][a-z0-9-]*$/.test(node.right.text)) {
        flags.add(node.right.text);
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1
        && isProperty(node.expression, "arg", "startsWith")
        && ts.isStringLiteral(node.arguments[0])) {
      const match = node.arguments[0].text.match(/^(--[a-z][a-z0-9-]*)=/);
      if (match) {
        flags.add(match[1]);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);


  if (source.includes('args[0] === "config"') && source.includes('command.name === "add"')) {
    commands.add("config add");
  }
  const addArgs = source.match(/function parseAddArgs\b[\s\S]*?(?=\nfunction |\nexport function |$)/);
  for (const match of addArgs?.[0].matchAll(/--[a-z][a-z0-9-]*/g) ?? []) {
    addFlags.add(match[0]);
  }
  return { commands, flags, addFlags };
}

function readText(root, relativePath) {
  return readFileSync(join(root, relativePath), "utf8");
}

/** Keeps fence boundaries tied to valid opening and closing lines. */
function markdownFence(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
  return match ? { marker: match[1], suffix: match[2] } : null;
}

function isValidFenceOpener(fence) {
  return fence.marker[0] !== "`" || !fence.suffix.includes("`");
}

function isFenceCloser(fence, activeFence) {
  return fence.marker[0] === activeFence[0]
    && fence.marker.length >= activeFence.length
    && /^[ \t]*$/.test(fence.suffix);
}

function activeFenceAt(markdown, position) {
  const lineStart = markdown.lastIndexOf("\n", position - 1) + 1;
  let activeFence = null;
  for (const line of markdown.slice(0, lineStart).split(/\r?\n/)) {
    const fence = markdownFence(line);
    if (!fence) {
      continue;
    }
    if (activeFence === null) {
      if (isValidFenceOpener(fence)) {
        activeFence = fence.marker;
      }
    } else if (isFenceCloser(fence, activeFence)) {
      activeFence = null;
    }
  }
  return activeFence;
}

/** Finds the next line that starts or ends the active fenced block. */
function nextFenceBoundary(markdown, position, activeFence) {
  let lineStart = markdown.lastIndexOf("\n", position - 1) + 1;
  while (lineStart < markdown.length) {
    const lineEnd = markdown.indexOf("\n", lineStart);
    const line = markdown.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    const fence = markdownFence(line);
    const isBoundary = activeFence === null
      ? fence && isValidFenceOpener(fence)
      : fence && isFenceCloser(fence, activeFence);
    if (isBoundary) {
      return lineStart;
    }
    if (lineEnd === -1) {
      break;
    }
    lineStart = lineEnd + 1;
  }
  return markdown.length;
}

/** Finds a matching inline-code closer within the command's paragraph. */
function nextInlineCodeBoundary(markdown, position, activeFence) {
  if (activeFence !== null) {
    return markdown.length;
  }
  const codeTagOpener = /(?:<code>|&lt;code&gt;|&amp;lt;code&amp;gt;)[ \t]*$/i.exec(
    markdown.slice(0, position),
  );
  if (codeTagOpener) {
    const codeTagCloser = /<\/code>|&lt;\/code&gt;|&amp;lt;\/code&amp;gt;/i.exec(
      markdown.slice(position),
    );
    if (codeTagCloser && !/[\r\n]/.test(markdown.slice(position, position + codeTagCloser.index))) {
      return position + codeTagCloser.index;
    }
  }
  const lineStart = markdown.lastIndexOf("\n", position - 1) + 1;
  const commandInTable = isMarkdownTableRow(markdown, position, activeFence);
  const lineEnd = markdown.indexOf("\n", position);
  const tableCell = commandInTable
    ? markdownTableCellBounds(markdown, lineStart, lineEnd === -1 ? markdown.length : lineEnd, position)
    : null;
  let paragraphStart = tableCell?.start ?? lineStart;
  if (!commandInTable) {
    while (paragraphStart > 0) {
      const previousLineEnd = paragraphStart - 1;
      const previousLineStart = markdown.lastIndexOf("\n", previousLineEnd - 1) + 1;
      const previousLine = markdown.slice(previousLineStart, previousLineEnd).replace(/\r$/, "");
      const previousFence = markdownFence(previousLine);
      if (!previousLine.trim() || (previousFence && isValidFenceOpener(previousFence))
          || isMarkdownTableRow(markdown, previousLineStart)) {
        break;
      }
      paragraphStart = previousLineStart;
      if (/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/.test(previousLine)) {
        break;
      }
    }
  }

  const paragraphBreak = /\r?\n[ \t]*\r?\n/.exec(markdown.slice(position));
  let paragraphEnd = paragraphBreak ? position + paragraphBreak.index : markdown.length;
  paragraphEnd = Math.min(paragraphEnd, nextFenceBoundary(markdown, position, activeFence));
  if (commandInTable) {
    paragraphEnd = Math.min(paragraphEnd, tableCell.end);
  } else {
    let nextLineStart = lineEnd === -1 ? markdown.length : lineEnd + 1;
    while (nextLineStart < paragraphEnd) {
      const nextLineEnd = markdown.indexOf("\n", nextLineStart);
      const nextLine = markdown.slice(nextLineStart, nextLineEnd === -1 ? undefined : nextLineEnd);
      if (/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/.test(nextLine)
          || isMarkdownTableRow(markdown, nextLineStart, activeFenceAt(markdown, nextLineStart))) {
        paragraphEnd = nextLineStart;
        break;
      }
      nextLineStart = nextLineEnd === -1 ? markdown.length : nextLineEnd + 1;
    }
  }
  if (paragraphEnd <= position) {
    return markdown.length;
  }

  const paragraph = markdown.slice(paragraphStart, paragraphEnd);
  const commandStart = position - paragraphStart;
  for (let index = 0; index < commandStart;) {
    if (paragraph[index] !== "`") {
      index += 1;
      continue;
    }
    let runEnd = index + 1;
    while (paragraph[runEnd] === "`") {
      runEnd += 1;
    }
    let backslashes = 0;
    for (let previous = index - 1; previous >= 0 && paragraph[previous] === "\\"; previous -= 1) {
      backslashes += 1;
    }
    const openingStart = index + (backslashes % 2);
    const delimiterLength = runEnd - openingStart;
    if (delimiterLength === 0) {
      index = runEnd;
      continue;
    }

    let closeStart = -1;
    let closeEnd = -1;
    for (let candidateStart = runEnd; candidateStart < paragraph.length;) {
      if (paragraph[candidateStart] !== "`") {
        candidateStart += 1;
        continue;
      }
      let candidateEnd = candidateStart + 1;
      while (paragraph[candidateEnd] === "`") {
        candidateEnd += 1;
      }
      if (candidateEnd - candidateStart === delimiterLength) {
        closeStart = candidateStart;
        closeEnd = candidateEnd;
        break;
      }
      candidateStart = candidateEnd;
    }
    if (closeStart < 0) {
      index = runEnd;
    } else if (commandStart < closeStart) {
      return paragraphStart + closeEnd;
    } else {
      index = closeEnd;
    }
  }
  return markdown.length;
}

function markdownTableCellBounds(markdown, lineStart, lineEnd, position) {
  let start = lineStart;
  let end = lineEnd;
  for (let index = lineStart; index < lineEnd; index += 1) {
    if (markdown[index] !== "|" || markdown[index - 1] === "\\") {
      continue;
    }
    if (index < position) {
      start = index + 1;
    } else {
      end = index;
      break;
    }
  }
  return { start, end };
}

function isTableDelimiter(line) {
  const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length > 1 && cells.every(cell => /^\s*:?-{3,}:?\s*$/.test(cell));
}

/** Checks whether a command sits in a Markdown table row outside fenced examples. */
function isMarkdownTableRow(markdown, position, activeFence = activeFenceAt(markdown, position)) {
  if (activeFence !== null) {
    return false;
  }
  const lineStart = markdown.lastIndexOf("\n", position - 1) + 1;
  const lineEnd = markdown.indexOf("\n", position);
  const line = markdown.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
  if (!/(?<!\\)\|/.test(line)) {
    return false;
  }
  if (/^\s*\|/.test(line) || /\|\s*$/.test(line)) {
    return true;
  }

  const precedingLines = markdown.slice(0, lineStart).split(/\r?\n/);
  if (precedingLines.at(-1) === "") {
    precedingLines.pop();
  }
  for (let index = precedingLines.length - 1; index >= 0; index -= 1) {
    const precedingLine = precedingLines[index];
    if (!precedingLine.trim()) {
      return false;
    }
    if (isTableDelimiter(precedingLine)) {
      return true;
    }
    if (!/(?<!\\)\|/.test(precedingLine)) {
      return false;
    }
  }
  return false;
}

/** Collects MCP tool names and CLI references mentioned in skill markdown. */
function skillReferences(root, commandPaths = null) {
  const files = [
    `${SKILL_DIR}/SKILL.md`,
    ...REFERENCE_FILES.map((reference) => `${SKILL_DIR}/${reference}`)
  ];
  const toolNames = new Set();
  const cliTokens = new Set();
  const cliSyntaxFailures = new Set();
  const cliInvocations = [];
  for (const file of files) {
    if (!existsSync(join(root, file))) {
      continue;
    }
    const text = readText(root, file);
    for (const match of text.matchAll(/`([a-z_][a-z0-9_]*)(\(\{\}\))?`/g)) {
      const [token, name, invocation] = match;
      // The agent-runs schema uses this exact field for both input and result.
      // Classify the occurrence, not the name, so a tool reference still fails.
      if (name === "repo_id" && invocation === undefined) {
        const before = text.slice(0, match.index);
        const after = text.slice(match.index + token.length);
        if (
          /\b(?:field|parameter|argument|property)[ \t]+(?:named[ \t]+)?$/i.test(before) ||
          /^[ \t]+(?:field|parameter|argument|property)\b/i.test(after) ||
          (/\b(?:the|a)[ \t]+returned[ \t]+$/i.test(before) &&
            /^[ \t]*(?:[.,;!?]|\r?\n|$)/.test(after))
        ) {
          continue;
        }
      }
      toolNames.add(name);
    }
    // Join indented prose wraps; list, table, and fenced rows keep their boundaries.
    // Keep blank lines intact because they end a documented invocation.
    const normalizedText = text.replace(/&lt;\/(?=(?:connect-gpt|gpt-repo)\b)/gi, " ");
    const cliText = normalizedText
      .replace(
        /^([^\r\n]*\S)[ \t]*\r?\n(?=[ \t]+(?!(?:[-+*]|\d+[.)])[ \t]+)(?!(?:`{3,}|~{3,}))\S)/gm,
        (match, previousLine, offset) => {
          if (markdownFence(previousLine)) {
            return match;
          }
          const nextLineStart = offset + match.length;
          return isMarkdownTableRow(normalizedText, nextLineStart) ? match : `${previousLine} `;
        }
      )
      // Keep the quoted config path as one argument and out of flag scanning.
      .replace(
        /(?<![\w./-])(--config(?:[ \t]+|=))(?:"(?:[^"\\\r\n]|\\.)+"|'[^'\r\n]+')/g,
        "$1PATH"
      )
      // A quoted display name is one CLI value, even when it contains flag-like text.
      .replace(
        /(?<![\w./-])(--name[ \t]+)(?:"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')/g,
        "$1NAME"
      );
    for (const match of cliText.matchAll(/(?<![\w./-])(?:connect-gpt|gpt-repo)\s+(?:config\s+)?--config(?:[ \t]+|=)(\S+)(?:[ \t]+(\S+))?/g)) {
      if ([match[1], match[2]].some(argument => argument && /["']/.test(argument))) {
        cliSyntaxFailures.add("skill has a malformed quoted --config path");
      }
    }
    const commands = [...cliText.matchAll(/(?<![\w./-])(connect-gpt|gpt-repo)(\s+)(?:--config(?:[ \t]+|=)[^\s"']+(\s+))?([cC][oO][nN][fF][iI][gG](?:\s+(?:--config(?:[ \t]+|=)[^\s"']+\s+)?[A-Za-z][A-Za-z0-9-]*)?|[A-Za-z][A-Za-z0-9-]*)(?=$|[\s.,;:!?)}\]\\`*|]|&gt;|<\/code>|&lt;\/code&gt;|&amp;lt;\/code&amp;gt;)/g)];
    for (const match of cliText.matchAll(/(?<![\w./-])(connect-gpt|gpt-repo)\s+--config[^\r\n]*\r?\n[ \t]*\r?\n/g)) {
      if (!commands.some(command => command.index === match.index)) {
        cliSyntaxFailures.add(`skill separates ${match[1]} from a CLI command with a paragraph break`);
      }
    }
    for (const [index, match] of commands.entries()) {
      const [, command, separator, afterConfig, reference] = match;
      const paragraphBreak = /\r?\n[ \t]*\r?\n/;
      const activeFence = activeFenceAt(cliText, match.index);
      const normalizedReference = reference.replace(
        /^(config)\s+--config(?:[ \t]+|=)[^\s"']+\s+/,
        "$1 ",
      );
      const normalized = paragraphBreak.test(reference)
        ? normalizedReference
        : normalizedReference.replace(/\s+/g, " ");
      const commandPathForClassification = normalizedReference.replace(/\s+/g, " ").toLowerCase();
      const nestedConfigOption = /^config\s+--config(?:[ \t]+|=)/.test(reference);
      const explicitConfigOption = afterConfig !== undefined || nestedConfigOption;
      const explicitConfigCommand = /^config [A-Za-z][A-Za-z0-9-]*$/.test(normalized);
      if (activeFence === null && commandPaths && normalized !== normalized.toLowerCase()
          && !commandPaths.has(commandPathForClassification) && !explicitConfigCommand
          && !explicitConfigOption) {
        continue;
      }
      if (paragraphBreak.test(separator) || paragraphBreak.test(afterConfig ?? "")
          || (nestedConfigOption && paragraphBreak.test(reference))) {
        cliSyntaxFailures.add(`skill separates ${command} from a CLI command with a paragraph break`);
        continue;
      }
      cliTokens.add(normalized);
      // Stop at the next command or paragraph boundary, including after positional args.
      const tableRow = isMarkdownTableRow(cliText, match.index, activeFence);
      const lineEnd = cliText.indexOf("\n", match.index);
      const nextCommand = commands[index + 1]?.index ?? cliText.length;
      const fenceBoundary = nextFenceBoundary(cliText, match.index, activeFence);
      const inlineCodeBoundary = nextInlineCodeBoundary(cliText, match.index, activeFence);
      const tailEnd = Math.min(
        tableRow && lineEnd !== -1 ? lineEnd : cliText.length,
        nextCommand,
        fenceBoundary,
        inlineCodeBoundary
      );
      const tail = cliText.slice(match.index + match[0].length, tailEnd);
      // A pipe ends the invocation only when the command is in a table row.
      const [cell] = tableRow
        ? tail.split(/(?<!\\)\|/, 1)
        : [tail];
      const [paragraph] = cell.split(/\r?\n[ \t]*\r?\n/, 1);
      const [args] = paragraph.split(/\r?\n(?=[ \t]*(?:[-+*]|\d+[.)])[ \t]+)/, 1);
      cliInvocations.push({
        command: normalized,
        flags: [...args.matchAll(/--[A-Za-z][A-Za-z0-9-]*/g)].map((flag) => flag[0])
      });
    }
    // Require at least one letter after the dashes so YAML frontmatter and
    // markdown horizontal rules (---) are not mistaken for CLI flags.
    for (const match of cliText.matchAll(/--([A-Za-z][A-Za-z0-9-]*)/g)) {
      cliTokens.add("--" + match[1]);
    }
  }
  return { files, toolNames, cliTokens, cliSyntaxFailures, cliInvocations };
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

export function checkReferenceLinks(root, failures) {
  const skillPath = join(root, `${SKILL_DIR}/SKILL.md`);
  if (!existsSync(skillPath)) {
    return;
  }
  const text = readText(root, `${SKILL_DIR}/SKILL.md`);
  const referencesRoot = resolve(root, SKILL_DIR, "references");
  for (const match of text.matchAll(/\((references\/[^)]+)\)/g)) {
    const referencePath = match[1].split("#", 1)[0];
    const target = resolve(root, SKILL_DIR, referencePath);
    const relativeTarget = relative(referencesRoot, target);
    const staysInReferences = relativeTarget !== "" && relativeTarget !== ".."
      && !relativeTarget.startsWith(`..${sep}`) && !isAbsolute(relativeTarget);
    if (!staysInReferences) {
      failures.push(`SKILL.md links outside references ${match[1]}`);
    } else if (!existsSync(target)) {
      failures.push(`SKILL.md links to a missing reference ${match[1]}`);
    }
  }
}

export function checkToolNames(root, failures) {
  const registryPath = join(root, "src/tools/registry.ts");
  if (!existsSync(registryPath)) {
    failures.push("canonical MCP tool registry is missing; skill references were not checked");
    return;
  }
  const names = canonicalToolNames(readText(root, "src/tools/registry.ts"));
  if (!Array.isArray(names) || names.length === 0) {
    failures.push("canonical MCP tool names could not be extracted; skill references were not checked");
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

export function checkCliReferences(root, failures) {
  const cliPath = join(root, "src/cli/connect-gpt.ts");
  if (!existsSync(cliPath)) {
    failures.push("CLI source is missing; skill command references were not checked");
    return;
  }
  const { commands, flags, addFlags } = cliContract(readText(root, "src/cli/connect-gpt.ts"));
  if (commands.size === 0) {
    failures.push("CLI command-path extraction found no commands");
    return;
  }
  const addOnlyFlags = new Set([...addFlags].filter((flag) => flag !== "--instance"));
  const addCommands = new Set(["add", "config add"]);
  const instanceCommands = new Set(["add", "config add", "remove", "config remove", "config status", "config reload"]);
  const { cliTokens, cliSyntaxFailures, cliInvocations } = skillReferences(root, commands);
  failures.push(...cliSyntaxFailures);
  for (const token of cliTokens) {
    if (token.startsWith("--")) {
      if (!flags.has(token)) {
        failures.push(`skill references unknown CLI flag ${token}`);
      }
    } else if (!commands.has(token)) {
      failures.push(`skill references unknown CLI command ${token}`);
    }
  }
  for (const { command, flags: options } of cliInvocations) {
    for (const flag of options) {
      if (flag === "--instance" && !instanceCommands.has(command)) {
        failures.push(`CLI flag ${flag} is not valid for ${command}`);
      } else if (addOnlyFlags.has(flag) && !addCommands.has(command)) {
        failures.push(`CLI flag ${flag} is not valid for ${command}`);
      }
    }
  }
}

function checkVersionParity(root, failures) {
  const manifestPath = join(root, `${PLUGIN_ROOT}/plugin.json`);
  const packagePath = join(root, "package.json");
  const skillPath = join(root, `${SKILL_DIR}/SKILL.md`);
  const manifestExists = existsSync(manifestPath);
  const packageExists = existsSync(packagePath);
  const skillExists = existsSync(skillPath);
  if (!manifestExists) {
    failures.push("plugin manifest is missing; version parity was not checked");
  }
  if (!packageExists) {
    failures.push("root package.json is missing; version parity was not checked");
  }

  const markerLines = skillExists
    ? readText(root, `${SKILL_DIR}/SKILL.md`)
      .split(/\r?\n/)
      .filter((line) => line.trimStart().startsWith("Release SemVer"))
    : [];
  let skillVersion;
  if (markerLines.length !== 1) {
    failures.push("Skill must contain exactly one Release SemVer marker");
  } else {
    const marker = /^Release SemVer: ((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?: \(unreleased[^)\r\n]*\))?$/.exec(markerLines[0]);
    if (!marker) {
      failures.push("Skill Release SemVer marker is malformed; expected X.Y.Z with an optional unreleased annotation");
    } else {
      skillVersion = marker[1];
    }
  }

  if (!manifestExists || !packageExists) {
    return;
  }
  const manifestText = readText(root, `${PLUGIN_ROOT}/plugin.json`);
  const manifest = JSON.parse(manifestText);
  const pkg = JSON.parse(readText(root, "package.json"));
  const newline = manifestText.includes("\r\n") ? "\r\n" : "\n";
  const canonicalManifest = JSON.stringify(manifest, null, 2).replaceAll("\n", newline) + newline;
  if (canonicalManifest !== manifestText) {
    failures.push(
      "plugin manifest must use canonical JSON formatting required for deterministic version generation",
    );
  }
  if (manifest.version !== pkg.version) {
    failures.push(
      `plugin version ${manifest.version} does not match package version ${pkg.version}`
    );
  }
  if (manifest.name !== pkg.name) {
    failures.push(`plugin name ${manifest.name} does not match package name ${pkg.name}`);
  }
  if (skillVersion !== undefined
      && (skillVersion !== manifest.version || skillVersion !== pkg.version)) {
    failures.push(
      `Skill Release SemVer ${skillVersion} does not match package/plugin versions ${pkg.version}/${manifest.version}`
    );
  }
}

/** Allows identified empty bootstrap catalogs and checks the unique package release entry. */
function checkCatalog(root, failures) {
  const catalogPath = join(root, ".agents/plugins/marketplace.json");
  if (!existsSync(catalogPath)) {
    failures.push("Codex catalog is missing at .agents/plugins/marketplace.json");
    return;
  }
  let catalog;
  try {
    catalog = JSON.parse(readText(root, ".agents/plugins/marketplace.json"));
  } catch {
    failures.push("Codex catalog could not be read as JSON");
    return;
  }
  if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)
      || !Array.isArray(catalog.plugins)) {
    failures.push("Codex catalog must be an object with a plugins array");
    return;
  }
  if (catalog.name !== CODEX_MARKETPLACE_NAME
      || catalog.interface?.displayName !== CODEX_MARKETPLACE_DISPLAY_NAME) {
    failures.push("Codex catalog has the wrong stable marketplace name or display name");
    return;
  }
  if (catalog.plugins.length === 0) {
    return;
  }
  if (!catalog.plugins.every((plugin) => plugin !== null && typeof plugin === "object"
      && !Array.isArray(plugin) && typeof plugin.name === "string" && plugin.name.length > 0)) {
    failures.push("Codex catalog plugins must be objects with nonempty string names");
    return;
  }
  const entries = catalog.plugins.filter((plugin) => plugin.name === "gpt-repo-mcp");
  if (entries.length !== 1) {
    failures.push("nonempty Codex catalog must contain exactly one gpt-repo-mcp entry");
    return;
  }
  const ref = entries[0].source?.ref;
  const match = typeof ref === "string"
    ? /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.exec(ref)
    : null;
  if (!match || match[0] !== ref) {
    failures.push("catalog entry for gpt-repo-mcp does not use a final vX.Y.Z release tag");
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
