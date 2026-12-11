import { copyFile, lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GitCommitResult,
  GitRecoverResult,
  GitRestorePathsResult,
  GitStageCommitResult,
  GitStageResult,
  GitUnstageResult
} from "../contracts/git-operations.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { CleanupService } from "./cleanup-service.js";
import {
  decodeDiscoveredPathBytes,
  PathSandbox,
  validateDiscoveredRepoPath,
  validateRepoPath
} from "./path-sandbox.js";
import { OperationsPolicy } from "./operations-policy.js";
import { SecretScanner } from "./secret-scanner.js";
import { DelegationGateService } from "./delegation-gate-service.js";
import { GitService } from "./git-service.js";
import { IntegrationReviewService } from "./integration-review-service.js";
import { runGitBounded } from "./git-exec.js";
import {
  assertExistingParentWithinRoot,
  assertNoDuplicateDeletionPaths,
  assertRealPathWithinRoot,
  gitOperationEnv,
  isAllowedEnvTemplatePath,
  isGeneratedOrDependencyPath,
  isHardSecretPath,
  samePathSet
} from "./git-operation-safety.js";

type StageInput = {
  repo_id?: string;
  paths: string[];
  expected_head_sha: string;
  dry_run?: boolean;
};

type RestorePathsInput = StageInput;

type CommitInput = {
  repo_id?: string;
  message: string;
  expected_head_sha: string;
  expected_staged_paths: string[];
  dry_run?: boolean;
};

type StageCommitInput = {
  repo_id?: string;
  paths?: string[];
  review_pathset_id?: string;
  message: string;
  expected_head_sha: string;
  dry_run?: boolean;
};

type RecoverInput = {
  expected_head_sha: string;
  unstage_paths?: string[];
  restore_paths?: string[];
  cleanup_paths?: string[];
  discard_paths?: string[];
  dry_run?: boolean;
};

type StagedMutationEntry = { status: string; path: string };

type RestoreIndexSnapshot = {
  directory: string;
  indexFile: string;
};

export class GitOperationsService {
  private readonly secretScanner = new SecretScanner();
  private readonly sandbox: PathSandbox;

  constructor(
    private readonly root: string,
    private readonly policy: OperationsPolicy,
    private readonly delegationGate: DelegationGateService = new DelegationGateService(root)
  ) {
    this.sandbox = new PathSandbox(root);
  }

  async validateReviewBoundPaths(paths: string[]): Promise<string[]> {
    this.policy.assertReviewBoundStageCommitAllowed(paths);
    return this.validateStagePaths(paths);
  }

  async stage(input: StageInput): Promise<GitStageResult> {
    this.policy.assertStageAllowed(input.paths);
    const headSha = await this.assertExpectedHead(input.expected_head_sha);
    const paths = await this.validateStagePaths(input.paths);
    await this.authorizeStagedMutationPaths(paths);
    const gate = await this.delegationGate.assertAllowed({
      repo_id: input.repo_id ?? "unknown",
      paths,
      operation: "stage",
      head_sha: headSha,
      review_state_fingerprint: await this.reviewStateFingerprint()
    });

    if (!input.dry_run) {
      await this.git(["add", "--", ...paths]);
    }
    return {
      ok: true,
      dry_run: input.dry_run ?? false,
      head_sha: headSha,
      staged_paths: paths,
      skipped: [],
      warnings: gate.warnings
    };
  }

  async unstage(input: StageInput): Promise<GitUnstageResult> {
    this.policy.assertStageAllowed(input.paths);
    const headSha = await this.assertExpectedHead(input.expected_head_sha);
    const paths = await this.validateUnstagePaths(input.paths, this.sandbox.createOperation());

    if (!input.dry_run) {
      await this.git(["restore", "--staged", "--", ...paths]);
    }
    return {
      ok: true,
      dry_run: input.dry_run ?? false,
      head_sha: headSha,
      unstaged_paths: paths,
      skipped: [],
      warnings: []
    };
  }

