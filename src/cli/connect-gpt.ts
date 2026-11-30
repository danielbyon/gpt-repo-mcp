#!/usr/bin/env node

import { readFile, realpath, stat } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_OPERATIONS_POLICY, SHIP_VALIDATION_TEST_PATH_GLOBS } from "../policies/operations-defaults.js";
import { DEFAULT_WRITE_POLICY } from "../policies/write-defaults.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { ConfigurationAdminIpcError } from "../runtime/configuration-admin-error.js";
import { ConfigurationAdminTargetError } from "../runtime/configuration-admin-client.js";
import {
  publishConfiguration,
  validateConfigurationPath,
  type ConfigurationPublicationOutcome
} from "../runtime/configuration-publisher.js";
import { createConfigurationSourceIdentity, type ConfigurationSourceIdentity } from "../config/config-source-identity.js";
import {
  loadConfig,
  readConfigDocument,
  resolveConfigPathSelection,
  writeConfigAtomic
} from "../config/store.js";
import { validateConfigDocument } from "../config/validation.js";
import { reloadConfigurationAdmin, statusConfigurationAdmin } from "../runtime/configuration-admin-client.js";
import type {
  ConfigurationAdminReloadResponse,
  ConfigurationAdminStatusResponse
} from "../runtime/configuration-admin-protocol.js";
import { runDoctor, type DoctorChecks } from "./connect-gpt-doctor.js";

type CliIo = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdin?: NodeJS.ReadStream;
  doctorChecks?: Partial<DoctorChecks>;
  configurationAdminReload?: (options: {
    selectedSourceIdentity: ConfigurationSourceIdentity;
    instancePid?: number;
  }) => Promise<ConfigurationAdminReloadResponse>;
  configurationAdminStatus?: (options: {
    selectedSourceIdentity: ConfigurationSourceIdentity;
    allowNoSource: boolean;
    instancePid?: number;
  }) => Promise<ConfigurationAdminStatusResponse>;
  configurationPublisher?: typeof publishConfiguration;
};

type AddOptions = {
  allowNonGit: boolean;
  mode?: PermissionMode;
  repoIdOverride?: string;
  displayNameOverride?: string;
  path?: string;
  instancePid?: number;
};

type PermissionMode = "read" | "write" | "ship";

const usage = [
  "Usage:",
  "  gpt-repo doctor [--config <path>]",
  "  gpt-repo list [--config <path>]",
  "  gpt-repo add <path> [--mode read|write|ship] [--id <repo_id>] [--name <display_name>] [--allow-non-git] [--instance <PID>] [--config <path>]",
  "  gpt-repo remove <repo_id> [--instance <PID>] [--config <path>]",
  "  gpt-repo config reload [--instance <PID>] [--config <path>]",
  "  gpt-repo config status [--instance <PID>] [--config <path>]",
  "  gpt-repo check [--config <path>]",
  "",
  "Compatibility:",
  "  connect-gpt config list|add|remove|check|reload|status"
].join("\n");

export async function runConnectGptCli(argv: string[], io: CliIo = defaultIo()): Promise<number> {
  let adminOperation: "reload" | "status" | undefined;
  try {
    const { args, configOverride } = parseGlobalArgs(argv);
    const configSelection = resolveConfigPathSelection({
      cliConfigPath: configOverride,
      env: io.env,
      cwd: io.cwd
    });
    const configPath = configSelection.path;

    const command = normalizeCommand(args);

    if (command.name === "doctor") {
      if (args.length !== 1) {
        throw new CliError("Usage: gpt-repo doctor [--config <path>]");
      }
      return await runDoctor(configPath, io);
    }

    if (command.name === "list") {
      return await handleList(configPath, io);
    }

    if (command.name === "add") {
      return await handleAdd(command.args, configPath, configSelection.selected_value, io);
    }

    if (command.name === "remove") {
      return await handleRemove(command.args, configPath, configSelection.selected_value, io);
    }

    if (command.name === "check") {
      return await handleCheck(configPath, io);
    }

    if (args[0] !== "config") {
      throw new CliError(`Unknown command "${args[0] ?? ""}".\n${usage}`);
    }

    if (args[1] === "list") {
      return await handleList(configPath, io);
    }

    if (args[1] === "add") {
      return await handleAdd(args.slice(2), configPath, configSelection.selected_value, io);
    }

    if (args[1] === "remove") {
      return await handleRemove(args.slice(2), configPath, configSelection.selected_value, io);
    }

    if (args[1] === "check") {
      return await handleCheck(configPath, io);
    }

    if (args[1] === "reload") {
      adminOperation = "reload";
      return await handleReload(args.slice(2), configSelection.selected_value, io);
    }

    if (args[1] === "status") {
      adminOperation = "status";
      return await handleStatus(args.slice(2), configSelection, io);
    }

    throw new CliError(`Unknown config command "${args[1] ?? ""}".\n${usage}`);
  } catch (error) {
    const message = error instanceof ConfigurationAdminIpcError
      ? formatConfigurationAdminError(error, adminOperation)
      : error instanceof CliError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    io.stderr(`Error: ${message}`);
    return 1;
  }
}

