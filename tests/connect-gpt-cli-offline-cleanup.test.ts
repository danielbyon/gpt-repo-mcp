import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const offlineFixture = vi.hoisted(() => ({
  result: undefined as unknown,
  ownerAcquisitions: 0
}));

vi.mock("../src/runtime/configuration-publisher-process.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/configuration-publisher-process.js")>();
  return {
    ...actual,
    acquireRegistryOwner: async () => {
      offlineFixture.ownerAcquisitions += 1;
      return {
        available: () => true,
        publish: async () => ({ outcome: "published" as const }),
        close: async () => false
      };
    }
  };
});

vi.mock("../src/config/registry-mutation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/registry-mutation.js")>();
  return {
    ...actual,
    editRegistry: async () => offlineFixture.result as Awaited<ReturnType<typeof actual.editRegistry>>
  };
});

import { runConnectGptCli } from "../src/cli/connect-gpt.js";
import { ConfigurationAdminIpcError } from "../src/runtime/configuration-admin-error.js";

let sandbox: string | undefined;

afterEach(async () => {
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
  sandbox = undefined;
  offlineFixture.result = undefined;
  offlineFixture.ownerAcquisitions = 0;
});

test.each(["IPC_BAD_RESPONSE", "WINDOWS_HELPER_BAD_RESPONSE"] as const)(
  "does not attempt offline ownership after an uncorrelated %s probe response",
  async (errorCode) => {
    sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-bad-probe-"));
    const root = join(sandbox, "repo");
    const configPath = join(sandbox, "config.json");
    await mkdir(join(root, ".git"), { recursive: true });
    const stderr: string[] = [];

    const exitCode = await runConnectGptCli(
      ["add", root, "--id", "added", "--mode", "read", "--config", configPath],
      {
        cwd: sandbox,
        env: {},
        stdout: () => undefined,
        stderr: (line) => stderr.push(line),
        configurationMutation: async () => {
          throw new ConfigurationAdminIpcError(errorCode, "pre-dispatch", "Uncorrelated probe response.");
        }
      }
    );

    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("Registry edit was not dispatched.");
    expect(offlineFixture.ownerAcquisitions).toBe(0);
  }
);

test("reports unconfirmed owner shutdown without replacing the saved warning", async () => {
  sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-offline-close-"));
  const root = join(sandbox, "repo");
  const configPath = join(sandbox, "config.json");
  await mkdir(join(root, ".git"), { recursive: true });

  offlineFixture.result = {
    outcome: "saved",
    saved_sha256: "a".repeat(64),
    warning: "Staging cleanup did not finish.",
    registration: { repo_id: "added", display_name: "Added", root }
  };

  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runConnectGptCli(["add", root, "--id", "added", "--mode", "read", "--config", configPath], {
    cwd: sandbox,
    env: {},
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    configurationMutation: async () => undefined
  });

  expect(code).toBe(0);
  expect(stderr.join("\n")).toContain("Staging cleanup did not finish.");
  expect(stderr.join("\n")).toContain("Publisher shutdown could not be confirmed after the save.");
  expect(stdout.join("\n")).toContain("Saved fingerprint=" + "a".repeat(64));
});
