import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { CleanupService } from "../src/services/cleanup-service.js";
import { OperationsPolicy, type OperationsPolicyConfig } from "../src/services/operations-policy.js";

const execFileAsync = promisify(execFile);

describe("CleanupService", () => {
  test("dry_run cleanup reports allowed file and does not delete it", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/tool-tests/result.txt"],
      dry_run: true
    });

    expect(result).toEqual({
      ok: true,
      dry_run: true,
      deleted: [{ path: ".chatgpt/tool-tests/result.txt", type: "file" }],
      skipped: [],
      warnings: []
    });
    await expect(readFile(join(fixture.root, ".chatgpt", "tool-tests", "result.txt"), "utf8")).resolves.toBe("temporary\n");
  });

  test("cleanup deletes allowed .chatgpt/tool-tests file", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/tool-tests/result.txt"]
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests/result.txt", type: "file" }]);
    await expect(access(join(fixture.root, ".chatgpt", "tool-tests", "result.txt"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup skips a missing allowed target", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests/missing.txt"] })).resolves.toMatchObject({
      deleted: [],
      skipped: [{ path: ".chatgpt/tool-tests/missing.txt", reason: "NOT_FOUND" }]
    });
  });

  test("cleanup unlinks an in-root symlink without deleting its target", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);
    const target = join(fixture.root, ".chatgpt", "tool-tests", "result.txt");
    const link = join(fixture.root, ".chatgpt", "tool-tests", "result-link.txt");
    await symlink(target, link);

    const result = await service.cleanup({ paths: [".chatgpt/tool-tests/result-link.txt"] });

    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests/result-link.txt", type: "file" }]);
    await expect(access(link)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(target, "utf8")).resolves.toBe("temporary\n");
  });

  test.skipIf(process.platform === "win32")("cleanup unlinks a symlink to nested content without deleting the target", async () => {
    const fixture = await createNestedCleanupFixture();
    const service = createService(fixture.root);
    const linkPath = ".chatgpt/tool-tests/nested-content-link.txt";
    const link = join(fixture.root, linkPath);
    const target = join(fixture.root, ".chatgpt", "tool-tests", "nested-repo", "owned.txt");
    await symlink(target, link);

    await expect(service.cleanup({ paths: [linkPath] })).resolves.toMatchObject({
      deleted: [{ path: linkPath, type: "file" }]
    });

    await expect(access(link)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(target, "utf8")).resolves.toBe("owned by nested repository\n");
  });

  test.skipIf(process.platform === "win32")("cleanup removes a directory containing a symlink into a nested repository", async () => {
    const fixture = await createNestedCleanupFixture();
    const service = createService(fixture.root);
    const directory = join(fixture.root, ".chatgpt", "tool-tests", "bundle");
    const link = join(directory, "nested-content-link.txt");
    const target = join(fixture.root, ".chatgpt", "tool-tests", "nested-repo", "owned.txt");
    await mkdir(directory, { recursive: true });
    await symlink(target, link);

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests/bundle"] })).resolves.toMatchObject({
      deleted: [{ path: ".chatgpt/tool-tests/bundle", type: "directory" }]
    });

    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(target, "utf8")).resolves.toBe("owned by nested repository\n");
  });

  test("cleanup deletes allowed .chatgpt/tool-tests directory recursively", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/tool-tests"]
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests", type: "directory" }]);
    await expect(access(join(fixture.root, ".chatgpt", "tool-tests"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes allowed .chatgpt/backups file", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/backups/repo_write_file/old.bak"]
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/backups/repo_write_file/old.bak", type: "file" }]);
    await expect(access(join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes explicit untracked .chatgpt/audits artifact", async () => {
    const fixture = await createGitCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/audits/2026-06-02-write-handoff-runtime-smoke.md"]
    });

    expect(result.deleted).toEqual([
      { path: ".chatgpt/audits/2026-06-02-write-handoff-runtime-smoke.md", type: "file" }
    ]);
    await expect(access(join(fixture.root, ".chatgpt", "audits", "2026-06-02-write-handoff-runtime-smoke.md"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes explicit untracked Codex run artifact", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/codex-runs/2026-06-04T081500Z-fix-login-expiry/RESULT.md"]
    });

    expect(result.deleted).toEqual([
      { path: ".chatgpt/codex-runs/2026-06-04T081500Z-fix-login-expiry/RESULT.md", type: "file" }
    ]);
    await expect(access(join(
      fixture.root,
      ".chatgpt",
      "codex-runs",
      "2026-06-04T081500Z-fix-login-expiry",
      "RESULT.md"
    ))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup refuses tracked files even when they match cleanup globs", async () => {
    const fixture = await createGitCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({
      paths: [".chatgpt/audits/tracked.md"]
    })).rejects.toMatchObject({ code: "CLEANUP_TRACKED_PATH" });
    await expect(readFile(join(fixture.root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("cleanup rejects unsafe paths", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [".env"] })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    await expect(service.cleanup({ paths: [".git/config"] })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
    await expect(service.cleanup({ paths: ["../outside.txt"] })).rejects.toMatchObject({ code: "PATH_TRAVERSAL_REJECTED" });
    await expect(service.cleanup({ paths: [join(fixture.root, ".chatgpt", "tool-tests", "result.txt")] })).rejects.toMatchObject({ code: "ABSOLUTE_PATH_REJECTED" });
    await expect(service.cleanup({ paths: ["."] })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
    await expect(service.cleanup({ paths: ["*"] })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
  });

  test("cleanup rejects path outside cleanup_allowed_globs", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: ["docs/notes.md"] })).rejects.toMatchObject({
      code: "CLEANUP_NOT_ALLOWED_GLOB"
    });
  });

  test("cleanup rejects symlink escape", async () => {
    const fixture = await createCleanupFixture({ includeSymlink: true });
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests/outside-link.txt"] })).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test.skipIf(process.platform === "win32")("cleanup rejects a recursive target containing a symlink outside the root", async () => {
    const fixture = await createCleanupFixture({ includeSymlink: true });
    const service = createService(fixture.root);
    const siblingPath = join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak");
    const linkPath = join(fixture.root, ".chatgpt", "tool-tests", "outside-link.txt");
    const outsideTarget = join(fixture.outside, "outside.txt");

    await expect(service.cleanup({
      paths: [".chatgpt/tool-tests", ".chatgpt/backups/repo_write_file/old.bak"]
    })).rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });

    await expect(readFile(siblingPath, "utf8")).resolves.toBe("backup\n");
    await expect(access(linkPath)).resolves.toBeUndefined();
    await expect(readFile(outsideTarget, "utf8")).resolves.toBe("outside\n");
  });

  test.skipIf(process.platform === "win32")("cleanup rejects a symlinked nested repository during all-target preflight", async () => {
    const fixture = await createNestedCleanupFixture();
    const service = createService(fixture.root);
    const siblingPath = join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak");
    const nestedFile = join(fixture.root, ".chatgpt", "tool-tests", "nested-repo", "owned.txt");

    await expect(service.cleanup({
      paths: [".chatgpt/backups/repo_write_file/old.bak", ".chatgpt/tool-tests"]
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(readFile(siblingPath, "utf8")).resolves.toBe("backup\n");
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("owned by nested repository\n");

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests"], dry_run: true })).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
    await expect(readFile(siblingPath, "utf8")).resolves.toBe("backup\n");
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("owned by nested repository\n");
  });

  test.skipIf(process.platform === "win32").each([true, false])("cleanup rejects a recursively discovered path that contains a literal backslash (dry_run=%s)", async (dryRun) => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);
    const bundlePath = ".chatgpt/tool-tests/backslash-bundle";
    const bundle = join(fixture.root, ".chatgpt", "tool-tests", "backslash-bundle");
    const nestedRoot = join(bundle, "nested\\repo");
    const nestedFile = join(nestedRoot, "owned.txt");
    const siblingPath = join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak");
    await mkdir(bundle, { recursive: true });
    await writeFile(join(bundle, "eligible.txt"), "eligible bundle file\n");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "owned by nested repository\n");
    await git(nestedRoot, ["init"]);
    await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
    await git(nestedRoot, ["config", "user.name", "Nested User"]);
    await git(nestedRoot, ["add", "--", "owned.txt"]);
    await git(nestedRoot, ["commit", "-m", "nested initial"]);

    await expect(service.cleanup({
      paths: [bundlePath, ".chatgpt/backups/repo_write_file/old.bak"],
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(readFile(join(bundle, "eligible.txt"), "utf8")).resolves.toBe("eligible bundle file\n");
    await expect(access(join(nestedRoot, ".git"))).resolves.toBeUndefined();
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("owned by nested repository\n");
    await expect(readFile(siblingPath, "utf8")).resolves.toBe("backup\n");
  });

  test.each([true, false])("cleanup preserves a BOM-prefixed nested repository boundary (dry_run=%s)", async (dryRun) => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);
    const bundlePath = ".chatgpt/tool-tests/bom-bundle";
    const bundle = join(fixture.root, ".chatgpt", "tool-tests", "bom-bundle");
    const nestedRoot = join(bundle, "\uFEFFnested");
    const ordinaryAlias = join(bundle, "nested");
    const siblingPath = join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak");
    await mkdir(nestedRoot, { recursive: true });
    await mkdir(ordinaryAlias, { recursive: true });
    await writeFile(join(bundle, "eligible.txt"), "eligible bundle file\n");
    await writeFile(join(ordinaryAlias, "ordinary.txt"), "ordinary directory\n");
    await writeFile(join(nestedRoot, "owned.txt"), "owned by nested repository\n");
    await git(nestedRoot, ["init"]);
    await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
    await git(nestedRoot, ["config", "user.name", "Nested User"]);
    await git(nestedRoot, ["add", "--", "owned.txt"]);
    await git(nestedRoot, ["commit", "-m", "nested initial"]);

    await expect(service.cleanup({
      paths: [bundlePath, ".chatgpt/backups/repo_write_file/old.bak"],
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "NESTED_REPOSITORY_BOUNDARY_REJECTED" });

    await expect(access(join(nestedRoot, ".git"))).resolves.toBeUndefined();
    await expect(readFile(join(nestedRoot, "owned.txt"), "utf8")).resolves.toBe("owned by nested repository\n");
    await expect(readFile(join(ordinaryAlias, "ordinary.txt"), "utf8")).resolves.toBe("ordinary directory\n");
    await expect(readFile(join(bundle, "eligible.txt"), "utf8")).resolves.toBe("eligible bundle file\n");
    await expect(readFile(siblingPath, "utf8")).resolves.toBe("backup\n");
  });

  test.skipIf(process.platform !== "linux")("cleanup rejects a recursively discovered filename that cannot be decoded as UTF-8", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);
    const bundle = join(fixture.root, ".chatgpt", "tool-tests", "invalid-name-bundle");
    const invalidEntry = Buffer.concat([Buffer.from(bundle + "/"), Buffer.from([0xff])]);
    const siblingPath = join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak");
    await mkdir(bundle, { recursive: true });
    await writeFile(invalidEntry, "unrepresentable filename\n");

    await expect(service.cleanup({
      paths: [".chatgpt/tool-tests/invalid-name-bundle", ".chatgpt/backups/repo_write_file/old.bak"]
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(access(bundle)).resolves.toBeUndefined();
    await expect(readFile(invalidEntry, "utf8")).resolves.toBe("unrepresentable filename\n");
    await expect(readFile(siblingPath, "utf8")).resolves.toBe("backup\n");
  });

  test.skipIf(process.platform !== "linux").each([true, false])("cleanup rejects a lossy canonical alias before deleting any target (dry_run=%s)", async (dryRun) => {
    const fixture = await createCleanupFixture();
    const nestedRoot = Buffer.concat([
      Buffer.from(join(fixture.root, ".chatgpt", "tool-tests", "nested-")),
      Buffer.from([0xff])
    ]);
    const replacementAlias = join(fixture.root, ".chatgpt", "tool-tests", "nested-\uFFFD");
    const nestedFile = Buffer.concat([nestedRoot, Buffer.from("/owned.txt")]);
    const sibling = join(fixture.root, ".chatgpt", "tool-tests", "safe.txt");
    await mkdir(Buffer.concat([nestedRoot, Buffer.from("/.git")]), { recursive: true });
    await writeFile(nestedFile, "nested repository file\n");
    await mkdir(replacementAlias);
    await writeFile(join(replacementAlias, "owned.txt"), "ordinary alias file\n");
    await symlink(nestedRoot, join(fixture.root, ".chatgpt", "tool-tests", "nested-link"), "dir");
    await writeFile(sibling, "eligible sibling\n");

    await expect(createService(fixture.root).cleanup({
      paths: [".chatgpt/tool-tests/safe.txt", ".chatgpt/tool-tests/nested-link/owned.txt"],
      dry_run: dryRun
    })).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });

    await expect(readFile(nestedFile, "utf8")).resolves.toBe("nested repository file\n");
    await expect(readFile(sibling, "utf8")).resolves.toBe("eligible sibling\n");
  });

  test("cleanup refreshes boundary checks for each operation", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);
    const nestedPath = ".chatgpt/tool-tests/nested-repo-cache-check";
    const nestedRoot = join(fixture.root, nestedPath);
    const nestedFile = join(nestedRoot, "owned.txt");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "nested content\n");

    await service.cleanup({ paths: [nestedPath], dry_run: true });
    await git(nestedRoot, ["init"]);

    await expect(service.cleanup({ paths: [`${nestedPath}/owned.txt`] })).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
    await expect(readFile(nestedFile, "utf8")).resolves.toBe("nested content\n");
  });

  test("cleanup disabled by default", async () => {
    const fixture = await createCleanupFixture();
    const service = new CleanupService(fixture.root, new OperationsPolicy());

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests/result.txt"] })).rejects.toMatchObject({
      code: "OPERATIONS_DISABLED"
    });
  });

  test("cleanup requires operations.enabled and operations.cleanup_enabled", async () => {
    const fixture = await createCleanupFixture();
    const disabledOperations = createService(fixture.root, { enabled: false, cleanup_enabled: true });
    const disabledCleanup = createService(fixture.root, { enabled: true, cleanup_enabled: false });

    await expect(disabledOperations.cleanup({ paths: [".chatgpt/tool-tests/result.txt"] })).rejects.toMatchObject({
      code: "OPERATIONS_DISABLED"
    });
    await expect(disabledCleanup.cleanup({ paths: [".chatgpt/tool-tests/result.txt"] })).rejects.toMatchObject({
      code: "CLEANUP_DISABLED"
    });
  });

  test("cleanup rejects empty paths", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [] })).rejects.toMatchObject({
      code: "CLEANUP_PATHS_REQUIRED"
    });
  });
});

