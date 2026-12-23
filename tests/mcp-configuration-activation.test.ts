import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { createConfigurationSourceIdentity } from "../src/config/config-source-identity.js";
import { createConfigurationAdminController } from "../src/runtime/configuration-admin-controller.js";
import { startConfigurationAdminHost } from "../src/runtime/configuration-admin-host.js";
import { parseAdminRequest, type ConfigurationAdminResponse } from "../src/runtime/configuration-admin-protocol.js";
import { createMcpHttpApp } from "../src/runtime/mcp-http-app.js";
import { ConfigurationRevisionStore, prepareConfigurationCandidate } from "../src/services/configuration-revision-store.js";
import type { ConfigurationRevisionStoreOptions, EffectiveHotRevision } from "../src/services/configuration-revision-store.js";
import type { CodeIntelligenceService } from "../src/services/code-intelligence-service.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { DELEGATION_V3_FIXTURE_RUN_ID, technicalTaskInput } from "./fixtures/delegation-v3-fixtures.js";
import { writeV3Result } from "./fixtures/delegation-v3-run-fixture.js";

const { requireAdmittedRuntimeContextSpy } = vi.hoisted(() => ({
  requireAdmittedRuntimeContextSpy: vi.fn()
}));

vi.mock("../src/runtime/admitted-runtime-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/admitted-runtime-context.js")>();
  requireAdmittedRuntimeContextSpy.mockImplementation(actual.requireAdmittedRuntimeContext);
  return { ...actual, requireAdmittedRuntimeContext: requireAdmittedRuntimeContextSpy };
});

