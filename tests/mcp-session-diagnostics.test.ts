import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMcpHttpApp, DiagnosticStreamableHTTPServerTransport } from "../src/runtime/mcp-http-app.js";
import {
  createSessionDiagnostics,
  validateDiagnosticEvidence
} from "../src/runtime/mcp-session-diagnostics.js";
import type { RequestTelemetryContext } from "../src/runtime/telemetry.js";
import { getRequestTelemetry, withRequestTelemetry } from "../src/runtime/telemetry.js";
import { ConfigurationRevisionStore, prepareConfigurationCandidate } from "../src/services/configuration-revision-store.js";
import { toolContracts } from "../src/tools/contracts.js";

type DiagnosticRecord = Record<string, unknown>;

describe("MCP session diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("stays disabled unless the exact opt-in value is set", () => {
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "0");
    const writes: string[] = [];

    expect(createSessionDiagnostics({ write: (line) => writes.push(line) })).toBeUndefined();
    expect(writes).toEqual([]);
  });

  test("treats an unset diagnostics setting as disabled", () => {
    const previous = process.env.GPT_REPO_MCP_SESSION_DIAGNOSTICS;
    delete process.env.GPT_REPO_MCP_SESSION_DIAGNOSTICS;
    try {
      expect(createSessionDiagnostics()).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.GPT_REPO_MCP_SESSION_DIAGNOSTICS;
      else process.env.GPT_REPO_MCP_SESSION_DIAGNOSTICS = previous;
    }
  });

  test("fails app startup for an unsupported diagnostics setting", () => {
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "true");
    expect(() => createMcpHttpApp({
      revisionStore: {} as ConfigurationRevisionStore,
      maxSessions: 1,
      sessionIdleTtlMs: 60_000
    })).toThrow(/must be unset, 0, or 1/);
  });

  test("adds the accepted receipt to an approved structured result and its text", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    const response = toolResult("single-call");

    session.admitRequest([toolCall("single-call")], requestId, 7);
    const prepared = session.prepareResponse(response);

    expect(prepared).not.toBe(response);
    const structuredReceipt = structuredReceiptFromJsonRpcResult(resultOf(prepared));
    expect(structuredReceipt).toMatch(/^[0-9a-f-]{36}$/);
    expect(resultOf(prepared).structuredContent).toEqual({ ok: true, diagnostic_receipt: structuredReceipt });
    expect(resultOf(prepared).content).toHaveLength(2);
    expect(resultOf(prepared).content[1]).toMatchObject({ type: "text" });
    expect(resultOf(prepared).content[1]?.text).toMatch(/^MCP session diagnostic receipt: [0-9a-f-]{36}$/);
    expect(receiptFromJsonRpcResult(resultOf(prepared))).toBe(structuredReceipt);

    session.responseSent(prepared);
    const receipt = records().find(({ event }) => event === "tool_receipt");
    expect(receipt).toMatchObject({
      receipt_id: structuredReceipt,
      request_id: requestId,
      generation: 7,
      process_label: expect.any(String),
      session_label: session.label,
      call_index: 1
    });
    expect(receipt?.receipt_id).toBe(requestId);
    expect(records().find(({ event }) => event === "tool_receipt_prepared")).toMatchObject({
      receipt_id: structuredReceipt,
      request_id: requestId,
      generation: 7,
      call_index: 1
    });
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

    expect(records().map(({ event }) => event)).toEqual([
      "process_started", "transport_registered", "session_admitted", "protocol_initialized"
    ]);
    expect(records()[3]).toMatchObject({ request_id: requestId, generation: 1 });
  });

  test("records session admission and rejected initialization without transport registration", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    session.admitRequest(rpcRequest("rejected-initialize", "initialize"), requestId, 12);
    session.responseSent({
      jsonrpc: "2.0",
      id: "rejected-initialize",
      error: { code: -32600, message: "Invalid initialize request" }
    });
    diagnostics.dispose();

    expect(records().map(({ event }) => event)).toEqual([
      "process_started", "session_admitted", "initialization_rejected", "collection_stopped"
    ]);
    expect(records()[1]).toMatchObject({ request_id: requestId, generation: 12 });
    expect(records()[2]).toMatchObject({ request_id: requestId, generation: 12 });
  });

  test("uses distinct receipt IDs for multiple tool calls in one batch", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    const calls = [toolCall("first"), toolCall("second")];

    session.admitRequest(calls, requestId, 4);
    const first = session.prepareResponse(toolResult("first"));
    const second = session.prepareResponse(toolResult("second"));
    session.responseSent(first);
    session.responseSent(second);

    const receipts = records().filter(({ event }) => event === "tool_receipt");
    expect(receipts).toHaveLength(2);
    expect(receipts.map(({ receipt_id }) => receipt_id)).toEqual(expect.arrayContaining([
      expect.any(String), expect.any(String)
    ]));
    expect(new Set(receipts.map(({ receipt_id }) => receipt_id)).size).toBe(2);
    expect(receipts.map(({ call_index }) => call_index)).toEqual([1, 2]);
    expect(receipts.every(({ request_id: id }) => id === requestId)).toBe(true);

  });

  test("keeps numeric and string JSON-RPC IDs distinct", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    session.admitRequest([toolCall(1), toolCall("1")], randomUUID(), 1);

    const numericResponse = session.prepareResponse(toolResult(1));
    const stringResponse = session.prepareResponse(toolResult("1"));
    session.responseSent(numericResponse);
    session.responseSent(stringResponse);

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
    session.admitRequest([toolCall("overlap"), rpcRequest("other", "ping")], priorRequestId, 2);
    const firstResponse = session.prepareResponse(toolResult("overlap"));
    session.responseSent(firstResponse);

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
    session.admitRequest({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "pending" } }, randomUUID(), 1);
    session.admitRequest(toolCall("pending"), randomUUID(), 1);

    expect(records().some(({ event, session_label }) =>
      event === "correlation_ambiguous" && session_label === session.label
    )).toBe(true);
    const cancelledResponse = session.prepareResponse(toolResult("pending"));
    expect(resultOf(cancelledResponse).content).toHaveLength(1);
    expect(structuredReceiptFromJsonRpcResult(resultOf(cancelledResponse))).toBeUndefined();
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

  test("matches cancellations within a batch by typed ID and leaves other receipts eligible", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const requestId = randomUUID();
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } };
    session.admitRequest([cancel, toolCall(0), toolCall("0")], requestId, 8);
    session.admitRequest(cancel, randomUUID(), 9);
    session.admitRequest({ ...cancel, params: { requestId: "unknown" } }, randomUUID(), 9);

    const cancelled = session.prepareResponse(toolResult(0));
    const other = session.prepareResponse(toolResult("0"));
    expect(receiptFromJsonRpcResult(resultOf(cancelled))).toBeUndefined();
    expect(structuredReceiptFromJsonRpcResult(resultOf(cancelled))).toBeUndefined();
    expect(receiptFromJsonRpcResult(resultOf(other))).toBeDefined();
    session.responseSent(cancelled);
    session.responseSent(other);
    session.admitRequest(toolCall(0), randomUUID(), 9);
    const reused = session.prepareResponse(toolResult(0));
    expect(receiptFromJsonRpcResult(resultOf(reused))).toBeDefined();
    expect(structuredReceiptFromJsonRpcResult(resultOf(reused))).toBe(receiptFromJsonRpcResult(resultOf(reused)));
    session.responseSent(reused);
    diagnostics.dispose();

    const observed = records().filter(({ event }) => event === "cancellation_observed");
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ session_label: session.label, request_id: requestId, generation: 8, call_index: 1 });
    expect(validateDiagnosticEvidence(`${records().map((record) => JSON.stringify(record)).join("\n")}\n`))
      .toMatchObject({ valid: true, invalidated_session_labels: [] });
  });

  test.each(["pending", "sent"])("excludes earlier receipts when cancellation arrives with a %s batch response", (sendState) => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const control = diagnostics.createTransport();
    const sentReceipts: string[] = [];
    for (const target of [session, control]) {
      target.admitRequest(toolCall("earlier"), randomUUID(), 1);
      const message = target.prepareResponse(toolResult("earlier"));
      sentReceipts.push(receiptFromJsonRpcResult(resultOf(message))!);
      target.responseSent(message);
    }

    session.admitRequest([toolCall("in-flight"), rpcRequest("batch-peer", "ping")], randomUUID(), 2);
    const prepared = session.prepareResponse(toolResult("in-flight"));
    sentReceipts.push(receiptFromJsonRpcResult(resultOf(prepared))!);
    if (sendState === "sent") session.responseSent(prepared);
    session.admitRequest({
      jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "in-flight" }
    }, randomUUID(), 3);
    if (sendState === "pending") session.responseSent(prepared);
    session.responseSent(rpcResult("batch-peer"));
    session.admitRequest(toolCall("later"), randomUUID(), 3);
    expect(receiptFromJsonRpcResult(resultOf(session.prepareResponse(toolResult("later"))))).toBeUndefined();
    diagnostics.dispose();

    const rows = records();
    const sent = rows.filter(({ event }) => event === "tool_receipt");
    expect(sent.map((row) => row.receipt_id)).toEqual(sentReceipts);
    const invalidationIndex = rows.findIndex(({ event }) => event === "correlation_ambiguous");
    expect(rows.slice(0, invalidationIndex).filter(({ event }) => event === "tool_receipt"))
      .toHaveLength(sendState === "sent" ? 3 : 2);
    expect(rows).toContainEqual(expect.objectContaining({
      event: "correlation_ambiguous", session_label: session.label, reason: "cancelled_after_receipt", affected_scope: "session"
    }));
    const check = validateDiagnosticEvidence(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    expect(check).toEqual({ valid: true, record_count: rows.length, invalidated_session_labels: [session.label] });
    if (!check.valid) throw new Error(check.reason);
    const eligible = sent.filter((row) => !check.invalidated_session_labels.includes(String(row.session_label)));
    expect(eligible.map((row) => row.receipt_id)).toEqual([sentReceipts[1]]);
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
    expect(structuredReceiptFromJsonRpcResult(resultOf(response))).toBeUndefined();
    expect(parseRecords(writes).at(-1)).toMatchObject({
      event: "collection_stopped",
      reason: "deadline"
    });
    expect(parseRecords(writes).filter(({ event }) => event === "collection_stopped")).toHaveLength(1);
  });

  test("numbers records contiguously and counts the terminal record", () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    const session = diagnostics!.createTransport();

    session.recordLifecycle("transport_registered");
    diagnostics!.dispose();

    const records = parseRecords(writes);
    expect(records.map(({ sequence }) => sequence)).toEqual([1, 2, 3]);
    expect(records.at(-1)).toMatchObject({ event: "collection_stopped", record_count: 3 });
  });

  test("rejects evidence with a missing correlation invalidation despite an intact terminal marker", () => {
    const { diagnostics, records } = createHarness();
    const session = diagnostics.createTransport();
    const originalRequestId = randomUUID();

    session.admitRequest([toolCall("shared"), rpcRequest("other", "ping")], originalRequestId, 1);
    const firstResponse = session.prepareResponse(toolResult("shared"));
    session.responseSent(firstResponse);
    session.admitRequest(toolCall("shared"), randomUUID(), 1);
    diagnostics.dispose();

    const complete = records();
    expect(complete.some(({ event }) => event === "tool_receipt")).toBe(true);
    expect(complete.some(({ event }) => event === "correlation_ambiguous")).toBe(true);
    expect(complete.at(-1)).toMatchObject({ event: "collection_stopped" });
    expect(validateDiagnosticEvidence(`${complete.map((record) => JSON.stringify(record)).join("\n")}\n`)).toMatchObject({
      valid: true,
      record_count: complete.length,
      invalidated_session_labels: [session.label]
    });

    const withoutInvalidation = complete.filter(({ event }) => event !== "correlation_ambiguous");
    const incomplete = `${withoutInvalidation.map((record) => JSON.stringify(record)).join("\n")}\n`;
    expect(withoutInvalidation.some(({ event }) => event === "tool_receipt")).toBe(true);
    expect(withoutInvalidation.at(-1)).toMatchObject({ event: "collection_stopped" });
    expect(validateDiagnosticEvidence(incomplete)).toEqual({ valid: false, reason: "invalid_record" });
  });

  test("rejects evidence when the deadline prevents recording a detected collision", () => {
    const now = vi.fn(() => 0);
    const lines: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, now, write: (line) => lines.push(line) })!;
    const session = diagnostics.createTransport();
    const context = { request_id: randomUUID() };
    session.admitRequest([toolCall(1), rpcRequest(2, "ping")], context, 1);
    const earlier = session.prepareResponse(toolResult(1), context);
    session.responseSent(earlier, context);

    const deadline = 30 * 60 * 1000;
    now.mockImplementationOnce(() => deadline - 1).mockReturnValue(deadline);
    session.admitRequest(toolCall(1), { request_id: randomUUID() }, 1);
    diagnostics.dispose();
    const rows = parseRecords(lines);
    expect(rows.some(({ event }) => event === "tool_receipt")).toBe(true);
    expect(rows.at(-1)).toMatchObject({ event: "collection_stopped", record_count: rows.length });
    expect(validateDiagnosticEvidence(lines.join("\n") + "\n")).toEqual({ valid: false, reason: "collection_incomplete" });
  });

  test("rejects evidence when a sink failure loses a correlation invalidation", () => {
    const writes: string[] = [];
    let failInvalidation = false;
    const diagnostics = createSessionDiagnostics({
      enabled: true,
      write(line) {
        const record = JSON.parse(line) as DiagnosticRecord;
        if (failInvalidation && record.event === "correlation_ambiguous") {
          failInvalidation = false;
          throw new Error("simulated invalidation write loss");
        }
        writes.push(line);
      }
    })!;
    const session = diagnostics.createTransport();
    const receiptContext = { request_id: randomUUID() };
    const activeContext = { request_id: randomUUID() };
    const overlappingContext = { request_id: randomUUID() };

    session.admitRequest(toolCall("receipt-before-loss"), receiptContext, 4);
    const receiptResponse = session.prepareResponse(toolResult("receipt-before-loss"), receiptContext);
    session.responseSent(receiptResponse, receiptContext);
    session.admitRequest(toolCall("overlap-after-loss"), activeContext, 4);
    failInvalidation = true;
    session.admitRequest(toolCall("overlap-after-loss"), overlappingContext, 4);

    const records = parseRecords(writes);
    expect(records.some(({ event }) => event === "tool_receipt")).toBe(true);
    expect(records.some(({ event }) => event === "correlation_ambiguous")).toBe(false);
    expect(records.at(-1)).toMatchObject({ event: "collection_stopped", reason: "sink_failure" });
    expect(validateDiagnosticEvidence(`${writes.join("\n")}\n`)).toEqual({
      valid: false,
      reason: "collection_incomplete"
    });
    diagnostics.dispose();
  });

  test("rejects a visible receipt when the sink silently drops its preparation", () => {
    const lines: string[] = [];
    const diagnostics = createSessionDiagnostics({
      enabled: true,
      write(line) {
        if (JSON.parse(line).event !== "tool_receipt_prepared") lines.push(line);
      }
    })!;
    const session = diagnostics.createTransport();
    const context = { request_id: randomUUID() };
    session.admitRequest(toolCall(1), context, 0);
    const response = session.prepareResponse(toolResult(1), context);
    session.responseSent(response, context);
    diagnostics.dispose();

    expect(receiptFromJsonRpcResult(resultOf(response))).toBe(context.request_id);
    expect(parseRecords(lines).map(({ event }) => event)).toEqual(["process_started", "tool_receipt", "collection_stopped"]);
    expect(validateDiagnosticEvidence(lines.join("\n") + "\n")).toEqual({ valid: false, reason: "invalid_record" });
  });

  test("rejects duplicated, truncated, or unterminated evidence records", () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    diagnostics!.createTransport().recordLifecycle("transport_registered");
    diagnostics!.dispose();
    const complete = `${writes.join("\n")}\n`;

    expect(validateDiagnosticEvidence(complete).valid).toBe(true);
    expect(validateDiagnosticEvidence(`${writes[0]}\n${writes[0]}\n${writes.at(-1)}\n`).valid).toBe(false);
    expect(validateDiagnosticEvidence(`${writes[0].slice(0, -1)}\n${writes.at(-1)}\n`).valid).toBe(false);
    expect(validateDiagnosticEvidence(complete.trimEnd()).valid).toBe(false);
  });

  test("declares optional receipt fields only on approved top-level result schemas", () => {
    const receipt = randomUUID();
    const fileContent = {
      path: "marker.txt",
      size_bytes: 7,
      sha256: "a".repeat(64),
      total_lines: 1,
      start_line: 1,
      end_line: 1,
      truncated: false,
      source_redacted: false,
      text: "marker\n",
      warnings: []
    };

    expect(toolContracts.repo_list_roots.output.parse({ repos: [], diagnostic_receipt: receipt })).toEqual({
      repos: [],
      diagnostic_receipt: receipt
    });
    expect(toolContracts.repo_list_roots.output.parse({ repos: [] })).not.toHaveProperty("diagnostic_receipt");
    expect(toolContracts.repo_fetch_file.output.parse({ ...fileContent, diagnostic_receipt: receipt })).toMatchObject({
      diagnostic_receipt: receipt
    });
    expect(toolContracts.repo_fetch_file.output.parse(fileContent)).not.toHaveProperty("diagnostic_receipt");

    const readMany = toolContracts.repo_read_many.output.parse({
      files: [{ ...fileContent, diagnostic_receipt: receipt }],
      skipped: [],
      matched_count: 1,
      returned_count: 1,
      truncated: false
    });
    expect(readMany.files[0]).not.toHaveProperty("diagnostic_receipt");
  });

  test("requires a first process record and event-specific fields", () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) });
    diagnostics!.createTransport().recordLifecycle("transport_registered");
    diagnostics!.dispose();
    const original = parseRecords(writes);
    const serialize = (records: Array<Record<string, unknown>>) =>
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

    const withoutStart = original.slice(1).map((record, index) => ({
      ...record,
      sequence: index + 1,
      ...(record.event === "collection_stopped" ? { record_count: original.length - 1 } : {})
    }));
    expect(validateDiagnosticEvidence(serialize(withoutStart))).toEqual({
      valid: false,
      reason: "invalid_process_start"
    });

    const missingSessionLabel = original.map((record) =>
      record.event === "transport_registered"
        ? Object.fromEntries(Object.entries(record).filter(([key]) => key !== "session_label"))
        : record
    );
    expect(validateDiagnosticEvidence(serialize(missingSessionLabel))).toEqual({
      valid: false,
      reason: "invalid_event_fields"
    });
  });

  test("rejects reason values that do not belong to their diagnostic event", () => {
    const processLabel = randomUUID();
    const sessionLabel = randomUUID();
    const requestId = randomUUID();
    const processStarted = {
      schema_version: 1, sequence: 1, event: "process_started", process_label: processLabel, elapsed_ms: 0
    };
    const invalidation = {
      schema_version: 1, sequence: 2, event: "correlation_ambiguous", process_label: processLabel,
      session_label: sessionLabel, request_id: requestId, affected_scope: "session", reason: "record_limit", elapsed_ms: 1
    };
    const invalidationTerminal = {
      schema_version: 1, sequence: 3, event: "collection_stopped", process_label: processLabel,
      reason: "disabled", record_count: 3, elapsed_ms: 2
    };
    const stopTerminal = {
      schema_version: 1, sequence: 2, event: "collection_stopped", process_label: processLabel,
      reason: "duplicate_request_id", record_count: 2, elapsed_ms: 1
    };

    const serialize = (records: Array<Record<string, unknown>>) =>
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    expect(validateDiagnosticEvidence(serialize([processStarted, invalidation, invalidationTerminal])).valid).toBe(false);
    expect(validateDiagnosticEvidence(serialize([processStarted, stopTerminal])).valid).toBe(false);
    expect(validateDiagnosticEvidence(serialize([
      processStarted,
      { ...stopTerminal, reason: "disabled", record_count: 9 }
    ]))).toEqual({ valid: false, reason: "record_count_mismatch" });
  });

  test("rejects evidence stopped by a failure or collection limit", () => {
    const processLabel = randomUUID();
    const processStarted = {
      schema_version: 1, sequence: 1, event: "process_started", process_label: processLabel, elapsed_ms: 0
    };

    for (const reason of ["record_limit", "active_entry_limit", "sink_failure", "internal_failure"]) {
      const terminal = {
        schema_version: 1, sequence: 2, event: "collection_stopped", process_label: processLabel,
        reason, record_count: 2, elapsed_ms: 1
      };
      const evidence = `${JSON.stringify(processStarted)}\n${JSON.stringify(terminal)}\n`;
      expect(validateDiagnosticEvidence(evidence)).toEqual({ valid: false, reason: "collection_incomplete" });
    }
  });

  test("does not qualify a receipt when the SDK send does not complete", () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) })!;
    const session = diagnostics.createTransport();
    const context = { request_id: randomUUID() };
    const message = toolResult("lost-response");

    session.admitRequest(toolCall("lost-response"), context, 1);
    const prepared = session.prepareResponse(message, context);
    diagnostics.dispose();

    const records = parseRecords(writes);
    expect(resultOf(prepared).content).toHaveLength(2);
    expect(records.some(({ event }) => event === "tool_receipt_prepared")).toBe(true);
    expect(records.some(({ event }) => event === "tool_receipt")).toBe(false);
    expect(validateDiagnosticEvidence(`${writes.join("\n")}\n`)).toMatchObject({
      valid: false,
      reason: "receipt_not_sent"
    });
  });

  test("invalidates correlation when the asynchronous request context is missing or different", () => {
    for (const responseContext of [undefined, { request_id: randomUUID() }]) {
      const writes: string[] = [];
      const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) })!;
      const session = diagnostics.createTransport();
      const context = { request_id: randomUUID() };
      const message = toolResult("context");
      session.admitRequest(toolCall("context"), context, 1);

      expect(session.prepareResponse(message, responseContext)).toBe(message);
      diagnostics.dispose();
      const records = parseRecords(writes);
      expect(records).toContainEqual(expect.objectContaining({
        event: "correlation_ambiguous",
        reason: "request_context_mismatch",
        affected_scope: "session"
      }));
      expect(records.some(({ event }) => event === "tool_receipt_prepared" || event === "tool_receipt")).toBe(false);
    }
  });

  test("uses the public SDK send override once for concurrent distinct request IDs", async () => {
    const started = new Map([ ["left", deferred<void>()], ["right", deferred<void>()] ]);
    const releases = new Map([ ["left", deferred<void>()], ["right", deferred<void>()] ]);
    const fixture = await createSdkDiagnosticFixture({
      onToolCall: async (value) => {
        started.get(value)?.resolve();
        await releases.get(value)?.promise;
      }
    });
    const sendSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, "send");

    try {
      await fixture.initialize();
      const leftRequest = fixture.post(toolCall("left-id", "left"));
      const rightRequest = fixture.post(toolCall("right-id", "right"));
      await Promise.all([started.get("left")!.promise, started.get("right")!.promise]);
      releases.get("left")!.resolve();
      releases.get("right")!.resolve();

      const [left, right] = await Promise.all([leftRequest, rightRequest]);
      expect(left.status).toBe(200);
      expect(right.status).toBe(200);
      expect(resultMessage(left.body)?.result).toMatchObject({ structuredContent: { value: "left" } });
      expect(resultMessage(right.body)?.result).toMatchObject({ structuredContent: { value: "right" } });
      expect(receiptFromJsonRpcResult(resultMessage(left.body)?.result)).toBeDefined();
      expect(receiptFromJsonRpcResult(resultMessage(right.body)?.result)).toBeDefined();
      expect(sendSpy).toHaveBeenCalledTimes(3);
      expect(fixture.records().filter(({ event }) => event === "tool_receipt")).toHaveLength(2);
      expect(fixture.records().some(({ event }) => event === "correlation_ambiguous")).toBe(false);
    } finally {
      sendSpy.mockRestore();
      await fixture.dispose();
    }
  });

  test("invalidates overlapping same-ID SDK requests while preserving the later response", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const fixture = await createSdkDiagnosticFixture({
      onToolCall: async (value) => {
        if (value !== "pending") return;
        started.resolve();
        await release.promise;
      }
    });
    const firstAbort = new AbortController();

    try {
      await fixture.initialize();
      const firstRequest = fixture.post(toolCall("overlap", "pending"), { signal: firstAbort.signal }).catch(() => undefined);
      await started.promise;

      const second = await fixture.post(toolCall("overlap", "immediate"));
      expect(resultMessage(second.body)?.result).toMatchObject({ structuredContent: { value: "immediate" } });
      expect(receiptFromJsonRpcResult(resultMessage(second.body)?.result)).toBeUndefined();
      expect(fixture.records()).toContainEqual(expect.objectContaining({
        event: "correlation_ambiguous",
        reason: "duplicate_request_id",
        affected_scope: "session"
      }));

      release.resolve();
      firstAbort.abort();
      await firstRequest;
      expect(fixture.records().some(({ event }) => event === "tool_receipt")).toBe(false);
    } finally {
      firstAbort.abort();
      release.resolve();
      await fixture.dispose();
    }
  });

  test("preserves SDK cancellation behavior for request ID zero and cancels a pending nonzero request", async () => {
    const zeroStarted = deferred<AbortSignal>();
    const releaseZero = deferred<void>();
    const nonzeroStarted = deferred<AbortSignal>();
    const fixture = await createSdkDiagnosticFixture({
      onToolCall: async (value, signal) => {
        if (value === "zero") {
          zeroStarted.resolve(signal);
          await releaseZero.promise;
          return;
        }
        if (value !== "cancel-me") return;
        nonzeroStarted.resolve(signal);
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    });
    const zeroAbort = new AbortController();
    const nonzeroAbort = new AbortController();

    try {
      await fixture.initialize();
      const zeroPending = fixture.post(toolCall(0, "zero"), { signal: zeroAbort.signal });
      const zeroSignal = await zeroStarted.promise;
      const zeroCancellation = await fixture.post({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 0, reason: "qualification fixture" }
      });
      expect(zeroCancellation.status).toBe(202);
      expect(zeroSignal.aborted).toBe(false);
      releaseZero.resolve();
      const zeroResponse = await zeroPending;
      expect(resultMessage(zeroResponse.body)?.result).toMatchObject({ structuredContent: { value: "zero" } });
      expect(receiptFromJsonRpcResult(resultMessage(zeroResponse.body)?.result)).toBeUndefined();
      const zeroReuse = await fixture.post(toolCall(0, "zero-reused"));
      expect(receiptFromJsonRpcResult(resultMessage(zeroReuse.body)?.result)).toBeDefined();

      const nonzeroPending = fixture.post(toolCall(1, "cancel-me"), { signal: nonzeroAbort.signal }).catch(() => undefined);
      const nonzeroSignal = await nonzeroStarted.promise;
      const cancellation = await fixture.post({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1, reason: "qualification fixture" }
      });
      expect(cancellation.status).toBe(202);
      expect(nonzeroSignal.aborted).toBe(true);
      expect(fixture.records().filter(({ event }) => event === "cancellation_observed")).toHaveLength(2);
      nonzeroAbort.abort();
      await nonzeroPending;

      const reused = await fixture.post(toolCall(1, "after-cancel"));
      expect(resultMessage(reused.body)?.result).toMatchObject({ structuredContent: { value: "after-cancel" } });
      expect(receiptFromJsonRpcResult(resultMessage(reused.body)?.result)).toBeUndefined();
      expect(fixture.records()).toContainEqual(expect.objectContaining({
        event: "correlation_ambiguous",
        reason: "duplicate_request_id",
        affected_scope: "session"
      }));
    } finally {
      zeroAbort.abort();
      nonzeroAbort.abort();
      releaseZero.resolve();
      await fixture.dispose();
    }
  });

  test("withholds SDK receipts when asynchronous request context is missing or replaced", async () => {
    for (const contextMode of ["missing", "mismatch"] as const) {
      const fixture = await createSdkDiagnosticFixture();
      try {
        await fixture.initialize();
        const response = await fixture.post(toolCall(`context-${contextMode}`, contextMode), { contextMode });
        const result = resultMessage(response.body)?.result;

        expect(response.status).toBe(200);
        expect(result).toMatchObject({ structuredContent: { value: contextMode } });
        expect(receiptFromJsonRpcResult(result)).toBeUndefined();
        expect(structuredReceiptFromJsonRpcResult(result)).toBeUndefined();
        expect(fixture.records()).toContainEqual(expect.objectContaining({
          event: "correlation_ambiguous",
          reason: "request_context_mismatch",
          affected_scope: "session"
        }));
        expect(fixture.records().some(({ event }) => event === "tool_receipt")).toBe(false);
      } finally {
        await fixture.dispose();
      }
    }
  });

  test("keeps batch IDs active through partial completion and allows reuse after full send", async () => {
    const pendingStarted = deferred<void>();
    const releasePending = deferred<void>();
    const fixture = await createSdkDiagnosticFixture({
      onToolCall: async (value) => {
        if (value !== "pending") return;
        pendingStarted.resolve();
        await releasePending.promise;
      }
    });

    try {
      await fixture.initialize();
      const batchRequest = fixture.post([
        toolCall("fast", "fast"),
        toolCall("pending", "pending")
      ]);
      await pendingStarted.promise;
      const prepared = await fixture.waitForRecord((record) =>
        record.event === "tool_receipt_prepared" && record.call_index === 1
      );
      expect(prepared).toBeDefined();
      expect(fixture.records().some(({ event }) => event === "tool_receipt")).toBe(false);

      releasePending.resolve();
      const batch = await batchRequest;
      const responses = responseMessages(batch.body);
      expect(responses).toHaveLength(2);
      expect(responses.map((message) => receiptFromJsonRpcResult(message.result)).every(Boolean)).toBe(true);
      expect(fixture.records().filter(({ event }) => event === "tool_receipt")).toHaveLength(2);

      const reused = await fixture.post(toolCall("fast", "reused"));
      const reusedReceipt = receiptFromJsonRpcResult(resultMessage(reused.body)?.result);
      expect(reusedReceipt).toMatch(/^[0-9a-f-]{36}$/);
      expect(fixture.records().find(({ event, receipt_id }) =>
        event === "tool_receipt" && receipt_id === reusedReceipt
      )).toMatchObject({ receipt_id: reusedReceipt, request_id: reusedReceipt });
      expect(fixture.records().some(({ event }) => event === "correlation_ambiguous")).toBe(false);
    } finally {
      releasePending.resolve();
      await fixture.dispose();
    }
  });

  test("keeps SDK validation results and JSON-RPC errors intact", async () => {
    const fixture = await createSdkDiagnosticFixture();

    try {
      await fixture.initialize();
      const invalidInput = await fixture.post(toolCall("bad-input", 42));
      const invalidOutput = await fixture.post({
        jsonrpc: "2.0",
        id: "bad-output",
        method: "tools/call",
        params: { name: "bad_output", arguments: { value: "x" } }
      });
      const unknownMethod = await fixture.post({ jsonrpc: "2.0", id: "unknown", method: "test/missing" });

      const invalidInputResult = resultMessage(invalidInput.body)?.result;
      const invalidOutputResult = resultMessage(invalidOutput.body)?.result;
      expect(invalidInputResult).toMatchObject({ isError: true });
      expect((invalidInputResult as { content: Array<{ text?: string }> }).content[0]?.text)
        .toContain("Input validation error");
      expect(invalidOutputResult).toMatchObject({ isError: true });
      expect((invalidOutputResult as { content: Array<{ text?: string }> }).content[0]?.text)
        .toContain("Output validation error");
      expect(resultMessage(unknownMethod.body)?.error).toMatchObject({ code: -32601 });
      expect(receiptFromJsonRpcResult(resultMessage(invalidInput.body)?.result)).toBeDefined();
      expect(receiptFromJsonRpcResult(resultMessage(invalidOutput.body)?.result)).toBeDefined();
      expect(receiptFromJsonRpcResult(resultMessage(unknownMethod.body)?.result)).toBeUndefined();
      expect(fixture.records().filter(({ event }) => event === "tool_receipt")).toHaveLength(2);
      expect(fixture.records().some(({ event }) => event === "correlation_ambiguous")).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  test("retains correlation after an SDK response send is lost", async () => {
    const fixture = await createSdkDiagnosticFixture();
    const sendAttempted = deferred<void>();
    const abort = new AbortController();

    try {
      await fixture.initialize();
      const sendSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, "send").mockImplementationOnce(async function() {
        sendAttempted.resolve();
        throw new Error("simulated response loss");
      });
      const lostResponse = fixture.post(toolCall("lost", "first"), { signal: abort.signal }).catch(() => undefined);
      await sendAttempted.promise;
      sendSpy.mockRestore();
      abort.abort();
      await lostResponse;

      const retry = await fixture.post(toolCall("lost", "retry"));
      expect(resultMessage(retry.body)?.result).toMatchObject({ structuredContent: { value: "retry" } });
      expect(receiptFromJsonRpcResult(resultMessage(retry.body)?.result)).toBeUndefined();
      expect(fixture.records()).toContainEqual(expect.objectContaining({
        event: "correlation_ambiguous",
        reason: "duplicate_request_id",
        affected_scope: "session"
      }));
      expect(fixture.records().some(({ event }) => event === "tool_receipt")).toBe(false);
    } finally {
      abort.abort();
      await fixture.dispose();
    }
  });

  test("does not alter a successful SDK result when diagnostic recording fails", async () => {
    const lines: string[] = [];
    let failPrepared = false;
    const fixture = await createSdkDiagnosticFixture({
      write(line) {
        const record = parseJson(line);
        if (failPrepared && record?.event === "tool_receipt_prepared") {
          failPrepared = false;
          throw new Error("diagnostic sink unavailable");
        }
        lines.push(line);
      }
    });

    try {
      await fixture.initialize();
      failPrepared = true;
      const response = await fixture.post(toolCall("sink-failure", "preserved"));
      const result = resultMessage(response.body)?.result;
      expect(response.status).toBe(200);
      expect(result).toMatchObject({ structuredContent: { value: "preserved" } });
      expect(receiptFromJsonRpcResult(result)).toBeUndefined();
      expect(structuredReceiptFromJsonRpcResult(result)).toBeUndefined();
      expect(parseRecords(lines)).toContainEqual(expect.objectContaining({
        event: "collection_stopped",
        reason: "sink_failure"
      }));
    } finally {
      await fixture.dispose();
    }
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
    const response = toolResult("after-limit");
    expect(session.prepareResponse(response)).toBe(response);
    expect(structuredReceiptFromJsonRpcResult(resultOf(response))).toBeUndefined();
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
    const context = { request_id: randomUUID() };

    session.admitRequest(requests, context, 1);

    expect(parseRecords(writes).at(-1)).toMatchObject({
      event: "collection_stopped",
      reason: "active_entry_limit"
    });
    const response = toolResult(0);
    expect(session.prepareResponse(response)).toBe(response);
    expect(structuredReceiptFromJsonRpcResult(resultOf(response))).toBeUndefined();
  });

  test("retains only transports with active correlation state", () => {
    const writes: string[] = [];
    const diagnostics = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) })!;
    const session = diagnostics.createTransport();
    const retainedTransports = (session as unknown as {
      recorder: { transports: Set<unknown> };
    }).recorder.transports;
    const firstContext = { request_id: randomUUID() };

    expect(retainedTransports.size).toBe(0);
    session.admitRequest(toolCall("retired"), firstContext, 1);
    expect(retainedTransports.size).toBe(1);

    const response = session.prepareResponse(toolResult("retired"), firstContext);
    session.responseSent(response, firstContext);
    expect(retainedTransports.size).toBe(0);

    const pendingContext = { request_id: randomUUID() };
    session.admitRequest(toolCall("pending"), pendingContext, 1);
    expect(retainedTransports.size).toBe(1);
    session.recordLifecycle("session_removed", undefined, undefined, "post_dispatch_close");
    expect(retainedTransports.size).toBe(0);
    diagnostics.dispose();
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
    const context = { request_id: randomUUID() };
    session.admitRequest(toolCall("sink"), context, 1);
    const response = toolResult("sink");

    expect(() => session.prepareResponse(response, context)).not.toThrow();
    const prepared = session.prepareResponse(response, context);
    expect(prepared).toBe(response);
    expect(structuredReceiptFromJsonRpcResult(resultOf(prepared))).toBeUndefined();
    expect(parseRecords(writes).at(-1)).toMatchObject({
      event: "collection_stopped",
      reason: "sink_failure"
    });
  });

  test("qualifies baseline, activation, revocation, restoration, and independent sessions", async () => {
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
      const listedTools = (await firstClient.listTools()).tools;
      const outputSchema = (name: string) => listedTools.find(({ name: toolName }) => toolName === name)?.outputSchema as
        { properties?: Record<string, unknown>; required?: string[] } | undefined;
      for (const name of ["repo_list_roots", "repo_fetch_file"]) {
        const schema = outputSchema(name);
        expect(schema?.properties?.diagnostic_receipt).toMatchObject({ type: "string", format: "uuid" });
        expect(schema?.required ?? []).not.toContain("diagnostic_receipt");
      }
      expect(outputSchema("repo_read_many")?.properties).not.toHaveProperty("diagnostic_receipt");
      const generation = fixture.store.capture().generation;
      const roots = await callTool(firstClient, "repo_list_roots", {});
      const file = await callTool(firstClient, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });
      const unrelated = await callTool(firstClient, "repo_read_many", { repo_id: "fixture", paths: ["marker.txt"] });
      const unknown = await callTool(firstClient, "repo_fetch_file", { repo_id: "missing", path: "marker.txt" });
      const rootsAgain = await callTool(firstClient, "repo_list_roots", {});
      const initialGeneration = generation;
      await secondClient.connect(secondTransport);
      rawSessionIds.push(secondTransport.sessionId!);
      const separateRoots = await callTool(secondClient, "repo_list_roots", {});

      await fixture.writeCandidate([fixture.replacementRoot]);
      const activatedRevision = await httpApp.reloadConfiguration();
      const activatedRoots = await callTool(firstClient, "repo_list_roots", {});
      const activatedFile = await callTool(firstClient, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });

      await fixture.writeCandidate([]);
      const revokedRevision = await httpApp.reloadConfiguration();
      const absentRoots = await callTool(firstClient, "repo_list_roots", {});
      const freshUnknown = await callTool(firstClient, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });

      await fixture.writeCandidate([fixture.root]);
      const restoredRevision = await httpApp.reloadConfiguration();
      const restoredRoots = await callTool(firstClient, "repo_list_roots", {});
      const restoredFile = await callTool(firstClient, "repo_fetch_file", { repo_id: "fixture", path: "marker.txt" });

      expect(roots.isError).not.toBe(true);
      expect(roots.structuredContent).toMatchObject({
        repos: [{ repo_id: "fixture", root: await realpath(fixture.root) }]
      });
      expect(file.structuredContent).toMatchObject({ text: "diagnostic fixture marker" });
      expect(unrelated.isError).not.toBe(true);
      expect(unrelated.structuredContent).toHaveProperty("files.0.path", "marker.txt");
      expect(structuredReceiptFromResult(unrelated)).toBeUndefined();
      expect(receiptFromResult(unrelated)).toMatch(/^[0-9a-f-]{36}$/);
      expect((unrelated.structuredContent as { files: Array<Record<string, unknown>> }).files[0])
        .not.toHaveProperty("diagnostic_receipt");
      expect(unknown.isError).toBe(true);
      expect(unknown.structuredContent).toMatchObject({ ok: false, error: { code: "UNKNOWN_REPO" } });
      expect(rootsAgain.isError).not.toBe(true);
      expect(separateRoots.isError).not.toBe(true);
      expect(activatedRevision.effectiveHotRevision.generation).toBe(initialGeneration + 1);
      expect(activatedRoots.structuredContent).toMatchObject({
        repos: [{ repo_id: "fixture", root: await realpath(fixture.replacementRoot) }]
      });
      expect(activatedFile.structuredContent).toMatchObject({ text: "replacement fixture marker" });
      expect(revokedRevision.effectiveHotRevision.generation).toBe(initialGeneration + 2);
      expect(absentRoots.structuredContent).toMatchObject({ repos: [] });
      expect(freshUnknown.isError).toBe(true);
      expect(freshUnknown.structuredContent).toMatchObject({ ok: false, error: { code: "UNKNOWN_REPO" } });
      expect(restoredRevision.effectiveHotRevision.generation).toBe(initialGeneration + 3);
      expect(restoredRoots.structuredContent).toMatchObject({
        repos: [{ repo_id: "fixture", root: await realpath(fixture.root) }]
      });
      expect(restoredFile.structuredContent).toMatchObject({ text: "diagnostic fixture marker" });

      const firstSessionResults = [
        roots, file, unrelated, unknown, rootsAgain, activatedRoots, activatedFile,
        absentRoots, freshUnknown, restoredRoots, restoredFile
      ];
      const results = [...firstSessionResults, separateRoots];
      const receiptIds = results.map(receiptFromResult);
      expect(receiptIds.every((id): id is string => id !== undefined)).toBe(true);
      expect(new Set(receiptIds).size).toBe(results.length);
      const approvedResults = [
        roots, file, unknown, rootsAgain, activatedRoots, activatedFile,
        absentRoots, freshUnknown, restoredRoots, restoredFile, separateRoots
      ];
      expect(approvedResults.map(structuredReceiptFromResult)).toEqual(approvedResults.map(receiptFromResult));
      expect(structuredReceiptFromResult(unrelated)).toBeUndefined();

      const diagnosticRecords = parseRecords(lines);
      const preparedRecords = diagnosticRecords.filter(({ event }) => event === "tool_receipt_prepared");
      const receiptRecords = diagnosticRecords.filter(({ event }) => event === "tool_receipt");
      expect(preparedRecords).toHaveLength(results.length);
      expect(receiptRecords).toHaveLength(results.length);
      const byReceipt = new Map(receiptRecords.map((record) => [record.receipt_id, record]));
      const preparedByReceipt = new Map(preparedRecords.map((record) => [record.receipt_id, record]));
      for (const receipt of receiptRecords) {
        expect(preparedByReceipt.get(receipt.receipt_id)).toMatchObject({
          request_id: receipt.request_id,
          session_label: receipt.session_label,
          generation: receipt.generation,
          call_index: receipt.call_index
        });
      }
      const firstSessionLabels = receiptIds.slice(0, firstSessionResults.length).map((id) => byReceipt.get(id)?.session_label);
      expect(new Set(firstSessionLabels).size).toBe(1);
      expect(byReceipt.get(receiptIds.at(-1)!)?.session_label).not.toBe(firstSessionLabels[0]);
      const expectedGenerations = [
        initialGeneration, initialGeneration, initialGeneration, initialGeneration, initialGeneration,
        activatedRevision.effectiveHotRevision.generation, activatedRevision.effectiveHotRevision.generation,
        revokedRevision.effectiveHotRevision.generation, revokedRevision.effectiveHotRevision.generation,
        restoredRevision.effectiveHotRevision.generation, restoredRevision.effectiveHotRevision.generation,
        initialGeneration
      ];
      expect(receiptIds.map((id) => byReceipt.get(id)?.generation)).toEqual(expectedGenerations);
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
    const selections = diagnosticRecords.filter(({ event }) => event === "registered_transport_selected");
    expect(selections).toHaveLength(19);
    for (const receipt of diagnosticRecords.filter(({ event }) => event === "tool_receipt")) {
      const admissions = selections.filter((row) =>
        row.session_label === receipt.session_label && row.request_id === receipt.request_id);
      expect(admissions).toHaveLength(1);
      expect(admissions[0].sequence).toBeLessThan(Number(receipt.sequence));
    }
    expect(ordinaryRecordCount).toBe(56);
    expect(ordinaryRecordCount).toBeLessThanOrEqual(127);
    const diagnosticEvidence = `${diagnosticRecords.map((record) => JSON.stringify(record)).join("\n")}\n`;
    expect(validateDiagnosticEvidence(diagnosticEvidence)).toMatchObject({
      valid: true,
      record_count: 57,
      invalidated_session_labels: []
    });
  });

  test("keeps receipts and diagnostic records absent by default", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "0");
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
      if (failReceiptWrite && record?.schema_version === 1 && record.event === "tool_receipt_prepared") {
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
      expect(structuredReceiptFromResult(result)).toBeUndefined();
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
    const admitted = deferred<{ generation: number; requestId: string }>();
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
          admitted.resolve({ generation: revision.generation, requestId: getRequestTelemetry()!.request_id });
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
      const pendingAdmission = await admitted.promise;
      expect(pendingAdmission.generation).toBe(admittedGeneration);
      expect(parseRecords(lines)).toContainEqual(expect.objectContaining({
        event: "registered_transport_selected", request_id: pendingAdmission.requestId
      }));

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
      expect(oldRecord?.request_id).toBe(pendingAdmission.requestId);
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

  test("reserves overlapping IDs before the SDK dispatches a registered POST", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "1");
    const lines: string[] = [];
    const logger = vi.spyOn(console, "error").mockImplementation((line) => { lines.push(String(line)); });
    const app = createMcpHttpApp({ revisionStore: fixture.store, maxSessions: 4, sessionIdleTtlMs: 60_000 });
    const server = createServer(app.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    const client = new Client({ name: "overlap-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(url);
    const firstSend = deferred<void>();
    const finishFirst = deferred<void>();
    const secondAtSdk = deferred<void>();
    const dispatchSecond = deferred<void>();
    const originalSend = DiagnosticStreamableHTTPServerTransport.prototype.send;
    const originalPost = StreamableHTTPServerTransport.prototype.handleRequest;
    let posts = 0;
    const send = vi.spyOn(DiagnosticStreamableHTTPServerTransport.prototype, "send").mockImplementation(async function (this: DiagnosticStreamableHTTPServerTransport, message, options) {
      if ("id" in message && message.id === "overlap" && posts === 1) {
        firstSend.resolve();
        await finishFirst.promise;
      }
      return originalSend.call(this, message, options);
    });
    const handle = vi.spyOn(StreamableHTTPServerTransport.prototype, "handleRequest").mockImplementation(async function (this: StreamableHTTPServerTransport, req, res, body) {
      if (body && typeof body === "object" && "id" in body && body.id === "overlap" && ++posts === 2) {
        secondAtSdk.resolve();
        await dispatchSecond.promise;
      }
      return originalPost.call(this, req, res, body);
    });
    try {
      await client.connect(transport);
      const headers = { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-session-id": transport.sessionId! };
      const call = () => fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...rpcRequest("overlap", "tools/call"), params: { name: "repo_list_roots", arguments: {} } })
      }).then((response) => response.text());
      const first = call();
      await firstSend.promise;
      const rejectedCancellation = await fetch(url, {
        method: "POST", headers: { ...headers, "mcp-protocol-version": "unsupported" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "overlap" } })
      });
      expect(rejectedCancellation.status).toBe(400);
      await rejectedCancellation.text();
      expect(parseRecords(lines).some(({ event }) => event === "cancellation_observed")).toBe(false);
      const second = call();
      await secondAtSdk.promise;
      finishFirst.resolve();
      const earlier = await first;
      dispatchSecond.resolve();
      const later = await second;
      expect([earlier, later].every((result) => result.includes('"structuredContent"'))).toBe(true);
      expect([earlier, later].some((result) => result.includes("MCP session diagnostic receipt: "))).toBe(false);
      expect(parseRecords(lines)).toContainEqual(expect.objectContaining({
        event: "correlation_ambiguous", reason: "duplicate_request_id"
      }));
    } finally {
      finishFirst.resolve();
      dispatchSecond.resolve();
      send.mockRestore();
      handle.mockRestore();
      await transport.terminateSession().catch(() => undefined);
      await client.close();
      await app.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      logger.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  test("records registered transport selection before SDK rejection on POST, GET and DELETE", async () => {
    const runRejections = async (enabled: boolean) => {
      const fixture = await createHttpFixture();
      vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", enabled ? "1" : "0");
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
      try {
        const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
        const init = await fetch(url, {
          method: "POST", headers,
          body: JSON.stringify({ ...rpcRequest(1, "initialize"), params: {
            protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "admission-test", version: "1" }
          } })
        });
        await init.text();
        expect(init.status).toBe(200);
        const sessionId = init.headers.get("mcp-session-id")!;
        expect(sessionId).toBeTruthy();
        const statuses: number[] = [];
        for (const method of ["POST", "GET", "DELETE"]) {
          const rejection = await fetch(url, {
            method, headers: { ...headers, "mcp-session-id": sessionId, "mcp-protocol-version": "unsupported" },
            ...(method === "POST" ? { body: JSON.stringify(rpcRequest(2, "ping")) } : {})
          });
          statuses.push(rejection.status);
          await rejection.text();
          if (method === "POST") {
            const retry = await fetch(url, {
              method: "POST", headers: { ...headers, "mcp-session-id": sessionId },
              body: JSON.stringify({ ...rpcRequest(2, "tools/call"), params: { name: "repo_list_roots", arguments: {} } })
            });
            expect(retry.status).toBe(200);
            const result = await retry.text();
            expect(result).toContain('"structuredContent"');
            expect(result.includes("MCP session diagnostic receipt: ")).toBe(enabled);
            const data = result.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice("data: ".length);
            const rpcResult = data ? resultMessage(JSON.parse(data))?.result : undefined;
            if (enabled) {
              expect(structuredReceiptFromJsonRpcResult(rpcResult)).toBe(receiptFromJsonRpcResult(rpcResult));
            } else {
              expect(structuredReceiptFromJsonRpcResult(rpcResult)).toBeUndefined();
              expect(receiptFromJsonRpcResult(rpcResult)).toBeUndefined();
            }
          }
        }
        const probe = await fetch(url, {
          method: "POST",
          headers: { ...headers, "mcp-session-id": sessionId },
          body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: "after-delete" })
        });
        await probe.body?.cancel();
        return { statuses, probeStatus: probe.status, sessionId, lines };
      } finally {
        await httpApp.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        errorSpy.mockRestore();
        await rm(fixture.directory, { recursive: true, force: true });
      }
    };

    const enabled = await runRejections(true);
    vi.unstubAllEnvs();
    const disabled = await runRejections(false);

    expect(enabled.statuses).toEqual([400, 400, 400]);
    expect(enabled.probeStatus).toBe(400);
    expect(disabled.statuses).toEqual(enabled.statuses);
    expect(disabled.probeStatus).toBe(enabled.probeStatus);
    const enabledRecords = parseRecords(enabled.lines);
    const init = enabledRecords.filter(({ event }) => event === "session_admitted");
    const selections = enabledRecords.filter(({ event }) => event === "registered_transport_selected");
    expect(init).toHaveLength(1);
    expect(selections).toHaveLength(4);
    expect(new Set(selections.map((row) => row.session_label))).toEqual(new Set([init[0].session_label]));
    expect(new Set([...init, ...selections].map((row) => row.request_id)).size).toBe(5);
    expect(enabledRecords.filter(({ event }) => event === "tool_receipt")).toHaveLength(1);
    expect(selections.every((row) => row.request_id && !("generation" in row))).toBe(true);
    expect(validateDiagnosticEvidence(`${enabledRecords.map((row) => JSON.stringify(row)).join("\n")}\n`))
      .toMatchObject({ valid: true, invalidated_session_labels: [] });
    expect(enabledRecords.some(({ event }) => event === "delete_validated")).toBe(false);
    expect(JSON.stringify(enabledRecords)).not.toContain(enabled.sessionId);
    expect(parseRecords(disabled.lines)).toEqual([]);
  });

  test("records request-failure closure and the SDK DELETE callback cause", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "1");
    vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
    const lines: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    let failPing = false;
    const httpApp = createMcpHttpApp({
      revisionStore: fixture.store,
      maxSessions: 4,
      sessionIdleTtlMs: 60_000,
      afterAdmission: async (_revision, request) => {
        if (failPing && request.body?.method === "ping") throw new Error("fixture request failure");
      }
    });
    const server = createServer(httpApp.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const failedTransport = new StreamableHTTPClientTransport(url);
    const failedClient = new Client({ name: "request-failure-close-test", version: "1" });
    const ordinaryTransport = new StreamableHTTPClientTransport(url);
    const ordinaryClient = new Client({ name: "post-dispatch-close-test", version: "1" });

    try {
      await failedClient.connect(failedTransport);
      failPing = true;
      const failedRequest = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": failedTransport.sessionId!,
          "mcp-protocol-version": "2025-11-25"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "failure", method: "ping" })
      });
      expect(failedRequest.status).toBe(500);
      await failedRequest.body?.cancel();

      failPing = false;
      await ordinaryClient.connect(ordinaryTransport);
      await ordinaryTransport.terminateSession();
    } finally {
      await failedTransport.terminateSession().catch(() => undefined);
      await ordinaryTransport.terminateSession().catch(() => undefined);
      await failedClient.close().catch(() => undefined);
      await ordinaryClient.close().catch(() => undefined);
      await httpApp.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      errorSpy.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }

    const diagnosticRecords = parseRecords(lines);
    expect(diagnosticRecords).toContainEqual(expect.objectContaining({
      event: "session_removed",
      cause: "request_failure_close"
    }));
    expect(diagnosticRecords).toContainEqual(expect.objectContaining({
      event: "transport_closed",
      cause: "request_failure_close"
    }));
    expect(diagnosticRecords).toContainEqual(expect.objectContaining({
      event: "session_removed",
      cause: "transport_close_callback"
    }));
    expect(diagnosticRecords).toContainEqual(expect.objectContaining({
      event: "transport_closed",
      cause: "transport_close_callback"
    }));
    expect(validateDiagnosticEvidence(`${diagnosticRecords.map((record) => JSON.stringify(record)).join("\n")}\n`))
      .toMatchObject({ valid: true });
  });

  test("records idle expiry and transport close failure", async () => {
    const fixture = await createHttpFixture();
    vi.stubEnv("GPT_REPO_MCP_SESSION_DIAGNOSTICS", "1");
    vi.stubEnv("GPT_REPO_LOG_FORMAT", "json");
    const lines: string[] = [];
    const expired = deferred<void>();
    const closeFailed = deferred<void>();
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      const line = args.map(String).join(" ");
      lines.push(line);
      const record = parseJson(line);
      if (record?.event === "session_expired") expired.resolve();
      if (record?.event === "transport_close_failed") closeFailed.resolve();
    });
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const scheduleInterval = globalThis.setInterval;
    let sweep: (() => void) | undefined;
    let sweepInterval: number | undefined;
    const interval = vi.spyOn(globalThis, "setInterval").mockImplementationOnce((callback, delay, ...args) => {
      sweep = () => { Reflect.apply(callback, undefined, args); };
      sweepInterval = delay;
      return scheduleInterval(() => undefined, delay);
    });
    const httpApp = createMcpHttpApp({
      revisionStore: fixture.store,
      maxSessions: 2,
      sessionIdleTtlMs: 250
    });
    interval.mockRestore();
    const server = createServer(httpApp.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
    const client = new Client({ name: "idle-expiry-diagnostics-test", version: "1" });

    try {
      await client.connect(transport);
      const closeSpy = vi.spyOn(StreamableHTTPServerTransport.prototype, "close")
        .mockRejectedValueOnce(new Error("fixture close failure"));
      try {
        expect(sweepInterval).toBe(250);
        if (!sweep) throw new Error("The session cleanup interval was not scheduled.");
        now += 249;
        sweep();
        expect(closeSpy).not.toHaveBeenCalled();
        now += 1;
        sweep();
        expect(closeSpy).toHaveBeenCalledTimes(1);
        await Promise.all([expired.promise, closeFailed.promise]);
      } finally {
        closeSpy.mockRestore();
      }
    } finally {
      await client.close().catch(() => undefined);
      try {
        await httpApp.dispose();
      } finally {
        clock.mockRestore();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      errorSpy.mockRestore();
      await rm(fixture.directory, { recursive: true, force: true });
    }

    const diagnosticRecords = parseRecords(lines);
    expect(diagnosticRecords).toContainEqual(expect.objectContaining({
      event: "session_expired",
      cause: "idle_expiration"
    }));
    expect(diagnosticRecords).toContainEqual(expect.objectContaining({
      event: "transport_close_failed",
      cause: "idle_expiration"
    }));
    expect(validateDiagnosticEvidence(`${diagnosticRecords.map((record) => JSON.stringify(record)).join("\n")}\n`))
      .toMatchObject({ valid: true });
  });
});

