import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { ConfigurationRevisionState } from "../src/services/configuration-revision-store.js";
import {
  encodeAdminFrame,
  type ConfigurationAdminRequest,
  type ConfigurationAdminResponse
} from "../src/runtime/configuration-admin-protocol.js";

const socketObservers = vi.hoisted(() => ({
  client: undefined as ((socket: Socket) => void) | undefined,
  server: undefined as ((socket: Socket) => void) | undefined
}));

vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  const connect = ((...args: Parameters<typeof net.createConnection>) => {
    const socket = net.createConnection(...args);
    socketObservers.client?.(socket);
    return socket;
  }) as typeof net.createConnection;
  const listen = ((...args: Parameters<typeof net.createServer>) => {
    const server = net.createServer(...args);
    if (socketObservers.server) server.on("connection", socketObservers.server);
    return server;
  }) as typeof net.createServer;
  return { ...net, createConnection: connect, createServer: listen };
});

const sourceIdentity = {
  status: "available",
  platform: "posix",
  path: "/configs/disposable.json"
} as const;
const instanceId = "22222222-2222-4222-8222-222222222222";

describe.skipIf(process.platform === "win32")("owner-local POSIX configuration IPC", () => {
  test("publishes a private endpoint and completes a correlated probe", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const handler = vi.fn(async (request: unknown) => probeResponse(request));
    let closeEndpoint: (() => Promise<void>) | undefined;

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: handler
      });
      closeEndpoint = endpoint.close;
      const [record] = await ipc.readPosixConfigurationAdminRecords(directory);
      const socketInfo = await stat(record.endpoint);
      expect(socketInfo.isSocket()).toBe(true);
      expect(socketInfo.mode & 0o777).toBe(0o600);
      expect(record).toMatchObject({ server_pid: process.pid, instance_id: instanceId });

      const request = {
        protocol_version: 1,
        request_id: "11111111-1111-4111-8111-111111111111",
        operation: "probe"
      } as const;
      const response = await ipc.requestPosixConfigurationAdmin(record, request);

      expect(response).toMatchObject({ request_id: request.request_id, operation: "probe_result" });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await closeEndpoint?.();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  test("completes a correlated status request over the real local socket", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async (value) => statusResponse(value)
      });
      closeEndpoint = endpoint.close;
      const request = {
        protocol_version: 1,
        request_id: "99999999-9999-4999-8999-999999999999",
        operation: "status",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      } as const;

      const response = await ipc.requestPosixConfigurationAdmin(endpoint.record, request);

      expect(response).toMatchObject({ request_id: request.request_id, operation: "status_result" });
    } finally {
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects a 65,537-byte mutation before opening another local socket", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;
    const requestId = "44444444-4444-4444-8444-444444444444";
    const handler = vi.fn(async (value: unknown) => {
      const request = value as ConfigurationAdminRequest;
      expect(request.operation).toBe("mutate");
      return {
        protocol_version: 1,
        request_id: request.request_id,
        operation: "mutate_result",
        server_pid: process.pid,
        instance_id: instanceId,
        source_identity: sourceIdentity,
        result: { outcome: "conflict", reason: "Disposable fixture only." }
      } satisfies ConfigurationAdminResponse;
    });
    const request: ConfigurationAdminRequest = {
      protocol_version: 1,
      request_id: requestId,
      operation: "mutate",
      expected_server_pid: process.pid,
      expected_instance_id: instanceId,
      expected_source_identity: sourceIdentity,
      observed_generation: 1,
      intent: {
        action: "add",
        repo_id: "sample",
        root: "/disposable/sample",
        display_name: "界".repeat(6_000),
        mode: "read",
        allow_non_git: true
      }
    };
    if (request.intent.action !== "add") throw new Error("Expected add fixture.");
    const remaining = 65_536 - Buffer.byteLength(JSON.stringify(request));
    request.intent.display_name += "x".repeat(remaining);
    expect(Buffer.byteLength(JSON.stringify(request))).toBe(65_536);
    const connect = vi.fn();
    socketObservers.client = connect;

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: handler
      });
      closeEndpoint = endpoint.close;

      const response = await ipc.requestPosixConfigurationAdmin(endpoint.record, request);
      expect(response).toMatchObject({
        operation: "mutate_result",
        result: { outcome: "conflict", reason: "Disposable fixture only." }
      });
      expect(connect).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledOnce();

      const oversized: ConfigurationAdminRequest = {
        ...request,
        request_id: "55555555-5555-4555-8555-555555555555",
        intent: { ...request.intent, display_name: request.intent.display_name + "x" }
      };
      await expect(ipc.requestPosixConfigurationAdmin(endpoint.record, oversized))
        .rejects.toMatchObject({ phase: "pre-dispatch" });
      expect(connect).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      socketObservers.client = undefined;
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("carries a 6,000-character multibyte mutation through the bounded local socket", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;
    const requestId = "33333333-3333-4333-8333-333333333333";
    const displayName = "界".repeat(6_000);
    const handler = vi.fn(async (value: unknown) => {
      expect(value).toMatchObject({
        operation: "mutate",
        request_id: requestId,
        intent: { action: "add", display_name: displayName }
      });
      return {
        protocol_version: 1,
        request_id: requestId,
        operation: "mutate_result",
        server_pid: process.pid,
        instance_id: instanceId,
        source_identity: sourceIdentity,
        result: { outcome: "conflict", reason: "Disposable fixture only." }
      } satisfies ConfigurationAdminResponse;
    });

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: handler
      });
      closeEndpoint = endpoint.close;
      const request = {
        protocol_version: 1,
        request_id: requestId,
        operation: "mutate",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity,
        observed_generation: 1,
        intent: {
          action: "add",
          repo_id: "sample",
          root: "/disposable/sample",
          display_name: displayName,
          mode: "read",
          allow_non_git: true
        }
      } as const;

      expect(Buffer.byteLength(JSON.stringify(request))).toBeGreaterThan(16_384);
      const response = await ipc.requestPosixConfigurationAdmin(endpoint.record, request);
      expect(response).toMatchObject({
        operation: "mutate_result",
        result: { outcome: "conflict", reason: "Disposable fixture only." }
      });
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("returns a delayed status response after the probe budget", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async (value) => {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_250));
          return statusResponse(value);
        }
      });
      closeEndpoint = endpoint.close;
      const response = await ipc.requestPosixConfigurationAdmin(endpoint.record, {
        protocol_version: 1,
        request_id: "abababab-abab-4bab-8bab-abababababab",
        operation: "status",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      });

      expect(response).toMatchObject({
        request_id: "abababab-abab-4bab-8bab-abababababab",
        operation: "status_result"
      });
    } finally {
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  }, 5_000);

  test("gives status handling one 30-second server deadline", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;
    let socket: ReturnType<typeof createConnection> | undefined;
    let markHandled: (() => void) | undefined;
    const handled = new Promise<void>((resolve) => { markHandled = resolve; });

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async () => {
          markHandled?.();
          return await new Promise<never>(() => undefined);
        }
      });
      closeEndpoint = endpoint.close;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      socket = createConnection({ path: endpoint.record.endpoint });
      const closed = new Promise<void>((resolve) => socket?.once("close", resolve));
      socket.end(encodeAdminFrame({
        protocol_version: 1,
        request_id: "abababab-abab-4bab-8bab-abababababab",
        operation: "status",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      }));
      await handled;

      await vi.advanceTimersByTimeAsync(29_000);
      expect(socket.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      const closedAfterDeadline = await Promise.race([
        closed.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))
      ]);
      expect(closedAfterDeadline).toBe(true);
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  }, 4_000);

  test("rejects an unsafe discovery directory before creating an endpoint", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let unexpectedEndpoint: Awaited<ReturnType<typeof ipc.startPosixConfigurationAdminServer>> | undefined;

    try {
      await chmod(directory, 0o755);
      await expect(ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async () => probeResponse({ request_id: "11111111-1111-4111-8111-111111111111" })
      }).then((endpoint) => {
        unexpectedEndpoint = endpoint;
        return endpoint;
      })).rejects.toMatchObject({ code: "UNSAFE_DISCOVERY_DIRECTORY" });
    } finally {
      try {
        await unexpectedEndpoint?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  test("requires an explicit temporary directory for marked test servers", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const fixtureRoot = await createPrivateDirectory();
    const isolatedDirectory = join(fixtureRoot, "admin-ipc");
    vi.stubEnv("GPT_REPO_TEST_BUILT_SERVER", "1");

    try {
      vi.stubEnv("GPT_REPO_ADMIN_TEST_DIRECTORY", undefined);
      await expect(ipc.getPosixConfigurationAdminDirectory())
        .rejects.toMatchObject({ code: "TEST_DIRECTORY_REQUIRED" });

      vi.stubEnv("GPT_REPO_ADMIN_TEST_DIRECTORY", isolatedDirectory);
      expect(await ipc.getPosixConfigurationAdminDirectory()).toBe(isolatedDirectory);
      expect((await stat(isolatedDirectory)).mode & 0o777).toBe(0o700);
    } finally {
      try {
        vi.unstubAllEnvs();
      } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    }
  });

  test("rejects a missing endpoint before dispatch", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const request = {
      protocol_version: 1,
      request_id: "11111111-1111-4111-8111-111111111111",
      operation: "reload",
      expected_server_pid: process.pid,
      expected_instance_id: instanceId,
      expected_source_identity: sourceIdentity
    } as const;

    try {
      await expect(ipc.requestPosixConfigurationAdmin({
        protocol_version: 1,
        server_pid: process.pid,
        instance_id: instanceId,
        endpoint: join(directory, `instance-${instanceId}.sock`)
      }, request)).rejects.toMatchObject({ phase: "pre-dispatch" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("classifies a dropped acknowledgement after a reload write as indeterminate", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const endpointPath = join(directory, `instance-${instanceId}.sock`);
    let dispatchCount = 0;
    const server = createServer((socket) => {
      socket.once("data", () => {
        dispatchCount += 1;
        socket.destroy();
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpointPath, resolve);
      });
      await chmod(endpointPath, 0o600);
      await expect(ipc.requestPosixConfigurationAdmin({
        protocol_version: 1,
        server_pid: process.pid,
        instance_id: instanceId,
        endpoint: endpointPath
      }, {
        protocol_version: 1,
        request_id: "33333333-3333-4333-8333-333333333333",
        operation: "reload",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      })).rejects.toMatchObject({ phase: "indeterminate" });
      expect(dispatchCount).toBe(1);
    } finally {
      try {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  test("uses one absolute 30-second transaction deadline and rejects a late status response", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const endpointPath = join(directory, `instance-${instanceId}.sock`);
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("data", () => undefined);
      socket.on("error", () => undefined);
    });
    let serverSocket: Socket | undefined;
    server.on("connection", (socket) => { serverSocket = socket; });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpointPath, resolve);
      });
      await chmod(endpointPath, 0o600);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const requestPromise = ipc.requestPosixConfigurationAdmin({
        protocol_version: 1,
        server_pid: process.pid,
        instance_id: instanceId,
        endpoint: endpointPath
      }, {
        protocol_version: 1,
        request_id: "12121212-1212-4212-8212-121212121212",
        operation: "status",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      });
      let result: { kind: "resolved" } | { kind: "rejected"; error: unknown } | undefined;
      void requestPromise.then(
        () => { result = { kind: "resolved" }; },
        (error: unknown) => { result = { kind: "rejected", error }; }
      );
      clock.mockReturnValue(1_500);
      await new Promise<void>((resolve) => server.once("connection", () => resolve()));

      await vi.advanceTimersByTimeAsync(28_499);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(result).toMatchObject({ kind: "rejected", error: { code: "IPC_TIMEOUT", phase: "pre-dispatch" } });
      serverSocket?.write(encodeAdminFrame(statusResponse({ request_id: "12121212-1212-4212-8212-121212121212" })));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(result).toMatchObject({ kind: "rejected", error: { code: "IPC_TIMEOUT", phase: "pre-dispatch" } });
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
      serverSocket?.destroy();
      try {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }, 4_000);

  test("rejects a status response carrying the probe operation", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const endpointPath = join(directory, `instance-${instanceId}.sock`);
    const requestId = "34343434-3434-4434-8434-343434343434";
    const server = createServer((socket) => {
      socket.on("data", () => socket.end(encodeAdminFrame(probeResponse({ request_id: requestId }))));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpointPath, resolve);
      });
      await chmod(endpointPath, 0o600);
      await expect(ipc.requestPosixConfigurationAdmin({
        protocol_version: 1,
        server_pid: process.pid,
        instance_id: instanceId,
        endpoint: endpointPath
      }, {
        protocol_version: 1,
        request_id: requestId,
        operation: "status",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      })).rejects.toMatchObject({ code: "IPC_BAD_RESPONSE" });
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("keeps a post-publication controller failure indeterminate across POSIX IPC", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const controllerModule = await import("../src/runtime/configuration-admin-controller.js");
    const directory = await createPrivateDirectory();
    const beforeState = {
      acceptedCandidate: { sourceSha256: "a".repeat(64) },
      effectiveHotRevision: { generation: 2 }
    } as unknown as ConfigurationRevisionState;
    const publishedState = {
      acceptedCandidate: { sourceSha256: "b".repeat(64) },
      effectiveHotRevision: { generation: 3 }
    } as unknown as ConfigurationRevisionState;
    let currentState = beforeState;
    const reloadFromFile = vi.fn(async () => {
      currentState = publishedState;
      return publishedState;
    });
    const controller = controllerModule.createConfigurationAdminController({
      serverPid: process.pid,
      helperPid: () => { throw new Error("helper PID response unavailable"); },
      instanceId,
      sourceIdentity,
      revisionStore: {
        getState: () => currentState,
        captureStatus: async () => { throw new Error("Status capture is not used by this reload test."); },
        reloadFromFile
      }
    });
    let closeEndpoint: (() => Promise<void>) | undefined;

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: controller.handle
      });
      closeEndpoint = endpoint.close;
      const [record] = await ipc.readPosixConfigurationAdminRecords(directory);

      await expect(ipc.requestPosixConfigurationAdmin(record, {
        protocol_version: 1,
        request_id: "44444444-4444-4444-8444-444444444444",
        operation: "reload",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      })).rejects.toMatchObject({ phase: "indeterminate" });

      expect(reloadFromFile).toHaveBeenCalledOnce();
      expect(currentState).toMatchObject({
        acceptedCandidate: { sourceSha256: "b".repeat(64) },
        effectiveHotRevision: { generation: 3 }
      });
    } finally {
      if (closeEndpoint) await closeEndpoint();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([
    { operation: "probe", deadline: 2_000, phase: "pre-dispatch", trigger: "timer" },
    { operation: "reload", deadline: 30_000, phase: "indeterminate", trigger: "timer" },
    { operation: "reload", deadline: 30_000, phase: "indeterminate", trigger: "late response" }
  ] as const)("expires a $operation response despite partial traffic ($trigger)", async ({ operation, deadline, phase, trigger }) => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const endpointPath = join(directory, `instance-${instanceId}.sock`);
    const server = createServer({ allowHalfOpen: true });
    let peer: Socket | undefined;
    const requestReceived = new Promise<Socket>((resolve) => {
      server.once("connection", (socket: Socket) => {
        peer = socket;
        socket.on("error", () => undefined);
        socket.once("end", () => resolve(socket));
        socket.resume();
      });
    });
    const time = controlDeadlineTime();
    const traffic = observePartialTraffic("client", (socket) => {
      if (operation !== "reload") return;
      // Advance after socket creation and before production handles the connection.
      socket.prependOnceListener("connect", () => time.jumpClockBy(250));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpointPath, resolve);
      });
      await chmod(endpointPath, 0o600);
      const requestId = "55555555-5555-4555-8555-555555555555";
      const record = { protocol_version: 1, server_pid: process.pid, instance_id: instanceId, endpoint: endpointPath } as const;
      const request = operation === "probe"
        ? { protocol_version: 1, request_id: requestId, operation } as const
        : {
          protocol_version: 1, request_id: requestId, operation,
          expected_server_pid: process.pid, expected_instance_id: instanceId, expected_source_identity: sourceIdentity
        } as const;
      let outcome: unknown;
      const settled = ipc.requestPosixConfigurationAdmin(record, request).then(
        (response) => { outcome = { response }; },
        (error: unknown) => { outcome = error; }
      );
      // Distinguish request entry from dispatch while filesystem validation is pending.
      if (operation === "reload") time.jumpClockBy(250);
      const socket = await withRealDeadline(requestReceived);
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      const response = probeResponse({ request_id: requestId });
      const reply = encodeAdminFrame(operation === "probe" ? response : {
        ...response, operation: "reload_result", outcome: "published"
      });
      await time.advanceTo(100);
      await traffic.send(socket, reply.subarray(0, 2));
      await time.advanceTo(deadline - 2);
      expect(outcome).toBeUndefined();
      await traffic.send(socket, reply.subarray(2, 8));
      await time.advanceTo(deadline - 1);
      expect(outcome).toBeUndefined();
      if (trigger === "timer") {
        await time.advanceTo(deadline);
        expect(outcome).toMatchObject({ code: "IPC_TIMEOUT", phase });
        socket.end(reply.subarray(8));
      } else {
        // The monotonic deadline has passed while the timer callback is still pending.
        time.jumpClockBy(1);
        await traffic.send(socket, reply.subarray(8));
        expect(outcome).toMatchObject({ code: "IPC_TIMEOUT", phase });
        socket.end();
      }
      await withRealDeadline(closed);
      await settled;
      expect(outcome).toMatchObject({ code: "IPC_TIMEOUT", phase });
    } finally {
      traffic.restore();
      time.restore();
      peer?.destroy();
      try {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }, 4_000);

  test("bounds request framing despite partial traffic", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    const handler = vi.fn(async (request: unknown) => probeResponse(request));
    let closeEndpoint: (() => Promise<void>) | undefined;
    let socket: Socket | undefined;
    const time = controlDeadlineTime();
    const traffic = observePartialTraffic("server");
    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory, serverPid: process.pid, instanceId, handle: handler
      });
      closeEndpoint = endpoint.close;
      socket = createConnection({ path: endpoint.record.endpoint });
      let closed = false;
      let socketErrorCode: string | undefined;
      socket.on("error", (error: NodeJS.ErrnoException) => { socketErrorCode = error.code; });
      const closure = new Promise<void>((resolve) => socket!.once("close", () => {
        closed = true;
        resolve();
      }));
      await withRealDeadline(new Promise<void>((resolve) => socket!.once("connect", () => resolve())));
      await traffic.send(socket, Buffer.from([0, 0, 0, 100, 0x41]));
      await time.advanceTo(1_998);
      await traffic.send(socket, Buffer.from([0x42, 0x43]));
      await time.advanceTo(1_999);
      expect(closed).toBe(false);
      expect(traffic.receiverDestroyed()).toBe(false);
      await time.advanceTo(2_000);
      expect(traffic.receiverDestroyed()).toBe(true);
      await withRealDeadline(closure);
      expect([undefined, "EPIPE", "ECONNRESET"]).toContain(socketErrorCode);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      traffic.restore();
      time.restore();
      socket?.destroy();
      try {
        await closeEndpoint?.();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }, 4_000);

  test("bounds reload handling by its 30-second elapsed deadline", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;
    let socket: ReturnType<typeof createConnection> | undefined;
    let markHandled: (() => void) | undefined;
    const handled = new Promise<void>((resolve) => {
      markHandled = resolve;
    });

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async () => {
          markHandled?.();
          return await new Promise<never>(() => undefined);
        }
      });
      closeEndpoint = endpoint.close;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      socket = createConnection({ path: endpoint.record.endpoint });
      const closed = new Promise<void>((resolve) => socket?.once("close", resolve));
      socket.end(encodeAdminFrame({
        protocol_version: 1,
        request_id: "66666666-6666-4666-8666-666666666666",
        operation: "reload",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      }));
      await handled;

      await vi.advanceTimersByTimeAsync(29_000);
      expect(socket.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      const closedAfterDeadline = await Promise.race([
        closed.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))
      ]);
      expect(closedAfterDeadline).toBe(true);
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  }, 4_000);

  test("bounds probe handling by its two-second elapsed deadline", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;
    let socket: ReturnType<typeof createConnection> | undefined;
    let markHandled: (() => void) | undefined;
    const handled = new Promise<void>((resolve) => {
      markHandled = resolve;
    });

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async () => {
          markHandled?.();
          return await new Promise<never>(() => undefined);
        }
      });
      closeEndpoint = endpoint.close;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      socket = createConnection({ path: endpoint.record.endpoint });
      const closed = new Promise<void>((resolve) => socket?.once("close", resolve));
      socket.end(encodeAdminFrame({
        protocol_version: 1,
        request_id: "77777777-7777-4777-8777-777777777777",
        operation: "probe"
      }));
      await handled;

      await vi.advanceTimersByTimeAsync(1_800);
      expect(socket.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      const closedAfterDeadline = await Promise.race([
        closed.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))
      ]);
      expect(closedAfterDeadline).toBe(true);
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  }, 4_000);

  test("clears a pending reload deadline when the server closes", async () => {
    const ipc = await import("../src/runtime/configuration-admin-posix.js");
    const directory = await createPrivateDirectory();
    let closeEndpoint: (() => Promise<void>) | undefined;
    let socket: ReturnType<typeof createConnection> | undefined;
    let markHandled: (() => void) | undefined;
    const handled = new Promise<void>((resolve) => {
      markHandled = resolve;
    });

    try {
      const endpoint = await ipc.startPosixConfigurationAdminServer({
        directory,
        serverPid: process.pid,
        instanceId,
        handle: async () => {
          markHandled?.();
          return await new Promise<never>(() => undefined);
        }
      });
      closeEndpoint = endpoint.close;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      socket = createConnection({ path: endpoint.record.endpoint });
      const closed = new Promise<void>((resolve) => socket?.once("close", resolve));
      socket.end(encodeAdminFrame({
        protocol_version: 1,
        request_id: "88888888-8888-4888-8888-888888888888",
        operation: "reload",
        expected_server_pid: process.pid,
        expected_instance_id: instanceId,
        expected_source_identity: sourceIdentity
      }));
      await handled;

      await closeEndpoint();
      await closed;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await closeEndpoint?.();
      await rm(directory, { recursive: true, force: true });
    }
  }, 4_000);
});

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