test("keeps one HTTP session while connection setup skips context lookup and requests use admitted revisions", async () => {
  const fixture = await createFixture();
  const heldAdmission = deferred<EffectiveHotRevision>();
  const releaseHeldAdmission = deferred<void>();
  const heldWriteAdmission = deferred<EffectiveHotRevision>();
  const releaseHeldWrite = deferred<void>();
  const heldRemovalRead = deferred<EffectiveHotRevision>();
  const releaseRemovalRead = deferred<void>();
  let holdRemovalRead = false;
  let holdNextOldRootRead = true;
  let holdNextAddedRootWrite = false;

  const initialRevision = fixture.store.capture();
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 8,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (revision, request) => {
      const body = request.body as {
        method?: string;
        params?: { name?: string; arguments?: { path?: string } };
      };
      if (holdNextOldRootRead && body.method === "tools/call" &&
          body.params?.name === "repo_fetch_file" && body.params.arguments?.path === "marker.txt") {
        holdNextOldRootRead = false;
        heldAdmission.resolve(revision);
        await releaseHeldAdmission.promise;
      }
      if (holdRemovalRead && body.method === "tools/call" &&
          body.params?.name === "repo_fetch_file" && body.params.arguments?.path === "marker.txt") {
        holdRemovalRead = false;
        heldRemovalRead.resolve(revision);
        await releaseRemovalRead.promise;
      }
      if (holdNextAddedRootWrite && body.method === "tools/call" &&
          body.params?.name === "repo_write_file" && body.params.arguments?.path === "written.txt") {
        holdNextAddedRootWrite = false;
        heldWriteAdmission.resolve(revision);
        await releaseHeldWrite.promise;
      }
    }
  });
  const server = createServer(httpApp.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
  const client = new Client({ name: "configuration-revision-test", version: "1" });

  try {
    await client.connect(transport);
    expect(requireAdmittedRuntimeContextSpy).not.toHaveBeenCalled();
    const toolsBefore = (await client.listTools()).tools;
    expect(requireAdmittedRuntimeContextSpy).not.toHaveBeenCalled();
    const activateCandidate = async (repos: ReturnType<typeof repository>[]) => {
      await fixture.writeCandidate(repos);
      await httpApp.reloadConfiguration();
    };

    const oldRootRead = callRawTool(client, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
    const admittedA = await heldAdmission.promise;
    expect(admittedA).toBe(initialRevision);

    await activateCandidate([repository("fixture", fixture.newRoot, false)]);
    const admittedBResult = await callRawTool(client, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
    expect(JSON.stringify(admittedBResult)).toContain("marker from new root");
    expect(fixture.store.capture().generation).toBe(initialRevision.generation + 1);

    releaseHeldAdmission.resolve();
    const admittedAResult = await oldRootRead;
    expect(JSON.stringify(admittedAResult)).toContain("marker from old root");
    expect(requireAdmittedRuntimeContextSpy).toHaveBeenCalled();

    const rootsAfterRebind = await callRawTool(client, "repo_list_roots", {});
    const listedRoots = rootsAfterRebind.structuredContent as { repos: Array<{ root: string }> };
    const rootPaths = listedRoots.repos.map(({ root }) => root);
    expect(rootPaths).toContain(await realpath(fixture.newRoot));
    expect(rootPaths).not.toContain(await realpath(fixture.oldRoot));

    const historicalArtifact = join(fixture.newRoot, ".chatgpt", "runs", "past", "prompt.md");
    await expect(access(historicalArtifact)).rejects.toMatchObject({ code: "ENOENT" });
    const historicalRead = await callRawTool(client, "repo_fetch_file", {
      repo_id: "fixture", path: ".chatgpt/runs/past/prompt.md"
    });
    expect(historicalRead.isError).toBe(true);

    holdRemovalRead = true;
    const revisionBeforeRemoval = fixture.store.capture();
    const retainedRead = callRawTool(client, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
    expect(await heldRemovalRead.promise).toBe(revisionBeforeRemoval);

    await activateCandidate([]);
    const removedRootRead = await callRawTool(client, "repo_fetch_file", {
      repo_id: "fixture", path: "marker.txt"
    });
    expect(removedRootRead.structuredContent).toMatchObject({ ok: false, error: { code: "UNKNOWN_REPO" } });

    releaseRemovalRead.resolve();
    expect((await retainedRead).structuredContent).toMatchObject({ text: "marker from new root" });

    await activateCandidate([repository("added", fixture.addedRoot, false)]);
    const addedRoots = await callRawTool(client, "repo_list_roots", {});
    expect(JSON.stringify(addedRoots)).toContain("added");
    const deniedWrite = await callRawTool(client, "repo_write_file", {
      repo_id: "added", path: "written.txt", content: "denied"
    });
    expect(deniedWrite.isError).toBe(true);
    await expect(readFile(join(fixture.addedRoot, "written.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    await activateCandidate([repository("added", fixture.addedRoot, true)]);
    holdNextAddedRootWrite = true;
    const admittedWrite = callRawTool(client, "repo_write_file", {
      repo_id: "added", path: "written.txt", content: "allowed"
    });
    const admittedWriteRevision = await heldWriteAdmission.promise;
    expect(admittedWriteRevision).toBe(fixture.store.capture());

    await activateCandidate([repository("added", fixture.addedRoot, false)]);
    const deniedAfterWriteDowngrade = await callRawTool(client, "repo_write_file", {
      repo_id: "added", path: "written.txt", content: "denied after downgrade"
    });
    expect(deniedAfterWriteDowngrade.structuredContent).toMatchObject({
      ok: false,
      error: { code: "WRITE_DISABLED" }
    });

    releaseHeldWrite.resolve();
    const admittedWriteResult = await admittedWrite;
    expect(admittedWriteResult.isError).not.toBe(true);
    expect(await readFile(join(fixture.addedRoot, "written.txt"), "utf8")).toBe("allowed");

    const cleanupRelativePath = ".chatgpt/tool-tests/preserved.txt";
    const cleanupFilePath = join(fixture.addedRoot, cleanupRelativePath);
    await mkdir(join(fixture.addedRoot, ".chatgpt", "tool-tests"), { recursive: true });
    await writeFile(cleanupFilePath, "keep this fixture intact");
    const cleanupBaselineRepo = fixture.store.capture().runtimeContext.registry.get("added");
    const cleanupScope = {
      root: cleanupBaselineRepo.root,
      writes: cleanupBaselineRepo.writes,
      operationsEnabled: cleanupBaselineRepo.operations?.enabled,
      cleanupAllowedGlobs: cleanupBaselineRepo.operations?.cleanup_allowed_globs
    };
    const cleanupDryRun = () => callRawTool(client, "repo_cleanup_paths", {
      repo_id: "added", paths: [cleanupRelativePath], dry_run: true
    });

    const initialCleanupDryRun = await cleanupDryRun();
    expect(initialCleanupDryRun.structuredContent).toMatchObject({
      ok: true,
      dry_run: true,
      deleted: [{ path: cleanupRelativePath }]
    });
    expect(await readFile(cleanupFilePath, "utf8")).toBe("keep this fixture intact");

    await activateCandidate([repository("added", fixture.addedRoot, false, false)]);
    const cleanupDisabledRepo = fixture.store.capture().runtimeContext.registry.get("added");
    expect(cleanupDisabledRepo.root).toBe(cleanupScope.root);
    expect(cleanupDisabledRepo.writes).toEqual(cleanupScope.writes);
    expect(cleanupDisabledRepo.operations?.enabled).toBe(cleanupScope.operationsEnabled);
    expect(cleanupDisabledRepo.operations?.cleanup_enabled).toBe(false);
    expect(cleanupDisabledRepo.operations?.cleanup_allowed_globs).toEqual(cleanupScope.cleanupAllowedGlobs);
    const disabledCleanup = await cleanupDryRun();
    expect(disabledCleanup.structuredContent).toMatchObject({
      ok: false,
      error: { code: "CLEANUP_DISABLED" }
    });
    expect(await readFile(cleanupFilePath, "utf8")).toBe("keep this fixture intact");

    await activateCandidate([repository("added", fixture.addedRoot, false, true)]);
    const cleanupUpgradedRepo = fixture.store.capture().runtimeContext.registry.get("added");
    expect(cleanupUpgradedRepo.root).toBe(cleanupScope.root);
    expect(cleanupUpgradedRepo.writes).toEqual(cleanupScope.writes);
    expect(cleanupUpgradedRepo.operations?.enabled).toBe(cleanupScope.operationsEnabled);
    expect(cleanupUpgradedRepo.operations?.cleanup_enabled).toBe(true);
    expect(cleanupUpgradedRepo.operations?.cleanup_allowed_globs).toEqual(cleanupScope.cleanupAllowedGlobs);
    const upgradedCleanupDryRun = await cleanupDryRun();
    expect(upgradedCleanupDryRun.structuredContent).toMatchObject({
      ok: true,
      dry_run: true,
      deleted: [{ path: cleanupRelativePath }]
    });
    expect(await readFile(cleanupFilePath, "utf8")).toBe("keep this fixture intact");

    expect((await client.listTools()).tools).toEqual(toolsBefore);
  } finally {
    releaseHeldAdmission.resolve();
    releaseRemovalRead.resolve();
    releaseHeldWrite.resolve();
    await client.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test("serves MCP reads during FIFO reload validation", async () => {
  const validations = [deferred<string>(), deferred<string>()];
  const releases = [deferred<void>(), deferred<void>()];
  const reads: string[] = [];
  let validationIndex = 0;
  const fixture = await createFixture({
    reloadHooks: {
      readCandidateBytes: async (path) => {
        const bytes = await readFile(path);
        reads.push(createHash("sha256").update(bytes).digest("hex"));
        return bytes;
      },
      prepareCandidate: async (bytes, path) => {
        const index = validationIndex++;
        validations[index].resolve(createHash("sha256").update(bytes).digest("hex"));
        await releases[index].promise;
        return prepareConfigurationCandidate(bytes, path);
      }
    }
  });
  const httpApp = createMcpHttpApp({ revisionStore: fixture.store, maxSessions: 4, sessionIdleTtlMs: 60_000 });
  const server = createServer(httpApp.app);
  const client = new Client({ name: "configuration-fifo-test", version: "1" });
  const reloads: Array<ReturnType<typeof httpApp.reloadConfiguration>> = [];
  const reload = () => {
    const pending = httpApp.reloadConfiguration();
    reloads.push(pending);
    void pending.catch(() => undefined);
    return pending;
  };
  const readMarker = () => callRawTool(client, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
  const writeCandidate = async (root: string) => {
    await fixture.writeCandidate([repository("fixture", root, true)]);
    return createHash("sha256").update(await readFile(fixture.configPath)).digest("hex");
  };

  try {
    await writeFile(join(fixture.addedRoot, "marker.txt"), "marker from added root");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    const initialRevision = fixture.store.capture();

    const firstFingerprint = await writeCandidate(fixture.newRoot);
    const firstReload = reload();
    expect(await validations[0].promise).toBe(firstFingerprint);

    const secondFingerprint = await writeCandidate(fixture.addedRoot);
    const secondReload = reload();
    expect((await readMarker()).structuredContent).toMatchObject({ text: "marker from old root" });
    expect(reads).toEqual([firstFingerprint]);
    expect(fixture.store.capture()).toBe(initialRevision);

    releases[0].resolve();
    const first = await firstReload;
    expect(first.acceptedCandidate.sourceSha256).toBe(firstFingerprint);
    expect(first.effectiveHotRevision.generation).toBe(initialRevision.generation + 1);
    expect(await validations[1].promise).toBe(secondFingerprint);

    expect((await readMarker()).structuredContent).toMatchObject({ text: "marker from new root" });
    expect(reads).toEqual([firstFingerprint, secondFingerprint]);
    expect(fixture.store.capture()).toBe(first.effectiveHotRevision);

    releases[1].resolve();
    const second = await secondReload;
    expect(second.acceptedCandidate.sourceSha256).toBe(secondFingerprint);
    expect(second.effectiveHotRevision.generation).toBe(initialRevision.generation + 2);
    expect((await readMarker()).structuredContent).toMatchObject({ text: "marker from added root" });
  } finally {
    for (const release of releases) release.resolve();
    await Promise.allSettled(reloads);
    await client.close().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 15_000);

test("serves the published snapshot after an administrative reload acknowledgement", async () => {
  const fixture = await createFixture();
  const sourceIdentity = createConfigurationSourceIdentity(fixture.configPath, process.cwd());
  const instanceId = "88888888-8888-4888-8888-888888888888";
  const httpApp = createMcpHttpApp({ revisionStore: fixture.store, maxSessions: 4, sessionIdleTtlMs: 60_000 });
  const controller = createConfigurationAdminController({
    serverPid: process.pid,
    instanceId,
    sourceIdentity,
    revisionStore: fixture.store
  });
  const server = createServer(httpApp.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
  const client = new Client({ name: "configuration-admin-revision-test", version: "1" });

  try {
    await client.connect(transport);
    await fixture.writeCandidate([repository("fixture", fixture.newRoot, false)]);
    const acceptedBytes = await readFile(fixture.configPath);
    const response = await controller.handle({
      protocol_version: 1,
      request_id: "99999999-9999-4999-8999-999999999999",
      operation: "reload",
      expected_server_pid: process.pid,
      expected_instance_id: instanceId,
      expected_source_identity: sourceIdentity
    });

    expect(response).toMatchObject({
      outcome: "published",
      effective_generation: 2,
      accepted_source_sha256: createHash("sha256").update(acceptedBytes).digest("hex")
    });

    const rootsResult = await callRawTool(client, "repo_list_roots", {});
    const roots = rootsResult.structuredContent as { repos: Array<{ root: string }> };
    const rootPaths = roots.repos.map(({ root }) => root);
    expect(rootPaths).toContain(await realpath(fixture.newRoot));
    expect(rootPaths).not.toContain(await realpath(fixture.oldRoot));
  } finally {
    await client.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 15_000);

test("production CLI recovers a lost reload response and reports restart-only state over real IPC", async () => {
  const startupSettings = codeIntelligenceSettings();
  const codeIntelligenceService = {} as CodeIntelligenceService;
  const fixture = await createFixture({
    codeIntelligence: startupSettings,
    codeIntelligenceService
  });
  const publication = deferred<ConfigurationAdminResponse>();
  let ipcDirectory: string | undefined;
  let localAppData: string | undefined;
  let httpApp: ReturnType<typeof createMcpHttpApp> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let client: Client | undefined;
  let adminHost: Awaited<ReturnType<typeof startConfigurationAdminHost>> | undefined;
  let dropNextPublishedResponse = true;

  try {
    if (process.platform === "win32") {
      const profile = process.env.USERPROFILE;
      if (!profile) throw new Error("Windows acceptance tests require USERPROFILE.");
      localAppData = await mkdtemp(join(profile, "gpt-repo-admin-e2e-"));
      vi.stubEnv("LOCALAPPDATA", localAppData);
      vi.stubEnv("GPT_REPO_ADMIN_TEST_HELPER", "1");
    } else {
      ipcDirectory = await mkdtemp(join("/tmp", "gpt-admin-"));
      await chmod(ipcDirectory, 0o700);
      vi.stubEnv("GPT_REPO_TEST_BUILT_SERVER", "1");
      vi.stubEnv("GPT_REPO_ADMIN_TEST_DIRECTORY", ipcDirectory);
    }
    const cliPath = join(process.cwd(), "dist", "cli", "connect-gpt.js");
    await access(cliPath);
    const sourceIdentity = createConfigurationSourceIdentity(fixture.configPath, process.cwd());
    if (sourceIdentity.status !== "available") throw new Error("The test configuration source must be available.");
    const sourceLabel = `${sourceIdentity.platform}:${sourceIdentity.path}`;
    const instanceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    httpApp = createMcpHttpApp({ revisionStore: fixture.store, maxSessions: 4, sessionIdleTtlMs: 60_000 });
    let helperPid: number | undefined;
    const controller = createConfigurationAdminController({
      serverPid: process.pid,
      helperPid: () => helperPid,
      instanceId,
      sourceIdentity,
      revisionStore: fixture.store
    });
    adminHost = await startConfigurationAdminHost({
      serverPid: process.pid,
      instanceId,
      onHelperPid: (pid) => { helperPid = pid; },
      handle: async (value) => {
        const request = parseAdminRequest(value);
        const response = await controller.handle(request);
        if (dropNextPublishedResponse && request.operation === "reload"
          && response.operation === "reload_result" && response.outcome === "published") {
          dropNextPublishedResponse = false;
          publication.resolve(response);
          throw new Error("The test host drops the published reload response.");
        }
        return response;
      }
    });
    const httpServer = createServer(httpApp.app);
    server = httpServer;
    const mcpClient = new Client({ name: "configuration-admin-recovery-test", version: "1" });
    client = mcpClient;

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as AddressInfo;
    await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    const rootsBefore = await callRawTool(mcpClient, "repo_list_roots", {});
    expect(JSON.stringify(rootsBefore)).toContain("old-root");
    const expectStatusOutput = (
      result: Awaited<ReturnType<typeof runBuiltCli>>,
      values: {
        fingerprint: string;
        acceptedFields: string;
        initializedFields: string;
        pendingFields: string;
      }
    ) => {
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.stdout.trimEnd().split(/\r?\n/)).toEqual([
        `Server PID: ${process.pid}`,
        `Source: ${sourceLabel}`,
        `Accepted candidate: sha256=${values.fingerprint} repositories=1 restart_fields=${values.acceptedFields}`,
        `Saved file: valid sha256=${values.fingerprint} matches_accepted=true repositories=1 restart_fields=${values.acceptedFields}`,
        "Effective hot revision: generation=2 repositories=1",
        `Initialized restart fields: ${values.initializedFields}`,
        `Pending restart fields: ${values.pendingFields}`,
        "Last reload outcome: accepted"
      ]);
    };

    await fixture.writeCandidate([repository("fixture", fixture.newRoot, false)], startupSettings);
    const acceptedBytes = await readFile(fixture.configPath);
    const reloadPromise = runBuiltCli(["--config", fixture.configPath, "config", "reload"], createCliEnvironment(ipcDirectory, localAppData));
    const response = await publication.promise;
    const reloadResult = await reloadPromise;
    expect(response).toMatchObject({
      outcome: "published",
      effective_generation: 2,
      accepted_source_sha256: createHash("sha256").update(acceptedBytes).digest("hex")
    });
    expect(reloadResult.code).toBe(1);
    expect(reloadResult.stderr).toContain("Configuration reload outcome is indeterminate");
    expect(await readFile(fixture.configPath)).toEqual(acceptedBytes);
    expect(fixture.store.getState()).toMatchObject({
      acceptedCandidate: { sourceSha256: createHash("sha256").update(acceptedBytes).digest("hex") },
      effectiveHotRevision: { generation: 2 },
      lastReloadOutcome: "accepted"
    });

    const rootsAfterIndeterminateReload = await callRawTool(mcpClient, "repo_fetch_file", {
      repo_id: "fixture",
      path: "marker.txt"
    });
    expect(rootsAfterIndeterminateReload.isError).not.toBe(true);
    expect(JSON.stringify(rootsAfterIndeterminateReload)).toContain("marker from new root");
    expect(JSON.stringify(rootsAfterIndeterminateReload)).not.toContain("marker from old root");

    const cliEnv = createCliEnvironment(ipcDirectory, localAppData);
    const statusResult = await runBuiltCli([
      "--config", fixture.configPath, "config", "status", "--instance", String(process.pid)
    ], cliEnv);
    const initializedFields = "executable,index_timeout_ms,provider,query_timeout_ms";
    expectStatusOutput(statusResult, {
      fingerprint: createHash("sha256").update(acceptedBytes).digest("hex"),
      acceptedFields: initializedFields,
      initializedFields,
      pendingFields: "none"
    });

    let previousFingerprint = createHash("sha256").update(acceptedBytes).digest("hex");
    const initializedEffectiveRevision = fixture.store.getState().effectiveHotRevision;
    const executableMutation = candidateWithFingerprintSubstring((attempt) => {
      const settings = {
        ...startupSettings,
        executable: join(fixture.directory, `private-code-indexer-${attempt}`)
      };
      return {
        bytes: serializeCandidate([repository("fixture", fixture.newRoot, false)], settings),
        value: settings
      };
    }, "3000");
    const restartMutations: Array<{
      field: string;
      settings: ReturnType<typeof codeIntelligenceSettings>;
      expectedFingerprint?: string;
    }> = [
      {
        field: "executable",
        settings: executableMutation.value,
        expectedFingerprint: executableMutation.fingerprint
      },
      {
        field: "index_timeout_ms",
        settings: { ...startupSettings, index_timeout_ms: 1_799_999 }
      },
      {
        field: "query_timeout_ms",
        settings: { ...startupSettings, query_timeout_ms: 4_123 }
      }
    ];

    for (const mutation of restartMutations) {
      await fixture.writeCandidate([repository("fixture", fixture.newRoot, false)], mutation.settings);
      const candidateBytes = await readFile(fixture.configPath);
      const candidateFingerprint = createHash("sha256").update(candidateBytes).digest("hex");
      expect(candidateFingerprint).not.toBe(previousFingerprint);
      if (mutation.expectedFingerprint) {
        expect(candidateFingerprint).toBe(mutation.expectedFingerprint);
        expect(candidateFingerprint).toContain("3000");
      }

      const reloadStatus = await runBuiltCli([
        "--config", fixture.configPath, "config", "reload"
      ], cliEnv);
      expect(reloadStatus.code).toBe(0);
      expect(fixture.store.getState()).toMatchObject({
        acceptedCandidate: { sourceSha256: candidateFingerprint },
        effectiveHotRevision: { generation: 2, runtimeContext: { codeIntelligence: codeIntelligenceService } }
      });
      expect(fixture.store.getState().effectiveHotRevision).toBe(initializedEffectiveRevision);
      expect(fixture.store.getState().effectiveHotRevision.runtimeContext.codeIntelligence).toBe(codeIntelligenceService);

      const observedStatus = await runBuiltCli([
        "--config", fixture.configPath, "config", "status", "--instance", String(process.pid)
      ], cliEnv);
      expectStatusOutput(observedStatus, {
        fingerprint: candidateFingerprint,
        acceptedFields: initializedFields,
        initializedFields,
        pendingFields: mutation.field
      });
      previousFingerprint = candidateFingerprint;
    }

    await fixture.writeCandidate([repository("fixture", fixture.newRoot, false)]);
    const removedSectionBytes = await readFile(fixture.configPath);
    const removedSectionFingerprint = createHash("sha256").update(removedSectionBytes).digest("hex");
    const removalReload = await runBuiltCli(["--config", fixture.configPath, "config", "reload"], cliEnv);
    expect(removalReload.code).toBe(0);
    expect(removedSectionFingerprint).not.toBe(previousFingerprint);
    expect(fixture.store.getState()).toMatchObject({
      acceptedCandidate: { sourceSha256: removedSectionFingerprint },
      effectiveHotRevision: { generation: 2, runtimeContext: { codeIntelligence: codeIntelligenceService } }
    });
    expect(fixture.store.getState().effectiveHotRevision).toBe(initializedEffectiveRevision);
    const removedSectionStatus = await runBuiltCli([
      "--config", fixture.configPath, "config", "status", "--instance", String(process.pid)
    ], cliEnv);
    expectStatusOutput(removedSectionStatus, {
      fingerprint: removedSectionFingerprint,
      acceptedFields: "none",
      initializedFields,
      pendingFields: initializedFields
    });

    await fixture.writeCandidate([repository("fixture", fixture.newRoot, false)], startupSettings);
    const restoredBytes = await readFile(fixture.configPath);
    const restoredFingerprint = createHash("sha256").update(restoredBytes).digest("hex");
    const restorationReload = await runBuiltCli(["--config", fixture.configPath, "config", "reload"], cliEnv);
    expect(restorationReload.code).toBe(0);
    expect(restoredFingerprint).not.toBe(removedSectionFingerprint);
    const restoredStatus = await runBuiltCli([
      "--config", fixture.configPath, "config", "status", "--instance", String(process.pid)
    ], cliEnv);
    expectStatusOutput(restoredStatus, {
      fingerprint: restoredFingerprint,
      acceptedFields: initializedFields,
      initializedFields,
      pendingFields: "none"
    });
    expect(fixture.store.getState()).toMatchObject({
      acceptedCandidate: { sourceSha256: restoredFingerprint },
      effectiveHotRevision: { generation: 2, runtimeContext: { codeIntelligence: codeIntelligenceService } }
    });
    expect(fixture.store.getState().effectiveHotRevision).toBe(initializedEffectiveRevision);

    const rootsResult = await callRawTool(mcpClient, "repo_list_roots", {});
    const roots = rootsResult.structuredContent as { repos: Array<{ root: string }> };
    const rootPaths = roots.repos.map(({ root }) => root);
    expect(rootPaths).toContain(await realpath(fixture.newRoot));
    expect(rootPaths).not.toContain(await realpath(fixture.oldRoot));
  } finally {
    await client?.close().catch(() => undefined);
    server?.closeAllConnections();
    try {
      const httpServer = server;
      if (httpServer) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    } finally {
      try {
        if (adminHost) await adminHost.close();
      } finally {
        try {
            if (httpApp) await httpApp.dispose();
        } finally {
          try {
            if (ipcDirectory) await rm(ipcDirectory, { recursive: true, force: true });
          } finally {
            try {
              if (localAppData) await rm(localAppData, { recursive: true, force: true });
            } finally {
              vi.unstubAllEnvs();
              await rm(fixture.directory, { recursive: true, force: true });
            }
          }
        }
      }
    }
  }
}, 30_000);

test("uses admitted search, diff, and Git review budgets across activation in one MCP session", async () => {
  const oldLimits: TestRuntimeLimits = { max_search_results: 120, max_diff_bytes: 240_000 };
  const newLimits: TestRuntimeLimits = { max_search_results: 150, max_diff_bytes: 450_000 };
  const fixture = await createFixture({ limits: oldLimits });
  const heldKeys = new Set(["repo_search", "repo_task_inventory", "repo_git_diff", "repo_git_review"]);
  const admissions = new Map([...heldKeys].map((key) => [key, deferred<EffectiveHotRevision>()] as const));
  const releases = new Map([...heldKeys].map((key) => [key, deferred<void>()] as const));
  const held = new Set<string>();
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 8,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (revision, request) => {
      const body = request.body as { method?: string; params?: { name?: string } };
      if (body.method !== "tools/call") return;
      const name = body.params?.name;
      if (!name || !heldKeys.has(name) || held.has(name)) return;
      held.add(name);
      admissions.get(name)?.resolve(revision);
      await releases.get(name)?.promise;
    }
  });
  const server = createServer(httpApp.app);
  let client: Client | undefined;

  try {
    const root = fixture.oldRoot;
    const searchLines = Array.from({ length: 170 }, (_, index) => `activation_marker ${index}`);
    const taskLines = Array.from({ length: 170 }, (_, index) => `- [ ] activation task ${index}`);
    await Promise.all([
      writeFile(join(root, "search.txt"), searchLines.join("\n")),
      writeFile(join(root, "tasks.md"), taskLines.join("\n")),
      writeFile(join(root, "diff-complete.txt"), "baseline\n"),
      writeFile(join(root, "diff-over-cap.txt"), "baseline\n")
    ]);
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: root, stdio: "ignore" });
    await Promise.all([
      writeFile(join(root, "diff-complete.txt"), `${"a".repeat(400_000)}\n`),
      writeFile(join(root, "diff-over-cap.txt"), `${"b".repeat(600_000)}\n`)
    ]);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "effective-search-diff-activation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const initialRevision = fixture.store.capture();
    const oldSearchPromise = callRawTool(client, "repo_search", {
      repo_id: "fixture", query: "activation_marker", max_results: 170
    });
    const oldInventoryPromise = callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", max_results: 170
    });
    const oldDiffPromise = callRawTool(client, "repo_git_diff", {
      repo_id: "fixture", paths: ["diff-complete.txt"], max_bytes: 500_000
    });
    const review = (paths: string[]) => callRawTool(client!, "repo_git_review", { repo_id: "fixture", paths });
    const oldReviewPromise = review(["diff-complete.txt"]);
    const admitted = await Promise.all([...admissions.values()].map(({ promise }) => promise));
    expect(admitted.every((revision) => revision === initialRevision)).toBe(true);

    await fixture.writeCandidate([repository("fixture", root, true)], undefined, newLimits);
    const activatedRevision = await fixture.store.reloadFromFile();
    expect(activatedRevision.effectiveHotRevision.generation).toBe(initialRevision.generation + 1);
    for (const release of releases.values()) release.resolve();

    const [oldSearchResponse, oldInventoryResponse, oldDiffResponse, oldReviewResponse] = await Promise.all([
      oldSearchPromise, oldInventoryPromise, oldDiffPromise, oldReviewPromise
    ]);
    const oldSearch = oldSearchResponse.structuredContent as { matched_count: number; returned_count: number; truncated: boolean };
    const oldInventory = oldInventoryResponse.structuredContent as { matched_count: number; returned_count: number; truncated: boolean };
    const oldDiff = oldDiffResponse.structuredContent as { truncated: boolean; warnings: string[] };
    expect(oldSearch).toMatchObject({ matched_count: 170, returned_count: 120, truncated: true });
    expect(oldInventory).toMatchObject({ matched_count: 170, returned_count: 120, truncated: true });
    expect(oldDiff.truncated).toBe(true);
    expect(oldDiff.warnings).toContain("Diff content truncated by max_bytes (240000); Git completed successfully.");
    expect(oldReviewResponse.structuredContent).toMatchObject({
      ok: true,
      diff_summary: { file_count: 1, truncated: true },
      recommendation: {
        ready_to_stage: false,
        recommended_stage_paths: [],
        warnings: expect.arrayContaining([
          "GIT_DIFF_BYTE_LIMIT_REACHED",
          "Diff content truncated by max_bytes (240000); Git completed successfully."
        ])
      }
    });

    const completeReview = await review(["diff-complete.txt"]);
    expect(completeReview.structuredContent).toMatchObject({
      ok: true,
      diff_summary: { file_count: 1, truncated: false, files: [{ path: "diff-complete.txt", hunk_count: 1 }] }
    });
    const cappedReview = await review(["diff-over-cap.txt"]);
    expect(cappedReview.structuredContent).toMatchObject({
      ok: true,
      diff_summary: { file_count: 1, truncated: true },
      recommendation: {
        warnings: expect.arrayContaining([
          "GIT_DIFF_BYTE_LIMIT_REACHED",
          "Diff content truncated by max_bytes (450000); Git completed successfully."
        ])
      }
    });

    const newSearchResponse = await callRawTool(client, "repo_search", {
      repo_id: "fixture", query: "activation_marker", max_results: 170
    });
    const newSearch = newSearchResponse.structuredContent as { matched_count: number; returned_count: number; truncated: boolean };
    expect(newSearch).toMatchObject({ matched_count: 170, returned_count: 150, truncated: true });

    const narrowSearchResponse = await callRawTool(client, "repo_search", {
      repo_id: "fixture", query: "activation_marker", max_results: 85
    });
    expect((narrowSearchResponse.structuredContent as { returned_count: number }).returned_count).toBe(85);

    const newInventoryResponse = await callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", max_results: 170
    });
    const newInventory = newInventoryResponse.structuredContent as { matched_count: number; returned_count: number; truncated: boolean };
    expect(newInventory).toMatchObject({ matched_count: 170, returned_count: 150, truncated: true });

    const narrowInventoryResponse = await callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", max_results: 85
    });
    expect((narrowInventoryResponse.structuredContent as { returned_count: number }).returned_count).toBe(85);

    const completeDiffResponse = await callRawTool(client, "repo_git_diff", {
      repo_id: "fixture", paths: ["diff-complete.txt"], max_bytes: 500_000
    });
    const completeDiff = completeDiffResponse.structuredContent as { truncated: boolean; truncation_reason?: string };
    expect(completeDiff.truncated).toBe(false);
    expect(completeDiff.truncation_reason).toBeUndefined();

    const cappedDiffResponse = await callRawTool(client, "repo_git_diff", {
      repo_id: "fixture", paths: ["diff-over-cap.txt"], max_bytes: 700_000
    });
    const cappedDiff = cappedDiffResponse.structuredContent as { truncated: boolean; warnings: string[] };
    expect(cappedDiff.truncated).toBe(true);
    expect(cappedDiff.warnings).toContain("Diff content truncated by max_bytes (450000); Git completed successfully.");

    const narrowDiffResponse = await callRawTool(client, "repo_git_diff", {
      repo_id: "fixture", paths: ["diff-complete.txt"], max_bytes: 100_000
    });
    const narrowDiff = narrowDiffResponse.structuredContent as { truncated: boolean; warnings: string[] };
    expect(narrowDiff.truncated).toBe(true);
    expect(narrowDiff.warnings).toContain("Diff content truncated by max_bytes (100000); Git completed successfully.");
  } finally {
    for (const release of releases.values()) release.resolve();
    await client?.close().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 30_000);

test("uses admitted task inventory byte and file limits across configuration activation", async () => {
  const fixture = await createFixture({ limits: { max_tree_entries: 5_000 } });
  const admission = deferred<EffectiveHotRevision>();
  const release = deferred<void>();
  let held = false;
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 8,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (revision, request) => {
      const body = request.body as { method?: string; params?: { name?: string } };
      if (body.method !== "tools/call" || body.params?.name !== "repo_task_inventory" || held) return;
      held = true;
      admission.resolve(revision);
      await release.promise;
    }
  });
  const server = createServer(httpApp.app);
  let client: Client | undefined;

  try {
    const filesDirectory = join(fixture.oldRoot, "tasks");
    await mkdir(filesDirectory);
    const fileCount = 5_002;
    for (let start = 0; start < fileCount; start += 100) {
      await Promise.all(Array.from({ length: Math.min(100, fileCount - start) }, (_, offset) => {
        const index = start + offset;
        const file = join(filesDirectory, `task-${String(index).padStart(4, "0")}.md`);
        if (index === 0) {
          return writeFile(file, Buffer.concat([
            Buffer.from("// TODO: visible before byte cap\n"),
            Buffer.alloc(128_100, 0x78),
            Buffer.from("\n// TODO: visible after byte cap\n")
          ]));
        }
        return writeFile(file, "");
      }));
    }

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "task-inventory-limit-activation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const initialRevision = fixture.store.capture();
    const oldInventoryPromise = callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", include_globs: ["tasks/*.md"], max_results: 10
    });
    expect(await admission.promise).toBe(initialRevision);

    await fixture.writeCandidate([repository("fixture", fixture.oldRoot, true)], undefined, {
      max_tree_entries: 5_000,
      max_task_inventory_files: 5_001,
      max_task_inventory_file_bytes: 140_000
    });
    await httpApp.reloadConfiguration();

    const newInventoryResponse = await callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", include_globs: ["tasks/*.md"], max_results: 10
    });
    release.resolve();
    const oldInventoryResponse = await oldInventoryPromise;
    const oldInventory = oldInventoryResponse.structuredContent as {
      tasks: Array<{ path: string; text: string }>;
      scanned_file_count: number;
      scan_complete: boolean;
      warnings: string[];
    };
    const newInventory = newInventoryResponse.structuredContent as {
      tasks: Array<{ path: string; text: string }>;
      scanned_file_count: number;
      scan_complete: boolean;
      warnings: string[];
    };

    expect(oldInventory.scanned_file_count).toBe(5_000);
    expect(oldInventory.scan_complete).toBe(false);
    expect(oldInventory.tasks.map(({ text }) => text)).toEqual(["// TODO: visible before byte cap"]);
    expect(oldInventory.warnings).toContain("SCAN_FILE_LIMIT_REACHED");
    expect(oldInventory.warnings).toContain("FILE_TRUNCATED:tasks/task-0000.md");
    expect(newInventory.scanned_file_count).toBe(5_001);
    expect(newInventory.scan_complete).toBe(false);
    expect(newInventory.tasks.map(({ text }) => text)).toEqual([
      "// TODO: visible before byte cap",
      "// TODO: visible after byte cap"
    ]);
    expect(newInventory.warnings).toContain("SCAN_FILE_LIMIT_REACHED");
    expect(newInventory.warnings).not.toContain("FILE_TRUNCATED:tasks/task-0000.md");
  } finally {
    release.resolve();
    await client?.close().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 60_000);

test("uses the captured task inventory tree page budget across activation", async () => {
  const fixture = await createFixture({ limits: { max_tree_entries: 1 } });
  const admission = deferred<EffectiveHotRevision>();
  const release = deferred<void>();
  let held = false;
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 8,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (revision, request) => {
      const body = request.body as { method?: string; params?: { name?: string } };
      if (body.method !== "tools/call" || body.params?.name !== "repo_task_inventory" || held) return;
      held = true;
      admission.resolve(revision);
      await release.promise;
    }
  });
  const server = createServer(httpApp.app);
  let client: Client | undefined;

  try {
    await rm(join(fixture.oldRoot, "marker.txt"), { force: true });
    await rm(join(fixture.oldRoot, ".chatgpt"), { recursive: true, force: true });
    await Promise.all(Array.from({ length: 22 }, (_, index) => writeFile(
      join(fixture.oldRoot, `page-${String(index).padStart(2, "0")}.md`),
      index === 20 ? "// TODO: twenty-first tree page\n" : ""
    )));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "task-inventory-page-activation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const initialRevision = fixture.store.capture();
    const oldInventoryPromise = callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", include_globs: ["page-*.md"], max_results: 10
    });
    expect(await admission.promise).toBe(initialRevision);

    await fixture.writeCandidate([repository("fixture", fixture.oldRoot, true)], undefined, {
      max_tree_entries: 1,
      max_task_inventory_tree_pages: 21
    });
    await httpApp.reloadConfiguration();
    const newInventoryResponse = await callRawTool(client, "repo_task_inventory", {
      repo_id: "fixture", include_globs: ["page-*.md"], max_results: 10
    });
    release.resolve();
    const oldInventoryResponse = await oldInventoryPromise;
    const oldInventory = oldInventoryResponse.structuredContent as {
      tasks: Array<{ path: string }>;
      scanned_file_count: number;
      scan_complete: boolean;
      truncated: boolean;
      warnings: string[];
    };
    const newInventory = newInventoryResponse.structuredContent as {
      tasks: Array<{ path: string }>;
      scanned_file_count: number;
      scan_complete: boolean;
      truncated: boolean;
      warnings: string[];
    };

    expect(oldInventory.scanned_file_count).toBe(20);
    expect(oldInventory.tasks).toEqual([]);
    expect(oldInventory.scan_complete).toBe(false);
    expect(oldInventory.truncated).toBe(false);
    expect(oldInventory.warnings).toContain("SCAN_TREE_PAGE_LIMIT_REACHED");
    expect(oldInventory.warnings).not.toContain("SCAN_FILE_LIMIT_REACHED");
    expect(newInventory.scanned_file_count).toBe(21);
    expect(newInventory.tasks).toEqual([expect.objectContaining({ path: "page-20.md" })]);
    expect(newInventory.scan_complete).toBe(false);
    expect(newInventory.truncated).toBe(false);
    expect(newInventory.warnings).toContain("SCAN_TREE_PAGE_LIMIT_REACHED");
    expect(newInventory.warnings).not.toContain("SCAN_FILE_LIMIT_REACHED");
  } finally {
    release.resolve();
    await client?.close().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 30_000);

test("uses the admitted project brief document limit for direct and nested package reads", async () => {
  const fixture = await createFixture();
  const admission = deferred<EffectiveHotRevision>();
  const release = deferred<void>();
  let held = false;
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 8,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (revision, request) => {
      const body = request.body as { method?: string; params?: { name?: string } };
      if (body.method !== "tools/call" || body.params?.name !== "repo_project_brief" || held) return;
      held = true;
      admission.resolve(revision);
      await release.promise;
    }
  });
  const server = createServer(httpApp.app);
  let client: Client | undefined;

  try {
    const root = fixture.oldRoot;
    await writeFile(join(root, "README.md"), `# Fixture\n${"x".repeat(32_100)}\nlate brief content\n`);
    await writeFile(join(root, "package.json"), JSON.stringify({
      name: "fixture",
      padding: "x".repeat(32_100),
      dependencies: { "@modelcontextprotocol/sdk": "1.0.0" }
    }));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "project-brief-limit-activation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const initialRevision = fixture.store.capture();
    const oldBriefPromise = callRawTool(client, "repo_project_brief", {
      repo_id: "fixture",
      include: ["readme", "package"]
    });
    expect(await admission.promise).toBe(initialRevision);

    await fixture.writeCandidate([repository("fixture", root, true)], undefined, {
      max_project_brief_doc_bytes: 40_000
    });
    await httpApp.reloadConfiguration();
    const newBriefResponse = await callRawTool(client, "repo_project_brief", {
      repo_id: "fixture",
      include: ["readme", "package"]
    });
    release.resolve();
    const oldBriefResponse = await oldBriefPromise;
    const oldBrief = oldBriefResponse.structuredContent as {
      entrypoint_signals: Array<{ path: string; kind: string }>;
      framework_signals: string[];
      truncated: boolean;
      warnings: string[];
    };
    const newBrief = newBriefResponse.structuredContent as {
      entrypoint_signals: Array<{ path: string; kind: string }>;
      framework_signals: string[];
      truncated: boolean;
      warnings: string[];
    };

    expect(oldBrief.warnings).toContain("FILE_TRUNCATED:README.md");
    expect(oldBrief.warnings).toContain("FILE_TRUNCATED:package.json");
    expect(oldBrief.warnings).toContain("PACKAGE_JSON_PARSE_ERROR");
    expect(oldBrief.framework_signals).not.toContain("mcp-server");
    expect(oldBrief.entrypoint_signals).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "package.json" })
    ]));
    expect(oldBrief.truncated).toBe(false);
    expect(newBrief.warnings).not.toContain("FILE_TRUNCATED:README.md");
    expect(newBrief.warnings).not.toContain("FILE_TRUNCATED:package.json");
    expect(newBrief.warnings).not.toContain("PACKAGE_JSON_PARSE_ERROR");
    expect(newBrief.framework_signals).toContain("mcp-server");
    expect(newBrief.entrypoint_signals).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "package.json", kind: "package" })
    ]));
    expect(newBrief.truncated).toBe(false);
  } finally {
    release.resolve();
    await client?.close().catch(() => undefined);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 30_000);

test("keeps tree, file, and batch limits bound to the admitted configuration revision", async () => {
  const oldLimits = {
    max_files: 2,
    max_bytes_per_file: 4,
    max_total_bytes: 5,
  max_tree_entries: 200,
  max_depth: 2
  };
  const newLimits = {
    max_files: 51,
    max_bytes_per_file: 128_001,
    max_total_bytes: 750_001,
    max_tree_entries: 2_001,
    max_depth: 9
  };
  const fixture = await createFixture({ limits: oldLimits });
  const heldKeys = [
    "repo_tree", "repo_tree:nested", "repo_fetch_file", "repo_read_many:explicit", "repo_read_many:glob", "repo_project_brief"
  ];
  const admissions = Object.fromEntries(heldKeys.map((key) => [key, deferred<EffectiveHotRevision>()])) as Record<
    string,
    ReturnType<typeof deferred<EffectiveHotRevision>>
  >;
  const releases = Object.fromEntries(heldKeys.map((key) => [key, deferred<void>()])) as Record<
    string,
    ReturnType<typeof deferred<void>>
  >;
  const held = new Set<string>();
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 8,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (revision, request) => {
      const body = request.body as {
        method?: string;
        params?: { name?: string; arguments?: { path?: string; include_globs?: string[] } };
      };
      if (body.method !== "tools/call") return;
      const name = body.params?.name;
      let key = name;
      if (name === "repo_read_many") {
        key = body.params?.arguments?.include_globs ? "repo_read_many:glob" : "repo_read_many:explicit";
      }
      if (name === "repo_tree" && body.params?.arguments?.path) key = "repo_tree:nested";
      if (!key || !heldKeys.includes(key) || held.has(key)) return;
      held.add(key);
      admissions[key].resolve(revision);
      await releases[key].promise;
    }
  });
  const server = createServer(httpApp.app);
  let client: Client | undefined;
  const issuedRequests: Promise<unknown>[] = [];
  const deepDirectories = ["deep-limit", ...Array.from({ length: 7 }, (_, index) => `level-${index + 1}`)];
  const deepFilePath = [...deepDirectories, "large.txt"].join("/");
  const tooDeepFilePath = [...deepDirectories, "level-8", "too-deep.txt"].join("/");
const nestedLimitPath = "nested-limit/old-large.txt";
const briefSourcePath = "consumer-nested/level/source.py";
const batchPaths = Array.from({ length: 52 }, (_, index) => `batch-${String(index).padStart(2, "0")}.txt`);
  const totalPaths = [
    ...Array.from({ length: 6 }, (_, index) => `byte-budget/part-${index}.txt`),
    "byte-budget/final-byte.txt"
  ];

  try {
    await mkdir(join(fixture.oldRoot, ...deepDirectories), { recursive: true });
    await mkdir(join(fixture.oldRoot, ...deepDirectories, "level-8"), { recursive: true });
    await mkdir(join(fixture.oldRoot, "byte-budget"), { recursive: true });
  await mkdir(join(fixture.oldRoot, "nested-limit"), { recursive: true });
  await mkdir(join(fixture.oldRoot, "consumer-nested", "level"), { recursive: true });
    await mkdir(join(fixture.oldRoot, "zz-many"), { recursive: true });
    await Promise.all([
      writeFile(join(fixture.oldRoot, deepFilePath), Buffer.alloc(128_001, 0x61)),
      writeFile(join(fixture.oldRoot, [...deepDirectories, "too-large.txt"].join("/")), Buffer.alloc(128_002, 0x62)),
      writeFile(join(fixture.oldRoot, tooDeepFilePath), "too deep"),
    writeFile(join(fixture.oldRoot, nestedLimitPath), Buffer.alloc(8, 0x64)),
    writeFile(join(fixture.oldRoot, briefSourcePath), "def consumer_marker():\n    return True\n"),
      ...batchPaths.map((path) => writeFile(join(fixture.oldRoot, path), "abc")),
      ...Array.from({ length: 6 }, (_, index) => writeFile(
        join(fixture.oldRoot, totalPaths[index]),
        Buffer.alloc(125_000, 0x63)
      )),
    writeFile(join(fixture.oldRoot, totalPaths[6]), "xx")
    ]);
    for (let start = 0; start < 2_002; start += 100) {
      await Promise.all(Array.from({ length: Math.min(100, 2_002 - start) }, (_, offset) => {
        const index = start + offset;
        return writeFile(join(fixture.oldRoot, "zz-many", `entry-${String(index).padStart(4, "0")}.txt`), "entry");
      }));
    }

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "effective-limit-activation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const oldTreePromise = trackIssuedRequest(issuedRequests, callRawTool(client, "repo_tree", {
      repo_id: "fixture", include_files: true, max_depth: 10, page_size: 2_002
    }));
    const nestedTreeArgs = { repo_id: "fixture", path: deepDirectories[0], max_depth: 10 };
    const oldNestedTreePromise = trackIssuedRequest(issuedRequests, callRawTool(client, "repo_tree", nestedTreeArgs));
    const oldFilePromise = trackIssuedRequest(issuedRequests, callRawTool(client, "repo_fetch_file", {
      repo_id: "fixture", path: deepFilePath, max_bytes: 200_000
    }));
    const oldBatchPromise = trackIssuedRequest(issuedRequests, callRawTool(client, "repo_read_many", {
      repo_id: "fixture", paths: batchPaths, max_files: 52, max_bytes_per_file: 200_000, max_total_bytes: 1_000_000
    }));
    const oldGlobPromise = trackIssuedRequest(issuedRequests, callRawTool(client, "repo_read_many", {
  repo_id: "fixture", include_globs: ["deep-limit/**/*.txt", "nested-limit/**/*.txt"], max_files: 52,
      max_bytes_per_file: 200_000, max_total_bytes: 1_000_000
    }));
const oldProjectBriefPromise = trackIssuedRequest(issuedRequests, callRawTool(client, "repo_project_brief", { repo_id: "fixture" }));

    const admittedRevisions = await Promise.all(heldKeys.map((key) => admissions[key].promise));
    const initialRevision = fixture.store.capture();
    expect(admittedRevisions).toEqual(heldKeys.map(() => initialRevision));

    await fixture.writeCandidate([repository("fixture", fixture.oldRoot, true)], undefined, newLimits);
    await httpApp.reloadConfiguration();

    const newTree = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_tree", {
      repo_id: "fixture", include_files: true, max_depth: 10, page_size: 2_002
    }));
    const newNestedTree = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_tree", nestedTreeArgs));
    const newFile = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_fetch_file", {
      repo_id: "fixture", path: deepFilePath, max_bytes: 200_000
    }));
    const newBatch = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_read_many", {
      repo_id: "fixture", paths: batchPaths, max_files: 52, max_bytes_per_file: 200_000,
      max_total_bytes: 1_000_000
    }));
    const newTotalBatch = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_read_many", {
      repo_id: "fixture", paths: totalPaths, max_files: totalPaths.length,
      max_bytes_per_file: 128_001, max_total_bytes: 1_000_000
    }));
    const newGlobBatch = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_read_many", {
  repo_id: "fixture", include_globs: ["deep-limit/**/*.txt", "nested-limit/**/*.txt"], max_files: 52,
      max_bytes_per_file: 200_000, max_total_bytes: 1_000_000
    }));
