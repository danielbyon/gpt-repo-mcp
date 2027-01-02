import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, open, realpath, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { captureExecutableIdentity, captureValidationRuntimeIdentity, ValidationEvidenceService } from "../src/services/validation-evidence.js";
import { ValidationSourceSnapshotSchema } from "../src/contracts/validation.contract.js";
import { createTempDir } from "./fixtures/temp-dir.js";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, open: vi.fn(actual.open) };
});

test.skipIf(process.platform === "win32")("rejects growth after the executable has been opened", async () => {
  const root = await createTempDir("validation-runtime-growth-");
  const executable = join(root, "node");
  await writeFile(executable, "before", { mode: 0o755 });
  const handle = await open(executable, "r");
  const originalRead = handle.read.bind(handle);
  vi.spyOn(handle, "read").mockImplementationOnce(async () => {
    await appendFile(executable, "!");
    return originalRead({ buffer: Buffer.alloc(7), length: 7, position: 0 });
  });
  vi.mocked(open).mockResolvedValueOnce(handle);
  await expect(captureValidationRuntimeIdentity(root, "npm", "node", root)).rejects.toMatchObject({ code: "VALIDATION_EVIDENCE_UNVERIFIED" });
});

test.skipIf(process.platform === "win32")("uses the POSIX Node bound only for the selected runtime role", async () => {
  const root = await createTempDir("validation-runtime-bound-");
  const executable = join(root, "node");
  await writeFile(executable, "start", { mode: 0o755 });
  const size = 128 * 1024 * 1024 + 1;
  await truncate(executable, size);
  await expect(captureExecutableIdentity(root, "node", root)).rejects.toMatchObject({ code: "VALIDATION_EVIDENCE_UNVERIFIED" });
  await expect(captureValidationRuntimeIdentity(root, "make", "node", root)).rejects.toMatchObject({ code: "VALIDATION_EVIDENCE_UNVERIFIED" });
  const hash = createHash("sha256").update("start");
  const zeros = Buffer.alloc(1024 * 1024);
  for (let remaining = size - 5; remaining > 0; remaining -= zeros.length) {
    hash.update(zeros.subarray(0, remaining));
  }
  await expect(captureValidationRuntimeIdentity(root, "npm", "node", root)).resolves.toEqual({
    path_sha256: sha256(executable),
    real_path_sha256: sha256(await realpath(executable)),
    size_bytes: size,
    mode_bits: 0o755,
    sha256: hash.digest("hex")
  });

  await truncate(executable, 160 * 1024 * 1024 + 1);
  await expect(captureValidationRuntimeIdentity(root, "npm", "node", root)).rejects.toMatchObject({ code: "VALIDATION_EVIDENCE_UNVERIFIED" });
});

