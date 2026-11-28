import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir, version as osVersion } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  publishConfiguration as publishProductionConfiguration,
  validateConfigurationPath
} from "../src/runtime/configuration-publisher.js";
import {
  runPublisherHelper,
  type ConfigurationPublisherTestOptions
} from "../src/runtime/configuration-publisher-process.js";

const sandboxes: string[] = [];

function publishConfiguration(
  configPath: string,
  content: string,
  testHelper?: ConfigurationPublisherTestOptions
) {
  return testHelper
    ? runPublisherHelper(configPath, Buffer.from(content), "--publish", testHelper)
    : publishProductionConfiguration(configPath, content);
}

afterEach(async () => {
  await Promise.all(sandboxes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("configuration publisher", () => {
  test("records the platform, Node architecture, and local filesystem qualification target", async () => {
    const sandbox = await createSandbox();
    const validation = await validateConfigurationPath(join(sandbox, "qualification.json"));
    expect(validation).toEqual({ outcome: "ready" });
    console.info(
      `Configuration publisher qualification: platform=${process.platform} os=${osVersion()} ` +
      `arch=${process.arch} node=${process.version} filesystem=${process.platform === "win32" ? "local NTFS" : "local POSIX"}`
    );
  });

  test("creates missing parent directories and a private new registry", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "missing", "nested", "config.json");

    await expect(validateConfigurationPath(configPath)).resolves.toEqual({ outcome: "ready" });
    await expect(publishConfiguration(configPath, "{\"repos\":[]}\n")).resolves.toEqual({ outcome: "published" });
    expect(await readFile(configPath, "utf8")).toBe("{\"repos\":[]}\n");

    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
  });

  test.skipIf(process.platform === "win32")("resolves parent symlinks while creating missing configuration directories", async () => {
    const sandbox = await createSandbox();
    const realParent = join(sandbox, "real-parent");
    const linkedParent = join(sandbox, "linked-parent");
    await mkdir(realParent);
    await symlink(realParent, linkedParent, "dir");
    const configPath = join(linkedParent, "created", "config.json");

    await expect(validateConfigurationPath(configPath)).resolves.toEqual({ outcome: "ready" });
    await expect(publishConfiguration(configPath, "through parent link\n"))
      .resolves.toEqual({ outcome: "published" });
    expect(await readFile(join(realParent, "created", "config.json"), "utf8"))
      .toBe("through parent link\n");
  });

  test.skipIf(process.platform !== "linux")("keeps a new registry owner-only under umask 0022 and inherited default ACLs", async () => {
    const sandbox = await createSandbox();
    const parent = join(sandbox, "inherited-acl");
    const configPath = join(parent, "config.json");
    await mkdir(parent);
    execFileSync("setfacl", ["-m", "d:u::rwx,d:u:12345:rwx,d:g::rwx,d:m::rwx,d:o::rwx", parent]);

    const previousUmask = process.umask(0o022);
    try {
      await expect(publishConfiguration(configPath, "{\"repos\":[]}\n")).resolves.toEqual({ outcome: "published" });
    } finally {
      process.umask(previousUmask);
    }

    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    const parentAcl = execFileSync("getfacl", ["-cp", parent], { encoding: "utf8" });
    const accessAcl = execFileSync("getfacl", ["-cp", configPath], { encoding: "utf8" });
    expect(parentAcl).toContain("default:user:12345:rwx");
    expect(accessAcl).toContain("user::rw-");
    expect(accessAcl).toContain("group::---");
    expect(accessAcl).toContain("other::---");
    expect(accessAcl).not.toContain("user:12345");
  });

  test.skipIf(process.platform !== "linux")("retains an existing access ACL after a failed publication", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "acl-preserved.json");
    await writeFile(configPath, "original ACL registry\n", { mode: 0o600 });
    execFileSync("setfacl", ["-m", "u:12345:r--,m::rw-", configPath]);
    const accessAclBefore = execFileSync("getfacl", ["-cp", configPath], { encoding: "utf8" });

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "fail-before-publish"
    });

    expect(result).toMatchObject({ outcome: "not-published" });
    expect(await readFile(configPath, "utf8")).toBe("original ACL registry\n");
    expect(execFileSync("getfacl", ["-cp", configPath], { encoding: "utf8" })).toBe(accessAclBefore);
  });

  test("replaces a regular file while retaining its access mode", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config.json");
    await writeFile(configPath, "old registry\n", { mode: 0o600 });

    const previousUmask = process.umask(0o022);
    try {
      await expect(publishConfiguration(configPath, "new registry\n")).resolves.toEqual({ outcome: "published" });
    } finally {
      process.umask(previousUmask);
    }
    expect(await readFile(configPath, "utf8")).toBe("new registry\n");

    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
  });

  test.skipIf(process.platform !== "win32").each(["protected", "inherited"] as const)(
    "preserves a Windows %s DACL when publishing from the staging directory",
    async (protection) => {
      const sandbox = await createSandbox();
      const configPath = join(sandbox, `config-${protection}.json`);
      const peerPath = join(sandbox, `peer-${protection}.json`);
      await writeFile(configPath, "original security fixture\n");
      if (protection === "inherited") await writeFile(peerPath, "peer security fixture\n");
      const peerDescriptorBefore = protection === "inherited"
        ? readWindowsDaclSddl(peerPath)
        : undefined;
      if (protection === "protected") {
        execFileSync("icacls.exe", [configPath, "/inheritance:d"], { stdio: "ignore" });
      }

      const descriptorBefore = readWindowsDaclSddl(configPath);
      const result = await publishConfiguration(configPath, "replacement security fixture\n");
      const descriptorAfter = readWindowsDaclSddl(configPath);

      expect(result).toEqual({ outcome: "published" });
      expect(await readFile(configPath, "utf8")).toBe("replacement security fixture\n");
      const comparableDescriptorBefore = protection === "inherited"
        ? withoutAutoInheritedDaclFlag(descriptorBefore)
        : descriptorBefore;
      const comparableDescriptorAfter = protection === "inherited"
        ? withoutAutoInheritedDaclFlag(descriptorAfter)
        : descriptorAfter;
      expect(comparableDescriptorAfter).toBe(comparableDescriptorBefore);

      if (protection === "inherited" && peerDescriptorBefore !== undefined) {
        const inheritedPrincipal = "*S-1-5-7";
        expect(readWindowsDaclSddl(sandbox, "Directory")).not.toMatch(/;;;(?:AN|S-1-5-7)\)/);
        execFileSync("icacls.exe", [sandbox, "/grant", `${inheritedPrincipal}:(OI)(CI)(RX)`], { stdio: "ignore" });
        try {
          for (const path of [configPath, peerPath]) {
            expect(readWindowsDaclSddl(path)).toMatch(/\([^)]*;ID;[^)]*;;;(?:AN|S-1-5-7)\)/);
          }
        } finally {
          execFileSync("icacls.exe", [sandbox, "/remove:g", inheritedPrincipal], { stdio: "ignore" });
        }
        expect(withoutAutoInheritedDaclFlag(readWindowsDaclSddl(configPath)))
          .toBe(withoutAutoInheritedDaclFlag(descriptorAfter));
        expect(withoutAutoInheritedDaclFlag(readWindowsDaclSddl(peerPath)))
          .toBe(withoutAutoInheritedDaclFlag(peerDescriptorBefore));
      }
    }
  );

  test.skipIf(process.platform !== "win32")("retries access-control inspection and preserves the mandatory label", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config-security-retry.json");
    await writeFile(configPath, "original security retry fixture\n");
    execFileSync("icacls.exe", [configPath, "/setintegritylevel", "L"], { stdio: "ignore" });
    const descriptorBefore = readWindowsDaclSddl(configPath);
    const labelBefore = readWindowsIntegrityLabel(configPath);
    expect(labelBefore).toContain("Low Mandatory Level");

    const result = await publishConfiguration(configPath, "replacement security retry fixture\n", {
      helperPath: getTestHelperPath(),
      fault: "security-read-retry"
    });

    expect(result).toEqual({ outcome: "published" });
    expect(await readFile(configPath, "utf8")).toBe("replacement security retry fixture\n");
    expect(readWindowsDaclSddl(configPath)).toBe(descriptorBefore);
    expect(readWindowsIntegrityLabel(configPath)).toBe(labelBefore);
  });

  test.skipIf(process.platform !== "win32")("fails closed when access-control inspection needs an unavailable security privilege", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config-security-privilege-unavailable.json");
    await writeFile(configPath, "original security privilege fixture\n");
    execFileSync("icacls.exe", [configPath, "/setintegritylevel", "L"], { stdio: "ignore" });
    const descriptorBefore = readWindowsDaclSddl(configPath);
    const labelBefore = readWindowsIntegrityLabel(configPath);
    expect(labelBefore).toContain("Low Mandatory Level");

    const result = await publishConfiguration(configPath, "replacement security privilege fixture\n", {
      helperPath: getTestHelperPath(),
      fault: "security-privilege-unavailable"
    });

    expect(result).toMatchObject({
      outcome: "not-published",
      reason: expect.stringContaining("access-control policy fields")
    });
    expect(await readFile(configPath, "utf8")).toBe("original security privilege fixture\n");
    expect(readWindowsDaclSddl(configPath)).toBe(descriptorBefore);
    expect(readWindowsIntegrityLabel(configPath)).toBe(labelBefore);
  });

  test.skipIf(process.platform !== "win32")("retains a read-only Windows destination and its descriptor", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "read-only.json");
    await writeFile(configPath, "original read-only registry\n");
    const descriptorBefore = readWindowsDaclSddl(configPath);
    execFileSync("attrib.exe", ["+R", configPath]);

    try {
      await expect(validateConfigurationPath(configPath)).resolves.toMatchObject({ outcome: "not-published" });
      const result = await publishConfiguration(configPath, "replacement\n");
      expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("writable") });
      expect(await readFile(configPath, "utf8")).toBe("original read-only registry\n");
      expect(readWindowsDaclSddl(configPath)).toBe(descriptorBefore);
    } finally {
      execFileSync("attrib.exe", ["-R", configPath]);
    }
  });

  test.skipIf(process.platform !== "win32")("keeps retained prepublication staging data owner-only", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "retained-stage.json");
    await writeFile(configPath, "original registry\n");

    const result = await publishConfiguration(configPath, "replacement secret\n", {
      helperPath: getTestHelperPath(),
      fault: "leave-private-stage-before-publish"
    });

    expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("owner-only") });
    expect(await readFile(configPath, "utf8")).toBe("original registry\n");
    const stageDirectory = (await readdir(sandbox, { withFileTypes: true }))
      .find((entry) => entry.isDirectory() && entry.name.startsWith(".config-publisher-"));
    expect(stageDirectory).toBeDefined();
    const stagedPath = join(sandbox, stageDirectory!.name, "config");
    expect(await readFile(stagedPath, "utf8")).toBe("replacement secret\n");
    const descriptor = readWindowsDaclSddl(stagedPath);
    const daclStart = descriptor.indexOf("D:");
    const saclStart = descriptor.indexOf("S:", daclStart);
    const dacl = descriptor.slice(daclStart, saclStart < 0 ? undefined : saclStart);
    expect(dacl).toContain("D:P");
    expect(dacl.match(/\(/g) ?? []).toHaveLength(1);
  });

  test.skipIf(process.platform !== "win32")("retains the original after staging is denied by the parent ACL", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "denied.json");
    await writeFile(configPath, "original access-denied registry\n");
    const account = execFileSync("whoami.exe", [], { encoding: "utf8" }).trim();
    execFileSync("icacls.exe", [sandbox, "/deny", `${account}:(AD)`], { stdio: "ignore" });
    const descriptorBefore = readWindowsDaclSddl(configPath);

    try {
      const result = await publishConfiguration(configPath, "replacement\n");
      expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("private staging directory") });
      expect(await readFile(configPath, "utf8")).toBe("original access-denied registry\n");
      expect(readWindowsDaclSddl(configPath)).toBe(descriptorBefore);
    } finally {
      execFileSync("icacls.exe", [sandbox, "/remove:d", account], { stdio: "ignore" });
    }
  });

  test.skipIf(process.platform !== "win32")("retains the original after a Windows sharing violation", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "sharing-violation.json");
    await writeFile(configPath, "original sharing registry\n");
    const descriptorBefore = readWindowsDaclSddl(configPath);
    const lock = startWindowsReadLock(configPath, sandbox);

    try {
      await waitForFile(lock.readyPath, lock.closed);
      const result = await publishConfiguration(configPath, "replacement\n");
      expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("replacement did not publish") });
      expect(await readFile(configPath, "utf8")).toBe("original sharing registry\n");
      expect(readWindowsDaclSddl(configPath)).toBe(descriptorBefore);
    } finally {
      await writeFile(lock.releasePath, "release\n");
      await lock.closed.catch(() => undefined);
    }
  });

  test("rejects a final-component symbolic link or reparse point without changing the link or target", async () => {
    const sandbox = await createSandbox();
    const target = join(sandbox, "target.json");
    const configPath = join(sandbox, "config.json");
    await writeFile(target, "original target\n");
    await symlink(target, configPath, process.platform === "win32" ? "file" : undefined);

    await expect(validateConfigurationPath(configPath)).resolves.toMatchObject({ outcome: "not-published" });
    await expect(publishConfiguration(configPath, "replacement\n")).resolves.toMatchObject({ outcome: "not-published" });
    expect((await lstat(configPath)).isSymbolicLink()).toBe(true);
    expect(await readlink(configPath)).toBe(target);
    expect(await readFile(target, "utf8")).toBe("original target\n");
  });

  test("rejects a directory at the final component without changing it", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config.json");
    await mkdir(configPath);

    await expect(validateConfigurationPath(configPath)).resolves.toMatchObject({ outcome: "not-published" });
    await expect(publishConfiguration(configPath, "replacement\n")).resolves.toMatchObject({ outcome: "not-published" });
    expect((await stat(configPath)).isDirectory()).toBe(true);
  });

  test("rejects a non-directory parent during path validation", async () => {
    const sandbox = await createSandbox();
    const parentFile = join(sandbox, "not-a-directory");
    await writeFile(parentFile, "parent fixture\n");

    await expect(validateConfigurationPath(join(parentFile, "config.json")))
      .resolves.toMatchObject({ outcome: "not-published" });
  });

  test("reports a confirmed prepublication failure without changing the original", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config.json");
    await writeFile(configPath, "original\n", { mode: 0o600 });
    const descriptorBefore = process.platform === "win32" ? readWindowsDaclSddl(configPath) : undefined;

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "fail-before-publish"
    });

    expect(result).toMatchObject({ outcome: "not-published" });
    expect(await readFile(configPath, "utf8")).toBe("original\n");
    if (process.platform !== "win32") expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    if (descriptorBefore !== undefined) expect(readWindowsDaclSddl(configPath)).toBe(descriptorBefore);
  });

  test.skipIf(process.platform !== "win32")("escapes native failure reasons in the helper response", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "json-escape.json");
    await writeFile(configPath, "original\n");

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "json-escape-before-publish"
    });

    expect(result).toEqual({
      outcome: "not-published",
      reason: 'Injected "quoted" path \\ failure\nmessage'
    });
    expect(await readFile(configPath, "utf8")).toBe("original\n");
  });

  test("classifies helper termination after replacement as indeterminate persistence", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config.json");
    await writeFile(configPath, "original\n", { mode: 0o600 });

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "terminate-after-publish"
    });

    expect(result).toMatchObject({ outcome: "indeterminate" });
    expect(await readFile(configPath, "utf8")).toBe("replacement\n");
  });

  test("classifies helper output overflow after replacement as indeterminate persistence", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "output-overflow.json");
    await writeFile(configPath, "original\n", { mode: 0o600 });

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "output-overflow-after-publish"
    });

    expect(result).toMatchObject({
      outcome: "indeterminate",
      reason: expect.stringContaining("output limit")
    });
    expect(await readFile(configPath, "utf8")).toBe("replacement\n");
  });

  test("classifies a publisher timeout after launch as indeterminate persistence", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "timeout.json");
    await writeFile(configPath, "original\n", { mode: 0o600 });

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "stall-before-publish",
      timeoutMs: 3_000
    });

    expect(result).toMatchObject({ outcome: "indeterminate" });
    expect(await readFile(configPath, "utf8")).toBe("original\n");
  });

  test("continues to identify a confirmed publication when staging cleanup fails", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config.json");

    const result = await publishConfiguration(configPath, "saved\n", {
      helperPath: getTestHelperPath(),
      fault: "cleanup-warning"
    });

    expect(result).toMatchObject({ outcome: "published-cleanup-warning" });
    expect(await readFile(configPath, "utf8")).toBe("saved\n");
  });
});