function createService(root: string, config: OperationsPolicyConfig = {}) {
  return new CleanupService(root, new OperationsPolicy({
    enabled: true,
    cleanup_enabled: true,
    cleanup_allowed_globs: [
      ".chatgpt/tool-tests/**",
      ".chatgpt/backups/**",
      ".chatgpt/audits/**",
      ".chatgpt/backlog/**",
      ".chatgpt/codex-runs/**",
      "coverage/**",
      "dist/**",
      "test-results/**"
    ],
    ...config
  }));
}

async function createCleanupFixture(options: { includeSymlink?: boolean } = {}): Promise<{ root: string; outside: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-cleanup-"));
  const outside = await mkdtemp(join(tmpdir(), "repo-reader-cleanup-outside-"));
  await mkdir(join(root, ".chatgpt", "tool-tests", "nested"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "backups", "repo_write_file"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "audits"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "backlog"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "codex-runs", "2026-06-04T081500Z-fix-login-expiry"), { recursive: true });
  await mkdir(join(root, ".git"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, ".chatgpt", "tool-tests", "result.txt"), "temporary\n");
  await writeFile(join(root, ".chatgpt", "tool-tests", "nested", "deep.txt"), "temporary\n");
  await writeFile(join(root, ".chatgpt", "backups", "repo_write_file", "old.bak"), "backup\n");
  await writeFile(join(root, ".chatgpt", "codex-runs", "2026-06-04T081500Z-fix-login-expiry", "RESULT.md"), "# CODEX_RESULT\n");
  await writeFile(join(root, ".git", "config"), "[core]\n");
  await writeFile(join(root, ".env"), "TOKEN=value\n");
  await writeFile(join(root, "docs", "notes.md"), "notes\n");
  await writeFile(join(outside, "outside.txt"), "outside\n");
  if (options.includeSymlink) {
    await symlink(join(outside, "outside.txt"), join(root, ".chatgpt", "tool-tests", "outside-link.txt"));
  }
  return { root, outside };
}

