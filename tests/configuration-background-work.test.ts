import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, test } from "vitest";
import { createMcpHttpApp } from "../src/runtime/mcp-http-app.js";
import type { CodebaseMemoryClientFactory } from "../src/services/codebase-memory-client.js";
import { CodebaseMemoryIndexService } from "../src/services/codebase-memory-index-service.js";
import { CodeIntelligenceService } from "../src/services/code-intelligence-service.js";
import {
  ConfigurationRevisionStore,
  prepareConfigurationCandidate,
  type EffectiveHotRevision
} from "../src/services/configuration-revision-store.js";

test("keeps queued and running indexing on each root captured at start", async () => {
  const directory = await mkdtemp(join(tmpdir(), "configuration-background-"));
  const previousRoot = join(directory, "previous-root");
  const activeRoot = join(directory, "active-root");
  const configPath = join(directory, "config.json");
  const jobs: Array<() => Promise<void>> = [];
  const indexedRoots: string[] = [];
  const runningJobs: Promise<void>[] = [];
  let previousRootPath = "";
  let activeRootPath = "";
  let pauseNextPreviousIndex = false;
  let pauseNextActiveIndex = false;
  let signalPreviousIndexStarted!: () => void;
  const previousIndexStarted = new Promise<void>((resolve) => { signalPreviousIndexStarted = resolve; });
  let releasePreviousIndex!: () => void;
  const previousIndexRelease = new Promise<void>((resolve) => { releasePreviousIndex = resolve; });
  let signalActiveIndexStarted!: () => void;
  const activeIndexStarted = new Promise<void>((resolve) => { signalActiveIndexStarted = resolve; });
  const clientFactory: CodebaseMemoryClientFactory = async () => ({
    async call(tool, args) {
      if (tool === "list_projects") return { projects: [] };
      if (tool === "index_repository") {
        const repoPath = String(args.repo_path);
        indexedRoots.push(repoPath);
        if (pauseNextPreviousIndex && repoPath === previousRootPath) {
          pauseNextPreviousIndex = false;
          signalPreviousIndexStarted();
          await previousIndexRelease;
        }
        if (pauseNextActiveIndex && repoPath === activeRootPath) {
          pauseNextActiveIndex = false;
          signalActiveIndexStarted();
        }
        return { status: "indexed" };
      }
      throw new Error(`Unexpected provider call: ${tool}`);
    },
    async close() {}
  });

  try {
    await Promise.all([mkdir(previousRoot), mkdir(activeRoot)]);
    previousRootPath = await realpath(previousRoot);
    activeRootPath = await realpath(activeRoot);
    await writeFile(configPath, JSON.stringify(config(previousRoot)));
    const initial = await prepareConfigurationCandidate(await readFile(configPath), configPath);
    const store = new ConfigurationRevisionStore({ configPath, initial });
    const indexer = new CodebaseMemoryIndexService(clientFactory, 100, 1_000, {
      scheduleJob: (job) => { jobs.push(job); }
    });
    const admittedRevision = store.capture();

    const previousRepo = admittedRevision.runtimeContext.registry.get("fixture");
    await expect(indexer.index(previousRepo, "start"))
      .resolves.toMatchObject({ status: "queued" });
    expect(jobs).toHaveLength(1);

    await writeFile(configPath, JSON.stringify(config(activeRoot)));
    const activated = await store.reloadFromFile();
    const activeRepo = activated.effectiveHotRevision.runtimeContext.registry.get("fixture");
    await expect(indexer.index(activeRepo, "start"))
      .resolves.toMatchObject({ status: "queued" });
    expect(jobs).toHaveLength(2);

    await jobs[0]!();
    await jobs[1]!();

    expect(indexedRoots).toEqual([await realpath(previousRoot), await realpath(activeRoot)]);
    await expect(indexer.index(previousRepo, "status")).resolves.toMatchObject({ status: "ready" });
    await expect(indexer.index(activeRepo, "status")).resolves.toMatchObject({ status: "ready" });

    await writeFile(configPath, JSON.stringify(config(previousRoot)));
    const previousRootReactivated = await store.reloadFromFile();
    const runningPreviousRepo = previousRootReactivated.effectiveHotRevision.runtimeContext.registry.get("fixture");
    await expect(indexer.index(runningPreviousRepo, "start")).resolves.toMatchObject({ status: "queued" });
    expect(jobs).toHaveLength(3);

    pauseNextPreviousIndex = true;
    const runningPreviousJob = jobs[2]!();
    runningJobs.push(runningPreviousJob);
    await previousIndexStarted;
    expect(indexedRoots[indexedRoots.length - 1]).toBe(runningPreviousRepo.root);

    await writeFile(configPath, JSON.stringify(config(activeRoot)));
    const activeRootReactivated = await store.reloadFromFile();
    const runningActiveRepo = activeRootReactivated.effectiveHotRevision.runtimeContext.registry.get("fixture");
    await expect(indexer.index(runningActiveRepo, "start")).resolves.toMatchObject({ status: "queued" });
    expect(jobs).toHaveLength(4);

    pauseNextActiveIndex = true;
    const runningActiveJob = jobs[3]!();
    runningJobs.push(runningActiveJob);
    await activeIndexStarted;
    expect(indexedRoots.slice(-2)).toEqual([runningPreviousRepo.root, runningActiveRepo.root]);

    releasePreviousIndex();
    await Promise.all([runningPreviousJob, runningActiveJob]);
    await expect(indexer.index(runningPreviousRepo, "status")).resolves.toMatchObject({ status: "ready" });
    await expect(indexer.index(runningActiveRepo, "status")).resolves.toMatchObject({ status: "ready" });
  } finally {
    releasePreviousIndex();
    await Promise.allSettled(runningJobs);
    await rm(directory, { recursive: true, force: true });
  }
});