async function createSandbox(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "gpt-repo-config-publisher-"));
  sandboxes.push(path);
  return path;
}

function getTestHelperPath(): string {
  const extension = process.platform === "win32" ? ".exe" : "";
  return join(process.cwd(), "tests", ".native", `config-publisher-${process.platform}-${process.arch}.test${extension}`);
}

function readWindowsDaclSddl(path: string, objectType: "File" | "Directory" = "File"): string {
  const escapedPath = `'${path.replaceAll("'", "''")}'`;
  return execFileSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `([System.IO.${objectType}]::GetAccessControl(${escapedPath}, [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access)).GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access)`
  ], { encoding: "utf8" }).trim();
}

function withoutAutoInheritedDaclFlag(sddl: string): string {
  return sddl.replace(/D:([^()]*)/, (_section, flags: string) => `D:${flags.replace("AI", "")}`);
}

function readWindowsIntegrityLabel(path: string): string {
  return execFileSync("icacls.exe", [path], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter((line) => line.includes("Mandatory Label\\"))
    .map((line) => line.trim())
    .join("\n");
}

function startWindowsReadLock(configPath: string, sandbox: string): {
  readyPath: string;
  releasePath: string;
  closed: Promise<void>;
} {
  const readyPath = join(sandbox, "lock-ready");
  const releasePath = join(sandbox, "lock-release");
  const powershellPath = (path: string) => `'${path.replaceAll("'", "''")}'`;
  const script = [
    `$stream = [System.IO.File]::Open(${powershellPath(configPath)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)`,
    `[System.IO.File]::WriteAllText(${powershellPath(readyPath)}, 'ready')`,
    `while (-not [System.IO.File]::Exists(${powershellPath(releasePath)})) { Start-Sleep -Milliseconds 20 }`,
    "$stream.Dispose()"
  ].join("; ");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
    windowsHide: true
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  });
  return { readyPath, releasePath, closed };
}

async function waitForFile(path: string, childClosed: Promise<void>): Promise<void> {
  let closed = false;
  void childClosed.then(() => { closed = true; }, () => { closed = true; });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await lstat(path);
      return;
    } catch {
      if (closed) throw new Error("The Windows file-lock helper exited before acquiring the handle.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error("Timed out waiting for the Windows file-lock helper.");
}
