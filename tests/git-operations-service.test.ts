import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import { GitOperationsService } from "../src/services/git-operations-service.js";
import { GitCommitInputSchema, GitCommitResultSchema, GitStageInputSchema, GitStageResultSchema } from "../src/contracts/git-operations.contract.js";
import { GitService } from "../src/services/git-service.js";
import { IntegrationReviewService } from "../src/services/integration-review-service.js";
import { OperationsPolicy } from "../src/services/operations-policy.js";

const execFileAsync = promisify(execFile);

describe("GitOperationsService", () => {
  test("dry_run stage reports explicit path and does not change index", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.stage({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head,
      dry_run: true
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: true,
      head_sha: fixture.head,
      staged_paths: ["docs/a.md"],
      skipped: [],
      warnings: []
    });
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
  });

  test("actual stage stages explicit docs file and does not stage unlisted changed file", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.stage({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    });

    expect(result.staged_paths).toEqual(["docs/a.md"]);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(["docs/a.md"]);
    await expect(worktreePaths(fixture.root)).resolves.toContain("docs/b.md");
  });

  test("stage rejects a parent-tracked file that now belongs to a nested repository", async () => {
    const fixture = await createNestedTrackedFileFixture();
    const service = createService(fixture.root);
    const nestedFile = join(fixture.nestedRoot, "owned.txt");
    const parentIndexBefore = await stagedPaths(fixture.root);
    const nestedIndexBefore = await stagedPaths(fixture.nestedRoot);

    await expect(service.stage({
      paths: ["docs/nested/owned.txt"],
      expected_head_sha: fixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);

    await expect(service.stage({
      paths: ["docs/nested/owned.txt"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(stagedPaths(fixture.nestedRoot)).resolves.toEqual(nestedIndexBefore);
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("nested content changed\n");
  });

  test("stage rejects an ordinary directory pathspec containing a nested repository", async () => {
    const fixture = await createNestedTrackedFileFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await stagedPaths(fixture.root);

    await expect(service.stage({
      paths: ["docs"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(readFile(join(fixture.nestedRoot, "owned.txt"), "utf8")).resolves.toBe("nested content changed\n");
  });

  test("stage and stageCommit reject an ordinary sibling when another changed path belongs to a nested repository", async () => {
    const fixture = await createNestedTrackedFileFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await stagedPaths(fixture.root);
    const nestedIndexBefore = await stagedPaths(fixture.nestedRoot);
    const fingerprintSpy = vi.spyOn(GitService.prototype, "contentFingerprint");

    try {
      await expect(service.stage({
        paths: ["docs/a.md"],
        expected_head_sha: fixture.parentHead
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      await expect(service.stageCommit({
        paths: ["docs/a.md"],
        message: "Stage an ordinary sibling",
        expected_head_sha: fixture.parentHead,
        dry_run: true
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      expect(fingerprintSpy).not.toHaveBeenCalled();
    } finally {
      fingerprintSpy.mockRestore();
    }

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(stagedPaths(fixture.nestedRoot)).resolves.toEqual(nestedIndexBefore);
    await expect(readFile(join(fixture.nestedRoot, "owned.txt"), "utf8")).resolves.toBe("nested content changed\n");
  });

  test("stageCommit rejects nested repository content before staging or committing it", async () => {
    const fixture = await createNestedTrackedFileFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await stagedPaths(fixture.root);

    await expect(service.stageCommit({
      paths: ["docs/nested/owned.txt"],
      message: "Stage nested content",
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(readFile(join(fixture.nestedRoot, "owned.txt"), "utf8")).resolves.toBe("nested content changed\n");
  });

  test("stage allows legitimate secret and credential filenames with safe content", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await mkdir(join(fixture.root, "src", "services"), { recursive: true });
    await mkdir(join(fixture.root, "src", "auth"), { recursive: true });
    await mkdir(join(fixture.root, "tests"), { recursive: true });
    await writeFile(join(fixture.root, "src", "services", "secret-scanner.ts"), "export const scanner = true;\n");
    await writeFile(join(fixture.root, "docs", "secret-management.md"), "# Secret Management\nUse placeholders.\n");
    await writeFile(join(fixture.root, "src", "auth", "credentialStore.ts"), "export const store = true;\n");
    await writeFile(join(fixture.root, "tests", "credential-flow.test.ts"), "export const testName = 'credential flow';\n");

    const paths = [
      "docs/secret-management.md",
      "src/auth/credentialStore.ts",
      "src/services/secret-scanner.ts",
      "tests/credential-flow.test.ts"
    ];
    const result = await service.stage({ paths, expected_head_sha: fixture.head });

    expect(result.staged_paths).toEqual(paths);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(paths);
  });

  test("stage allows public env template with placeholders", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, ".env.example"), "OPENAI_API_KEY=replace-me\nPORT=8787\n");

    const result = await service.stage({
      paths: [".env.example"],
      expected_head_sha: fixture.head
    });

    expect(result.staged_paths).toEqual([".env.example"]);
    await expect(stagedPaths(fixture.root)).resolves.toEqual([".env.example"]);
  });

  test("stage rejects public env template containing secret-looking values", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, ".env.example"), "OPENAI_API_KEY=sk-realSecretValue123\n");

    await expect(service.stage({
      paths: [".env.example"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
  });

  test("stage still rejects real env files", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, ".env.local"), "TOKEN=value\n");
    await writeFile(join(fixture.root, ".env.production"), "TOKEN=value\n");
    await writeFile(join(fixture.root, ".env.anything"), "TOKEN=value\n");

    await expect(service.stage({ paths: [".env"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: [".env.local"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: [".env.production"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: [".env.anything"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("stage still rejects hard-risk key paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await mkdir(join(fixture.root, "secrets"), { recursive: true });
    await mkdir(join(fixture.root, "credentials"), { recursive: true });
    await writeFile(join(fixture.root, "docs", "cert.pem"), "not a cert\n");
    await writeFile(join(fixture.root, "docs", "private.key"), "not a key\n");
    await writeFile(join(fixture.root, "docs", "client.p12"), "not a cert bundle\n");
    await writeFile(join(fixture.root, "docs", "client.pfx"), "not a cert bundle\n");
    await writeFile(join(fixture.root, "id_rsa"), "not a key\n");
    await writeFile(join(fixture.root, "id_ed25519"), "not a key\n");
    await writeFile(join(fixture.root, "secrets", "notes.md"), "not a secret\n");
    await writeFile(join(fixture.root, "credentials", "notes.md"), "not a credential\n");

    await expect(service.stage({ paths: ["docs/cert.pem"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["docs/private.key"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["docs/client.p12"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["docs/client.pfx"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["id_rsa"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["id_ed25519"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["secrets/notes.md"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["credentials/notes.md"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("stage rejects empty paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.stage({
      paths: [],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "GIT_OPERATION_PATHS_REQUIRED" });
  });

  test("stage rejects unsafe paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.stage({ paths: ["."], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.stage({ paths: [join(fixture.root, "docs", "a.md")], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
    await expect(service.stage({ paths: ["../outside.md"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
    await expect(service.stage({ paths: [".env"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.stage({ paths: ["*"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.stage({ paths: ["-A"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.stage({ paths: ["--all"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
  });

  test("accepts SHA-256 HEAD through public stage schemas and rejects stale IDs without mutation", async () => {
    const fixture = await createSha256GitFixture();
    const service = createService(fixture.root);
    const validInput = GitStageInputSchema.parse({
      repo_id: "fixture",
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    });
    const staleInput = GitStageInputSchema.parse({
      ...validInput,
      expected_head_sha: "0".repeat(64)
    });
    const beforeIndex = await stagedPaths(fixture.root);

    expect(fixture.head).toMatch(/^[a-f0-9]{64}$/);
    expect(GitStageInputSchema.safeParse({
      ...validInput,
      expected_head_sha: "f".repeat(63)
    }).success).toBe(false);

    await expect(service.stage(staleInput)).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(beforeIndex);

    const result = GitStageResultSchema.parse(await service.stage(validInput));
    expect(result).toMatchObject({ head_sha: fixture.head, staged_paths: ["docs/a.md"] });
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);

    const commitInput = GitCommitInputSchema.parse({
      repo_id: "fixture",
      message: "Update docs a",
      expected_head_sha: fixture.head,
      expected_staged_paths: ["docs/a.md"]
    });
    const commitResult = GitCommitResultSchema.parse(await service.commit(commitInput));
    expect(commitResult).toMatchObject({ head_before: fixture.head, committed_paths: ["docs/a.md"] });
    expect(commitResult.head_after).toMatch(/^[a-f0-9]{64}$/);
    expect(commitResult.commit_sha).toBe(commitResult.head_after);
    await expect(headSha(fixture.root)).resolves.toBe(commitResult.head_after);
  });

  test("stage rejects stale expected_head_sha", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.stage({
      paths: ["docs/a.md"],
      expected_head_sha: "0".repeat(40)
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
  });

  test("dry_run unstage reports explicit path and does not change index", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    const result = await service.unstage({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head,
      dry_run: true
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: true,
      head_sha: fixture.head,
      unstaged_paths: ["docs/a.md"],
      skipped: [],
      warnings: []
    });
    await expect(stagedPaths(fixture.root)).resolves.toEqual(["docs/a.md"]);
  });

  test("actual unstage unstages explicit file", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    const result = await service.unstage({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    });

    expect(result.unstaged_paths).toEqual(["docs/a.md"]);
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
  });

  test("unstage rejects a directory pathspec whose parent index includes a nested repository path", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture();
    const path = "docs/nested/owned.txt";
    await git(fixture.root, ["add", "--", path]);
    const service = createService(fixture.root);
    const parentIndexBefore = await stagedPaths(fixture.root);
    const nestedIndexBefore = await stagedPaths(fixture.nestedRoot);

    await expect(service.unstage({
      paths: ["docs"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(stagedPaths(fixture.nestedRoot)).resolves.toEqual(nestedIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test("unstage rejects a directory pathspec whose HEAD footprint includes a staged removal in a nested repository", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture();
    const path = "docs/nested/owned.txt";
    await git(fixture.root, ["rm", "--cached", "--", path]);
    const parentIndexBefore = await stagedPaths(fixture.root);
    expect((await git(fixture.root, ["ls-files", "--stage", "--", path])).trim()).toBe("");

    await expect(createService(fixture.root).unstage({
      paths: ["docs"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test("dry-run unstage rejects a parent-index path that belongs to a nested repository", async () => {
    const fixture = await createParentTrackedNestedFixture();
    const path = "nested/owned.txt";
    await git(fixture.root, ["add", "--", path]);
    const parentIndexBefore = await stagedPaths(fixture.root);

    await expect(createService(fixture.root).unstage({
      paths: [path],
      expected_head_sha: fixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("unstage rejects a nested env template before scanning its contents", async () => {
    const fixture = await createNestedEnvTemplateSymlinkFixture();
    const indexBefore = await stagedPaths(fixture.root);

    await expect(createService(fixture.root).unstage({
      paths: [".env.example"],
      expected_head_sha: fixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(indexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("OPENAI_API_KEY=sk-realSecretValue123\n");
  });

  test("unstage still scans an authorized env template", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    const path = ".env.example";
    await writeFile(join(fixture.root, path), "OPENAI_API_KEY=replace-me\n");
    await git(fixture.root, ["add", "--", path]);
    await writeFile(join(fixture.root, path), "OPENAI_API_KEY=sk-realSecretValue123\n");
    const indexBefore = await stagedPaths(fixture.root);

    await expect(service.unstage({
      paths: [path],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(indexBefore);
  });

  test.each([true, false])("unstage scans the HEAD template before restoring index entries (dry_run=%s)", async (dryRun) => {
    const fixture = await createHeadSecretEnvTemplateFixture();
    const indexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).unstage({
      paths: [fixture.path],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(indexBefore);
    await expect(readFile(join(fixture.root, fixture.path), "utf8")).resolves.toBe(fixture.safeContent);
  });

  test.each([true, false])("recover scans the HEAD template before restoring index entries (dry_run=%s)", async (dryRun) => {
    const fixture = await createHeadSecretEnvTemplateFixture();
    const indexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).recover({
      unstage_paths: [fixture.path],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(indexBefore);
    await expect(readFile(join(fixture.root, fixture.path), "utf8")).resolves.toBe(fixture.safeContent);
  });

  test("unstage rejects unsafe paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.unstage({ paths: ["."], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.unstage({ paths: [join(fixture.root, "docs", "a.md")], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
    await expect(service.unstage({ paths: ["../outside.md"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
    await expect(service.unstage({ paths: [".env"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("unstage allows legitimate secret and credential filenames with safe content", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await mkdir(join(fixture.root, "src", "services"), { recursive: true });
    await mkdir(join(fixture.root, "src", "auth"), { recursive: true });
    await writeFile(join(fixture.root, "src", "services", "secret-scanner.ts"), "export const scanner = true;\n");
    await writeFile(join(fixture.root, "src", "auth", "credentialStore.ts"), "export const store = true;\n");
    await git(fixture.root, ["add", "--", "src/services/secret-scanner.ts", "src/auth/credentialStore.ts"]);

    const paths = ["src/auth/credentialStore.ts", "src/services/secret-scanner.ts"];
    const result = await service.unstage({ paths, expected_head_sha: fixture.head });

    expect(result.unstaged_paths).toEqual(paths);
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
  });

  test("dry_run restore reports explicit paths and does not change worktree", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.restorePaths({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head,
      dry_run: true
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: true,
      head_sha: fixture.head,
      restored_paths: ["docs/a.md"],
      skipped: [],
      warnings: []
    });
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
  });

  test("actual restore restores modified unstaged file", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.restorePaths({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    });

    expect(result.restored_paths).toEqual(["docs/a.md"]);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A\n");
    await expect(worktreePaths(fixture.root)).resolves.not.toContain("docs/a.md");
  });

  test("actual restore restores multiple modified files", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.restorePaths({
      paths: ["docs/a.md", "docs/b.md"],
      expected_head_sha: fixture.head
    });

    expect(result.restored_paths).toEqual(["docs/a.md", "docs/b.md"]);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A\n");
    await expect(readFile(join(fixture.root, "docs", "b.md"), "utf8")).resolves.toBe("B\n");
    await expect(worktreePaths(fixture.root)).resolves.toEqual([]);
  });

  test("restore rejects untracked file through git error and leaves it untouched", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, "docs", "untracked.md"), "untracked\n");

    await expect(service.restorePaths({
      paths: ["docs/untracked.md"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(readFile(join(fixture.root, "docs", "untracked.md"), "utf8")).resolves.toBe("untracked\n");
  });

  test("restore rejects stale expected_head_sha", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.restorePaths({
      paths: ["docs/a.md"],
      expected_head_sha: "0".repeat(40)
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
  });

  test("restore rejects empty paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.restorePaths({
      paths: [],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "GIT_OPERATION_PATHS_REQUIRED" });
  });

  test("restore rejects unsafe pathspecs", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.restorePaths({ paths: ["."], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.restorePaths({ paths: ["*"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.restorePaths({ paths: ["-A"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.restorePaths({ paths: ["--all"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
    await expect(service.restorePaths({ paths: [join(fixture.root, "docs", "a.md")], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
    await expect(service.restorePaths({ paths: ["../outside.md"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
    await expect(service.restorePaths({ paths: [".git/config"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC"
    });
  });

  test("restore rejects hard-risk secret paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.restorePaths({ paths: [".env"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.restorePaths({ paths: [".env.local"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.restorePaths({ paths: ["docs/private.key"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.restorePaths({ paths: ["id_ed25519"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.restorePaths({ paths: ["secrets/foo.txt"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
    await expect(service.restorePaths({ paths: ["credentials/foo.txt"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("dry_run commit previews staged paths and does not change HEAD", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    const result = await service.commit({
      message: "Update docs a",
      expected_head_sha: fixture.head,
      expected_staged_paths: ["docs/a.md"],
      dry_run: true
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: true,
      head_before: fixture.head,
      committed_paths: ["docs/a.md"],
      warnings: []
    });
    expect(result.head_after).toBeUndefined();
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
  });

  test("commit rejects staged sibling paths when another changed path belongs to a nested repository", async () => {
    const fixture = await createNestedTrackedFileFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);
    const parentIndexBefore = await stagedPaths(fixture.root);
    const nestedIndexBefore = await stagedPaths(fixture.nestedRoot);
    const fingerprintSpy = vi.spyOn(GitService.prototype, "contentFingerprint");

    try {
      await expect(service.commit({
        message: "Commit an ordinary sibling",
        expected_head_sha: fixture.parentHead,
        expected_staged_paths: ["docs/a.md"]
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      expect(fingerprintSpy).not.toHaveBeenCalled();
    } finally {
      fingerprintSpy.mockRestore();
    }

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(stagedPaths(fixture.nestedRoot)).resolves.toEqual(nestedIndexBefore);
    await expect(readFile(join(fixture.nestedRoot, "owned.txt"), "utf8")).resolves.toBe("nested content changed\n");
  });

  test("commit rejects a staged .chatgpt path that belongs to a nested repository", async () => {
    const fixture = await createParentTrackedNestedChatgptFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await stagedPaths(fixture.root);
    const nestedIndexBefore = await stagedPaths(fixture.nestedRoot);
    const fingerprintSpy = vi.spyOn(GitService.prototype, "contentFingerprint");

    try {
      await expect(service.commit({
        message: "Commit nested control data",
        expected_head_sha: fixture.parentHead,
        expected_staged_paths: [fixture.nestedPath]
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      expect(fingerprintSpy).not.toHaveBeenCalled();
    } finally {
      fingerprintSpy.mockRestore();
    }

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(stagedPaths(fixture.nestedRoot)).resolves.toEqual(nestedIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested content changed\n");
  });

  test.each([false, true])("stage rejects an unrelated staged .chatgpt nested repository path (dry_run=%s)", async (dryRun) => {
    const fixture = await createParentTrackedNestedChatgptFixture();
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, "docs", "a.md"), "A changed\n");
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);

    await expect(service.stage({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.parentHead,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested content changed\n");
  });

  test("stage and stageCommit reject a nested repository below an untracked directory before mutation", async () => {
    const fixture = await createUntrackedIntermediateNestedRepoFixture();
    const service = createService(fixture.root);
    const commands = recordGitCommands(service);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);
    const parentHeadBefore = await headSha(fixture.root);
    const nestedHeadBefore = await headSha(fixture.nestedRoot);
    const nestedContentBefore = await readFile(fixture.nestedFile, "utf8");
    const siblingContentBefore = await readFile(join(fixture.root, "docs", "a.md"), "utf8");

    for (const dryRun of [false, true]) {
      await expect(service.stage({
        paths: ["docs"],
        expected_head_sha: fixture.head,
        dry_run: dryRun
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      await expect(service.stageCommit({
        paths: ["docs"],
        message: "Stage ordinary directory",
        expected_head_sha: fixture.head,
        dry_run: dryRun
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
    }

    expect(commands.some(({ args }) => args[0] === "add" || args[0] === "commit")).toBe(false);
    await expect(headSha(fixture.root)).resolves.toBe(parentHeadBefore);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(nestedHeadBefore);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe(nestedContentBefore);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe(siblingContentBefore);
  });

  test("stage skips an ignored nested repository while staging eligible files", async () => {
    const fixture = await createIgnoredNestedRepositoryFixture();
    const service = createService(fixture.root);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);
    const nestedHeadBefore = await headSha(fixture.nestedRoot);
    const nestedContentBefore = await readFile(fixture.nestedFile, "utf8");
    const parentHeadBefore = await headSha(fixture.root);

    await service.stage({ paths: ["docs"], expected_head_sha: fixture.head });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(["docs/a.md", "docs/b.md", fixture.eligiblePath]);
    await expect(headSha(fixture.root)).resolves.toBe(parentHeadBefore);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(nestedHeadBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe(nestedContentBefore);
  });

  test("commit rejects a nested source hidden by staged rename detection and preserves the sibling", async () => {
    const fixture = await createStagedNestedChatgptRenameFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);

    expect(fixture.renameAwarePaths).toEqual(["docs/a.md", fixture.destinationPath]);
    expect(fixture.allStagedPaths).toEqual([fixture.nestedPath, "docs/a.md", fixture.destinationPath].sort());

    const outcome = await service.commit({
      message: "Move nested file",
      expected_head_sha: fixture.parentHead,
      expected_staged_paths: fixture.renameAwarePaths
    }).then((result) => ({ result }), (error: unknown) => ({ error }));

    expect(outcome).toMatchObject({ error: { code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" } });
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(join(fixture.root, "docs/a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(join(fixture.root, fixture.destinationPath), "utf8")).resolves.toBe("parent baseline\n");
    await expect(access(fixture.nestedFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([true, false])("stageCommit rejects a nested source hidden by staged rename detection (dry_run=%s)", async (dryRun) => {
    const fixture = await createStagedNestedChatgptRenameFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);

    const outcome = await service.stageCommit({
      paths: fixture.renameAwarePaths,
      message: "Move nested file",
      expected_head_sha: fixture.parentHead,
      dry_run: dryRun
    }).then((result) => ({ result }), (error: unknown) => ({ error }));

    expect(outcome).toMatchObject({ error: { code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" } });
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(join(fixture.root, "docs/a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(join(fixture.root, fixture.destinationPath), "utf8")).resolves.toBe("parent baseline\n");
    await expect(access(fixture.nestedFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("stageCommit checks nested rename sources before resolving a review pathset", async () => {
    const fixture = await createStagedNestedChatgptRenameFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);
    const resolvePathsetSpy = vi.spyOn(IntegrationReviewService.prototype, "resolvePathset")
      .mockRejectedValue(new Error("Review pathset resolution should not run before boundary authorization."));
    const fingerprintSpy = vi.spyOn(GitService.prototype, "contentFingerprint");

    try {
      await expect(service.stageCommit({
        paths: fixture.renameAwarePaths,
        review_pathset_id: "fixture-pathset",
        message: "Move nested file",
        expected_head_sha: fixture.parentHead,
        dry_run: true
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      expect(resolvePathsetSpy).not.toHaveBeenCalled();
      expect(fingerprintSpy).not.toHaveBeenCalled();
    } finally {
      resolvePathsetSpy.mockRestore();
      fingerprintSpy.mockRestore();
    }

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
  });

  test.each([true, false])("stageCommit authorizes unstaged review pathset paths before content resolution (dry_run=%s)", async (dryRun) => {
    const fixture = await createNestedTrackedFileFixture();
    const service = createService(fixture.root);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);
    expect(await stagedPaths(fixture.root)).toEqual([]);

    const preflightPathsetSpy = vi.spyOn(IntegrationReviewService.prototype, "preflightPathsetPaths")
      .mockResolvedValue(["docs/nested/owned.txt"]);
    const resolvePathsetSpy = vi.spyOn(IntegrationReviewService.prototype, "resolvePathset")
      .mockRejectedValue(new Error("Pathset resolution must wait for path authorization."));
    const fingerprintSpy = vi.spyOn(GitService.prototype, "contentFingerprint");

    try {
      await expect(service.stageCommit({
        review_pathset_id: "fixture-pathset",
        message: "Update reviewed paths",
        expected_head_sha: fixture.parentHead,
        dry_run: dryRun
      })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
      expect(preflightPathsetSpy).toHaveBeenCalledWith({ repo_id: "unknown", integration_id: "fixture-pathset" });
      expect(resolvePathsetSpy).not.toHaveBeenCalled();
      expect(fingerprintSpy).not.toHaveBeenCalled();
    } finally {
      preflightPathsetSpy.mockRestore();
      resolvePathsetSpy.mockRestore();
      fingerprintSpy.mockRestore();
    }

    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(join(fixture.root, "docs/a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(join(fixture.nestedRoot, "owned.txt"), "utf8")).resolves.toBe("nested content changed\n");
  });

  test.each(["symlink", "missing"] as const)("commit checks staged template bytes when ordinary rename destination is %s", async (destinationState) => {
    const fixture = await createStagedEnvTemplateRenameFixture({ stagedContent: "OPENAI_API_KEY=replace-me\n" });
    const destination = join(fixture.root, fixture.destinationPath);
    if (destinationState === "symlink") {
      const secretPath = join(fixture.root, "docs", "worktree-secret.txt");
      await writeFile(secretPath, "OPENAI_API_KEY=sk-realSecretValue123\n");
      await rm(destination, { force: true });
      await symlink(secretPath, destination);
    } else {
      await rm(destination, { force: true });
    }

    const service = createService(fixture.root);
    const result = await service.commit({
      message: "Move safe env template",
      expected_head_sha: fixture.head,
      expected_staged_paths: fixture.renameAwarePaths
    });

    expect(result.committed_paths).toEqual(fixture.renameAwarePaths);
    await expect(git(fixture.root, ["show", `HEAD:${fixture.destinationPath}`])).resolves.toBe("OPENAI_API_KEY=replace-me\n");
    if (destinationState === "symlink") {
      await expect(readFile(destination, "utf8")).resolves.toBe("OPENAI_API_KEY=sk-realSecretValue123\n");
    } else {
      await expect(access(destination)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  test("commit detects a secret after Git reports template rename as delete and add", async () => {
    const sourceContent = Array.from({ length: 30 }, (_, index) => `PLACEHOLDER_${index}=replace-me\n`).join("");
    const fixture = await createStagedEnvTemplateRenameFixture({
      sourceContent,
      stagedContent: "OPENAI_API_KEY=sk-realSecretValue123\n"
    });
    const status = await git(fixture.root, ["diff", "--cached", "--name-status", "--find-renames=50%"]);
    expect(status).toContain(`D\t${fixture.sourcePath}`);
    expect(status).toContain(`A\t${fixture.destinationPath}`);
    const indexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).commit({
      message: "Move env template",
      expected_head_sha: fixture.head,
      expected_staged_paths: fixture.renameAwarePaths
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });

    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(indexBefore);
  });

  test("commit keeps rename-aware staged path results for ordinary renames", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    const destinationPath = "docs/renamed-a.md";

    await git(fixture.root, ["restore", "--staged", "--worktree", "--", "docs/a.md"]);
    await rename(join(fixture.root, "docs/a.md"), join(fixture.root, destinationPath));
    await git(fixture.root, ["add", "-A", "--", "docs/a.md", destinationPath]);

    const result = await service.commit({
      message: "Rename ordinary file",
      expected_head_sha: fixture.head,
      expected_staged_paths: [destinationPath]
    });

    expect(result.committed_paths).toEqual([destinationPath]);
  });

  test("commit rejects a nested env template before scanning its contents", async () => {
    const fixture = await createNestedEnvTemplateSymlinkFixture();
    const indexBefore = await stagedPaths(fixture.root);

    await expect(createService(fixture.root).commit({
      message: "Commit nested template",
      expected_head_sha: fixture.parentHead,
      expected_staged_paths: [".env.example"]
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(indexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("OPENAI_API_KEY=sk-realSecretValue123\n");
  });

  test("commit still scans authorized env template contents", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    const path = ".env.example";
    await writeFile(join(fixture.root, path), "OPENAI_API_KEY=replace-me\n");
    await git(fixture.root, ["add", "--", path]);
    await writeFile(join(fixture.root, path), "OPENAI_API_KEY=sk-realSecretValue123\n");
    const indexBefore = await stagedPaths(fixture.root);

    await expect(service.commit({
      message: "Commit env template",
      expected_head_sha: fixture.head,
      expected_staged_paths: [path]
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(indexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
  });

  test("commit scans env-template content when a staged rename moves it to an ordinary path", async () => {
    const fixture = await createStagedEnvTemplateRenameFixture();
    const service = createService(fixture.root);
    const indexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    expect(fixture.renameAwarePaths).toEqual([fixture.destinationPath]);
    const outcome = await service.commit({
      message: "Move env template",
      expected_head_sha: fixture.head,
      expected_staged_paths: fixture.renameAwarePaths
    }).then((result) => ({ result }), (error: unknown) => ({ error }));

    expect(outcome).toMatchObject({ error: { code: "SECRET_CANDIDATE_BLOCKED" } });
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(indexBefore);
    await expect(readFile(join(fixture.root, fixture.destinationPath), "utf8")).resolves.toBe(fixture.worktreeContent);
    await expect(access(join(fixture.root, fixture.sourcePath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([true, false])("stageCommit scans env-template content moved by a rename (dry_run=%s)", async (dryRun) => {
    const fixture = await createStagedEnvTemplateRenameFixture();
    const service = createService(fixture.root);
    const indexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    expect(fixture.renameAwarePaths).toEqual([fixture.destinationPath]);
    const outcome = await service.stageCommit({
      paths: fixture.renameAwarePaths,
      message: "Move env template",
      expected_head_sha: fixture.head,
      dry_run: dryRun
    }).then((result) => ({ result }), (error: unknown) => ({ error }));

    expect(outcome).toMatchObject({ error: { code: "SECRET_CANDIDATE_BLOCKED" } });
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(indexBefore);
    await expect(readFile(join(fixture.root, fixture.destinationPath), "utf8")).resolves.toBe(fixture.worktreeContent);
    await expect(access(join(fixture.root, fixture.sourcePath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("actual commit creates local commit and returns commit sha", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    const result = await service.commit({
      message: "Update docs a",
      expected_head_sha: fixture.head,
      expected_staged_paths: ["docs/a.md"]
    });

    expect(result.dry_run).toBe(false);
    expect(result.head_before).toBe(fixture.head);
    expect(result.head_after).toMatch(/^[a-f0-9]{40}$/);
    expect(result.commit_sha).toBe(result.head_after);
    expect(result.committed_paths).toEqual(["docs/a.md"]);
    await expect(headSha(fixture.root)).resolves.toBe(result.head_after);
  });

  test("actual commit can use global identity from HOME when repo identity is not local", async () => {
    const fixture = await createGitFixtureWithoutLocalIdentity();
    const home = await mkdtemp(join(tmpdir(), "repo-reader-git-home-"));
    await writeFile(join(home, ".gitconfig"), "[user]\n\tname = Global Test User\n\temail = global@example.com\n");
    const originalHome = process.env.HOME;
    process.env.HOME = home;

    try {
      const service = createService(fixture.root);
      await git(fixture.root, ["add", "--", "docs/a.md"]);

      const result = await service.commit({
        message: "Update docs a",
        expected_head_sha: fixture.head,
        expected_staged_paths: ["docs/a.md"]
      });

      expect(result.commit_sha).toMatch(/^[a-f0-9]{40}$/);
      await expect(git(fixture.root, ["log", "-1", "--format=%an <%ae>"])).resolves.toBe("Global Test User <global@example.com>\n");
    } finally {
      process.env.HOME = originalHome;
    }
  });

  test("commit rejects stale expected_head_sha", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    await expect(service.commit({
      message: "Update docs a",
      expected_head_sha: "0".repeat(40),
      expected_staged_paths: ["docs/a.md"]
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
  });

  test("commit rejects empty expected_staged_paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.commit({
      message: "Update docs a",
      expected_head_sha: fixture.head,
      expected_staged_paths: []
    })).rejects.toMatchObject({ code: "GIT_OPERATION_PATHS_REQUIRED" });
  });

  test("commit rejects when actual staged paths differ from expected_staged_paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    await expect(service.commit({
      message: "Update docs a",
      expected_head_sha: fixture.head,
      expected_staged_paths: ["docs/a.md", "docs/b.md"]
    })).rejects.toMatchObject({ code: "GIT_STAGED_PATHS_MISMATCH" });
  });

  test("commit rejects unreviewed staged secret candidates", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", ".env"]);

    await expect(service.commit({
      message: "Add env",
      expected_head_sha: fixture.head,
      expected_staged_paths: [".env"]
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
  });

  test("dry_run stageCommit validates paths message and head without changing index or HEAD", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs a",
      expected_head_sha: fixture.head,
      dry_run: true
    });

    expect(result).toEqual({
      ok: true,
      dry_run: true,
      head_before: fixture.head,
      staged_paths: ["docs/a.md"],
      committed_paths: ["docs/a.md"],
      warnings: []
    });
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
  });

  test("actual stageCommit stages explicit file and creates local commit", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    const result = await service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs a",
      expected_head_sha: fixture.head
    });

    expect(result.dry_run).toBe(false);
    expect(result.head_before).toBe(fixture.head);
    expect(result.head_after).toMatch(/^[a-f0-9]{40}$/);
    expect(result.commit_sha).toBe(result.head_after);
    expect(result.staged_paths).toEqual(["docs/a.md"]);
    expect(result.committed_paths).toEqual(["docs/a.md"]);
    expect(result.clean_after).toBe(false);
    expect(result.remaining_changes).toBe(2);
    await expect(headSha(fixture.root)).resolves.toBe(result.head_after!);
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
    await expect(worktreePaths(fixture.root)).resolves.toEqual(["docs/b.md"]);
  });

  test("stageCommit rejects stale expected_head_sha", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs a",
      expected_head_sha: "0".repeat(40)
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
  });

  test("stageCommit rejects unsafe paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.stageCommit({ paths: ["."], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "GIT_OPERATION_UNSAFE_PATHSPEC" });
    await expect(service.stageCommit({ paths: ["*"], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "GIT_OPERATION_UNSAFE_PATHSPEC" });
    await expect(service.stageCommit({ paths: ["-A"], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "GIT_OPERATION_UNSAFE_PATHSPEC" });
    await expect(service.stageCommit({ paths: ["--all"], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "GIT_OPERATION_UNSAFE_PATHSPEC" });
    await expect(service.stageCommit({ paths: [join(fixture.root, "docs", "a.md")], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "ABSOLUTE_PATH_REJECTED" });
    await expect(service.stageCommit({ paths: ["../outside.md"], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "PATH_TRAVERSAL_REJECTED" });
    await expect(service.stageCommit({ paths: [".git/config"], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "GIT_OPERATION_UNSAFE_PATHSPEC" });
    await expect(service.stageCommit({ paths: [".env"], message: "Update docs", expected_head_sha: fixture.head })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
  });

  test("stageCommit rejects invalid commit message", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);

    await expect(service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs && git push",
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "GIT_COMMIT_MESSAGE_INVALID" });
  });

  test("stageCommit rejects when pre-existing staged paths differ from requested paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/b.md"]);

    await expect(service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs a",
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({
      code: "GIT_STAGED_PATHS_MISMATCH",
      diagnostics: {
        actual_paths: ["docs/b.md"],
        expected_paths: ["docs/a.md"]
      }
    });
  });

  test("stageCommit allows pre-existing staged paths when they exactly match requested paths", async () => {
    const fixture = await createGitFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    const result = await service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs a",
      expected_head_sha: fixture.head
    });

    expect(result.committed_paths).toEqual(["docs/a.md"]);
    expect(result.commit_sha).toMatch(/^[a-f0-9]{40}$/);
  });

  test("stageCommit does not push or mutate remote state", async () => {
    const fixture = await createGitFixture();
    const remote = await mkdtemp(join(tmpdir(), "repo-reader-git-remote-"));
    await git(remote, ["init", "--bare"]);
    await git(fixture.root, ["remote", "add", "origin", remote]);
    const remoteBefore = await git(fixture.root, ["ls-remote", "origin", "HEAD"]);
    const service = createService(fixture.root);

    await service.stageCommit({
      paths: ["docs/a.md"],
      message: "Update docs a",
      expected_head_sha: fixture.head
    });

    await expect(git(fixture.root, ["ls-remote", "origin", "HEAD"])).resolves.toBe(remoteBefore);
  });

  test("dry_run recover with restore_paths validates without modifying file", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);

    const result = await service.recover({
      restore_paths: ["docs/a.md"],
      expected_head_sha: fixture.head,
      dry_run: true
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: true,
      head_sha: fixture.head,
      unstaged_paths: [],
      restored_paths: ["docs/a.md"],
      deleted: [],
      skipped: [],
      warnings: []
    });
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(worktreePaths(fixture.root)).resolves.toEqual(["docs/a.md"]);
  });

  test("actual recover restores tracked worktree path", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);

    const result = await service.recover({
      restore_paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    });

    expect(result.restored_paths).toEqual(["docs/a.md"]);
    expect(result.clean_after).toBe(true);
    expect(result.remaining_changes).toBe(0);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A\n");
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
    await expect(worktreePaths(fixture.root)).resolves.toEqual([]);
  });

  test("actual recover unstages and restores staged path", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);
    await git(fixture.root, ["add", "--", "docs/a.md"]);

    const result = await service.recover({
      unstage_paths: ["docs/a.md"],
      restore_paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    });

    expect(result.unstaged_paths).toEqual(["docs/a.md"]);
    expect(result.restored_paths).toEqual(["docs/a.md"]);
    expect(result.clean_after).toBe(true);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A\n");
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
    await expect(worktreePaths(fixture.root)).resolves.toEqual([]);
  });

  test("actual recover cleans up allowed generated artifact", async () => {
    const fixture = await createRecoverFixture({ changedPath: undefined, cleanupArtifact: true });
    const service = createService(fixture.root);

    const result = await service.recover({
      cleanup_paths: [".chatgpt/tool-tests/recover.txt"],
      expected_head_sha: fixture.head
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests/recover.txt", type: "file" }]);
    expect(result.clean_after).toBe(true);
    await expect(access(join(fixture.root, ".chatgpt", "tool-tests", "recover.txt"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("recover rejects direct discard inside a nested repository before any mutation", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);
    const nestedRoot = join(fixture.root, "nested");
    const nestedFile = join(nestedRoot, "owned.txt");
    const eligibleSibling = join(fixture.root, "safe.txt");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "owned by nested repository\n");
    await writeFile(eligibleSibling, "keep this file\n");
    await git(nestedRoot, ["init"]);
    await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
    await git(nestedRoot, ["config", "user.name", "Nested User"]);
    await git(nestedRoot, ["add", "--", "owned.txt"]);
    await git(nestedRoot, ["commit", "-m", "nested initial"]);
    const nestedHead = await headSha(nestedRoot);

    await expect(service.recover({
      restore_paths: ["docs/a.md"],
      discard_paths: ["safe.txt", "nested/owned.txt"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(eligibleSibling, "utf8")).resolves.toBe("keep this file\n");
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("owned by nested repository\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(headSha(nestedRoot)).resolves.toBe(nestedHead);
  });

  test.skipIf(process.platform !== "linux").each([true, false])("recover rejects a lossy canonical alias before earlier or discard phases (dry_run=%s)", async (dryRun) => {
    const fixture = await createRecoverFixture();
    const nestedRoot = Buffer.concat([Buffer.from(join(fixture.root, "docs", "nested-")), Buffer.from([0xff])]);
    const replacementAlias = join(fixture.root, "docs", "nested-\uFFFD");
    const nestedFile = Buffer.concat([nestedRoot, Buffer.from("/owned.txt")]);
    const sibling = join(fixture.root, "docs", "safe-discard.txt");
    await mkdir(Buffer.concat([nestedRoot, Buffer.from("/.git")]), { recursive: true });
    await writeFile(nestedFile, "nested repository file\n");
    await mkdir(replacementAlias);
    await writeFile(join(replacementAlias, "owned.txt"), "ordinary alias file\n");
    await symlink(nestedRoot, join(fixture.root, "docs", "nested-link"), "dir");
    await writeFile(sibling, "eligible sibling\n");
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).recover({
      restore_paths: ["docs/a.md"],
      discard_paths: ["docs/safe-discard.txt", "docs/nested-link/owned.txt"],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("nested repository file\n");
    await expect(readFile(sibling, "utf8")).resolves.toBe("eligible sibling\n");
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
  });

  test("recover rejects nested restore paths absent from the parent index", async () => {
    const fixture = await createRecoverFixture({ changedPath: undefined });
    const service = createService(fixture.root);
    const nestedRoot = join(fixture.root, "nested");
    const nestedFile = join(nestedRoot, "owned.txt");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "committed by nested repository\n");
    await git(nestedRoot, ["init"]);
    await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
    await git(nestedRoot, ["config", "user.name", "Nested User"]);
    await git(nestedRoot, ["add", "--", "owned.txt"]);
    await git(nestedRoot, ["commit", "-m", "nested initial"]);
    const nestedHead = await headSha(nestedRoot);
    await writeFile(nestedFile, "nested worktree change\n");

    await expect(service.recover({
      restore_paths: ["nested/owned.txt"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(nestedFile, "utf8")).resolves.toBe("nested worktree change\n");
    await expect(headSha(nestedRoot)).resolves.toBe(nestedHead);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
  });

  test("recover rejects parent-tracked restore paths inside a nested repository before mutation", async () => {
    const fixture = await createParentTrackedNestedFixture();

    await expect(createService(fixture.root).recover({
      restore_paths: ["docs/a.md", "nested/owned.txt"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("restorePaths rejects parent-tracked paths inside a nested repository before mutation", async () => {
    const fixture = await createParentTrackedNestedFixture();

    await expect(createService(fixture.root).restorePaths({
      paths: ["nested/owned.txt"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("recover rejects discard paths below a symlinked nested repository marker", async () => {
    const fixture = await createParentTrackedNestedFixture();

    await expect(createService(fixture.root).recover({
      discard_paths: ["nested/owned.txt"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("restorePaths rejects an ordinary directory pathspec that includes a nested repository entry", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture();

    await expect(createService(fixture.root).restorePaths({
      paths: ["docs"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("recover rejects a nested unstage path before preparing other recovery operations", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture({ cleanupArtifact: true });
    await git(fixture.root, ["rm", "--cached", "--", "docs/nested/owned.txt"]);
    const discardPath = join(fixture.root, "docs", "discard.md");
    await writeFile(discardPath, "eligible discard target\n");
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);
    const service = createService(fixture.root);
    const commands = recordGitCommands(service);

    await expect(service.recover({
      unstage_paths: ["docs/nested/owned.txt"],
      restore_paths: ["docs"],
      cleanup_paths: [".chatgpt/tool-tests/recover.txt"],
      discard_paths: ["docs/discard.md"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    const scratchIndexPaths = commands
      .filter(({ environment }) => environment.GIT_INDEX_FILE)
      .map(({ environment }) => environment.GIT_INDEX_FILE!);
    expect(scratchIndexPaths).toEqual([]);
    for (const path of new Set(scratchIndexPaths)) {
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(commands.some(({ args, environment }) => args[0] === "restore" && args[1] === "--staged" && !environment.GIT_INDEX_FILE))
      .toBe(false);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(readFile(join(fixture.root, ".chatgpt", "tool-tests", "recover.txt"), "utf8")).resolves.toBe("temporary\n");
    await expect(readFile(discardPath, "utf8")).resolves.toBe("eligible discard target\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("recover rejects a nested directory unstage path before changing the parent index", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture();
    const path = "docs/nested/owned.txt";
    await git(fixture.root, ["add", "--", path]);
    const parentIndexBefore = await stagedPaths(fixture.root);
    const nestedIndexBefore = await stagedPaths(fixture.nestedRoot);

    await expect(createService(fixture.root).recover({
      unstage_paths: ["docs"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(stagedPaths(fixture.nestedRoot)).resolves.toEqual(nestedIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test("recover rejects a directory unstage whose HEAD footprint includes a nested staged removal", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture();
    const path = "docs/nested/owned.txt";
    await git(fixture.root, ["rm", "--cached", "--", path]);
    const parentIndexBefore = await stagedPaths(fixture.root);
    expect((await git(fixture.root, ["ls-files", "--stage", "--", path])).trim()).toBe("");

    await expect(createService(fixture.root).recover({
      unstage_paths: ["docs"],
      expected_head_sha: fixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test("dry-run recover rejects a nested-only unstage request", async () => {
    const fixture = await createParentTrackedNestedFixture();
    const path = "nested/owned.txt";
    await git(fixture.root, ["add", "--", path]);
    const parentIndexBefore = await stagedPaths(fixture.root);

    await expect(createService(fixture.root).recover({
      unstage_paths: [path],
      expected_head_sha: fixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("dry-run recover checks the post-unstage directory restore footprint", async () => {
    const fixture = await createParentTrackedNestedDirectoryFixture();
    await git(fixture.root, ["rm", "--cached", "--", "docs/nested/owned.txt"]);
    const stagedBefore = await stagedPaths(fixture.root);

    await expect(createService(fixture.root).recover({
      unstage_paths: ["docs/nested/owned.txt"],
      restore_paths: ["docs"],
      expected_head_sha: fixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(stagedBefore);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("restorePaths preserves ordinary directory restores", async () => {
    const fixture = await createRecoverFixture({ changedPath: "docs/a.md" });

    const result = await createService(fixture.root).restorePaths({
      paths: ["docs"],
      expected_head_sha: fixture.head
    });

    expect(result.restored_paths).toEqual(["docs"]);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A\n");
  });

  test.each([true, false])("restore rejects a file replacement that would remove a nested repository (dry_run=%s)", async (dryRun) => {
    const fixture = await createRestoreFootprintFixture();
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).restorePaths({
      paths: [fixture.restorePath],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(access(join(fixture.nestedRoot, ".git"))).resolves.toBeUndefined();
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test.each([
    { mode: "120000", dryRun: true },
    { mode: "120000", dryRun: false },
    { mode: "160000", dryRun: true },
    { mode: "160000", dryRun: false }
  ])("restore preflights directory removal for Git entry mode $mode (dry_run=$dryRun)", async ({ mode, dryRun }) => {
    const fixture = await createRestoreFootprintFixture();
    const objectId = mode === "120000"
      ? (await git(fixture.root, ["hash-object", "-w", "--", "docs/a.md"])).trim()
      : fixture.nestedHead;
    await git(fixture.root, ["update-index", "--cacheinfo", `${mode},${objectId},${fixture.restorePath}`]);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).restorePaths({
      paths: [fixture.restorePath],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(access(join(fixture.nestedRoot, ".git"))).resolves.toBeUndefined();
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test.skipIf(process.platform !== "linux").each([true, false])("restore rejects a replacement directory with an undecodable child name (dry_run=%s)", async (dryRun) => {
    const fixture = await createGitFixture();
    const restorePath = "restore-target";
    await writeFile(join(fixture.root, restorePath), "parent indexed file\n");
    await git(fixture.root, ["add", "--", restorePath]);
    await git(fixture.root, ["commit", "-m", "track restore target"]);
    const head = await headSha(fixture.root);
    await rm(join(fixture.root, restorePath));
    await mkdir(join(fixture.root, restorePath));
    const invalidEntry = Buffer.concat([
      Buffer.from(join(fixture.root, restorePath) + "/"),
      Buffer.from([0xff])
    ]);
    await writeFile(invalidEntry, "unrepresentable filename\n");
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const siblingBefore = await readFile(join(fixture.root, "docs", "a.md"), "utf8");

    await expect(createService(fixture.root).restorePaths({
      paths: [restorePath],
      expected_head_sha: head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(head);
    await expect(readFile(invalidEntry, "utf8")).resolves.toBe("unrepresentable filename\n");
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe(siblingBefore);
  });

  test.each([true, false])("restore preserves a BOM-prefixed nested repository boundary (dry_run=%s)", async (dryRun) => {
    const fixture = await createRestoreFootprintFixture({ nestedName: "\uFEFFnested", ordinaryAlias: true });

    await expect(createService(fixture.root).restorePaths({
      paths: [fixture.restorePath],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(access(join(fixture.nestedRoot, ".git"))).resolves.toBeUndefined();
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(readFile(join(fixture.root, fixture.restorePath, "nested", "ordinary.txt"), "utf8"))
      .resolves.toBe("ordinary sibling\n");
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
  });

  test("restore can replace an ordinary file obstruction with an indexed directory", async () => {
    const fixture = await createRecoverFixture({ changedPath: undefined });
    const restorePath = "restore-tree";
    await mkdir(join(fixture.root, restorePath), { recursive: true });
    await writeFile(join(fixture.root, restorePath, "child.txt"), "indexed child\n");
    await git(fixture.root, ["add", "--", restorePath]);
    await git(fixture.root, ["commit", "-m", "track restore tree"]);
    const head = await headSha(fixture.root);
    await rm(join(fixture.root, restorePath), { recursive: true, force: true });
    await writeFile(join(fixture.root, restorePath), "ordinary file obstruction\n");

    const result = await createService(fixture.root).restorePaths({
      paths: [restorePath],
      expected_head_sha: head
    });

    expect(result.restored_paths).toEqual([restorePath]);
    await expect(readFile(join(fixture.root, restorePath, "child.txt"), "utf8")).resolves.toBe("indexed child\n");
  });

  test("recover can replace an ordinary file obstruction with an indexed directory", async () => {
    const fixture = await createRecoverFixture({ changedPath: undefined, cleanupArtifact: true });
    const restorePath = "restore-tree";
    await mkdir(join(fixture.root, restorePath), { recursive: true });
    await writeFile(join(fixture.root, restorePath, "child.txt"), "indexed child\n");
    await git(fixture.root, ["add", "--", restorePath]);
    await git(fixture.root, ["commit", "-m", "track recovery tree"]);
    const head = await headSha(fixture.root);
    await rm(join(fixture.root, restorePath), { recursive: true, force: true });
    await writeFile(join(fixture.root, restorePath), "ordinary file obstruction\n");

    const result = await createService(fixture.root).recover({
      restore_paths: [restorePath],
      expected_head_sha: head
    });

    expect(result.restored_paths).toEqual([restorePath]);
    await expect(readFile(join(fixture.root, restorePath, "child.txt"), "utf8")).resolves.toBe("indexed child\n");
  });

  test("restore can replace an ordinary directory with an indexed file", async () => {
    const fixture = await createRecoverFixture({ changedPath: undefined });
    const restorePath = "restore-target";
    await writeFile(join(fixture.root, restorePath), "indexed file\n");
    await git(fixture.root, ["add", "--", restorePath]);
    await git(fixture.root, ["commit", "-m", "track restore target"]);
    const head = await headSha(fixture.root);
    await rm(join(fixture.root, restorePath));
    await mkdir(join(fixture.root, restorePath));
    await writeFile(join(fixture.root, restorePath, "ordinary-untracked.txt"), "ordinary content\n");

    const result = await createService(fixture.root).restorePaths({
      paths: [restorePath],
      expected_head_sha: head
    });

    expect(result.restored_paths).toEqual([restorePath]);
    await expect(readFile(join(fixture.root, restorePath), "utf8")).resolves.toBe("indexed file\n");
    await expect(access(join(fixture.root, restorePath, "ordinary-untracked.txt"))).rejects.toThrow();
  });

  test.each([true, false])("recover preflights the complete restore footprint before earlier phases (dry_run=%s)", async (dryRun) => {
    const fixture = await createRestoreFootprintFixture();
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);
    const service = createService(fixture.root);
    const commands = recordGitCommands(service);

    await expect(service.recover({
      unstage_paths: ["docs/a.md"],
      restore_paths: [fixture.restorePath],
      cleanup_paths: [".chatgpt/tool-tests/recover.txt"],
      discard_paths: [fixture.discardPath],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    expect(commands.some(({ args, environment }) =>
      args[0] === "restore" && args[1] === "--staged" && !environment.GIT_INDEX_FILE
    )).toBe(false);
    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(join(fixture.nestedRoot, ".git", "HEAD"), "utf8")).resolves.toContain("refs/heads/");
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
    await expect(readFile(join(fixture.root, ".chatgpt", "tool-tests", "recover.txt"), "utf8")).resolves.toBe("temporary\n");
    await expect(readFile(join(fixture.root, fixture.discardPath), "utf8")).resolves.toBe("eligible discard target\n");
  });

  test.skipIf(process.platform === "win32").each([true, false])("restore rejects Git-discovered paths whose literal backslash would be normalized (dry_run=%s)", async (dryRun) => {
    const fixture = await createBackslashIndexedNestedPathFixture();
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);
    const nestedIndexBefore = await git(fixture.nestedRoot, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).restorePaths({
      paths: ["docs"],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(git(fixture.nestedRoot, ["ls-files", "--stage", "-z"])).resolves.toBe(nestedIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test.skipIf(process.platform === "win32").each([true, false])("stage rejects an untracked nested repository whose path contains a literal backslash (dry_run=%s)", async (dryRun) => {
    const fixture = await createBackslashUntrackedNestedRepoFixture();
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).stage({
      paths: ["docs"],
      expected_head_sha: fixture.head,
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
    await expect(readFile(fixture.nestedFile, "utf8")).resolves.toBe("nested working change\n");
  });

  test("stage accepts an unrelated valid replacement-character filename", async () => {
    const fixture = await createGitFixture();
    const selectedPath = "docs/a.md";
    const unicodePath = "valid-\uFFFD.txt";
    await writeFile(join(fixture.root, selectedPath), "A changed\n");
    await writeFile(join(fixture.root, unicodePath), "valid Unicode filename\n");

    const result = await createService(fixture.root).stage({
      paths: [selectedPath],
      expected_head_sha: fixture.head
    });

    expect(result.ok).toBe(true);
    await expect(git(fixture.root, ["diff", "--cached", "--name-only", "-z"]))
      .resolves.toContain(selectedPath);
    await expect(readFile(join(fixture.root, unicodePath), "utf8"))
      .resolves.toBe("valid Unicode filename\n");
  });

  test("rejects unrelated staging when Git reports an untracked nested repository directory", async () => {
    const fixture = await createGitFixture();
    const nestedRoot = join(fixture.root, "nested-repo");
    await mkdir(nestedRoot);
    await git(nestedRoot, ["init"]);
    await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
    await git(nestedRoot, ["config", "user.name", "Nested User"]);
    await writeFile(join(nestedRoot, "owned.txt"), "nested content\n");
    await git(nestedRoot, ["add", "--", "owned.txt"]);
    await git(nestedRoot, ["commit", "-m", "nested initial"]);
    const nestedHead = await headSha(nestedRoot);
    const parentIndexBefore = await git(fixture.root, ["ls-files", "--stage", "-z"]);

    await expect(createService(fixture.root).stage({
      paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(git(fixture.root, ["ls-files", "--stage", "-z"])).resolves.toBe(parentIndexBefore);
    await expect(headSha(fixture.root)).resolves.toBe(fixture.head);
    await expect(headSha(nestedRoot)).resolves.toBe(nestedHead);
  });

  test("bounds Git path probes for restore, unstage, stage, and commit preflights", async () => {
    const restoreFixture = await createGitFixture();
    const restoreService = createService(restoreFixture.root);
    const restoreCommands = recordGitCommands(restoreService);
    await restoreService.restorePaths({ paths: ["docs"], expected_head_sha: restoreFixture.head });

    const restoreScratchCommands = restoreCommands.filter(({ environment }) => environment.GIT_INDEX_FILE);
    expect(restoreScratchCommands.map(({ args }) => args)).toEqual([
      ["ls-files", "--stage", "-z", "--", "docs"],
      ["restore", "--", "docs"]
    ]);
    expect(restoreScratchCommands[1]?.environment.GIT_INDEX_FILE)
      .toBe(restoreScratchCommands[0]?.environment.GIT_INDEX_FILE);
    await expect(access(restoreScratchCommands[0]!.environment.GIT_INDEX_FILE!)).rejects.toMatchObject({ code: "ENOENT" });

    const unstageFixture = await createGitFixture();
    const unstageService = createService(unstageFixture.root);
    const unstageCommands = recordGitCommands(unstageService);
    await unstageService.unstage({ paths: ["docs"], expected_head_sha: unstageFixture.head, dry_run: true });
    expect(unstageCommands.map(({ args }) => args)).toEqual([
      ["rev-parse", "HEAD"],
      ["ls-files", "--stage", "-z", "--", "docs"],
      ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", "docs"]
    ]);

    const headTemplateFixture = await createHeadSecretEnvTemplateFixture();
    const headTemplateService = createService(headTemplateFixture.root);
    const headTemplateCommands = recordGitCommands(headTemplateService);
    await expect(headTemplateService.unstage({
      paths: [headTemplateFixture.path],
      expected_head_sha: headTemplateFixture.head,
      dry_run: true
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    expect(headTemplateCommands.map(({ args }) => args).filter((args) => ["rev-parse", "ls-files", "ls-tree", "show"].includes(args[0] ?? ""))).toEqual([
      ["rev-parse", "HEAD"],
      ["ls-files", "--stage", "-z", "--", headTemplateFixture.path],
      ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", headTemplateFixture.path],
      ["show", `HEAD:${headTemplateFixture.path}`]
    ]);

    const stageFixture = await createGitFixture();
    const stageService = createService(stageFixture.root);
    const stageCommands = recordGitCommands(stageService);
    await stageService.stage({ paths: ["docs"], expected_head_sha: stageFixture.head, dry_run: true });
    expect(stageCommands.map(({ args }) => args)).toEqual([
      ["rev-parse", "HEAD"],
      ["ls-files", "--stage", "-z", "--", "docs"],
      ["ls-files", "--others", "--exclude-standard", "-z", "--", "docs"],
      ["diff", "--name-status", "--cached", "--no-renames", "-z"]
    ]);

    const commitFixture = await createStagedNestedChatgptRenameFixture();
    const commitService = createService(commitFixture.root);
    const commitCommands = recordGitCommands(commitService);
    await expect(commitService.commit({
      message: "Move nested file",
      expected_head_sha: commitFixture.parentHead,
      expected_staged_paths: commitFixture.renameAwarePaths
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
    expect(commitCommands.filter(({ args }) => args[0] === "diff" && args.includes("--cached")).map(({ args }) => args)).toEqual([
      ["diff", "--name-only", "--cached", "-z"],
      ["diff", "--name-status", "--cached", "--no-renames", "-z"]
    ]);

    const templateFixture = await createStagedEnvTemplateRenameFixture();
    const templateService = createService(templateFixture.root);
    const templateCommands = recordGitCommands(templateService);
    await expect(templateService.commit({
      message: "Move env template",
      expected_head_sha: templateFixture.head,
      expected_staged_paths: templateFixture.renameAwarePaths
    })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    expect(templateCommands.map(({ args }) => args).filter((args) => args[0] === "diff" || args[0] === "show")).toEqual([
      ["diff", "--name-only", "--cached", "-z"],
      ["diff", "--name-status", "--cached", "--no-renames", "-z"],
      ["show", `:${templateFixture.destinationPath}`]
    ]);

    const stageCommitFixture = await createStagedNestedChatgptRenameFixture();
    const stageCommitService = createService(stageCommitFixture.root);
    const stageCommitCommands = recordGitCommands(stageCommitService);
    await expect(stageCommitService.stageCommit({
      paths: stageCommitFixture.renameAwarePaths,
      message: "Move nested file",
      expected_head_sha: stageCommitFixture.parentHead,
      dry_run: true
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });
    expect(stageCommitCommands.filter(({ args }) => args[0] === "diff" && args.includes("--cached")).map(({ args }) => args)).toEqual([
      ["diff", "--name-only", "--cached", "-z"],
      ["diff", "--name-status", "--cached", "--no-renames", "-z"]
    ]);

    const authorizedStageCommitFixture = await createGitFixture();
    const authorizedStageCommitService = createService(authorizedStageCommitFixture.root);
    const authorizedStageCommitCommands = recordGitCommands(authorizedStageCommitService);
    await authorizedStageCommitService.stageCommit({
      paths: ["docs/a.md"],
      message: "Update documentation",
      expected_head_sha: authorizedStageCommitFixture.head
    });
    expect(authorizedStageCommitCommands.filter(({ args }) => args[0] === "diff" && args.includes("--cached")).map(({ args }) => args)).toEqual([
      ["diff", "--name-only", "--cached", "-z"],
      ["diff", "--name-status", "--cached", "--no-renames", "-z"],
      ["diff", "--name-only", "--cached", "-z"]
    ]);

    const pathsetFixture = await createGitFixture();
    const pathsetService = createService(pathsetFixture.root);
    const pathsetCommands = recordGitCommands(pathsetService);
    const preflightPathsetSpy = vi.spyOn(IntegrationReviewService.prototype, "preflightPathsetPaths")
      .mockResolvedValue(["docs/a.md"]);
    const resolvePathsetSpy = vi.spyOn(IntegrationReviewService.prototype, "resolvePathset")
      .mockRejectedValue(new Error("Stop after deterministic preflight measurement."));
    const pathsetFingerprintSpy = vi.spyOn(GitService.prototype, "contentFingerprint");
    try {
      await expect(pathsetService.stageCommit({
        review_pathset_id: "probe-pathset",
        message: "Update reviewed documentation",
        expected_head_sha: pathsetFixture.head,
        dry_run: true
      })).rejects.toThrow("Stop after deterministic preflight measurement.");
      expect(preflightPathsetSpy).toHaveBeenCalledWith({ repo_id: "unknown", integration_id: "probe-pathset" });
      expect(pathsetFingerprintSpy).not.toHaveBeenCalled();
    } finally {
      preflightPathsetSpy.mockRestore();
      resolvePathsetSpy.mockRestore();
      pathsetFingerprintSpy.mockRestore();
    }
    expect(pathsetCommands.map(({ args }) => args)).toEqual([
      ["rev-parse", "HEAD"],
      ["diff", "--name-only", "--cached", "-z"],
      ["diff", "--name-status", "--cached", "--no-renames", "-z"],
      ["ls-files", "--stage", "-z", "--", "docs/a.md"],
      ["ls-files", "--others", "--exclude-standard", "-z", "--", "docs/a.md"]
    ]);

    const recoverFixture = await createLinkedWorktreeFixture();
    const recoverService = createService(recoverFixture.linkedRoot);
    const recoverCommands = recordGitCommands(recoverService);
    await recoverService.recover({
      unstage_paths: ["docs/b.md"],
      restore_paths: ["docs"],
      expected_head_sha: recoverFixture.head
    });

    const scratchCommands = recoverCommands.filter(({ environment }) => environment.GIT_INDEX_FILE);
    expect(scratchCommands.map(({ args }) => args)).toEqual([
      ["restore", "--staged", "--", "docs/b.md"],
      ["ls-files", "--stage", "-z", "--", "docs"],
      ["restore", "--", "docs"]
    ]);
    expect(scratchCommands[1]?.environment.GIT_INDEX_FILE).toBe(scratchCommands[0]?.environment.GIT_INDEX_FILE);
    expect(scratchCommands[2]?.environment.GIT_INDEX_FILE).toBe(scratchCommands[0]?.environment.GIT_INDEX_FILE);
    const indexPathProbe = recoverCommands.find(({ args }) => args[0] === "rev-parse" && args.includes("--git-path"));
    expect(indexPathProbe?.args).toEqual(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    if (!indexPathProbe) throw new Error("Expected Git to locate the linked worktree index.");
    expect(isAbsolute(indexPathProbe.output.trim())).toBe(true);
    await expect(access(scratchCommands[0]!.environment.GIT_INDEX_FILE!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stagedPaths(recoverFixture.linkedRoot)).resolves.toEqual([]);
    await expect(readFile(join(recoverFixture.linkedRoot, "docs", "a.md"), "utf8")).resolves.toBe("A\n");
    await expect(readFile(join(recoverFixture.linkedRoot, "docs", "b.md"), "utf8")).resolves.toBe("B\n");
    await expect(headSha(recoverFixture.root)).resolves.toBe(recoverFixture.head);
    await expect(headSha(recoverFixture.linkedRoot)).resolves.toBe(recoverFixture.head);
  });

  test("recover rejects unstaging a nested staged addition before a directory restore", async () => {
    const fixture = await createStagedAdditionNestedDirectoryFixture();

    const parentIndexBefore = await stagedPaths(fixture.root);
    await expect(createService(fixture.root).recover({
      unstage_paths: ["docs/nested/added.txt"],
      restore_paths: ["docs"],
      expected_head_sha: fixture.parentHead
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(parentIndexBefore);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(fixture.addedFile, "utf8")).resolves.toBe("staged addition\n");
    await expect(headSha(fixture.root)).resolves.toBe(fixture.parentHead);
    await expect(headSha(fixture.nestedRoot)).resolves.toBe(fixture.nestedHead);
  });

  test("actual recover handles staged, unstaged, and cleanup paths in one call", async () => {
    const fixture = await createRecoverFixture({ changedPath: "docs/a.md", cleanupArtifact: true });
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, "docs", "b.md"), "B changed\n");
    await git(fixture.root, ["add", "--", "docs/b.md"]);

    const result = await service.recover({
      unstage_paths: ["docs/b.md"],
      restore_paths: ["docs/a.md", "docs/b.md"],
      cleanup_paths: [".chatgpt/tool-tests/recover.txt"],
      expected_head_sha: fixture.head
    });

    expect(result.unstaged_paths).toEqual(["docs/b.md"]);
    expect(result.restored_paths).toEqual(["docs/a.md", "docs/b.md"]);
    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests/recover.txt", type: "file" }]);
    expect(result.clean_after).toBe(true);
    expect(result.remaining_changes).toBe(0);
    await expect(stagedPaths(fixture.root)).resolves.toEqual([]);
    await expect(worktreePaths(fixture.root)).resolves.toEqual([]);
  });

  test("recover rejects duplicate paths across mutating phases before changing anything", async () => {
    const fixture = await createRecoverFixture({ changedPath: "docs/a.md", cleanupArtifact: true });
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, "docs", "b.md"), "B changed\n");
    await git(fixture.root, ["add", "--", "docs/b.md"]);

    await expect(service.recover({
      unstage_paths: ["docs/b.md"],
      restore_paths: ["docs/a.md"],
      cleanup_paths: [".chatgpt/tool-tests/recover.txt"],
      discard_paths: [".chatgpt/tool-tests/recover.txt"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({
      code: "GIT_OPERATION_UNSAFE_PATHSPEC",
      diagnostics: { failed_path: ".chatgpt/tool-tests/recover.txt" }
    });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(["docs/b.md"]);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(join(fixture.root, ".chatgpt", "tool-tests", "recover.txt"), "utf8")).resolves.toBe("temporary\n");
  });

  test("recover rejects stale expected_head_sha", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);

    await expect(service.recover({
      restore_paths: ["docs/a.md"],
      expected_head_sha: "0".repeat(40)
    })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
  });

  test("recover rejects unsafe restore and unstage paths", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);

    for (const path of [".", "*", "-A", "--all", ".git/config", ".env"]) {
      const expectedCode = path === ".env" ? "SECRET_CANDIDATE_BLOCKED" : "GIT_OPERATION_UNSAFE_PATHSPEC";
      await expect(service.recover({ restore_paths: [path], expected_head_sha: fixture.head })).rejects.toMatchObject({
        code: expectedCode
      });
      await expect(service.recover({ unstage_paths: [path], expected_head_sha: fixture.head })).rejects.toMatchObject({
        code: expectedCode
      });
    }
    await expect(service.recover({ restore_paths: [join(fixture.root, "docs", "a.md")], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
    await expect(service.recover({ restore_paths: ["../outside.md"], expected_head_sha: fixture.head })).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
  });

  test("recover rejects cleanup path not allowed by cleanup policy", async () => {
    const fixture = await createRecoverFixture({ changedPath: undefined });
    const service = createService(fixture.root);

    await expect(service.recover({
      cleanup_paths: ["docs/a.md"],
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "CLEANUP_NOT_ALLOWED_GLOB" });
  });

  test("dry_run recover does not mutate index worktree or filesystem", async () => {
    const fixture = await createRecoverFixture({ changedPath: "docs/a.md", cleanupArtifact: true });
    const service = createService(fixture.root);
    await writeFile(join(fixture.root, "docs", "b.md"), "B changed\n");
    await git(fixture.root, ["add", "--", "docs/b.md"]);

    await service.recover({
      unstage_paths: ["docs/b.md"],
      restore_paths: ["docs/a.md"],
      cleanup_paths: [".chatgpt/tool-tests/recover.txt"],
      expected_head_sha: fixture.head,
      dry_run: true
    });

    await expect(stagedPaths(fixture.root)).resolves.toEqual(["docs/b.md"]);
    await expect(readFile(join(fixture.root, "docs", "a.md"), "utf8")).resolves.toBe("A changed\n");
    await expect(readFile(join(fixture.root, ".chatgpt", "tool-tests", "recover.txt"), "utf8")).resolves.toBe("temporary\n");
  });

  test("recover requires at least one explicit recovery path", async () => {
    const fixture = await createRecoverFixture();
    const service = createService(fixture.root);

    await expect(service.recover({
      expected_head_sha: fixture.head
    })).rejects.toMatchObject({ code: "GIT_OPERATION_PATHS_REQUIRED" });
  });
});

function createService(root: string) {
  return new GitOperationsService(root, new OperationsPolicy({
    enabled: true,
    git_stage_enabled: true,
    git_commit_enabled: true,
    cleanup_enabled: true,
    cleanup_allowed_globs: [".chatgpt/tool-tests/**"],
    max_paths_per_operation: 50
  }));
}

function recordGitCommands(service: GitOperationsService): Array<{
  args: string[];
  environment: Record<string, string>;
  output: string;
}> {
  const instance = service as unknown as {
    git: (args: string[], environment?: Record<string, string>) => Promise<string>;
    gitPathBytes: (args: string[], environment?: Record<string, string>) => Promise<Buffer>;
  };
  const runGit = instance.git.bind(service);
  const runGitPathBytes = instance.gitPathBytes.bind(service);
  const commands: Array<{ args: string[]; environment: Record<string, string>; output: string }> = [];
  instance.git = async (args, environment = {}) => {
    const command = { args: [...args], environment: { ...environment }, output: "" };
    commands.push(command);
    command.output = await runGit(args, environment);
    return command.output;
  };
  instance.gitPathBytes = async (args, environment = {}) => {
    const command = { args: [...args], environment: { ...environment }, output: "" };
    commands.push(command);
    const output = await runGitPathBytes(args, environment);
    command.output = output.toString("utf8");
    return output;
  };
  return commands;
}

async function createLinkedWorktreeFixture(): Promise<{ root: string; linkedRoot: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-git-linked-worktree-"));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "a.md"), "A\n");
  await writeFile(join(root, "docs", "b.md"), "B\n");
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "--", "docs/a.md", "docs/b.md"]);
  await git(root, ["commit", "-m", "initial"]);
  const linkedRoot = join(root, "..", `${basename(root)}-linked`);
  await git(root, ["worktree", "add", "--detach", linkedRoot, "HEAD"]);
  await writeFile(join(linkedRoot, "docs", "a.md"), "A changed\n");
  await writeFile(join(linkedRoot, "docs", "b.md"), "B staged\n");
  await git(linkedRoot, ["add", "--", "docs/b.md"]);
  return { root, linkedRoot, head: await headSha(root) };
}

async function createSha256GitFixture(): Promise<{ root: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-git-ops-sha256-"));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "a.md"), "A\n");
  await git(root, ["init", "--object-format=sha256"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "--", "docs/a.md"]);
  await git(root, ["commit", "-m", "initial"]);
  const head = await headSha(root);
  await writeFile(join(root, "docs", "a.md"), "A changed\n");
  return { root, head };
}

async function createGitFixture(): Promise<{ root: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-git-ops-"));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "a.md"), "A\n");
  await writeFile(join(root, "docs", "b.md"), "B\n");
  await writeFile(join(root, ".env"), "TOKEN=value\n");
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "--", "docs/a.md", "docs/b.md"]);
  await git(root, ["commit", "-m", "initial"]);
  const head = await headSha(root);
  await writeFile(join(root, "docs", "a.md"), "A changed\n");
  await writeFile(join(root, "docs", "b.md"), "B changed\n");
  return { root, head };
}

async function createNestedTrackedFileFixture(): Promise<{
  root: string;
  nestedRoot: string;
  parentHead: string;
  nestedHead: string;
}> {
  const fixture = await createGitFixture();
  const nestedRoot = join(fixture.root, "docs", "nested");
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "parent content\n");
  await git(fixture.root, ["add", "--", "docs/nested/owned.txt"]);
  await git(fixture.root, ["commit", "-m", "track nested path in parent"]);
  const parentHead = await headSha(fixture.root);

  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const nestedHead = await headSha(nestedRoot);
  await writeFile(nestedFile, "nested content changed\n");

  return { root: fixture.root, nestedRoot, parentHead, nestedHead };
}

/** Places a nested repository below an untracked ordinary directory. */
async function createUntrackedIntermediateNestedRepoFixture(): Promise<{
  root: string;
  head: string;
  nestedRoot: string;
  nestedFile: string;
}> {
  const fixture = await createGitFixture();
  const nestedRoot = join(fixture.root, "docs", "untracked", "nested");
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "nested repository content\n");
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  return { root: fixture.root, head: fixture.head, nestedRoot, nestedFile };
}

async function createIgnoredNestedRepositoryFixture(): Promise<{
  root: string;
  head: string;
  nestedRoot: string;
  nestedFile: string;
  eligiblePath: string;
}> {
  const fixture = await createGitFixture();
  await writeFile(join(fixture.root, ".gitignore"), "docs/ignored/\n");
  await git(fixture.root, ["add", "--", ".gitignore"]);
  await git(fixture.root, ["commit", "-m", "ignore nested fixture directory"]);
  const head = await headSha(fixture.root);
  const eligiblePath = "docs/eligible.md";
  const nestedRoot = join(fixture.root, "docs", "ignored", "nested");
  const nestedFile = join(nestedRoot, "owned.txt");
  await writeFile(join(fixture.root, eligiblePath), "eligible content\n");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "nested repository content\n");
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  return { root: fixture.root, head, nestedRoot, nestedFile, eligiblePath };
}

async function createGitFixtureWithoutLocalIdentity(): Promise<{ root: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-git-ops-no-identity-"));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "a.md"), "A\n");
  await git(root, ["init"]);
  await git(root, ["add", "--", "docs/a.md"]);
  await git(root, ["-c", "user.name=Initial User", "-c", "user.email=initial@example.com", "commit", "-m", "initial"]);
  const head = await headSha(root);
  await writeFile(join(root, "docs", "a.md"), "A changed\n");
  return { root, head };
}

async function createRestoreFootprintFixture(options: { nestedName?: string; ordinaryAlias?: boolean } = {}): Promise<{
  root: string;
  head: string;
  nestedRoot: string;
  nestedFile: string;
  nestedHead: string;
  restorePath: string;
  discardPath: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined, cleanupArtifact: true });
  const restorePath = "restore-target";
  await writeFile(join(fixture.root, restorePath), "parent indexed file\n");
  await git(fixture.root, ["add", "--", restorePath]);
  await git(fixture.root, ["commit", "-m", "track restore target"]);
  const head = await headSha(fixture.root);

  await writeFile(join(fixture.root, "docs", "a.md"), "A changed\n");
  await git(fixture.root, ["add", "--", "docs/a.md"]);
  const discardPath = "docs/discard.md";
  await writeFile(join(fixture.root, discardPath), "eligible discard target\n");

  await rm(join(fixture.root, restorePath));
  const nestedName = options.nestedName ?? "nested";
  const nestedRoot = join(fixture.root, restorePath, nestedName);
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "nested baseline\n");
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const nestedHead = await headSha(nestedRoot);
  await writeFile(nestedFile, "nested working change\n");

  if (options.ordinaryAlias) {
    const ordinaryAlias = join(fixture.root, restorePath, "nested");
    await mkdir(ordinaryAlias, { recursive: true });
    await writeFile(join(ordinaryAlias, "ordinary.txt"), "ordinary sibling\n");
  }

  return { root: fixture.root, head, nestedRoot, nestedFile, nestedHead, restorePath, discardPath };
}

async function createBackslashIndexedNestedPathFixture(): Promise<{
  root: string;
  head: string;
  nestedRoot: string;
  nestedFile: string;
  nestedHead: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined });
  const component = "nested\\repo";
  const nestedRoot = join(fixture.root, "docs", component);
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "parent indexed version\n");
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const nestedHead = await headSha(nestedRoot);

  const gitPath = "docs/" + component + "/owned.txt";
  const blob = (await git(fixture.root, ["hash-object", "-w", "--", gitPath])).trim();
  await git(fixture.root, ["update-index", "--add", "--cacheinfo", "100644," + blob + "," + gitPath]);
  await writeFile(nestedFile, "nested working change\n");

  return { root: fixture.root, head: fixture.head, nestedRoot, nestedFile, nestedHead };
}

async function createBackslashUntrackedNestedRepoFixture(): Promise<{
  root: string;
  head: string;
  nestedRoot: string;
  nestedFile: string;
  nestedHead: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined });
  const nestedRoot = join(fixture.root, "docs", "nested\\repo");
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "nested working change\n");
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const nestedHead = await headSha(nestedRoot);
  return { root: fixture.root, head: fixture.head, nestedRoot, nestedFile, nestedHead };
}

async function createRecoverFixture(options: { changedPath?: "docs/a.md" | undefined; cleanupArtifact?: boolean } = { changedPath: "docs/a.md" }): Promise<{ root: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-git-recover-"));
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "tool-tests"), { recursive: true });
  await writeFile(join(root, "docs", "a.md"), "A\n");
  await writeFile(join(root, "docs", "b.md"), "B\n");
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "--", "docs/a.md", "docs/b.md"]);
  await git(root, ["commit", "-m", "initial"]);
  const head = await headSha(root);
  if (options.changedPath) {
    await writeFile(join(root, options.changedPath), options.changedPath === "docs/a.md" ? "A changed\n" : "B changed\n");
  }
  if (options.cleanupArtifact) {
    await writeFile(join(root, ".chatgpt", "tool-tests", "recover.txt"), "temporary\n");
  }
  return { root, head };
}

async function createParentTrackedNestedFixture(): Promise<{
  root: string;
  parentHead: string;
  nestedRoot: string;
  nestedFile: string;
  nestedHead: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined });
  const nestedRoot = join(fixture.root, "nested");
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "parent baseline\n");
  await git(fixture.root, ["add", "--", "nested/owned.txt"]);
  await git(fixture.root, ["commit", "-m", "parent tracks nested path"]);
  const parentHead = await headSha(fixture.root);

  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  await moveGitMarkerOutsideRoot(fixture.root, nestedRoot, "parent-nested-metadata");
  const nestedHead = await headSha(nestedRoot);
  await writeFile(join(fixture.root, "docs", "a.md"), "A changed\n");
  await writeFile(nestedFile, "nested working change\n");

  return { ...fixture, parentHead, nestedRoot, nestedFile, nestedHead };
}

async function createParentTrackedNestedChatgptFixture(): Promise<{
  root: string;
  parentHead: string;
  nestedRoot: string;
  nestedFile: string;
  nestedPath: string;
  nestedHead: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined });
  const fileName = "owned.txt";
  const nestedPath = `.chatgpt/tool-tests/nested-repo/${fileName}`;
  const nestedRoot = join(fixture.root, ".chatgpt", "tool-tests", "nested-repo");
  const nestedFile = join(nestedRoot, fileName);
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "parent baseline\n");
  await git(fixture.root, ["add", "-f", "--", nestedPath]);
  await git(fixture.root, ["commit", "-m", "parent tracks chatgpt nested path"]);
  const parentHead = await headSha(fixture.root);

  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", fileName]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const nestedHead = await headSha(nestedRoot);

  await writeFile(nestedFile, "nested content changed\n");
  await git(fixture.root, ["add", "-f", "--", nestedPath]);
  return { root: fixture.root, parentHead, nestedRoot, nestedFile, nestedPath, nestedHead };
}

async function createStagedNestedChatgptRenameFixture(): Promise<{
  root: string;
  parentHead: string;
  nestedRoot: string;
  nestedFile: string;
  nestedPath: string;
  nestedHead: string;
  destinationPath: string;
  renameAwarePaths: string[];
  allStagedPaths: string[];
}> {
  const fixture = await createParentTrackedNestedChatgptFixture();
  const destinationPath = "docs/renamed-owned.txt";

  await git(fixture.root, ["restore", "--staged", "--worktree", "--", fixture.nestedPath]);
  await writeFile(join(fixture.root, "docs/a.md"), "A changed\n");
  await rename(fixture.nestedFile, join(fixture.root, destinationPath));
  await git(fixture.root, ["add", "-f", "-A", "--", fixture.nestedPath, destinationPath, "docs/a.md"]);

  const renameAwarePaths = (await git(fixture.root, ["diff", "--cached", "--name-only"]))
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
  const allStagedPaths = (await git(fixture.root, ["diff", "--cached", "--name-only", "--no-renames"]))
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();

  return { ...fixture, destinationPath, renameAwarePaths, allStagedPaths };
}

async function createHeadSecretEnvTemplateFixture(): Promise<{
  root: string;
  head: string;
  path: string;
  safeContent: string;
}> {
  const fixture = await createGitFixture();
  const path = ".env.example";
  const secretContent = "OPENAI_API_KEY=sk-realSecretValue123\n";
  const safeContent = "OPENAI_API_KEY=replace-me\n";

  await writeFile(join(fixture.root, path), secretContent);
  await git(fixture.root, ["add", "--", path]);
  await git(fixture.root, ["commit", "-m", "add HEAD env template fixture"]);
  const head = await headSha(fixture.root);
  await writeFile(join(fixture.root, path), safeContent);
  await git(fixture.root, ["add", "--", path]);

  return { root: fixture.root, head, path, safeContent };
}

async function createStagedEnvTemplateRenameFixture(options: {
  sourceContent?: string;
  stagedContent?: string;
  worktreeContent?: string;
} = {}): Promise<{
  root: string;
  head: string;
  sourcePath: string;
  destinationPath: string;
  sourceContent: string;
  stagedContent: string;
  worktreeContent: string;
  renameAwarePaths: string[];
}> {
  const fixture = await createGitFixture();
  const sourcePath = ".env.example";
  const destinationPath = "docs/renamed-template.txt";
  const sourceContent = options.sourceContent ?? "OPENAI_API_KEY=sk-realSecretValue123\n";
  const stagedContent = options.stagedContent ?? sourceContent;
  const worktreeContent = options.worktreeContent ?? "OPENAI_API_KEY=replace-me\n";

  await writeFile(join(fixture.root, sourcePath), sourceContent);
  await git(fixture.root, ["add", "--", sourcePath]);
  await git(fixture.root, ["commit", "-m", "add env template fixture"]);
  const head = await headSha(fixture.root);
  await rename(join(fixture.root, sourcePath), join(fixture.root, destinationPath));
  if (stagedContent !== sourceContent) {
    await writeFile(join(fixture.root, destinationPath), stagedContent);
  }
  await git(fixture.root, ["add", "-A", "--", sourcePath, destinationPath]);
  await writeFile(join(fixture.root, destinationPath), worktreeContent);

  const renameAwarePaths = (await git(fixture.root, ["diff", "--cached", "--name-only"]))
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
  return { root: fixture.root, head, sourcePath, destinationPath, sourceContent, stagedContent, worktreeContent, renameAwarePaths };
}

async function createNestedEnvTemplateSymlinkFixture(): Promise<{
  root: string;
  parentHead: string;
  nestedRoot: string;
  nestedFile: string;
  nestedHead: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined });
  const nestedRoot = join(fixture.root, ".chatgpt", "tool-tests", "nested-repo");
  const nestedFile = join(nestedRoot, "secret.txt");
  const content = "OPENAI_API_KEY=sk-realSecretValue123\n";
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, content);
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "secret.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const nestedHead = await headSha(nestedRoot);

  await symlink(nestedFile, join(fixture.root, ".env.example"));
  await git(fixture.root, ["add", "--", ".env.example"]);
  return { root: fixture.root, parentHead: fixture.head, nestedRoot, nestedFile, nestedHead };
}

async function createParentTrackedNestedDirectoryFixture(options: { cleanupArtifact?: boolean } = {}): Promise<{
  root: string;
  parentHead: string;
  nestedRoot: string;
  nestedFile: string;
  nestedHead: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined, cleanupArtifact: options.cleanupArtifact });
  const nestedRoot = join(fixture.root, "docs", "nested");
  const nestedFile = join(nestedRoot, "owned.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(nestedFile, "parent baseline\n");
  await git(fixture.root, ["add", "--", "docs/nested/owned.txt"]);
  await git(fixture.root, ["commit", "-m", "parent tracks nested path"]);
  const parentHead = await headSha(fixture.root);

  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  await moveGitMarkerOutsideRoot(fixture.root, nestedRoot, "parent-nested-directory-metadata");
  const nestedHead = await headSha(nestedRoot);
  await writeFile(join(fixture.root, "docs", "a.md"), "A changed\n");
  await writeFile(nestedFile, "nested working change\n");

  return { ...fixture, parentHead, nestedRoot, nestedFile, nestedHead };
}

async function createStagedAdditionNestedDirectoryFixture(): Promise<{
  root: string;
  parentHead: string;
  nestedRoot: string;
  nestedHead: string;
  addedFile: string;
}> {
  const fixture = await createRecoverFixture({ changedPath: undefined });
  const nestedRoot = join(fixture.root, "docs", "nested");
  const addedFile = join(nestedRoot, "added.txt");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(addedFile, "staged addition\n");
  await git(fixture.root, ["add", "--", "docs/nested/added.txt"]);
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await writeFile(join(nestedRoot, "owned.txt"), "nested content\n");
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  await moveGitMarkerOutsideRoot(fixture.root, nestedRoot, "staged-addition-nested-metadata");
  const parentHead = await headSha(fixture.root);
  const nestedHead = await headSha(nestedRoot);
  await writeFile(join(fixture.root, "docs", "a.md"), "A changed\n");
  return { ...fixture, parentHead, nestedRoot, nestedHead, addedFile };
}

async function moveGitMarkerOutsideRoot(parentRoot: string, nestedRoot: string, metadataName: string): Promise<void> {
  const metadataPath = join(parentRoot, "..", `${metadataName}-${basename(parentRoot)}`);
  await rename(join(nestedRoot, ".git"), metadataPath);
  await symlink(metadataPath, join(nestedRoot, ".git"), "dir");
}

async function stagedPaths(root: string): Promise<string[]> {
  const output = await git(root, ["diff", "--name-only", "--cached"]);
  return output.split("\n").filter(Boolean).sort();
}

async function worktreePaths(root: string): Promise<string[]> {
  const output = await git(root, ["diff", "--name-only"]);
  return output.split("\n").filter(Boolean).sort();
}

async function headSha(root: string): Promise<string> {
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "" }
  });
  return result.stdout;
}
