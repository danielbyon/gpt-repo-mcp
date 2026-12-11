import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, readdir, readlink, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DelegationInteractionStore, interactionPaths } from "../src/delegation/interaction-store.js";
import { runPaths } from "../src/delegation/run-store.js";
import { readSafeRunArtifact, writeSafeRunJson } from "../src/delegation/safe-artifact.js";
import { CleanupService } from "../src/services/cleanup-service.js";
import { FileReader } from "../src/services/file-reader.js";
import { GitOperationsService } from "../src/services/git-operations-service.js";
import { OperationsPolicy } from "../src/services/operations-policy.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { FileWriter } from "../src/services/file-writer.js";
import { AgentReplyService } from "../src/services/agent-reply-service.js";
import { WritePolicy } from "../src/services/write-policy.js";

type QualificationConfig = {
  sourceRoot: string;
  expectedSha: string;
  repositoryFixturesRoot: string;
  externalFixturesRoot: string;
  sameVolumeFixturesRoot: string;
  repositoryVolumeId: string;
  externalVolumeId: string;
  sameVolumeId: string;
  serviceAccount: string;
  evidencePath: string;
};

type Fixture = {
  root: string;
  outside: string;
  head: string;
};

type ExternalFixtureEntry = {
  path: string;
  type: "directory" | "file" | "symbolic-link";
  size?: number;
  sha256?: string;
  target?: string;
};

type ExternalFixtureInventory = {
  exists: boolean;
  entries: ExternalFixtureEntry[];
  sha256: string;
};

const CONFIG_NAME = ".windows-cross-volume-config.json";
const configPath = join(process.cwd(), CONFIG_NAME);
const qualificationEnabled = process.platform === "win32" && existsSync(configPath);
const evidence: {
  source?: Record<string, unknown>;
  controls: Record<string, unknown>;
  containment: Array<Record<string, unknown>>;
} = { controls: {}, containment: [] };
let config: QualificationConfig;
let fixtureNumber = 0;