const newProjectBrief = await trackIssuedRequest(issuedRequests, callRawTool(client, "repo_project_brief", { repo_id: "fixture" }));

    for (const key of heldKeys) releases[key].resolve();

    const treeData = newTree.structuredContent as { entries: Array<{ path: string }>; truncated: boolean };
    expect(treeData.entries).toHaveLength(newLimits.max_tree_entries);
    expect(treeData.truncated).toBe(true);
    expect(treeData.entries.some((entry) => entry.path === deepFilePath)).toBe(true);
    expect(treeData.entries.some((entry) => entry.path === tooDeepFilePath)).toBe(false);
    expect((newFile.structuredContent as { size_bytes: number }).size_bytes).toBe(128_001);

    const oldNestedTree = await oldNestedTreePromise;
    type TreeData = { entries: Array<{ path: string }>; truncated: boolean };
    const oldNestedTreeData = oldNestedTree.structuredContent as TreeData;
    const newNestedTreeData = newNestedTree.structuredContent as TreeData;
    expect(oldNestedTreeData.entries.map(({ path }) => path)).toEqual(
      Array.from({ length: 3 }, (_, depth) => deepDirectories.slice(0, depth + 1).join("/"))
    );
    expect(oldNestedTreeData.truncated).toBe(false);
    expect(newNestedTreeData.entries.map(({ path }) => path)).toEqual(expect.arrayContaining([
      deepFilePath, tooDeepFilePath
    ]));
    expect(newNestedTreeData.truncated).toBe(false);

    const oldTree = await oldTreePromise;
    const oldFile = await oldFilePromise;
    const oldBatch = await oldBatchPromise;
    const oldGlobBatch = await oldGlobPromise;
