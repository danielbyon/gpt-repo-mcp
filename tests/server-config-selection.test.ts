import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { selectServerConfigPath } from "../src/config/store.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { requestFixtureConfigurationShutdown, startFixtureConfigurationServer } from "./fixtures/configuration-server-process.js";

const repoRoot = process.cwd();
const useBuiltServer = process.env.GPT_REPO_TEST_BUILT_SERVER === "1";
const tsxLoaderPath = createRequire(import.meta.url).resolve("tsx/esm");

test("starts with an empty registry when both config variables are absent", async () => {
  expect(selectServerConfigPath({})).toBeUndefined();
  expect(await listRootsFromStartup(await createServerCwd(), {})).toEqual({ repos: [] });
}, 20_000);

test("resolves configured roots relative to process.cwd()", async () => {
  const cwd = await createServerCwd();
  const expected = await realpath(cwd);
  expect(await listRootsFromStartup(cwd, { GPT_REPO_CONFIG: "config.local.json" })).toEqual({
    repos: [{ repo_id: "neighbor", display_name: "Neighbor", root: expected }]
  });
}, 20_000);

const emptySelections: Array<[string, NodeJS.ProcessEnv]> = [
  ["GPT_REPO_CONFIG", { GPT_REPO_CONFIG: "" }],
  ["REPO_READER_CONFIG", { REPO_READER_CONFIG: "" }]
];

test.each(emptySelections)("keeps an explicitly empty %s selected", async (_name, env) => {
  const configPath = selectServerConfigPath(env);
  expect(configPath).toBe("");
  await expect(RootRegistry.fromFile(configPath!)).rejects.toThrow();
});

test("keeps an empty GPT_REPO_CONFIG ahead of a valid REPO_READER_CONFIG", async () => {
  const cwd = await createServerCwd();
  try {
    const configPath = selectServerConfigPath({
      GPT_REPO_CONFIG: "",
      REPO_READER_CONFIG: join(cwd, "config.local.json")
    });
    expect(configPath).toBe("");
    await expect(RootRegistry.fromFile(configPath!)).rejects.toThrow();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("fails to load an explicitly selected missing file", { timeout: 15_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-server-config-missing-"));
  const configPath = join(cwd, "missing.json");
  try {
    expect(selectServerConfigPath({ GPT_REPO_CONFIG: configPath })).toBe(configPath);
    await expect(RootRegistry.fromFile(configPath)).rejects.toThrow();
    await expectStartupFailure(cwd, { GPT_REPO_CONFIG: configPath }, "ENOENT");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("rejects file configs with canonical validation issues", { timeout: 15_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-server-config-invalid-"));
  const configPath = join(cwd, "invalid.json");
  await writeFile(configPath, JSON.stringify({ repos: [], limits: {}, limitz: {} }));
  try {
    expect(selectServerConfigPath({ GPT_REPO_CONFIG: configPath })).toBe(configPath);
    await expect(RootRegistry.fromFile(configPath)).rejects.toThrow("SCHEMA_INVALID");
    await expectStartupFailure(cwd, { GPT_REPO_CONFIG: configPath }, "SCHEMA_INVALID");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function createServerCwd(): Promise<string> {
  const parent = process.platform === "win32" ? process.env.USERPROFILE : "/tmp";
  if (!parent) throw new Error("The Windows startup fixture requires USERPROFILE.");
  const cwd = await mkdtemp(join(parent, "gpt-repo-server-config-"));
  await mkdir(join(cwd, "local-app-data"));
  await writeFile(join(cwd, "config.local.json"), JSON.stringify({
    repos: [{ repo_id: "neighbor", display_name: "Neighbor", root: ".", allow_non_git: true }],
    limits: {}
  }));
  return cwd;
}

function startServer(cwd: string, overrides: NodeJS.ProcessEnv) {
  const runtimeVariables = new Set([
    "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "COMSPEC", "TMP", "TEMP", "TMPDIR"
  ]);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => runtimeVariables.has(key.toUpperCase()))),
    GPT_REPO_TEST_BUILT_SERVER: "1",
    GPT_REPO_ADMIN_TEST_DIRECTORY: join(cwd, "admin-ipc"),
    LOCALAPPDATA: join(cwd, "local-app-data"),
    GPT_REPO_HOST: "127.0.0.1",
    PORT: "0",
    ...overrides
  };
  const entry = useBuiltServer ? "dist/server.js" : "src/server.ts";
  const args = useBuiltServer ? [] : ["--import", tsxLoaderPath];
  const child = startFixtureConfigurationServer(join(repoRoot, entry), cwd, env, args);
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4_000); });
  return { child, stderr: () => stderr };
}

async function listRootsFromStartup(cwd: string, overrides: NodeJS.ProcessEnv): Promise<unknown> {
  const server = startServer(cwd, overrides);
  const client = new Client({ name: "server-config-selection-test", version: "1" });
  const discovery = join(cwd, "local-app-data", "GPTRepoMCP", "admin");
  const pid = server.child.pid;
  let connected = false;

  try {
    const port = await waitForServer(server);
    if (process.platform === "win32") {
      await waitForDiscovery(discovery, pid, true);
    }
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport);
    connected = true;
    const result = await client.callTool({ name: "repo_list_roots", arguments: {} });
    expect(result.isError).not.toBe(true);
    return result.structuredContent;
  } finally {
    if (connected) await client.close();
    await stopServer(server.child, 0);
    verifyAdministrativeCleanup(server.stderr());
    if (process.platform === "win32") await waitForDiscovery(discovery, pid, false);
    await rm(cwd, { recursive: true, force: true });
  }
}

async function expectStartupFailure(cwd: string, overrides: NodeJS.ProcessEnv, diagnostic: string) {
  const server = startServer(cwd, overrides);
  try {
    expect(await waitForExit(server.child, 8_000)).toMatchObject({ code: 1 });
    expect(server.stderr()).toContain(diagnostic);
    expect(server.stderr()).not.toContain("gpt-repo-mcp listening on");
  } finally {
    await stopServer(server.child);
  }
}

async function waitForServer(server: ReturnType<typeof startServer>): Promise<number> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(`The isolated server exited during startup: ${server.stderr()}`);
    }
    const port = server.stderr().match(/gpt-repo-mcp listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/)?.[1];
    if (port) return Number(port);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`The isolated server did not become ready: ${server.stderr()}`);
}