async function handleStatus(
  args: string[],
  configSelection: ReturnType<typeof resolveConfigPathSelection>,
  io: CliIo
): Promise<number> {
  let instancePid: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== "--instance" || instancePid !== undefined) {
      throw new CliError("Usage: gpt-repo config status [--instance <PID>]");
    }
    const rawPid = args[index + 1];
    if (!rawPid || !/^[1-9][0-9]*$/.test(rawPid)) {
      throw new CliError("--instance requires a positive server PID.");
    }
    instancePid = Number(rawPid);
    if (!Number.isSafeInteger(instancePid)) {
      throw new CliError("--instance requires a positive server PID.");
    }
    index += 1;
  }

  const selectedSourceIdentity = createConfigurationSourceIdentity(configSelection.selected_value, io.cwd);
  if (selectedSourceIdentity.status !== "available") {
    throw new CliError("The selected configuration path cannot be compared safely; status was not requested.");
  }
  const getStatus = io.configurationAdminStatus ?? statusConfigurationAdmin;
  const response = await getStatus({
    selectedSourceIdentity,
    allowNoSource: configSelection.selected_by === "default",
    ...(instancePid === undefined ? {} : { instancePid })
  });
  return printConfigurationStatus(response, io);
}

function printConfigurationStatus(response: ConfigurationAdminStatusResponse, io: CliIo): number {
  const acceptedSource = response.accepted_candidate.source_status === "none"
    ? "source=absent"
    : `sha256=${response.accepted_candidate.source_sha256}`;
  io.stdout(`Server PID: ${response.server_pid}`);
  io.stdout(`Source: ${formatSourceIdentity(response.source_identity)}`);
  io.stdout(
    `Accepted candidate: ${acceptedSource} ` +
    `repositories=${response.accepted_candidate.repository_count} ` +
    `restart_fields=${formatFieldNames(response.accepted_candidate.restart_fields)}`
  );
  io.stdout(`Saved file: ${formatSavedSource(response.saved_source)}`);
  io.stdout(
    `Effective hot revision: generation=${response.active_hot_revision.generation} ` +
    `repositories=${response.active_hot_revision.repository_count}`
  );
  io.stdout(`Initialized restart fields: ${formatFieldNames(response.initialized_restart_fields)}`);
  io.stdout(`Pending restart fields: ${formatFieldNames(response.pending_restart_fields)}`);
  io.stdout(`Last reload outcome: ${response.last_reload_outcome}`);
  return response.saved_source.status === "read-failed"
    || response.saved_source.status === "invalid-json"
    || response.saved_source.status === "validation-failed"
    ? 1
    : 0;
}