describe("ValidationEvidenceService", () => {
  test("binds committed, staged, working-tree, untracked, mode, and symlink state", async () => {
    const root = await createTempDir("validation-evidence-");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "tracked.txt"), "committed\n");
    await writeFile(join(root, "script.sh"), "#!/bin/sh\nexit 0\n");
    await writeFile(join(root, "target.txt"), "target\n");
    await chmod(join(root, "script.sh"), 0o755);
    if (process.platform !== "win32") await symlink("target.txt", join(root, "link.txt"));
    git(root, ["init", "--quiet", "--object-format=sha1"]);
    git(root, ["config", "user.name", "Validation Fixture"]);
    git(root, ["config", "user.email", "validation-fixture@example.invalid"]);
    git(root, ["add", "."]);
    git(root, ["commit", "--quiet", "-m", "fixture"]);

    await writeFile(join(root, "tracked.txt"), "staged\n");
    git(root, ["add", "tracked.txt"]);
    await writeFile(join(root, "tracked.txt"), "working tree\n");
    await writeFile(join(root, "untracked.txt"), "untracked source\n");

    const snapshot = await new ValidationEvidenceService(root).captureSourceSnapshot();
    const tracked = snapshot.files.find((entry) => entry.path === "tracked.txt");

    expect(snapshot.head_sha).toMatch(/^[a-f0-9]{40}$/);
    expect(ValidationSourceSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.index.entries.find((entry) => entry.path === "tracked.txt")).toMatchObject({
      stage: 0,
      mode: "100644"
    });
    expect(tracked?.head?.object_id).not.toBe(snapshot.index.entries.find((entry) => entry.path === "tracked.txt")?.object_id);
    expect(tracked?.worktree).toMatchObject({
      kind: "file",
      content_sha256: sha256("working tree\n")
    });
    expect(snapshot.files.find((entry) => entry.path === "script.sh")?.worktree.mode_bits).toBe(0o755);
    expect(snapshot.files.find((entry) => entry.path === "untracked.txt")?.worktree.content_sha256).toBe(sha256("untracked source\n"));
    if (process.platform !== "win32") {
      expect(snapshot.files.find((entry) => entry.path === "link.txt")?.worktree).toMatchObject({
        kind: "symlink",
        symlink_target: "target.txt"
      });
    }
  });

  test("validates native SHA-256 HEAD and tree IDs through the public source snapshot schema", async () => {
    const root = await createTempDir("validation-evidence-sha256-");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "tracked.txt"), "sha256 source\n");
    git(root, ["init", "--quiet", "--object-format=sha256"]);
    git(root, ["config", "user.name", "Validation Fixture"]);
    git(root, ["config", "user.email", "validation-fixture@example.invalid"]);
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "--quiet", "-m", "sha256 fixture"]);

    const snapshot = await new ValidationEvidenceService(root).captureSourceSnapshot();
    const tracked = snapshot.files.find((entry) => entry.path === "tracked.txt");
    const indexed = snapshot.index.entries.find((entry) => entry.path === "tracked.txt");

    expect(snapshot.head_sha).toMatch(/^[a-f0-9]{64}$/);
    expect(tracked?.head?.object_id).toMatch(/^[a-f0-9]{64}$/);
    expect(indexed?.object_id).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ValidationSourceSnapshotSchema.safeParse(snapshot).success).toBe(true);

    expect(ValidationSourceSnapshotSchema.safeParse({
      ...snapshot,
      head_sha: "a".repeat(41)
    }).success).toBe(false);

    expect(ValidationSourceSnapshotSchema.safeParse({
      ...snapshot,
      files: snapshot.files.map((entry) => entry.path === "tracked.txt" && entry.head
        ? { ...entry, head: { ...entry.head, object_id: "b".repeat(63) } }
        : entry)
    }).success).toBe(false);

    expect(ValidationSourceSnapshotSchema.safeParse({
      ...snapshot,
      index: {
        ...snapshot.index,
        entries: snapshot.index.entries.map((entry) => entry.path === "tracked.txt"
          ? { ...entry, object_id: "c".repeat(41) }
          : entry)
      }
    }).success).toBe(false);
  });

  test("fails closed when the source inventory exceeds its configured bound", async () => {
    const root = await createTempDir("validation-evidence-bound-");
    await writeFile(join(root, "a.txt"), "a\n");
    await writeFile(join(root, "b.txt"), "b\n");
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Validation Fixture"]);
    git(root, ["config", "user.email", "validation-fixture@example.invalid"]);
    git(root, ["add", "."]);
    git(root, ["commit", "--quiet", "-m", "fixture"]);

    await expect(new ValidationEvidenceService(root, { limits: { max_entries: 1 } }).captureSourceSnapshot())
      .rejects.toMatchObject({ code: "VALIDATION_EVIDENCE_UNVERIFIED" });
  });

  test("changes the source digest when content changes without changing HEAD or the existing fingerprint model", async () => {
    const root = await createTempDir("validation-evidence-drift-");
    await writeFile(join(root, "tracked.txt"), "before\n");
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Validation Fixture"]);
    git(root, ["config", "user.email", "validation-fixture@example.invalid"]);
    git(root, ["add", "."]);
    git(root, ["commit", "--quiet", "-m", "fixture"]);

    const evidence = new ValidationEvidenceService(root);
    const before = await evidence.captureSourceSnapshot();
    await writeFile(join(root, "tracked.txt"), "after\n");
    const after = await evidence.captureSourceSnapshot();

    expect(after.head_sha).toBe(before.head_sha);
    expect(after.sha256).not.toBe(before.sha256);
  });

  test("excludes untracked Delegation result artifacts while retaining tracked content under the same control path", async () => {
    const root = await createTempDir("validation-evidence-delegation-control-");
    const trackedResult = ".chatgpt/codex-runs/tracked-run/RESULT.json";
    await mkdir(join(root, ".chatgpt", "codex-runs", "tracked-run"), { recursive: true });
    await writeFile(join(root, "tracked.txt"), "source\n");
    await writeFile(join(root, trackedResult), "{\"tracked\":true}\n");
    git(root, ["init", "--quiet"]);
    git(root, ["config", "user.name", "Validation Fixture"]);
    git(root, ["config", "user.email", "validation-fixture@example.invalid"]);
    git(root, ["add", "."]);
    git(root, ["commit", "--quiet", "-m", "fixture"]);

    const untrackedResult = ".chatgpt/codex-runs/untracked-run/RESULT.json";
    await mkdir(join(root, ".chatgpt", "codex-runs", "untracked-run"), { recursive: true });
    await writeFile(join(root, untrackedResult), "{\"first\":true}\n");
    const untrackedPaths = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", untrackedResult], {
      cwd: root,
      encoding: "utf8"
    });
    expect(untrackedPaths.trim()).toBe(untrackedResult);

    const evidence = new ValidationEvidenceService(root);
    const before = await evidence.captureSourceSnapshot();
    await writeFile(join(root, untrackedResult), "{\"second\":true}\n");
    const after = await evidence.captureSourceSnapshot();

    expect(before.files.find((entry) => entry.path === trackedResult)?.worktree.content_sha256).toBe(sha256("{\"tracked\":true}\n"));
    expect(before.files.some((entry) => entry.path === untrackedResult)).toBe(false);
    expect(after.sha256).toBe(before.sha256);
  });
});

function git(root: string, args: string[]): void {
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
