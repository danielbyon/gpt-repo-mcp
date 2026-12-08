import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { RequestTelemetryContext } from "./telemetry.js";

const COLLECTION_DURATION_MS = 30 * 60 * 1000;
const MAX_RECORDS = 256;
const MAX_ACTIVE_ENTRIES = 255;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STRUCTURED_RECEIPT_TOOLS = new Set(["repo_list_roots", "repo_fetch_file"]);

export type SessionDiagnosticLifecycleEvent =
  | "process_started"
  | "session_admitted"
  | "registered_transport_selected"
  | "transport_registered"
  | "protocol_initialized"
  | "initialization_rejected"
  | "delete_validated"
  | "session_removed"
  | "session_expired"
  | "transport_closed"
  | "transport_close_failed";

export type SessionDiagnosticLifecycleCause =
  | "transport_close_callback"
  | "request_failure_close"
  | "post_dispatch_close"
  | "idle_expiration"
  | "shutdown";

type CollectionStopReason =
  | "deadline"
  | "record_limit"
  | "active_entry_limit"
  | "sink_failure"
  | "internal_failure"
  | "disabled";

export type SessionDiagnosticsOptions = Readonly<{
  enabled?: boolean;
  now?: () => number;
  write?: (line: string) => void;
}>;

export type SessionDiagnosticTransport = Readonly<{
  label: string;
  /** Reserves a whole batch before SDK routing can replace an active request's stream. */
  admitRequest(body: unknown, context: RequestTelemetryContext, generation: number): void;
  /** Applies cancellation notifications only when the SDK dispatches this POST. */
  observeDispatchedNotifications(body: unknown): void;
  /** Releases the rejected HTTP request's own reservation after confirmed pre-dispatch rejection. */
  discardUndispatchedRequest(context: RequestTelemetryContext): void;
  /** Adds a receipt only when the request still has an unambiguous transport mapping. */
  prepareResponse(message: unknown, context?: RequestTelemetryContext): unknown;
  /** Retires a batch after the SDK send path has completed all of its responses. */
  responseSent(message: unknown, context?: RequestTelemetryContext): void;
  /** Records a fixed lifecycle event without including a raw session ID. */
  recordLifecycle(
    event: SessionDiagnosticLifecycleEvent,
    requestId?: string,
    generation?: number,
    cause?: SessionDiagnosticLifecycleCause
  ): void;
}>;

export type SessionDiagnostics = Readonly<{
  createTransport(): SessionDiagnosticTransport;
  dispose(): void;
  reportFailure(): void;
}>;

type RpcId = string | number;

type CorrelationReason = "duplicate_request_id" | "unrepresentable_tool_result" | "duplicate_response" |
  "request_context_mismatch" | "cancelled_after_receipt";

type DiagnosticRecord = Readonly<{
  schema_version: 1;
  sequence: number;
  event: SessionDiagnosticLifecycleEvent | "tool_receipt_prepared" | "tool_receipt" | "cancellation_observed" | "correlation_ambiguous" | "collection_stopped";
  process_label: string;
  session_label?: string;
  request_id?: string;
  receipt_id?: string;
  generation?: number;
  call_index?: number;
  affected_scope?: "session";
  reason?: CollectionStopReason | CorrelationReason;
  cause?: SessionDiagnosticLifecycleCause;
  elapsed_ms: number;
  record_count?: number;
}>;

export type DiagnosticEvidenceValidation = Readonly<
  | { valid: true; record_count: number; invalidated_session_labels: readonly string[] }
  | { valid: false; reason: string }
>;

type RequestEntry = {
  readonly key: string;
  readonly context: RequestTelemetryContext;
  readonly requestId: string;
  readonly generation: number;
  readonly method: string;
  readonly includeStructuredReceipt: boolean;
  readonly batch: RequestBatch;
  readonly callIndex?: number;
  readonly reuseRequestIdForReceipt: boolean;
  receiptId?: string;
  receiptCommitted?: boolean;
  cancelled?: boolean;
};