function formatSavedSource(source: ConfigurationAdminStatusResponse["saved_source"]): string {
  switch (source.status) {
    case "no-source":
      return "no configuration file is bound to this instance";
    case "read-failed":
      return `read-failed code=${source.code}`;
    case "invalid-json":
      return `invalid-json sha256=${source.source_sha256}`;
    case "validation-failed":
      return `validation-failed category=${source.category} sha256=${source.source_sha256} ` +
        `issue_codes=${source.issue_codes.join(",") || "none"}` +
        `${source.issue_codes_truncated ? ",…" : ""}`;
    case "valid":
      return `valid sha256=${source.source_sha256} matches_accepted=${source.matches_accepted} ` +
        `repositories=${source.repository_count} restart_fields=${formatFieldNames(source.restart_fields)}`;
  }
}

function formatSourceIdentity(source: ConfigurationAdminStatusResponse["source_identity"]): string {
  if (source.status === "none") return "none (intentional no-source instance)";
  if (source.status === "unavailable") return `unavailable (${source.reason})`;
  return `${source.platform}:${source.path}`;
}

function formatFieldNames(names: readonly string[]): string {
  return names.length === 0 ? "none" : names.join(",");
}

async function handleList(configPath: string, io: CliIo): Promise<number> {
  const config = await loadConfig(configPath);
  if (config.repos.length === 0) {
    io.stdout("No approved repositories configured. Use `gpt-repo add <path>`.");
    return 0;
  }

  io.stdout("repo_id\tdisplay_name\troot");
  for (const repo of config.repos) {
    io.stdout(`${repo.repo_id}\t${repo.display_name}\t${repo.root}`);
  }
  return 0;
}

async function handleAdd(
  args: string[],
  configPath: string,
  selectedPath: string,
  io: CliIo
): Promise<number> {
  const options = parseAddArgs(args);
  if (!options.path) {
    throw new CliError("Missing path for `gpt-repo add <path>`.");
  }
  await requireSupportedConfigPath(configPath);
  const mode = await resolvePermissionMode(options, io);

  const candidatePath = resolve(io.cwd, options.path);
  const candidateRoot = await realpath(candidatePath);
  const candidateStats = await stat(candidateRoot);
  if (!candidateStats.isDirectory()) {
    throw new CliError(`Path is not a directory: ${candidateRoot}`);
  }
  if (!options.allowNonGit && !await looksLikeGitRepository(candidateRoot)) {
    throw new CliError("Path is not a git repository. Pass --allow-non-git to override.");
  }

  const inferredName = await inferDisplayName(candidateRoot);
  const inferredId = normalizeRepoId(options.repoIdOverride ?? inferredName);
  if (!inferredId) {
    throw new CliError("Could not infer a valid repo_id. Pass --id <repo_id>.");
  }
  const displayName = options.displayNameOverride ?? inferredName;

  const config = await loadConfig(configPath);
  if (config.repos.some((repo) => repo.repo_id === inferredId)) {
    throw new CliError(`Duplicate repo_id: "${inferredId}".`);
  }

  const existingRoots = await Promise.all(config.repos.map(async (repo) => ({
    repo_id: repo.repo_id,
    root: await canonicalizeForCompare(repo.root)
  })));
  if (existingRoots.some((entry) => entry.root === candidateRoot)) {
    throw new CliError(`Duplicate root: "${candidateRoot}".`);
  }

  config.repos.push({
    repo_id: inferredId,
    display_name: displayName,
    root: candidateRoot,
    ...createModeConfig(mode),
    ...(options.allowNonGit ? { allow_non_git: true } : {})
  });
  const publication = await writeConfigAtomic(configPath, config, io.configurationPublisher);
  const publicationStatus = reportPublicationFailure(publication, configPath, io);
  if (publicationStatus !== undefined) return publicationStatus;

  io.stdout(`Added repo_id=${inferredId}`);
  io.stdout(`display_name=${displayName}`);
  io.stdout(`mode=${mode}`);
  io.stdout(`root=${candidateRoot}`);
  return await activateSavedConfiguration(configPath, selectedPath, options.instancePid, io);
}

