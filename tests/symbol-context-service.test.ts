import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { SymbolContextService } from "../src/services/symbol-context-service.js";
import { SymbolIndexService, type SymbolIndex } from "../src/services/symbol-index-service.js";

const execFileAsync = promisify(execFile);
type AtomicPublisher = (path: string, value: unknown, publish: (path: string, value: unknown) => Promise<void>) => Promise<void>;

const atomicWriteGate = vi.hoisted(() => ({
  handler: undefined as AtomicPublisher | undefined
}));

vi.mock("../src/runtime/fs-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/fs-helpers.js")>();
  return {
    ...actual,
    atomicWriteJson: async (path: string, value: unknown) => {
      if (atomicWriteGate.handler) {
        await atomicWriteGate.handler(path, value, actual.atomicWriteJson);
      } else {
        await actual.atomicWriteJson(path, value);
      }
    }
  };
});

afterEach(() => {
  atomicWriteGate.handler = undefined;
});

describe("SymbolContextService", () => {
  test("returns bounded definitions, calls, implementations, dependents, and affected tests", async () => {
    const root = await fixture();
    const service = new SymbolContextService(root, new PathSandbox(root));

    const result = await service.analyze({
      repo_id: "fixture",
      symbols: ["run", "Worker"],
      direction: "both",
      depth: 1
    });

    expect(result.definitions.map((definition) => definition.name)).toEqual(expect.arrayContaining(["run", "helper", "Worker", "WorkerImpl", "exercise"]));
    const byName = new Map(result.definitions.map((definition) => [definition.name, definition.id]));
    expect(result.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ from_symbol_id: byName.get("run"), to_symbol_id: byName.get("helper") }),
      expect.objectContaining({ from_symbol_id: byName.get("exercise"), to_symbol_id: byName.get("run") })
    ]));
    expect(result.implementations).toContainEqual(expect.objectContaining({
      interface_symbol_id: byName.get("Worker"),
      implementation_symbol_id: byName.get("WorkerImpl")
    }));
    expect(result.reverse_dependents.find((entry) => entry.symbol_id === byName.get("run"))?.paths).toContain("tests/run.test.ts");
    expect(result.affected_tests).toContain("tests/run.test.ts");
    expect(result.exports).toContain(byName.get("run"));
    expect(result.confidence).toBe("high");
    expect(result.truncated).toBe(false);
  });

  test("reuses HEAD/worktree-keyed content-free cache", async () => {
    const root = await fixture();
    const service = new SymbolContextService(root, new PathSandbox(root));
    const first = await service.analyze({ repo_id: "fixture", symbols: ["run"] });
    const second = await service.analyze({ repo_id: "fixture", symbols: ["run"] });

    expect(first.cache.hit).toBe(false);
    expect(second.cache).toMatchObject({ key: first.cache.key, path: first.cache.path, hit: true });
    const cacheText = await readFile(join(root, first.cache.path), "utf8");
    expect(cacheText).not.toContain("source secret marker");
    expect(cacheText).not.toContain(root);
  });

  test("rebuilds the symbol cache when captured tree bounds change", async () => {
    const root = await fixture();
    const sandbox = new PathSandbox(root);
    const narrowLimits = { max_tree_entries: 2, max_depth: 2 };
    const expandedLimits = { max_tree_entries: 2_001, max_depth: 9 };
    const narrowService = new SymbolContextService(root, sandbox, narrowLimits);
    const expandedService = new SymbolContextService(root, sandbox, expandedLimits);

    const first = await narrowService.analyze({ repo_id: "fixture", symbols: ["run"] });
    const cached = await narrowService.analyze({ repo_id: "fixture", symbols: ["run"] });
    const cacheDocument = JSON.parse(await readFile(join(root, first.cache.path), "utf8")) as {
      schema_version: number;
      max_tree_entries: number;
      max_depth: number;
    };
    const expanded = await expandedService.analyze({ repo_id: "fixture", symbols: ["run"] });
    const narrowedAgain = await narrowService.analyze({ repo_id: "fixture", symbols: ["run"] });

    expect(first.cache.hit).toBe(false);
    expect(cached.cache.hit).toBe(true);
    expect(cacheDocument).toMatchObject({ schema_version: 2, ...narrowLimits });
    expect(expanded.cache.hit).toBe(false);
    expect(expanded.warnings).toContain("SYMBOL_CACHE_PARAMETERS_CHANGED");
    expect(expanded.scanned_file_count).toBeGreaterThan(first.scanned_file_count);
    expect(narrowedAgain.cache.hit).toBe(false);
    expect(narrowedAgain.warnings).toContain("SYMBOL_CACHE_PARAMETERS_CHANGED");
    expect(narrowedAgain.scanned_file_count).toBe(first.scanned_file_count);
  });

  test("rebuilds version-one symbol caches without applying their default bounds", async () => {
    const root = await fixture();
    const service = new SymbolContextService(root, new PathSandbox(root), {
      max_tree_entries: 2,
      max_depth: 2
    });
    const first = await service.analyze({ repo_id: "fixture", symbols: ["run"] });
    const cachePath = join(root, first.cache.path);
    const legacy = JSON.parse(await readFile(cachePath, "utf8")) as Record<string, unknown>;
    legacy.schema_version = 1;
    delete legacy.max_tree_entries;
    delete legacy.max_depth;
    await writeFile(cachePath, JSON.stringify(legacy));

    const rebuilt = await service.analyze({ repo_id: "fixture", symbols: ["run"] });

    expect(rebuilt.cache.hit).toBe(false);
    expect(rebuilt.warnings).toContain("SYMBOL_CACHE_INVALID_REBUILT");
    expect(JSON.parse(await readFile(cachePath, "utf8"))).toMatchObject({
      schema_version: 2,
      max_tree_entries: 2,
      max_depth: 2
    });
  });

  test("keeps concurrent symbol builds bound to their own tree limits in both publication orders", async () => {
    for (const firstPublisher of ["narrow", "expanded"] as const) {
      const root = await fixture();
      const deepFile = join(root, "src", "nested", "deep-only.ts");
      await mkdir(join(root, "src", "nested"), { recursive: true });
      await writeFile(deepFile, "export function deepOnly(): boolean { return true; }\n");
      const sandbox = new PathSandbox(root);
      const narrowLimits = { max_tree_entries: 20, max_depth: 2 };
      const expandedLimits = { max_tree_entries: 2_001, max_depth: 9 };
      const narrow = new SymbolIndexService(root, sandbox, { treeLimits: narrowLimits });
      const expanded = new SymbolIndexService(root, sandbox, { treeLimits: expandedLimits });
      const ready = deferred();
      const releases = { narrow: deferred(), expanded: deferred() };
      const arrivals: Array<{ publisher: "narrow" | "expanded"; path: string }> = [];

      atomicWriteGate.handler = async (path, value, publish) => {
        const index = value as SymbolIndex;
        const publisher = index.max_depth === narrowLimits.max_depth ? "narrow" : "expanded";
        arrivals.push({ publisher, path });
        if (arrivals.length === 2) ready.resolve();
        await releases[publisher].promise;
        await publish(path, value);
      };

      const narrowPromise = narrow.load(200);
      const expandedPromise = expanded.load(200);
      try {
        await ready.promise;
        expect(arrivals.map(({ publisher }) => publisher).sort()).toEqual(["expanded", "narrow"]);
        expect(new Set(arrivals.map(({ path }) => path)).size).toBe(1);

        const otherPublisher = firstPublisher === "narrow" ? "expanded" : "narrow";
        releases[firstPublisher].resolve();
        await (firstPublisher === "narrow" ? narrowPromise : expandedPromise);
        releases[otherPublisher].resolve();

        const [narrowResult, expandedResult] = await Promise.all([narrowPromise, expandedPromise]);
        expect(narrowResult.index.max_tree_entries).toBe(narrowLimits.max_tree_entries);
        expect(narrowResult.index.max_depth).toBe(narrowLimits.max_depth);
        expect(narrowResult.index.definitions.some((definition) => definition.name === "deepOnly")).toBe(false);
        expect(expandedResult.index.max_tree_entries).toBe(expandedLimits.max_tree_entries);
        expect(expandedResult.index.max_depth).toBe(expandedLimits.max_depth);
        expect(expandedResult.index.definitions.some((definition) => definition.name === "deepOnly")).toBe(true);

        const finalLimits = firstPublisher === "narrow" ? expandedLimits : narrowLimits;
        const finalCache = JSON.parse(await readFile(join(root, narrowResult.cache_path), "utf8")) as SymbolIndex;
        expect(finalCache).toMatchObject(finalLimits);

        atomicWriteGate.handler = undefined;
        const incompatible = firstPublisher === "narrow"
          ? await narrow.load(200)
          : await expanded.load(200);
        expect(incompatible.cache_hit).toBe(false);
        expect(incompatible.index.warnings).toContain("SYMBOL_CACHE_PARAMETERS_CHANGED");
        expect(incompatible.index.definitions.some((definition) => definition.name === "deepOnly"))
          .toBe(firstPublisher === "expanded");

        const reused = firstPublisher === "narrow"
          ? await narrow.load(200)
          : await expanded.load(200);
        expect(reused.cache_hit).toBe(true);
        expect(reused.index.definitions.some((definition) => definition.name === "deepOnly"))
          .toBe(firstPublisher === "expanded");

        const narrowPublic = await new SymbolContextService(root, sandbox, narrowLimits)
          .analyze({ repo_id: "fixture", symbols: ["run"] });
        const expandedPublic = await new SymbolContextService(root, sandbox, expandedLimits)
          .analyze({ repo_id: "fixture", symbols: ["run"] });
        expect(narrowPublic.cache.key).toBe(expandedPublic.cache.key);
        expect(narrowPublic.cache.path).toBe(expandedPublic.cache.path);
        expect(narrowPublic.cache.path).toBe(narrowResult.cache_path);
      } finally {
        releases.narrow.resolve();
        releases.expanded.resolve();
        atomicWriteGate.handler = undefined;
        await Promise.allSettled([narrowPromise, expandedPromise]);
      }
    }
  });

  test("reports truncation and no matches without guessing", async () => {
    const root = await fixture();
    const result = await new SymbolContextService(root, new PathSandbox(root)).analyze({
      repo_id: "fixture",
      symbols: ["missingSymbol"],
      max_files: 1
    });

    expect(result.definitions).toEqual([]);
    expect(result.confidence).toBe("low");
    expect(result.truncated).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining(["SYMBOL_QUERY_NO_MATCHES", "SYMBOL_FILE_LIMIT_REACHED"]));
  });

  test("rejects and rebuilds a cache containing unsafe or extra metadata", async () => {
    const root = await fixture();
    const service = new SymbolContextService(root, new PathSandbox(root));
    const first = await service.analyze({ repo_id: "fixture", symbols: ["run"] });
    const cachePath = join(root, first.cache.path);
    const tampered = JSON.parse(await readFile(cachePath, "utf8"));
    tampered.definitions[0].path = "/outside/private.ts";
    tampered.definitions[0].source_text = "must not escape";
    await writeFile(cachePath, JSON.stringify(tampered));

    const rebuilt = await service.analyze({ repo_id: "fixture", symbols: ["run"] });
    expect(rebuilt.cache.hit).toBe(false);
    expect(rebuilt.definitions.every((definition) => !definition.path.startsWith("/"))).toBe(true);
    expect(await readFile(cachePath, "utf8")).not.toContain("source_text");
  });

  test("writes a byte-bounded cache that the same service can reuse", async () => {
    const root = await largeFixture();
    const maxCacheBytes = 4_500;
    const service = new SymbolIndexService(root, new PathSandbox(root), {
      maxCacheBytes,
      maxCacheFiles: 5
    });

    const first = await service.load(500);
    const second = await service.load(500);

    expect((await stat(join(root, first.cache_path))).size).toBeLessThanOrEqual(maxCacheBytes);
    expect(first.index.truncated).toBe(true);
    expect(first.index.warnings).toContain("SYMBOL_CACHE_SIZE_LIMIT_REACHED");
    expect(second.cache_hit).toBe(true);
  });

  test("reports and rebuilds an oversized cache entry", async () => {
    const root = await fixture();
    const cacheOptions = { maxCacheBytes: 4_500, maxCacheFiles: 5 };
    const service = new SymbolIndexService(root, new PathSandbox(root), cacheOptions);
    const first = await service.load(200);
    const cachePath = join(root, first.cache_path);
    await writeFile(cachePath, `${await readFile(cachePath, "utf8")}${" ".repeat(cacheOptions.maxCacheBytes + 1)}`);

    const rebuilt = await service.load(200);

    expect(rebuilt.cache_hit).toBe(false);
    expect(rebuilt.index.warnings).toContain("SYMBOL_CACHE_TOO_LARGE_REBUILT");
    expect((await stat(cachePath)).size).toBeLessThanOrEqual(cacheOptions.maxCacheBytes);
  });

  test("prunes stale cache files while preserving the current entry", async () => {
    const root = await fixture();
    const cacheOptions = { maxCacheBytes: 20_000, maxCacheFiles: 3 };
    const service = new SymbolIndexService(root, new PathSandbox(root), cacheOptions);
    const first = await service.load(200);
    const cacheDirectory = join(root, ".chatgpt", "index", "symbols");
    for (let index = 0; index < 5; index += 1) {
      await writeFile(join(cacheDirectory, `stale-${index}.json`), "{}\n");
    }

    const cached = await service.load(200);
    const cacheFiles = (await readdir(cacheDirectory)).filter((path) => path.endsWith(".json"));

    expect(cached.cache_hit).toBe(true);
    expect(cacheFiles).toHaveLength(cacheOptions.maxCacheFiles);
    expect(cacheFiles).toContain(basename(first.cache_path));
  });
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gpt-symbol-context-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  await mkdir(join(root, "node_modules", "ignored"), { recursive: true });
  await writeFile(join(root, "src", "worker.ts"), [
    "export interface Worker { work(): void }",
    "export class WorkerImpl implements Worker { work(): void {} }",
    "export function helper(): string { return 'source secret marker'; }",
    "export function run(): string { return helper(); }"
  ].join("\n"));
  await writeFile(join(root, "tests", "run.test.ts"), [
    "import { run } from '../src/worker.js';",
    "export function exercise(): string { return run(); }"
  ].join("\n"));
  await writeFile(join(root, "node_modules", "ignored", "hidden.ts"), "export function hidden(): void {}\n");
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "fixture@example.com"], { cwd: root });
  await execFileAsync("git", ["config", "user.name", "Fixture"], { cwd: root });
  await execFileAsync("git", ["add", "src", "tests"], { cwd: root });
  await execFileAsync("git", ["commit", "-qm", "fixture"], { cwd: root });
  return root;
}

async function largeFixture(): Promise<string> {
  const root = await fixture();
  await writeFile(
    join(root, "src", "many.ts"),
    Array.from({ length: 200 }, (_, index) => `export function generated${index}(): number { return ${index}; }`).join("\n")
  );
  return root;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
