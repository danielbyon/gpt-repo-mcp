import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir, version as osVersion } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
const windowsSecurityInspectorPath = fileURLToPath(new URL("./fixtures/windows-security-inspector.ps1", import.meta.url));

type WindowsPublisherDiagnosticRecord = {
  kind: "descriptor";
  checkpoint: string;
  objectRole: "target" | "untouched-control";
  query: "production-mask" | "owner-group-dacl-only" | "owner-group-dacl-only-security-info";
  api: "GetSecurityInfo" | "GetKernelObjectSecurity";
  requestMask: number;
  requestStatus: number;
  handleValue: string;
  fileIdentity: string;
  identityStatus: number;
  grantedAccess: number | null;
  grantedAccessStatus: number;
  controlFlags: number | null;
  descriptorHex: string | null;
  operation: string;
  operationMask: number;
  operationStatus: number;
};

type WindowsPublisherResult = {
  outcome: "published" | "published-cleanup-warning" | "not-published" | "indeterminate";
  reason?: string;
};

type WindowsPublisherInvocation = {
  response: WindowsPublisherResult;
  processStatus: number | null;
  stdout: string;
  stderr: string;
};

const windowsPublisherDiagnosticCheckpoints = [
  "original-before-staging",
  "stage-after-create",
  "stage-before-owner-group",
  "stage-after-owner-group",
  "stage-before-dacl",
  "stage-after-dacl",
  "stage-after-security-metadata",
  "immediately-before-replacement",
  "immediately-after-replacement",
  "after-final-target-open",
  "after-original-handle-close",
  "after-replacement-destination-handles-close",
  "after-staging-directory-removal"
] as const;

function windowsDiagnosticEnvironment() {
  return {
    platform: process.platform,
    osVersion: osVersion(),
    architecture: process.arch,
    nodeVersion: process.version,
    filesystem: "local NTFS",
    runnerImageOS: process.env.ImageOS ?? null,
    runnerImageVersion: process.env.ImageVersion ?? null,
    workflowRunId: process.env.GITHUB_RUN_ID ?? null,
    workflowJob: process.env.GITHUB_JOB ?? null
  };
}

async function runProductionPublisherWithDiagnostics(
  configPath: string,
  content: string,
  controlPath: string,
  diagnosticsPath: string
): Promise<WindowsPublisherInvocation> {
  const helperPath = join(
    process.cwd(),
    "dist",
    "configuration-publisher",
    `config-publisher-win32-${process.arch}.exe`
  );
  const result = spawnSync(helperPath, ["--publish", configPath], {
    input: content,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...process.env,
      GPT_REPO_CONFIG_PUBLISHER_DIAGNOSTIC_PATH: diagnosticsPath,
      GPT_REPO_CONFIG_PUBLISHER_DIAGNOSTIC_CONTROL: controlPath
    }
  });
  const captured = `exit=${String(result.status)}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`;
  if (result.error) throw new Error(`Could not run the packaged Windows publisher: ${result.error.message}\n${captured}`);

  let response: WindowsPublisherResult;
  try {
    response = JSON.parse(result.stdout.trim()) as WindowsPublisherResult;
  } catch {
    throw new Error(`The packaged Windows publisher returned invalid JSON.\n${captured}`);
  }
  if (!response || !["published", "published-cleanup-warning", "not-published", "indeterminate"].includes(response.outcome)) {
    throw new Error(`The packaged Windows publisher returned an unknown outcome.\n${captured}`);
  }

  const expectedExit = response.outcome === "published" || response.outcome === "published-cleanup-warning"
    ? 0
    : response.outcome === "not-published" ? 2 : 3;
  expect(result.status, `${captured}\nhelper response: ${JSON.stringify(response)}`).toBe(expectedExit);
  return {
    response,
    processStatus: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  };
}

async function diagnosticTracePath(sandbox: string, fixture: string): Promise<string> {
  const traceDirectory = process.env.GPT_REPO_CONFIG_PUBLISHER_DIAGNOSTICS_DIR;
  const tracePath = traceDirectory
    ? join(traceDirectory, `windows-publisher-${fixture}.jsonl`)
    : join(sandbox, `windows-publisher-${fixture}.jsonl`);
  await mkdir(dirname(tracePath), { recursive: true });
  return tracePath;
}

async function recordHelperExit(
  tracePath: string,
  fixture: string,
  invocation: WindowsPublisherInvocation,
  target: { named: WindowsDescriptorSnapshot; handle: WindowsDescriptorSnapshot; sddl: string },
  control: { named: WindowsDescriptorSnapshot; handle: WindowsDescriptorSnapshot; sddl: string }
): Promise<void> {
  await appendFile(tracePath, `${JSON.stringify({
    kind: "helper-exited",
    fixture,
    environment: windowsDiagnosticEnvironment(),
    helperResult: invocation.response,
    processStatus: invocation.processStatus,
    stdout: invocation.stdout,
    stderr: invocation.stderr,
    target,
    control
  })}\n`, "utf8");
}