const oldProjectBrief = await oldProjectBriefPromise;
    const oldTreeData = oldTree.structuredContent as { entries: Array<{ path: string }>; truncated: boolean };
    const oldBatchData = oldBatch.structuredContent as {
      files: Array<{ path: string }>;
      skipped: Array<{ path: string; reason: string }>;
      next_cursor?: string;
    };
const oldGlobData = oldGlobBatch.structuredContent as {
  files: Array<{ path: string }>;
  skipped: Array<{ path: string; reason: string }>;
  matched_count: number;
};
const oldProjectBriefData = oldProjectBrief.structuredContent as { languages: string[] };

expect(oldTreeData.entries).toHaveLength(oldLimits.max_tree_entries);
    expect(oldTreeData.truncated).toBe(true);
    expect(JSON.stringify(oldFile)).toContain("SIZE_LIMIT_EXCEEDED");
    expect(oldBatchData.files.map((file) => file.path)).toEqual([batchPaths[0]]);
    expect(oldBatchData.skipped).toEqual([{ path: batchPaths[1], reason: "MAX_TOTAL_BYTES_EXCEEDED" }]);
    expect(oldBatchData.next_cursor).toBe("2");
expect(oldGlobData.files).toEqual([]);
expect(oldGlobData.matched_count).toBe(1);
expect(oldGlobData.skipped).toEqual([{ path: nestedLimitPath, reason: "SIZE_LIMIT_EXCEEDED" }]);
expect(oldProjectBriefData.languages).not.toContain("Python");

