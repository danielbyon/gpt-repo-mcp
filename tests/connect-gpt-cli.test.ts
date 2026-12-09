import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { runCli } from "./helpers/connect-gpt-cli.js";
import { runConnectGptCli } from "../src/cli/connect-gpt.js";
import { ConfigurationAdminIpcError } from "../src/runtime/configuration-admin-error.js";
import { ConfigurationAdminTargetError } from "../src/runtime/configuration-admin-client.js";
import { publishConfiguration } from "../src/runtime/configuration-publisher.js";

function recoveryBoundaryConfigPath(sandbox: string): string {
  const filename = process.platform === "win32"
    ? "settings with $value `tick 'quote' ‘left’ ’right & [brackets] (group);#.json"
    : "settings with $value `tick 'quote' \"double\" \\backslash & [brackets] (group);#.json";
  return join(sandbox, filename);
}

function recoveryCommandLine(output: string | readonly string[], operation: "reload" | "status"): string {
  const lines = typeof output === "string" ? output.split(/\r?\n/) : output;
  const commands = lines.filter((line) => line.startsWith(`gpt-repo config ${operation} `));
  expect(commands).toHaveLength(1);
  const command = commands[0];
  if (!command) throw new Error(`Expected one standalone ${operation} recovery command.`);
  expect(command).not.toMatch(/[.!?]$/);
  return command;
}

function expectCliExitCode(
  result: Awaited<ReturnType<typeof runCli>>,
  expected: number,
  operation: string,
  registryState?: string
): void {
  const details = [
    `operation: ${operation}`,
    `exit code: ${result.code}`,
    `stdout:\n${result.stdout || "<empty>"}`,
    `stderr:\n${result.stderr || "<empty>"}`,
    ...(registryState ? [`registry state:\n${registryState}`] : [])
  ].join("\n\n");
  expect(result.code, details).toBe(expected);
}