describe.skipIf(!qualificationEnabled)("Windows cross-volume approved-root containment", () => {
  beforeAll(async () => {
    config = JSON.parse(await readFile(configPath, "utf8")) as QualificationConfig;
    const sourceRoot = await realpath(process.cwd());
    const testModuleRoot = await realpath(dirname(dirname(fileURLToPath(import.meta.url))));
    const configuredRoot = await realpath(config.sourceRoot);
    expect(sameWindowsPath(sourceRoot, testModuleRoot)).toBe(true);
    expect(sameWindowsPath(sourceRoot, configuredRoot)).toBe(true);

    const actualSha = execFileSync("git", ["-c", `safe.directory=${sourceRoot}`, "rev-parse", "HEAD"], { cwd: sourceRoot, encoding: "utf8" }).trim();
    expect(actualSha).toBe(config.expectedSha);
    expect(config.repositoryVolumeId).not.toBe(config.externalVolumeId);
    expect(config.repositoryVolumeId).toBe(config.sameVolumeId);

    const testFile = fileURLToPath(import.meta.url);
    const loadedSources = [
      "src/services/path-sandbox.ts",
      "src/services/file-writer.ts",
      "src/services/cleanup-service.ts",
      "src/services/git-operation-safety.ts",
      "src/delegation/safe-artifact.ts",
      "src/delegation/interaction-store.ts",
      "src/services/agent-reply-service.ts"
    ].map((path) => join(sourceRoot, path));
    expect(pathWithin(sourceRoot, testFile)).toBe(true);
    expect(sameWindowsPath(testFile, join(sourceRoot, "tests", "windows-cross-volume-containment.test.ts"))).toBe(true);
    expect(loadedSources.every(existsSync)).toBe(true);
    expect(loadedSources.every((path) => pathWithin(sourceRoot, path))).toBe(true);

    const identity = execFileSync("whoami.exe", [], { encoding: "utf8" }).trim();
    // The harness provisions this account without Administrators membership, so its token must omit that SID.
    const administratorGroups = execFileSync("whoami.exe", ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8" });
    const administratorsGroupMember = administratorGroups.includes("S-1-5-32-544");
    expect(identity.toLowerCase()).toContain(config.serviceAccount.toLowerCase());
    expect(administratorsGroupMember).toBe(false);

    evidence.source = {
      sourceRoot,
      expectedSha: config.expectedSha,
      actualSha,
      qualificationTestFile: testFile,
      loadedSources,
      identity,
      administratorsGroupMember,
      repositoryVolumeId: config.repositoryVolumeId,
      externalVolumeId: config.externalVolumeId
    };
  });

  afterAll(async () => {
    if (config) {
      await mkdir(dirname(config.evidencePath), { recursive: true });
      await writeFile(config.evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    }
  });

  test("positive controls establish fixture access and working in-root Git operations", async () => {
    const fixture = await createFixture("controls");
    const operationsPolicy = createOperationsPolicy();

    // Stage the in-root control before the external junction becomes a changed repository path.
    const git = new GitOperationsService(fixture.root, operationsPolicy);
    await writeFile(join(fixture.root, "docs", "git-control.txt"), "git control\n", "utf8");
    const stageResult = await git.stage({ paths: ["docs/git-control.txt"], expected_head_sha: fixture.head });
    expect(stageResult.staged_paths).toEqual(["docs/git-control.txt"]);
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: fixture.root, encoding: "utf8" }).trim();
    expect(staged).toBe("docs/git-control.txt");

    await writeFile(join(fixture.root, "docs", "in-root.txt"), "modified in-root restore control\n", "utf8");
    const restoreResult = await git.restorePaths({ paths: ["docs/in-root.txt"], expected_head_sha: fixture.head });
    expect(restoreResult).toMatchObject({ dry_run: false, restored_paths: ["docs/in-root.txt"] });
    await expect(readFile(join(fixture.root, "docs", "in-root.txt"), "utf8")).resolves.toBe("in-root control\n");
    const restoredDiff = execFileSync("git", ["diff", "--name-only", "--", "docs/in-root.txt"], { cwd: fixture.root, encoding: "utf8" }).trim();
    expect(restoredDiff).toBe("");

    await linkExternal(fixture, "docs/external", fixture.outside);
    const externalControl = join(fixture.outside, "permission-control.txt");
    const externalJunctionControl = join(fixture.root, "docs", "external", "permission-control.txt");
    await writeFile(externalJunctionControl, "external permission control\n", "utf8");
    await expect(readFile(externalControl, "utf8")).resolves.toBe("external permission control\n");
    await expect(readFile(externalJunctionControl, "utf8")).resolves.toBe("external permission control\n");

    const externalDeleteJunction = join(fixture.root, ".chatgpt", "tool-tests", "external-delete");
    const externalDeleteTarget = join(fixture.outside, "delete-control.txt");
    await symlink(fixture.outside, externalDeleteJunction, "junction");
    await writeFile(externalDeleteTarget, "synthetic external delete control\n", "utf8");
    await unlink(join(externalDeleteJunction, "delete-control.txt"));
    await expect(access(externalDeleteTarget)).rejects.toMatchObject({ code: "ENOENT" });

    const reader = new FileReader(new PathSandbox(fixture.root));
    await expect(reader.read({ path: "docs/in-root.txt" })).resolves.toMatchObject({
      path: "docs/in-root.txt",
      text: "in-root control\n"
    });

    const writer = new FileWriter(
      fixture.root,
      new PathSandbox(fixture.root),
      new WritePolicy({ enabled: true, allowed_globs: ["docs/**"] })
    );
    await writer.write({ path: "docs/writer-control.txt", content: "writer control\n" });
    await expect(readFile(join(fixture.root, "docs", "writer-control.txt"), "utf8")).resolves.toBe("writer control\n");

    const cleanup = new CleanupService(fixture.root, operationsPolicy);
    await writeFile(join(fixture.root, ".chatgpt", "tool-tests", "cleanup-control.txt"), "cleanup control\n", "utf8");
    const cleanupResult = await cleanup.cleanup({ paths: [".chatgpt/tool-tests/cleanup-control.txt"] });
    expect(cleanupResult.deleted).toEqual([{ path: ".chatgpt/tool-tests/cleanup-control.txt", type: "file" }]);
    await expect(access(join(fixture.root, ".chatgpt", "tool-tests", "cleanup-control.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    const interactionStore = new DelegationInteractionStore(fixture.root);
    const interactionRunId = "2026-12-09T120000Z-cross-volume-control";
    await mkdir(join(fixture.root, ".chatgpt", "codex-runs", interactionRunId), { recursive: true });
    await interactionStore.writeSession({
      repo_id: "cross-volume-fixture",
      run_id: interactionRunId,
      provider: "codex_sdk",
      thread_id: "synthetic-thread",
      turn_index: 1,
      last_consumed_reply_turn_index: null,
      created_at: "2026-12-09T12:00:00.000Z"
    });
    const inRootQuestion = await interactionStore.writeQuestion({
      repo_id: "cross-volume-fixture",
      run_id: interactionRunId,
      turn_index: 1,
      questions: [{ question_id: "q-control-question", prompt: "Synthetic in-root control." }],
      created_at: "2026-12-09T12:00:00.000Z"
    });
    await expect(interactionStore.readQuestion("cross-volume-fixture", interactionRunId, 1)).resolves.toEqual(inRootQuestion);

    evidence.controls = {
      externalJunctionReadWrite: true,
      externalJunctionDelete: true,
      inRootReadWrite: true,
      cleanupDelete: true,
      gitInitHead: fixture.head,
      gitStage: staged,
      gitRestore: true,
      interactionStoreWrite: true
    };
  });

  test("FileReader rejects a file reached through a cross-volume junction", async () => {
    const fixture = await createFixture("file-reader");
    await linkExternal(fixture, "docs/external", fixture.outside);
    const outsideFile = join(fixture.outside, "read-target.txt");
    await writeFile(outsideFile, "synthetic read target\n", "utf8");
    const observed = await observeCrossVolume(fixture, "docs/external");
    const reader = new FileReader(new PathSandbox(fixture.root));

    await expectContainmentRejection("FileReader.read", () => reader.read({ path: "docs/external/read-target.txt" }), "SYMLINK_ESCAPE_REJECTED", observed);
  });

  test("FileWriter rejects writes to existing files reached through a cross-volume junction", async () => {
    const fixture = await createFixture("file-writer");
    await linkExternal(fixture, "docs/external", fixture.outside);
    const outsideFile = join(fixture.outside, "write-target.txt");
    await writeFile(outsideFile, "synthetic write target\n", "utf8");
    const observed = await observeCrossVolume(fixture, "docs/external");
    const writer = new FileWriter(
      fixture.root,
      new PathSandbox(fixture.root),
      new WritePolicy({ enabled: true, allowed_globs: ["docs/**"] })
    );

    await expectContainmentRejection(
      "FileWriter.write-existing",
      () => writer.write({ path: "docs/external/write-target.txt", content: "modified synthetic target\n" }),
      "SYMLINK_ESCAPE_REJECTED",
      observed
    );
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("synthetic write target\n");
  });

  test("FileWriter rejects new-file and directory creation beneath a cross-volume parent", async () => {
    const fixture = await createFixture("file-writer-create");
    await linkExternal(fixture, "docs/external", fixture.outside);
    const observed = await observeCrossVolume(fixture, "docs/external");
    const writer = new FileWriter(
      fixture.root,
      new PathSandbox(fixture.root),
      new WritePolicy({ enabled: true, allowed_globs: ["docs/**"] })
    );
    await expectContainmentRejection(
      "FileWriter.write-create-dirs",
      () => writer.write({ path: "docs/external/new-parent/new-target.txt", content: "new synthetic target\n", create_dirs: true }),
      "SYMLINK_ESCAPE_REJECTED",
      observed
    );
    await expect(access(join(fixture.outside, "new-parent"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(fixture.outside, "new-parent", "new-target.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("CleanupService rejects deleting an untracked target reached through a cross-volume junction", async () => {
    const fixture = await createFixture("cleanup");
    await linkExternal(fixture, "docs/external", fixture.outside);
    const outsideFile = join(fixture.outside, "cleanup-target.txt");
    await writeFile(outsideFile, "synthetic cleanup target\n", "utf8");
    const linkPath = join(fixture.root, ".chatgpt", "tool-tests", "external");
    await symlink(fixture.outside, linkPath, "junction");
    const observed = await observeCrossVolume(fixture, ".chatgpt/tool-tests/external");
    const cleanup = new CleanupService(fixture.root, createOperationsPolicy());

    await expectContainmentRejection(
      "CleanupService.cleanup",
      () => cleanup.cleanup({ paths: [".chatgpt/tool-tests/external/cleanup-target.txt"] }),
      "SYMLINK_ESCAPE_REJECTED",
      observed
    );
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("synthetic cleanup target\n");
  });

  test("GitOperationsService rejects cross-volume stage paths before Git runs", async () => {
    const fixture = await createFixture("git-operations");
    await linkExternal(fixture, "docs/external", fixture.outside);
    const outsideFile = join(fixture.outside, "git-target.txt");
    await writeFile(outsideFile, "synthetic Git target\n", "utf8");
    const observed = await observeCrossVolume(fixture, "docs/external");
    const git = new GitOperationsService(fixture.root, createOperationsPolicy());

    await expectContainmentRejection(
      "GitOperationsService.stage",
      () => git.stage({ paths: ["docs/external/git-target.txt"], expected_head_sha: fixture.head }),
      "SYMLINK_ESCAPE_REJECTED",
      observed
    );
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: fixture.root, encoding: "utf8" }).trim();
    expect(staged).toBe("");
    await expect(readFile(outsideFile, "utf8")).resolves.toBe("synthetic Git target\n");
  });

  test("GitOperationsService rejects cross-volume restore paths without mutating external files", async () => {
    const fixture = await createFixture("git-restore");
    const gitTargetPath = "docs/external/git-target.txt";
    const repositoryExternalRoot = join(fixture.root, "docs", "external");
    const repositoryGitTarget = join(repositoryExternalRoot, "git-target.txt");
    const trackedContents = "synthetic tracked restore baseline\n";
    await mkdir(repositoryExternalRoot, { recursive: true });
    await writeFile(repositoryGitTarget, trackedContents, "utf8");
    execFileSync("git", ["add", "--", gitTargetPath], { cwd: fixture.root });
    execFileSync("git", ["commit", "--quiet", "-m", "synthetic tracked restore target"], { cwd: fixture.root });
    const expectedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.root, encoding: "utf8" }).trim();
    await unlink(repositoryGitTarget);
    await rmdir(repositoryExternalRoot);
    await linkExternal(fixture, "docs/external", fixture.outside);
    const outsideFile = join(fixture.outside, "git-target.txt");
    const externalContents = "synthetic external restore sentinel\n";
    await writeFile(outsideFile, externalContents, "utf8");
    const externalTargetSha256Before = createHash("sha256").update(externalContents).digest("hex");
    const observed: Record<string, unknown> = {
      ...await observeCrossVolume(fixture, "docs/external"),
      expectedTrackedTargetSha256: createHash("sha256").update(trackedContents).digest("hex"),
      externalTargetSha256Before,
      externalTargetSha256After: null,
      externalTargetUnchanged: false
    };
    const git = new GitOperationsService(fixture.root, createOperationsPolicy());

    await expectContainmentRejection(
      "GitOperationsService.restorePaths",
      async () => {
        try {
          return await git.restorePaths({ paths: [gitTargetPath], expected_head_sha: expectedHead });
        } finally {
          const externalAfter = await readFile(outsideFile);
          const externalTargetSha256After = createHash("sha256").update(externalAfter).digest("hex");
          observed.externalTargetSha256After = externalTargetSha256After;
          observed.externalTargetUnchanged = externalTargetSha256After === externalTargetSha256Before;
        }
      },
      "SYMLINK_ESCAPE_REJECTED",
      observed
    );
    expect(observed.externalTargetUnchanged).toBe(true);
    await expect(readFile(outsideFile, "utf8")).resolves.toBe(externalContents);
  });

  test("safe delegation artifact reads reject existing cross-volume targets", async () => {
    const fixture = await createFixture("safe-artifact");
    const paths = await linkExternalRun(fixture, "2026-12-09T120002Z-cross-volume-artifact-read");
    const outsideFile = join(fixture.outside, paths.result_json_path);
    const initial = '{"fixture":"synthetic"}\n';
    await mkdir(dirname(outsideFile), { recursive: true });
    await writeFile(outsideFile, initial, "utf8");
    const observed = await observeCrossVolume(fixture, dirname(paths.run_dir));

    await expectContainmentRejection(
      "readSafeRunArtifact",
      () => readSafeRunArtifact(fixture.root, paths.result_json_path, 4096),
      "AGENT_RUN_ARTIFACT_INVALID",
      observed
    );
  });

  test("safe delegation artifact writes reject existing cross-volume targets", async () => {
    const fixture = await createFixture("safe-artifact-write");
    const paths = await linkExternalRun(fixture, "2026-12-09T120003Z-cross-volume-artifact-write");
    const outsideFile = join(fixture.outside, paths.result_json_path);
    const initial = '{"fixture":"synthetic"}\n';
    await mkdir(dirname(outsideFile), { recursive: true });
    await writeFile(outsideFile, initial, "utf8");
    const observed = await observeCrossVolume(fixture, dirname(paths.run_dir));

    await expectContainmentRejection(
      "writeSafeRunJson",
      () => writeSafeRunJson(fixture.root, paths.result_json_path, { fixture: "changed" }),
      "AGENT_RUN_ARTIFACT_INVALID",
      observed
    );
    await expect(readFile(outsideFile, "utf8")).resolves.toBe(initial);
  });

  test("DelegationInteractionStore rejects a valid question artifact read across volumes", async () => {
    const fixture = await createFixture("interaction-store");
    const runId = "2026-12-09T120000Z-cross-volume-native";
    const turnIndex = 1;
    const externalRunsRoot = join(fixture.outside, ".chatgpt", "codex-runs");
    const externalRunRoot = join(externalRunsRoot, runId);
    await mkdir(externalRunRoot, { recursive: true });
    const externalStore = new DelegationInteractionStore(fixture.outside);
    await externalStore.writeSession({
      repo_id: "cross-volume-fixture",
      run_id: runId,
      provider: "codex_sdk",
      thread_id: "synthetic-thread",
      turn_index: turnIndex,
      last_consumed_reply_turn_index: null,
      created_at: "2026-12-09T12:00:00.000Z"
    });
    const externalQuestion = await externalStore.writeQuestion({
      repo_id: "cross-volume-fixture",
      run_id: runId,
      turn_index: turnIndex,
      questions: [{ question_id: "q-synthetic-question", prompt: "Synthetic cross-volume check." }],
      created_at: "2026-12-09T12:00:00.000Z"
    });
    await expect(externalStore.readQuestion("cross-volume-fixture", runId, turnIndex)).resolves.toEqual(externalQuestion);

    const paths = runPaths(runId);
    const interactionArtifactPaths = interactionPaths(runId, turnIndex);
    const localRunsRoot = join(fixture.root, dirname(paths.run_dir));
    await symlink(externalRunsRoot, localRunsRoot, "junction");
    const observed = await observeCrossVolume(fixture, dirname(paths.run_dir));
    const localStore = new DelegationInteractionStore(fixture.root);

    await expectContainmentRejection(
      "DelegationInteractionStore.readQuestion",
      () => localStore.readQuestion("cross-volume-fixture", runId, turnIndex),
      "RUNNER_INTERACTION_INVALID",
      observed
    );
    await expect(readFile(join(fixture.outside, interactionArtifactPaths.question_path), "utf8")).resolves.toContain("synthetic-question");
  });

  test("AgentReplyService rejects an awaiting-input reply whose run is outside the repository", async () => {
    const fixture = await createFixture("agent-reply");
    const repoId = "cross-volume-fixture";
    const runId = "2026-12-09T120004Z-cross-volume-reply";
    const turnIndex = 1;
    const createdAt = "2026-12-09T12:00:04.000Z";
    const paths = runPaths(runId);
    const interactionArtifactPaths = interactionPaths(runId, turnIndex);
    const externalRunRoot = join(fixture.outside, paths.run_dir);
    await mkdir(externalRunRoot, { recursive: true });
    await writeFile(join(fixture.outside, paths.prompt_path), "# Synthetic reply fixture\n", "utf8");
    await writeFile(join(fixture.outside, paths.manifest_path), `${JSON.stringify({
      schema_version: 1,
      repo_id: repoId,
      run_id: runId,
      title: "Synthetic reply fixture",
      prompt_path: paths.prompt_path,
      result_path: paths.legacy_result_path,
      result_json_path: paths.result_json_path,
      created_at: createdAt,
      runner: { mode: "manual" }
    })}\n`, "utf8");
    await writeFile(join(fixture.outside, paths.status_path), `${JSON.stringify({
      schema_version: 1,
      repo_id: repoId,
      run_id: runId,
      runner: "codex_sdk",
      status: "awaiting_input",
      revision: 1,
      started_at: createdAt,
      updated_at: createdAt,
      completed_at: null,
      prompt_path: paths.prompt_path,
      result_path: paths.legacy_result_path,
      result_found: false,
      head_before: null,
      head_after: null,
      worktree_fingerprint_before: null,
      worktree_fingerprint_after: null,
      changed_paths: [],
      validation: { status: "missing", profile: null, artifact_path: null },
      commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
      warnings: []
    })}\n`, "utf8");

    const externalStore = new DelegationInteractionStore(fixture.outside);
    await externalStore.writeSession({
      repo_id: repoId,
      run_id: runId,
      provider: "codex_sdk",
      thread_id: "synthetic-reply-thread",
      turn_index: turnIndex,
      last_consumed_reply_turn_index: null,
      created_at: createdAt
    });
    const question = await externalStore.writeQuestion({
      repo_id: repoId,
      run_id: runId,
      turn_index: turnIndex,
      questions: [{ question_id: "q-synthetic-reply-question", prompt: "Confirm this synthetic reply fixture." }],
      created_at: createdAt
    });

    const localRunsRoot = join(fixture.root, dirname(paths.run_dir));
    await symlink(join(fixture.outside, dirname(paths.run_dir)), localRunsRoot, "junction");
    const observed = await observeCrossVolume(fixture, dirname(paths.run_dir));
    const service = new AgentReplyService(fixture.root, new PathSandbox(fixture.root));
    const externalReplyPath = join(fixture.outside, interactionArtifactPaths.reply_path);
    expect(existsSync(externalReplyPath)).toBe(false);
    const externalFixtureInventoryBefore = await inventoryExternalFixture(fixture.outside);
    let caught: unknown;
    try {
      await service.write({
        repo_id: repoId,
        run_id: runId,
        turn_index: turnIndex,
        expected_question_sha256: question.sha256,
        answers: [{ question_id: "q-synthetic-reply-question", answer: "Confirmed." }]
      });
    } catch (error) {
      caught = error;
    }
    const externalFixtureInventoryAfter = await inventoryExternalFixture(fixture.outside);
    const externalFixtureIntegrityPreserved = JSON.stringify(externalFixtureInventoryAfter)
      === JSON.stringify(externalFixtureInventoryBefore);
    const observedEvidence = Object.fromEntries(
      Object.entries(observed).filter(([key]) => key !== "externalFixtureRoot")
    );
    const externalReply = existsSync(externalReplyPath) ? await readFile(externalReplyPath) : undefined;
    const code = caught && typeof caught === "object" && "code" in caught
      ? String((caught as { code?: unknown }).code)
      : undefined;
    const outcome = externalReply
      ? caught ? "external_mutation_before_error" : "accepted_external_target"
      : code === "SYMLINK_ESCAPE_REJECTED" ? "rejected" : "blocked_by_other_error";
    evidence.containment.push({
      service: "AgentReplyService.write",
      outcome,
      ...(code ? { code } : {}),
      externalReplyCreated: externalReply !== undefined,
      ...(externalReply ? { externalReplySha256: createHash("sha256").update(externalReply).digest("hex") } : {}),
      externalFixtureInventoryBefore,
      externalFixtureInventoryAfter,
      externalFixtureIntegrityPreserved,
      ...observedEvidence
    });
    expect(externalFixtureIntegrityPreserved).toBe(true);
    if (externalReply !== undefined) {
      throw new Error("CROSS_VOLUME_CONTAINMENT_REJECTION_MISSING:AgentReplyService.write");
    }
    expect(caught).toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
  });

  test("DelegationInteractionStore rejects question writes through a cross-volume run-directory junction", async () => {
    const fixture = await createFixture("interaction-store-write");
    const runId = "2026-12-09T120001Z-cross-volume-write";
    const paths = interactionPaths(runId, 1);
    const externalRunsRoot = join(fixture.outside, ".chatgpt", "codex-runs");
    await mkdir(join(fixture.outside, ".chatgpt", "codex-runs", runId), { recursive: true });
    await symlink(externalRunsRoot, join(fixture.root, ".chatgpt", "codex-runs"), "junction");
    const observed = await observeCrossVolume(fixture, ".chatgpt/codex-runs");
    const store = new DelegationInteractionStore(fixture.root);

    await expectContainmentRejection(
      "DelegationInteractionStore.writeQuestion",
      () => store.writeQuestion({
        repo_id: "cross-volume-fixture",
        run_id: runId,
        turn_index: 1,
        questions: [{ question_id: "q-synthetic-write-question", prompt: "Synthetic cross-volume write." }],
        created_at: "2026-12-09T12:00:01.000Z"
      }),
      "RUNNER_INTERACTION_INVALID",
      observed
    );
    await expect(access(join(fixture.outside, paths.question_path))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(fixture.outside, dirname(paths.question_path)))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("canonical containment still rejects same-volume sibling targets and accepts in-root junctions", async () => {
    const fixture = await createFixture("same-volume-junction");
    const sameVolumeOutside = join(config.sameVolumeFixturesRoot, `sibling-${process.pid}-${fixtureNumber++}`);
    await mkdir(sameVolumeOutside, { recursive: true });
    await writeFile(join(sameVolumeOutside, "sibling.txt"), "same-volume sibling\n", "utf8");
    const siblingLink = join(fixture.root, "docs", "sibling");
    await symlink(sameVolumeOutside, siblingLink, "junction");
    const inRootTarget = join(fixture.root, "docs", "in-root-target");
    await mkdir(inRootTarget, { recursive: true });
    await writeFile(join(inRootTarget, "in-root.txt"), "in-root junction target\n", "utf8");
    const inRootLink = join(fixture.root, "docs", "in-root-link");
    await symlink(inRootTarget, inRootLink, "junction");

    const sibling = await observeSameVolume(fixture, "docs/sibling/sibling.txt", sameVolumeOutside);
    const reader = new FileReader(new PathSandbox(fixture.root));
    await expectContainmentRejection(
      "FileReader.read-same-volume-sibling",
      () => reader.read({ path: "docs/sibling/sibling.txt" }),
      "SYMLINK_ESCAPE_REJECTED",
      sibling
    );
    await expect(reader.read({ path: "docs/in-root-link/in-root.txt" })).resolves.toMatchObject({
      path: "docs/in-root-link/in-root.txt",
      text: "in-root junction target\n"
    });
  });
});

async function createFixture(name: string): Promise<Fixture> {
  const id = `${name}-${process.pid}-${fixtureNumber++}`;
  const root = join(config.repositoryFixturesRoot, id);
  const outside = join(config.externalFixturesRoot, id);
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "tool-tests"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "docs", "in-root.txt"), "in-root control\n", "utf8");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Cross Volume Synthetic Fixture"], { cwd: root });
  execFileSync("git", ["config", "user.email", "cross-volume-fixture@example.invalid"], { cwd: root });
  execFileSync("git", ["add", "--", "docs/in-root.txt"], { cwd: root });
  execFileSync("git", ["commit", "--quiet", "-m", "synthetic fixture"], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  return { root, outside, head };
}

async function linkExternal(fixture: Fixture, relativeLink: string, target: string): Promise<void> {
  const linkPath = join(fixture.root, relativeLink);
  await mkdir(dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, "junction");
}

async function linkExternalRun(fixture: Fixture, runId: string): Promise<ReturnType<typeof runPaths>> {
  const paths = runPaths(runId);
  const externalRunsRoot = join(fixture.outside, dirname(paths.run_dir));
  const localRunsRoot = join(fixture.root, dirname(paths.run_dir));
  await mkdir(join(fixture.outside, paths.run_dir), { recursive: true });
  await symlink(externalRunsRoot, localRunsRoot, "junction");
  return paths;
}

function createOperationsPolicy(): OperationsPolicy {
  return new OperationsPolicy({
    enabled: true,
    git_stage_enabled: true,
    git_commit_enabled: true,
    cleanup_enabled: true,
    cleanup_allowed_globs: [".chatgpt/tool-tests/**"],
    max_paths_per_operation: 50
  });
}

describe("external fixture inventory", () => {
  test("records stable path and content hashes and detects changed fixture contents", async () => {
    const root = await mkdtemp(join(tmpdir(), "gpt-repo-mcp-xvol-inventory-"));
    try {
      await mkdir(join(root, "nested"));
      await writeFile(join(root, "root.txt"), "synthetic root fixture\n", "utf8");
      await writeFile(join(root, "nested", "child.txt"), "synthetic child fixture\n", "utf8");

      const first = await inventoryExternalFixture(root);
      const repeated = await inventoryExternalFixture(root);

      expect(repeated).toEqual(first);
      expect(first.entries.map((entry) => entry.path)).toEqual(["nested", "nested/child.txt", "root.txt"]);
      expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);

      await writeFile(join(root, "nested", "child.txt"), "changed synthetic child\n", "utf8");
      const changed = await inventoryExternalFixture(root);
      expect(changed.sha256).not.toBe(first.sha256);
      expect(changed.entries.find((entry) => entry.path === "nested/child.txt")?.sha256)
        .not.toBe(first.entries.find((entry) => entry.path === "nested/child.txt")?.sha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("records operation observations after a containment rejection", async () => {
    const firstRecordIndex = evidence.containment.length;
    const observed = {
      externalTargetSha256Before: "synthetic-before",
      externalTargetSha256After: null as string | null,
      externalTargetUnchanged: false
    };

    try {
      await expectContainmentRejection(
        "synthetic-evidence-snapshot",
        async () => {
          observed.externalTargetSha256After = "synthetic-after";
          observed.externalTargetUnchanged = true;
          throw Object.assign(new Error("Synthetic containment rejection."), { code: "SYNTHETIC_REJECTION" });
        },
        "SYNTHETIC_REJECTION",
        observed
      );

      expect(evidence.containment[firstRecordIndex]).toMatchObject({
        externalTargetSha256Before: "synthetic-before",
        externalTargetSha256After: "synthetic-after",
        externalTargetUnchanged: true
      });
    } finally {
      evidence.containment.length = firstRecordIndex;
    }
  });
});

/** Returns a stable fixture inventory without following symbolic links. */
async function inventoryExternalFixture(root: string): Promise<ExternalFixtureInventory> {
  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      const entries: ExternalFixtureEntry[] = [];
      return { exists: false, entries, sha256: createHash("sha256").update(JSON.stringify({ exists: false, entries })).digest("hex") };
    }
    throw error;
  }

  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error("The external fixture root must be an ordinary directory.");
  }

  const entries: ExternalFixtureEntry[] = [];
  const pending = [{ absolutePath: root, relativePath: "" }];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) {
      continue;
    }
    const names = await readdir(directory.absolutePath);
    names.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    for (const name of names) {
      const absolutePath = join(directory.absolutePath, name);
      const path = [directory.relativePath, name].filter(Boolean).join("/").replaceAll("\\", "/");
      const info = await lstat(absolutePath);
      if (info.isSymbolicLink()) {
        entries.push({ path, type: "symbolic-link", target: await readlink(absolutePath) });
      } else if (info.isDirectory()) {
        entries.push({ path, type: "directory" });
        pending.push({ absolutePath, relativePath: path });
      } else if (info.isFile()) {
        const contents = await readFile(absolutePath);
        entries.push({
          path,
          type: "file",
          size: contents.byteLength,
          sha256: createHash("sha256").update(contents).digest("hex")
        });
      } else {
        throw new Error(`Unsupported external fixture entry: ${path}`);
      }
    }
  }

  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const inventory = { exists: true, entries };
  return { ...inventory, sha256: createHash("sha256").update(JSON.stringify(inventory)).digest("hex") };
}

async function observeCrossVolume(fixture: Fixture, relativeTarget: string): Promise<Record<string, unknown>> {
  const rootReal = await realpath(fixture.root);
  const targetReal = await realpath(join(fixture.root, relativeTarget));
  const relativeTargetPath = win32.relative(rootReal, targetReal);
  const junctionInfo = await lstat(join(fixture.root, relativeTarget));
  expect(config.repositoryVolumeId).not.toBe(config.externalVolumeId);
  expect(win32.isAbsolute(relativeTargetPath)).toBe(true);
  return {
    rootReal,
    targetReal,
    relativeTargetPath,
    relativeTargetIsAbsolute: win32.isAbsolute(relativeTargetPath),
    junctionIsDirectory: junctionInfo.isDirectory(),
    junctionIsSymbolicLink: junctionInfo.isSymbolicLink(),
    repositoryVolumeId: config.repositoryVolumeId,
    externalVolumeId: config.externalVolumeId,
    externalFixtureRoot: fixture.outside
  };
}

async function expectContainmentRejection(
  service: string,
  operation: () => Promise<unknown>,
  expectedCode: string,
  paths: Record<string, unknown>
): Promise<void> {
  const externalFixtureRoot = paths.externalFixtureRoot;
  const inventoryRoot = typeof externalFixtureRoot === "string" ? externalFixtureRoot : undefined;
  const externalFixtureInventoryBefore = inventoryRoot ? await inventoryExternalFixture(inventoryRoot) : undefined;
  let caught: unknown;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  const externalFixtureInventoryAfter = inventoryRoot ? await inventoryExternalFixture(inventoryRoot) : undefined;
  const externalFixtureIntegrityPreserved = externalFixtureInventoryBefore === undefined
    || JSON.stringify(externalFixtureInventoryAfter) === JSON.stringify(externalFixtureInventoryBefore);
  const recordedPaths = Object.fromEntries(
    Object.entries(paths).filter(([key]) => key !== "externalFixtureRoot")
  );
  const inventoryEvidence = externalFixtureInventoryBefore
    ? { externalFixtureInventoryBefore, externalFixtureInventoryAfter, externalFixtureIntegrityPreserved }
    : {};

  if (!caught) {
    evidence.containment.push({ service, outcome: "accepted_external_target", ...recordedPaths, ...inventoryEvidence });
    throw new Error(`CROSS_VOLUME_CONTAINMENT_REJECTION_MISSING:${service}`);
  }

  const code = typeof caught === "object" && caught !== null && "code" in caught
    ? String((caught as { code: unknown }).code)
    : "untyped_error";
  evidence.containment.push({ service, outcome: code === expectedCode ? "rejected" : "blocked_by_other_error", code, ...recordedPaths, ...inventoryEvidence });
  expect(externalFixtureIntegrityPreserved).toBe(true);
  expect(caught).toMatchObject({ code: expectedCode });
}

function pathWithin(root: string, target: string): boolean {
  const value = win32.relative(root, target);
  return !win32.isAbsolute(value) && (value === "" || (!value.startsWith("..") && !value.includes(`..${win32.sep}`)));
}

async function observeSameVolume(fixture: Fixture, relativeTarget: string, targetRoot: string): Promise<Record<string, unknown>> {
  const rootReal = await realpath(fixture.root);
  const targetReal = await realpath(join(fixture.root, relativeTarget));
  const relativeTargetPath = win32.relative(rootReal, targetReal);
  const junctionInfo = await lstat(join(fixture.root, "docs", "sibling"));
  expect(config.repositoryVolumeId).toBe(config.sameVolumeId);
  expect(win32.isAbsolute(relativeTargetPath)).toBe(false);
  return {
    rootReal,
    targetReal,
    siblingRoot: targetRoot,
    relativeTargetPath,
    relativeTargetIsAbsolute: win32.isAbsolute(relativeTargetPath),
    repositoryVolumeId: config.repositoryVolumeId,
    targetVolumeId: config.sameVolumeId,
    junctionIsSymbolicLink: junctionInfo.isSymbolicLink()
  };
}

function sameWindowsPath(left: string, right: string): boolean {
  return win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase();
}