async function createGitCleanupFixture(): Promise<{ root: string }> {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-cleanup-git-"));
  await mkdir(join(root, ".chatgpt", "audits"), { recursive: true });
  await writeFile(join(root, ".chatgpt", "audits", "tracked.md"), "tracked\n");
  await writeFile(join(root, ".chatgpt", "audits", "2026-06-02-write-handoff-runtime-smoke.md"), "temporary\n");
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "--", ".chatgpt/audits/tracked.md"]);
  await git(root, ["commit", "-m", "initial"]);
  return { root };
}

async function createNestedCleanupFixture(): Promise<{ root: string }> {
  const fixture = await createCleanupFixture();
  const nestedRoot = join(fixture.root, ".chatgpt", "tool-tests", "nested-repo");
  await mkdir(nestedRoot, { recursive: true });
  await writeFile(join(nestedRoot, "owned.txt"), "owned by nested repository\n");
  await git(nestedRoot, ["init"]);
  await git(nestedRoot, ["config", "user.email", "nested@example.com"]);
  await git(nestedRoot, ["config", "user.name", "Nested User"]);
  await git(nestedRoot, ["add", "--", "owned.txt"]);
  await git(nestedRoot, ["commit", "-m", "nested initial"]);
  const metadataPath = join(fixture.outside, "nested-repository-metadata");
  await rename(join(nestedRoot, ".git"), metadataPath);
  await symlink(metadataPath, join(nestedRoot, ".git"), "dir");
  return { root: fixture.root };
}

async function git(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd, env: { PATH: process.env.PATH ?? "" } });
}