function createHarness() {
  const writes: string[] = [];
  const recorder = createSessionDiagnostics({ enabled: true, write: (line) => writes.push(line) })!;
  const diagnostics = {
    createTransport() {
      const transport = recorder.createTransport();
      const contexts = new Map<string, RequestTelemetryContext>();
      const contextFor = (message: unknown) => {
        const id = (message as { id?: string | number } | undefined)?.id;
        return id === undefined ? undefined : contexts.get(testRpcIdKey(id));
      };
      return {
        label: transport.label,
        admitRequest(body: unknown, requestId: string, generation: number) {
          const context = { request_id: requestId };
          for (const value of Array.isArray(body) ? body : [body]) {
            if (value !== null && typeof value === "object" && "id" in value) {
              const id = (value as { id?: unknown }).id;
              if (typeof id === "string" || typeof id === "number") contexts.set(testRpcIdKey(id), context);
            }
          }
          transport.admitRequest(body, context, generation);
          transport.observeDispatchedNotifications(body);
        },
        prepareResponse(message: unknown) {
          return transport.prepareResponse(message, contextFor(message));
        },
        responseSent(message: unknown) {
          transport.responseSent(message, contextFor(message));
        },
        recordLifecycle: transport.recordLifecycle.bind(transport)
      };
    },
    dispose: () => recorder.dispose(),
    reportFailure: () => recorder.reportFailure()
  };
  return { diagnostics, records: () => parseRecords(writes) };
}

