import { randomUUID } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type {
  ConfigurationRevisionState,
  ConfigurationRevisionStore,
  EffectiveHotRevision
} from "../services/configuration-revision-store.js";
import { createMcpServer } from "../register.js";
import { requireAdmittedRuntimeContext, runWithAdmittedRuntimeContext } from "./admitted-runtime-context.js";
import { attachMcpRequestCancellation } from "./mcp-request-cancellation.js";
import { buildMcpRoutePatterns, isAuthorizedMcpPath, sanitizeMcpRouteForAudit } from "./mcp-routes.js";
import { isAllowedBrowserOrigin } from "./network-boundary.js";
import {
  TransportSessionStore,
  type SessionReservation,
  type TransportSessionLifecycleEvent
} from "./transport-session-store.js";
import {
  createSessionDiagnostics,
  type SessionDiagnosticLifecycleCause,
  type SessionDiagnosticTransport,
  type SessionDiagnostics
} from "./mcp-session-diagnostics.js";
import {
  createRequestId,
  getRequestTelemetry,
  requestAudit,
  withRequestTelemetry,
  type McpRequestErrorCategory,
  type RequestTelemetryContext
} from "./telemetry.js";

export type McpHttpAppOptions = Readonly<{
  revisionStore: ConfigurationRevisionStore;
  publicPathToken?: string;
  maxSessions: number;
  sessionIdleTtlMs: number;
  /** Observes or pauses a request after its revision is fixed and before SDK dispatch. */
  afterAdmission?: (revision: EffectiveHotRevision, request: Request) => Promise<void>;
}>;

export type McpHttpApp = Readonly<{
  app: Express;
  dispose: () => Promise<void>;
  /** Reloads the selected configuration file into this server process. */
  reloadConfiguration: () => Promise<ConfigurationRevisionState>;
}>;

type McpHttpRequestContext = RequestTelemetryContext & { observeFirstDispatch?: () => void };

export class DiagnosticStreamableHTTPServerTransport extends StreamableHTTPServerTransport {
  constructor(
    options: ConstructorParameters<typeof StreamableHTTPServerTransport>[0],
    private readonly diagnosticTransport: SessionDiagnosticTransport,
    private readonly sessionDiagnostics: SessionDiagnostics
  ) {
    super(options);
  }

  override async send(
    message: Parameters<StreamableHTTPServerTransport["send"]>[0],
    sendOptions?: Parameters<StreamableHTTPServerTransport["send"]>[1]
  ): Promise<void> {
    const context = getRequestTelemetry();
    let preparedMessage = message;
    try {
      preparedMessage = this.diagnosticTransport.prepareResponse(message, context) as typeof message;
    } catch {
      this.sessionDiagnostics.reportFailure();
    }

    const result = await super.send(preparedMessage, sendOptions);
    try {
      this.diagnosticTransport.responseSent(message, context);
    } catch {
      this.sessionDiagnostics.reportFailure();
    }
    return result;
  }
}