  async restorePaths(input: RestorePathsInput): Promise<GitRestorePathsResult> {
    this.policy.assertRestoreAllowed(input.paths);
    const headSha = await this.assertExpectedHead(input.expected_head_sha);
    const paths = await this.validateExplicitPaths(input.paths, { scanEnvTemplateContent: false });
    const sandbox = this.sandbox.createOperation();
    const restoreIndex = await this.prepareRestoreIndex(paths, [], sandbox);

    try {
      if (!input.dry_run && restoreIndex) {
        await this.git(["restore", "--", ...paths], { GIT_INDEX_FILE: restoreIndex.indexFile });
      }
    } finally {
      if (restoreIndex) {
        await rm(restoreIndex.directory, { recursive: true, force: true });
      }
    }
    return {
      ok: true,
      dry_run: input.dry_run ?? false,
      head_sha: headSha,
      restored_paths: paths,
      skipped: [],
      warnings: []
    };
  }

  async commit(input: CommitInput): Promise<GitCommitResult> {
    this.policy.assertCommitAllowed(input.expected_staged_paths);
    const headBefore = await this.assertExpectedHead(input.expected_head_sha);
    this.validateCommitMessage(input.message);
    const expectedPaths = await this.validateExplicitPaths(input.expected_staged_paths, { scanEnvTemplateContent: false });
    const actualPaths = await this.stagedPaths();
    if (actualPaths.length === 0) {
      throw new RepoReaderError("GIT_NOTHING_STAGED", "No staged changes are available to commit.");
    }
    await this.validateExplicitPaths(actualPaths, { scanEnvTemplateContent: false });
    // Resolve both sides of staged renames before scanning template contents or hashing review state.
    const mutationEntries = await this.authorizeStagedMutationPaths(expectedPaths);
    if (!samePathSet(actualPaths, expectedPaths)) {
      throw new RepoReaderError("GIT_STAGED_PATHS_MISMATCH", "Actual staged paths do not match expected_staged_paths.", {
        diagnostics: { actual_paths: actualPaths, expected_paths: expectedPaths }
      });
    }
    await this.assertSafeStagedMutationEnvTemplateContent(actualPaths, mutationEntries);
    const gate = await this.delegationGate.assertAllowed({
      repo_id: input.repo_id ?? "unknown",
      paths: actualPaths,
      operation: "commit",
      head_sha: headBefore,
      review_state_fingerprint: await this.reviewStateFingerprint()
    });

    if (input.dry_run) {
      return {
        ok: true,
        dry_run: true,
        head_before: headBefore,
        committed_paths: actualPaths,
        warnings: gate.warnings
      };
    }

    await this.git(["commit", "-m", input.message]);
    const headAfter = await this.headSha();
    return {
      ok: true,
      dry_run: false,
      head_before: headBefore,
      head_after: headAfter,
      commit_sha: headAfter,
      committed_paths: actualPaths,
      warnings: gate.warnings
    };
  }