function testRpcIdKey(value: string | number): string {
  return typeof value === "string" ? `s:${value}` : `n:${String(value)}`;
}

function parseRecords(writes: string[]): DiagnosticRecord[] {
  return writes.flatMap((line) => {
    const value = JSON.parse(line) as DiagnosticRecord;
    return value.schema_version === 1 ? [value] : [];
  });
}

function toolCall(id: string | number, value?: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: value === undefined
      ? { name: "repo_list_roots", arguments: {} }
      : { name: "controlled", arguments: { value } }
  };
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

type SdkDiagnosticFixtureOptions = Readonly<{
  onToolCall?: (value: string, signal: AbortSignal) => Promise<void> | void;
  write?: (line: string) => void;
}>;

async function createSdkDiagnosticFixture(options: SdkDiagnosticFixtureOptions = {}) {
  const lines: string[] = [];
  const waiters: Array<{
    predicate: (record: DiagnosticRecord) => boolean;
    resolve: (record: DiagnosticRecord) => void;
  }> = [];
  const diagnostics = createSessionDiagnostics({
    enabled: true,
    write(line) {
      options.write?.(line);
      lines.push(line);
      const record = parseJson(line);
      if (!record) return;
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(record)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(record);
      }
    }
  })!;
  const diagnosticTransport = diagnostics.createTransport();
  const mcpServer = new McpServer(
    { name: "session-diagnostics-sdk-fixture", version: "1" },
    { capabilities: { tools: {} } }
  );
  mcpServer.registerTool(
    "controlled",
    { inputSchema: { value: z.string() }, outputSchema: { value: z.string() } },
    async ({ value }, extra) => {
      await options.onToolCall?.(value, extra.signal);
      return {
        content: [{ type: "text", text: value }],
        structuredContent: { value }
      };
    }
  );
  mcpServer.registerTool(
    "bad_output",
    { inputSchema: { value: z.string() }, outputSchema: { value: z.string() } },
    async () => ({
      content: [{ type: "text", text: "invalid structured output" }],
      structuredContent: { value: 42 }
    } as never)
  );

  const transport = new DiagnosticStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
    onsessioninitialized: () => {
      diagnosticTransport.recordLifecycle("transport_registered", getRequestTelemetry()?.request_id);
    }
  }, diagnosticTransport, diagnostics);
  await mcpServer.connect(transport);

  const handleRequest = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.statusCode = 400;
      res.end();
      return;
    }

    const first = Array.isArray(body) ? body[0] : body;
    const method = first !== null && typeof first === "object" && "method" in first
      ? String((first as { method: unknown }).method)
      : undefined;
    const context: RequestTelemetryContext = {
      request_id: randomUUID(),
      http_method: "POST",
      route: "/mcp",
      mcp_session: typeof req.headers["mcp-session-id"] === "string" ? "present" : "missing",
      ...(method ? { mcp_method: method } : {})
    };
    diagnosticTransport.admitRequest(body, context, 7);
    diagnosticTransport.observeDispatchedNotifications(body);
    const modeHeader = req.headers["x-test-context-mode"];
    const mode = Array.isArray(modeHeader) ? modeHeader[0] : modeHeader;
    try {
      if (mode === "missing") {
        await transport.handleRequest(req, res, body);
      } else {
        const dispatchContext = mode === "mismatch" ? { ...context } : context;
        await withRequestTelemetry(dispatchContext, () => transport.handleRequest(req, res, body));
      }
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    }
  };
  const httpServer = createServer((req, res) => { void handleRequest(req, res); });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address() as AddressInfo;
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);

  async function post(body: unknown, requestOptions: { signal?: AbortSignal; contextMode?: "same" | "missing" | "mismatch" } = {}) {
    const first = Array.isArray(body) ? body[0] : body;
    const isInitialize = first !== null && typeof first === "object" &&
      (first as { method?: unknown }).method === "initialize";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    };
    if (!isInitialize && transport.sessionId) {
      headers["mcp-session-id"] = transport.sessionId;
      headers["mcp-protocol-version"] = "2025-11-25";
    }
    if (requestOptions.contextMode) headers["x-test-context-mode"] = requestOptions.contextMode;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(requestOptions.signal ? { signal: requestOptions.signal } : {})
    });
    const raw = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: raw.length > 0 ? JSON.parse(raw) as unknown : undefined
    };
  }

  return {
    post,
    async initialize() {
      const response = await post({
        jsonrpc: "2.0",
        id: "initialize",
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "session-diagnostics-sdk-client", version: "1" }
        }
      });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      return response;
    },
    records: () => parseRecords(lines),
    waitForRecord(predicate: (record: DiagnosticRecord) => boolean) {
      const existing = parseRecords(lines).find(predicate);
      if (existing) return Promise.resolve(existing);
      const waiter = deferred<DiagnosticRecord>();
      waiters.push({ predicate, resolve: waiter.resolve });
      return waiter.promise;
    },
    async dispose() {
      httpServer.closeAllConnections();
      await transport.close().catch(() => undefined);
      diagnostics.dispose();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
}

