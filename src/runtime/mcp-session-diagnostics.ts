import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const COLLECTION_DURATION_MS = 30 * 60 * 1000;
const MAX_RECORDS = 256;
const MAX_ACTIVE_ENTRIES = 255;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type SessionDiagnosticLifecycleEvent =
  | "transport_registered"
  | "protocol_initialized"
  | "delete_validated"
  | "session_removed"
  | "session_expired"
  | "transport_closed"
  | "transport_close_failed";

export type SessionDiagnosticLifecycleCause =
  | "transport_close_callback"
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
  /** Tracks every JSON-RPC request ID before the SDK handles the HTTP body. */
  admitRequest(body: unknown, requestId: string, generation: number): void;
  /** Adds a receipt only when the request still has an unambiguous transport mapping. */
  prepareResponse(message: unknown): unknown;
  /** Retires a batch after the SDK send path has completed all of its responses. */
  responseSent(message: unknown): void;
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

type DiagnosticRecord = Readonly<{
  schema_version: 1;
  event: SessionDiagnosticLifecycleEvent | "tool_receipt" | "correlation_ambiguous" | "collection_stopped";
  process_label: string;
  session_label?: string;
  request_id?: string;
  receipt_id?: string;
  generation?: number;
  call_index?: number;
  affected_scope?: "session";
  reason?: CollectionStopReason | "duplicate_request_id" | "unrepresentable_tool_result" | "duplicate_response";
  cause?: SessionDiagnosticLifecycleCause;
  elapsed_ms: number;
}>;

type RequestEntry = {
  readonly key: string;
  readonly requestId: string;
  readonly generation: number;
  readonly method: string;
  readonly batch: RequestBatch;
  readonly callIndex?: number;
  readonly reuseRequestIdForReceipt: boolean;
  receiptId?: string;
};

type RequestBatch = {
  readonly entries: RequestEntry[];
  readonly completedKeys: Set<string>;
};

type AdmittedRequest = Readonly<{
  id: RpcId;
  method: string;
}>;

