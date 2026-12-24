import { acquireRegistryOwner } from "../src/runtime/configuration-publisher-process.js";
import { editRegistry } from "../src/config/registry-mutation.js";
import { execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, test } from "vitest";
import { denyConfigRead } from "./fixtures/configuration-file-access.js";
import { requestFixtureConfigurationShutdown, startFixtureConfigurationServer } from "./fixtures/configuration-server-process.js";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const builtServer = join(checkout, "dist", "server.js");
const builtCli = join(checkout, "dist", "cli", "connect-gpt.js");
const windows = process.platform === "win32";
const timeout = 60_000;
const marker = "activation-marker.txt";

type CommandResult = { code: number; stdout: string; stderr: string };
type Registration = { repo_id: string; root: string; display_name: string; allow_non_git?: boolean };
type Session = { client: Client; transport: StreamableHTTPClientTransport; sessionId: string };
type RunningServer = {
  child: ChildProcess;
  clients: Client[];
  closed: Promise<void>;
  stderr: () => string;
  stopping?: Promise<void>;
};

let fixture: Awaited<ReturnType<typeof createFixture>> | undefined;

afterEach(async () => {
  const current = fixture;
  fixture = undefined;
  await current?.dispose();
}, 30_000);

test("built manual reload activates a saved root change in the same MCP session", async () => {
  const f = fixture = await createFixture();
  const original = await createRoot(f.directory, "original", "before manual reload\n");
  const replacement = await createRoot(f.directory, "replacement", "after manual reload\n");
  await save(f.config, [registration("fixture", original)]);
  const server = await f.start();
  await expectRead(server.session, "fixture", "before manual reload\n");
  const initialHash = await fingerprint(f.config);

  await save(f.config, [registration("fixture", replacement)]);
  const savedHash = await fingerprint(f.config);
  expect(savedHash).not.toBe(initialHash);
  const status = await f.cli(["config", "status"]);
  expectOutput(status, `Server PID: ${server.pid}`, `Accepted candidate: sha256=${initialHash}`,
    `Saved file: valid sha256=${savedHash} matches_accepted=false`, "generation=1 repositories=1");
  await expectRead(server.session, "fixture", "before manual reload\n");

  expectOutput(await f.cli(["config", "reload"]), `Reloaded configuration in server PID ${server.pid}`,
    `generation=2, source_sha256=${savedHash}`);
  await expectRoots(server.session, [["fixture", replacement]]);
  await expectRead(server.session, "fixture", "after manual reload\n");
  expectOutput(await f.cli(["config", "status"]), `Saved file: valid sha256=${savedHash} matches_accepted=true`,
    "generation=2 repositories=1", "Last reload outcome: accepted");
}, timeout);

test("built CLI reports saved-file failures and the retained active revision", async () => {
  const f = fixture = await createFixture();
  const original = await createRoot(f.directory, "original", "retained after rejection\n");
  await save(f.config, [registration("retained", original)]);
  const accepted = await fingerprint(f.config);
  const { pid, session } = await f.start();
  const target = instance(pid);

  async function expectRejectedCandidate(savedState: string) {
    expectFailure(await f.cli(["config", "reload", ...target]),
      "[CANDIDATE_REJECTED]", `active generation=1, source_sha256=${accepted}`);
    const status = await f.cli(["config", "status", ...target]);
    expect(status.code).toBe(1);
    expect(status.stdout).toContain(`Accepted candidate: sha256=${accepted} repositories=1`);
    expect(status.stdout).toContain(`Saved file: ${savedState}`);
    expect(status.stdout).toContain("Effective hot revision: generation=1 repositories=1");
    expect(status.stdout).toContain("Initialized restart fields: none");
    expect(status.stdout).toContain("Last reload outcome: rejected");
    expect(status.stdout).not.toContain("matches_accepted=true");
    await expectRead(session, "retained", "retained after rejection\n");
  }

  await writeFile(f.config, "{");
  await expectRejectedCandidate(`invalid-json sha256=${await fingerprint(f.config)}`);
  await rm(f.config);
  await expectRejectedCandidate("read-failed code=FILE_NOT_FOUND");
  if (process.geteuid?.() !== 0) {
    await save(f.config, [registration("retained", original)]);
    const restore = await denyConfigRead(f.config, f.directory);
    try {
      await expect(readFile(f.config)).rejects.toMatchObject({ code: expect.stringMatching(/^(EACCES|EPERM)$/) });
      await expectRejectedCandidate("read-failed code=FILE_READ_FAILED");
    } finally {
      await restore();
    }
  }
}, timeout);