const newBatchData = newBatch.structuredContent as {
  files: Array<{ path: string }>;
  truncated: boolean;
  next_cursor?: string;
};
    expect(newBatchData.files).toHaveLength(newLimits.max_files);
expect(newBatchData.truncated).toBe(true);
expect(newBatchData.next_cursor).toBe(String(newLimits.max_files));
const newTotalData = newTotalBatch.structuredContent as {
  files: Array<{ size_bytes: number }>;
  skipped: Array<{ path: string; reason: string }>;
};
expect(newTotalData.files.reduce((total, file) => total + file.size_bytes, 0)).toBe(newLimits.max_total_bytes - 1);
expect(newTotalData.skipped).toEqual([{ path: totalPaths[6], reason: "MAX_TOTAL_BYTES_EXCEEDED" }]);
    const newGlobData = newGlobBatch.structuredContent as {
      files: Array<{ path: string; size_bytes: number }>;
      skipped: Array<{ path: string; reason: string }>;
    };
    expect(newGlobData.files.map(({ path, size_bytes }) => ({ path, size_bytes }))).toEqual([
  { path: deepFilePath, size_bytes: 128_001 },
  { path: nestedLimitPath, size_bytes: 8 }
    ]);
    expect(newGlobData.skipped).toContainEqual({
      path: [...deepDirectories, "too-large.txt"].join("/"),
      reason: "SIZE_LIMIT_EXCEEDED"
    });