type RequestBatch = {
  readonly entries: RequestEntry[];
  readonly completedKeys: Set<string>;
};

type AdmittedRequest = Readonly<{
  id: RpcId;
  method: string;
  includeStructuredReceipt: boolean;
}>;

/** Creates a bounded, opt-in recorder for one MCP server process. */
export function createSessionDiagnostics(
  options: SessionDiagnosticsOptions = {}
): SessionDiagnostics | undefined {
  if (options.enabled === undefined) {
    const setting = process.env.GPT_REPO_MCP_SESSION_DIAGNOSTICS;
    if (setting === undefined || setting === "0") return undefined;
    if (setting !== "1") {
      throw new Error("GPT_REPO_MCP_SESSION_DIAGNOSTICS must be unset, 0, or 1.");
    }
  } else if (!options.enabled) return undefined;

  try {
    return new SessionDiagnosticsRecorder(options);
  } catch {
    return undefined;
  }
}

/** Checks capture integrity and reports every session whose receipts must be excluded. */
export function validateDiagnosticEvidence(raw: string): DiagnosticEvidenceValidation {
  if (!raw.endsWith("\n")) return { valid: false, reason: "unterminated_record" };
  const lines = raw.slice(0, -1).split("\n");
  if (lines.length === 0 || lines.some((line) => line.length === 0)) {
    return { valid: false, reason: "empty_record" };
  }
  if (lines.length > MAX_RECORDS) return { valid: false, reason: "record_limit_exceeded" };

  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { valid: false, reason: "malformed_record" };
    }
    if (!isObject(value)) return { valid: false, reason: "invalid_record" };
    records.push(value);
  }

  const allowedKeys = new Set([
    "schema_version", "sequence", "event", "process_label", "session_label", "request_id",
    "receipt_id", "generation", "call_index", "affected_scope", "reason", "cause",
    "elapsed_ms", "record_count"
  ]);
  const knownEvents = new Set([
    "process_started", "session_admitted", "registered_transport_selected", "transport_registered", "protocol_initialized",
    "initialization_rejected", "delete_validated", "session_removed",
    "session_expired", "transport_closed", "transport_close_failed", "tool_receipt_prepared", "tool_receipt",
    "cancellation_observed", "correlation_ambiguous", "collection_stopped"
  ]);
  let processLabel: string | undefined;
  let lastElapsed = -1;
  const receiptIds = new Set<string>();
  const invalidatedSessionLabels = new Set<string>();
  const preparedReceipts = new Map<string, string>();
  let terminalCount = 0;
  for (const [index, record] of records.entries()) {
    if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
      return { valid: false, reason: "unknown_field" };
    }
    if (record.schema_version !== 1 || record.sequence !== index + 1 ||
      typeof record.event !== "string" || !knownEvents.has(record.event) ||
      !isUuid(record.process_label) || !isNonNegativeInteger(record.elapsed_ms)) {
      return { valid: false, reason: "invalid_record" };
    }
    if ((index === 0 && record.event !== "process_started") ||
      (index > 0 && record.event === "process_started")) {
      return { valid: false, reason: "invalid_process_start" };
    }
    if (!hasExpectedEventFields(record)) return { valid: false, reason: "invalid_event_fields" };
    if (processLabel === undefined) processLabel = record.process_label;
    else if (processLabel !== record.process_label) return { valid: false, reason: "process_label_mismatch" };
    if ((record.elapsed_ms as number) < lastElapsed) return { valid: false, reason: "elapsed_time_regressed" };
    lastElapsed = record.elapsed_ms as number;

    if (record.event === "collection_stopped") {
      terminalCount += 1;
      if (index !== records.length - 1) return { valid: false, reason: "terminal_not_last" };
      if (record.record_count !== records.length) {
        return { valid: false, reason: "record_count_mismatch" };
      }
      if (!isCompleteCollectionStopReason(record.reason)) {
        return { valid: false, reason: "collection_incomplete" };
      }
    } else if (Object.hasOwn(record, "record_count")) {
      return { valid: false, reason: "invalid_record" };
    }

    if (record.event === "tool_receipt_prepared" || record.event === "tool_receipt") {
      if (!isUuid(record.session_label) || !isUuid(record.request_id) || !isUuid(record.receipt_id) ||
        !isNonNegativeInteger(record.generation) || !isPositiveInteger(record.call_index)) {
        return { valid: false, reason: "invalid_receipt" };
      }
      if (record.event === "tool_receipt_prepared") {
        if (preparedReceipts.has(record.receipt_id)) return { valid: false, reason: "duplicate_receipt" };
        preparedReceipts.set(record.receipt_id, JSON.stringify([
          record.session_label, record.request_id, record.generation, record.call_index
        ]));
      } else {
        if (receiptIds.has(record.receipt_id)) return { valid: false, reason: "duplicate_receipt" };
        const prepared = preparedReceipts.get(record.receipt_id);
        const sent = JSON.stringify([record.session_label, record.request_id, record.generation, record.call_index]);
        if (prepared !== sent) return { valid: false, reason: "unmatched_receipt" };
        preparedReceipts.delete(record.receipt_id);
        receiptIds.add(record.receipt_id);
      }
    }
    if (record.event === "correlation_ambiguous") {
      if (record.affected_scope !== "session" || !isUuid(record.session_label) ||
        !isUuid(record.request_id) || !isCorrelationReason(record.reason)) {
        return { valid: false, reason: "invalid_invalidation" };
      }
      invalidatedSessionLabels.add(record.session_label);
    }
    if (record.event !== "process_started" && record.event !== "collection_stopped" && record.event !== "tool_receipt" &&
      record.event !== "correlation_ambiguous" && !isUuid(record.session_label)) {
      return { valid: false, reason: "invalid_lifecycle_record" };
    }
  }

  if (terminalCount !== 1) return { valid: false, reason: "missing_or_duplicate_terminal" };
  if (preparedReceipts.size > 0) return { valid: false, reason: "receipt_not_sent" };
  return { valid: true, record_count: records.length, invalidated_session_labels: [...invalidatedSessionLabels] };
}

