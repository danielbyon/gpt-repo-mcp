import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, test } from "vitest";
import {
  atomicWriteFile,
  atomicWriteJson,
  isAlreadyExistsError,
  isNotFoundError,
  isPathWithinRoot,
  writeExclusiveJson
} from "../src/runtime/fs-helpers.js";

describe("fs helpers", () => {
  test("checks POSIX path components without accepting parent or sibling paths", () => {
    expect(isPathWithinRoot("/workspace/repo", "/workspace/repo", posix)).toBe(true);
    expect(isPathWithinRoot("/workspace/repo", "/workspace/repo/src/file.ts", posix)).toBe(true);
    expect(isPathWithinRoot("/workspace/repo", "/workspace/repo-sibling/file.ts", posix)).toBe(false);
    expect(isPathWithinRoot("/workspace/repo", "/workspace/file.ts", posix)).toBe(false);
  });

  test("rejects Windows targets on another drive or UNC share", () => {
    expect(isPathWithinRoot("C:\\workspace\\repo", "D:\\fixture\\outside.txt", win32)).toBe(false);
    expect(isPathWithinRoot("\\\\server\\share\\repo", "\\\\server\\other\\outside.txt", win32)).toBe(false);
  });

  test("preserves Windows root and descendant containment", () => {
    expect(isPathWithinRoot("C:\\workspace\\repo", "C:\\workspace\\repo", win32)).toBe(true);
    expect(isPathWithinRoot("C:\\workspace\\repo", "C:\\workspace\\repo\\src\\file.ts", win32)).toBe(true);
    expect(isPathWithinRoot("C:\\workspace\\repo", "C:\\workspace\\repo-sibling\\file.ts", win32)).toBe(false);
    expect(isPathWithinRoot("C:\\Workspace\\Repo", "c:\\workspace\\repo\\src\\file.ts", win32)).toBe(true);
  });

  test("detects common filesystem error codes", () => {
    expect(isNotFoundError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(true);
    expect(isAlreadyExistsError(Object.assign(new Error("exists"), { code: "EEXIST" }))).toBe(true);
    expect(isNotFoundError(Object.assign(new Error("exists"), { code: "EEXIST" }))).toBe(false);
    expect(isAlreadyExistsError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(false);
  });

  test("writes JSON atomically without leaving temp files", async () => {
    const root = await mkdtemp(join(tmpdir(), "fs-helpers-"));
    const path = join(root, "nested", "value.json");

    await atomicWriteJson(path, { ok: true });

    await expect(readFile(path, "utf8")).resolves.toBe(`${JSON.stringify({ ok: true }, null, 2)}\n`);
    await expect(readdir(join(root, "nested"))).resolves.toEqual(["value.json"]);
  });

  test("writes files atomically and refuses exclusive JSON overwrite", async () => {
    const root = await mkdtemp(join(tmpdir(), "fs-helpers-exclusive-"));
    const filePath = join(root, "nested", "file.txt");
    const jsonPath = join(root, "nested", "lock.json");

    await atomicWriteFile(filePath, Buffer.from("content"));
    await writeExclusiveJson(jsonPath, { owner: "first" });

    await expect(readFile(filePath, "utf8")).resolves.toBe("content");
    await expect(readFile(jsonPath, "utf8")).resolves.toBe(`${JSON.stringify({ owner: "first" }, null, 2)}\n`);
    await expect(writeExclusiveJson(jsonPath, { owner: "second" })).rejects.toSatisfy(isAlreadyExistsError);
  });
});