test("built add and remove activate automatically through an empty registry and re-add", async () => {
  const f = fixture = await createFixture();
  const first = await createRoot(f.directory, "first", "first marker\n");
  const second = await createRoot(f.directory, "second", "second marker\n");
  await save(f.config, [registration("first", first)]);
  const { pid, session } = await f.start();
  await expectRoots(session, [["first", first]]);

  await expectActivation(f.config, await f.cli(add(second, "second")), pid, 2);
  await expectRoots(session, [["first", first], ["second", second]]);
  await expectRead(session, "second", "second marker\n");
  await expectActivation(f.config, await f.cli(["remove", "first"]), pid, 3);
  await expectRoots(session, [["second", second]]);
  await expectError(session, "repo_fetch_file", { repo_id: "first", path: marker }, "UNKNOWN_REPO");

  await expectActivation(f.config, await f.cli(["remove", "second"]), pid, 4);
  expect(await savedIds(f.config)).toEqual([]);
  expectOutput(await f.cli(["check"]), "PASS 0 repo(s) validated.");
  await expectRoots(session, []);
  await expectError(session, "repo_fetch_file", { repo_id: "second", path: marker }, "UNKNOWN_REPO");
  expect(await readFile(join(second, marker), "utf8")).toBe("second marker\n");

  await expectActivation(f.config, await f.cli(add(first, "first")), pid, 5);
  expect(await savedIds(f.config)).toEqual(["first"]);
  await expectRoots(session, [["first", first]]);
  await expectRead(session, "first", "first marker\n");
}, timeout);

test("one writer handles independent CLI edits while readers retain targeted status and reload", async () => {
  const f = fixture = await createFixture();
  await save(f.config, []);
  const writer = await f.start();
  const reader = await f.start();
  const alpha = await createRoot(f.directory, "alpha", "a");
  const beta = await createRoot(f.directory, "beta", "b");

  for (const operation of ["status", "reload"]) {
    const result = await f.cli(["config", operation]);
    expectFailure(result, "Several reachable servers", "--instance");
    expectReportedPids(result, [writer.pid, reader.pid]);
  }
  expectFailure(await f.cli([...add(alpha, "alpha"), ...instance(reader.pid)]), "reader");
  expect(await savedIds(f.config)).toEqual([]);

  const adds = await Promise.all([f.cli(add(alpha, "alpha")), f.cli(["config", ...add(beta, "beta")])]);
  for (const result of adds) expectOutput(result, "Configuration accepted by server PID " + writer.pid);
  expect((await savedIds(f.config)).sort()).toEqual(["alpha", "beta"]);
  expectOutput(await f.cli(["config", "status", ...instance(writer.pid)]), "Registry role: writer", "matches_accepted=true", "generation=3");
  await expectRoots(reader.session, []);
  expectOutput(await f.cli(["config", "status", ...instance(reader.pid)]), "Registry role: reader", "matches_accepted=false");
  expectOutput(await f.cli(["config", "reload", ...instance(reader.pid)]), "generation=2");
  await expectRead(reader.session, "alpha", "a");

  expectFailure(await f.cli(["remove", "alpha", ...instance(reader.pid)]), "reader");
  expectFailure(await f.cli(add(beta, "alpha")), "Duplicate repo_id");
  expectFailure(await f.cli(add(alpha, "different")), "Duplicate root");
  for (const result of await Promise.all([f.cli(["remove", "alpha"]), f.cli(["remove", "beta"])])) {
    expectOutput(result, "Removed repo_id=");
  }
  expect(await savedIds(f.config)).toEqual([]);
  await expectRoots(writer.session, []);
  await expectRead(reader.session, "alpha", "a");
  expectOutput(await f.cli(["config", "reload", ...instance(reader.pid)]), "generation=3");
  await expectRoots(reader.session, []);
}, timeout);

test("offline edits after writer exit leave both readers on their own revision", async () => {
  const f = fixture = await createFixture();
  const root = await createRoot(f.directory, "added", "saved");
  await save(f.config, []);
  const writer = await f.start();
  const first = await f.start();
  const second = await f.start();
  await writer.stop();
  const result = await f.cli(add(root, "added"));
  expectOutput(result, "exclusive offline ownership", "activation is unconfirmed", "Readers may still serve",
    "config status --instance", "config reload --instance", "<PID>");
  expect(result.stdout).not.toContain("no matching endpoint");
  expect(await savedIds(f.config)).toEqual(["added"]);
  for (const reader of [first, second]) {
    await expectRoots(reader.session, []);
    expectOutput(await f.cli(["config", "status", ...instance(reader.pid)]), "Registry role: reader", "matches_accepted=false");
  }
  expectOutput(await f.cli(["config", "reload", ...instance(first.pid)]), "generation=2");
  await expectRead(first.session, "added", "saved");
  await expectRoots(second.session, []);
}, timeout);