class SessionDiagnosticsRecorder implements SessionDiagnostics {
  private readonly processLabel = randomUUID();
  private readonly now: () => number;
  private readonly write: (line: string) => void;
  private readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private recordCount = 0;
  private activeEntryCount = 0;
  private collecting = true;
  private readonly transports = new Set<SessionDiagnosticTransportRecorder>();

  constructor(options: SessionDiagnosticsOptions) {
    this.now = options.now ?? (() => performance.now());
    this.write = options.write ?? ((line) => console.error(line));
    const startedAt = this.now();
    this.deadline = startedAt + COLLECTION_DURATION_MS;
    this.timer = setTimeout(() => this.stop("deadline"), COLLECTION_DURATION_MS);
    this.timer.unref?.();
    this.record("process_started");
  }

  createTransport(): SessionDiagnosticTransport {
    return new SessionDiagnosticTransportRecorder(this, randomUUID());
  }

  dispose(): void {
    this.stop("disabled");
  }

  reportFailure(): void {
    this.stop("internal_failure");
  }

  isCollecting(deadlineReason: "deadline" | "internal_failure" = "deadline"): boolean {
    if (this.collecting && this.now() >= this.deadline) {
      this.stop(deadlineReason);
    }
    return this.collecting;
  }

  reserveEntries(count: number): boolean {
    if (!this.isCollecting()) return false;
    if (this.activeEntryCount + count > MAX_ACTIVE_ENTRIES) {
      this.stop("active_entry_limit");
      return false;
    }
    this.activeEntryCount += count;
    return true;
  }

  releaseEntries(count: number): void {
    this.activeEntryCount = Math.max(0, this.activeEntryCount - count);
  }

  retainTransport(transport: SessionDiagnosticTransportRecorder): void {
    if (this.collecting) this.transports.add(transport);
  }

  releaseTransport(transport: SessionDiagnosticTransportRecorder): void {
    this.transports.delete(transport);
  }

