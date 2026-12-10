import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

describe.skipIf(process.platform !== "win32")("Task VHDX disk identity guard", () => {
  test("discovers an identity, accepts a match, and rejects mismatches with mocked storage commands", () => {
    const output = execFileSync(
      "pwsh",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(process.cwd(), "tests", "windows-vhdx-identity-check.ps1"),
        join(process.cwd(), "scripts", "qualify-windows-cross-volume-containment.ps1"),
      ],
      { encoding: "utf8" },
    );

    expect(JSON.parse(output.trim())).toEqual({
      InitialIdentityDiscovery: true,
      MatchingIdentityAccepted: true,
      MismatchedIdentityRejected: true,
      MismatchedDiskNumberRejected: true,
      StorageCommandsMocked: true,
    });
  });
});