  async stageCommit(input: StageCommitInput): Promise<GitStageCommitResult> {
    const headBefore = await this.assertExpectedHead(input.expected_head_sha);
    this.validateCommitMessage(input.message);
    const integrationService = input.review_pathset_id
      ? new IntegrationReviewService(this.root, new PathSandbox(this.root), this.policy)
      : undefined;
    if (input.review_pathset_id) {
      const pathsBeforeResolution = await this.stagedPaths();
      const mutationEntriesBeforeResolution = await this.authorizeStagedMutationPaths(pathsBeforeResolution);
      await this.assertSafeStagedMutationEnvTemplateContent(pathsBeforeResolution, mutationEntriesBeforeResolution);
      const reviewedPathsBeforeResolution = await integrationService!.preflightPathsetPaths({
        repo_id: input.repo_id ?? "unknown",
        integration_id: input.review_pathset_id
      });
      await this.validateStagePaths(reviewedPathsBeforeResolution);
    }
    const integration = input.review_pathset_id
      ? await integrationService!.resolvePathset({
          repo_id: input.repo_id ?? "unknown",
          integration_id: input.review_pathset_id,
          expected_head_sha: headBefore
        })
      : undefined;
    if (integration && integration.commit_message !== input.message) {
      throw new RepoReaderError("DELEGATION_REVIEW_GATE_BLOCKED", "Commit message does not match the integration review.");
    }
    const requestedPaths = integration?.reviewed_paths ?? input.paths ?? [];
    if (integration) this.policy.assertReviewBoundStageCommitAllowed(requestedPaths);
    else {
      this.policy.assertStageAllowed(requestedPaths);
      this.policy.assertCommitAllowed(requestedPaths);
    }
    const paths = await this.validateStagePaths(requestedPaths);
    const preStagedPaths = await this.stagedPaths();
    if (preStagedPaths.length > 0 && !samePathSet(preStagedPaths, paths)) {
      throw new RepoReaderError("GIT_STAGED_PATHS_MISMATCH", "Actual staged paths do not match requested stage-and-commit paths.", {
        diagnostics: { actual_paths: preStagedPaths, expected_paths: paths }
      });
    }
    const preStagedMutationEntries = await this.authorizeStagedMutationPaths(paths);
    await this.assertSafeStagedMutationEnvTemplateContent(preStagedPaths, preStagedMutationEntries);
    const preGate = await this.delegationGate.assertAllowed({
      repo_id: input.repo_id ?? "unknown",
      paths,
      operation: "stage_commit",
      head_sha: headBefore,
      review_state_fingerprint: await this.reviewStateFingerprint()
    });

    if (input.dry_run) {
      return {
        ok: true,
        dry_run: true,
        head_before: headBefore,
        staged_paths: paths,
        committed_paths: paths,
        warnings: preGate.warnings
      };
    }

    await this.git(["add", "--", ...paths]);
    if (integration) {
      await new IntegrationReviewService(this.root, new PathSandbox(this.root), this.policy).resolvePathset({
        repo_id: input.repo_id ?? "unknown",
        integration_id: integration.integration_id,
        expected_head_sha: headBefore
      });
    }
    const actualPaths = await this.stagedPaths();
    if (actualPaths.length === 0) {
      throw new RepoReaderError("GIT_NOTHING_STAGED", "No staged changes are available to commit.");
    }
    await this.validateExplicitPaths(actualPaths);
    if (!samePathSet(actualPaths, paths)) {
      if (preStagedPaths.length === 0) {
        await this.git(["restore", "--staged", "--", ...actualPaths]).catch(() => undefined);
      }
      throw new RepoReaderError("GIT_STAGED_PATHS_MISMATCH", "Actual staged paths do not match requested stage-and-commit paths.", {
        diagnostics: { actual_paths: actualPaths, expected_paths: paths }
      });
    }

    let postGate;
    try {
      postGate = await this.delegationGate.assertAllowed({
        repo_id: input.repo_id ?? "unknown",
        paths: actualPaths,
        operation: "stage_commit",
        head_sha: headBefore,
        review_state_fingerprint: await this.reviewStateFingerprint()
      });
    } catch (error) {
      if (preStagedPaths.length === 0) {
        await this.git(["restore", "--staged", "--", ...actualPaths]).catch(() => undefined);
      }
      throw error;
    }

    await this.git(["commit", "-m", input.message]);
    const headAfter = await this.headSha();
    const status = await this.statusSummary();
    return {
      ok: true,
      dry_run: false,
      head_before: headBefore,
      head_after: headAfter,
      commit_sha: headAfter,
      ...(integration ? { review_pathset_id: integration.integration_id } : {}),
      staged_paths: paths,
      committed_paths: actualPaths,
      remaining_changes: status.remaining_changes,
      clean_after: status.clean_after,
      warnings: [...new Set([...preGate.warnings, ...postGate.warnings])]
    };
  }