test("a long UTF-8 display name cannot suppress a confirmed removal acknowledgement", async () => {
  const f = fixture = await createFixture();
  const root = await createRoot(f.directory, "long", "saved");
  await save(f.config, [{ ...registration("long", root), display_name: "界".repeat(6_000) }]);
  const writer = await f.start();
  const removed = await f.cli(["remove", "long"]);
  expectOutput(removed, "Removed the registration matching long", "Saved fingerprint=",
    "Configuration accepted by server PID " + writer.pid);
  expect(await savedIds(f.config)).toEqual([]);
  await expectRoots(writer.session, []);
}, timeout);

test("independent offline editors wait for exclusive access before reading", async () => {
  const f = fixture = await createFixture();
  const alpha = await createRoot(f.directory, "alpha", "a");
  const beta = await createRoot(f.directory, "beta", "b");
  const results = await Promise.all([f.cli(add(alpha, "alpha")), f.cli(add(beta, "beta"))]);
  for (const result of results) expectOutput(result, "activation is unconfirmed");
  expect((await savedIds(f.config)).sort()).toEqual(["alpha", "beta"]);
}, timeout);

test("an offline owner excludes competing startup across parent aliases and replacement", async () => {
  const f = fixture = await createFixture();
  const root = await createRoot(f.directory, "added", "a");
  const directory = join(f.directory, "physical");
  const alias = join(f.directory, "alias");
  await mkdir(directory);
  await symlink(directory, alias, windows ? "junction" : "dir");
  const path = join(directory, "config.json");
  const linked = join(alias, "config.json");
  await save(path, []);
  const owner = await acquireRegistryOwner(path, "offline");
  if (!owner) throw new Error("Expected an offline owner.");
  try {
    const reader = await f.start({ config: linked });
    expectFailure(await f.cli([...add(root, "added"), ...instance(reader.pid)], { config: linked }), "reader");
    expect(await acquireRegistryOwner(linked, "server")).toBeUndefined();
    expect(await editRegistry(path, owner, {
      action: "add", repo_id: "added", display_name: "Added", mode: "read", root, allow_non_git: true
    })).toMatchObject({ outcome: "saved" });
    expect(await acquireRegistryOwner(linked, "server")).toBeUndefined();
    await expectRoots(reader.session, []);
    await reader.stop();
  } finally {
    await owner.close();
  }
  const next = await f.start({ config: linked });
  await expectRoots(next.session, [["added", root]]);
  expectOutput(await f.cli(["remove", "added", ...instance(next.pid)], { config: linked }), "Removed repo_id=added");
}, timeout);

test("built CLI rejects a PID bound to a different source without falling back", async () => {
  const f = fixture = await createFixture();
  const otherConfig = join(f.directory, "other.json");
  const original = await createRoot(f.directory, "original", "selected source marker\n");
  const otherRoot = await createRoot(f.directory, "other", "other source marker\n");
  const extra = await createRoot(f.directory, "extra", "saved only marker\n");
  await save(f.config, [registration("original", original)]);
  await save(otherConfig, [registration("other", otherRoot)]);
  const selected = await f.start();
  const other = await f.start({ config: otherConfig });
  const otherBytes = await readFile(otherConfig);
  const wrongTarget = instance(other.pid);
  const sourceError = `Server PID ${other.pid} uses a different configuration source`;

  expectFailure(await f.cli([...add(extra, "extra"), ...wrongTarget]), "not dispatched", sourceError);
  expect(await savedIds(f.config)).toEqual(["original"]);
  expectFailure(await f.cli(["remove", "original", ...wrongTarget]), "not dispatched", sourceError);
  expect(await savedIds(f.config)).toEqual(["original"]);
  expectFailure(await f.cli(["config", "status", ...wrongTarget]), sourceError);
  expectFailure(await f.cli(["config", "reload", ...wrongTarget]), sourceError);

  expect(await readFile(otherConfig)).toEqual(otherBytes);
  await expectRoots(selected.session, [["original", original]]);
  await expectRoots(other.session, [["other", otherRoot]]);
  expectOutput(await f.cli(["config", "status", ...instance(selected.pid)]),
    "matches_accepted=true", "generation=1 repositories=1");
  expectOutput(await f.cli(["config", "status", ...wrongTarget], { config: otherConfig }),
    "matches_accepted=true", "generation=1 repositories=1");
}, timeout);

