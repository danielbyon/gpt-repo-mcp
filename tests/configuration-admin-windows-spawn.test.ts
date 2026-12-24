import { describe, expect, test, vi } from "vitest";
import type { SpawnOptions } from "node:child_process";

const spawnFault = vi.hoisted(() => ({ failNext: false }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: readonly string[] = [], options: SpawnOptions = {}) => {
      if (spawnFault.failNext) {
        spawnFault.failNext = false;
        return actual.spawn("Z:\\missing-configuration-admin-helper.exe", args, options);
      }
      return actual.spawn(command, args, options);
    }
  };
});

import { encodeAdminFrame, MAX_CONFIGURATION_ADMIN_MUTATION_FRAME_BYTES } from "../src/runtime/configuration-admin-protocol.js";
import { consumeWindowsControlLines, startWindowsConfigurationAdminHost } from "../src/runtime/configuration-admin-windows.js";

describe("Windows administrative helper process errors", () => {
  test.skipIf(process.platform !== "win32")("classifies a real spawn failure without an unhandled process or stream error", async () => {
    vi.stubEnv("GPT_REPO_ADMIN_TEST_HELPER", "1");
    spawnFault.failNext = true;

    try {
      await expect(startWindowsConfigurationAdminHost({
        serverPid: process.pid,
        instanceId: "22222222-2222-4222-8222-222222222222",
        handle: async () => {
          throw new Error("A missing native executable must not dispatch requests.");
        }
      })).rejects.toMatchObject({
        code: "WINDOWS_HELPER_START_FAILED",
        phase: "pre-dispatch"
      });
      expect(spawnFault.failNext).toBe(false);
    } finally {
      spawnFault.failNext = false;
      vi.unstubAllEnvs();
    }
  });
});

test("Windows control reads preserve full-size edits across split and coalesced lines", () => {
  const request = {
    protocol_version: 1, operation: "mutate", observed_generation: 1,
    expected_server_pid: 12345, expected_instance_id: "11111111-1111-4111-8111-111111111111",
    request_id: "22222222-2222-4222-8222-222222222222",
    expected_source_identity: { status: "available", platform: "win32", path: "C:\\config.json" },
    intent: { action: "add", repo_id: "demo", root: "C:\\demo", mode: "read", allow_non_git: true, display_name: "Demo" }
  };
  request.intent.display_name += "界".repeat(6_000);
  expect(Buffer.byteLength(JSON.stringify(request))).toBeGreaterThan(16_384);
  expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(MAX_CONFIGURATION_ADMIN_MUTATION_FRAME_BYTES);
  request.intent.display_name += "x".repeat(
    MAX_CONFIGURATION_ADMIN_MUTATION_FRAME_BYTES - Buffer.byteLength(JSON.stringify(request))
  );
  expect(Buffer.byteLength(JSON.stringify(request))).toBe(MAX_CONFIGURATION_ADMIN_MUTATION_FRAME_BYTES);
  const encoded = encodeAdminFrame(request).toString("base64");
  const first = "REQUEST\t12345-10\t" + encoded;
  const second = "REQUEST\t4294967295-18446744073709551615\t" + encoded;
  const received: string[] = [];
  const accept = (line: string) => received.push(line);
  const pending = consumeWindowsControlLines(Buffer.from(first), accept);
  expect(received).toEqual([]);
  if (!pending) throw new Error("A complete frame must fit before its newline.");
  expect(consumeWindowsControlLines(Buffer.concat([pending, Buffer.from("\n")]), accept)).toHaveLength(0);
  expect(consumeWindowsControlLines(Buffer.from(first + "\n" + second + "\n"), accept)).toHaveLength(0);
  expect(received).toEqual([first, first, second]);
});