/** Builds the HTTP routes that serve MCP sessions from the active revision store. */
export function createMcpHttpApp(options: McpHttpAppOptions): McpHttpApp {
  const app = express();
  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const requestHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isAllowedBrowserOrigin(origin, requestHost)) {
      res.status(403).send("Forbidden origin");
      return;
    }
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  const sessionDiagnostics = createSessionDiagnostics();
  const transportDiagnostics = new WeakMap<StreamableHTTPServerTransport, SessionDiagnosticTransport>();
  const pendingTransportCloseCauses = new WeakMap<StreamableHTTPServerTransport, SessionDiagnosticLifecycleCause>();
  const transports = new TransportSessionStore<StreamableHTTPServerTransport>({
    maxSessions: options.maxSessions,
    idleTtlMs: options.sessionIdleTtlMs,
    ...(sessionDiagnostics ? {
      onLifecycle: (event: TransportSessionLifecycleEvent<StreamableHTTPServerTransport>) => {
        try {
          recordSessionStoreLifecycle(transportDiagnostics, pendingTransportCloseCauses, event);
        } catch {
          sessionDiagnostics.reportFailure();
        }
      }
    } : {})
  });
  const mcpRoutePatterns = buildMcpRoutePatterns(options.publicPathToken);

  app.get("/health", (_req, res) => {
    res.json({ ok: true, name: "gpt-repo-mcp" });
  });

  function createMcpRequestContext(req: Request, abortSignal?: AbortSignal): McpHttpRequestContext {
    const method = typeof req.body?.method === "string" ? req.body.method : undefined;
    const tool = method === "tools/call" && typeof req.body?.params?.name === "string"
      ? req.body.params.name
      : undefined;

    return {
      request_id: createRequestId(),
      ...(abortSignal ? { abort_signal: abortSignal } : {}),
      http_method: req.method,
      route: sanitizeMcpRouteForAudit(req.path),
      mcp_session: typeof req.headers["mcp-session-id"] === "string" ? "present" : "missing",
      mcp_method: method,
      mcp_tool: tool
    };
  }

  function attachMcpRequestAuditing(res: Response, context: RequestTelemetryContext, startedAt: number): void {
    res.on("finish", () => {
      requestAudit({
        event: "mcp_request_finish",
        request_id: context.request_id,
        http_method: context.http_method ?? "UNKNOWN",
        route: context.route ?? "/mcp",
        status_code: res.statusCode,
        duration_ms: Date.now() - startedAt,
        mcp_session: context.mcp_session,
        mcp_method: context.mcp_method,
        mcp_tool: context.mcp_tool
      });
    });
  }

  function rejectUnauthorizedMcpPath(req: Request, res: Response): boolean {
    if (isAuthorizedMcpPath(req.path, options.publicPathToken)) return false;
    res.status(404).send("Not found");
    return true;
  }

  app.post(mcpRoutePatterns, async (req: Request, res: Response) => {
    const requestContext = createMcpRequestContext(req, attachMcpRequestCancellation(req, res));
    const startedAt = Date.now();
    attachMcpRequestAuditing(res, requestContext, startedAt);

    return withRequestTelemetry(requestContext, async () => {
      logRequestStart(requestContext);
      if (rejectUnauthorizedMcpPath(req, res)) return;

      const sessionId = req.headers["mcp-session-id"];
      let transport: StreamableHTTPServerTransport | undefined;
      let reservation: SessionReservation<StreamableHTTPServerTransport> | undefined;
      let errorCategory: McpRequestErrorCategory = "internal";
      try {
        if (typeof sessionId === "string") transport = transports.get(sessionId);
        if (!transport && !sessionId && isInitializeRequest(req.body)) {
          reservation = await transports.reserve();
          if (!reservation) {
            auditMcpRequestError(requestContext, startedAt, "session_capacity", 503);
            res.status(503).json({
              jsonrpc: "2.0",
              error: { code: -32001, message: "MCP session capacity reached" },
              id: (req.body as { id?: unknown }).id ?? null
            });
            return;
          }
          const diagnosticTransport = createDiagnosticTransport(sessionDiagnostics);
          const transportOptions: ConstructorParameters<typeof StreamableHTTPServerTransport>[0] = {
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSessionId) => {
              if (transport && reservation) {
                reservation.commit(newSessionId, transport);
                reservation = undefined;
              }
            },
            ...(sessionDiagnostics ? {
              onsessionclosed: () => {
                try {
                  transportDiagnostics.get(transport!)?.recordLifecycle(
                    "delete_validated",
                    getRequestTelemetry()?.request_id
                  );
                } catch {
                  sessionDiagnostics.reportFailure();
                }
              }
            } : {})
          };
          transport = diagnosticTransport && sessionDiagnostics
            ? new DiagnosticStreamableHTTPServerTransport(transportOptions, diagnosticTransport, sessionDiagnostics)
            : new StreamableHTTPServerTransport(transportOptions);
          if (diagnosticTransport) {
            transportDiagnostics.set(transport, diagnosticTransport);
            // The SDK chains an existing onmessage observer before its protocol handler.
            transport.onmessage = () => {
              const context: McpHttpRequestContext | undefined = getRequestTelemetry();
              if (context) context.observeFirstDispatch?.();
              else sessionDiagnostics?.reportFailure();
            };
          }
          errorCategory = "server_initialization";
          transport.onclose = () => {
            try {
              const closeCause = pendingTransportCloseCauses.get(transport!) ?? "transport_close_callback";
              diagnosticTransport?.recordLifecycle(
                "transport_closed",
                getRequestTelemetry()?.request_id,
                undefined,
                closeCause
              );
            } catch {
              sessionDiagnostics?.reportFailure();
            }
            const closedSessionId = transport?.sessionId;
            if (closedSessionId) transports.remove(closedSessionId);
          };
          await createMcpServer(requireAdmittedRuntimeContext).connect(transport);
        } else if (!transport) {
          auditMcpRequestError(requestContext, startedAt, "invalid_session", 400);
          res.status(400).json({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: no valid MCP session" },
            id: null
          });
          return;
        }

        errorCategory = "transport_request";
        const revision = options.revisionStore.capture();
        await runWithAdmittedRuntimeContext(revision.runtimeContext, async () => {
          await options.afterAdmission?.(revision, req);
          const diagnostic = transportDiagnostics.get(transport!);
          if (diagnostic) {
            try {
              diagnostic.admitRequest(req.body, requestContext, revision.generation);
              requestContext.observeFirstDispatch = () => {
                delete requestContext.observeFirstDispatch;
                try {
                  diagnostic.observeDispatchedNotifications(req.body);
                } catch {
                  sessionDiagnostics?.reportFailure();
                }
              };
            } catch {
              sessionDiagnostics?.reportFailure();
            }
          }
          try {
            await transport!.handleRequest(req, res, req.body);
          } finally {
            // An HTTP completion alone cannot retire SDK routing state. The untouched
            // observer and a client-error response together identify a rejected POST.
            if (requestContext.observeFirstDispatch && res.statusCode >= 400 && res.statusCode < 500) {
              try {
                diagnostic?.discardUndispatchedRequest(requestContext);
              } catch {
                sessionDiagnostics?.reportFailure();
              }
            }
            delete requestContext.observeFirstDispatch;
          }
        });
      } catch {
        reservation?.release();
        if (transport?.sessionId) await transports.close(transport.sessionId, "request_failure_close").catch(() => undefined);
        auditMcpRequestError(requestContext, startedAt, errorCategory, 500);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null
          });
        }
      }
    });
  });

  app.get(mcpRoutePatterns, async (req: Request, res: Response) => {
    const requestContext = createMcpRequestContext(req);
    const startedAt = Date.now();
    attachMcpRequestAuditing(res, requestContext, startedAt);

    return withRequestTelemetry(requestContext, async () => {
      logRequestStart(requestContext);
      if (rejectUnauthorizedMcpPath(req, res)) return;

      try {
        const sessionId = req.headers["mcp-session-id"];
        const transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
        if (!transport) {
          auditMcpRequestError(requestContext, startedAt, "invalid_session", 400);
          res.status(400).send("Invalid or missing MCP session id");
          return;
        }
        await transport.handleRequest(req, res);
      } catch {
        auditMcpRequestError(requestContext, startedAt, "transport_request", 500);
        if (!res.headersSent) res.status(500).send("Internal server error");
      }
    });
  });

  app.delete(mcpRoutePatterns, async (req: Request, res: Response) => {
    const requestContext = createMcpRequestContext(req);
    const startedAt = Date.now();
    attachMcpRequestAuditing(res, requestContext, startedAt);

    return withRequestTelemetry(requestContext, async () => {
      logRequestStart(requestContext);
      if (rejectUnauthorizedMcpPath(req, res)) return;

      try {
        const sessionId = req.headers["mcp-session-id"];
        const transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
        if (!transport || typeof sessionId !== "string") {
          auditMcpRequestError(requestContext, startedAt, "invalid_session", 400);
          res.status(400).send("Invalid or missing MCP session id");
          return;
        }
        await transport.handleRequest(req, res);
        await transports.close(sessionId);
      } catch {
        auditMcpRequestError(requestContext, startedAt, "transport_close", 500);
        if (!res.headersSent) res.status(500).send("Internal server error");
      }
    });
  });

  const sessionCleanupTimer = setInterval(() => {
    void transports.sweepExpired();
  }, Math.min(options.sessionIdleTtlMs, 60_000));
  sessionCleanupTimer.unref();
  let disposed = false;

  return {
    app,
    reloadConfiguration: () => options.revisionStore.reloadFromFile(),
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(sessionCleanupTimer);
      try {
        await transports.closeAll();
      } finally {
        sessionDiagnostics?.dispose();
      }
    }
  };
}