  record(event: DiagnosticRecord["event"], values: Omit<DiagnosticRecord, "schema_version" | "sequence" | "event" | "process_label" | "elapsed_ms"> = {}): boolean {
    // A deadline that prevents a known invalidation from being recorded leaves an incomplete capture.
    if (!this.isCollecting(event === "correlation_ambiguous" ? "internal_failure" : "deadline")) return false;
    if (this.recordCount >= MAX_RECORDS - 1) {
      this.stop("record_limit");
      return false;
    }

    const record = this.buildRecord(event, values);
    try {
      this.write(JSON.stringify(record));
      this.recordCount += 1;
      return true;
    } catch {
      this.stop("sink_failure");
      return false;
    }
  }

  stop(reason: CollectionStopReason): void {
    if (!this.collecting) return;
    this.collecting = false;
    clearTimeout(this.timer);
    for (const transport of this.transports) transport.clearCorrelationState();
    this.transports.clear();
    this.activeEntryCount = 0;
    if (this.recordCount >= MAX_RECORDS) return;

    const terminal = this.buildRecord("collection_stopped", { reason, record_count: this.recordCount + 1 });
    try {
      this.write(JSON.stringify(terminal));
      this.recordCount += 1;
    } catch {
      // A failed sink cannot reliably record its own failure.
    }
  }

  private buildRecord(
    event: DiagnosticRecord["event"],
    values: Omit<DiagnosticRecord, "schema_version" | "sequence" | "event" | "process_label" | "elapsed_ms">
  ): DiagnosticRecord {
    const elapsed = this.now();
    return {
      schema_version: 1,
      sequence: this.recordCount + 1,
      event,
      process_label: this.processLabel,
      ...(values.session_label ? { session_label: values.session_label } : {}),
      ...(isUuid(values.request_id) ? { request_id: values.request_id } : {}),
      ...(isUuid(values.receipt_id) ? { receipt_id: values.receipt_id } : {}),
      ...(isNonNegativeInteger(values.generation) ? { generation: values.generation } : {}),
      ...(isPositiveInteger(values.call_index) ? { call_index: values.call_index } : {}),
      ...(values.affected_scope === "session" ? { affected_scope: values.affected_scope } : {}),
      ...(isRecordReason(values.reason) ? { reason: values.reason } : {}),
      ...(isLifecycleCause(values.cause) ? { cause: values.cause } : {}),
      ...(isNonNegativeInteger(values.record_count) ? { record_count: values.record_count } : {}),
      elapsed_ms: Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed)) : 0
    };
  }
}

class SessionDiagnosticTransportRecorder implements SessionDiagnosticTransport {
  readonly label: string;
  private readonly entries = new Map<string, RequestEntry>();
  private ambiguous = false;
  private closed = false;
  private sessionAdmissionRecorded = false;
  private initializationOutcomeRecorded = false;

  constructor(
    private readonly recorder: SessionDiagnosticsRecorder,
    label: string
  ) {
    this.label = label;
  }

  admitRequest(body: unknown, context: RequestTelemetryContext, generation: number): void {
    if (!this.recorder.isCollecting() || this.ambiguous) return;
    const requestId = context.request_id;
    if (!isUuid(requestId) || !isNonNegativeInteger(generation)) {
      this.recorder.stop("internal_failure");
      return;
    }

    const messages = Array.isArray(body) ? body : [body];
    const requests = getAdmittedRequests(messages);
    if (requests.length > 0) this.indexRequests(requests, context, generation);
  }

  observeDispatchedNotifications(body: unknown): void {
    if (!this.recorder.isCollecting() || this.ambiguous) return;
    const messages = Array.isArray(body) ? body : [body];
    for (const message of messages) {
      if (isObject(message) && message.method === "notifications/cancelled" && message.jsonrpc === "2.0" &&
        !Object.hasOwn(message, "id") && isObject(message.params) && isRpcId(message.params.requestId)) {
        this.observeCancellation(message.params.requestId);
      }
    }
  }