test("built server resolves relative registry roots from its CWD and CLI add resolves from a separate CWD", async () => {
  const f = fixture = await createFixture();
  const configCwd = join(f.directory, "configuration");
  const serverCwd = join(f.directory, "server");
  const cliCwd = join(f.directory, "cli");
  const configPath = join(configCwd, "registry.json");
  const expected = await createRoot(serverCwd, "relative-root", "server directory marker\n");
  await createRoot(configCwd, "relative-root", "configuration directory decoy\n");
  await createRoot(cliCwd, "relative-root", "CLI directory decoy\n");
  const onboarded = await createRoot(cliCwd, "onboarded", "CLI argument marker\n");
  await save(configPath, [registration("relative", "./relative-root")]);
  const cliOptions = { cwd: cliCwd, config: configPath };
  const { pid, session } = await f.start({ cwd: serverCwd, config: configPath });

  await expectRoots(session, [["relative", expected]]);
  await expectRead(session, "relative", "server directory marker\n");
  expectOutput(await f.cli(["check"], cliOptions), "PASS 1 repo(s) validated.");
  await expectActivation(configPath, await f.cli(add("./onboarded", "onboarded"), cliOptions), pid, 2);
  await expectRoots(session, [["relative", expected], ["onboarded", onboarded]]);
  await expectRead(session, "relative", "server directory marker\n");
  await expectRead(session, "onboarded", "CLI argument marker\n");
  expectOutput(await f.cli(["check"], cliOptions), "PASS 2 repo(s) validated.");
}, timeout);

test.each(["empty", "obstructed"] as const)(
  "built server retains its active registry with %s discovery and no administrative IPC",
  async (discovery) => {
    const f = fixture = await createFixture();
    const original = await createRoot(f.directory, "original", "still active\n");
    const added = await createRoot(f.directory, "added", "saved only\n");
    const blocker = join(f.directory, "ipc-blocker");
    const blockerContents = "regular file\n";
    await writeFile(blocker, blockerContents);
    const blockedEnv = windows ? { LOCALAPPDATA: blocker } : { GPT_REPO_ADMIN_TEST_DIRECTORY: join(blocker, "admin") };
    const cliOptions = discovery === "obstructed" ? { env: blockedEnv } : {};
    await save(f.config, [registration("original", original)]);
    const { session } = await f.start({ blockedEnv });
    const discoveryFailure = windows ? "The local administrative helper failed." : "ENOTDIR";

    async function expectRetainedRegistry() {
      await expectRoots(session, [["original", original]]);
      await expectRead(session, "original", "still active\n");
      await expectError(session, "repo_fetch_file", { repo_id: "added", path: marker }, "UNKNOWN_REPO");
    }

    await expectRetainedRegistry();
    for (const command of [add(added, "added"), ["remove", "original"]]) {
      const result = await f.cli(command, cliOptions);
      expectFailure(result, discovery === "empty" ? "ownership is held" : discoveryFailure);
      expect(result.stdout).toBe("");
      expect(await savedIds(f.config)).toEqual(["original"]);
      await expectRetainedRegistry();
    }
    const saved = await readFile(f.config);
    for (const operation of ["reload", "status"]) {
      const result = await f.cli(["config", operation], cliOptions);
      expectFailure(result, "Error:", discovery === "empty"
        ? "No reachable server uses the selected configuration source."
        : discoveryFailure);
      expect(result.stdout).toBe("");
      expect(await readFile(f.config)).toEqual(saved);
      await expectRetainedRegistry();
    }
    expect(await readFile(blocker, "utf8")).toBe(blockerContents);
  }, timeout
);