function runBuiltCli(argv: string[], cwd: string): Awaited<ReturnType<typeof runCli>> {
  const environmentNames = process.platform === "win32"
    ? ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE"]
    : ["PATH", "HOME", "TMPDIR"];
  const env = Object.fromEntries(environmentNames.flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
  const result = spawnSync(process.execPath, [
    join(process.cwd(), "dist", "cli", "connect-gpt.js"),
    ...argv
  ], {
    cwd,
    env: {
      ...env,
      GPT_REPO_TEST_BUILT_SERVER: "1",
      GPT_REPO_ADMIN_TEST_DIRECTORY: join(cwd, "admin"),
      LOCALAPPDATA: cwd
    },
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error) {
    throw new Error(`Could not run the built CLI: ${result.error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }
  return { code: result.status ?? 1, stdout, stderr };
}

async function captureRecoveryCommandArguments(command: string): Promise<string[]> {
  if (process.platform === "win32") {
    const script = [
      "function gpt-repo {",
      "  foreach ($argument in $args) {",
      "    [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$argument)))",
      "  }",
      "}",
      command
    ].join("\n");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      windowsHide: true
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim().split(/\r?\n/).map((argument) => Buffer.from(argument, "base64").toString("utf8"));
  }

  const stubDirectory = await mkdtemp(join(tmpdir(), "gpt-repo-argv-stub-"));
  try {
    await writeFile(join(stubDirectory, "gpt-repo"), "#!/bin/sh\nprintf '%s\\0' \"$@\"\n", { mode: 0o700 });
    const result = spawnSync("/bin/sh", ["-c", command], {
      windowsHide: true,
      env: { ...process.env, PATH: `${stubDirectory}:${process.env.PATH ?? ""}` }
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr?.toString("utf8")).toBe(0);
    return result.stdout.toString("utf8").split("\0").filter((argument) => argument.length > 0);
  } finally {
    await rm(stubDirectory, { recursive: true, force: true });
  }
}

describe("connect-gpt config CLI", () => {
  test("add and remove preserve unrelated registrations and configuration settings", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-preserve-"));
    const configPath = join(sandbox, "config.json");
    const existingRoot = join(sandbox, "existing-repo");
    const addedRoot = join(sandbox, "added-repo");
    await mkdir(join(existingRoot, ".git"), { recursive: true });
    await mkdir(join(addedRoot, ".git"), { recursive: true });
    const settings = {
      repos: [{ repo_id: "keep", display_name: "Keep", root: existingRoot, writes: { enabled: false }, operations: { enabled: false } }],
      limits: {},
      code_intelligence: {
        provider: "codebase_memory",
        executable: "/usr/bin/codex",
        query_timeout_ms: 1234,
        index_timeout_ms: 5678
      }
    };
    await writeFile(configPath, JSON.stringify(settings, null, 2), { mode: 0o600 });

    const added = await runCli(["add", addedRoot, "--id", "added", "--mode", "read", "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    const afterAdd = JSON.parse(await readFile(configPath, "utf8")) as typeof settings & { repos: Array<{ repo_id: string }> };
    expect(afterAdd.code_intelligence).toEqual(settings.code_intelligence);
    expect(afterAdd.repos.map(({ repo_id }) => repo_id)).toEqual(["keep", "added"]);
    if (process.platform !== "win32") expect((await stat(configPath)).mode & 0o777).toBe(0o600);

    const removed = await runCli(["remove", "added", "--config", configPath], sandbox);
    expect(removed.code).toBe(0);
    const afterRemove = JSON.parse(await readFile(configPath, "utf8")) as typeof settings & { repos: Array<{ repo_id: string }> };
    expect(afterRemove.code_intelligence).toEqual(settings.code_intelligence);
    expect(afterRemove.repos.map(({ repo_id }) => repo_id)).toEqual(["keep"]);
    if (process.platform !== "win32") expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  });

  test("prints the resolved config path with spaces when activation has no matching endpoint", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-space-"));
    const configPath = recoveryBoundaryConfigPath(sandbox);
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const result = await runCli(["add", repoRoot, "--config", configPath], sandbox);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`saved to ${configPath}`);
    expect(await captureRecoveryCommandArguments(recoveryCommandLine(result.stdout, "reload"))).toEqual([
      "config", "reload", "--config", configPath
    ]);
    expect(result.stdout).toContain("restart it with this configuration path");
  });

  test("persists once before activation and reports the server-acknowledged identity", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-activate-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const calls: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const fingerprint = "d".repeat(64);
    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--instance", "42", "--config", "configs/custom config.json"], {
      cwd: sandbox,
      env: {},
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      configurationPublisher: async () => {
        calls.push("publish");
        return { outcome: "published" };
      },
      configurationAdminReload: async (options) => {
        calls.push("activate");
        expect(options).toEqual({
          selectedSourceIdentity: { status: "available", platform: process.platform === "win32" ? "win32" : "posix", path: join(sandbox, "configs/custom config.json") },
          instancePid: 42
        });
        return acceptedReload(42, fingerprint, 7);
      }
    });

    expect(code).toBe(0);
    expect(calls).toEqual(["publish", "activate"]);
    expect(stdout.join("\n")).toContain(`server PID 42: generation=7, fingerprint=${fingerprint}`);
    expect(stderr).toEqual([]);
  });

  test("continues activation after confirmed publication with a cleanup warning", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-cleanup-warning-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const calls: string[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const configPath = join(sandbox, "config.json");
    const fingerprint = "f".repeat(64);
    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--instance", "42", "--config", configPath], {
      cwd: sandbox,
      env: {},
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      configurationPublisher: async () => {
        calls.push("publish");
        return { outcome: "published-cleanup-warning", reason: "staging cleanup incomplete" };
      },
      configurationAdminReload: async () => {
        calls.push("activate");
        return acceptedReload(42, fingerprint, 9);
      }
    });

    expect(code).toBe(0);
    expect(calls).toEqual(["publish", "activate"]);
    expect(stderr.join("\n")).toContain(`configuration was saved to ${configPath}, but staging cleanup failed: staging cleanup incomplete`);
    expect(stdout.join("\n")).toContain(`server PID 42: generation=9, fingerprint=${fingerprint}`);
  });

  test("does not dispatch activation after confirmed or indeterminate persistence failure", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-publish-failure-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    for (const result of [
      { outcome: "not-published", reason: "original verified unchanged" },
      { outcome: "indeterminate", reason: "helper terminated" }
    ] as const) {
      const activate = vi.fn(async () => acceptedReload(42, "e".repeat(64), 8));
      const stderr: string[] = [];
      const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--config", "config.json"], {
        cwd: sandbox,
        env: {},
        stdout: () => undefined,
        stderr: (line) => stderr.push(line),
        configurationPublisher: async () => result,
        configurationAdminReload: activate
      });

      expect(code).toBe(1);
      expect(activate).not.toHaveBeenCalled();
      expect(stderr.join("\n")).toContain(result.outcome === "not-published" ? "original file was verified unchanged" : "persistence outcome is indeterminate");
    }
  });

  test("reports rejection as this attempt publishing no active configuration", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-rejected-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const configPath = recoveryBoundaryConfigPath(sandbox);
    const stderr: string[] = [];
    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--instance", "42", "--config", configPath], {
      cwd: sandbox,
      env: {},
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      configurationPublisher: async () => ({ outcome: "published" }),
      configurationAdminReload: async () => ({
        ...acceptedReload(42, "f".repeat(64), 8),
        outcome: "rejected",
        rejection_code: "CANDIDATE_REJECTED",
        rejection_message: "The candidate is invalid.",
        active_effective_generation: 7,
        active_source_sha256: "a".repeat(64)
      })
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("This attempt published no active configuration");
    expect(await captureRecoveryCommandArguments(recoveryCommandLine(stderr, "reload"))).toEqual([
      "config", "reload", "--instance", "42", "--config", configPath
    ]);
    expect(stderr.join("\n")).not.toContain("active generation=");
    expect(stderr.join("\n")).not.toContain("active source_sha256=");
  });

  test.each([
    { operation: "add", before: ["keep"], after: ["keep", "changed"] },
    { operation: "remove", before: ["keep", "changed"], after: ["keep"] }
  ] as const)("$operation saves once before reporting ambiguous instances and offering targeted reload", async ({ operation, before, after }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-ambiguous-"));
    const configPath = recoveryBoundaryConfigPath(sandbox);
    const roots = { keep: join(sandbox, "keep"), changed: join(sandbox, "changed") };
    const limits = { max_files: 17 };
    const stdout: string[] = [];
    const stderr: string[] = [];
    const publish = vi.fn(publishConfiguration);
    const activate = vi.fn(async () => {
      const saved = JSON.parse(await readFile(configPath, "utf8")) as { repos: Array<{ repo_id: string }> };
      expect(saved.repos.map(({ repo_id }) => repo_id)).toEqual(after);
      throw new ConfigurationAdminTargetError("AMBIGUOUS_INSTANCE", "Several reachable servers match.", [41, 42]);
    });

    try {
      await Promise.all(Object.values(roots).map((root) => mkdir(join(root, ".git"), { recursive: true })));
      await writeFile(configPath, JSON.stringify({
        repos: before.map((repoId) => ({ repo_id: repoId, display_name: repoId, root: roots[repoId] })),
        limits
      }), { mode: 0o600 });

      const args = operation === "add"
        ? ["add", roots.changed, "--id", "changed"]
        : ["remove", "changed"];
      const code = await runConnectGptCli([...args, "--config", configPath], {
        cwd: sandbox,
        env: {},
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
        configurationPublisher: publish,
        configurationAdminReload: activate
      });

      const output = stderr.join("\n");
      expect(code, output).toBe(1);
      expect(publish).toHaveBeenCalledOnce();
      expect(activate).toHaveBeenCalledExactlyOnceWith({
        selectedSourceIdentity: {
          status: "available",
          platform: process.platform === "win32" ? "win32" : "posix",
          path: configPath
        }
      });
      expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
        repos: after.map((repoId) => ({ repo_id: repoId })),
        limits
      });
      expect(output).toContain(`Configuration was saved to ${configPath}, but activation was not attempted`);
      expect(output).toContain("PIDs: 41, 42");
      expect(output).toContain("Replace <PID> with one of the listed PIDs");
      expect(await captureRecoveryCommandArguments(recoveryCommandLine(stderr, "reload"))).toEqual([
        "config", "reload", "--instance", "<PID>", "--config", configPath
      ]);
      expect([...stdout, ...stderr].join("\n")).not.toMatch(/gpt-repo (?:config )?(?:add|remove)\b/);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("offers status first after an indeterminate acknowledgement", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-recovery-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const configPath = recoveryBoundaryConfigPath(sandbox);
    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "old", display_name: "Old", root: repoRoot }],
      limits: {}
    }));
    const indeterminateOutput: string[] = [];
    const indeterminate = await runConnectGptCli(["remove", "old", "--instance", "42", "--config", configPath], {
      cwd: sandbox,
      env: {},
      stdout: () => undefined,
      stderr: (line) => indeterminateOutput.push(line),
      configurationPublisher: async () => ({ outcome: "published" }),
      configurationAdminReload: async () => {
        throw new ConfigurationAdminIpcError("IPC_TIMEOUT", "indeterminate", "Acknowledgement was lost.", 42);
      }
    });
    expect(indeterminate).toBe(1);
    expect(await captureRecoveryCommandArguments(recoveryCommandLine(indeterminateOutput, "status"))).toEqual([
      "config", "status", "--instance", "42", "--config", configPath
    ]);
  });

  test("fails after saving when the selected source identity is unavailable", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-source-identity-"));
    const repoRoot = join(sandbox, "repo");
    const configPath = join(sandbox, "config.json");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const publish = vi.fn(async () => ({ outcome: "published" } as const));
    const activate = vi.fn(async () => acceptedReload(42, "c".repeat(64), 3));
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--config", configPath], {
      cwd: "relative/cwd",
      env: {},
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      configurationPublisher: publish,
      configurationAdminReload: activate
    });

    expect(code).toBe(1);
    expect(publish).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
    expect(stdout.join("\n")).toContain("Added repo_id=added");
    expect(stderr.join("\n")).toContain("source identity is unavailable");
    expect(stderr.join("\n")).not.toContain("Manually reload it");
  });

  test("does not treat unrelated untargeted pre-dispatch failures as no reachable endpoint", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-predispatch-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const stderr: string[] = [];

    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--config", "config.json"], {
      cwd: sandbox,
      env: {},
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      configurationPublisher: async () => ({ outcome: "published" }),
      configurationAdminReload: async () => {
        throw new ConfigurationAdminIpcError(
          "UNSAFE_DISCOVERY_DIRECTORY",
          "pre-dispatch",
          "The discovery directory could not be verified."
        );
      }
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("activation was not dispatched");
    expect(stderr.join("\n")).toContain("The discovery directory could not be verified.");
    expect(stderr.join("\n")).not.toContain("Manually reload it");
  });

  test("does not report success when an explicitly selected PID is not discovered", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-instance-not-found-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const stderr: string[] = [];

    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--instance", "41", "--config", "config.json"], {
      cwd: sandbox,
      env: {},
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      configurationPublisher: async () => ({ outcome: "published" }),
      configurationAdminReload: async () => {
        throw new ConfigurationAdminTargetError("INSTANCE_NOT_FOUND", "No discovered server has PID 41.");
      }
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("activation was not attempted for server PID 41");
    expect(stderr.join("\n")).not.toContain("Manually reload it");
  });

  test("returns success with reload guidance only when no matching endpoint is reachable", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-no-endpoint-"));
    const repoRoot = join(sandbox, "repo");
    const configPath = join(sandbox, "config.json");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const stdout: string[] = [];

    const code = await runConnectGptCli(["add", repoRoot, "--id", "added", "--config", configPath], {
      cwd: sandbox,
      env: {},
      stdout: (line) => stdout.push(line),
      stderr: () => undefined,
      configurationPublisher: async () => ({ outcome: "published" }),
      configurationAdminReload: async () => {
        throw new ConfigurationAdminTargetError("NO_MATCHING_INSTANCE", "No reachable server uses this source.");
      }
    });

    expect(code).toBe(0);
    expect(await captureRecoveryCommandArguments(recoveryCommandLine(stdout, "reload"))).toEqual([
      "config", "reload", "--config", configPath
    ]);
    expect(stdout.join("\n")).toContain("restart it with this configuration path");
    expect(stdout.join("\n")).not.toContain("gpt-repo config add");
    expect(stdout.join("\n")).not.toContain("gpt-repo config remove");
  });

  test("rejects malformed selectors before persistence or IPC", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-selector-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const publish = vi.fn(async () => ({ outcome: "published" } as const));
    const activate = vi.fn(async () => acceptedReload(42, "b".repeat(64), 1));

    for (const command of [
      ["add", repoRoot, "--instance", "bad", "--config", "config.json"],
      ["remove", "old", "--instance", "1", "--instance", "2", "--config", "config.json"]
    ]) {
      expect(await runConnectGptCli(command, {
        cwd: sandbox,
        env: {},
        stdout: () => undefined,
        stderr: () => undefined,
        configurationPublisher: publish,
        configurationAdminReload: activate
      })).toBe(1);
    }
    expect(publish).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === "win32")(
    "runs when the CLI entrypoint is invoked through a symlink",
    async () => {
      const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-link-"));
      const target = fileURLToPath(new URL("../src/cli/connect-gpt.ts", import.meta.url));
      const link = join(sandbox, "connect-gpt.ts");

      try {
        await symlink(target, link);
        const result = spawnSync(
          process.execPath,
          ["--import", "tsx", link, "__unknown_v5_test_command__"],
          { cwd: process.cwd(), encoding: "utf8" }
        );

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Usage:");
      } finally {
        await rm(sandbox, { recursive: true, force: true });
      }
    }
  );

  test("usage includes doctor", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));

    const result = await runCli([], sandbox);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("gpt-repo doctor [--config <path>]");
    expect(result.stderr).toContain("connect-gpt config list|add|remove|check");
  });

  test("doctor fails when config is missing", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));

    const result = await runCli(["doctor"], sandbox, {
      ngrokInstalled: async () => false,
      hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false,
      isGitWorktreeDirty: async () => false
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("PASS Node.js");
    expect(result.stdout).toContain("INFO config path:");
    expect(result.stdout).toContain("FAIL config.local.json missing");
    expect(result.stdout).toMatch(/^(PASS|WARN|INFO|FAIL) /m);
  });

  test.each(["24.23.0", "27.0.0", "26.0.0-rc.1"])("doctor rejects unsupported Node %s", async (version) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const result = await runCli(["doctor"], sandbox, {
      nodeVersion: () => version,
      ngrokInstalled: async () => false,
      hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false,
      isGitWorktreeDirty: async () => false
    });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`FAIL Node.js ${version} is unsupported; use Node.js 26 LTS`);
  });

  test("doctor passes with valid fixture config", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "demo-repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeDoctorPackageJson(sandbox);
    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "demo", display_name: "Demo", root: repoRoot }],
      limits: {}
    }, null, 2));

    const result = await runCli(["doctor", "--config", configPath], sandbox, {
      ngrokInstalled: async () => true,
      hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false,
      isGitWorktreeDirty: async () => false
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS config.local.json found");
    expect(result.stdout).toContain("PASS config validated: 1 repo(s)");
    expect(result.stdout).toContain("PASS repo root git repository: demo");
    expect(result.stdout).toContain("PASS package script found: mcp");
    expect(result.stdout).toContain("PASS ngrok installed");
    expect(result.stdout).toContain("INFO no active ngrok tunnel detected");
    expect(result.stdout).toContain("PASS port 8787 is available");
    expect(result.stdout).toContain("PASS git worktree clean");
    expect(result.stderr).toBe("");
  });

  test("doctor accepts copied empty starter config and warns that no repositories are configured", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    await writeDoctorPackageJson(sandbox);
    await writeFile(configPath, await readFile(join(process.cwd(), "config.example.json"), "utf8"));

    const result = await runCli(["doctor", "--config", configPath], sandbox, {
      ngrokInstalled: async () => true,
      hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false,
      isGitWorktreeDirty: async () => false
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS config validated: 0 repo(s)");
    expect(result.stdout).toContain("WARN config has no repositories; add one before using npm run connect");
    expect(result.stdout).not.toContain("ROOT_MISSING");
    expect(result.stderr).toBe("");
  });

  test("add --mode read adds the first repo to a copied empty starter config", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(configPath, await readFile(join(process.cwd(), "config.example.json"), "utf8"));

    const added = await runCli(["add", repoRoot, "--id", "repo", "--mode", "read", "--config", configPath], sandbox);

    expect(added.code).toBe(0);
    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      repos: Array<{ repo_id: string; writes?: { enabled?: boolean }; operations?: { enabled?: boolean } }>;
    };
    expect(written.repos).toHaveLength(1);
    expect(written.repos[0]).toMatchObject({
      repo_id: "repo",
      writes: { enabled: false },
      operations: { enabled: false }
    });
  });

  test("built CLI completes add/list/remove/check across repeated registry edits", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const firstRoot = join(sandbox, "first-repo");
    const secondRoot = join(sandbox, "second-repo");
    await mkdir(join(firstRoot, ".git"), { recursive: true });
    await mkdir(join(secondRoot, ".git"), { recursive: true });
    await writeFile(join(firstRoot, "package.json"), JSON.stringify({ name: "first repo" }, null, 2));
    await writeFile(join(secondRoot, "package.json"), JSON.stringify({ name: "second repo" }, null, 2));

    try {
      const firstAdd = runBuiltCli(["config", "add", firstRoot, "--id", "first", "--mode", "read", "--config", configPath], sandbox);
      expectCliExitCode(firstAdd, 0, "built config add (creates registry)");
      expect(firstAdd.stdout).toContain("repo_id=first");

      const secondAdd = runBuiltCli(["config", "add", secondRoot, "--id", "second", "--mode", "read", "--config", configPath], sandbox);
      expectCliExitCode(secondAdd, 0, "built config add (edits publisher-created registry)");
      expect(secondAdd.stdout).toContain("repo_id=second");

      const listed = runBuiltCli(["config", "list", "--config", configPath], sandbox);
      expectCliExitCode(listed, 0, "built config list");
      expect(listed.stdout).toContain("first\tfirst repo");
      expect(listed.stdout).toContain("second\tsecond repo");

      const checked = runBuiltCli(["config", "check", "--config", configPath], sandbox);
      expectCliExitCode(checked, 0, "built config check with both registrations");
      expect(checked.stdout).toContain("PASS 2 repo(s) validated.");

      const removeSecond = runBuiltCli(["config", "remove", "second", "--config", configPath], sandbox);
      expectCliExitCode(removeSecond, 0, "built config remove after repeated edit");
      expect(removeSecond.stdout).toContain("Removed repo_id=second");

      const checkRemaining = runBuiltCli(["config", "check", "--config", configPath], sandbox);
      expectCliExitCode(checkRemaining, 0, "built config check after remove");
      expect(checkRemaining.stdout).toContain("PASS 1 repo(s) validated.");

      const removeFirst = runBuiltCli(["config", "remove", "first", "--config", configPath], sandbox);
      expectCliExitCode(removeFirst, 0, "built config remove final registration");
      expect(removeFirst.stdout).toContain("Removed repo_id=first");

      const empty = runBuiltCli(["config", "list", "--config", configPath], sandbox);
      expectCliExitCode(empty, 0, "built config list after final remove");
      expect(empty.stdout).toContain("No approved repositories configured.");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("supports top-level gpt-repo add/list/check commands", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "demo-repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(join(repoRoot, "package.json"), JSON.stringify({ name: "demo-repo" }, null, 2));

    const added = await runCli(["add", repoRoot, "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("repo_id=demo-repo");
    expect(added.stdout).toContain("mode=read");
    expect(added.stdout).toContain("activation is unconfirmed because no matching endpoint is reachable");
    expect(await captureRecoveryCommandArguments(recoveryCommandLine(added.stdout, "reload"))).toEqual([
      "config", "reload", "--config", configPath
    ]);

    const listed = await runCli(["list", "--config", configPath], sandbox);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("demo-repo\tdemo-repo");

    const checked = await runCli(["check", "--config", configPath], sandbox);
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain("PASS 1 repo(s) validated.");
  });

  test("prefers GPT_REPO_CONFIG and falls back to REPO_READER_CONFIG", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const gptConfigPath = join(sandbox, "gpt-config.json");
    const legacyConfigPath = join(sandbox, "legacy-config.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(gptConfigPath, JSON.stringify({
      repos: [{ repo_id: "gpt-config", display_name: "GPT Config", root: repoRoot }],
      limits: {}
    }, null, 2));
    await writeFile(legacyConfigPath, JSON.stringify({
      repos: [{ repo_id: "legacy-config", display_name: "Legacy Config", root: repoRoot }],
      limits: {}
    }, null, 2));

    const preferred = await runCli(["list"], sandbox, undefined, {
      GPT_REPO_CONFIG: gptConfigPath,
      REPO_READER_CONFIG: legacyConfigPath
    });
    expect(preferred.code).toBe(0);
    expect(preferred.stdout).toContain("gpt-config\tGPT Config");
    expect(preferred.stdout).not.toContain("legacy-config");

    const fallback = await runCli(["list"], sandbox, undefined, {
      REPO_READER_CONFIG: legacyConfigPath
    });
    expect(fallback.code).toBe(0);
    expect(fallback.stdout).toContain("legacy-config\tLegacy Config");
  });

  test("add --mode read writes read-only repo policy", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--id", "repo", "--mode", "read", "--config", configPath], sandbox);
    expect(added.code).toBe(0);

    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      repos: Array<{ writes?: { enabled?: boolean }; operations?: { enabled?: boolean } }>;
    };
    expect(written.repos[0]?.writes?.enabled).toBe(false);
    expect(written.repos[0]?.operations?.enabled).toBe(false);
    expect(written.repos[0]?.operations).not.toHaveProperty("validation_enabled");
  });

  test("add --mode write enables practical solo-dev write policy without operations", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--id", "repo", "--mode", "write", "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("mode=write");

    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      repos: Array<{
        writes?: { enabled?: boolean; allowed_globs?: string[]; denied_globs?: string[] };
        operations?: { enabled?: boolean };
      }>;
    };
    const repo = written.repos[0];
    expect(repo?.writes?.enabled).toBe(true);
    expect(repo?.writes?.allowed_globs).toEqual(["**"]);
    expect(repo?.writes?.denied_globs).toContain(".env.*");
    expect(repo?.writes?.denied_globs).toContain(".git/**");
    expect(repo?.writes?.denied_globs).toContain("node_modules/**");
    expect(repo?.writes?.denied_globs).toContain("**/node_modules/**");
    expect(repo?.writes?.denied_globs).toContain("**/dist/**");
    expect(repo?.writes?.denied_globs).toContain("**/.next/**");
    expect(repo?.writes?.denied_globs).toContain("**/coverage/**");
    expect(repo?.operations?.enabled).toBe(false);
    expect(repo?.operations).not.toHaveProperty("validation_enabled");
  });

  test("add --ship enables write policy and local git operations", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--id", "repo", "--ship", "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("mode=ship");

    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      repos: Array<{
        writes?: { enabled?: boolean };
        operations?: {
          enabled?: boolean;
          git_stage_enabled?: boolean;
          git_commit_enabled?: boolean;
          cleanup_enabled?: boolean;
          validation_enabled?: boolean;
          validation_test_path_globs?: string[];
        };
      }>;
    };
    const repo = written.repos[0];
    expect(repo?.writes?.enabled).toBe(true);
    expect(repo?.operations).toMatchObject({
      enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      cleanup_enabled: true,
      validation_enabled: true,
      validation_test_path_globs: ["tests/**", "**/*.test.ts", "**/*.spec.ts"]
    });
  });

  test("ship mode remains a single high-authority profile without extra sync flags", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--mode", "ship", "--id", "repo", "--config", configPath], sandbox);
    expect(added.code).toBe(0);

    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      repos: Array<{
        operations?: {
          enabled?: boolean;
          git_stage_enabled?: boolean;
          git_commit_enabled?: boolean;
          cleanup_enabled?: boolean;
          validation_enabled?: boolean;
          validation_test_path_globs?: string[];
        };
      }>;
    };
    const repo = written.repos[0];
    expect(repo?.operations).toMatchObject({
      enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      cleanup_enabled: true,
      validation_enabled: true,
      validation_test_path_globs: ["tests/**", "**/*.test.ts", "**/*.spec.ts"]
    });
    expect(repo?.operations).not.toHaveProperty("git_push_enabled");
    expect(repo?.operations).not.toHaveProperty("git_pull_enabled");
    expect(repo?.operations).not.toHaveProperty("remote_sync_enabled");
  });

  test("rejects duplicate repo_id during add", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const firstRoot = join(sandbox, "first");
    const secondRoot = join(sandbox, "second");
    await mkdir(join(firstRoot, ".git"), { recursive: true });
    await mkdir(join(secondRoot, ".git"), { recursive: true });
    await writeFile(join(firstRoot, "package.json"), JSON.stringify({ name: "same-id" }, null, 2));
    await writeFile(join(secondRoot, "package.json"), JSON.stringify({ name: "same id" }, null, 2));

    const firstAdd = await runCli(["config", "add", firstRoot, "--config", configPath], sandbox);
    expect(firstAdd.code).toBe(0);

    const secondAdd = await runCli(["config", "add", secondRoot, "--config", configPath], sandbox);
    expect(secondAdd.code).toBe(1);
    expect(secondAdd.stderr).toContain("Duplicate repo_id: \"same-id\".");
  });

  test("rejects duplicate root during add", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(join(repoRoot, "package.json"), JSON.stringify({ name: "repo-one" }, null, 2));

    const firstAdd = await runCli(["config", "add", repoRoot, "--config", configPath], sandbox);
    expect(firstAdd.code).toBe(0);

    const secondAdd = await runCli(["config", "add", repoRoot, "--id", "repo-two", "--config", configPath], sandbox);
    expect(secondAdd.code).toBe(1);
    expect(secondAdd.stderr).toContain("Duplicate root:");
  });

  test("check fails for missing root and non-directory root", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const missingRoot = join(sandbox, "missing");
    const fileRoot = join(sandbox, "root.txt");
    await writeFile(fileRoot, "not a directory\n");
    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "missing-root", display_name: "Missing", root: missingRoot },
        { repo_id: "file-root", display_name: "File", root: fileRoot }
      ],
      limits: {}
    }, null, 2));

    const result = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("[ROOT_MISSING]");
    expect(result.stderr).toContain("[ROOT_NOT_DIRECTORY]");
  });

  test("check enforces git repositories unless allow_non_git is set", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const noGit = join(sandbox, "no-git");
    await mkdir(noGit, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "plain-dir", display_name: "Plain", root: noGit }
      ],
      limits: {}
    }, null, 2));

    const failing = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(failing.code).toBe(1);
    expect(failing.stderr).toContain("[NOT_GIT_REPO]");

    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "plain-dir", display_name: "Plain", root: noGit, allow_non_git: true }
      ],
      limits: {}
    }, null, 2));

    const passing = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(passing.code).toBe(0);
    expect(passing.stdout).toContain("PASS 1 repo(s) validated.");
  });

  test("check warns when ship-like local operations omit validation", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [
        {
          repo_id: "ship-like",
          display_name: "Ship Like",
          root: repoRoot,
          operations: {
            enabled: true,
            git_stage_enabled: true,
            git_commit_enabled: true,
            cleanup_enabled: true
          }
        }
      ],
      limits: {}
    }, null, 2));

    const result = await runCli(["check", "--config", configPath], sandbox);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS 1 repo(s) validated.");
    expect(result.stdout).toContain("WARN [VALIDATION_NOT_ENABLED]");
    expect(result.stdout).toContain("operations.validation_enabled");
  });

  test("check warns when ship-like focused validation paths are not configured", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [
        {
          repo_id: "ship-like",
          display_name: "Ship Like",
          root: repoRoot,
          operations: {
            enabled: true,
            git_stage_enabled: true,
            git_commit_enabled: true,
            cleanup_enabled: true,
            validation_enabled: true
          }
        }
      ],
      limits: {}
    }, null, 2));

    const result = await runCli(["check", "--config", configPath], sandbox);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS 1 repo(s) validated.");
    expect(result.stdout).toContain("WARN [SHIP_VALIDATION_TEST_PATHS_NOT_CONFIGURED]");
    expect(result.stdout).toContain("operations.validation_test_path_globs");
  });

  test("writes pretty JSON config after add", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["config", "add", repoRoot, "--id", "my-repo", "--name", "My Repo", "--config", configPath], sandbox);
    expect(added.code).toBe(0);

    const written = await readFile(configPath, "utf8");
    expect(written).toContain("\n  \"repos\": [\n");
    expect(written.endsWith("\n")).toBe(true);
  });

  test("remove supports exact legacy repo_id without normalization", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "My_Repo", display_name: "Legacy", root: repoRoot }
      ],
      limits: {}
    }, null, 2));

    const removed = await runCli(["config", "remove", "My_Repo", "--config", configPath], sandbox);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain("Removed repo_id=My_Repo");
  });

  test("rejects unknown config fields on add without rewriting the file", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    await writeFile(configPath, JSON.stringify({
      repos: [],
      limits: {},
      metadata: { owner: "team-a" }
    }, null, 2));

    const original = await readFile(configPath, "utf8");
    const added = await runCli(["config", "add", repoRoot, "--id", "repo", "--config", configPath], sandbox);

    expect(added.code).toBe(1);
    expect(added.stderr).toContain("Unrecognized key");
    await expect(readFile(configPath, "utf8")).resolves.toBe(original);
  });
});

function acceptedReload(serverPid: number, fingerprint: string, generation: number) {
  return {
    protocol_version: 1 as const,
    request_id: "11111111-1111-4111-8111-111111111111",
    server_pid: serverPid,
    instance_id: "22222222-2222-4222-8222-222222222222",
    source_identity: { status: "available" as const, platform: process.platform === "win32" ? "win32" as const : "posix" as const, path: "/tmp/config.json" },
    operation: "reload_result" as const,
    outcome: "published" as const,
    effective_generation: generation,
    accepted_source_sha256: fingerprint,
    pending_restart: false
  };
}

async function writeDoctorPackageJson(root: string): Promise<void> {
  await writeFile(join(root, "package.json"), JSON.stringify({
    scripts: {
      mcp: "REPO_READER_CONFIG=./config.local.json PORT=8787 npm run dev",
      tunnel: "ngrok http 8787 --log=stdout",
      connect: "node scripts/connect-dev.mjs",
      build: "tsup src/server.ts",
      typecheck: "tsc --noEmit",
      lint: "eslint .",
      test: "vitest run"
    }
  }, null, 2));
}
