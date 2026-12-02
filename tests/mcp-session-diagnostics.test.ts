import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMcpHttpApp } from "../src/runtime/mcp-http-app.js";
import { createSessionDiagnostics } from "../src/runtime/mcp-session-diagnostics.js";
import { ConfigurationRevisionStore, prepareConfigurationCandidate } from "../src/services/configuration-revision-store.js";

type DiagnosticRecord = Record<string, unknown>;

describe("MCP session diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("stays disabled unless the exact opt-in value is set", () => {
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "");
    const writes: string[] = [];

    expect(createSessionDiagnostics({ write: (line) => writes.push(line) })).toBeUndefined();
    expect(writes).toEqual([]);
  });

  test("adds a receipt in tool-result text and records the admitted generation", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    const response = toolResult("single-call");

    session.admitRequest([toolCall("single-call")], requestId, 7);
    const prepared = session.prepareResponse(response);

    expect(prepared).not.toBe(response);
    expect(resultOf(prepared).structuredContent).toEqual({ ok: true });
    expect(resultOf(prepared).content).toHaveLength(2);
    expect(resultOf(prepared).content[1]).toMatchObject({ type: "text" });
    expect(resultOf(prepared).content[1]?.text).toMatch(/^MCP session diagnostic receipt: [0-9a-f-]{36}$/);

    session.responseSent(prepared);
    const receipt = records().find(({ event }) => event === "tool_receipt");
    expect(receipt).toMatchObject({
      request_id: requestId,
      generation: 7,
      process_label: expect.any(String),
      session_label: session.label,
      call_index: 1
    });
    expect(receipt?.receipt_id).toBe(requestId);
    expect(receipt).not.toHaveProperty("jsonrpc_id");
    expect(JSON.stringify(receipt)).not.toContain("repo_list_roots");
    expect(JSON.stringify(receipt)).not.toContain("single-call");
  });

  test("records transport registration separately from protocol initialization", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    session.recordLifecycle("transport_registered", requestId);
    session.admitRequest(rpcRequest("initialize-id", "initialize"), requestId, 1);

    const response = {
      jsonrpc: "2.0",
      id: "initialize-id",
      result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
    };
    session.responseSent(response);

    expect(records().map(({ event }) => event)).toEqual(["transport_registered", "protocol_initialized"]);
    expect(records()[1]).toMatchObject({ request_id: requestId, generation: 1 });
  });

  test("uses distinct receipt IDs for multiple tool calls in one batch", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    const calls = [toolCall("first"), toolCall("second")];

    session.admitRequest(calls, requestId, 4);
    const first = session.prepareResponse(toolResult("first"));
    const second = session.prepareResponse(toolResult("second"));

    const receipts = records().filter(({ event }) => event === "tool_receipt");
    expect(receipts).toHaveLength(2);
    expect(receipts.map(({ receipt_id }) => receipt_id)).toEqual(expect.arrayContaining([
      expect.any(String), expect.any(String)
    ]));
    expect(new Set(receipts.map(({ receipt_id }) => receipt_id)).size).toBe(2);
    expect(receipts.map(({ call_index }) => call_index)).toEqual([1, 2]);
    expect(receipts.every(({ request_id: id }) => id === requestId)).toBe(true);

    session.responseSent(first);
    session.responseSent(second);
  });

  test("keeps numeric and string JSON-RPC IDs distinct", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    session.admitRequest([toolCall(1), toolCall("1")], randomUUID(), 1);

    const numericResponse = session.prepareResponse(toolResult(1));
    const stringResponse = session.prepareResponse(toolResult("1"));

    expect(resultOf(numericResponse).content).toHaveLength(2);
    expect(resultOf(stringResponse).content).toHaveLength(2);
    expect(records().filter(({ event }) => event === "tool_receipt")).toHaveLength(2);
    expect(records().some(({ event }) => event === "correlation_ambiguous")).toBe(false);
  });

  test("invalidates the session when a request ID overlaps across HTTP requests", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const priorRequestId = randomUUID();
    const overlappingRequestId = randomUUID();
    session.admitRequest(toolCall("overlap"), priorRequestId, 2);
    const firstResponse = session.prepareResponse(toolResult("overlap"));

    session.admitRequest(toolCall("overlap"), overlappingRequestId, 3);
    const secondResponse = session.prepareResponse(toolResult("overlap"));

    expect(resultOf(secondResponse).content).toHaveLength(1);
    expect(records()).toContainEqual(expect.objectContaining({
      event: "correlation_ambiguous",
      session_label: session.label,
      request_id: overlappingRequestId,
      affected_scope: "session"
    }));
    expect(records().some(({ event }) => event === "tool_receipt")).toBe(true);
    expect(JSON.stringify(records())).not.toContain("overlap");

    session.responseSent(firstResponse);
    expect(session.prepareResponse(toolResult("fresh-id"))).toEqual(toolResult("fresh-id"));
  });

  test("invalidates duplicate request IDs within a batch without emitting receipts", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();

    session.admitRequest([toolCall("duplicate"), rpcRequest("duplicate", "ping")], randomUUID(), 1);
    const response = session.prepareResponse(toolResult("duplicate"));

    expect(resultOf(response).content).toHaveLength(1);
    expect(records()).toContainEqual(expect.objectContaining({
      event: "correlation_ambiguous",
      session_label: session.label,
      affected_scope: "session",
      reason: "duplicate_request_id"
    }));
    expect(records().some(({ event }) => event === "tool_receipt")).toBe(false);
  });

  test("keeps a partial batch active but releases IDs after every response is sent", () => {
    const { diagnostics, records } = createHarness();
    const partialSession = diagnostics.createTransport();
    partialSession.admitRequest([toolCall("partial"), rpcRequest("other", "ping")], randomUUID(), 1);
    const partialResponse = partialSession.prepareResponse(toolResult("partial"));
    partialSession.responseSent(partialResponse);
    partialSession.admitRequest(toolCall("partial"), randomUUID(), 1);

    expect(records().some(({ event, session_label }) =>
      event === "correlation_ambiguous" && session_label === partialSession.label
    )).toBe(true);

    const completeSession = diagnostics.createTransport();
    completeSession.admitRequest([toolCall("reusable"), rpcRequest("other-2", "ping")], randomUUID(), 1);
    const completedTool = completeSession.prepareResponse(toolResult("reusable"));
    const completedPing = completeSession.prepareResponse(rpcResult("other-2"));
    completeSession.responseSent(completedTool);
    completeSession.responseSent(completedPing);
    completeSession.admitRequest(toolCall("reusable"), randomUUID(), 2);

    const reused = completeSession.prepareResponse(toolResult("reusable"));
    expect(resultOf(reused).content).toHaveLength(2);
    expect(records().some(({ event, session_label }) =>
      event === "correlation_ambiguous" && session_label === completeSession.label
    )).toBe(false);
  });

  test("treats an unanswered request as active after cancellation", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();

    session.admitRequest(toolCall("pending"), randomUUID(), 1);
    session.admitRequest(toolCall("pending"), randomUUID(), 1);

    expect(records().some(({ event, session_label }) =>
      event === "correlation_ambiguous" && session_label === session.label
    )).toBe(true);
    expect(resultOf(session.prepareResponse(toolResult("pending"))).content).toHaveLength(1);
  });

  test("allows equal JSON-RPC IDs on independent sessions and labels them separately", () => {
    const { diagnostics, records } = createHarness();
    const firstSession = diagnostics.createTransport();
    const secondSession = diagnostics.createTransport();

    for (const session of [firstSession, secondSession]) {
      session.admitRequest(toolCall(17), randomUUID(), 1);
      const response = session.prepareResponse(toolResult(17));
      session.responseSent(response);
    }

    const receipts = records().filter(({ event }) => event === "tool_receipt");
    expect(new Set(receipts.map(({ session_label }) => session_label)).size).toBe(2);
    expect(new Set(receipts.map(({ process_label }) => process_label)).size).toBe(1);
  });

  test("stops at the monotonic deadline and records one terminal marker", () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    const session = diagnostics!.createTransport();
    session.recordLifecycle("transport_registered");

    vi.advanceTimersByTime(30 * 60 * 1000);
    const response = toolResult("expired");

    expect(session.prepareResponse(response)).toBe(response);
    expect(parseRecords(writes).at(-1)).toMatchObject({
      event: "collection_stopped",
      reason: "deadline"
    });
    expect(parseRecords(writes).filter(({ event }) => event === "collection_stopped")).toHaveLength(1);
  });

  test("caps ordinary records at 255 plus one terminal marker", async () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    const session = diagnostics!.createTransport();

    await Promise.all(Array.from({ length: 300 }, () => Promise.resolve().then(() => {
      session.recordLifecycle("transport_registered");
    })));

    const records = parseRecords(writes);
    expect(records).toHaveLength(256);
    expect(records.at(-1)).toMatchObject({ event: "collection_stopped", reason: "record_limit" });
  });

  test("serializes deadline and budget exhaustion to one terminal record", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    const session = diagnostics!.createTransport();
    for (let index = 0; index < 254; index += 1) session.recordLifecycle("transport_registered");

    const recorders = Promise.all(Array.from({ length: 4 }, () => Promise.resolve().then(() => {
      session.recordLifecycle("transport_registered");
    })));
    const deadline = vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await Promise.all([recorders, deadline]);

    const records = parseRecords(writes);
    const terminals = records.filter(({ event }) => event === "collection_stopped");
    expect(records.length).toBeLessThanOrEqual(256);
    expect(terminals).toHaveLength(1);
    expect(["deadline", "record_limit"]).toContain(terminals[0]?.reason);
  });

  test("stops before exceeding the active-correlation limit", () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    const session = diagnostics!.createTransport();
    const requests = Array.from({ length: 256 }, (_, index) => rpcRequest(index, "ping"));

    session.admitRequest(requests, randomUUID(), 1);

    expect(parseRecords(writes).at(-1)).toMatchObject({
      event: "collection_stopped",
      reason: "active_entry_limit"
    });
    const response = toolResult(0);
    expect(session.prepareResponse(response)).toBe(response);
  });

  test("suppresses a receipt when the diagnostic writer fails without throwing", () => {
    const writes: string[] = [];
    let failFirstWrite = true;
    const diagnostics = createSessionDiagnostics({
      enabled: true,
      write: (line) => {
        if (failFirstWrite) {
          failFirstWrite = false;
          throw new Error("sink unavailable");
        }
        writes.push(line);
      }
    });
    const session = diagnostics!.createTransport();
    session.admitRequest(toolCall("sink"), randomUUID(), 1);
    const response = toolResult("sink");

    expect(() => session.prepareResponse(response)).not.toThrow();
    expect(session.prepareResponse(response)).toBe(response);
    expect(parseRecords(writes).at(-1)).toMatchObject({
      event: "collection_stopped",
      reason: "sink_failure"
    });
  });

  test("joins root, file, and UNKNOWN_REPO results to one session and separates another", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "1");
    vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
    const lines: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    const httpApp = createMcpHttpApp({
      revisionStore: fixture.store,
      maxSessions: 8,
      sessionIdleTtlMs: 60_000
    });
    const server = createServer(httpApp.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const firstTransport = new StreamableHTTPClientTransport(url);
    const firstClient = new Client({ name: "session-diagnostics-test-a", version: "1" });
    const secondTransport = new StreamableHTTPClientTransport(url);
    const secondClient = new Client({ name: "session-diagnostics-test-b", version: "1" });
    const rawSessionIds: string[] = [];

    try {
      await firstClient.connect(firstTransport);
      rawSessionIds.push(firstTransport.sessionId!);
      const generation = fixture.store.capture().generation;
      const roots = await callTool(firstClient, "repo_list_roots", {});
      const file = await callTool(firstClient, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
      const unknown = await callTool(firstClient, "repo_fetch_file", { repo_id: "missing", path: "marker.txt" });
      const rootsAgain = await callTool(firstClient, "repo_list_roots", {});
      await secondClient.connect(secondTransport);
      rawSessionIds.push(secondTransport.sessionId!);
      const separateRoots = await callTool(secondClient, "repo_list_roots", {});

      expect(roots.isError).not.toBe(true);
      expect(JSON.stringify(roots.structuredContent)).toContain("fixture");
      expect(file.structuredContent).toMatchObject({ text: "diagnostic fixture marker" });
      expect(unknown.isError).toBe(true);
      expect(unknown.structuredContent).toMatchObject({ ok: false, error: { code: "UNKNOWN_REPO" } });
      expect(rootsAgain.isError).not.toBe(true);
      expect(separateRoots.isError).not.toBe(true);

      const results = [roots, file, unknown, rootsAgain, separateRoots];
      const receiptIds = results.map(receiptFromResult);
      expect(receiptIds.every((id): id is string => id !== undefined)).toBe(true);
      expect(new Set(receiptIds).size).toBe(results.length);

      const receiptRecords = parseRecords(lines).filter(({ event }) => event === "tool_receipt");
      expect(receiptRecords).toHaveLength(results.length);
      const byReceipt = new Map(receiptRecords.map((record) => [record.receipt_id, record]));
      const firstSessionLabels = receiptIds.slice(0, 4).map((id) => byReceipt.get(id)?.session_label);
      expect(new Set(firstSessionLabels).size).toBe(1);
      expect(byReceipt.get(receiptIds[4]!)?.session_label).not.toBe(firstSessionLabels[0]);
      expect(receiptRecords.every(({ generation: admitted }) => admitted === generation)).toBe(true);
      expect(new Set(receiptRecords.map(({ process_label }) => process_label).filter(Boolean)).size).toBe(1);
      expect(receiptRecords.every((record) => !("jsonrpc_id" in record) && !("tool" in record))).toBe(true);
      expect(JSON.stringify(receiptRecords)).not.toContain("marker.txt");
      expect(JSON.stringify(receiptRecords)).not.toContain("UNKNOWN_REPO");
      expect(receiptRecords.length).toBeLessThan(127);
    } finally {
      await firstTransport.terminateSession().catch(() => undefined);
      await secondTransport.terminateSession().catch(() => undefined);
      await firstClient.close().catch(() => undefined);
      await secondClient.close().catch(() => undefined);
      await httpApp.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      errorSpy.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }

    const diagnosticRecords = parseRecords(lines);
    expect(new Set(rawSessionIds).size).toBe(2);
    expect(rawSessionIds.every((id) => !JSON.stringify(diagnosticRecords).includes(id))).toBe(true);
    expect(diagnosticRecords.filter(({ event }) => event === "delete_validated").length).toBe(2);
    expect(diagnosticRecords.some(({ event, reason }) => event === "collection_stopped" && reason === "disabled")).toBe(true);
    const ordinaryRecordCount = diagnosticRecords.filter(({ event }) => event !== "collection_stopped").length;
    expect(ordinaryRecordCount).toBe(15);
    expect(ordinaryRecordCount).toBeLessThanOrEqual(127);
  });

  test("keeps receipts and diagnostic records absent by default", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "");
    vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
    const lines: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    const httpApp = createMcpHttpApp({
      revisionStore: fixture.store,
      maxSessions: 4,
      sessionIdleTtlMs: 60_000
    });
    const server = createServer(httpApp.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
    const client = new Client({ name: "session-diagnostics-default-test", version: "1" });

    try {
      await client.connect(transport);
      const result = await callTool(client, "repo_list_roots", {});
      expect(receiptFromResult(result)).toBeUndefined();
      expect(result.content).toHaveLength(1);
    } finally {
      await client.close().catch(() => undefined);
      await httpApp.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      errorSpy.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }

    expect(parseRecords(lines)).toEqual([]);
    const auditStart = lines.map(parseJson).find((line) =>
      line?.event === "mcp_request_start" && line.mcp_method === "tools/call"
    );
    expect(auditStart).toMatchObject({ mcp_method: "tools/call", mcp_tool: "repo_list_roots" });
  });

  test("keeps a tool result intact when recording a receipt fails", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "1");
    vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
    const lines: string[] = [];
    let failReceiptWrite = false;
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      const line = args.map(String).join(" ");
      const record = parseJson(line);
      if (failReceiptWrite && record?.schema_version === 1 && record.event === "tool_receipt") {
        failReceiptWrite = false;
        throw new Error("diagnostic sink unavailable");
      }
      lines.push(line);
    });
    const httpApp = createMcpHttpApp({
      revisionStore: fixture.store,
      maxSessions: 4,
      sessionIdleTtlMs: 60_000
    });
    const server = createServer(httpApp.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
    const client = new Client({ name: "session-diagnostics-sink-failure-test", version: "1" });

    try {
      await client.connect(transport);
      failReceiptWrite = true;
      const result = await callTool(client, "repo_list_roots", {});

      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.structuredContent)).toContain("fixture");
      expect(receiptFromResult(result)).toBeUndefined();
      expect(parseRecords(lines)).toContainEqual(expect.objectContaining({
        event: "collection_stopped",
        reason: "sink_failure"
      }));
    } finally {
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
      await httpApp.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      errorSpy.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  test("records the revision captured before configuration activation", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "1");
    vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
    const lines: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    const admitted = deferred<number>();
    const release = deferred<void>();
    let holdNextRead = true;
    const httpApp = createMcpHttpApp({
      revisionStore: fixture.store,
      maxSessions: 4,
      sessionIdleTtlMs: 60_000,
      afterAdmission: async (revision, request) => {
        const body = request.body as {
          method?: string;
          params?: { name?: string; arguments?: { path?: string } };
        };
        if (holdNextRead && body.method === "tools/call" &&
          body.params?.name === "repo_fetch_file" && body.params.arguments?.path === "marker.txt") {
          holdNextRead = false;
          admitted.resolve(revision.generation);
          await release.promise;
        }
      }
    });
    const server = createServer(httpApp.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
    const client = new Client({ name: "session-diagnostics-generation-test", version: "1" });

    try {
      await client.connect(transport);
      const admittedGeneration = fixture.store.capture().generation;
      const pendingRead = callTool(client, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
      await expect(admitted.promise).resolves.toBe(admittedGeneration);

      await fixture.writeCandidate(fixture.replacementRoot);
      await httpApp.reloadConfiguration();
      const replacementGeneration = fixture.store.capture().generation;
      expect(replacementGeneration).toBeGreaterThan(admittedGeneration);
      release.resolve();

      const originalResult = await pendingRead;
      const replacementResult = await callTool(client, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
      expect(originalResult.structuredContent).toMatchObject({ text: "diagnostic fixture marker" });
      expect(replacementResult.structuredContent).toMatchObject({ text: "replacement fixture marker" });

      const oldReceipt = receiptFromResult(originalResult);
      const newReceipt = receiptFromResult(replacementResult);
      const receiptRecords = parseRecords(lines).filter(({ event }) => event === "tool_receipt");
      const oldRecord = receiptRecords.find(({ receipt_id }) => receipt_id === oldReceipt);
      const newRecord = receiptRecords.find(({ receipt_id }) => receipt_id === newReceipt);
      expect(oldRecord?.generation).toBe(admittedGeneration);
      expect(newRecord?.generation).toBe(replacementGeneration);
      expect(oldRecord?.session_label).toBe(newRecord?.session_label);
    } finally {
      release.resolve();
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
      await httpApp.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      errorSpy.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  test("preserves rejected DELETE behavior with diagnostics enabled and disabled", async () => {
    const runRejectedDelete = async (enabled: boolean) => {
      const fixture = await createHttpFixture();
      vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", enabled ? "1" : "");
      vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
      const lines: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        lines.push(args.map(String).join(" "));
      });
      const httpApp = createMcpHttpApp({
        revisionStore: fixture.store,
        maxSessions: 4,
        sessionIdleTtlMs: 60_000
      });
      const server = createServer(httpApp.app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
      const transport = new StreamableHTTPClientTransport(url);
      const client = new Client({ name: "session-diagnostics-delete-test", version: "1" });

      try {
        await client.connect(transport);
        const sessionId = transport.sessionId;
        expect(sessionId).toBeDefined();
        const rejectedDelete = await fetch(url, {
          method: "DELETE",
          headers: {
            "mcp-session-id": sessionId!,
            "mcp-protocol-version": "unsupported"
          }
        });
        await rejectedDelete.body?.cancel();
        const probe = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "mcp-session-id": sessionId! },
          body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: "after-delete" })
        });
        await probe.body?.cancel();
        return { deleteStatus: rejectedDelete.status, probeStatus: probe.status, sessionId, lines };
      } finally {
        await client.close().catch(() => undefined);
        await httpApp.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        errorSpy.mockRestore();
        await rm(fixture.directory, { recursive: true, force: true });
      }
    };

    const enabled = await runRejectedDelete(true);
    vi.unstubAllEnvs();
    const disabled = await runRejectedDelete(false);

    expect(enabled.deleteStatus).toBe(400);
    expect(enabled.probeStatus).toBe(400);
    expect(disabled.deleteStatus).toBe(enabled.deleteStatus);
    expect(disabled.probeStatus).toBe(enabled.probeStatus);
    const enabledRecords = parseRecords(enabled.lines);
    expect(enabledRecords.some(({ event }) => event === "delete_validated")).toBe(false);
    expect(JSON.stringify(enabledRecords)).not.toContain(enabled.sessionId);
    expect(parseRecords(disabled.lines)).toEqual([]);
  });
});