test("built CLI registers, uses and removes a disposable linked worktree while preserving its files", async () => {
  const f = fixture = await createFixture();
  const primary = join(f.directory, "disposable-primary");
  const linked = join(f.directory, "disposable linked worktree");
  const branch = "registered-worktree";
  // Borrow the checkout's Git objects. The clone and linked worktree keep their own refs and metadata.
  await f.git(f.directory, ["clone", "--local", "--shared", "--single-branch", "--no-tags",
    "--config", "core.autocrlf=false", checkout, primary]);
  const initialWorktrees = await f.git(primary, ["worktree", "list", "--porcelain"]);
  await f.git(primary, ["worktree", "add", "-b", branch, linked, "HEAD"]);
  const primaryRoot = await realpath(primary);
  const linkedRoot = await realpath(linked);
  const gitLink = await readFile(join(linked, ".git"), "utf8");
  const primaryIndex = join(primary, ".git", "index");
  const packagePath = join(linked, "package.json");
  const scriptPath = join(linked, "qualification-smoke.cjs");
  const validationStarted = join(f.directory, "validation-started");
  const releaseValidation = join(f.directory, "validation-release");
  const originalPackage = await readFile(packagePath);
  const primaryHead = await f.git(primary, ["rev-parse", "HEAD"]);
  expect(gitLink).toMatch(/^gitdir: /);
  expect(await f.git(linked, ["rev-parse", "HEAD"])).toBe(primaryHead);
  expect(await f.git(primary, ["worktree", "list", "--porcelain"])).toContain(`branch refs/heads/${branch}`);
  await writeFile(join(primary, marker), "primary marker\n");
  await writeFile(join(linked, marker), "linked marker\n");
  await writeFile(packagePath, JSON.stringify({ scripts: { smoke: "node qualification-smoke.cjs" } }));
  await writeFile(scriptPath, `
const fs = require("node:fs");
const started = ${JSON.stringify(validationStarted)};
fs.writeFileSync(started + ".tmp", process.cwd());
fs.renameSync(started + ".tmp", started);
const release = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(releaseValidation)})) return;
  clearInterval(release);
  process.stdout.write(fs.readFileSync(${JSON.stringify(marker)}, "utf8"));
}, 25);
`);
  const primaryStatus = await f.git(primary, ["status", "--porcelain"]);
  const primaryIndexHash = await fingerprint(primaryIndex);
  await save(f.config, [{ repo_id: "primary", display_name: "Primary", root: primaryRoot }]);
  const { pid, session, connect, stop } = await f.start();
  await expectRead(session, "primary", "primary marker\n");

  await expectActivation(f.config, await f.cli(["add", linked, "--id", "linked", "--mode", "read"]), pid, 2);
  await expectRoots(session, [["primary", primaryRoot], ["linked", linkedRoot]]);
  await expectRead(session, "primary", "primary marker\n");
  await expectRead(session, "linked", "linked marker\n");
  const fresh = await connect();
  expect(fresh.sessionId).not.toBe(session.sessionId);
  await expectRead(fresh, "linked", "linked marker\n");
  expect(await tool(session, "repo_git_status", { repo_id: "linked" })).toMatchObject({
    structuredContent: { branch, head_sha: primaryHead }
  });
  const denied = { repo_id: "linked", path: marker, content: "must stay unchanged\n" };
  await expectError(session, "repo_write_file", denied, "WRITE_DISABLED");
  await expectError(session, "repo_validate", { repo_id: "linked", profile: "smoke" }, "OPERATIONS_DISABLED");
  expect(await readFile(join(linked, marker), "utf8")).toBe("linked marker\n");

  await expectActivation(f.config, await f.cli(["remove", "linked"]), pid, 3);
  await expectRoots(session, [["primary", primaryRoot]]);
  await expectActivation(f.config, await f.cli(["add", linked, "--id", "linked", "--mode", "ship"]), pid, 4);
  const written = "updated through the retained MCP session\n";
  expect(await tool(session, "repo_write_file", { ...denied, content: written })).toMatchObject({
    structuredContent: { changed: true, path: marker, operation_receipt: expect.any(Object) }
  });
  await expectRead(session, "linked", written);
  expect(await tool(session, "repo_search", {
    repo_id: "linked", query: "updated through the retained MCP session", include_globs: [marker]
  })).toMatchObject({
    structuredContent: { results: [{ path: marker, line: 1, text: written.trimEnd() }] }
  });
  const validationPromise = tool(session, "repo_validate", {
    repo_id: "linked", profile: "smoke", timeout_ms: 25_000
  }, 35_000);
  try {
    const validationCwd = await Promise.race([
      waitFor("linked worktree validation to start", async () =>
        readFile(validationStarted, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        })),
      validationPromise.then(() => { throw new Error("Validation finished before the release signal."); })
    ]);
    expect(await realpath(validationCwd)).toBe(linkedRoot);
    await expectActivation(f.config, await f.cli(["remove", "linked"]), pid, 5);
    await expectRoots(session, [["primary", primaryRoot]]);
    await expectRead(session, "primary", "primary marker\n");
    await expectError(fresh, "repo_fetch_file", { repo_id: "linked", path: marker }, "UNKNOWN_REPO");
    await expectError(session, "repo_write_file", denied, "UNKNOWN_REPO");
    expect(await savedIds(f.config)).toEqual(["primary"]);
    expectOutput(await f.cli(["check"]), "PASS 1 repo(s) validated.");
  } finally {
    await writeFile(releaseValidation, "");
    await Promise.allSettled([validationPromise]);
  }
  const validation = await validationPromise;
  expect(validation, JSON.stringify(validation.structuredContent)).toMatchObject({
    structuredContent: {
      status: "passed",
      commands: [{ profile: "smoke", script: "smoke", status: "passed", stdout_tail: expect.stringContaining(written.trimEnd()) }]
    }
  });
  const receiptPath = join(linked, ".chatgpt", "operations", "last-write.json");
  const receipt = await readFile(receiptPath);
  const latestValidationPath = join(linked, ".chatgpt", "validation", "latest.json");
  const latestValidation = await readFile(latestValidationPath, "utf8");
  expect(JSON.parse(latestValidation)).toMatchObject({
    validation_id: validation.structuredContent?.validation_id, status: "passed"
  });
  const linkedStatus = await f.git(linked, ["status", "--porcelain"]);

  expect(await readFile(join(linked, ".git"), "utf8")).toBe(gitLink);
  expect(await f.git(linked, ["rev-parse", "HEAD"])).toBe(primaryHead);
  expect(await f.git(linked, ["status", "--porcelain"])).toBe(linkedStatus);
  expect(await readFile(join(linked, marker), "utf8")).toBe(written);
  expect(await readFile(receiptPath)).toEqual(receipt);
  expect(await readFile(latestValidationPath, "utf8")).toBe(latestValidation);
  expectOutput(await f.cli(["config", "status", ...instance(pid)]),
    `Saved file: valid sha256=${await fingerprint(f.config)} matches_accepted=true`, "generation=5 repositories=1");
  await expectRoots(session, [["primary", primaryRoot]]);

  // Unregistration leaves the worktree on disk. Close MCP and wait for the server before deleting it.
  await stop();
  expect(await realpath(linked)).toBe(linkedRoot);
  await rm(join(linkedRoot, marker));
  await rm(scriptPath);
  await writeFile(packagePath, originalPackage);
  expect(await f.git(linkedRoot, ["status", "--porcelain"])).toBe("");
  await f.git(primary, ["worktree", "remove", "--", linkedRoot]);
  await f.git(primary, ["branch", "--delete", branch]);
  await expect(lstat(linked)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await f.git(primary, ["worktree", "list", "--porcelain"])).toBe(initialWorktrees);
  expect(await f.git(primary, ["branch", "--list", branch])).toBe("");
  expect(await readFile(join(primary, marker), "utf8")).toBe("primary marker\n");
  expect(await f.git(primary, ["rev-parse", "HEAD"])).toBe(primaryHead);
  expect(await f.git(primary, ["status", "--porcelain"])).toBe(primaryStatus);
  expect(await fingerprint(primaryIndex)).toBe(primaryIndexHash);
}, timeout);