async function withRealDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = realSetTimeout(() => reject(new Error("Socket fixture did not reach its expected milestone.")), 1_000);
      })
    ]);
  } finally {
    if (timer) realClearTimeout(timer);
  }
}

function controlDeadlineTime() {
  let now = 0;
  let clockOffset = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now + clockOffset);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    async advanceTo(next: number) {
      const elapsed = next - now;
      now = next;
      await vi.advanceTimersByTimeAsync(elapsed);
    },
    jumpClockBy(offset: number) {
      clockOffset += offset;
    },
    restore() {
      vi.useRealTimers();
      clock.mockRestore();
    }
  };
}

function observePartialTraffic(side: "client" | "server", onSocket?: (socket: Socket) => void) {
  let receiver: Socket | undefined;
  let receive: ((chunk: Buffer) => void) | undefined;
  function onData(chunk: Buffer): void {
    // Wait for every synchronous production listener on this socket to return.
    queueMicrotask(() => receive?.(chunk));
  }
  socketObservers[side] = (socket) => {
    receiver = socket;
    receiver.on("data", onData);
    onSocket?.(receiver);
  };

  return {
    async send(sender: Socket, bytes: Buffer) {
      let matched = 0;
      try {
        const received = new Promise<void>((resolve, reject) => {
          receive = (chunk) => {
            const length = Math.min(chunk.length, bytes.length - matched);
            if (!chunk.subarray(0, length).equals(bytes.subarray(matched, matched + length))) {
              reject(new Error("The socket received unexpected fixture bytes."));
              return;
            }
            matched += length;
            if (matched === bytes.length) resolve();
          };
        });
        sender.write(bytes);
        await withRealDeadline(received);
      } finally {
        receive = undefined;
      }
    },
    receiverDestroyed: () => receiver?.destroyed,
    restore() {
      socketObservers[side] = undefined;
      receiver?.off("data", onData);
    }
  };
}