  discardUndispatchedRequest(context: RequestTelemetryContext): void {
    for (const entry of this.entries.values()) {
      if (entry.context === context) {
        this.releaseBatch(entry.batch);
        return;
      }
    }
  }

  private indexRequests(requests: readonly AdmittedRequest[], context: RequestTelemetryContext, generation: number): void {
    const requestId = context.request_id;

    const seen = new Set<string>();
    const collision = requests.some(({ id }) => {
      const key = rpcIdKey(id);
      if (seen.has(key) || this.entries.has(key)) return true;
      seen.add(key);
      return false;
    });
    if (collision) {
      this.invalidate(requestId, "duplicate_request_id");
      return;
    }

    if (!this.recorder.reserveEntries(requests.length)) return;
    const toolCallCount = requests.filter(({ method }) => method === "tools/call").length;
    const batch: RequestBatch = { entries: [], completedKeys: new Set() };
    let callIndex = 0;
    for (const request of requests) {
      if (request.method === "tools/call") callIndex += 1;
      const entry: RequestEntry = {
        key: rpcIdKey(request.id),
        context,
        requestId,
        generation,
        method: request.method,
        includeStructuredReceipt: request.includeStructuredReceipt,
        batch,
        ...(request.method === "tools/call" ? { callIndex } : {}),
        reuseRequestIdForReceipt: request.method === "tools/call" && toolCallCount === 1
      };
      batch.entries.push(entry);
      this.entries.set(entry.key, entry);
    }
    this.recorder.retainTransport(this);
    if (!this.sessionAdmissionRecorded && requests.some(({ method }) => method === "initialize")) {
      this.sessionAdmissionRecorded = true;
      this.recorder.record("session_admitted", {
        session_label: this.label,
        request_id: requestId,
        generation
      });
    }
  }

  private observeCancellation(id: RpcId): void {
    const entry = this.entries.get(rpcIdKey(id));
    if (!entry || entry.cancelled || this.ambiguous) return;
    entry.cancelled = true;
    if (entry.receiptId) {
      this.invalidate(entry.requestId, "cancelled_after_receipt");
      return;
    }
    this.recorder.record("cancellation_observed", {
      session_label: this.label,
      request_id: entry.requestId,
      generation: entry.generation,
      call_index: entry.callIndex
    });
  }

  prepareResponse(message: unknown, context?: RequestTelemetryContext): unknown {
    if (!this.recorder.isCollecting() || this.ambiguous) return message;
    try {
      const response = getResponse(message);
      if (!response) return message;
      const entry = this.entries.get(rpcIdKey(response.id));
      if (!entry) return message;
      if (entry.context !== context) {
        this.invalidate(entry.requestId, "request_context_mismatch");
        return message;
      }
      if (entry.cancelled || entry.method !== "tools/call" || !response.hasResult || !response.result) return message;

      if (entry.receiptId) {
        this.invalidate(entry.requestId, "duplicate_response");
        return message;
      }
      if (!Array.isArray(response.result.content)) {
        this.invalidate(entry.requestId, "unrepresentable_tool_result");
        return message;
      }

      const receiptId = entry.reuseRequestIdForReceipt ? entry.requestId : randomUUID();
      const accepted = this.recorder.record("tool_receipt_prepared", {
        session_label: this.label,
        request_id: entry.requestId,
        receipt_id: receiptId,
        generation: entry.generation,
        call_index: entry.callIndex
      });
      if (!accepted) return message;

      entry.receiptId = receiptId;
      return {
        ...response.message,
        result: {
          ...response.result,
          ...(entry.includeStructuredReceipt && isObject(response.result.structuredContent)
            ? {
                structuredContent: {
                  ...response.result.structuredContent,
                  diagnostic_receipt: receiptId
                }
              }
            : {}),
          content: [
            ...response.result.content,
            { type: "text", text: `MCP session diagnostic receipt: ${receiptId}` }
          ]
        }
      };
    } catch {
      this.recorder.stop("internal_failure");
      return message;
    }
  }