async function handleRemove(
  args: string[],
  configPath: string,
  selectedPath: string,
  io: CliIo
): Promise<number> {
  const options = parseRemoveArgs(args);
  const repoIdArg = options.repoId;
  await requireSupportedConfigPath(configPath);

  const normalizedRepoId = normalizeRepoId(repoIdArg);
  if (!normalizedRepoId) {
    throw new CliError(`Invalid repo_id: "${repoIdArg}"`);
  }

  const config = await loadConfig(configPath);
  let index = config.repos.findIndex((repo) => repo.repo_id === repoIdArg);
  if (index < 0) {
    const normalizedMatches = config.repos
      .map((repo, repoIndex) => ({
        repo,
        repoIndex,
        normalized: normalizeRepoId(repo.repo_id)
      }))
      .filter((entry) => entry.normalized === normalizedRepoId);
    if (normalizedMatches.length === 1) {
      index = normalizedMatches[0].repoIndex;
    } else if (normalizedMatches.length > 1) {
      throw new CliError(`Ambiguous repo_id "${repoIdArg}". Use one of: ${normalizedMatches.map((entry) => entry.repo.repo_id).join(", ")}`);
    }
  }

  if (index < 0) {
    throw new CliError(`repo_id does not exist: "${repoIdArg}"`);
  }

  const [removed] = config.repos.splice(index, 1);
  const publication = await writeConfigAtomic(configPath, config, io.configurationPublisher);
  const publicationStatus = reportPublicationFailure(publication, configPath, io);
  if (publicationStatus !== undefined) return publicationStatus;
  io.stdout(`Removed repo_id=${removed.repo_id} display_name=${removed.display_name} root=${removed.root}`);
  return await activateSavedConfiguration(configPath, selectedPath, options.instancePid, io);
}

async function requireSupportedConfigPath(configPath: string): Promise<void> {
  const validation = await validateConfigurationPath(configPath);
  if (validation.outcome !== "ready") {
    throw new CliError(`Configuration path cannot be safely edited: ${validation.reason}`);
  }
}

function reportPublicationFailure(
  publication: ConfigurationPublicationOutcome,
  configPath: string,
  io: CliIo
): number | undefined {
  if (publication.outcome === "published") return undefined;
  if (publication.outcome === "published-cleanup-warning") {
    io.stderr(`Warning: configuration was saved to ${configPath}, but staging cleanup failed: ${publication.reason}`);
    return undefined;
  }
  if (publication.outcome === "not-published") {
    io.stderr(`Configuration was not saved; the original file was verified unchanged. ${publication.reason}`);
    return 1;
  }
  io.stderr(`Configuration persistence outcome is indeterminate for ${configPath}; activation was not attempted. ${publication.reason}`);
  return 1;
}