function createDiagnosticTransport(
  diagnostics: SessionDiagnostics | undefined
): SessionDiagnosticTransport | undefined {
  try {
    return diagnostics?.createTransport();
  } catch {
    diagnostics?.reportFailure();
    return undefined;
  }
}

function recordSessionStoreLifecycle(
  transportDiagnostics: WeakMap<StreamableHTTPServerTransport, SessionDiagnosticTransport>,
  pendingTransportCloseCauses: WeakMap<StreamableHTTPServerTransport, SessionDiagnosticLifecycleCause>,
  event: TransportSessionLifecycleEvent<StreamableHTTPServerTransport>
): void {
  const transportDiagnosticsForSession = transportDiagnostics.get(event.transport);
  if (!transportDiagnosticsForSession) return;

  const requestId = getRequestTelemetry()?.request_id;
  switch (event.type) {
    case "selected":
      transportDiagnosticsForSession.recordLifecycle("registered_transport_selected", requestId);
      return;
    case "registered":
      transportDiagnosticsForSession.recordLifecycle("transport_registered", requestId);
      return;
    case "removed": {
      const cause = diagnosticCloseCause(event.cause);
      if (event.cause !== "transport_close_callback") pendingTransportCloseCauses.set(event.transport, cause);
      transportDiagnosticsForSession.recordLifecycle("session_removed", requestId, undefined, cause);
      return;
    }
    case "expired":
      pendingTransportCloseCauses.set(event.transport, "idle_expiration");
      transportDiagnosticsForSession.recordLifecycle("session_expired", requestId, undefined, "idle_expiration");
      return;
    case "closed":
      transportDiagnosticsForSession.recordLifecycle("transport_closed", requestId, undefined, diagnosticCloseCause(event.cause));
      return;
    case "close_failed":
      transportDiagnosticsForSession.recordLifecycle("transport_close_failed", requestId, undefined, diagnosticCloseCause(event.cause));
  }
}