expect((newProjectBrief.structuredContent as { languages: string[] }).languages).toContain("Python");
  } finally {
    const drainStartedAt = performance.now();
    await releaseAndDrainRequests(Object.values(releases), issuedRequests);
    console.info(`[config-revision-teardown] request-drain-ms=${Math.round(performance.now() - drainStartedAt)}`);
    await client?.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    const fixtureRemovalStartedAt = performance.now();
    await rm(fixture.directory, { recursive: true, force: true });
    console.info(`[config-revision-teardown] fixture-removal-ms=${Math.round(performance.now() - fixtureRemovalStartedAt)}`);
  }
}, 60_000);

test("teardown drains after an early body exit and continues after client close failure", async () => {
  const fixture = await createFixture();
  const admitted = deferred<void>();
  const release = deferred<void>();
  const afterRelease = deferred<void>();
  const requestWork = deferred<void>();
  let admissionHeld = false;
  let requestFulfilled = false;
  let requestFailure: unknown;
  let requestSettled = false;
  let requestSettledBeforeRemoval = false;
  let drainWaitedForRequest = false;
  const issuedRequests: Promise<unknown>[] = [];
  const httpApp = createMcpHttpApp({
    revisionStore: fixture.store,
    maxSessions: 2,
    sessionIdleTtlMs: 60_000,
    afterAdmission: async (_revision, request) => {
      const body = request.body as { method?: string; params?: { name?: string } };
      if (admissionHeld || body.method !== "tools/call" || body.params?.name !== "repo_tree") return;
      admissionHeld = true;
      admitted.resolve();
      await release.promise;
      afterRelease.resolve();
      await requestWork.promise;
    }
  });
  const server = createServer(httpApp.app);
  let client: Client | undefined;
  let bodyFailure: unknown;
  const cleanupFailures: unknown[] = [];
  const injectedCloseFailure = new Error("synthetic client close failure");
  let clientCloseAttempted = false;
  let serverCloseAttempted = false;
  let appDisposeAttempted = false;
  let fixtureRemovalAttempted = false;
  const attemptCleanup = async (action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      cleanupFailures.push(error);
    }
  };

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "configuration-teardown-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    const closeClient = client.close.bind(client);
    vi.spyOn(client, "close").mockImplementation(async () => {
      clientCloseAttempted = true;
      await closeClient();
      throw injectedCloseFailure;
    });

    trackIssuedRequest(issuedRequests, callRawTool(client, "repo_tree", { repo_id: "fixture", include_files: true })
      .then((result) => {
        requestFulfilled = true;
        return result;
      }, (error: unknown) => {
        requestFailure = error;
        throw error;
      })
      .finally(() => { requestSettled = true; }));
    await admitted.promise;
    throw new Error("synthetic early body exit");
  } catch (error) {
    bodyFailure = error;
  } finally {
    await attemptCleanup(async () => {
      drainWaitedForRequest = await releaseAndDrainAfterAdmission(
        release, afterRelease, requestWork, () => admissionHeld, issuedRequests,
      );
    });
    requestSettledBeforeRemoval = requestSettled;
    await attemptCleanup(() => client?.close());
    await attemptCleanup(() => {
      server.closeAllConnections();
    });
    await attemptCleanup(async () => {
      if (!server.listening) return;
      serverCloseAttempted = true;
      await new Promise<void>((resolve, reject) => server.close((error) => {
        if (error) reject(error);
        else resolve();
      }));
    });
    await attemptCleanup(async () => {
      appDisposeAttempted = true;
      await httpApp.dispose();
    });
    await attemptCleanup(async () => {
      fixtureRemovalAttempted = true;
      await rm(fixture.directory, { recursive: true, force: true });
    });
  }

  const cleanupFailureTypes = cleanupFailures.map((failure) => failure instanceof Error ? failure.name : typeof failure);
  expect(bodyFailure).toMatchObject({ message: "synthetic early body exit" });
  expect(cleanupFailureTypes, `cleanup failure types: ${cleanupFailureTypes.join(", ")}`).toEqual(["Error"]);
  expect(cleanupFailures.includes(injectedCloseFailure)).toBe(true);
  expect(clientCloseAttempted).toBe(true);
  expect(serverCloseAttempted).toBe(true);
  expect(appDisposeAttempted).toBe(true);
  expect(fixtureRemovalAttempted).toBe(true);
  expect(server.listening).toBe(false);
  expect(requestFulfilled).toBe(true);
  expect(requestFailure).toBeUndefined();
  expect(requestSettledBeforeRemoval).toBe(true);
  expect(drainWaitedForRequest).toBe(true);
}, 20_000);

