import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";

const childState = vi.hoisted(() => ({
  child: undefined as unknown as ChildProcess,
  create: undefined as (() => ChildProcess) | undefined
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: () => childState.create?.() };
});

import { acquireRegistryOwner } from "../src/runtime/configuration-publisher-process.js";

afterEach(() => {
  vi.useRealTimers();
  childState.create = undefined;
});

function inertChild(ready = true) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
    unref: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => true);
  child.unref = vi.fn();
  childState.create = () => child as unknown as ChildProcess;
  if (ready) queueMicrotask(() => child.stdout.write('{"outcome":"ready"}\n'));
  return child;
}

test("a timed out startup detaches an unconfirmed helper", async () => {
  const child = inertChild(false);
  vi.useFakeTimers();
  let notifySpawn: () => void = () => undefined;
  const spawned = new Promise<void>((resolve) => { notifySpawn = resolve; });
  childState.create = () => {
    notifySpawn();
    return child as unknown as ChildProcess;
  };
  const acquiring = acquireRegistryOwner("/unused/config.json", "offline");
  const failure = expect(acquiring).rejects.toThrow("Cannot establish exclusive registry ownership.");

  await spawned;
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(4_000);
  await failure;
  expect(child.kill).toHaveBeenCalledTimes(2);
  expect(child.stdin.destroyed).toBe(true);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.unref).toHaveBeenCalledExactlyOnceWith();
});

test("owner shutdown returns promptly after forced cleanup when no child close arrives", async () => {
  const child = inertChild();
  const owner = await acquireRegistryOwner("/unused/config.json", "offline");
  expect(owner).toBeDefined();
  if (!owner) return;
  vi.useFakeTimers();
  const closed = owner.close();
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(closed).resolves.toBe(false);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  expect(child.stdin.destroyed).toBe(true);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.unref).toHaveBeenCalledExactlyOnceWith();
  child.emit("close", null, "SIGKILL");
  await expect(owner.close()).resolves.toBe(false);
});

test("owner shutdown reports success when graceful child close arrives", async () => {
  const child = inertChild();
  const owner = await acquireRegistryOwner("/unused/config.json", "offline");
  expect(owner).toBeDefined();
  if (!owner) return;
  const closed = owner.close();
  child.emit("close", 0, null);
  await expect(closed).resolves.toBe(true);
  expect(child.kill).not.toHaveBeenCalled();
});

test("an unconfirmed helper shutdown does not rewrite or replay a confirmed publication", async () => {
  const child = inertChild();
  let framed = Buffer.alloc(0);
  let publicationCount = 0;
  child.stdin.on("data", (chunk: Buffer) => {
    framed = Buffer.concat([framed, chunk]);
    if (framed.length < 4) return;
    const expected = framed.readUInt32BE(0) + 4;
    if (framed.length < expected) return;
    publicationCount += 1;
    child.stdout.write('{"outcome":"published"}\n');
  });
  const owner = await acquireRegistryOwner("/unused/config.json", "offline");
  expect(owner).toBeDefined();
  if (!owner) return;
  const published = await owner.publish(Buffer.from("disposable fixture bytes"));
  expect(published).toEqual({ outcome: "published" });
  vi.useFakeTimers();
  const closed = owner.close();
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(closed).resolves.toBe(false);
  expect(published).toEqual({ outcome: "published" });
  expect(publicationCount).toBe(1);
});
