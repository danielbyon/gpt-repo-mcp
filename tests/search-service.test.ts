import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { SearchService } from "../src/services/search-service.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";

describe("SearchService", () => {
  test("finds literal matches with context", async () => {
    const fixture = await createRepoFixture();
    const result = await new SearchService(new PathSandbox(fixture.root)).search({
      query: "/api/users",
      context_lines: 1
    });

    expect(result.returned_count).toBe(1);
    expect(result.results[0]).toMatchObject({
      path: "src/app.ts",
      line: 2,
      text: "  return fetch('/api/users');",
      before: ["export function rawFetch() {"],
      after: ["}"]
    });
  });

  test("skips secret candidates, default excludes, binary files, and nested repo contents", async () => {
    const fixture = await createRepoFixture();
    const service = new SearchService(new PathSandbox(fixture.root));

    expect((await service.search({ query: "super-secret" })).returned_count).toBe(0);
    expect((await service.search({ query: "ignored" })).returned_count).toBe(0);
    expect((await service.search({ query: "nested" })).returned_count).toBe(0);
  });

  test("supports regex mode", async () => {
    const fixture = await createRepoFixture();
    const result = await new SearchService(new PathSandbox(fixture.root)).search({
      query: "fetch\\('/api/users'\\)",
      mode: "regex"
    });

    expect(result.returned_count).toBe(1);
    expect(result.results[0]?.path).toBe("src/app.ts");
  });

  test("supports include and exclude globs", async () => {
    const fixture = await createRepoFixture();
    const result = await new SearchService(new PathSandbox(fixture.root)).search({
      query: "true",
      include_globs: ["src/**/*.controller.ts"],
      exclude_globs: ["src/admin.*"]
    });

    expect(result.results.map((match) => match.path)).toEqual(["src/users.controller.ts"]);
    expect(result.matched_count).toBe(1);
    expect(result.returned_count).toBe(1);
  });

  test("paginates deterministic results with cursor", async () => {
    const fixture = await createRepoFixture();
    const service = new SearchService(new PathSandbox(fixture.root));

    const first = await service.search({
      query: "export",
      include_globs: ["src/**/*.ts"],
      max_results: 2
    });

    expect(first.results.map((match) => match.path)).toEqual(["src/admin.controller.ts", "src/app.ts"]);
    expect(first.truncated).toBe(true);
    expect(first.next_cursor).toBe("2");

    const second = await service.search({
      query: "export",
      include_globs: ["src/**/*.ts"],
      max_results: 2,
      cursor: first.next_cursor
    });

    expect(second.results.map((match) => match.path)).toEqual(["src/controllers.ts", "src/controllers.ts"]);
    expect(second.truncated).toBe(true);
    expect(second.next_cursor).toBe("4");
  });

  test("rejects invalid regex with a stable policy error", async () => {
    const fixture = await createRepoFixture();
    const service = new SearchService(new PathSandbox(fixture.root));

    await expect(service.search({ query: "(", mode: "regex" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR"
    });
  });

  test("uses captured tree depth when searching nested files", async () => {
    const fixture = await createRepoFixture();
    await mkdir(join(fixture.root, "aaa", "nested"), { recursive: true });
    await writeFile(join(fixture.root, "aaa", "nested", "target.ts"), "export const marker = 'limit-signal';\n");
    const service = new SearchService(new PathSandbox(fixture.root), {
      max_tree_entries: 20,
      max_depth: 2
    });

    const result = await service.search({ query: "limit-signal", include_globs: ["aaa/**/*.ts"] });

    expect(result.results).toEqual([]);
    expect(result.matched_count).toBe(0);
  });

  test("continues searching when a truncated tree page has fewer than max_results", async () => {
    const fixture = await createRepoFixture();
    await writeFile(join(fixture.root, "src", "app.ts"), "const first = 'cursor-marker';\nconst second = 'cursor-marker';\n");
    const service = new SearchService(new PathSandbox(fixture.root), {
      max_tree_entries: 2,
      max_depth: 8
    });
    const options = { query: "cursor-marker", include_globs: ["src/**/*.ts"], max_results: 1 };

    const first = await service.search(options);
    expect(first.results).toEqual([]);
    expect(first.truncated).toBe(true);
    expect(first.warnings).toContain("TREE_TRUNCATED");
    expect(first.next_cursor).toBeDefined();

    let page = first;
    const results = [...first.results];
    for (let pageIndex = 0; page.next_cursor && pageIndex < 30; pageIndex += 1) {
      page = await service.search({ ...options, cursor: page.next_cursor });
      results.push(...page.results);
    }

    expect(page.truncated).toBe(false);
    expect(results.map((match) => [match.path, match.line])).toEqual([
      ["src/app.ts", 1],
      ["src/app.ts", 2]
    ]);
  });
});
