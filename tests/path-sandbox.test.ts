import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { createTempDir } from "./fixtures/temp-dir.js";

describe("PathSandbox", () => {
  test("rejects absolute model-supplied paths", async () => {
    const root = await createTempDir("repo-reader-");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("/etc/passwd")).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
  });

  test("rejects path traversal", async () => {
    const root = await createTempDir("repo-reader-");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("../outside.txt")).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
  });

  test("rejects symlink escapes", async () => {
    const root = await createTempDir("repo-reader-");
    const outside = await createTempDir("repo-reader-outside-");
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(root, "linked-secret.txt"));

    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("linked-secret.txt")).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test("detects nested repositories without treating them as normal files", async () => {
    const root = await createTempDir("repo-reader-");
    await mkdir(join(root, "vendor", "lib", ".git"), { recursive: true });

    const sandbox = new PathSandbox(root);
    const result = await sandbox.classifyBoundary("vendor/lib");

    expect(result).toEqual({ kind: "nested_repo", path: "vendor/lib" });
  });

  test("keeps a cached exact boundary as a tree marker and denies its descendants", async () => {
    const root = await createTempDir("repo-reader-");
    const nestedRoot = join(root, "vendor", "lib");
    await mkdir(join(nestedRoot, ".git"), { recursive: true });
    await writeFile(join(nestedRoot, "private.txt"), "nested content");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolveForTree("vendor/lib")).resolves.toEqual({
      kind: "boundary",
      boundary: { kind: "nested_repo", path: "vendor/lib" }
    });
    await expect(sandbox.resolve("vendor/lib/private.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("rejects existing files beneath a nested repository", async () => {
    const root = await createTempDir("repo-reader-");
    await mkdir(join(root, "vendor", "lib", ".git"), { recursive: true });
    await writeFile(join(root, "vendor", "lib", "private.txt"), "nested content");

    await expect(new PathSandbox(root).resolve("vendor/lib/private.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("rejects direct access to a nested repository root", async () => {
    const root = await createTempDir("repo-reader-");
    const nestedRoot = join(root, "vendor", "lib");
    await mkdir(join(nestedRoot, ".git"), { recursive: true });

    await expect(new PathSandbox(root).resolve("vendor/lib")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("rejects missing destinations below every existing nested repository ancestor", async () => {
    const root = await createTempDir("repo-reader-");
    await mkdir(join(root, "vendor", "lib", ".git"), { recursive: true });

    await expect(new PathSandbox(root).resolve("vendor/lib/new/deeper/file.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("rejects canonical aliases that resolve beneath a nested repository", async () => {
    const root = await createTempDir("repo-reader-");
    const nested = join(root, "vendor", "lib");
    await mkdir(join(nested, ".git"), { recursive: true });
    await writeFile(join(nested, "private.txt"), "nested content");
    await symlink(nested, join(root, "nested-alias"), "dir");

    await expect(new PathSandbox(root).resolve("nested-alias/private.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test.skipIf(process.platform === "win32")("preserves literal backslash components in canonical paths", async () => {
    const root = await createTempDir("repo-reader-");
    const nested = join(root, "nested\\repo");
    const normalizedAlias = join(root, "nested", "repo");
    await mkdir(join(nested, ".git"), { recursive: true });
    await writeFile(join(nested, "private.txt"), "nested content");
    await mkdir(normalizedAlias, { recursive: true });
    await writeFile(join(normalizedAlias, "private.txt"), "ordinary content");
    await symlink(nested, join(root, "nested-alias"), "dir");

    await expect(new PathSandbox(root).resolve("nested-alias/private.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("keeps a cached descendant alias blocked during tree resolution", async () => {
    const root = await createTempDir("repo-reader-");
    const nested = join(root, "vendor", "lib");
    await mkdir(join(nested, ".git"), { recursive: true });
    await mkdir(join(nested, "src"));
    await writeFile(join(nested, "src", "private.ts"), "nested content");
    await symlink(join(nested, "src"), join(root, "nested-source"), "dir");

    const sandbox = new PathSandbox(root);
    await expect(sandbox.resolve("nested-source/private.ts")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
    await expect(sandbox.resolveForTree("nested-source")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
    await expect(sandbox.resolveForTree("nested-source/private.ts")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("rejects a dangling symlink before authorizing a missing suffix", async () => {
    const root = await createTempDir("repo-reader-");
    const outside = await createTempDir("repo-reader-outside-");
    const existingParent = join(root, "existing");
    await mkdir(existingParent);
    await symlink(join(outside, "missing-target"), join(existingParent, "dangling"), "dir");
    await symlink(join(root, "missing-target"), join(existingParent, "in-root-dangling"), "dir");

    const sandbox = new PathSandbox(root);
    await expect(sandbox.assertPathAllowed("existing/dangling/child.txt")).rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
    await expect(sandbox.assertPathAllowed("existing/in-root-dangling/child.txt")).rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
  });

  test("rejects lexical paths that pass through a nested root before a symlink", async () => {
    const root = await createTempDir("repo-reader-");
    const nested = join(root, "vendor", "lib");
    const ordinary = join(root, "ordinary");
    await mkdir(join(nested, ".git"), { recursive: true });
    await mkdir(ordinary, { recursive: true });
    await writeFile(join(ordinary, "private.txt"), "ordinary content");
    await symlink(ordinary, join(nested, "alias"), "dir");

    await expect(new PathSandbox(root).resolve("vendor/lib/alias/private.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("recognizes gitfile markers and denies access below them", async () => {
    const root = await createTempDir("repo-reader-");
    const nested = join(root, "vendor", "submodule");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, ".git"), "gitdir: ../.git/modules/submodule\n");
    await writeFile(join(nested, "README.md"), "nested content");

    const sandbox = new PathSandbox(root);
    await expect(sandbox.classifyBoundary("vendor/submodule")).resolves.toEqual({
      kind: "submodule",
      path: "vendor/submodule"
    });
    await expect(sandbox.resolve("vendor/submodule/README.md")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test.skipIf(process.platform === "win32")("treats a symlinked .git directory as a nested repository marker", async () => {
    const root = await createTempDir("repo-reader-");
    const externalMetadata = join(await createTempDir("repo-reader-metadata-"), "gitdir");
    const nested = join(root, "vendor", "linked-repo");
    await mkdir(externalMetadata, { recursive: true });
    await mkdir(nested, { recursive: true });
    await symlink(externalMetadata, join(nested, ".git"), "dir");
    await writeFile(join(nested, "private.txt"), "nested content");

    const sandbox = new PathSandbox(root);
    await expect(sandbox.classifyBoundary("vendor/linked-repo")).resolves.toEqual({
      kind: "nested_repo",
      path: "vendor/linked-repo"
    });
    await expect(sandbox.resolve("vendor/linked-repo/private.txt")).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
    await expect(sandbox.resolveForTree("vendor/linked-repo")).resolves.toEqual({
      kind: "boundary",
      boundary: { kind: "nested_repo", path: "vendor/linked-repo" }
    });
    await expect(new PathSandbox(nested).resolve("private.txt")).resolves.toMatchObject({
      repoPath: "private.txt"
    });
  });

  test.skipIf(process.platform === "win32")("fails closed on an unresolved symlinked .git marker without following it", async () => {
    const root = await createTempDir("repo-reader-");
    const outside = await createTempDir("repo-reader-outside-");
    const loop = join(outside, "metadata-loop");
    const nested = join(root, "vendor", "ambiguous-repo");
    await mkdir(nested, { recursive: true });
    await symlink(loop, loop, "dir");
    await symlink(loop, join(nested, ".git"), "dir");

    await expect(new PathSandbox(root).classifyBoundary("vendor/ambiguous-repo")).resolves.toEqual({
      kind: "nested_repo",
      path: "vendor/ambiguous-repo"
    });
  });

  test("checks containment before classifying repository markers", async () => {
    const root = await createTempDir("repo-reader-");
    const outside = await createTempDir("repo-reader-outside-");
    await mkdir(join(outside, "nested", ".git"), { recursive: true });
    await symlink(outside, join(root, "external"), "dir");

    await expect(new PathSandbox(root).classifyBoundary("external/nested")).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test("does not probe repository markers for ordinary files", async () => {
    const root = await createTempDir("repo-reader-");
    await writeFile(join(root, "ordinary.txt"), "ordinary content");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("ordinary.txt")).resolves.toMatchObject({
      repoPath: "ordinary.txt",
      stat: { size: 16 }
    });
    await expect(sandbox.classifyBoundary("ordinary.txt")).resolves.toEqual({
      kind: "normal",
      path: "ordinary.txt"
    });
  });

  test("does not authorize destinations beneath a non-directory ancestor", async () => {
    const root = await createTempDir("repo-reader-");
    await writeFile(join(root, "ordinary.txt"), "ordinary content");

    await expect(new PathSandbox(root).assertPathAllowed("ordinary.txt/new/deeper/file.txt")).rejects.toMatchObject({
      code: "UNSUPPORTED_FILE_TYPE"
    });
  });

  test("preserves filesystem not-found errors when resolving missing paths", async () => {
    const root = await createTempDir("repo-reader-");

    await expect(new PathSandbox(root).resolve("missing.txt")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.skipIf(process.platform !== "linux")("rejects a registered root whose canonical name contains invalid UTF-8", async () => {
    const root = await createTempDir("repo-reader-");
    const invalidRoot = Buffer.concat([Buffer.from(join(root, "root-")), Buffer.from([0xff])]);
    const replacementAlias = join(root, "root-\uFFFD");
    await mkdir(invalidRoot);
    await mkdir(replacementAlias);
    await symlink(invalidRoot, join(root, "root-link"), "dir");

    await expect(new PathSandbox(join(root, "root-link")).resolve("."))
      .rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });
  });

  test.skipIf(process.platform !== "linux")("rejects a canonical target whose name decodes to another path", async () => {
    const root = await createTempDir("repo-reader-");
    const invalidNestedRoot = Buffer.concat([Buffer.from(join(root, "nested-")), Buffer.from([0xff])]);
    const replacementAlias = join(root, "nested-\uFFFD");
    await mkdir(Buffer.concat([invalidNestedRoot, Buffer.from("/.git")]), { recursive: true });
    await writeFile(Buffer.concat([invalidNestedRoot, Buffer.from("/owned.txt")]), "nested repository file\n");
    await mkdir(replacementAlias);
    await writeFile(join(replacementAlias, "owned.txt"), "ordinary alias file\n");
    await symlink(invalidNestedRoot, join(root, "nested-link"), "dir");

    await expect(new PathSandbox(root).resolve("nested-link/owned.txt"))
      .rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });
  });

  test.each(["valid-\uFFFD.txt", "\uFEFFvalid.txt"])("accepts the valid UTF-8 filename %s", async (filename) => {
    const root = await createTempDir("repo-reader-");
    await writeFile(join(root, filename), "ordinary content\n");

    await expect(new PathSandbox(root).resolve(filename)).resolves.toMatchObject({ repoPath: filename });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("propagates unexpected repository marker probe errors", async () => {
    const root = await createTempDir("repo-reader-");
    const locked = join(root, "locked");
    await mkdir(locked);
    await chmod(locked, 0);

    try {
      await expect(new PathSandbox(root).classifyBoundary("locked")).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(locked, 0o700);
    }
  });
});