async function activateSavedConfiguration(
  configPath: string,
  selectedPath: string,
  instancePid: number | undefined,
  io: CliIo
): Promise<number> {
  const sourceIdentity = createConfigurationSourceIdentity(selectedPath, io.cwd);
  if (sourceIdentity.status !== "available") {
    if (instancePid !== undefined) {
      const reason = sourceIdentity.status === "unavailable" ? sourceIdentity.reason : "no selected configuration source";
      io.stderr(`Configuration was saved, but activation was not attempted because explicit server PID ${instancePid} cannot be matched to this source (${reason}).`);
    } else {
      const reason = sourceIdentity.status === "unavailable"
        ? `unavailable (${sourceIdentity.reason})`
        : "not selected";
      io.stderr(`Configuration was saved to ${configPath}, but activation was not attempted because its source identity is ${reason}.`);
    }
    return 1;
  }

  const reload = io.configurationAdminReload ?? reloadConfigurationAdmin;
  let response: ConfigurationAdminReloadResponse;
  try {
    response = await reload({
      selectedSourceIdentity: sourceIdentity,
      ...(instancePid === undefined ? {} : { instancePid })
    });
  } catch (error) {
    if (error instanceof ConfigurationAdminTargetError && error.code === "AMBIGUOUS_INSTANCE") {
      const matchingPids = error.matchingPids;
      if (matchingPids && matchingPids.length > 0) {
        io.stderr(`Configuration was saved to ${configPath}, but activation was not attempted because multiple reachable servers match (PIDs: ${matchingPids.join(", ")}).`);
        io.stderr("Replace <PID> with one of the listed PIDs before running this reload command:");
        io.stderr(renderRecoveryCommand("reload", configPath, "<PID>"));
      } else {
        io.stderr(`Configuration was saved, but activation was not attempted. ${error.message}`);
      }
      return 1;
    }
    if (error instanceof ConfigurationAdminTargetError && error.code === "ADMIN_SOURCE_UNAVAILABLE") {
      io.stderr(`Configuration was saved, but activation was not attempted because the source identity is unavailable. ${error.message}`);
      return 1;
    }
    if (instancePid === undefined && (
      error instanceof ConfigurationAdminTargetError
        && error.code === "NO_MATCHING_INSTANCE"
    )) {
      reportManualActivation(configPath, io);
      return 0;
    }
    if (error instanceof ConfigurationAdminIpcError && error.phase === "indeterminate") {
      const pid = error.serverPid ?? instancePid;
      const target = pid === undefined ? "the selected server" : `server PID ${pid}`;
      io.stderr(`Configuration activation outcome is indeterminate for ${target}; do not repeat add or remove.`);
      io.stderr("Check status before taking further action:");
      io.stderr(renderRecoveryCommand("status", configPath, pid));
      io.stderr(error.message);
      return 1;
    }
    if (error instanceof ConfigurationAdminIpcError && error.phase === "pre-dispatch") {
      const target = instancePid === undefined ? "" : ` for server PID ${instancePid}`;
      io.stderr(`Configuration was saved, but activation was not dispatched${target}. ${error.message}`);
      return 1;
    }
    if (error instanceof ConfigurationAdminTargetError) {
      const target = instancePid === undefined ? "" : ` for server PID ${instancePid}`;
      io.stderr(`Configuration was saved, but activation was not attempted${target}. ${error.message}`);
      return 1;
    }
    io.stderr(`Configuration was saved, but activation failed${instancePid === undefined ? "" : ` for server PID ${instancePid}`}. ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (response.outcome === "rejected") {
    io.stderr(`Server PID ${response.server_pid} rejected this activation attempt [${response.rejection_code}]: ${response.rejection_message}`);
    io.stderr(`This attempt published no active configuration. The saved file remains at ${configPath}.`);
    io.stderr("After correcting the saved file, reload it with:");
    io.stderr(renderRecoveryCommand("reload", configPath, response.server_pid));
    return 1;
  }

  io.stdout(
    `Configuration accepted by server PID ${response.server_pid}: ` +
    `generation=${response.effective_generation}, fingerprint=${response.accepted_source_sha256}` +
    `${response.pending_restart ? ", restart settings pending" : ""}.`
  );
  return 0;
}

function reportManualActivation(configPath: string, io: CliIo): void {
  io.stdout(`Configuration saved to ${configPath}; activation is unconfirmed because no matching endpoint is reachable.`);
  io.stdout("Reload the saved configuration when the intended server is available:");
  io.stdout(renderRecoveryCommand("reload", configPath));
  io.stdout("If the intended server is stopped, restart it with this configuration path.");
}

/**
 * Renders recovery commands for POSIX-compatible shells on macOS/Linux and PowerShell on Windows.
 * The Windows form is not intended for Command Prompt, and neither form targets fish.
 */
function renderRecoveryCommand(
  operation: "reload" | "status",
  configPath: string,
  instancePid?: number | string
): string {
  const pidOption = instancePid === undefined
    ? ""
    : ` --instance ${quoteRecoveryArgument(String(instancePid))}`;
  return `gpt-repo config ${operation}${pidOption} --config ${quoteRecoveryArgument(configPath)}`;
}

function quoteRecoveryArgument(value: string): string {
  if (process.platform === "win32") {
    return `'${value.replace(/['\u2018\u2019]/g, (quote) => quote + quote)}'`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function handleCheck(configPath: string, io: CliIo): Promise<number> {
  const document = await readConfigDocument(configPath);
  const result = await validateConfigDocument(document);
  if (result.issues.length > 0) {
    io.stderr(`FAIL ${result.issues.length} issue(s) found.`);
    for (const issue of result.issues) {
      io.stderr(`- [${issue.code}] ${issue.message}`);
    }
    return 1;
  }

  io.stdout(`PASS ${result.config?.repos.length ?? 0} repo(s) validated.`);
  for (const warning of result.warnings) {
    io.stdout(`WARN [${warning.code}] ${warning.message}`);
  }
  return 0;
}