function diagnosticCloseCause(
  cause: TransportSessionLifecycleEvent<StreamableHTTPServerTransport>["cause"]
): SessionDiagnosticLifecycleCause {
  if (cause === "transport_close_callback" || cause === "request_failure_close" ||
    cause === "idle_expiration" || cause === "shutdown") return cause;
  return "post_dispatch_close";
}

function logRequestStart(context: RequestTelemetryContext): void {
  requestAudit({
    event: "mcp_request_start",
    request_id: context.request_id,
    http_method: context.http_method ?? "UNKNOWN",
    route: context.route ?? "/mcp",
    mcp_session: context.mcp_session,
    mcp_method: context.mcp_method,
    mcp_tool: context.mcp_tool
  });
}

function auditMcpRequestError(
  context: RequestTelemetryContext,
  startedAt: number,
  errorCategory: McpRequestErrorCategory,
  statusCode: number
): void {
  requestAudit({
    event: "mcp_request_error",
    request_id: context.request_id,
    http_method: context.http_method ?? "UNKNOWN",
    route: context.route ?? "/mcp",
    status_code: statusCode,
    duration_ms: Date.now() - startedAt,
    error_category: errorCategory,
    mcp_session: context.mcp_session,
    mcp_method: context.mcp_method,
    mcp_tool: context.mcp_tool
  });
}