test("teardown skips the admission handshake when no request was admitted", async () => {
  const release = deferred<void>();
  const afterRelease = deferred<void>();
  const requestWork = deferred<void>();

  const drainWaitedForRequest = await releaseAndDrainAfterAdmission(
    release, afterRelease, requestWork, () => false, [],
  );

  expect(drainWaitedForRequest).toBe(false);
  await expect(release.promise).resolves.toBeUndefined();
  await expect(requestWork.promise).resolves.toBeUndefined();
}, 5_000);

test("a running MCP server without administrative IPC keeps its loaded generation after CLI registration", async () => {
  const fixture = await createFixture();
  const ipcDirectory = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "gpt-admin-disabled-"));
  await chmod(ipcDirectory, 0o700);
  const httpApp = createMcpHttpApp({ revisionStore: fixture.store, maxSessions: 4, sessionIdleTtlMs: 60_000 });
  const server = createServer(httpApp.app);
  let client: Client | undefined;

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    client = new Client({ name: "configuration-admin-disabled-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    const initialRoots = await callRawTool(client, "repo_list_roots", {});
    expect(JSON.stringify(initialRoots)).toContain("old-root");

    const result = await runBuiltCli([
      "add", fixture.addedRoot, "--id", "added", "--allow-non-git", "--mode", "read", "--config", fixture.configPath
    ], process.platform === "win32"
      ? createCliEnvironment(undefined, ipcDirectory)
      : createCliEnvironment(ipcDirectory, undefined));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("activation is unconfirmed because no matching endpoint is reachable");
    expect(JSON.parse(await readFile(fixture.configPath, "utf8")).repos.map((repo: { repo_id: string }) => repo.repo_id))
      .toEqual(["fixture", "added"]);
    expect(fixture.store.capture().generation).toBe(1);
    const activeRoots = await callRawTool(client, "repo_list_roots", {});
    expect(JSON.stringify(activeRoots)).toContain("old-root");
    expect(JSON.stringify(activeRoots)).not.toContain("added-root");
  } finally {
    await client?.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await httpApp.dispose();
    await rm(ipcDirectory, { recursive: true, force: true });
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 20_000);

test("built CLI activates a linked worktree and delegation state stays with its original root", async () => {
  const fixture = await createFixture();
  const ipcDirectory = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "gpt-worktree-admin-"));
  await chmod(ipcDirectory, 0o700);
  const linkedRoot = join(fixture.directory, "linked worktree");
  let localAppData: string | undefined;
  let client: Client | undefined;
  let adminHost: Awaited<ReturnType<typeof startConfigurationAdminHost>> | undefined;
  let httpApp: ReturnType<typeof createMcpHttpApp> | undefined;
  let server: ReturnType<typeof createServer> | undefined;

  try {
    execFileSync("git", ["init", "-q"], { cwd: fixture.oldRoot });
    execFileSync("git", ["config", "user.name", "Worktree Fixture"], { cwd: fixture.oldRoot });
    execFileSync("git", ["config", "user.email", "worktree-fixture@example.invalid"], { cwd: fixture.oldRoot });
    execFileSync("git", ["add", "-A"], { cwd: fixture.oldRoot });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "test fixture"], { cwd: fixture.oldRoot });
    execFileSync("git", ["worktree", "add", "--quiet", "--detach", linkedRoot, "HEAD"], { cwd: fixture.oldRoot });

    if (process.platform === "win32") {
      const profile = process.env.USERPROFILE;
      if (!profile) throw new Error("Windows worktree qualification requires USERPROFILE.");
      localAppData = await mkdtemp(join(profile, "gpt-worktree-local-app-data-"));
      vi.stubEnv("LOCALAPPDATA", localAppData);
      vi.stubEnv("GPT_REPO_ADMIN_TEST_HELPER", "1");
    } else {
      vi.stubEnv("GPT_REPO_TEST_BUILT_SERVER", "1");
      vi.stubEnv("GPT_REPO_ADMIN_TEST_DIRECTORY", ipcDirectory);
    }

    const sourceIdentity = createConfigurationSourceIdentity(fixture.configPath, process.cwd());
    if (sourceIdentity.status !== "available") throw new Error("The linked worktree test source must be available.");
    const instanceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    httpApp = createMcpHttpApp({ revisionStore: fixture.store, maxSessions: 4, sessionIdleTtlMs: 60_000 });
    let helperPid: number | undefined;
    const controller = createConfigurationAdminController({
      serverPid: process.pid,
      helperPid: () => helperPid,
      instanceId,
      sourceIdentity,
      revisionStore: fixture.store
    });
    let appliedCompetingEdit = false;
    adminHost = await startConfigurationAdminHost({
      serverPid: process.pid,
      instanceId,
      onHelperPid: (pid) => { helperPid = pid; },
      handle: async (value) => {
        const request = parseAdminRequest(value);
        if (request.operation === "reload" && !appliedCompetingEdit) {
          appliedCompetingEdit = true;
          const competingDocument = JSON.parse(await readFile(fixture.configPath, "utf8")) as {
            repos: Array<{ repo_id: string; display_name: string }>;
          };
          const linked = competingDocument.repos.find(({ repo_id }) => repo_id === "linked-worktree");
          if (!linked) throw new Error("The CLI registration was not persisted before the reload request.");
          linked.display_name = "edited after CLI persistence";
          await writeFile(fixture.configPath, `${JSON.stringify(competingDocument, null, 2)}\n`);
        }
        return await controller.handle(request);
      }
    });

    const httpServer = createServer(httpApp.app);
    server = httpServer;
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as AddressInfo;
    client = new Client({ name: "linked-worktree-registration-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));

    const addResult = await runBuiltCli([
      "add", linkedRoot, "--mode", "read", "--config", fixture.configPath
    ], createCliEnvironment(ipcDirectory, localAppData));
    expect(addResult.code).toBe(0);
    expect(addResult.stdout).toContain("Configuration accepted by server PID");
    expect(addResult.stdout).toContain("generation=2");
    const acceptedBytes = await readFile(fixture.configPath);
    const acceptedFingerprint = createHash("sha256").update(acceptedBytes).digest("hex");
    expect(addResult.stdout).toContain(`fingerprint=${acceptedFingerprint}`);
    expect(fixture.store.getState().acceptedCandidate.sourceSha256).toBe(acceptedFingerprint);

    const checkResult = await runBuiltCli(["check", "--config", fixture.configPath], createCliEnvironment(ipcDirectory, localAppData));
    expect(checkResult.code).toBe(0);
    expect(checkResult.stdout).toContain("PASS 2 repo(s) validated.");

    const written = JSON.parse(await readFile(fixture.configPath, "utf8")) as {
      repos: Array<{ repo_id: string; root: string; writes?: { enabled?: boolean }; operations?: { enabled?: boolean } }>;
    };
    const linked = written.repos.find(({ repo_id }) => repo_id === "linked-worktree");
    expect(linked).toMatchObject({
      repo_id: "linked-worktree",
      display_name: "edited after CLI persistence",
      root: await realpath(linkedRoot),
      writes: { enabled: false },
      operations: { enabled: false }
    });
    const rootsResult = await callRawTool(client, "repo_list_roots", {});
    const roots = rootsResult.structuredContent as { repos: Array<{ repo_id: string; root: string }> };
    expect(roots.repos).toContainEqual(expect.objectContaining({
      repo_id: "linked-worktree",
      root: await realpath(linkedRoot)
    }));

    await verifyDelegationAcrossReloads(client, fixture, linkedRoot);
  } finally {
    await client?.close().catch(() => undefined);
    await adminHost?.close().catch(() => undefined);
    server?.closeAllConnections();
    if (server) {
      const activeServer = server;
      await new Promise<void>((resolve) => activeServer.close(() => resolve()));
    }
    await httpApp?.dispose();
    vi.unstubAllEnvs();
    await rm(ipcDirectory, { recursive: true, force: true });
    if (localAppData) await rm(localAppData, { recursive: true, force: true });
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 30_000);

async function verifyDelegationAcrossReloads(
  client: Client,
  fixture: Awaited<ReturnType<typeof createFixture>>,
  reboundRoot: string
) {
  const runId = DELEGATION_V3_FIXTURE_RUN_ID;
  const task = { ...technicalTaskInput(), run_id: runId, validation: undefined };
  const paths = codexRunPaths(runId);
  const identity = { repo_id: task.repo_id, run_id: runId };
  const prepared = () => callRawTool(client, "repo_prepare_codex_task", task);
  const write = () => callRawTool(client, "repo_write_codex_task", task);
  const review = () => callRawTool(client, "repo_codex_review", identity);
  const reloadRoot = async (root: string, enabled: boolean) => {
    const configured = repository(task.repo_id, root, enabled);
    configured.writes.allowed_globs.push(".chatgpt/codex-runs/**");
    await fixture.writeCandidate([configured]);
    await fixture.store.reloadFromFile();
  };

  await reloadRoot(fixture.oldRoot, true);
  expect((await prepared()).structuredContent).toMatchObject({
    ok: true, run_id: runId, prompt_path: paths.promptPath, manifest_path: paths.manifestPath
  });
  await expect(access(join(fixture.oldRoot, paths.runDir))).rejects.toMatchObject({ code: "ENOENT" });

  await reloadRoot(fixture.oldRoot, false);
  expect((await write()).structuredContent).toMatchObject({ ok: false, error: { code: "WRITE_DISABLED" } });
  await expect(access(join(fixture.oldRoot, paths.runDir))).rejects.toMatchObject({ code: "ENOENT" });

  await reloadRoot(fixture.oldRoot, true);
  expect((await write()).structuredContent).toMatchObject({
    ok: true,
    written_paths: expect.arrayContaining([paths.promptPath, paths.manifestPath, paths.reviewGatePath])
  });
  await writeV3Result(fixture.oldRoot, runId);
  const reviewed = await review();
  expect(reviewed.structuredContent).toMatchObject({
    ok: true,
    result_found: true,
    technical_readiness: { status: "passed" },
    review_state: { status: "available", state_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }
  });
  const reviewState = (reviewed.structuredContent as { review_state: { state_sha256: string } }).review_state;
  const approve = () => callRawTool(client, "repo_write_codex_review", {
    ...identity,
    expected_review_state_sha256: reviewState.state_sha256,
    product_verdict: "not_applicable",
    rationale: "The completed fixture result satisfies the technical acceptance criteria.",
    evidence: []
  });
  expect((await approve()).structuredContent).toMatchObject({ ok: true, written_paths: [paths.reviewPath] });
  const approvedReview = {
    ok: true,
    result_found: true,
    review_state: reviewState,
    review_attestation: { status: "valid", verdict: "not_applicable" }
  };
  expect((await review()).structuredContent).toMatchObject(approvedReview);
  const artifactPaths = [paths.promptPath, paths.manifestPath, paths.resultJsonPath, paths.reviewGatePath, paths.reviewPath];
  const originalArtifacts = await Promise.all(artifactPaths.map((path) => readFile(join(fixture.oldRoot, path))));

  await reloadRoot(reboundRoot, true);
  expect((await review()).structuredContent).toMatchObject({
    ok: true,
    result_found: false,
    review_state: { status: "unavailable" },
    review_attestation: { status: "unavailable" }
  });
  expect((await approve()).structuredContent).toMatchObject({
    ok: false, error: { code: "CODEX_REVIEW_NOT_ELIGIBLE" }
  });
  await expect(access(join(reboundRoot, paths.runDir))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await Promise.all(artifactPaths.map((path) => readFile(join(fixture.oldRoot, path))))).toEqual(originalArtifacts);

  await reloadRoot(fixture.oldRoot, true);
  expect((await review()).structuredContent).toMatchObject(approvedReview);
}

function createCliEnvironment(ipcDirectory: string | undefined, localAppData: string | undefined): NodeJS.ProcessEnv {
  const systemKeys = new Set([
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"
  ]);
  const systemEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => systemKeys.has(key.toUpperCase()))
  );
  return {
    ...systemEnvironment,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(ipcDirectory ? {
      GPT_REPO_TEST_BUILT_SERVER: "1",
      GPT_REPO_ADMIN_TEST_DIRECTORY: ipcDirectory
    } : {}),
    ...(localAppData ? {
      LOCALAPPDATA: localAppData,
      GPT_REPO_ADMIN_TEST_HELPER: "1"
    } : {})
  };
}