/** Creates a bounded, opt-in recorder for one MCP server process. */
export function createSessionDiagnostics(
  options: SessionDiagnosticsOptions = {}
): SessionDiagnostics | undefined {
  if (!(options.enabled ?? process.env.GPT_REPO_MCP_SESSION_DIAGNOSTICS === "1")) {
    return undefined;
  }

  try {
    return new SessionDiagnosticsRecorder(options);
  } catch {
    return undefined;
  }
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

  constructor(options: SessionDiagnosticsOptions) {
    this.now = options.now ?? (() => performance.now());
    this.write = options.write ?? ((line) => console.error(line));
    const startedAt = this.now();
    this.deadline = startedAt + COLLECTION_DURATION_MS;
    this.timer = setTimeout(() => this.stop("deadline"), COLLECTION_DURATION_MS);
    this.timer.unref?.();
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

  isCollecting(): boolean {
    if (this.collecting && this.now() >= this.deadline) {
      this.stop("deadline");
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

  record(event: DiagnosticRecord["event"], values: Omit<DiagnosticRecord, "schema_version" | "event" | "process_label" | "elapsed_ms"> = {}): boolean {
    if (!this.isCollecting()) return false;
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
    this.activeEntryCount = 0;
    if (this.recordCount >= MAX_RECORDS) return;

    const terminal = this.buildRecord("collection_stopped", { reason });
    try {
      this.write(JSON.stringify(terminal));
      this.recordCount += 1;
    } catch {
      // A failed sink cannot reliably record its own failure.
    }
  }

  private buildRecord(
    event: DiagnosticRecord["event"],
    values: Omit<DiagnosticRecord, "schema_version" | "event" | "process_label" | "elapsed_ms">
  ): DiagnosticRecord {
    const elapsed = this.now();
    return {
      schema_version: 1,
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
      elapsed_ms: Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed)) : 0
    };
  }
}

class SessionDiagnosticTransportRecorder implements SessionDiagnosticTransport {
  readonly label: string;
  private readonly entries = new Map<string, RequestEntry>();
  private ambiguous = false;
  private closed = false;
  private initialized = false;

  constructor(
    private readonly recorder: SessionDiagnosticsRecorder,
    label: string
  ) {
    this.label = label;
  }

  admitRequest(body: unknown, requestId: string, generation: number): void {
    if (!this.recorder.isCollecting() || this.ambiguous) return;
    if (!isUuid(requestId) || !isNonNegativeInteger(generation)) {
      this.recorder.stop("internal_failure");
      return;
    }

    const requests = getAdmittedRequests(body);
    if (requests.length === 0) return;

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
        requestId,
        generation,
        method: request.method,
        batch,
        ...(request.method === "tools/call" ? { callIndex } : {}),
        reuseRequestIdForReceipt: request.method === "tools/call" && toolCallCount === 1
      };
      batch.entries.push(entry);
      this.entries.set(entry.key, entry);
    }
  }

  prepareResponse(message: unknown): unknown {
    if (!this.recorder.isCollecting() || this.ambiguous) return message;
    try {
      const response = getResponse(message);
      if (!response) return message;
      const entry = this.entries.get(rpcIdKey(response.id));
      if (!entry || entry.method !== "tools/call" || !response.hasResult || !response.result) return message;

      if (entry.receiptId) {
        this.invalidate(entry.requestId, "duplicate_response");
        return message;
      }
      if (!Array.isArray(response.result.content)) {
        this.invalidate(entry.requestId, "unrepresentable_tool_result");
        return message;
      }

      const receiptId = entry.reuseRequestIdForReceipt ? entry.requestId : randomUUID();
      const accepted = this.recorder.record("tool_receipt", {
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

  responseSent(message: unknown): void {
    if (!this.recorder.isCollecting()) {
      this.clearEntries();
      return;
    }
    if (this.ambiguous) return;

    const response = getResponse(message);
    if (!response) return;
    const key = rpcIdKey(response.id);
    const entry = this.entries.get(key);
    if (!entry) return;

    if (!this.initialized && entry.method === "initialize" && isInitializeResult(response.result)) {
      this.initialized = true;
      this.recorder.record("protocol_initialized", {
        session_label: this.label,
        request_id: entry.requestId,
        generation: entry.generation
      });
    }

    entry.batch.completedKeys.add(key);
    if (entry.batch.completedKeys.size !== entry.batch.entries.length) return;

    let released = 0;
    for (const completed of entry.batch.entries) {
      if (this.entries.get(completed.key) === completed) {
        this.entries.delete(completed.key);
        released += 1;
      }
    }
    this.recorder.releaseEntries(released);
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
    if (event === "transport_closed") this.clearEntries();
  }

  private invalidate(requestId: string, reason: "duplicate_request_id" | "unrepresentable_tool_result" | "duplicate_response"): void {
    if (this.ambiguous) return;
    this.ambiguous = true;
    const activeCount = this.entries.size;
    const recorded = this.recorder.record("correlation_ambiguous", {
      session_label: this.label,
      request_id: requestId,
      affected_scope: "session",
      reason
    });
    this.entries.clear();
    this.recorder.releaseEntries(activeCount);
    if (!recorded) return;
  }

  private clearEntries(): void {
    const count = this.entries.size;
    this.entries.clear();
    this.recorder.releaseEntries(count);
  }
}

function getAdmittedRequests(body: unknown): AdmittedRequest[] {
  const messages = Array.isArray(body) ? body : [body];
  const requests: AdmittedRequest[] = [];
  for (const value of messages) {
    if (!isObject(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") continue;
    if (!Object.hasOwn(value, "id") || !isRpcId(value.id)) continue;
    requests.push({ id: value.id, method: value.method });
  }
  return requests;
}

function getResponse(message: unknown): { message: Record<string, unknown>; id: RpcId; hasResult: boolean; result?: Record<string, unknown> } | undefined {
  if (!isObject(message) || !isRpcId(message.id)) return undefined;
  if (!Object.hasOwn(message, "result") && !Object.hasOwn(message, "error")) return undefined;
  const hasResult = Object.hasOwn(message, "result") && isObject(message.result);
  return {
    message,
    id: message.id,
    hasResult,
    ...(hasResult ? { result: message.result as Record<string, unknown> } : {})
  };
}

function isInitializeResult(result: Record<string, unknown> | undefined): boolean {
  return Boolean(result && typeof result.protocolVersion === "string");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  return value === "deadline" || value === "record_limit" || value === "active_entry_limit" ||
    value === "sink_failure" || value === "internal_failure" || value === "disabled" ||
    value === "duplicate_request_id" || value === "unrepresentable_tool_result" || value === "duplicate_response";
}

function isLifecycleCause(value: unknown): value is SessionDiagnosticLifecycleCause {
  return value === "transport_close_callback" || value === "post_dispatch_close" ||
    value === "idle_expiration" || value === "shutdown";
}
