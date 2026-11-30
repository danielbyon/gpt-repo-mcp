import { describe, expect, test } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RootRegistry } from "../src/services/root-registry.js";
import type { ReadManyResult } from "../src/services/read-many-service.js";
import { readManyHandler } from "../src/tools/handlers.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";

type ReadManyTestLimits = {
  max_files?: number;
  max_bytes_per_file?: number;
  max_total_bytes?: number;
  max_tree_entries?: number;
  max_depth?: number;
};

async function createContext(limits: ReadManyTestLimits = {}) {
  const fixture = await createRepoFixture();
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: fixture.root }],
    limits: {
      max_files: 3,
      max_bytes_per_file: 128_000,
      max_total_bytes: 750_000,
      ...limits
    }
  });
  return { fixture, context: { registry } };
}

describe("repo_read_many", () => {
  test("rejects calls without paths or include globs", async () => {
    const { context } = await createContext();

    const result = await readManyHandler({ repo_id: "fixture" }, context);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "repo_read_many requires paths or include_globs.",
        retryable: false
      }
    });
  });

  test("reads explicit files and reports policy-blocked files as skipped", async () => {
    const { context } = await createContext();

    const result = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", ".env", "binary.bin"]
    }, context);

    expect(result.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    expect(result.skipped).toEqual([
      { path: ".env", reason: "SECRET_CANDIDATE_BLOCKED" },
      { path: "binary.bin", reason: "BINARY_FILE_REJECTED" }
    ]);
    expect(result.matched_count).toBe(3);
    expect(result.returned_count).toBe(1);
  });

  test("supports include and exclude globs", async () => {
    const { context } = await createContext();

    const result = await callReadMany({
      repo_id: "fixture",
      include_globs: ["src/**/*.controller.ts"],
      exclude_globs: ["src/admin.*"]
    }, context);

    expect(result.files.map((file) => file.path)).toEqual(["src/users.controller.ts"]);
    expect(result.skipped).toEqual([]);
  });

  test("enforces max_files with a resumable cursor", async () => {
    const { context } = await createContext();

    const first = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", "src/controllers.ts", "src/admin.controller.ts"],
      max_files: 2
    }, context);

    expect(first.files.map((file) => file.path)).toEqual(["src/app.ts", "src/controllers.ts"]);
    expect(first.truncated).toBe(true);
    expect(first.next_cursor).toBe("2");

    const second = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", "src/controllers.ts", "src/admin.controller.ts"],
      max_files: 2,
      cursor: first.next_cursor
    }, context);

    expect(second.files.map((file) => file.path)).toEqual(["src/admin.controller.ts"]);
    expect(second.truncated).toBe(false);
    expect(second.next_cursor).toBeUndefined();
  });

  test("enforces max_total_bytes and keeps stable skipped reason codes", async () => {
    const { context } = await createContext();

    const result = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", "src/controllers.ts"],
      max_total_bytes: 70
    }, context);

    expect(result.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    expect(result.skipped).toEqual([
      { path: "src/controllers.ts", reason: "MAX_TOTAL_BYTES_EXCEEDED" }
    ]);
  });

  test("clamps explicit per-file and cumulative byte allowances to active limits", async () => {
    const { fixture, context } = await createContext({
      max_bytes_per_file: 500_000,
      max_total_bytes: 750_000
    });
    await writeFile(join(fixture.root, "docs", "first.bin"), Buffer.alloc(400_000, 1));
    await writeFile(join(fixture.root, "docs", "second.bin"), Buffer.alloc(400_000, 2));
    await writeFile(join(fixture.root, "docs", "oversized.bin"), Buffer.alloc(500_001, 3));

    const result = await callReadMany({
      repo_id: "fixture",
      paths: ["docs/first.bin", "docs/second.bin", "docs/oversized.bin"],
      max_bytes_per_file: 600_000,
      max_total_bytes: 1_000_000
    }, context);

    expect(result.files.map((file) => file.path)).toEqual(["docs/first.bin"]);
    expect(result.skipped).toEqual([
      { path: "docs/second.bin", reason: "MAX_TOTAL_BYTES_EXCEEDED" },
      { path: "docs/oversized.bin", reason: "SIZE_LIMIT_EXCEEDED" }
    ]);
  });

  test("uses active depth limits while expanding nested glob paths", async () => {
    const { fixture, context } = await createContext({ max_depth: 2, max_tree_entries: 20 });
    await mkdir(join(fixture.root, "aaa", "nested"), { recursive: true });
    await writeFile(join(fixture.root, "aaa", "nested", "target.txt"), "target");

    const result = await callReadMany({
      repo_id: "fixture",
      include_globs: ["aaa/**/*.txt"]
    }, context);

    expect(result.files).toEqual([]);
    expect(result.matched_count).toBe(0);
  });

  test("paginates glob matches beyond the configured tree page", async () => {
    const { fixture, context } = await createContext({ max_files: 1, max_tree_entries: 7 });
    await writeFile(join(fixture.root, "src", "zebra.ts"), "export const zebra = true;\n");
    for (const name of ["zebra-a.ts", "zebra-b.ts", "zebra-c.ts", "zebra-d.ts"]) {
      await writeFile(join(fixture.root, "src", name), "export const match = true;\n");
    }

    const input = {
      repo_id: "fixture",
      include_globs: ["src/**/*.ts"],
      paths: ["src/users.controller.ts"],
      max_files: 1
    };
    let page = await callReadMany(input, context);
    const paths = page.files.map((file) => file.path);
    const firstCursor = page.next_cursor;
    for (let pageIndex = 0; page.next_cursor && pageIndex < 30; pageIndex += 1) {
      page = await callReadMany({ ...input, cursor: page.next_cursor }, context);
      paths.push(...page.files.map((file) => file.path));
    }

    expect(firstCursor).toBe("1");
    expect(paths).toEqual([
      "src/admin.controller.ts",
      "src/app.ts",
      "src/controllers.ts",
      "src/users.controller.ts",
      "src/zebra-a.ts",
      "src/zebra-b.ts",
      "src/zebra-c.ts",
      "src/zebra-d.ts",
      "src/zebra.ts"
    ]);
    expect(page.truncated).toBe(false);
    expect(page.next_cursor).toBeUndefined();
  });
});

async function callReadMany(
  input: Parameters<typeof readManyHandler>[0],
  context: Awaited<ReturnType<typeof createContext>>["context"]
): Promise<ReadManyResult> {
  const result = await readManyHandler(input, context);
  return result.structuredContent as ReadManyResult;
}