  async recover(input: RecoverInput): Promise<GitRecoverResult> {
    const unstagePathsInput = input.unstage_paths ?? [];
    const restorePathsInput = input.restore_paths ?? [];
    const cleanupPathsInput = input.cleanup_paths ?? [];
    const discardPathsInput = input.discard_paths ?? [];
    if (unstagePathsInput.length === 0 && restorePathsInput.length === 0 && cleanupPathsInput.length === 0 && discardPathsInput.length === 0) {
      throw new RepoReaderError("GIT_OPERATION_PATHS_REQUIRED", "At least one explicit recovery path is required.");
    }

    const headSha = await this.assertExpectedHead(input.expected_head_sha);
    const sandbox = this.sandbox.createOperation();
    if (unstagePathsInput.length > 0) {
      this.policy.assertStageAllowed(unstagePathsInput);
    }
    if (restorePathsInput.length > 0) {
      this.policy.assertRestoreAllowed(restorePathsInput);
    }

    const unstagePaths = unstagePathsInput.length > 0
      ? await this.validateUnstagePaths(unstagePathsInput, sandbox)
      : [];
    const restorePaths = restorePathsInput.length > 0 ? await this.validateExplicitPaths(restorePathsInput, { scanEnvTemplateContent: false }) : [];
    const restoreIndex = await this.prepareRestoreIndex(restorePaths, unstagePaths, sandbox);

    try {
      const discardPreview = discardPathsInput.length > 0 ? await this.validateDiscardPaths(discardPathsInput, sandbox) : [];
      const cleanupService = new CleanupService(this.root, this.policy);
      const cleanupPreview = cleanupPathsInput.length > 0
        ? await cleanupService.cleanup({ paths: cleanupPathsInput, dry_run: true })
        : { deleted: [], skipped: [], warnings: [] };
      assertNoDuplicateDeletionPaths(cleanupPreview.deleted, discardPreview);

      if (!input.dry_run) {
        if (unstagePaths.length > 0) {
          await this.git(["restore", "--staged", "--", ...unstagePaths]);
        }
        if (restorePaths.length > 0 && restoreIndex) {
          await this.git(["restore", "--", ...restorePaths], { GIT_INDEX_FILE: restoreIndex.indexFile });
        }
        if (cleanupPathsInput.length > 0) {
          await cleanupService.cleanup({ paths: cleanupPathsInput });
        }
        for (const entry of discardPreview) {
          await rm(join(this.root, entry.path));
        }
      }

      const status = await this.statusSummary();
      return {
        ok: true,
        dry_run: input.dry_run ?? false,
        head_sha: headSha,
        unstaged_paths: unstagePaths,
        restored_paths: restorePaths,
        deleted: cleanupPreview.deleted,
        discarded: discardPreview,
        skipped: cleanupPreview.skipped,
        remaining_changes: status.remaining_changes,
        clean_after: status.clean_after,
        warnings: cleanupPreview.warnings
      };
    } finally {
      if (restoreIndex) {
        await rm(restoreIndex.directory, { recursive: true, force: true });
      }
    }
  }

  private async assertExpectedHead(expectedHeadSha: string): Promise<string> {
    const headSha = await this.headSha();
    if (headSha !== expectedHeadSha) {
      throw new RepoReaderError("GIT_HEAD_MISMATCH", "Current HEAD does not match expected_head_sha.", {
        diagnostics: { head_sha: headSha, expected_head_sha: expectedHeadSha }
      });
    }
    return headSha;
  }