  responseSent(message: unknown, context?: RequestTelemetryContext): void {
    if (!this.recorder.isCollecting()) {
      this.clearEntries();
      return;
    }
    const response = getResponse(message);
    if (!response) return;
    const key = rpcIdKey(response.id);
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.context !== context) {
      this.invalidate(entry.requestId, "request_context_mismatch");
      return;
    }

    if (!this.initializationOutcomeRecorded && entry.method === "initialize") {
      this.initializationOutcomeRecorded = true;
      if (!response.hasError && isInitializeResult(response.result)) {
        this.recorder.record("protocol_initialized", {
          session_label: this.label,
          request_id: entry.requestId,
          generation: entry.generation
        });
      } else {
        this.recorder.record("initialization_rejected", {
          session_label: this.label,
          request_id: entry.requestId,
          generation: entry.generation
        });
      }
    }

    if (entry.receiptId && !entry.receiptCommitted) {
      const accepted = this.recorder.record("tool_receipt", {
        session_label: this.label,
        request_id: entry.requestId,
        receipt_id: entry.receiptId,
        generation: entry.generation,
        call_index: entry.callIndex
      });
      if (!accepted) return;
      entry.receiptCommitted = true;
    }

    entry.batch.completedKeys.add(key);
    if (entry.batch.completedKeys.size !== entry.batch.entries.length) return;
    this.releaseBatch(entry.batch);
  }

  private releaseBatch(batch: RequestBatch): void {
    let released = 0;
    for (const completed of batch.entries) {
      if (this.entries.get(completed.key) === completed) {
        this.entries.delete(completed.key);
        released += 1;
      }
    }
    this.recorder.releaseEntries(released);
    if (this.entries.size === 0) this.recorder.releaseTransport(this);
  }

  recordLifecycle(
    event: SessionDiagnosticLifecycleEvent,
    requestId?: string,
    generation?: number,
    cause?: SessionDiagnosticLifecycleCause
  ): void {
    if (event === "transport_closed") {
      if (this.closed) return;
      this.closed = true;
    }
    this.recorder.record(event, {
      session_label: this.label,
      ...(requestId ? { request_id: requestId } : {}),
      ...(generation !== undefined ? { generation } : {}),
      ...(cause ? { cause } : {})
    });
    if (event === "session_removed" || event === "session_expired" || event === "transport_closed") {
      this.clearEntries();
    }
  }

  private invalidate(requestId: string, reason: CorrelationReason): void {
    if (this.ambiguous) return;
    this.ambiguous = true;
    this.recorder.record("correlation_ambiguous", {
      session_label: this.label,
      request_id: requestId,
      affected_scope: "session",
      reason
    });
    // A late cancellation can race with an SDK send already carrying a receipt.
    // Keep its original mapping until send completion so the capture can account for it.
    if (reason !== "cancelled_after_receipt") this.clearEntries();
  }

  private clearEntries(): void {
    const count = this.entries.size;
    this.entries.clear();
    this.recorder.releaseEntries(count);
    this.recorder.releaseTransport(this);
  }

  clearCorrelationState(): void {
    this.clearEntries();
  }
}