async function expectDiagnosticCheckpoints(
  tracePath: string,
  checkpoints: readonly string[]
): Promise<void> {
  const records = (await readFile(tracePath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as WindowsPublisherDiagnosticRecord | { kind: string });
  const descriptors = records.filter((record): record is WindowsPublisherDiagnosticRecord => record.kind === "descriptor");

  for (const checkpoint of checkpoints) {
    for (const objectRole of ["target", "untouched-control"] as const) {
      const observations = descriptors.filter((record) => record.checkpoint === checkpoint && record.objectRole === objectRole);
      expect(
        observations.map(({ query, api }) => ({ query, api })).sort((left, right) => left.query.localeCompare(right.query)),
        `${checkpoint} ${objectRole} query set`
      ).toEqual([
        { query: "owner-group-dacl-only", api: "GetKernelObjectSecurity" },
        { query: "owner-group-dacl-only-security-info", api: "GetSecurityInfo" },
        { query: "production-mask", api: "GetSecurityInfo" }
      ]);
      const productionQuery = observations.find((record) => record.query === "production-mask");
      const independentQuery = observations.find((record) => record.query === "owner-group-dacl-only");
      const sameApiIndependentQuery = observations.find((record) => record.query === "owner-group-dacl-only-security-info");
      expect(productionQuery?.requestMask, `${checkpoint} ${objectRole} production mask`).toBeGreaterThan(7);
      expect(independentQuery?.requestMask, `${checkpoint} ${objectRole} kernel owner/group/DACL mask`).toBe(7);
      expect(sameApiIndependentQuery?.requestMask, `${checkpoint} ${objectRole} GetSecurityInfo owner/group/DACL mask`).toBe(7);
      expect(observations.every((record) => record.handleValue === observations[0]?.handleValue),
        `${checkpoint} ${objectRole} same handle`).toBe(true);
      expect(observations.every((record) => record.fileIdentity === observations[0]?.fileIdentity),
        `${checkpoint} ${objectRole} same file identity`).toBe(true);
      for (const record of observations) {
        expect(record.requestStatus, `${checkpoint} ${objectRole} ${record.query} status`).toBe(0);
        expect(record.identityStatus, `${checkpoint} ${objectRole} file identity status`).toBe(0);
        expect(record.grantedAccessStatus, `${checkpoint} ${objectRole} handle access status`).toBe(0);
        expect(record.grantedAccess, `${checkpoint} ${objectRole} granted handle access`).not.toBeNull();
        expect(record.fileIdentity, `${checkpoint} ${objectRole} file identity`).not.toBe("");
        expect(record.controlFlags, `${checkpoint} ${objectRole} descriptor control flags`).not.toBeNull();
        expect(record.descriptorHex, `${checkpoint} ${objectRole} raw descriptor`).not.toBe("");
      }
      if ([
        "stage-after-owner-group",
        "stage-after-dacl",
        "immediately-after-replacement",
        "after-staging-directory-removal"
      ].includes(checkpoint)) {
        expect(observations.every((record) => record.operationStatus === 0),
          `${checkpoint} ${objectRole} operation status`).toBe(true);
      }
    }
  }
  expect(records.some((record) => record.kind === "helper-exited"), "helper-exit observation").toBe(true);
  expect(records.some((record) => record.kind === "security-comparison"),
    "in-memory security comparison observation").toBe(true);
}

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

  test.skipIf(process.platform !== "linux")("preserves named-user and named-group ACLs with a restrictive mask", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "named-acl.json");
    await writeFile(configPath, "original named ACL registry\n", { mode: 0o600 });

    // Numeric principals keep this fixture independent of machine-local accounts; the mask limits their effective access.
    execFileSync("setfacl", ["-m", "u:12345:rwx,g:23456:rwx,m::r--,o::---", configPath]);
    const beforeStat = await stat(configPath);
    const aclBefore = execFileSync("getfacl", ["-cp", configPath], { encoding: "utf8" });
    expect(aclBefore).toContain("user:12345:rwx");
    expect(aclBefore).toContain("group:23456:rwx");
    expect(aclBefore).toContain("mask::r--");

    const result = await publishConfiguration(configPath, "replacement named ACL registry\n");

    const afterStat = await stat(configPath);
    expect(result).toEqual({ outcome: "published" });
    expect(await readFile(configPath, "utf8")).toBe("replacement named ACL registry\n");
    expect(afterStat.uid).toBe(beforeStat.uid);
    expect(afterStat.gid).toBe(beforeStat.gid);
    expect(afterStat.mode & 0o777).toBe(beforeStat.mode & 0o777);
    expect(afterStat.mode & 0o777).toBe(0o640);
    expect(execFileSync("getfacl", ["-cp", configPath], { encoding: "utf8" })).toBe(aclBefore);
  });

  test.skipIf(process.platform !== "darwin")("preserves macOS extended ACLs when replacing a registry", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "extended-acl.json");
    await writeFile(configPath, "original extended ACL registry\n", { mode: 0o640 });
    const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
    const group = execFileSync("id", ["-gn"], { encoding: "utf8" }).trim();
    execFileSync("chmod", ["+a", `user:${user} allow read`, configPath]);
    execFileSync("chmod", ["+a", `group:${group} allow read`, configPath]);

    const readExtendedAcl = () => execFileSync("ls", ["-le", configPath], { encoding: "utf8" })
      .split(/\r?\n/)
      .filter((line) => /^\s*\d+:\s/.test(line));
    const beforeStat = await stat(configPath);
    const aclBefore = readExtendedAcl();
    expect(aclBefore).toEqual(expect.arrayContaining([
      expect.stringContaining(`user:${user} allow read`),
      expect.stringContaining(`group:${group} allow read`)
    ]));

    const result = await publishConfiguration(configPath, "replacement extended ACL registry\n");

    const afterStat = await stat(configPath);
    expect(result).toEqual({ outcome: "published" });
    expect(await readFile(configPath, "utf8")).toBe("replacement extended ACL registry\n");
    expect(afterStat.uid).toBe(beforeStat.uid);
    expect(afterStat.gid).toBe(beforeStat.gid);
    expect(afterStat.mode & 0o777).toBe(beforeStat.mode & 0o777);
    expect(readExtendedAcl()).toEqual(aclBefore);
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

  test.skipIf(process.platform !== "win32").each([
    "default",
    "protected",
    "inherited",
    "inherited-only"
  ] as const)(
    "preserves the %s DACL through the production publisher",
    async (fixture) => {
      const sandbox = await createSandbox();
      const configPath = join(sandbox, `config-${fixture}.json`);
      const peerPath = join(sandbox, `peer-${fixture}.json`);
      const existingParentPrincipal = "*S-1-5-11";
      const addedParentPrincipal = "*S-1-5-7";
      const explicitChildPrincipal = "*S-1-5-32-546";
      const inheritedOnly = fixture === "inherited-only";
      const hasExistingParentAce = fixture === "protected" || fixture === "inherited" || fixture === "inherited-only";

      if (hasExistingParentAce) {
        execFileSync("icacls.exe", [sandbox, "/grant", `${existingParentPrincipal}:(OI)(CI)(RX)`], { stdio: "ignore" });
      }
      await writeFile(configPath, "original security fixture\n");
      await writeFile(peerPath, "peer security fixture\n");
      if (!inheritedOnly) {
        for (const path of [configPath, peerPath]) {
          execFileSync("icacls.exe", [path, "/grant", `${explicitChildPrincipal}:(R)`], { stdio: "ignore" });
        }
      }
      if (fixture === "protected") {
        execFileSync("icacls.exe", [configPath, "/inheritance:d"], { stdio: "ignore" });
      }

      const original = inspectWindowsDescriptor(configPath);
      const peerBefore = inspectWindowsDescriptor(peerPath);
      const diagnosticsPath = await diagnosticTracePath(sandbox, fixture);
      await appendFile(diagnosticsPath, `${JSON.stringify({
        kind: "external-before-staging",
        fixture,
        environment: windowsDiagnosticEnvironment(),
        target: {
          named: original,
          handle: inspectWindowsDescriptor(configPath, "handle"),
          sddl: readWindowsDaclSddl(configPath)
        },
        control: {
          named: peerBefore,
          handle: inspectWindowsDescriptor(peerPath, "handle"),
          sddl: readWindowsDaclSddl(peerPath)
        }
      })}\n`, "utf8");
      const independentBefore = inheritedOnly
        ? { handle: inspectWindowsDescriptor(configPath, "handle"), sddl: readWindowsDaclSddl(configPath) }
        : undefined;
      if (independentBefore)
        console.info(`Windows ${fixture} DACL before publication ${JSON.stringify({ named: original, ...independentBefore })}`);
      expect(original.owner).toBeTypeOf("string");
      expect(original.group).toBeTypeOf("string");
      if (independentBefore) expect(independentBefore.handle).toEqual(original);
      if (!inheritedOnly) {
        expect(hasWindowsAce(original, "S-1-5-32-546", false)).toBe(true);
      } else {
        expect(original.aces.length).toBeGreaterThan(0);
        expect(original.aces.every((ace) => (ace.flags & 0x10) !== 0)).toBe(true);
      }
      expect(original.daclProtected).toBe(fixture === "protected");
      if (fixture === "inherited" || fixture === "inherited-only")
        expect(hasWindowsAce(original, "S-1-5-11", true)).toBe(true);
      if (fixture === "protected")
        expect(original.aces.some((ace) => (ace.flags & 0x10) !== 0)).toBe(false);
      if (fixture !== "protected") expect(original.aces).toEqual(peerBefore.aces);

      const invocation = await runProductionPublisherWithDiagnostics(
        configPath,
        "replacement security fixture\n",
        peerPath,
        diagnosticsPath
      );
      const result = invocation.response;
      const after = inspectWindowsDescriptor(configPath);
      const handleAfterExit = inspectWindowsDescriptor(configPath, "handle");
      const sddlAfterExit = readWindowsDaclSddl(configPath);
      const peerAfter = inspectWindowsDescriptor(peerPath);
      const independentAfter = inheritedOnly
        ? { handle: inspectWindowsDescriptor(configPath, "handle"), sddl: readWindowsDaclSddl(configPath) }
        : undefined;
      await recordHelperExit(
        diagnosticsPath,
        fixture,
        invocation,
        { named: after, handle: handleAfterExit, sddl: sddlAfterExit },
        { named: peerAfter, handle: inspectWindowsDescriptor(peerPath, "handle"), sddl: readWindowsDaclSddl(peerPath) }
      );
      await expectDiagnosticCheckpoints(diagnosticsPath, windowsPublisherDiagnosticCheckpoints);
      console.info(`Windows publisher raw descriptor trace fixture=${fixture} path=${diagnosticsPath}`);
      if (independentAfter)
        console.info(`Windows ${fixture} DACL after publication ${JSON.stringify({ named: after, ...independentAfter })}`);

      expect(result).toEqual({ outcome: "published" });
      expect(await readFile(configPath, "utf8")).toBe("replacement security fixture\n");
      expect(await readFile(peerPath, "utf8")).toBe("peer security fixture\n");
      if (independentAfter) {
        expect(independentAfter.handle).toEqual(after);
        expect(independentAfter.sddl).toBe(independentBefore?.sddl);
      }
      expectWindowsDescriptorPreserved(original, after);
      expect(peerAfter).toEqual(peerBefore);

      if (fixture !== "default") {
        const directoryBeforeAddition = inspectWindowsDescriptor(sandbox);
        expect(hasWindowsAce(directoryBeforeAddition, "S-1-5-7", false)).toBe(false);
        execFileSync("icacls.exe", [sandbox, "/grant", `${addedParentPrincipal}:(OI)(CI)(RX)`], { stdio: "ignore" });
        const targetAfterAddition = inspectWindowsDescriptor(configPath);
        const peerAfterAddition = inspectWindowsDescriptor(peerPath);
        expect(hasWindowsAce(peerAfterAddition, "S-1-5-7", true)).toBe(true);
        if (fixture === "protected") {
          expect(targetAfterAddition).toEqual(after);
          expect(hasWindowsAce(targetAfterAddition, "S-1-5-7", true)).toBe(false);
        } else {
          expect(hasWindowsAce(targetAfterAddition, "S-1-5-7", true)).toBe(true);
          expect(targetAfterAddition.aces).toEqual(peerAfterAddition.aces);
        }

        execFileSync("icacls.exe", [sandbox, "/remove:g", addedParentPrincipal], { stdio: "ignore" });
        const targetAfterRemoval = inspectWindowsDescriptor(configPath);
        const peerAfterRemoval = inspectWindowsDescriptor(peerPath);
        expect(hasWindowsAce(peerAfterRemoval, "S-1-5-7", true)).toBe(false);
        if (fixture === "protected") {
          expect(targetAfterRemoval).toEqual(after);
        } else {
          expect(hasWindowsAce(targetAfterRemoval, "S-1-5-7", true)).toBe(false);
          expect(targetAfterRemoval.aces).toEqual(peerAfterRemoval.aces);
        }

        if (hasExistingParentAce) {
          execFileSync("icacls.exe", [sandbox, "/remove:g", existingParentPrincipal], { stdio: "ignore" });
          const targetAfterExistingRemoval = inspectWindowsDescriptor(configPath);
          const peerAfterExistingRemoval = inspectWindowsDescriptor(peerPath);
          if (fixture === "protected") {
            expect(hasWindowsAce(targetAfterExistingRemoval, "S-1-5-11", false)).toBe(true);
            expect(hasWindowsAce(targetAfterExistingRemoval, "S-1-5-11", true)).toBe(false);
            expect(hasWindowsAce(peerAfterExistingRemoval, "S-1-5-11", true)).toBe(false);
          } else {
            expect(hasWindowsAce(targetAfterExistingRemoval, "S-1-5-11", true)).toBe(false);
            expect(hasWindowsAce(peerAfterExistingRemoval, "S-1-5-11", true)).toBe(false);
            expect(targetAfterExistingRemoval.aces).toEqual(peerAfterExistingRemoval.aces);
          }
          if (!inheritedOnly)
            expect(hasWindowsAce(targetAfterExistingRemoval, "S-1-5-32-546", false)).toBe(true);
        }
      }
    },
    30_000
  );

  test.skipIf(process.platform !== "win32")(
    "reports indeterminate persistence when cleanup changes an unmarked inherited DACL",
    async () => {
      const sandbox = await createSandbox();
      const configPath = join(sandbox, "unmarked-inherited.json");
      const peerPath = join(sandbox, "unmarked-inherited-peer.json");
      await writeFile(configPath, "original unmarked inherited registry\n");
      await writeFile(peerPath, "untouched unmarked inherited control\n");
      const diagnosticsPath = await diagnosticTracePath(sandbox, "unmarked-inherited");
      const before = inspectWindowsDescriptor(configPath);
      const handleBefore = inspectWindowsDescriptor(configPath, "handle");
      const sddlBefore = readWindowsDaclSddl(configPath);
      await appendFile(diagnosticsPath, `${JSON.stringify({
        kind: "external-before-staging",
        fixture: "unmarked-inherited",
        environment: windowsDiagnosticEnvironment(),
        target: { named: before, handle: handleBefore, sddl: sddlBefore },
        control: {
          named: inspectWindowsDescriptor(peerPath),
          handle: inspectWindowsDescriptor(peerPath, "handle"),
          sddl: readWindowsDaclSddl(peerPath)
        }
      })}\n`, "utf8");
      console.info(`Windows unmarked inherited DACL before publication ${JSON.stringify({
        named: before,
        handle: handleBefore,
        sddl: sddlBefore
      })}`);
      expect(handleBefore).toEqual(before);
      expect(before.daclProtected).toBe(false);
      expect(before.controlFlags & 0x0400).toBe(0);
      expect(before.aces.length).toBeGreaterThan(0);
      expect(before.aces.every((ace) => (ace.flags & 0x10) !== 0)).toBe(true);

      const invocation = await runProductionPublisherWithDiagnostics(
        configPath,
        "replacement unmarked inherited registry\n",
        peerPath,
        diagnosticsPath
      );
      const result = invocation.response;
      const contentsAfter = await readFile(configPath, "utf8");
      const after = inspectWindowsDescriptor(configPath);
      const handleAfter = inspectWindowsDescriptor(configPath, "handle");
      const sddlAfter = readWindowsDaclSddl(configPath);
      await recordHelperExit(
        diagnosticsPath,
        "unmarked-inherited",
        invocation,
        { named: after, handle: handleAfter, sddl: sddlAfter },
        {
          named: inspectWindowsDescriptor(peerPath),
          handle: inspectWindowsDescriptor(peerPath, "handle"),
          sddl: readWindowsDaclSddl(peerPath)
        }
      );
      await expectDiagnosticCheckpoints(diagnosticsPath, windowsPublisherDiagnosticCheckpoints);
      console.info(`Windows publisher raw descriptor trace fixture=unmarked-inherited path=${diagnosticsPath}`);
      console.info(`Windows unmarked inherited DACL after publication ${JSON.stringify({
        named: after,
        handle: handleAfter,
        sddl: sddlAfter
      })}`);
      expect(result).toMatchObject({
        outcome: "indeterminate",
        reason: expect.stringContaining("DACL inheritance flags differ from the original")
      });
      expect(contentsAfter).toBe("replacement unmarked inherited registry\n");
      expect(handleAfter).toEqual(after);
      expect(after.fileIdentity).not.toBe(before.fileIdentity);
      expect(after.controlFlags & 0x0400).toBe(0x0400);
      expect(after.aces.every((ace) => (ace.flags & 0x10) === 0)).toBe(true);
      const aceFields = (descriptor: WindowsDescriptorSnapshot) => descriptor.aces.map((ace) => ({
        order: ace.order,
        type: ace.type,
        accessMask: ace.accessMask,
        sid: ace.sid
      }));
      expect(aceFields(after)).toEqual(aceFields(before));
      expect(sddlAfter).not.toBe(sddlBefore);
    },
    30_000
  );

  test.skipIf(process.platform !== "win32")(
    "compares parent inheritance changes for an unmarked DACL with an untouched sibling",
    async () => {
      const sandbox = await createSandbox();
      const configPath = join(sandbox, "unmarked-parent-change.json");
      const peerPath = join(sandbox, "unmarked-parent-change-peer.json");
      const addedParentPrincipal = "*S-1-5-7";
      const parentSddlBefore = readWindowsDaclSddl(sandbox, "Directory");
      await writeFile(configPath, "original unmarked parent-change registry\n");
      await writeFile(peerPath, "untouched unmarked parent-change control\n");

      const before = inspectWindowsDescriptor(configPath);
      const peerBefore = inspectWindowsDescriptor(peerPath);
      const parentHasInheritedFileAce = [...parentSddlBefore.matchAll(/\(([^()]*)\)/g)].some((match) => {
        const fields = match[1].split(";");
        return fields[1]?.includes("ID") && fields[1].includes("OI");
      });
      const parentHasInheritedSystemAce = [...parentSddlBefore.matchAll(/\(([^()]*)\)/g)].some((match) => {
        const fields = match[1].split(";");
        return fields[1]?.includes("ID") && fields[1].includes("OI") && fields.at(-1) === "SY";
      });
      const diagnosticsPath = await diagnosticTracePath(sandbox, "unmarked-parent-change");
      await appendFile(diagnosticsPath, `${JSON.stringify({
        kind: "external-before-staging",
        fixture: "unmarked-parent-change",
        environment: windowsDiagnosticEnvironment(),
        parentSddlBefore,
        target: {
          named: before,
          handle: inspectWindowsDescriptor(configPath, "handle"),
          sddl: readWindowsDaclSddl(configPath)
        },
        control: {
          named: peerBefore,
          handle: inspectWindowsDescriptor(peerPath, "handle"),
          sddl: readWindowsDaclSddl(peerPath)
        }
      })}\n`, "utf8");
      expect(before.daclProtected).toBe(false);
      expect(before.controlFlags & 0x0400).toBe(0);
      expect(before.aces.some((ace) => (ace.flags & 0x10) !== 0)).toBe(true);
      expect(parentHasInheritedFileAce).toBe(true);
      expect(parentHasInheritedSystemAce).toBe(true);
      expect(peerBefore.aces).toEqual(before.aces);

      const invocation = await runProductionPublisherWithDiagnostics(
        configPath,
        "replacement unmarked parent-change registry\n",
        peerPath,
        diagnosticsPath
      );
      const helperResult = invocation.response;
      const after = inspectWindowsDescriptor(configPath);
      const peerAfter = inspectWindowsDescriptor(peerPath);
      await recordHelperExit(
        diagnosticsPath,
        "unmarked-parent-change",
        invocation,
        { named: after, handle: inspectWindowsDescriptor(configPath, "handle"), sddl: readWindowsDaclSddl(configPath) },
        { named: peerAfter, handle: inspectWindowsDescriptor(peerPath, "handle"), sddl: readWindowsDaclSddl(peerPath) }
      );
      await expectDiagnosticCheckpoints(diagnosticsPath, windowsPublisherDiagnosticCheckpoints);
      expect(await readFile(configPath, "utf8")).toBe("replacement unmarked parent-change registry\n");

      execFileSync("icacls.exe", [sandbox, "/grant", `${addedParentPrincipal}:(OI)(CI)(RX)`], { stdio: "ignore" });
      const afterAddition = inspectWindowsDescriptor(configPath);
      const peerAfterAddition = inspectWindowsDescriptor(peerPath);
      await appendFile(diagnosticsPath, `${JSON.stringify({
        kind: "parent-change",
        checkpoint: "after-parent-ace-addition",
        parentSddl: readWindowsDaclSddl(sandbox, "Directory"),
        target: afterAddition,
        untouchedControl: peerAfterAddition
      })}\n`, "utf8");
      expect(hasWindowsAce(afterAddition, "S-1-5-7", true)).toBe(true);
      expect(hasWindowsAce(peerAfterAddition, "S-1-5-7", true)).toBe(true);

      execFileSync("icacls.exe", [sandbox, "/remove:g", addedParentPrincipal], { stdio: "ignore" });
      const afterAddedAceRemoval = inspectWindowsDescriptor(configPath);
      const peerAfterAddedAceRemoval = inspectWindowsDescriptor(peerPath);
      await appendFile(diagnosticsPath, `${JSON.stringify({
        kind: "parent-change",
        checkpoint: "after-added-parent-ace-removal",
        parentSddl: readWindowsDaclSddl(sandbox, "Directory"),
        target: afterAddedAceRemoval,
        untouchedControl: peerAfterAddedAceRemoval
      })}\n`, "utf8");

      try {
        const inheritanceProtectionOutput = execFileSync("icacls.exe", [sandbox, "/inheritance:r"], {
          encoding: "utf8"
        });
        const inheritedParentAceRemovalOutput = execFileSync(
          "icacls.exe",
          [sandbox, "/remove:g", "*S-1-5-18"],
          { encoding: "utf8" }
        );
        const afterPreexistingParentAceRemoval = inspectWindowsDescriptor(configPath);
        const peerAfterPreexistingParentAceRemoval = inspectWindowsDescriptor(peerPath);
        const parentSddlAfterRemoval = readWindowsDaclSddl(sandbox, "Directory");
        await appendFile(diagnosticsPath, `${JSON.stringify({
          kind: "parent-change",
          checkpoint: "after-preexisting-inherited-parent-ace-removed",
          parentSddl: parentSddlAfterRemoval,
          inheritanceProtectionOutput,
          inheritedParentAceRemovalOutput,
          target: afterPreexistingParentAceRemoval,
          untouchedControl: peerAfterPreexistingParentAceRemoval
        })}\n`, "utf8");

        expect(afterAddition.aces).toEqual(peerAfterAddition.aces);
        expect(hasWindowsAce(afterAddedAceRemoval, "S-1-5-7", true)).toBe(false);
        expect(hasWindowsAce(peerAfterAddedAceRemoval, "S-1-5-7", true)).toBe(false);
        expect(afterAddedAceRemoval.aces).toEqual(peerAfterAddedAceRemoval.aces);
        expect(parentSddlBefore).not.toBe(parentSddlAfterRemoval);
        expect([...parentSddlAfterRemoval.matchAll(/\(([^()]*)\)/g)].some((match) => {
          return match[1].split(";").at(-1) === "SY";
        })).toBe(false);
        expect(afterPreexistingParentAceRemoval.aces).toEqual(peerAfterPreexistingParentAceRemoval.aces);
      } finally {
        execFileSync("icacls.exe", [sandbox, "/grant", "*S-1-5-32-544:(OI)(CI)(F)"], { stdio: "ignore" });
      }
      console.info(`Windows unmarked parent-change trace fixture result=${JSON.stringify(helperResult)} path=${diagnosticsPath}`);
    },
    30_000
  );

  test.skipIf(process.platform !== "win32")("reports the staged DACL control mismatch category", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "dacl-control-mismatch.json");
    await writeFile(configPath, "original mismatch registry\n");
    const descriptorBefore = inspectWindowsDescriptor(configPath);

    const result = await publishConfiguration(configPath, "replacement mismatch registry\n", {
      helperPath: getTestHelperPath(),
      fault: "security-stage-dacl-control-mismatch"
    });

    expect(result).toMatchObject({
      outcome: "not-published",
    reason: expect.stringContaining("Security DACL control flags differ from the original")
    });
    expect(await readFile(configPath, "utf8")).toBe("original mismatch registry\n");
    expect(inspectWindowsDescriptor(configPath)).toEqual(descriptorBefore);
  });

  test.skipIf(process.platform !== "win32")("keeps the staged DACL mismatch category when control flags also differ", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "dacl-category-staging-mismatch.json");
    await writeFile(configPath, "original staging category registry\n");
    const descriptorBefore = inspectWindowsDescriptor(configPath);
    expect(descriptorBefore.daclProtected).toBe(false);

    const result = await publishConfiguration(configPath, "replacement staging category registry\n", {
      helperPath: getTestHelperPath(),
      fault: "security-stage-dacl-category-mismatch"
    });

    expect(result).toMatchObject({
      outcome: "not-published",
      reason: expect.stringContaining("DACL presence differs from the original")
    });
    const reason = result && "reason" in result ? result.reason : "";
    expect(reason).not.toContain("control flags differ");
    expect(await readFile(configPath, "utf8")).toBe("original staging category registry\n");
    expect(inspectWindowsDescriptor(configPath)).toEqual(descriptorBefore);
  });

  test.skipIf(process.platform !== "win32")("reports a final DACL control verification mismatch without changing the published descriptor", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "dacl-control-final-mismatch.json");
    await writeFile(configPath, "original final mismatch registry\n");
    execFileSync("icacls.exe", [configPath, "/grant", "*S-1-5-32-546:(R)"], { stdio: "ignore" });
    const descriptorBefore = inspectWindowsDescriptor(configPath);
    const handleBefore = inspectWindowsDescriptor(configPath, "handle");
    const sddlBefore = readWindowsDaclSddl(configPath);
    console.info(`Windows injected final mismatch before cleanup ${JSON.stringify({
      named: descriptorBefore,
      handle: handleBefore,
      sddl: sddlBefore
    })}`);
    expect(descriptorBefore.daclProtected).toBe(false);
    expect(handleBefore).toEqual(descriptorBefore);

    const result = await publishConfiguration(configPath, "replacement final mismatch registry\n", {
      helperPath: getTestHelperPath(),
      fault: "security-final-dacl-control-mismatch"
    });

    expect(result).toMatchObject({
      outcome: "indeterminate",
      reason: expect.stringContaining("Security DACL control flags differ from the original")
    });
    expect(await readFile(configPath, "utf8")).toBe("replacement final mismatch registry\n");
    expect((await readdir(sandbox)).filter((name) => name.startsWith(".config-publisher-"))).toEqual([]);
    const descriptorAfter = inspectWindowsDescriptor(configPath);
    const handleAfter = inspectWindowsDescriptor(configPath, "handle");
    const sddlAfter = readWindowsDaclSddl(configPath);
    console.info(`Windows injected final mismatch after cleanup ${JSON.stringify({
      named: descriptorAfter,
      handle: handleAfter,
      sddl: sddlAfter
    })}`);
    expect(handleAfter).toEqual(descriptorAfter);
    expect(sddlAfter).toBe(sddlBefore);
    expect(descriptorAfter.aces).toEqual(descriptorBefore.aces);
    expect(descriptorAfter.controlFlags).toBe(descriptorBefore.controlFlags);
  }, 20_000);

  test.skipIf(process.platform !== "win32")("keeps the published DACL mismatch category when control flags also differ", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "dacl-category-final-mismatch.json");
    await writeFile(configPath, "original final category registry\n");
    execFileSync("icacls.exe", [configPath, "/grant", "*S-1-5-32-546:(R)"], { stdio: "ignore" });
    const descriptorBefore = inspectWindowsDescriptor(configPath);
    expect(descriptorBefore.daclProtected).toBe(false);

    const result = await publishConfiguration(configPath, "replacement final category registry\n", {
      helperPath: getTestHelperPath(),
      fault: "security-final-dacl-category-mismatch"
    });

    expect(result).toMatchObject({
      outcome: "indeterminate",
      reason: expect.stringContaining("DACL presence differs from the original")
    });
    const reason = result && "reason" in result ? result.reason : "";
    expect(reason).not.toContain("control flags differ");
    expect(await readFile(configPath, "utf8")).toBe("replacement final category registry\n");
    const descriptorAfter = inspectWindowsDescriptor(configPath);
    expect(descriptorAfter.aces).toEqual(descriptorBefore.aces);
    expect(descriptorAfter.controlFlags).toBe(descriptorBefore.controlFlags);
  });

  test.skipIf(process.platform !== "win32")("retries access-control inspection and preserves the mandatory label", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config-security-retry.json");
    await writeFile(configPath, "original security retry fixture\n");
    execFileSync("icacls.exe", [configPath, "/setintegritylevel", "L"], { stdio: "ignore" });
    const descriptorBefore = inspectWindowsDescriptor(configPath);
    const labelBefore = readWindowsIntegrityLabel(configPath);
    expect(labelBefore).toContain("Low Mandatory Level");

    const result = await publishConfiguration(configPath, "replacement security retry fixture\n", {
      helperPath: getTestHelperPath(),
      fault: "security-read-retry"
    });

    expect(result).toEqual({ outcome: "published" });
    expect(await readFile(configPath, "utf8")).toBe("replacement security retry fixture\n");
    expectWindowsDescriptorPreserved(descriptorBefore, inspectWindowsDescriptor(configPath));
    expect(readWindowsIntegrityLabel(configPath)).toBe(labelBefore);
  });

  test.skipIf(process.platform !== "win32")("fails closed when access-control inspection needs an unavailable security privilege", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "config-security-privilege-unavailable.json");
    await writeFile(configPath, "original security privilege fixture\n");
    execFileSync("icacls.exe", [configPath, "/setintegritylevel", "L"], { stdio: "ignore" });
    const descriptorBefore = inspectWindowsDescriptor(configPath);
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
    expectWindowsDescriptorUnchanged(descriptorBefore, inspectWindowsDescriptor(configPath));
    expect(readWindowsIntegrityLabel(configPath)).toBe(labelBefore);
  });

  test.skipIf(process.platform !== "win32")("retains a read-only Windows destination and its descriptor", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "read-only.json");
    await writeFile(configPath, "original read-only registry\n");
    const descriptorBefore = inspectWindowsDescriptor(configPath);
    execFileSync("attrib.exe", ["+R", configPath]);

    try {
      await expect(validateConfigurationPath(configPath)).resolves.toMatchObject({ outcome: "not-published" });
      const result = await publishConfiguration(configPath, "replacement\n");
      expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("writable") });
      expect(await readFile(configPath, "utf8")).toBe("original read-only registry\n");
      expectWindowsDescriptorUnchanged(descriptorBefore, inspectWindowsDescriptor(configPath));
    } finally {
      execFileSync("attrib.exe", ["-R", configPath]);
    }
  });

  test.skipIf(process.platform !== "win32")("keeps retained prepublication staging data owner-only", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "retained-stage.json");
    await writeFile(configPath, "original registry\n");
    const destinationBefore = inspectWindowsDescriptor(configPath);

    const result = await publishConfiguration(configPath, "replacement secret\n", {
      helperPath: getTestHelperPath(),
      fault: "leave-private-stage-before-publish"
    });

    expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("owner-only") });
    expect(await readFile(configPath, "utf8")).toBe("original registry\n");
    expectWindowsDescriptorUnchanged(destinationBefore, inspectWindowsDescriptor(configPath));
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
    const descriptorBefore = inspectWindowsDescriptor(configPath);

    try {
      const result = await publishConfiguration(configPath, "replacement\n");
      expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("private staging directory") });
      expect(await readFile(configPath, "utf8")).toBe("original access-denied registry\n");
      expectWindowsDescriptorUnchanged(descriptorBefore, inspectWindowsDescriptor(configPath));
    } finally {
      execFileSync("icacls.exe", [sandbox, "/remove:d", account], { stdio: "ignore" });
    }
  });

  test.skipIf(process.platform !== "win32")("retains the original after a Windows sharing violation", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "sharing-violation.json");
    await writeFile(configPath, "original sharing registry\n");
    const descriptorBefore = inspectWindowsDescriptor(configPath);
    const lock = startWindowsReadLock(configPath, sandbox);

    try {
      await waitForFile(lock.readyPath, lock.closed);
      const result = await publishConfiguration(configPath, "replacement\n");
      expect(result).toMatchObject({ outcome: "not-published", reason: expect.stringContaining("replacement did not publish") });
      expect(await readFile(configPath, "utf8")).toBe("original sharing registry\n");
      expectWindowsDescriptorUnchanged(descriptorBefore, inspectWindowsDescriptor(configPath));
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
    const descriptorBefore = process.platform === "win32" ? inspectWindowsDescriptor(configPath) : undefined;

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "fail-before-publish"
    });

    expect(result).toMatchObject({ outcome: "not-published" });
    expect(await readFile(configPath, "utf8")).toBe("original\n");
    if (process.platform !== "win32") expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    if (descriptorBefore !== undefined)
      expectWindowsDescriptorUnchanged(descriptorBefore, inspectWindowsDescriptor(configPath));
  });

  test.skipIf(process.platform !== "win32")("escapes native failure reasons in the helper response", async () => {
    const sandbox = await createSandbox();
    const configPath = join(sandbox, "json-escape.json");
    await writeFile(configPath, "original\n");
    const descriptorBefore = inspectWindowsDescriptor(configPath);

    const result = await publishConfiguration(configPath, "replacement\n", {
      helperPath: getTestHelperPath(),
      fault: "json-escape-before-publish"
    });

    expect(result).toEqual({
      outcome: "not-published",
      reason: 'Injected "quoted" path \\ failure\nmessage'
    });
    expect(await readFile(configPath, "utf8")).toBe("original\n");
    expectWindowsDescriptorUnchanged(descriptorBefore, inspectWindowsDescriptor(configPath));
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

type WindowsDescriptorSnapshot = {
  owner: string | null;
  group: string | null;
  fileIdentity: string;
  controlFlags: number;
  daclProtected: boolean;
  aces: Array<{
    order: number;
    type: string;
    flags: number;
    accessMask: number | null;
    sid: string | null;
    bytesHex: string;
  }>;
};

function inspectWindowsDescriptor(path: string, api: "named" | "handle" = "named"): WindowsDescriptorSnapshot {
  const output = execFileSync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    windowsSecurityInspectorPath,
    path,
    api
  ], { encoding: "utf8" });
  return JSON.parse(output.trim()) as WindowsDescriptorSnapshot;
}