test("built CLI privately publishes and edits a registry under POSIX umask 0022", async () => {
  const f = fixture = await createFixture();
  const root = await createRoot(f.directory, "repo", "publisher smoke marker\n");
  const second = await createRoot(f.directory, "second", "publisher edit marker\n");
  const destination = join(f.directory, "published");
  const config = join(destination, "registry.json");
  const options = { config, umask: true };
  await mkdir(destination);
  await expect(lstat(config)).rejects.toMatchObject({ code: "ENOENT" });

  expectOutput(await f.cli(add(root, "published"), options),
    "Added repo_id=published", "under exclusive offline ownership. Server activation is unconfirmed");
  const owner = await expectPrivateRegistry(config);
  expect(await savedIds(config)).toEqual(["published"]);

  expectOutput(await f.cli(add(second, "second"), options), "Added repo_id=second");
  expect(await expectPrivateRegistry(config)).toEqual(owner);
  expect(await savedIds(config)).toEqual(["published", "second"]);
  expectOutput(await f.cli(["remove", "second"], options), "Removed repo_id=second");
  expect(await expectPrivateRegistry(config)).toEqual(owner);
  expect(await savedIds(config)).toEqual(["published"]);
  expect((await readdir(destination)).sort()).toEqual(["registry.json", "registry.json.gpt-repo.lock"]);
  expectOutput(await f.cli(["check"], { config }), "PASS 1 repo(s) validated.");
  expectOutput(await f.cli(["list"], { config }), `published\trepo\t${root}`);
}, timeout);