test("starts background indexing on the root retained by MCP admission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "configuration-mcp-index-"));
  const previousRoot = join(directory, "previous-root");
  const activeRoot = join(directory, "active-root");
  const configPath = join(directory, "config.json");
  const admission = deferred<EffectiveHotRevision>();
  const releaseAdmission = deferred<void>();
  const releaseJobs = deferred<void>();
  const started = [deferred<{ clientRoot: string; repoPath: unknown }>(), deferred<{ clientRoot: string; repoPath: unknown }>()];
  const closed = [deferred<void>(), deferred<void>()];
  let startCount = 0;
  let holdNextStart = true;
  const codeIntelligence = new CodeIntelligenceService(async (clientRoot) => {
    let jobIndex: number | undefined;
    return {
      async call(tool, args) {
        if (tool === "list_projects") return { projects: [] };
        if (tool !== "index_repository") throw new Error(`Unexpected provider call: ${tool}`);
        jobIndex = startCount++;
        started[jobIndex].resolve({ clientRoot, repoPath: args.repo_path });
        await releaseJobs.promise;
        return { status: "indexed" };
      },
      async close() {
        if (jobIndex !== undefined) closed[jobIndex].resolve();
      }
    };
  }, 100, 1_000);
  const client = new Client({ name: "configuration-index-admission-test", version: "1" });
  const index = (action: "start" | "status", repoId = "fixture") => client.request({
    method: "tools/call", params: { name: "repo_code_index", arguments: { repo_id: repoId, action } }
  }, CallToolResultSchema);
  let httpApp: ReturnType<typeof createMcpHttpApp> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let retainedStart: ReturnType<typeof index> | undefined;

  try {
    await Promise.all([mkdir(previousRoot), mkdir(activeRoot)]);
    const previousPath = await realpath(previousRoot);
    const activePath = await realpath(activeRoot);
    const initialBytes = Buffer.from(JSON.stringify(config(previousRoot)));
    await writeFile(configPath, initialBytes);
    const initial = await prepareConfigurationCandidate(initialBytes, configPath);
    const store = new ConfigurationRevisionStore({ configPath, initial, codeIntelligence });
    httpApp = createMcpHttpApp({
      revisionStore: store,
      maxSessions: 4,
      sessionIdleTtlMs: 60_000,
      afterAdmission: async (revision, request) => {
        const body = request.body as { method?: string; params?: { name?: string; arguments?: { action?: string } } };
        if (!holdNextStart || body.method !== "tools/call" || body.params?.name !== "repo_code_index" ||
            body.params.arguments?.action !== "start") return;
        holdNextStart = false;
        admission.resolve(revision);
        await releaseAdmission.promise;
      }
    });
    const httpServer = createServer(httpApp.app);
    server = httpServer;
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as AddressInfo;
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const originalRevision = store.capture();
    retainedStart = index("start");
    const admitted = await Promise.race([
      admission.promise,
      retainedStart.then(() => { throw new Error("The retained index call completed before the admission barrier."); })
    ]);
    expect(admitted).toBe(originalRevision);
    expect(startCount).toBe(0);

    await writeFile(configPath, JSON.stringify(config(activeRoot, "replacement")));
    const activated = await httpApp.reloadConfiguration();
    expect(activated.effectiveHotRevision.generation).toBe(originalRevision.generation + 1);
    expect((await index("start")).structuredContent).toMatchObject({
      ok: false, error: { code: "UNKNOWN_REPO" }
    });
    expect(startCount).toBe(0);
    releaseAdmission.resolve();
    expect((await retainedStart).structuredContent).toMatchObject({ ok: true, status: "queued" });
    expect(await started[0].promise).toEqual({ clientRoot: previousPath, repoPath: previousPath });

    expect((await index("status", "replacement")).structuredContent).toMatchObject({ ok: true, status: "index_required" });
    expect((await index("start", "replacement")).structuredContent).toMatchObject({ ok: true, status: "queued" });
    expect(await started[1].promise).toEqual({ clientRoot: activePath, repoPath: activePath });
    expect((await index("status", "replacement")).structuredContent).toMatchObject({ ok: true, status: "running" });

    releaseJobs.resolve();
    await Promise.all(closed.map(({ promise }) => promise));
    expect((await index("status", "replacement")).structuredContent).toMatchObject({ ok: true, status: "ready" });

    await writeFile(configPath, JSON.stringify(config(previousRoot)));
    await httpApp.reloadConfiguration();
    expect((await index("status")).structuredContent).toMatchObject({ ok: true, status: "ready" });
    expect(startCount).toBe(2);
  } finally {
    releaseAdmission.resolve();
    releaseJobs.resolve();
    await client.close().catch(() => undefined);
    if (retainedStart) await Promise.allSettled([retainedStart]);
    await Promise.all(closed.slice(0, startCount).map(({ promise }) => promise));
    server?.closeAllConnections();
    if (server?.listening) {
      const listeningServer = server;
      await new Promise<void>((resolve) => listeningServer.close(() => resolve()));
    }
    await httpApp?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function config(root: string, repoId = "fixture") {
  return {
    repos: [{ repo_id: repoId, display_name: "Fixture", root, allow_non_git: true }],
    limits: {}
  };
}