async function handleReload(args: string[], selectedPath: string, io: CliIo): Promise<number> {
  let instancePid: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== "--instance" || instancePid !== undefined) {
      throw new CliError("Usage: gpt-repo config reload [--instance <PID>]");
    }
    const rawPid = args[index + 1];
    if (!rawPid || !/^[1-9][0-9]*$/.test(rawPid)) {
      throw new CliError("--instance requires a positive server PID.");
    }
    instancePid = Number(rawPid);
    if (!Number.isSafeInteger(instancePid)) {
      throw new CliError("--instance requires a positive server PID.");
    }
    index += 1;
  }

  const selectedSourceIdentity = createConfigurationSourceIdentity(selectedPath, io.cwd);
  if (selectedSourceIdentity.status !== "available") {
    throw new CliError("The selected configuration path cannot be compared safely; reload was not dispatched.");
  }
  const reload = io.configurationAdminReload ?? reloadConfigurationAdmin;
  const response = await reload({ selectedSourceIdentity, ...(instancePid === undefined ? {} : { instancePid }) });
  if (response.outcome === "rejected") {
    io.stderr(
      `Configuration reload rejected [${response.rejection_code}]: ${response.rejection_message} ` +
      `(active generation=${response.active_effective_generation}, source_sha256=${response.active_source_sha256}).`
    );
    return 1;
  }

  io.stdout(
    `Reloaded configuration in server PID ${response.server_pid} ` +
    `(generation=${response.effective_generation}, source_sha256=${response.accepted_source_sha256}` +
    `${response.pending_restart ? ", restart settings pending" : ""}).`
  );
  return 0;
}

function normalizeCommand(args: string[]): { name?: string; args: string[] } {
  if (args[0] === "config") {
    return { name: args[1], args: args.slice(2) };
  }
  if (args[0] === "add" || args[0] === "list" || args[0] === "remove" || args[0] === "check" || args[0] === "doctor") {
    return { name: args[0], args: args.slice(1) };
  }
  return { name: args[0], args: args.slice(1) };
}

function formatConfigurationAdminError(
  error: ConfigurationAdminIpcError,
  operation: "reload" | "status" | undefined
): string {
  if (operation === "status") {
    return `Configuration status could not be verified. ${error.message}`;
  }
  if (error.phase === "indeterminate") {
    return `Configuration reload outcome is indeterminate. The server may have applied it. ${error.message}`;
  }
  return `Configuration reload was not dispatched. ${error.message}`;
}

function parseGlobalArgs(argv: string[]): { args: string[]; configOverride?: string } {
  const args: string[] = [];
  let configOverride: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--config") {
      const value = argv[index + 1];
      if (!value) {
        throw new CliError("Missing value for --config.");
      }
      configOverride = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      configOverride = arg.slice("--config=".length);
      if (!configOverride) {
        throw new CliError("Missing value for --config.");
      }
      continue;
    }
    args.push(arg);
  }
  return { args, configOverride };
}

function parseAddArgs(args: string[]): AddOptions {
  const options: AddOptions = { allowNonGit: false };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--allow-non-git") {
      options.allowNonGit = true;
      continue;
    }
    if (arg === "--read" || arg === "--write" || arg === "--ship") {
      options.mode = parsePermissionMode(arg.slice(2));
      continue;
    }
    if (arg === "--mode") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError("Missing value for --mode.");
      }
      options.mode = parsePermissionMode(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      options.mode = parsePermissionMode(arg.slice("--mode=".length));
      continue;
    }
    if (arg === "--id") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError("Missing value for --id.");
      }
      options.repoIdOverride = value;
      index += 1;
      continue;
    }
    if (arg === "--name") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError("Missing value for --name.");
      }
      options.displayNameOverride = value;
      index += 1;
      continue;
    }
    if (arg === "--instance") {
      if (options.instancePid !== undefined) throw new CliError("Usage: gpt-repo add <path> [--instance <PID>]");
      options.instancePid = parseInstancePid(args[index + 1]);
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    if (options.path) {
      throw new CliError(`Unexpected extra argument: ${arg}`);
    }
    options.path = arg;
  }

  return options;
}

