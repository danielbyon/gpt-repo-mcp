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

  test("decodes standard and mandatory-label SDDL access masks", () => {
    const descriptor = parseWindowsSddlAces(
      "D:(A;;WD;;;S-1-1-0)(A;;WO;;;S-1-1-0)S:(ML;;NW;;;S-1-16-8192)(ML;;NR;;;S-1-16-8192)(ML;;NX;;;S-1-16-8192)"
    );

    expect(descriptor.dacl.map((ace) => ace.accessMask)).toEqual([0x00040000, 0x00080000]);
    expect(descriptor.sacl.map((ace) => ace.accessMask)).toEqual([0x00000001, 0x00000002, 0x00000004]);
    expect(windowsSidMatches("AN", "*S-1-5-7")).toBe(true);
    expect(windowsSidMatches("BG", "*S-1-5-32-546")).toBe(true);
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
      if (protection === "inherited") {
        execFileSync("icacls.exe", [sandbox, "/grant", "*S-1-5-11:(OI)(CI)(RX)"], { stdio: "ignore" });
      }
      await writeFile(configPath, "original security fixture\n");
      if (protection === "inherited") await writeFile(peerPath, "peer security fixture\n");
      const peerDescriptorBefore = protection === "inherited"
        ? readWindowsDaclSddl(peerPath)
        : undefined;
      if (protection === "protected") {
        execFileSync("icacls.exe", [configPath, "/inheritance:d"], { stdio: "ignore" });
      }

      const descriptorBefore = readWindowsDaclSddl(configPath);
      if (protection === "inherited") {
        expect(parseWindowsSddlAces(descriptorBefore).dacl).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              flags: expect.stringContaining("ID"),
              sid: expect.stringMatching(/^(?:AU|S-1-5-11)$/)
            })
          ])
        );
      }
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

  test.skipIf(process.platform !== "win32")(
    "records Windows descriptor checkpoints and compares live inheritance with an untouched sibling",
    async () => {
      const sandbox = await createSandbox();
      const errors: string[] = [];
    const scenarios: Array<{ protection: WindowsInheritanceProtection; fixture: WindowsInheritanceFixture }> = [
      { protection: "unprotected", fixture: "default" },
      { protection: "unprotected", fixture: "parent-ace" },
      { protection: "protected", fixture: "parent-ace" }
    ];
    for (const { protection, fixture } of scenarios) {
        try {
        await runWindowsInheritanceDiagnostic(sandbox, protection, fixture);
        } catch (error) {
        errors.push(`${fixture}/${protection}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      expect(errors).toEqual([]);
    },
    180_000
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

const windowsInheritanceDiagnosticPhases = [
  "01-original-before-staging",
  "02-stage-after-create",
  "03-stage-after-security",
  "04-before-replacement",
  "05-after-replacement",
  "06-after-original-handle-close",
  "07-after-replacement-handles-close",
  "08-after-stage-directory-removal"
] as const;

type WindowsInheritanceProtection = "unprotected" | "protected";
type WindowsInheritanceFixture = "default" | "parent-ace";

async function runWindowsInheritanceDiagnostic(
  sandbox: string,
  protection: WindowsInheritanceProtection,
  fixture: WindowsInheritanceFixture = "parent-ace"
): Promise<void> {
  const directory = fixture === "default" ? sandbox : join(sandbox, `inheritance-${protection}`);
  if (fixture !== "default") await mkdir(directory);
  const configPath = join(directory, fixture === "default" ? "config-inherited.json" : "config.json");
  const peerPath = join(directory, fixture === "default" ? "peer-inherited.json" : "untouched-peer.json");
  const traceDirectory = join(directory, fixture === "default" ? "default-trace" : "trace");

  const preexistingPrincipal = "*S-1-5-7";
  const addedPrincipal = "*S-1-5-32-546";
  const explicitPrincipal = addedPrincipal;
  if (fixture === "parent-ace")
    execFileSync("icacls.exe", [directory, "/grant", `${preexistingPrincipal}:(OI)(CI)(RX)`], { stdio: "ignore" });
  await writeFile(
    configPath,
    fixture === "default" ? "original security fixture\n" : "original diagnostic registry\n"
  );
  await writeFile(
    peerPath,
    fixture === "default" ? "peer security fixture\n" : "untouched diagnostic control\n"
  );
  if (fixture === "parent-ace" && protection === "protected") {
    for (const path of [configPath, peerPath])
      execFileSync("icacls.exe", [path, "/inheritance:d"], { stdio: "ignore" });
  }
  if (fixture === "parent-ace") {
    for (const path of [configPath, peerPath])
      execFileSync("icacls.exe", [path, "/grant", `${explicitPrincipal}:(W)`], { stdio: "ignore" });
  }
  const checkpointRecords: Array<Record<string, unknown>> = [];
  let originalFileIdentity: string | undefined;
  let stagingFileIdentity: string | undefined;
  let publisherResult: { code: number | null; stdout: string; stderr: string } | undefined;
  if (fixture === "default") {
    const peerDescriptorBefore = readWindowsDaclSddl(peerPath);
    console.info(`NTFS_INHERITANCE_PEER_BEFORE ${peerDescriptorBefore}`);
    const beforeTraceRecord = inspectWindowsDescriptorAtCheckpoint(protection, {
      phase: "00-before-trace-directory",
      path: configPath,
      fixture
    });
    checkpointRecords.push(beforeTraceRecord);
    console.info(`NTFS_INHERITANCE_DIAGNOSTIC ${JSON.stringify(beforeTraceRecord)}`);
  }
  await mkdir(traceDirectory);
  if (fixture === "default") {
    const afterTraceRecord = inspectWindowsDescriptorAtCheckpoint(protection, {
      phase: "00-after-trace-directory",
      path: configPath,
      fixture
    });
    checkpointRecords.push(afterTraceRecord);
    console.info(`NTFS_INHERITANCE_DIAGNOSTIC ${JSON.stringify(afterTraceRecord)}`);
  }

  const replacementContent = fixture === "default"
    ? "replacement security fixture\n"
    : "replacement diagnostic registry\n";
  const helper = startWindowsDiagnosticPublisher(configPath, traceDirectory, replacementContent);
  try {
    for (const phase of windowsInheritanceDiagnosticPhases) {
      const checkpointPath = join(traceDirectory, `${phase}.json`);
      await waitForDiagnosticFile(checkpointPath, 4_000);
      const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
        phase: string;
        path: string;
        [key: string]: unknown;
      };
      const record = inspectWindowsDescriptorAtCheckpoint(protection, { ...checkpoint, fixture });
      checkpointRecords.push(record);
      console.info(`NTFS_INHERITANCE_DIAGNOSTIC ${JSON.stringify(record)}`);
      await writeFile(join(traceDirectory, `${phase}.ack`), "continue\n");
    }

    publisherResult = await helper.closed;
    console.info(`NTFS_INHERITANCE_PUBLISHER_RESULT ${JSON.stringify(publisherResult)}`);
    const finalCheckpoint = {
      phase: "09-after-helper-exit",
      path: configPath,
      fixture
    };
    const finalRecord = inspectWindowsDescriptorAtCheckpoint(protection, finalCheckpoint);
    checkpointRecords.push(finalRecord);
    console.info(`NTFS_INHERITANCE_DIAGNOSTIC ${JSON.stringify(finalRecord)}`);

    expect.soft(checkpointRecords.map((record) => record.phase)).toEqual([
      ...(fixture === "default"
        ? ["00-before-trace-directory", "00-after-trace-directory"]
        : []),
      ...windowsInheritanceDiagnosticPhases,
      "09-after-helper-exit"
    ]);
  type RawAceObservation = {
    typeName?: string;
    accessMask?: number | null;
    accessMaskError?: boolean;
    sid?: string | null;
    sidError?: boolean;
    order?: number;
    flags?: number;
    flagsHex?: string;
    bytesHex?: string;
  };
  type RawAclObservation = {
    present?: boolean | null;
    defaulted?: boolean | null;
    aceCount?: number | null;
    aces?: RawAceObservation[] | null;
    error?: unknown;
  };
  type NativeSecurityObservation = {
    status?: number;
    control?: number | null;
    controlError?: number | null;
    sddlError?: number | null;
    sddl?: string | null;
    dacl?: RawAclObservation | null;
    sacl?: RawAclObservation | null;
  };
    for (const record of checkpointRecords) {
      const native = record.native as {
        openError?: number;
        volume?: { status?: number; fileSystem?: string | null };
        fileIdentity?: { status?: number; volumeSerial?: string; fileId?: string };
      getSecurityInfoFull?: NativeSecurityObservation;
      kernelObjectSecurity?: NativeSecurityObservation;
      getNamedSecurityInfoFull?: NativeSecurityObservation;
      };
      type HandleSnapshot = {
        fileIdentity?: { status?: number; volumeSerial?: string; fileId?: string };
      getSecurityInfoFull?: NativeSecurityObservation;
      kernelObjectSecurity?: NativeSecurityObservation;
      };
      const phase = record.phase as string;
      const currentHandle = record.currentHandle as HandleSnapshot | undefined;
      const originalHandle = record.originalHandle as HandleSnapshot | undefined;
      const expectsCurrentHandle = [
        "01-original-before-staging",
        "02-stage-after-create",
        "03-stage-after-security",
        "04-before-replacement",
        "05-after-replacement",
        "06-after-original-handle-close"
      ].includes(phase);
      const expectsOriginalHandle = [
        "02-stage-after-create",
        "03-stage-after-security",
        "04-before-replacement",
        "05-after-replacement"
      ].includes(phase);
      expect.soft(Boolean(currentHandle)).toBe(expectsCurrentHandle);
      expect.soft(Boolean(originalHandle)).toBe(expectsOriginalHandle);
      const handleSnapshots = [record.currentHandle, record.originalHandle].filter(
        (value): value is HandleSnapshot => typeof value === "object" && value !== null
      );
      const checkpoint = record as { phase?: string; stagingDirectoryRemoved?: boolean };
      const powershellFull = record.powershellFull as { sddl: string | null; error: string | null };
      const powershellDaclError = record.powershellDaclError;
      const comparisons = record.descriptorComparisons as Record<string, unknown>;
      type ParsedAceDetails = {
        dacl: Array<{ accessMask: number | null }>;
        sacl: Array<{ accessMask: number | null }>;
      };
      type HandleParsedAceDetails = {
        getSecurityInfoFull: ParsedAceDetails;
        kernelObjectSecurity: ParsedAceDetails;
      };
      const handleAceDetails = Object.values(
        record.handleAceDetails as Record<string, HandleParsedAceDetails>
      );
      const aceDetails = [
        ...Object.values(record.nativeAceDetails as Record<string, ParsedAceDetails>),
        record.powershellAceDetails as ParsedAceDetails,
        record.powershellFullAceDetails as ParsedAceDetails,
        ...handleAceDetails.flatMap((handle) => [handle.getSecurityInfoFull, handle.kernelObjectSecurity])
      ];
      const fileIdentityKey = (identity: { volumeSerial?: string; fileId?: string } | undefined) =>
        identity?.volumeSerial && identity.fileId ? `${identity.volumeSerial}:${identity.fileId}` : undefined;
      const pathFileIdentity = fileIdentityKey(native.fileIdentity);
      const originalFilePhases = [
        "00-before-trace-directory",
        "00-after-trace-directory",
        "01-original-before-staging"
      ];
      if (phase === "00-before-trace-directory" ||
          (phase === "01-original-before-staging" && originalFileIdentity === undefined))
        originalFileIdentity = pathFileIdentity;
      else if (originalFilePhases.includes(phase))
        expect.soft(pathFileIdentity).toBe(originalFileIdentity);
      if (phase === "02-stage-after-create") {
        stagingFileIdentity = pathFileIdentity;
        expect.soft(stagingFileIdentity).not.toBe(originalFileIdentity);
      }
      if (!originalFilePhases.includes(phase))
        expect.soft(pathFileIdentity).toBe(stagingFileIdentity);
      if (originalHandle)
        expect.soft(fileIdentityKey(originalHandle.fileIdentity)).toBe(originalFileIdentity);
      if (currentHandle) {
        const expectedIdentity = phase === "01-original-before-staging"
          ? originalFileIdentity
          : stagingFileIdentity;
        expect.soft(fileIdentityKey(currentHandle.fileIdentity)).toBe(expectedIdentity);
      }
      expect.soft(native.openError).toBeUndefined();
      expect.soft(native.volume?.status).toBe(0);
      expect.soft(native.volume?.fileSystem).toBe("NTFS");
      expect.soft(native.fileIdentity?.status).toBe(0);
      expect.soft(native.fileIdentity?.volumeSerial).toBeTypeOf("string");
      expect.soft(native.fileIdentity?.fileId).toBeTypeOf("string");
      expect.soft(native.getSecurityInfoFull?.status).toBe(0);
      expect.soft(native.getSecurityInfoFull?.control).toBeTypeOf("number");
      expect.soft(native.getSecurityInfoFull?.controlError).toBeNull();
      expect.soft(native.getSecurityInfoFull?.sddlError).toBeNull();
      expect.soft(native.getSecurityInfoFull?.sddl).toBeTypeOf("string");
      expect.soft(native.kernelObjectSecurity?.status).toBe(0);
      expect.soft(native.kernelObjectSecurity?.control).toBeTypeOf("number");
      expect.soft(native.kernelObjectSecurity?.controlError).toBeNull();
      expect.soft(native.kernelObjectSecurity?.sddlError).toBeNull();
      expect.soft(native.kernelObjectSecurity?.sddl).toBeTypeOf("string");
      expect.soft(native.getNamedSecurityInfoFull?.status).toBe(0);
      expect.soft(powershellDaclError).toBeNull();
      expect.soft(powershellFull.error).toBeNull();
      expect.soft(powershellFull.sddl).toBeTypeOf("string");
      if (checkpoint.phase === "08-after-stage-directory-removal")
        expect.soft(checkpoint.stagingDirectoryRemoved).toBe(true);
      expect.soft(comparisons.getSecurityInfoFullVsKernelObjectSecurity).toBe(true);
      expect.soft(comparisons.getSecurityInfoFullVsGetNamedSecurityInfoFull).toBe(true);
      expect.soft(comparisons.kernelObjectSecurityVsGetNamedSecurityInfoFull).toBe(true);
      expect.soft(typeof comparisons.getSecurityInfoDaclVsPowerShell).toBe("boolean");
      expect.soft(typeof comparisons.kernelObjectSecurityDaclVsPowerShell).toBe("boolean");
      expect.soft(typeof comparisons.kernelObjectSecurityVsPowerShellFull).toBe("boolean");
      expect.soft(typeof comparisons.getNamedSecurityInfoFullVsPowerShellFull).toBe("boolean");
      const controlComparisons = record.descriptorControlComparisons as Record<string, unknown>;
      expect.soft(controlComparisons.getSecurityInfoFullVsKernelObjectSecurity).toBe(true);
      expect.soft(controlComparisons.getSecurityInfoFullVsGetNamedSecurityInfoFull).toBe(true);
      expect.soft(controlComparisons.kernelObjectSecurityVsGetNamedSecurityInfoFull).toBe(true);
      for (const handle of handleSnapshots) {
        expect.soft(handle.fileIdentity?.status).toBe(0);
        expect.soft(handle.getSecurityInfoFull?.status).toBe(0);
        expect.soft(handle.getSecurityInfoFull?.control).toBeTypeOf("number");
        expect.soft(handle.getSecurityInfoFull?.controlError).toBeNull();
        expect.soft(handle.getSecurityInfoFull?.sddlError).toBeNull();
        expect.soft(handle.getSecurityInfoFull?.sddl).toBeTypeOf("string");
        expect.soft(handle.kernelObjectSecurity?.status).toBe(0);
        expect.soft(handle.kernelObjectSecurity?.control).toBeTypeOf("number");
        expect.soft(handle.kernelObjectSecurity?.controlError).toBeNull();
        expect.soft(handle.kernelObjectSecurity?.sddlError).toBeNull();
        expect.soft(handle.kernelObjectSecurity?.sddl).toBeTypeOf("string");
        expect.soft(handle.getSecurityInfoFull?.sddl).toBe(handle.kernelObjectSecurity?.sddl);
        expect.soft(handle.getSecurityInfoFull?.control).toBe(handle.kernelObjectSecurity?.control);
      }
      if (currentHandle) {
        expect.soft(currentHandle.fileIdentity?.volumeSerial).toBe(native.fileIdentity?.volumeSerial);
        expect.soft(currentHandle.fileIdentity?.fileId).toBe(native.fileIdentity?.fileId);
        expect.soft(currentHandle.getSecurityInfoFull?.control).toBe(native.getSecurityInfoFull?.control);
        expect.soft(currentHandle.kernelObjectSecurity?.control).toBe(native.getSecurityInfoFull?.control);
      }
  const nativeDescriptors = [
    native.getSecurityInfoFull,
    native.kernelObjectSecurity,
    native.getNamedSecurityInfoFull
  ];
  const rawAcls = nativeDescriptors.flatMap((descriptor) => [descriptor?.dacl, descriptor?.sacl]);
  expect.soft(rawAcls.every((acl) =>
    acl !== null && acl !== undefined &&
    acl.error === null &&
    typeof acl.present === "boolean" &&
    typeof acl.defaulted === "boolean" &&
    Array.isArray(acl.aces) &&
    acl.aceCount === acl.aces.length
  )).toBe(true);
  const rawAces = rawAcls.flatMap((acl) => acl?.aces ?? []);
  expect.soft(rawAces.every((ace) =>
    ace.accessMaskError === false &&
    ace.sidError === false &&
    typeof ace.order === "number" &&
    typeof ace.flags === "number" &&
    typeof ace.flagsHex === "string" &&
    typeof ace.bytesHex === "string" &&
    (ace.typeName === "unknown" ||
      (typeof ace.accessMask === "number" && typeof ace.sid === "string"))
  )).toBe(true);
  const aceComparisons = record.descriptorAceComparisons as Record<string, unknown>;
  expect.soft(aceComparisons.getSecurityInfoFullVsKernelObjectSecurityDacl).toBe(true);
  expect.soft(aceComparisons.getSecurityInfoFullVsGetNamedSecurityInfoFullDacl).toBe(true);
  expect.soft(aceComparisons.kernelObjectSecurityVsGetNamedSecurityInfoFullDacl).toBe(true);
  expect.soft(aceComparisons.getSecurityInfoFullVsKernelObjectSecuritySacl).toBe(true);
  expect.soft(aceComparisons.getSecurityInfoFullVsGetNamedSecurityInfoFullSacl).toBe(true);
  expect.soft(aceComparisons.kernelObjectSecurityVsGetNamedSecurityInfoFullSacl).toBe(true);
      expect.soft(aceDetails.every((details) =>
        [...details.dacl, ...details.sacl].every((ace) => ace.accessMask !== null)
      )).toBe(true);
    }
    const originalRecord = checkpointRecords.find(
      (record) => record.phase === "00-before-trace-directory"
    ) ?? checkpointRecords.find(
      (record) => record.phase === "01-original-before-staging"
    );
    const originalNativeSddl = (originalRecord?.native as {
      getSecurityInfoFull?: NativeSecurityObservation;
    } | undefined)?.getSecurityInfoFull?.sddl;
    const originalNative = (originalRecord?.native as {
      getSecurityInfoFull?: NativeSecurityObservation;
    } | undefined)?.getSecurityInfoFull;
    const originalPowerShellSddl = (originalRecord?.powershellFull as {
      sddl?: string | null;
    } | undefined)?.sddl;
    expect.soft(originalNativeSddl).toBeTypeOf("string");
    expect.soft(originalPowerShellSddl).toBeTypeOf("string");
    const aclDaclContent = (acl: RawAclObservation | null | undefined) => ({
      present: acl?.present,
      defaulted: acl?.defaulted,
      aceCount: acl?.aceCount,
      aces: acl?.aces
    });
    const auditOnlyNativeSaclTypes = new Set([
      "SYSTEM_AUDIT_ACE",
      "SYSTEM_AUDIT_OBJECT_ACE",
      "SYSTEM_AUDIT_CALLBACK_ACE",
      "SYSTEM_AUDIT_CALLBACK_OBJECT_ACE"
    ]);
    const hasAccessSacl = (acl: RawAclObservation | null | undefined) =>
      (acl?.aces ?? []).some((ace) => !auditOnlyNativeSaclTypes.has(ace.typeName ?? ""));
    const hasAuditOnlySacl = (acl: RawAclObservation | null | undefined) =>
      (acl?.aces ?? []).some((ace) => auditOnlyNativeSaclTypes.has(ace.typeName ?? ""));
    const nativeAccessSaclContent = (acl: RawAclObservation | null | undefined) =>
      (acl?.aces ?? [])
        .filter((ace) => !auditOnlyNativeSaclTypes.has(ace.typeName ?? ""))
        .map((ace) => ace.bytesHex);
    expect.soft(windowsControlFlagsCompatible(0x8804, 0x8C04, false)).toBe(true);
    expect.soft(windowsControlFlagsCompatible(0x8C04, 0x8804, false)).toBe(false);
    expect.soft(windowsControlFlagsCompatible(0x9004, 0x9404, false)).toBe(false);
    expect.soft(windowsControlFlagsCompatible(0x8004, 0x8804, false)).toBe(true);
    expect.soft(windowsControlFlagsCompatible(0x8004, 0x8804, true)).toBe(false);
    for (const record of checkpointRecords) {
      if (record === originalRecord || record.phase === "02-stage-after-create") continue;
      const native = record.native as { getSecurityInfoFull?: NativeSecurityObservation };
      const nativeDescriptor = native.getSecurityInfoFull;
      const nativeSddl = nativeDescriptor?.sddl;
      const powershellFull = record.powershellFull as { sddl?: string | null };
      expect.soft(nativeSddl).toBeTypeOf("string");
      expect.soft(powershellFull.sddl).toBeTypeOf("string");
      for (const section of ["O", "G"] as const) {
        expect.soft(windowsSddlSection(nativeSddl, section)).toBe(
          windowsSddlSection(originalNativeSddl, section)
        );
        expect.soft(windowsSddlSection(powershellFull.sddl, section)).toBe(
          windowsSddlSection(originalPowerShellSddl, section)
        );
      }
      expect.soft(aclDaclContent(nativeDescriptor?.dacl)).toEqual(
        aclDaclContent(originalNative?.dacl)
      );
      expect.soft(nativeAccessSaclContent(nativeDescriptor?.sacl)).toEqual(
        nativeAccessSaclContent(originalNative?.sacl)
      );
      expect.soft(windowsControlFlagsCompatible(
        originalNative?.control,
        nativeDescriptor?.control,
        hasAccessSacl(originalNative?.sacl) || hasAccessSacl(nativeDescriptor?.sacl)
      )).toBe(true);
      const originalPowerShellAces = parseWindowsSddlAces(originalPowerShellSddl ?? "");
      const powershellAces = parseWindowsSddlAces(powershellFull.sddl ?? "");
      expect.soft(powershellAces.dacl).toEqual(originalPowerShellAces.dacl);
      if (!hasAuditOnlySacl(originalNative?.sacl) && !hasAuditOnlySacl(nativeDescriptor?.sacl)) {
        expect.soft(powershellAces.sacl).toEqual(originalPowerShellAces.sacl);
      }
      const originalHandle = record.originalHandle as {
        getSecurityInfoFull?: NativeSecurityObservation;
        kernelObjectSecurity?: NativeSecurityObservation;
      } | undefined;
      if (originalHandle) {
        expect.soft(originalHandle.getSecurityInfoFull?.sddl).toBe(originalNativeSddl);
        expect.soft(originalHandle.kernelObjectSecurity?.sddl).toBe(originalNativeSddl);
        expect.soft(originalHandle.getSecurityInfoFull?.control).toBe(originalNative?.control);
        expect.soft(originalHandle.kernelObjectSecurity?.control).toBe(originalNative?.control);
        expect.soft(aclDaclContent(originalHandle.getSecurityInfoFull?.dacl)).toEqual(
          aclDaclContent(originalNative?.dacl)
        );
        expect.soft(nativeAccessSaclContent(originalHandle.getSecurityInfoFull?.sacl)).toEqual(
          nativeAccessSaclContent(originalNative?.sacl)
        );
        expect.soft(aclDaclContent(originalHandle.kernelObjectSecurity?.dacl)).toEqual(
          aclDaclContent(originalNative?.dacl)
        );
        expect.soft(nativeAccessSaclContent(originalHandle.kernelObjectSecurity?.sacl)).toEqual(
          nativeAccessSaclContent(originalNative?.sacl)
        );
      }
    }
    let publisherResponse: unknown = null;
    try {
      publisherResponse = JSON.parse(publisherResult.stdout.trim());
    } catch {
      // Keep the checkpoint evidence when the helper exits without a response.
    }
    expect.soft(publisherResult.code).toBe(0);
    expect.soft(publisherResponse).toEqual({ outcome: "published" });
    expect.soft(await readFile(configPath, "utf8")).toBe(replacementContent);

    const afterPublication = readWindowsDaclSddl(configPath);
    const peerBeforeParentChanges = readWindowsDaclSddl(peerPath);
    if (fixture !== "default") expect.soft(afterPublication).toBe(peerBeforeParentChanges);
    if (fixture === "default") return;
    if (protection === "protected") expect.soft(afterPublication).toMatch(/D:P/);
    else expect.soft(afterPublication).not.toMatch(/D:P/);

    execFileSync("icacls.exe", [directory, "/grant", `${addedPrincipal}:(OI)(CI)(RX)`], { stdio: "ignore" });
    const afterAddition = [configPath, peerPath].map((path) => readWindowsDaclSddl(path));
    console.info(`NTFS_INHERITANCE_CHANGE ${JSON.stringify({ protection, change: "parent-ace-added", target: afterAddition[0], control: afterAddition[1] })}`);
    expect.soft(afterAddition[0]).toBe(afterAddition[1]);
    if (protection === "unprotected")
      expect.soft(hasWindowsDaclAce(afterAddition[0], addedPrincipal, true)).toBe(true);
    else {
      expect.soft(afterAddition[0]).toBe(afterPublication);
      expect.soft(afterAddition[1]).toBe(peerBeforeParentChanges);
    }

    execFileSync("icacls.exe", [directory, "/remove:g", preexistingPrincipal], { stdio: "ignore" });
    const afterRemoval = [configPath, peerPath].map((path) => readWindowsDaclSddl(path));
    console.info(`NTFS_INHERITANCE_CHANGE ${JSON.stringify({ protection, change: "preexisting-parent-ace-removed", target: afterRemoval[0], control: afterRemoval[1] })}`);
    expect.soft(afterRemoval[0]).toBe(afterRemoval[1]);
    if (protection === "unprotected")
      expect.soft(hasWindowsDaclAce(afterRemoval[0], preexistingPrincipal)).toBe(false);
    else {
      expect.soft(afterRemoval[0]).toBe(afterAddition[0]);
      expect.soft(afterRemoval[1]).toBe(afterAddition[1]);
      expect.soft(hasWindowsDaclAce(afterRemoval[0], preexistingPrincipal)).toBe(true);
      expect.soft(hasWindowsDaclAce(afterRemoval[0], preexistingPrincipal, false)).toBe(true);
    }

    for (const sddl of [afterRemoval[0], afterRemoval[1]]) {
      const explicitEntry = parseWindowsSddlAces(sddl).dacl.some((ace) =>
        windowsSidMatches(ace.sid, explicitPrincipal) && !ace.flags.includes("ID")
      );
      expect.soft(explicitEntry).toBe(true);
    }
  } finally {
    for (const phase of windowsInheritanceDiagnosticPhases)
      await writeFile(join(traceDirectory, `${phase}.ack`), "continue\n").catch(() => undefined);
    const exited = await Promise.race([
      helper.closed.then(() => true, () => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000))
    ]);
    if (!exited) {
      helper.child.kill();
      publisherResult = await helper.closed.catch(() => undefined);
    }
  }
}

function startWindowsDiagnosticPublisher(
  configPath: string,
  traceDirectory: string,
  replacementContent: string
) {
  const child = spawn(getTestHelperPath(), ["--publish", configPath], {
    env: {
      ...process.env,
      GPT_REPO_CONFIG_PUBLISHER_TEST_DIAGNOSTIC_DIR: traceDirectory
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const closed = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  child.stdin.end(replacementContent);
  return { child, closed };
}

async function waitForDiagnosticFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await lstat(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  throw new Error(`Windows publisher did not emit diagnostic checkpoint ${path}`);
}

function inspectWindowsDescriptorAtCheckpoint(
  protection: WindowsInheritanceProtection,
  checkpoint: { phase: string; path: string; [key: string]: unknown }
): Record<string, unknown> {
  type NativeDescriptorSnapshot = {
    dacl?: Record<string, unknown> | null;
    sacl?: Record<string, unknown> | null;
  };
  const native = JSON.parse(execFileSync(getTestHelperPath(), ["--diagnostic-inspect", checkpoint.path], {
    encoding: "utf8",
    windowsHide: true
  })) as {
    [key: string]: unknown;
    openError?: number;
    getSecurityInfo?: { sddl?: string | null; control?: number | null; status?: number };
    getSecurityInfoFull?: { sddl?: string | null; control?: number | null; controlError?: number | null; sddlError?: number | null; status?: number; dacl?: Record<string, unknown> | null; sacl?: Record<string, unknown> | null };
    kernelObjectSecurity?: { sddl?: string | null; control?: number | null; controlError?: number | null; sddlError?: number | null; status?: number; dacl?: Record<string, unknown> | null; sacl?: Record<string, unknown> | null };
    getNamedSecurityInfo?: { sddl?: string | null; control?: number | null; status?: number };
    getNamedSecurityInfoFull?: { sddl?: string | null; control?: number | null; status?: number; dacl?: Record<string, unknown> | null; sacl?: Record<string, unknown> | null };
  };
  let powershellDaclSddl: string | null = null;
  let powershellDaclError: string | null = null;
  try {
    powershellDaclSddl = readWindowsDaclSddl(checkpoint.path);
  } catch (error) {
    powershellDaclError = error instanceof Error && "stderr" in error
      ? String((error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr ?? error.message).trim()
      : error instanceof Error ? error.message : String(error);
  }
  const powershellFull = readWindowsFullSecuritySddl(checkpoint.path);
  const powershellFullAceDetails = parseWindowsSddlAces(powershellFull.sddl ?? "");
  const handleAceDetails = Object.fromEntries(
    (["currentHandle", "originalHandle"] as const).flatMap((name) => {
      const handle = checkpoint[name] as {
        getSecurityInfoFull?: { sddl?: string | null };
        kernelObjectSecurity?: { sddl?: string | null };
      } | undefined;
      if (!handle) return [];
      return [[name, {
        getSecurityInfoFull: parseWindowsSddlAces(handle.getSecurityInfoFull?.sddl ?? ""),
        kernelObjectSecurity: parseWindowsSddlAces(handle.kernelObjectSecurity?.sddl ?? "")
      }]];
    })
  );
  const daclSection = (sddl: string | null | undefined): string | null =>
    windowsSddlSection(sddl, "D");
  const equalWhenPresent = (left: string | null | undefined, right: string | null | undefined) =>
    left !== null && left !== undefined && right !== null && right !== undefined && left === right;
  const equalRawAcl = (
    left: NativeDescriptorSnapshot | undefined,
    right: NativeDescriptorSnapshot | undefined,
    section: "dacl" | "sacl"
  ) => {
    const leftAcl = left?.[section];
    const rightAcl = right?.[section];
    return leftAcl !== null && leftAcl !== undefined &&
      rightAcl !== null && rightAcl !== undefined &&
      JSON.stringify(leftAcl) === JSON.stringify(rightAcl);
  };
  return {
    protection,
    ...checkpoint,
    native,
    handleAceDetails,
    nativeAceDetails: {
      getSecurityInfo: parseWindowsSddlAces(native.getSecurityInfo?.sddl ?? ""),
      getSecurityInfoFull: parseWindowsSddlAces(native.getSecurityInfoFull?.sddl ?? ""),
      kernelObjectSecurity: parseWindowsSddlAces(native.kernelObjectSecurity?.sddl ?? ""),
      getNamedSecurityInfo: parseWindowsSddlAces(native.getNamedSecurityInfo?.sddl ?? ""),
      getNamedSecurityInfoFull: parseWindowsSddlAces(native.getNamedSecurityInfoFull?.sddl ?? "")
    },
    powershellDaclSddl,
    powershellDaclError,
    powershellAceDetails: parseWindowsSddlAces(powershellDaclSddl ?? ""),
    powershellFull,
    powershellFullAceDetails,
    descriptorComparisons: {
      getSecurityInfoDaclVsPowerShell: equalWhenPresent(
        daclSection(native.getSecurityInfo?.sddl), daclSection(powershellDaclSddl)),
      kernelObjectSecurityDaclVsPowerShell: equalWhenPresent(
        daclSection(native.kernelObjectSecurity?.sddl), daclSection(powershellDaclSddl)),
      getSecurityInfoFullVsKernelObjectSecurity: equalWhenPresent(
        native.getSecurityInfoFull?.sddl, native.kernelObjectSecurity?.sddl),
        getSecurityInfoFullVsGetNamedSecurityInfoFull: equalWhenPresent(
          native.getSecurityInfoFull?.sddl, native.getNamedSecurityInfoFull?.sddl),
        kernelObjectSecurityVsGetNamedSecurityInfoFull: equalWhenPresent(
          native.kernelObjectSecurity?.sddl, native.getNamedSecurityInfoFull?.sddl),
      kernelObjectSecurityVsPowerShellFull: equalWhenPresent(
        native.kernelObjectSecurity?.sddl, powershellFull.sddl),
      getNamedSecurityInfoFullVsPowerShellFull: equalWhenPresent(
        native.getNamedSecurityInfoFull?.sddl, powershellFull.sddl)
      },
      descriptorControlComparisons: {
        getSecurityInfoFullVsKernelObjectSecurity:
          typeof native.getSecurityInfoFull?.control === "number" &&
          typeof native.kernelObjectSecurity?.control === "number" &&
          native.getSecurityInfoFull.control === native.kernelObjectSecurity.control,
        getSecurityInfoFullVsGetNamedSecurityInfoFull:
          typeof native.getSecurityInfoFull?.control === "number" &&
          typeof native.getNamedSecurityInfoFull?.control === "number" &&
          native.getSecurityInfoFull.control === native.getNamedSecurityInfoFull.control,
        kernelObjectSecurityVsGetNamedSecurityInfoFull:
          typeof native.kernelObjectSecurity?.control === "number" &&
          typeof native.getNamedSecurityInfoFull?.control === "number" &&
          native.kernelObjectSecurity.control === native.getNamedSecurityInfoFull.control
    },
    descriptorAceComparisons: {
      getSecurityInfoFullVsKernelObjectSecurityDacl: equalRawAcl(
        native.getSecurityInfoFull, native.kernelObjectSecurity, "dacl"),
      getSecurityInfoFullVsGetNamedSecurityInfoFullDacl: equalRawAcl(
        native.getSecurityInfoFull, native.getNamedSecurityInfoFull, "dacl"),
      kernelObjectSecurityVsGetNamedSecurityInfoFullDacl: equalRawAcl(
        native.kernelObjectSecurity, native.getNamedSecurityInfoFull, "dacl"),
      getSecurityInfoFullVsKernelObjectSecuritySacl: equalRawAcl(
        native.getSecurityInfoFull, native.kernelObjectSecurity, "sacl"),
      getSecurityInfoFullVsGetNamedSecurityInfoFullSacl: equalRawAcl(
        native.getSecurityInfoFull, native.getNamedSecurityInfoFull, "sacl"),
      kernelObjectSecurityVsGetNamedSecurityInfoFullSacl: equalRawAcl(
        native.kernelObjectSecurity, native.getNamedSecurityInfoFull, "sacl")
    }
  };
}

function readWindowsFullSecuritySddl(path: string): { sddl: string | null; error: string | null } {
  const escapedPath = `'${path.replaceAll("'", "''")}'`;
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$sections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Audit",
    `$acl = [System.IO.File]::GetAccessControl(${escapedPath}, $sections)`,
    "$acl.GetSecurityDescriptorSddlForm($sections)"
  ].join("; ");
  try {
    const sddl = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true
    }).trim();
    return { sddl, error: null };
  } catch (error) {
    const detail = error instanceof Error && "stderr" in error
      ? String((error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr ?? error.message).trim()
      : error instanceof Error ? error.message : String(error);
    return { sddl: null, error: detail };
  }
}

function windowsControlFlagsCompatible(
  original: number | null | undefined,
  current: number | null | undefined,
  hasAccessSacl: boolean
): boolean {
  if (typeof original !== "number" || typeof current !== "number") return false;
  const daclMask = 0x150f;
  const difference = (original ^ current) & daclMask;
  const autoInheritedStatus = difference === 0x0400 &&
    !(original & (0x1000 | 0x0400)) &&
    (current & 0x0400) !== 0;
  if (difference !== 0 && !autoInheritedStatus) return false;
  const saclMask = 0x2a00;
  return !hasAccessSacl || (original & saclMask) === (current & saclMask);
}

function windowsSddlSection(
  sddl: string | null | undefined,
  section: "O" | "G" | "D" | "S"
): string | null {
  if (!sddl) return null;
  const marker = `${section}:`;
  const start = sddl.indexOf(marker);
  if (start < 0) return null;
  let end = sddl.length;
  for (const other of ["O:", "G:", "D:", "S:"]) {
    if (other === marker) continue;
    const index = sddl.indexOf(other, start + 2);
    if (index >= 0 && index < end) end = index;
  }
  return sddl.slice(start, end);
}

function parseWindowsSddlAces(sddl: string): {
  dacl: Array<{ order: number; type: string; flags: string; rights: string; accessMask: number | null; sid: string }>;
  sacl: Array<{ order: number; type: string; flags: string; rights: string; accessMask: number | null; sid: string }>;
} {
  const parseSection = (section: "D" | "S") => {
    const sectionText = windowsSddlSection(sddl, section);
    if (!sectionText) return [];
    const body = sectionText.slice(2);
    const entries: Array<{ order: number; type: string; flags: string; rights: string; accessMask: number | null; sid: string }> = [];
    const acePattern = /\(([^()]*)\)/g;
    for (let match = acePattern.exec(body); match; match = acePattern.exec(body)) {
      const fields = match[1].split(";");
      const rights = fields[2] ?? "";
      entries.push({
        order: entries.length,
        type: fields[0] ?? "",
        flags: fields[1] ?? "",
        rights,
        accessMask: parseWindowsSddlRights(rights),
        sid: fields[5] ?? ""
      });
    }
    return entries;
  };
  return { dacl: parseSection("D"), sacl: parseSection("S") };
}

function windowsSidMatches(actual: string, principal: string): boolean {
  const sid = principal.replace(/^\*/, "");
  const sddlAliases: Record<string, string> = {
    "S-1-5-7": "AN",
    "S-1-5-32-546": "BG",
    "S-1-5-32-545": "BU"
  };
  return actual === sid || actual === sddlAliases[sid];
}

function hasWindowsDaclAce(sddl: string, principal: string, inherited?: boolean): boolean {
  return parseWindowsSddlAces(sddl).dacl.some((ace) =>
    windowsSidMatches(ace.sid, principal) &&
    (inherited === undefined || ace.flags.includes("ID") === inherited)
  );
}

function parseWindowsSddlRights(rights: string): number | null {
  if (!rights) return 0;
  if (/^0x[\da-f]+$/i.test(rights)) return Number.parseInt(rights.slice(2), 16);
  const masks: Record<string, number> = {
      CC: 0x00000001, DC: 0x00000002, LC: 0x00000004, SW: 0x00000008,
      RP: 0x00000010, WP: 0x00000020, DT: 0x00000040, LO: 0x00000080,
      CR: 0x00000100, SD: 0x00010000, RC: 0x00020000, WD: 0x00040000,
      WO: 0x00080000, GA: 0x10000000, GR: 0x80000000, GW: 0x40000000,
      GX: 0x20000000, FA: 0x001f01ff, FR: 0x00120089, FW: 0x00120116,
      FX: 0x001200a0, NW: 0x00000001, NR: 0x00000002, NX: 0x00000004
  };
  if (rights.length % 2 !== 0) return null;
  let mask = 0;
  for (let offset = 0; offset < rights.length; offset += 2) {
    const value = masks[rights.slice(offset, offset + 2)];
    if (value === undefined) return null;
    mask |= value;
  }
  return mask >>> 0;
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