function createHarness() {
  const writes: string[] = [];
  const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) })!;
  return { diagnostics, records: () => parseRecords(writes) };
}

function parseRecords(writes: string[]): DiagnosticRecord[] {
  return writes.flatMap((line) => {
    const value = JSON.parse(line) as DiagnosticRecord;
    return value.schema_version === 1 ? [value] : [];
  });
}

function toolCall(id: string | number) {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "repo_list_roots", arguments: {} } };
}

function rpcRequest(id: string | number, method: string) {
  return { jsonrpc: "2.0", id, method, params: {} };
}

function toolResult(id: string | number) {
  return {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } }
  };
}

function rpcResult(id: string | number) {
  return { jsonrpc: "2.0", id, result: {} };
}

function resultOf(message: unknown): { content: Array<{ text?: string }>; structuredContent?: unknown } {
  return (message as { result: { content: Array<{ text?: string }>; structuredContent?: unknown } }).result;
}

async function createHttpFixture() {
  const directory = await mkdtemp(join(tmpdir(), "mcp-session-diagnostics-"));
  const root = join(directory, "repository");
  const replacementRoot = join(directory, "replacement-repository");
  const configPath = join(directory, "config.json");
  await Promise.all([mkdir(root), mkdir(replacementRoot)]);
  await writeFile(join(root, "marker.txt"), "diagnostic fixture marker");
  await writeFile(join(replacementRoot, "marker.txt"), "replacement fixture marker");
  const bytes = configurationBytes(root);
  await writeFile(configPath, bytes);
  const initial = await prepareConfigurationCandidate(bytes, configPath);
  const store = new ConfigurationRevisionStore({ configPath, initial });
  return {
    directory,
    root,
    replacementRoot,
    configPath,
    store,
    async writeCandidate(candidateRoot: string) {
      await writeFile(configPath, configurationBytes(candidateRoot));
    }
  };
}

function configurationBytes(root: string): Buffer {
  return Buffer.from(JSON.stringify({
    repos: [{
      repo_id: "fixture",
      display_name: "fixture",
      root,
      allow_non_git: true,
      writes: { enabled: false, allowed_globs: [] }
    }],
    limits: {}
  }));
}

async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  return client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema);
}

function receiptFromResult(result: { content: Array<{ type: string; text?: string }> }): string | undefined {
  for (const item of result.content) {
    const match = item.text?.match(/^MCP session diagnostic receipt: ([0-9a-f-]{36})$/);
    if (match) return match[1];
  }
  return undefined;
}

function parseJson(line: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}