function resultMessage(body: unknown): { result?: unknown; error?: unknown; id?: string | number } | undefined {
  return responseMessages(body)[0];
}

function responseMessages(body: unknown): Array<{ result?: unknown; error?: unknown; id?: string | number }> {
  if (Array.isArray(body)) return body as Array<{ result?: unknown; error?: unknown; id?: string | number }>;
  return body !== null && typeof body === "object"
    ? [body as { result?: unknown; error?: unknown; id?: string | number }]
    : [];
}

function receiptFromJsonRpcResult(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || !("content" in value)) return undefined;
  return receiptFromResult(value as { content: Array<{ type: string; text?: string }> });
}

function structuredReceiptFromJsonRpcResult(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || !("structuredContent" in value)) return undefined;
  const content = (value as { structuredContent?: unknown }).structuredContent;
  if (content === null || typeof content !== "object" || Array.isArray(content)) return undefined;
  const receipt = (content as Record<string, unknown>).diagnostic_receipt;
  return typeof receipt === "string" ? receipt : undefined;
}

function structuredReceiptFromResult(result: { structuredContent?: unknown }): string | undefined {
  return structuredReceiptFromJsonRpcResult(result);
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
  const bytes = configurationBytes([root]);
  await writeFile(configPath, bytes);
  const initial = await prepareConfigurationCandidate(bytes, configPath);
  const store = new ConfigurationRevisionStore({ configPath, initial });
  return {
    directory,
    root,
    replacementRoot,
    configPath,
    store,
    async writeCandidate(candidateRoots: string | readonly string[]) {
      await writeFile(configPath, configurationBytes(typeof candidateRoots === "string" ? [candidateRoots] : candidateRoots));
    }
  };
}

function configurationBytes(roots: readonly string[]): Buffer {
  return Buffer.from(JSON.stringify({
    repos: roots.map((root) => ({
      repo_id: "fixture",
      display_name: "fixture",
      root,
      allow_non_git: true,
      writes: { enabled: false, allowed_globs: [] }
    })),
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