  private async headSha(): Promise<string> {
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  private async stagedPaths(): Promise<string[]> {
    const output = await this.gitPathBytes(["diff", "--name-only", "--cached", "-z"]);
    return splitNulSeparatedPaths(output).map(decodeGitPath).sort();
  }

  /** Lists staged status entries without rename detection, keeping both paths visible to preflight. */
  private async stagedMutationEntries(): Promise<StagedMutationEntry[]> {
    const fields = splitNulSeparatedPaths(
      await this.gitPathBytes(["diff", "--name-status", "--cached", "--no-renames", "-z"])
    );
    const entries: StagedMutationEntry[] = [];
    for (let index = 0; index < fields.length;) {
      const statusField = fields[index++];
      const status = statusField?.toString("ascii");
      if (!status) break;
      const pathField = fields[index++];
      if (pathField === undefined) {
        throw new RepoReaderError("GIT_ERROR", "Could not parse staged paths for mutation preflight.");
      }
      entries.push({ status, path: decodeGitPath(pathField) });
    }
    return entries.sort((left, right) => left.path.localeCompare(right.path) || left.status.localeCompare(right.status));
  }

  private async authorizeStagedMutationPaths(expectedPaths: string[]): Promise<StagedMutationEntry[]> {
    const entries = await this.stagedMutationEntries();
    const mutationPaths = await this.validateDiscoveredPaths(entries.map(({ path }) => path), {
      scanEnvTemplateContent: false
    });
    await this.assertPathsAllowed([...expectedPaths, ...mutationPaths], this.sandbox.createOperation());
    return entries.map((entry, index) => ({ ...entry, path: mutationPaths[index]! }));
  }

  /**
   * Checks staged template content and possible rename destinations.
   * Git reports low-similarity moves as separate deletions and additions.
   */
  private async assertSafeStagedMutationEnvTemplateContent(
    reportedPaths: string[],
    mutationEntries: StagedMutationEntry[]
  ): Promise<void> {
    const templateContentPaths = new Map<string, string>();
    const deletedTemplateSources = new Set(mutationEntries
      .filter(({ status, path }) => status === "D" && isAllowedEnvTemplatePath(path))
      .map(({ path }) => path));
    for (const path of reportedPaths) {
      if (isAllowedEnvTemplatePath(path) && !deletedTemplateSources.has(path)) {
        templateContentPaths.set(path, path);
      }
    }

    const addedPaths = mutationEntries.filter(({ status }) => status === "A").map(({ path }) => path);
    for (const sourcePath of deletedTemplateSources) {
      for (const destinationPath of addedPaths) {
        templateContentPaths.set(destinationPath, sourcePath);
      }
    }

    for (const [contentPath, templatePath] of templateContentPaths) {
      if (isAllowedEnvTemplatePath(contentPath)) {
        await this.assertSafeEnvTemplateContent(contentPath);
      } else {
        // Avoid following a renamed worktree symlink; the staged blob is checked below.
        let worktreeEntry: Awaited<ReturnType<typeof lstat>> | undefined;
        try {
          worktreeEntry = await lstat(join(this.root, contentPath));
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
        if (worktreeEntry && !worktreeEntry.isSymbolicLink()) {
          await this.assertSafeEnvTemplateContent(templatePath, contentPath);
        }
      }
      await this.assertSafeStagedEnvTemplateContent(templatePath, contentPath);
    }
  }

  private async statusSummary(): Promise<{ remaining_changes: number; clean_after: boolean }> {
    const output = await this.git(["status", "--porcelain=v1", "--untracked-files=all"]);
    const remainingChanges = output.split("\n").filter(Boolean).length;
    return {
      remaining_changes: remainingChanges,
      clean_after: remainingChanges === 0
    };
  }

  private async validateExplicitPaths(paths: string[], options: { scanEnvTemplateContent?: boolean } = {}): Promise<string[]> {
    const normalized = paths.map((path) => this.validateExplicitPath(path));
    for (const path of normalized) {
      await this.assertWithinRoot(path);
      if (options.scanEnvTemplateContent ?? true) {
        await this.assertSafeEnvTemplateContent(path);
      }
    }
    return normalized;
  }

  private async validateDiscoveredPaths(
    paths: string[],
    options: { scanEnvTemplateContent?: boolean } = {}
  ): Promise<string[]> {
    const identityPreserved = paths.map(validateDiscoveredRepoPath);
    return this.validateExplicitPaths(identityPreserved, options);
  }

  /** Authorizes every path Git can restore into the index for an unstage pathspec. */
  private async validateUnstagePaths(paths: string[], sandbox: PathSandbox): Promise<string[]> {
    const normalized = await this.validateExplicitPaths(paths, { scanEnvTemplateContent: false });
    await this.assertPathsAllowed(normalized, sandbox);
    if (normalized.length === 0) return normalized;

    const indexPaths = await this.indexEntryPaths(normalized);
    const headOutput = await this.gitPathBytes([
      "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...normalized
    ]);
    const headPaths = splitNulSeparatedPaths(headOutput).map(decodeGitPath);
    await this.assertPathsAllowed([...new Set([...indexPaths, ...headPaths])], sandbox);
    for (const path of normalized) {
      await this.assertSafeEnvTemplateContent(path);
    }
    for (const path of headPaths) {
      await this.assertSafeHeadEnvTemplateContent(path);
    }
    return normalized;
  }

  /** Checks every untracked entry so Git cannot hide a nested repository behind a directory summary. */
  private async validateStagePaths(paths: string[]): Promise<string[]> {
    const normalized = await this.validateExplicitPaths(paths, { scanEnvTemplateContent: false });
    if (normalized.length === 0) return normalized;

    const sandbox = this.sandbox.createOperation();
    await this.assertPathsAllowed(normalized, sandbox);
    const tracked = await this.indexEntryPaths(normalized);
    const untracked = await this.gitPathBytes([
      "ls-files", "--others", "--exclude-standard", "-z", "--", ...normalized
    ]);
    const footprint = new Set([...normalized, ...tracked]);
    for (const pathField of splitNulSeparatedPaths(untracked)) {
      const pathBytes = pathField[pathField.length - 1] === 0x2f
        ? pathField.subarray(0, pathField.length - 1)
        : pathField;
      footprint.add(decodeGitPath(pathBytes));
    }

    await this.assertPathsAllowed([...footprint], sandbox);
    for (const path of normalized) {
      await this.assertSafeEnvTemplateContent(path);
    }
    return normalized;
  }

  private async validateDiscardPaths(paths: string[], sandbox: PathSandbox): Promise<Array<{ path: string; type: "file" | "directory" }>> {
    this.policy.assertRestoreAllowed(paths);
    const normalized = paths.map((path) => this.validateExplicitPath(path));
    const discarded: Array<{ path: string; type: "file" | "directory" }> = [];
    for (const path of normalized) {
      await sandbox.assertPathAllowed(path);
      if (isGeneratedOrDependencyPath(path)) {
        throw new RepoReaderError("DISCARD_PATH_NOT_ALLOWED", `Discard path is generated, cached, or dependency-owned: ${path}`);
      }
      const tracked = (await this.git(["ls-files", "--", path])).trim();
      if (tracked.length > 0) {
        throw new RepoReaderError("DISCARD_TRACKED_PATH_REJECTED", `Discard refuses tracked files: ${path}`);
      }
      const stat = await lstat(join(this.root, path));
      if (stat.isSymbolicLink()) {
        throw new RepoReaderError("DISCARD_UNSUPPORTED_FILE_TYPE", `Discard refuses symlinks: ${path}`);
      }
      if (!stat.isFile()) {
        throw new RepoReaderError("DISCARD_UNSUPPORTED_FILE_TYPE", `Discard supports regular untracked files only: ${path}`);
      }
      discarded.push({ path, type: "file" });
    }
    return discarded;
  }

  /** Authorizes index paths and scans replacement directories for nested repositories. */
  private async assertRestoreFootprint(paths: string[], sandbox: PathSandbox): Promise<void> {
    await this.assertRestorePathsAllowed(paths, sandbox);
    for (const path of paths) {
      let stat: Awaited<ReturnType<typeof lstat>>;
      try {
        stat = await lstat(join(this.root, path));
      } catch (error) {
        if (isNotFoundError(error) || isNotDirectoryError(error)) {
          continue;
        }
        throw error;
      }
      if (stat.isDirectory()) {
        await this.assertDirectoryRemovalFootprint(path, sandbox);
      }
    }
  }

  /** Walks indexed path prefixes and stops after an ordinary file obstruction Git can replace. */
  private async assertRestorePathsAllowed(paths: string[], sandbox: PathSandbox): Promise<void> {
    for (const path of paths) {
      const parts = path.split("/");
      for (let index = 0; index < parts.length; index += 1) {
        const prefix = parts.slice(0, index + 1).join("/");
        let resolved: Awaited<ReturnType<PathSandbox["resolve"]>>;
        try {
          resolved = await sandbox.resolve(prefix);
        } catch (error) {
          if (isNotFoundError(error)) break;
          throw error;
        }

        if (index < parts.length - 1) {
          const stat = resolved.stat.isSymbolicLink()
            ? await lstat(resolved.absolutePath)
            : resolved.stat;
          if (stat.isDirectory()) continue;
          if (stat.isFile()) break;
          throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Restore path has a non-file, non-directory ancestor: ${prefix}`);
        }
      }
    }
  }

  private async assertDirectoryRemovalFootprint(repoPath: string, sandbox: PathSandbox): Promise<void> {
    const absolutePath = join(this.root, repoPath);
    const entries = await readdir(absolutePath, { withFileTypes: true, encoding: "buffer" });
    for (const entry of entries) {
      const name = decodeDiscoveredPathBytes(entry.name);
      const childPath = validateDiscoveredRepoPath(repoPath + "/" + name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      await sandbox.assertPathAllowed(childPath);
      const childStat = await lstat(join(absolutePath, name));
      if (childStat.isDirectory()) {
        await this.assertDirectoryRemovalFootprint(childPath, sandbox);
      }
    }
  }

  /** Rejects paths at or below a nested repository root before mutation. */
  private async assertPathsAllowed(paths: string[], sandbox: PathSandbox): Promise<void> {
    for (const path of paths) {
      await sandbox.assertPathAllowed(path);
    }
  }

  private async reviewStateFingerprint(): Promise<string> {
    const gitService = new GitService(this.root);
    const paths = await gitService.reviewStatePaths();
    const discoveredPaths = paths.map(validateDiscoveredRepoPath);
    await this.assertPathsAllowed(discoveredPaths, this.sandbox.createOperation());
    return gitService.reviewStateFingerprint(discoveredPaths);
  }

  /** Creates the index snapshot used to authorize and run a restore operation. */
  private async prepareRestoreIndex(
    paths: string[],
    unstagePaths: string[],
    sandbox: PathSandbox
  ): Promise<RestoreIndexSnapshot | undefined> {
    await this.assertPathsAllowed(paths, sandbox);
    if (paths.length === 0) {
      return undefined;
    }

    const indexPath = (await this.git(["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "repo-reader-restore-preflight-"));
    const temporaryIndex = join(temporaryDirectory, "index");
    let ready = false;
    try {
      await copyFile(indexPath, temporaryIndex);
      if (unstagePaths.length > 0) {
        await this.git(["restore", "--staged", "--", ...unstagePaths], { GIT_INDEX_FILE: temporaryIndex });
      }
      const restoreEntries = await this.indexEntryPaths(paths, temporaryIndex);
      await this.assertRestoreFootprint(restoreEntries, sandbox);
      ready = true;
      return { directory: temporaryDirectory, indexFile: temporaryIndex };
    } finally {
      if (!ready) {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    }
  }

  private async indexEntryPaths(paths: string[], indexFile?: string): Promise<string[]> {
    const output = await this.gitPathBytes(
      ["ls-files", "--stage", "-z", "--", ...paths],
      indexFile ? { GIT_INDEX_FILE: indexFile } : {}
    );
    return splitNulSeparatedPaths(output).map((entry) => {
      const separator = entry.indexOf(0x09);
      if (separator < 0) {
        throw new RepoReaderError("GIT_ERROR", "Could not parse Git index entries for restore preflight.");
      }
      return decodeGitPath(entry.subarray(separator + 1));
    });
  }

  private validateExplicitPath(path: string): string {
    const normalized = validateRepoPath(path);
    if (normalized === "." || normalized === "*" || /[*?[\]{}]/.test(normalized) || /(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
      throw new RepoReaderError("GIT_OPERATION_UNSAFE_PATHSPEC", `Unsafe git pathspec rejected: ${path}`);
    }
    if (/[\0\r\n;&|`$<>]/.test(normalized) || normalized.startsWith(":") || normalized.startsWith("-")) {
      throw new RepoReaderError("GIT_OPERATION_UNSAFE_PATHSPEC", `Unsafe git pathspec rejected: ${path}`);
    }
    if (normalized === ".git" || normalized.startsWith(".git/")) {
      throw new RepoReaderError("GIT_OPERATION_UNSAFE_PATHSPEC", `Git internals cannot be staged: ${path}`);
    }
    if (isHardSecretPath(normalized) && !isAllowedEnvTemplatePath(normalized)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${normalized}`);
    }
    return normalized;
  }

  private async assertSafeEnvTemplateContent(templatePath: string, contentPath = templatePath): Promise<void> {
    if (!isAllowedEnvTemplatePath(templatePath)) {
      return;
    }

    const content = await readFile(join(this.root, contentPath), "utf8");
    if (this.secretScanner.hasSecretValue(content)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret content blocked: ${templatePath}`);
    }
  }

  private async assertSafeStagedEnvTemplateContent(templatePath: string, stagedPath = templatePath): Promise<void> {
    if (!isAllowedEnvTemplatePath(templatePath)) {
      return;
    }

    const content = await this.git(["show", `:${stagedPath}`]);
    if (this.secretScanner.hasSecretValue(content)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret content blocked: ${templatePath}`);
    }
  }

  private async assertSafeHeadEnvTemplateContent(repoPath: string): Promise<void> {
    if (!isAllowedEnvTemplatePath(repoPath)) {
      return;
    }

    const content = await this.git(["show", `HEAD:${repoPath}`]);
    if (this.secretScanner.hasSecretValue(content)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret content blocked: ${repoPath}`);
    }
  }

  private validateCommitMessage(message: string): void {
    const trimmed = message.trim();
    if (trimmed.length === 0 || /[\0\r\n]/.test(message) || /(?:&&|\|\||;|`|\$\(|<|>)/.test(message)) {
      throw new RepoReaderError("GIT_COMMIT_MESSAGE_INVALID", "Commit message is empty or contains command-like syntax.");
    }
  }

  private async assertWithinRoot(repoPath: string): Promise<void> {
    const absolutePath = join(this.root, repoPath);
    try {
      const stat = await lstat(absolutePath);
      if (stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket()) {
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${repoPath}`);
      }
      await assertRealPathWithinRoot(this.root, absolutePath);
      return;
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }
    }