function runBuiltCli(args: string[], env: NodeJS.ProcessEnv): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn(process.execPath, [join(process.cwd(), "dist", "cli", "connect-gpt.js"), ...args], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({
      code,
      signal,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8")
    }));
  });
}

async function createFixture(options: {
  codeIntelligence?: ReturnType<typeof codeIntelligenceSettings>;
  codeIntelligenceService?: CodeIntelligenceService;
  limits?: TestRuntimeLimits;
  reloadHooks?: Pick<ConfigurationRevisionStoreOptions, "readCandidateBytes" | "prepareCandidate">;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "mcp-config-activation-"));
  const oldRoot = join(directory, "old-root");
  const newRoot = join(directory, "new-root");
  const addedRoot = join(directory, "added-root");
  const configPath = join(directory, "config.json");
  try {
    await Promise.all([mkdir(oldRoot), mkdir(newRoot), mkdir(addedRoot)]);
    await writeFile(join(oldRoot, "marker.txt"), "marker from old root");
    await writeFile(join(newRoot, "marker.txt"), "marker from new root");
    await mkdir(join(oldRoot, ".chatgpt", "runs", "past"), { recursive: true });
    await writeFile(join(oldRoot, ".chatgpt", "runs", "past", "prompt.md"), "historical delegation artifact");
    await writeFile(configPath, serializeCandidate(
      [repository("fixture", oldRoot, true)],
      options.codeIntelligence,
      options.limits
    ));
    const initial = await prepareConfigurationCandidate(await readFile(configPath), configPath);
    const store = new ConfigurationRevisionStore({
      configPath,
      initial,
      ...options.reloadHooks,
      ...(options.codeIntelligenceService ? { codeIntelligence: options.codeIntelligenceService } : {})
    });
    return {
      directory,
      oldRoot,
      newRoot,
      addedRoot,
      configPath,
      store,
      async writeCandidate(
        repos: ReturnType<typeof repository>[],
        codeIntelligence?: ReturnType<typeof codeIntelligenceSettings>,
        limits?: TestRuntimeLimits
      ) {
        await writeFile(configPath, serializeCandidate(repos, codeIntelligence, limits));
      }
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function repository(repoId: string, root: string, writesEnabled: boolean, cleanupEnabled = true) {
  return {
    repo_id: repoId,
    display_name: repoId,
    root,
    allow_non_git: true,
    writes: { enabled: writesEnabled, allowed_globs: ["written.txt"] },
    operations: {
      enabled: true,
      cleanup_enabled: cleanupEnabled,
      cleanup_allowed_globs: [".chatgpt/tool-tests/**"]
    }
  };
}

type TestRuntimeLimits = Partial<{
  max_files: number;
  max_bytes_per_file: number;
  max_total_bytes: number;
  max_tree_entries: number;
  max_depth: number;
  max_search_results: number;
  max_diff_bytes: number;
  max_task_inventory_files: number;
  max_task_inventory_tree_pages: number;
  max_task_inventory_file_bytes: number;
  max_project_brief_doc_bytes: number;
}>;

function codeIntelligenceSettings(overrides: Partial<ReturnType<typeof baseCodeIntelligenceSettings>> = {}) {
  return { ...baseCodeIntelligenceSettings(), ...overrides };
}

function serializeCandidate(
  repos: ReturnType<typeof repository>[],
  codeIntelligence?: ReturnType<typeof codeIntelligenceSettings>,
  limits: TestRuntimeLimits = {}
): Buffer {
  return Buffer.from(JSON.stringify({
    repos,
    limits,
    ...(codeIntelligence ? { code_intelligence: codeIntelligence } : {})
  }));
}

function candidateWithFingerprintSubstring<T>(
  createCandidate: (attempt: number) => { bytes: Buffer; value: T },
  fragment: string
): { bytes: Buffer; fingerprint: string; value: T } {
  for (let attempt = 0; attempt < 100_000; attempt += 1) {
    const candidate = createCandidate(attempt);
    const fingerprint = createHash("sha256").update(candidate.bytes).digest("hex");
    if (fingerprint.includes(fragment)) return { ...candidate, fingerprint };
  }
  throw new Error(`No configuration fingerprint contained ${fragment} after 100000 candidates.`);
}

function baseCodeIntelligenceSettings() {
  return {
    provider: "codebase_memory" as const,
    executable: process.execPath,
    query_timeout_ms: 3_000,
    index_timeout_ms: 1_800_000
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function trackIssuedRequest<T>(requests: Promise<unknown>[], request: Promise<T>): Promise<T> {
  void request.catch(() => undefined);
  requests.push(request);
  return request;
}

async function releaseAndDrainRequests(
  releases: readonly { resolve: (value: void) => void }[],
  requests: readonly Promise<unknown>[]
): Promise<void> {
  for (const release of releases) release.resolve(undefined);
  await Promise.allSettled(requests);
}

async function releaseAndDrainAfterAdmission(
  release: { resolve: (value: void) => void },
  afterRelease: { promise: Promise<void> },
  requestWork: { resolve: (value: void) => void },
  admissionHeld: () => boolean,
  requests: readonly Promise<unknown>[],
): Promise<boolean> {
  let drainCompleted = false;
  const drain = releaseAndDrainRequests([release], requests).then(() => {
    drainCompleted = true;
  });
  if (admissionHeld()) await afterRelease.promise;
  const drainWaitedForRequest = admissionHeld() && !drainCompleted;
  requestWork.resolve(undefined);
  await drain;
  return drainWaitedForRequest;
}

async function callRawTool(client: Client, name: string, args: Record<string, unknown>) {
  return client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema);
}