function parseRemoveArgs(args: string[]): { repoId: string; instancePid?: number } {
  let repoId: string | undefined;
  let instancePid: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--instance") {
      if (instancePid !== undefined) throw new CliError("Usage: gpt-repo remove <repo_id> [--instance <PID>]");
      instancePid = parseInstancePid(args[index + 1]);
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) throw new CliError(`Unknown option: ${arg}`);
    if (repoId !== undefined) throw new CliError("Usage: gpt-repo remove <repo_id> [--instance <PID>]");
    repoId = arg;
  }
  if (!repoId) throw new CliError("Usage: gpt-repo remove <repo_id> [--instance <PID>]");
  return { repoId, ...(instancePid === undefined ? {} : { instancePid }) };
}

function parseInstancePid(rawPid: string | undefined): number {
  if (!rawPid || !/^[1-9][0-9]*$/.test(rawPid)) {
    throw new CliError("--instance requires a positive server PID.");
  }
  const instancePid = Number(rawPid);
  if (!Number.isSafeInteger(instancePid)) {
    throw new CliError("--instance requires a positive server PID.");
  }
  return instancePid;
}

function parsePermissionMode(value: string): PermissionMode {
  if (value === "read" || value === "write" || value === "ship") {
    return value;
  }
  throw new CliError(`Invalid mode "${value}". Use read, write, or ship.`);
}

async function resolvePermissionMode(options: AddOptions, io: CliIo): Promise<PermissionMode> {
  if (options.mode) {
    return options.mode;
  }
  if (io.stdin?.isTTY) {
    const rl = createInterface({ input: io.stdin, output: process.stdout });
    try {
      const answer = await rl.question("Permission mode? [read/write/ship] (read): ");
      const normalized = answer.trim().toLowerCase();
      return normalized ? parsePermissionMode(normalized) : "read";
    } finally {
      rl.close();
    }
  }
  return "read";
}

const SOLO_DEV_ALLOWED_GLOBS = ["**"];

function createModeConfig(mode: PermissionMode) {
  if (mode === "read") {
    return {
      writes: { enabled: false },
      operations: { enabled: false }
    };
  }

  const writes = {
    ...DEFAULT_WRITE_POLICY,
    enabled: true,
    allowed_globs: SOLO_DEV_ALLOWED_GLOBS
  };
  const operations = mode === "ship"
    ? {
        ...DEFAULT_OPERATIONS_POLICY,
        enabled: true,
        git_stage_enabled: true,
        git_commit_enabled: true,
        cleanup_enabled: true,
        validation_enabled: true,
        validation_test_path_globs: SHIP_VALIDATION_TEST_PATH_GLOBS
      }
    : { enabled: false };

  return { writes, operations };
}

async function inferDisplayName(root: string): Promise<string> {
  const packageName = await readPackageName(root);
  if (packageName) {
    return packageName;
  }
  return basename(root);
}

async function readPackageName(root: string): Promise<string | undefined> {
  const packageJsonPath = join(root, "package.json");
  try {
    const raw = await readFile(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown };
    if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
      return parsed.name.trim();
    }
    return undefined;
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

function normalizeRepoId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function canonicalizeForCompare(root: string): Promise<string> {
  const resolved = resolve(root);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (isNotFoundError(error)) {
      return resolved;
    }
    throw error;
  }
}

async function looksLikeGitRepository(root: string): Promise<boolean> {
  try {
    await stat(join(root, ".git"));
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

function defaultIo(): CliIo {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    stdin: process.stdin
  };
}

class CliError extends Error {}

const invokedPath = process.argv[1];
if (
  invokedPath &&
  await realpath(invokedPath) === await realpath(fileURLToPath(import.meta.url))
) {
  const code = await runConnectGptCli(process.argv.slice(2));
  process.exitCode = code;
}