    await assertExistingParentWithinRoot(this.root, repoPath);
  }

  private async git(args: string[], environment: Record<string, string> = {}): Promise<string> {
    const result = await runGitBounded({
      root: this.root,
      args,
      max_stdout_bytes: 16 * 1024 * 1024,
      max_stderr_bytes: 256 * 1024,
      env: { ...gitOperationEnv(), ...environment }
    });
    return result.stdout;
  }

  private async gitPathBytes(args: string[], environment: Record<string, string> = {}): Promise<Buffer> {
    const result = await runGitBounded({
      root: this.root,
      args,
      max_stdout_bytes: 16 * 1024 * 1024,
      max_stderr_bytes: 256 * 1024,
      capture_stdout_bytes: true,
      env: { ...gitOperationEnv(), ...environment }
    });
    if (!result.stdout_bytes) {
      throw new RepoReaderError("GIT_ERROR", "Git path output was not captured as bytes.");
    }
    return result.stdout_bytes;
  }
}

function splitNulSeparatedPaths(output: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(0, start);
    if (end < 0) {
      throw new RepoReaderError("GIT_ERROR", "Git path output is missing its NUL terminator.");
    }
    if (end > start) {
      fields.push(output.subarray(start, end));
    }
    start = end + 1;
  }
  return fields;
}

function decodeGitPath(pathBytes: Buffer): string {
  return validateDiscoveredRepoPath(decodeDiscoveredPathBytes(pathBytes));
}

function isNotDirectoryError(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && (error as NodeJS.ErrnoException).code === "ENOTDIR";
}
