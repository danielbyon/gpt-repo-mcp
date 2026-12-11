import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import { RepoReaderError } from "../src/runtime/errors.js";
import { GitService } from "../src/services/git-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import * as gitExec from "../src/services/git-exec.js";

const execFileAsync = promisify(execFile);
const DEFAULT_DIFF_BUDGET = 256_000;

describe("GitService", () => {
  test("parses porcelain status including rename paths", async () => {
    const root = await createGitFixture();
    await rename(join(root, "src", "app.ts"), join(root, "src", "main.ts"));
    await git(root, ["add", "-A"]);
    await writeFile(join(root, "src", "main.ts"), "export const app = 200;\n");
    await writeFile(join(root, "notes.md"), "# Notes\n");

    const result = await new GitService(root).status();

    expect(result.clean).toBe(false);
    expect(result.files).toEqual(
      expect.arrayContaining([
        { index: "R", worktree: "M", path: "src/main.ts", original_path: "src/app.ts" },
        { index: "?", worktree: "?", path: "notes.md" }
      ])
    );
    await expect(new GitService(root).reviewStatePaths()).resolves.toEqual(
      expect.arrayContaining(["src/app.ts", "src/main.ts", "notes.md"])
    );
    expect(result.counts.RM).toBe(1);
    expect(result.counts["??"]).toBe(1);
  });

  test("review fingerprints preserve Git paths that require display quoting", async () => {
    const root = await createGitFixture();
    const path = 'src/quoted"name.ts';
    await writeFile(join(root, path), "export const quoted = true;\n");

    const service = new GitService(root);

    await expect(service.reviewStatePaths()).resolves.toContain(path);
    await expect(service.worktreeFingerprint()).resolves.toMatch(/^[a-f0-9]{64}$/);
  });

  test("review fingerprints preserve valid BOM and replacement-character filename code points", async () => {
    const root = await createGitFixture();
    const paths = ["src/\uFEFFnotes.ts", "src/valid-\uFFFD.ts"];
    for (const path of paths) await writeFile(join(root, path), "valid Unicode filename\n");

    const service = new GitService(root);

    await expect(service.reviewStatePaths()).resolves.toEqual(expect.arrayContaining(paths));
    await expect(service.worktreeFingerprint()).resolves.toMatch(/^[a-f0-9]{64}$/);
  });

  test("removes Git's directory marker before validating an untracked nested repository path", async () => {
    const root = await createGitFixture();
    const nestedRoot = join(root, "nested-repo");
    await mkdir(nestedRoot);
    await git(nestedRoot, ["init"]);

    const service = new GitService(root);

    await expect(service.reviewStatePaths()).resolves.toContain("nested-repo");
    await expect(service.reviewStatePaths()).resolves.not.toContain("nested-repo/");
    await expect(service.worktreeFingerprint()).resolves.toBe("clean");
  });

  test("does not fingerprint untracked files beneath a nested repository marker", async () => {
    const root = await createGitFixture();
    const nestedRoot = join(root, "docs", "nested");
    const nestedFile = join(nestedRoot, "owned.md");
    await mkdir(join(nestedRoot, ".git"), { recursive: true });
    await writeFile(nestedFile, "nested-only content\n");
    await writeFile(join(root, "aaa-eligible.md"), "ordinary parent change\n");

    const service = new GitService(root);
    const status = await service.status();
    expect(status.files).toContainEqual(expect.objectContaining({ path: "docs/nested/owned.md", index: "?", worktree: "?" }));
    const pathState = vi.spyOn(GitService.prototype as unknown as {
      pathState(path: string): Promise<unknown>;
    }, "pathState");
    try {
      await expect(service.worktreeFingerprint()).resolves.toMatch(/^[a-f0-9]{64}$/);
      expect(pathState.mock.calls.map(([path]) => path)).toContain("aaa-eligible.md");
      expect(pathState.mock.calls.map(([path]) => path)).not.toContain("docs/nested/owned.md");
    } finally {
      pathState.mockRestore();
    }
  });

  test("uses one bounded NUL-delimited status query for a worktree fingerprint", async () => {
    const root = await createGitFixture();
    await writeFile(join(root, "q11-one.txt"), "first changed file\n");
    await writeFile(join(root, "q11-two.txt"), "second changed file\n");
    const runGit = vi.spyOn(gitExec, "runGitBounded");
    const pathChecks = vi.spyOn(PathSandbox.prototype, "assertPathAllowed");

    try {
      await new GitService(root).worktreeFingerprint();

      expect(runGit).toHaveBeenCalledTimes(1);
      expect(runGit).toHaveBeenCalledWith(expect.objectContaining({
        args: expect.arrayContaining(["status", "--porcelain=v1", "--untracked-files=all", "-z"]),
        max_stdout_bytes: 16 * 1024 * 1024,
        capture_stdout_bytes: true
      }));
      expect(pathChecks).toHaveBeenCalledTimes(2);
      expect(pathChecks.mock.calls.map(([path]) => path)).toEqual(["q11-one.txt", "q11-two.txt"]);
    } finally {
      runGit.mockRestore();
      pathChecks.mockRestore();
    }
  });

  test("rejects fingerprinting a tracked file beneath a nested repository before hashing it", async () => {
    const root = await createGitFixture();
    const nestedRoot = join(root, "docs", "nested");
    const nestedFile = join(nestedRoot, "owned.md");
    await writeFile(join(root, "aaa-eligible.md"), "ordinary parent path\n");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "parent baseline\n");
    await git(root, ["add", "-f", "--", "docs/nested/owned.md"]);
    await git(root, ["commit", "-m", "track nested fingerprint target"]);
    await git(nestedRoot, ["init"]);
    await writeFile(nestedFile, "nested changed content\n");

    const service = new GitService(root);
    const pathState = vi.spyOn(GitService.prototype as unknown as {
      pathState(path: string): Promise<unknown>;
    }, "pathState");
    try {
      await expect(service.worktreeFingerprint()).rejects.toMatchObject({
        code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
      });
      await expect(service.pathStates(["aaa-eligible.md", "docs/nested/owned.md"])).rejects.toMatchObject({
        code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
      });
      expect(pathState).not.toHaveBeenCalled();
      await expect(service.pathStates(["src/app.ts"])).resolves.toEqual([
        expect.objectContaining({ path: "src/app.ts", kind: "file" })
      ]);
    } finally {
      pathState.mockRestore();
    }
  });

  test("preflights tracked path identities before asking Git for diff content", async () => {
    const root = await createGitFixture();
    await writeFile(join(root, "src", "app.ts"), "export const app = 2;\n");
    const runGit = vi.spyOn(gitExec, "runGitBounded");

    try {
      await new GitService(root).diff({}, DEFAULT_DIFF_BUDGET);

      expect(runGit).toHaveBeenCalledTimes(3);
      expect(runGit.mock.calls.map(([input]) => input.args)).toEqual([
        expect.arrayContaining(["ls-files", "--stage", "-z"]),
        expect.arrayContaining(["diff", "--name-status", "-z"]),
        expect.arrayContaining(["diff", "--unified=3"])
      ]);
      expect(runGit.mock.calls[0]?.[0]).toMatchObject({ max_stdout_bytes: 16 * 1024 * 1024, capture_stdout_bytes: true });
    } finally {
      runGit.mockRestore();
    }
  });

  test("preserves diff paths when Git mnemonic prefixes are configured", async () => {
    const root = await createGitFixture();
    await git(root, ["config", "diff.mnemonicPrefix", "true"]);
    await writeFile(join(root, "src", "app.ts"), "export const app = 2;\n");

    const result = await new GitService(root).diff({ base: "HEAD" }, DEFAULT_DIFF_BUDGET);

    expect(result.files).toEqual([
      expect.objectContaining({ path: "src/app.ts", status: "modified", hunks: [expect.stringContaining("@@")] })
    ]);
  });

  test.skipIf(process.platform !== "linux")("rejects a Git-discovered path with invalid UTF-8 bytes", async () => {
    const root = await createGitFixture();
    const path = Buffer.concat([Buffer.from(join(root, "src") + "/"), Buffer.from([0xff])]);
    await writeFile(path, "invalid UTF-8 filename\n");
    await git(root, ["add", "-A"]);

    const service = new GitService(root);
    await expect(service.status()).rejects.toMatchObject({ code: "PATH_IDENTITY_REJECTED" });
    await expect(service.worktreeFingerprint()).rejects.toMatchObject({
      code: "PATH_IDENTITY_REJECTED"
    });
    await expect(service.diff({ staged: true }, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
      code: "PATH_IDENTITY_REJECTED"
    });
  });

  test("parses diff file status, hunks, and rename metadata", async () => {
    const root = await createGitFixture();
    await rename(join(root, "src", "app.ts"), join(root, "src", "main.ts"));
    await writeFile(join(root, "src", "other.ts"), "export const other = 2;\n");
    await git(root, ["add", "-A"]);

    const result = await new GitService(root).diff({ staged: true }, DEFAULT_DIFF_BUDGET);

    expect(result.files).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: "src/main.ts",
        original_path: "src/app.ts",
        status: "renamed"
      }),
      expect.objectContaining({
        path: "src/other.ts",
        status: "modified",
        hunks: [expect.stringContaining("@@")]
      })
    ]));
  });

  test.skipIf(process.platform === "win32")("preserves quoted and delimiter-containing Git paths in diff results", async () => {
    const root = await createGitFixture();
    const paths = ["src/line\nbreak.ts", "src/directory b/name.ts"];
    await mkdir(join(root, "src", "directory b"), { recursive: true });
    for (const path of paths) await writeFile(join(root, path), "export const line = 1;\n");
    await git(root, ["add", "-f", "--", ...paths]);
    await git(root, ["commit", "-m", "track unusual filenames"]);
    for (const path of paths) await writeFile(join(root, path), "export const line = 2;\n");

    const result = await new GitService(root).diff({ paths }, DEFAULT_DIFF_BUDGET);

    expect(result.files.map((file) => file.path)).toEqual(paths.slice().sort());
    expect(result.files.every((file) => file.status === "modified" && file.hunks.some((hunk) => hunk.includes("@@")))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("disambiguates overlapping unquoted diff headers from Git path pairs", async () => {
    const root = await createGitFixture();
    const paths = ["foo b/bar", "foo", "bar b/foo b/bar"];
    await mkdir(join(root, "foo b"), { recursive: true });
    await mkdir(join(root, "bar b", "foo b"), { recursive: true });
    await git(root, ["config", "core.quotePath", "false"]);
    for (const path of paths) await writeFile(join(root, path), "before\n");
    await git(root, ["add", "-f", "--", ...paths]);
    await git(root, ["commit", "-m", "track overlapping path names"]);
    for (const path of paths) await writeFile(join(root, path), "after\n");

    const result = await new GitService(root).diff({}, DEFAULT_DIFF_BUDGET);

    expect(result.files.map((file) => file.path)).toHaveLength(paths.length);
    expect(result.files.map((file) => file.path)).toEqual(expect.arrayContaining(paths));
    expect(result.files.every((file) => file.status === "modified")).toBe(true);
  });

  test.skipIf(process.platform === "win32")("preserves raw supplementary Unicode in a Git-quoted diff path", async () => {
    const root = await createGitFixture();
    const path = "src/line\n😀.ts";
    await git(root, ["config", "core.quotePath", "false"]);
    await writeFile(join(root, path), "before\n");
    await git(root, ["add", "-f", "--", path]);
    await git(root, ["commit", "-m", "track supplementary filename"]);
    await writeFile(join(root, path), "after\n");

    const result = await new GitService(root).diff({ paths: [path] }, DEFAULT_DIFF_BUDGET);

    expect(result.files).toEqual([
      expect.objectContaining({ path, status: "modified", hunks: [expect.stringContaining("@@")] })
    ]);
  });

  test("keeps bounded diff output when truncation ends inside rename metadata", async () => {
    const root = await createGitFixture();
    await git(root, ["mv", "src/app.ts", "src/main.ts"]);
    const complete = await execFileAsync("git", ["diff", "--cached", "--find-renames", "--unified=3", "--", "src/app.ts", "src/main.ts"], {
      cwd: root,
      encoding: "utf8"
    });
    const renameLine = complete.stdout.indexOf("rename from ");
    expect(renameLine).toBeGreaterThanOrEqual(0);
    const maxBytes = Buffer.byteLength(complete.stdout.slice(0, renameLine + "rename from ".length + 3), "utf8");

    const result = await new GitService(root).diff({ staged: true, paths: ["src/main.ts"], max_bytes: maxBytes }, DEFAULT_DIFF_BUDGET);

    expect(result).toMatchObject({ truncated: true, truncation_reason: "max_bytes" });
    expect(result.files).toContainEqual(expect.objectContaining({
      path: "src/main.ts",
      original_path: "src/app.ts",
      status: "renamed"
    }));
  });

  test("validates path filters through repo-relative policy", async () => {
    const root = await createGitFixture();

    await expect(new GitService(root).diff({ paths: ["../outside.ts"] }, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    } satisfies Partial<RepoReaderError>);
  });

  test("rejects diff pathsets that select changed files beneath a nested repository", async () => {
    const root = await createGitFixture();
    const nestedRoot = join(root, "docs", "nested");
    const nestedFile = join(nestedRoot, "owned.md");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(join(root, "docs", "sibling.md"), "sibling baseline\n");
    await writeFile(nestedFile, "nested baseline\n");
    await git(root, ["add", "-f", "--", "docs/sibling.md", "docs/nested/owned.md"]);
    await git(root, ["commit", "-m", "track directory diff controls"]);
    await writeFile(join(root, "docs", "sibling.md"), "sibling changed\n");
    await writeFile(nestedFile, "nested changed\n");

    const service = new GitService(root);
    await expect(service.diff({ paths: ["docs"] }, DEFAULT_DIFF_BUDGET)).resolves.toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({ path: "docs/sibling.md" }),
        expect.objectContaining({ path: "docs/nested/owned.md" })
      ])
    });

    await git(nestedRoot, ["init"]);

    const runGit = vi.spyOn(gitExec, "runGitBounded");
    try {
      await expect(service.diff({ paths: ["docs"] }, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
        code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
      });
      expect(runGit).toHaveBeenCalledTimes(1);
      expect(runGit).toHaveBeenCalledWith(expect.objectContaining({
        args: expect.arrayContaining(["ls-files", "--stage", "-z"]),
        capture_stdout_bytes: true
      }));
    } finally {
      runGit.mockRestore();
    }
    await expect(service.diff({ paths: ["docs/nested/owned.md"] }, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
    await expect(service.diff({}, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test.skipIf(process.platform === "win32")("rejects diff when a Git path would normalize to a different filesystem name", async () => {
    const root = await createGitFixture();
    const nestedRoot = join(root, "docs", "nested\\repo");
    const nestedFile = join(nestedRoot, "owned.md");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "parent baseline\n");
    await git(root, ["add", "-f", "--", "docs/nested\\repo/owned.md"]);
    await git(root, ["commit", "-m", "track literal backslash path"]);
    await writeFile(nestedFile, "nested changed\n");

    await expect(new GitService(root).diff({ paths: ["docs"] }, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
      code: "PATH_IDENTITY_REJECTED"
    });
  });

  test("preflights historical diff trees while retaining a safe exact-path comparison", async () => {
    const root = await createGitFixture();
    const nestedRoot = join(root, "docs", "nested");
    const nestedFile = join(nestedRoot, "owned.md");
    const destination = join(root, "docs", "outside.md");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(nestedFile, "nested-only content\n");
    await git(root, ["add", "-f", "--", "docs/nested/owned.md"]);
    await git(root, ["commit", "-m", "add nested tracked path"]);
    const base = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();

    await rename(nestedFile, destination);
    await writeFile(destination, "ordinary-only content\n");
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "-m", "move path outside nested root"]);
    const compare = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    await git(nestedRoot, ["init"]);

    const service = new GitService(root);
    await expect(service.diff({
      base,
      compare,
      paths: ["docs/outside.md"]
    }, DEFAULT_DIFF_BUDGET)).resolves.toMatchObject({
      files: [expect.objectContaining({ path: "docs/outside.md", status: "added" })]
    });
    await expect(service.diff({ base, compare }, DEFAULT_DIFF_BUDGET)).rejects.toMatchObject({
      code: "NESTED_REPOSITORY_BOUNDARY_REJECTED"
    });
  });

  test("truncates large diffs with warning", async () => {
    const root = await createGitFixture();
    await writeFile(join(root, "src", "app.ts"), Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n"));

    const result = await new GitService(root).diff({ max_bytes: 120 }, DEFAULT_DIFF_BUDGET);

    expect(result.truncated).toBe(true);
    expect(result.warnings).toEqual([
      "Diff content truncated by max_bytes (120); Git completed successfully."
    ]);
  });

  test("hides mixed-case internal runner artifacts from status and diff", async () => {
    const root = await createGitFixture();
    const path = ".ChAtGpT/CoDeX-RuNs/2026-07-13T170000Z-private/RuNnEr.SeSsIoN.JsOn";
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), '{"thread_id":"baseline"}\n');
    await git(root, ["add", "-f", path]);
    await git(root, ["commit", "-m", "private runner baseline"]);
    await writeFile(join(root, path), '{"thread_id":"private-canary"}\n');

    const service = new GitService(root);
    const status = await service.status();
    const diff = await service.diff({}, DEFAULT_DIFF_BUDGET);

    expect(status.files.map((file) => file.path)).not.toContain(path);
    expect(diff.files.map((file) => file.path)).not.toContain(path);
    expect(JSON.stringify({ status, diff })).not.toContain("private-canary");
  });

  test("uses the admitted byte budget above the historical ceiling and honors caller narrowing", async () => {
    const root = await createGitFixture();
    const service = new GitService(root);
    const maxDiffBytes = 400_000;
    await writeFile(join(root, "src", "app.ts"), `${"a".repeat(300_000)}\n`);

    const complete = await service.diff({ max_bytes: 450_000 }, maxDiffBytes);
    expect(complete.truncated).toBe(false);

    await writeFile(join(root, "src", "app.ts"), `${"b".repeat(500_000)}\n`);
    const overBudget = await service.diff({ max_bytes: 700_000 }, maxDiffBytes);
    expect(overBudget.truncated).toBe(true);
    expect(overBudget.warnings).toContain("Diff content truncated by max_bytes (400000); Git completed successfully.");

    const narrowed = await service.diff({ max_bytes: 100_000 }, maxDiffBytes);
    expect(narrowed.truncated).toBe(true);
    expect(narrowed.warnings).toContain("Diff content truncated by max_bytes (100000); Git completed successfully.");
  });
});

async function createGitFixture() {
  const root = await mkdtemp(join(tmpdir(), "repo-reader-git-"));
  await mkdir(join(root, "src"), { recursive: true });
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n");
  await writeFile(join(root, "src", "other.ts"), "export const other = 1;\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "initial"]);
  return root;
}

async function git(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd, env: { PATH: process.env.PATH ?? "" } });
}