function getAdmittedRequests(messages: readonly unknown[]): AdmittedRequest[] {
  const requests: AdmittedRequest[] = [];
  for (const value of messages) {
    if (!isObject(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") continue;
    if (!Object.hasOwn(value, "id") || !isRpcId(value.id)) continue;
    const toolName = value.method === "tools/call" && isObject(value.params) && typeof value.params.name === "string"
      ? value.params.name
      : undefined;
    requests.push({
      id: value.id,
      method: value.method,
      includeStructuredReceipt: STRUCTURED_RECEIPT_TOOLS.has(toolName ?? "")
    });
  }
  return requests;
}

function getResponse(message: unknown): { message: Record<string, unknown>; id: RpcId; hasResult: boolean; hasError: boolean; result?: Record<string, unknown> } | undefined {
  if (!isObject(message) || !isRpcId(message.id)) return undefined;
  if (!Object.hasOwn(message, "result") && !Object.hasOwn(message, "error")) return undefined;
  const hasResult = Object.hasOwn(message, "result") && isObject(message.result);
  return {
    message,
    id: message.id,
    hasResult,
    hasError: Object.hasOwn(message, "error"),
    ...(hasResult ? { result: message.result as Record<string, unknown> } : {})
  };
}

function isInitializeResult(result: Record<string, unknown> | undefined): boolean {
  return Boolean(result && typeof result.protocolVersion === "string");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExpectedEventFields(record: Record<string, unknown>): boolean {
  const common = ["schema_version", "sequence", "event", "process_label", "elapsed_ms"];
  let required: string[];
  let optional: string[] = [];
  switch (record.event) {
    case "process_started":
      required = [];
      break;
    case "session_admitted":
    case "protocol_initialized":
    case "initialization_rejected":
      required = ["session_label", "request_id", "generation"];
      break;
    case "registered_transport_selected":
      required = ["session_label", "request_id"];
      break;
    case "cancellation_observed":
      required = ["session_label", "request_id", "generation"];
      optional = ["call_index"];
      break;
    case "transport_registered":
    case "delete_validated":
      required = ["session_label"];
      optional = ["request_id"];
      break;
    case "session_removed":
    case "session_expired":
    case "transport_closed":
    case "transport_close_failed":
      required = ["session_label", "cause"];
      optional = ["request_id"];
      break;
    case "tool_receipt_prepared":
    case "tool_receipt":
      required = ["session_label", "request_id", "receipt_id", "generation", "call_index"];
      break;
    case "correlation_ambiguous":
      required = ["session_label", "request_id", "affected_scope", "reason"];
      break;
    case "collection_stopped":
      required = ["reason", "record_count"];
      break;
    default:
      return false;
  }

  const allowed = new Set([...common, ...required, ...optional]);
  if (Object.keys(record).some((key) => !allowed.has(key)) ||
    required.some((key) => !Object.hasOwn(record, key))) return false;
  if (Object.hasOwn(record, "session_label") && !isUuid(record.session_label)) return false;
  if (Object.hasOwn(record, "request_id") && !isUuid(record.request_id)) return false;
  if (Object.hasOwn(record, "generation") && !isNonNegativeInteger(record.generation)) return false;
  if (Object.hasOwn(record, "call_index") && !isPositiveInteger(record.call_index)) return false;
  if (Object.hasOwn(record, "receipt_id") && !isUuid(record.receipt_id)) return false;
  if (Object.hasOwn(record, "cause") && !isLifecycleCause(record.cause)) return false;
  if (record.event === "collection_stopped" && !isCollectionStopReason(record.reason)) return false;
  if (record.event === "correlation_ambiguous" &&
    (record.affected_scope !== "session" || !isCorrelationReason(record.reason))) return false;
  return true;
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === "string" || typeof value === "number" && Number.isFinite(value);
}

function rpcIdKey(value: RpcId): string {
  return typeof value === "string" ? `s:${value}` : `n:${String(value)}`;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function isRecordReason(value: unknown): value is DiagnosticRecord["reason"] {
  return isCollectionStopReason(value) || isCorrelationReason(value);
}

function isCollectionStopReason(value: unknown): boolean {
  return value === "deadline" || value === "record_limit" || value === "active_entry_limit" ||
    value === "sink_failure" || value === "internal_failure" || value === "disabled";
}

function isCompleteCollectionStopReason(value: unknown): boolean {
  return value === "deadline" || value === "disabled";
}

function isCorrelationReason(value: unknown): boolean {
  return value === "duplicate_request_id" || value === "unrepresentable_tool_result" ||
    value === "duplicate_response" || value === "request_context_mismatch" || value === "cancelled_after_receipt";
}

function isLifecycleCause(value: unknown): value is SessionDiagnosticLifecycleCause {
  return value === "transport_close_callback" || value === "request_failure_close" || value === "post_dispatch_close" ||
    value === "idle_expiration" || value === "shutdown";
}
