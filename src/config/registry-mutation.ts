import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_OPERATIONS_POLICY, SHIP_VALIDATION_TEST_PATH_GLOBS } from "../policies/operations-defaults.js";
import { DEFAULT_WRITE_POLICY } from "../policies/write-defaults.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import type { RegistryMutation, RegistryMutationResult } from "../runtime/configuration-admin-protocol.js";
import type { RegistryOwner } from "../runtime/configuration-publisher-process.js";
import { validateConfigurationPath } from "../runtime/configuration-publisher.js";
import type { ConfigurationRevisionState, ConfigurationRevisionStore } from "../services/configuration-revision-store.js";
import { RepoReaderConfigSchema, type RepoReaderConfig } from "./schema.js";

type PermissionMode = "read" | "write" | "ship";
type Saved = Omit<Extract<RegistryMutationResult, { outcome: "saved" }>, "activation">;
export type OfflineResult = Saved | Exclude<RegistryMutationResult, { outcome: "saved" }>;
type LiveEdit = {
  state: ConfigurationRevisionState;
  canRemove: (requested: string, matched: string) => boolean;
  activate: (bytes: Buffer) => Promise<ConfigurationRevisionState>;
};

function conflict(reason: string) {
  return { outcome: "conflict" as const, reason };
}

/** The caller owns the registry and serializes this entire operation, including activation. */
export async function editRegistry(
  path: string, owner: RegistryOwner, intent: RegistryMutation, live: LiveEdit
): Promise<RegistryMutationResult>;
export async function editRegistry(path: string, owner: RegistryOwner, intent: RegistryMutation): Promise<OfflineResult>;
export async function editRegistry(
  path: string, owner: RegistryOwner, intent: RegistryMutation, live?: LiveEdit
): Promise<OfflineResult | RegistryMutationResult> {
  const prepared = await prepareEdit(path, intent, live).catch((error) => {
    if (!live) throw error; // Keep the local editor's detailed validation diagnostics.
    return conflict("Cannot read or validate the registry or repository root. Check the selected paths and file contents.");
  });
  if ("outcome" in prepared) return prepared;
  const { bytes, registration } = prepared;
  const result = await owner.publish(bytes);
  if (result.outcome === "not-published" || result.outcome === "indeterminate") return result;
  const saved: Saved = {
    outcome: "saved", registration,
    saved_sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(result.outcome === "published-cleanup-warning" ? { warning: result.reason } : {})
  };
  if (!live) return saved;
  try {
    const state = await live.activate(bytes);
    return { ...saved, activation: {
      outcome: "accepted",
      effective_generation: state.effectiveHotRevision.generation,
      accepted_source_sha256: state.acceptedCandidate.sourceSha256,
      pending_restart: state.pendingRestart !== undefined
    } };
  } catch {
    return { ...saved, activation: { outcome: "rejected" } };
  }
}

// File and root checks can fail while an intent waits in the queue. Complete
// them before publication so these failures have a definite no-save outcome.
async function prepareEdit(path: string, intent: RegistryMutation, live?: LiveEdit) {
  const validation = await validateConfigurationPath(path);
  if (validation.outcome !== "ready") return conflict(validation.reason);
  const raw = await readFile(path).catch((error) => {
    if (!live && isNotFoundError(error)) return undefined;
    throw error;
  });
  if (live && (!raw || createHash("sha256").update(raw).digest("hex") !== live.state.acceptedCandidate.sourceSha256)) {
    return conflict("The saved registry differs from the accepted revision. Inspect status before reloading.");
  }
  const config: RepoReaderConfig = RepoReaderConfigSchema.parse(raw ? JSON.parse(raw.toString("utf8")) : {});
  const id = normalizeRepoId(intent.repo_id);
  if (!id) return conflict("Invalid repo_id.");
  let registration;
  if (intent.action === "add") {
    if (id !== intent.repo_id || !isAbsolute(intent.root) || await realpath(intent.root) !== intent.root ||
        !(await stat(intent.root)).isDirectory() || (!intent.allow_non_git && !await looksLikeGitRepository(intent.root))) {
      return conflict("The repository ID or canonical root is invalid.");
    }
    if (config.repos.some((repo) => repo.repo_id === id)) return conflict('Duplicate repo_id: "' + id + '".');
    for (const repo of config.repos) {
      if (await canonicalizeForCompare(repo.root) === intent.root) return conflict('Duplicate root: "' + intent.root + '".');
    }
    registration = { repo_id: id, display_name: intent.display_name, root: intent.root };
    config.repos.push({
      ...registration,
      ...createModeConfig(intent.mode),
      ...(intent.allow_non_git ? { allow_non_git: true } : {})
    });
  } else {
    const exact = config.repos.filter((repo) => repo.repo_id === intent.repo_id);
    const matches = exact.length ? exact : config.repos.filter((repo) => normalizeRepoId(repo.repo_id) === id);
    if (!matches.length) return conflict('repo_id does not exist: "' + intent.repo_id + '"');
    if (matches.length !== 1) return conflict('Ambiguous repo_id "' + intent.repo_id + '".');
    const target = matches[0];
    if (live && (!live.canRemove(intent.repo_id, target.repo_id) ||
        live.state.acceptedCandidate.registry.get(target.repo_id).root !== await canonicalizeForCompare(target.root))) {
      return conflict("The removal target has changed. Check its exact ID and root.");
    }
    registration = { repo_id: target.repo_id, display_name: target.display_name, root: target.root };
    config.repos.splice(config.repos.indexOf(target), 1);
  }

  const bytes = Buffer.from(JSON.stringify(config, null, 2) + "\n");
  return { bytes, registration };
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

export function normalizeRepoId(value: string): string {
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

export async function looksLikeGitRepository(root: string): Promise<boolean> {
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

/** The server holds ownership even when its administrative endpoint is unavailable. */
export function createRegistryWriter(
  path: string, owner: RegistryOwner, store: ConfigurationRevisionStore, shuttingDown: () => boolean
) {
  const available = () => owner.available() && !shuttingDown();
  return {
    available,
    mutate(intent: RegistryMutation, generation: number): Promise<RegistryMutationResult> {
      const deadline = performance.now() + 30_000;
      return store.mutate(async (activate) => {
        if (!available() || performance.now() >= deadline) return conflict("Writer unavailable or admission expired.");
        return editRegistry(path, owner, intent, {
          state: store.getState(),
          canRemove: (requested, matched) => store.canRemove(requested, matched, generation),
          activate
        });
      });
    }
  };
}