async function createFixture() {
  const parent = windows ? process.env.USERPROFILE : "/tmp";
  if (!parent) throw new Error("The built activation suite requires USERPROFILE on Windows.");
  const directory = await mkdtemp(join(parent, "gpt-act-"));
  const config = join(directory, "registry.json");
  const appData = join(directory, "local-app-data");
  const adminDirectory = windows ? join(appData, "GPTRepoMCP", "admin") : join(directory, "ipc");
  const gitConfig = join(directory, "gitconfig");
  const children: RunningServer[] = [];
  try {
    await Promise.all([mkdir(appData), writeFile(gitConfig, "")]);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|USERPROFILE|HOMEDRIVE|HOMEPATH|TEMP|TMP|TMPDIR)$/i.test(name)
    )),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GPT_REPO_TEST_BUILT_SERVER: "1",
    GPT_REPO_ADMIN_TEST_DIRECTORY: adminDirectory,
    LOCALAPPDATA: appData
  };
  const cli = (args: string[], options: {
    cwd?: string; config?: string; env?: NodeJS.ProcessEnv; umask?: boolean;
  } = {}) => run(process.execPath, [
    ...(!windows && options.umask ? ["--import", "data:text/javascript,process.umask(0o022)"] : []),
    builtCli, ...args, "--config", options.config ?? config
  ], options.cwd ?? directory, { ...env, ...options.env });

  return {
    directory,
    config,
    cli,
    async git(cwd: string, args: string[]) {
      const result = await run("git", args, cwd, env);
      expectOutput(result);
      return result.stdout.trimEnd();
    },
    async start(options: { cwd?: string; config?: string; blockedEnv?: NodeJS.ProcessEnv } = {}) {
      const cwd = options.cwd ?? directory;
      const selectedConfig = options.config ?? config;
      const child = startFixtureConfigurationServer(builtServer, cwd, {
        ...env, ...options.blockedEnv, GPT_REPO_CONFIG: selectedConfig, GPT_REPO_HOST: "127.0.0.1", PORT: "0"
      });
      let output = "";
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-8_000); });
      child.once("error", (error) => { output += error.message; });
      const server: RunningServer = {
        child, clients: [], closed: new Promise<void>((resolve) => child.once("close", () => resolve())), stderr: () => output
      };
      children.push(server);
      const pid = child.pid;
      if (pid === undefined) {
        await server.closed;
        throw new Error(`Built server did not spawn. ${server.stderr()}`);
      }

      const port = await waitFor(`server PID ${pid} listener`, async () => {
        assertRunning(server);
        return output.match(/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/)?.[1];
      });
      if (options.blockedEnv) {
        await waitFor(`server PID ${pid} blocked IPC diagnostic`, async () => {
          assertRunning(server);
          return output.includes("administrative IPC unavailable") || undefined;
        });
      } else {
        // A loopback listener can become ready before Windows publishes its administrative pipe.
        await waitFor(`server PID ${pid} administrative status`, async () => {
          assertRunning(server);
          const status = await cli(["config", "status", ...instance(pid)], { cwd, config: selectedConfig });
          if (status.code === 1 && status.stderr.includes(`No discovered server has PID ${pid}.`)) return undefined;
          expectOutput(status, `Server PID: ${pid}`, "matches_accepted=true", "generation=1 repositories=");
          return true;
        });
      }
      const url = new URL(`http://127.0.0.1:${port}/mcp`);
      const health = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(5_000) });
      expect(await health.json()).toMatchObject({ ok: true, name: "gpt-repo-mcp" });
      expect(health.status).toBe(200);
      const connect = async (): Promise<Session> => {
        const transport = new StreamableHTTPClientTransport(url);
        const client = new Client({ name: "built-configuration-activation-test", version: "1" });
        server.clients.push(client);
        await client.connect(transport, { timeout: 10_000 });
        const sessionId = transport.sessionId;
        if (!sessionId) throw new Error(`Server PID ${pid} returned no MCP session ID.`);
        return { client, transport, sessionId };
      };
      return {
        pid,
        session: await connect(),
        connect,
        stop: () => stopServer(server, adminDirectory)
      };
    },
    async dispose() {
      const childResults = await Promise.allSettled(children.map((server) => stopServer(server, adminDirectory)));
      const errors = failures(childResults);
      if (errors.length) throw new AggregateError(errors, `Failed to quiesce activation fixture at ${directory}.`);
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    }
  };
}

function run(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { cwd, env, timeout: 35_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(new Error(`${executable} failed to run: ${stderr || error.message}`, { cause: error }));
        return;
      }
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    }).stdin?.end();
  });
}