function hasWindowsAce(
  descriptor: WindowsDescriptorSnapshot,
  sid: string,
  inherited?: boolean
): boolean {
  return descriptor.aces.some((ace) => ace.sid === sid && (
    inherited === undefined || Boolean(ace.flags & 0x10) === inherited
  ));
}

function windowsDaclControlFlagsCompatible(original: number, current: number): boolean {
  const daclMask = 0x150f;
  const difference = (original ^ current) & daclMask;
  const autoInheritedStatus = difference === 0x0400 &&
    !(original & (0x1000 | 0x0400)) &&
    (current & 0x0400) !== 0;
  return difference === 0 || autoInheritedStatus;
}

function expectWindowsDescriptorPreserved(
  original: WindowsDescriptorSnapshot,
  current: WindowsDescriptorSnapshot
): void {
  expect(current.owner).toBe(original.owner);
  expect(current.group).toBe(original.group);
  expect(current.daclProtected).toBe(original.daclProtected);
  expect(current.aces).toEqual(original.aces);
  expect(windowsDaclControlFlagsCompatible(original.controlFlags, current.controlFlags)).toBe(true);
}

function expectWindowsDescriptorUnchanged(
  original: WindowsDescriptorSnapshot,
  current: WindowsDescriptorSnapshot
): void {
  expect(current).toEqual(original);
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