async function createPrivateDirectory(): Promise<string> {
  const directory = await mkdtemp(join("/tmp", "gpt-repo-admin-test-"));
  try {
    await chmod(directory, 0o700);
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function probeResponse(value: unknown): ConfigurationAdminResponse {
  const requestId = typeof value === "object" && value !== null && "request_id" in value
    ? String(value.request_id)
    : "11111111-1111-4111-8111-111111111111";
  return {
    protocol_version: 1,
    request_id: requestId,
    operation: "probe_result",
    server_pid: process.pid,
    instance_id: "22222222-2222-4222-8222-222222222222",
    source_identity: sourceIdentity,
    effective_generation: 2,
    accepted_source_sha256: "a".repeat(64),
    pending_restart: false
  };
}

function statusResponse(value: unknown): ConfigurationAdminResponse {
  const requestId = typeof value === "object" && value !== null && "request_id" in value
    ? String(value.request_id)
    : "11111111-1111-4111-8111-111111111111";
  return {
    protocol_version: 1,
    request_id: requestId,
    operation: "status_result",
    server_pid: process.pid,
    instance_id: instanceId,
    source_identity: sourceIdentity,
    accepted_candidate: { source_status: "available", source_sha256: "a".repeat(64), repository_count: 1, restart_fields: [] },
    saved_source: {
      status: "valid",
      source_sha256: "a".repeat(64),
      matches_accepted: true,
      repository_count: 1,
      restart_fields: []
    },
    active_hot_revision: { generation: 2, repository_count: 1 },
    initialized_restart_fields: [],
    pending_restart_fields: [],
    last_reload_outcome: "not-run"
  };
}