async function waitFor<T>(label: string, condition: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  do {
    const value = await condition();
    if (value !== undefined) return value;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}.`);
}

function assertRunning(server: RunningServer) {
  if (server.child.exitCode !== null || server.child.signalCode !== null) {
    throw new Error(`Built server exited during readiness. ${server.stderr()}`);
  }
}

function stopServer(server: RunningServer, adminDirectory: string) {
  server.stopping ??= shutDownServer(server, adminDirectory);
  return server.stopping;
}

async function shutDownServer(server: RunningServer, adminDirectory: string) {
  const clientsClosed = await Promise.allSettled(server.clients.map((client) => client.close()));
  const { child, closed } = server;
  const request = requestFixtureConfigurationShutdown(child);
  let forced = false;
  const force = setTimeout(() => {
    forced = true;
    child.kill("SIGKILL");
  }, 5_000);
  try {
    const [sent] = await Promise.allSettled([request, closed]);
    if (sent.status === "rejected") throw sent.reason;
  } finally {
    clearTimeout(force);
  }
  if (forced || child.exitCode !== 0 || server.stderr().includes("administrative IPC cleanup was incomplete")) {
    throw new Error(`Server PID ${child.pid} did not shut down cleanly. ${server.stderr()}`);
  }
  if (child.pid !== undefined) {
    await waitFor(`server PID ${child.pid} discovery cleanup`, async () => {
      const entries = await readdir(adminDirectory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      return entries.some((entry) => entry.startsWith(`server-${child.pid}-`)) ? undefined : true;
    });
  }
  const errors = failures(clientsClosed);
  if (errors.length) throw new AggregateError(errors, `Failed to close MCP sessions for server PID ${child.pid}.`);
}

function failures(results: PromiseSettledResult<void>[]) {
  return results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
}

async function createRoot(parent: string, name: string, text: string) {
  const root = join(parent, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, marker), text);
  return realpath(root);
}

function registration(repo_id: string, root: string): Registration {
  return { repo_id, display_name: repo_id, root, allow_non_git: true };
}

function save(config: string, repos: Registration[]) {
  return writeFile(config, `${JSON.stringify({ repos, limits: {} }, null, 2)}\n`, { mode: 0o600 });
}

async function savedIds(config: string): Promise<string[]> {
  const { repos } = JSON.parse(await readFile(config, "utf8")) as { repos: Registration[] };
  return repos.map(({ repo_id }) => repo_id);
}

async function fingerprint(config: string) {
  return createHash("sha256").update(await readFile(config)).digest("hex");
}

async function expectPrivateRegistry(config: string) {
  const metadata = await lstat(config);
  expect(metadata.isFile()).toBe(true);
  expect(metadata.nlink).toBe(1);
  if (!windows) {
    expect(metadata.mode & 0o777).toBe(0o600);
    expect(metadata.uid).toBe(process.geteuid?.());
    return { uid: metadata.uid, gid: metadata.gid };
  }
}

function add(root: string, id: string) {
  return ["add", root, "--id", id, "--mode", "read", "--allow-non-git"];
}

function instance(pid: number) {
  return ["--instance", String(pid)];
}

function expectOutput(result: CommandResult, ...fragments: string[]) {
  expect(result.code, result.stderr || result.stdout).toBe(0);
  for (const fragment of fragments) expect(result.stdout).toContain(fragment);
}

function expectFailure(result: CommandResult, ...fragments: string[]) {
  expect(result.code, result.stderr || result.stdout).toBe(1);
  for (const fragment of fragments) expect(result.stderr).toContain(fragment);
}

function expectReportedPids(result: CommandResult, pids: number[]) {
  const reported = /PIDs: ([\d, ]+)\)/.exec(result.stderr)?.[1];
  expect(reported?.split(", ").map(Number).sort((a, b) => a - b)).toEqual([...pids].sort((a, b) => a - b));
}

async function expectActivation(config: string, result: CommandResult, pid: number, generation: number) {
  expectOutput(result, `Configuration accepted by server PID ${pid}: generation=${generation}, fingerprint=${await fingerprint(config)}`);
}

async function tool(session: Session, name: string, args: Record<string, unknown>, requestTimeout = 10_000) {
  const result = await session.client.request({ method: "tools/call", params: { name, arguments: args } },
    CallToolResultSchema, { timeout: requestTimeout });
  expect(session.transport.sessionId).toBe(session.sessionId);
  return result;
}

async function expectRoots(session: Session, expected: Array<[string, string]>) {
  const result = await tool(session, "repo_list_roots", {});
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    repos: expected.map(([repo_id, root]) => ({ repo_id, root }))
  });
  expect(result.structuredContent?.repos).toHaveLength(expected.length);
}

async function expectRead(session: Session, repo_id: string, text: string) {
  const result = await tool(session, "repo_fetch_file", { repo_id, path: marker });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ path: marker, text });
}

async function expectError(session: Session, name: string, args: Record<string, unknown>, code: string) {
  expect(await tool(session, name, args)).toMatchObject({ isError: true, structuredContent: { error: { code } } });
}