function verifyAdministrativeCleanup(stderr: string): void {
  if (stderr.includes("administrative IPC cleanup was incomplete")) {
    throw new Error(`The isolated server reported incomplete administrative cleanup. ${stderr}`);
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null } | undefined> {
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode };
  return new Promise((resolve) => {
    const onClose = (code: number | null) => {
      clearTimeout(timeout);
      resolve({ code });
    };
    const timeout = setTimeout(() => {
      child.off("close", onClose);
      resolve(undefined);
    }, timeoutMs);
    child.once("close", onClose);
  });
}

async function stopServer(child: ChildProcess, expectedCode?: number): Promise<void> {
  const [sent, exit] = await Promise.allSettled([
    requestFixtureConfigurationShutdown(child),
    waitForExit(child, 5_000)
  ]);
  if (exit.status === "rejected" || !exit.value) {
    child.kill("SIGKILL");
    await waitForExit(child, 2_000);
    throw new Error("The isolated server did not shut down cleanly.");
  }
  if (sent.status === "rejected") throw sent.reason;
  if (expectedCode !== undefined && exit.value.code !== expectedCode) {
    throw new Error(`The isolated server exited with ${exit.value.code ?? child.signalCode} during shutdown.`);
  }
}

async function waitForDiscovery(directory: string, pid: number | undefined, expected: boolean): Promise<void> {
  if (pid === undefined) throw new Error("The isolated server did not start.");
  const deadline = Date.now() + 4_000;
  do {
    const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    if (entries.some((entry) => entry.startsWith(`server-${pid}-`) && entry.endsWith(".record")) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  throw new Error(`The native helper's discovery record for PID ${pid} did not become ${expected ? "ready" : "absent"}.`);
}
