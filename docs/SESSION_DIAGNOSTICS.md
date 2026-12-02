# MCP session diagnostics

`GPT_REPO_MCP_SESSION_DIAGNOSTICS` enables temporary correlation records for MCP session qualification. Leave it unset for normal operation. The server reads the setting at startup, and only the exact value `1` enables collection.

## Receipts and server records

When collection is enabled, each `tools/call` result gets a text item in its existing `content` array:

```text
MCP session diagnostic receipt: <UUID>
```

The result keeps its existing `structuredContent` and tool schema; the receipt is an extra text item in `content`. A request with one `tools/call` uses its server-generated request UUID as the receipt. If one HTTP batch contains several tool calls, each result gets a separate receipt and a one-based `call_index`.

The server writes allowlisted JSON records to stderr. A `tool_receipt` record joins the receipt UUID to the server request UUID, the admitted configuration generation, and two independent labels:

- `process_label` groups records from one server process.
- `session_label` groups requests handled by one MCP transport.

The server uses JSON-RPC IDs in memory to detect overlapping ID reuse on one transport. It never writes those IDs or raw MCP session IDs to diagnostic records. The new records also omit tool names, arguments, file paths, result contents, credentials, and error text. Existing audit records keep their current format.

Lifecycle records distinguish transport registration from completed protocol initialization. They also report validated DELETE intent, session-store removal, idle expiration, transport closure, and close failure. The DELETE record marks the SDK callback; the application continues its existing post-dispatch close sequence.

## Collection limits and evidence

The recorder uses a monotonic clock and stops after 30 minutes. It writes at most 256 records, including the terminal `collection_stopped` record, and tracks at most 255 active correlation entries across the process.

The recorder leaves MCP routing untouched. Duplicate JSON-RPC IDs in one batch or overlapping requests invalidate that session's correlation evidence. It writes a `correlation_ambiguous` event and suppresses further receipts for that session. For a live transport, it releases request IDs after the SDK send path completes every response in the batch. Transport closure also clears that session's in-memory correlations. An incomplete or cancelled batch stays active until responses complete, the transport closes, or collection stops.

The recorder writes a terminal marker when collection ends normally, reaches its time or record limit, or encounters a diagnostic failure. A sink failure can prevent the marker from being written. Missing markers, missing records, collisions, sink loss, or an exhausted budget leave the qualification result `NOT_RUN`.

A successful local write to stderr confirms that the process accepted the line. Verify the external collector separately: it must preserve complete, untruncated records, restrict access, and remove them within 24 hours. ChatGPT must return the matching receipt in its actual tool result. Both observations are required.

Use the server diagnostic record and ChatGPT's returned receipt for correlation. Tunnel-client log exports cannot establish that join.

## Qualification procedure

1. Configure `GPT_REPO_MCP_SESSION_DIAGNOSTICS=1` only for the approved server process. The setting takes effect after that process starts.
2. Confirm the external log sink's access controls and 24-hour retention before collecting records.
3. In an owner-controlled isolated ChatGPT connection, call `repo_list_roots`, read a known fixture file with `repo_fetch_file`, and call `repo_fetch_file` for a missing repository to receive `UNKNOWN_REPO`.
4. Repeat calls in the same logical session, then make a call from a separately established session. Save each returned receipt beside its matching `tool_receipt` record.
5. Check that the receipts match exactly, repeated calls share a `session_label`, separate sessions have different labels, and all records use the expected `process_label` and admitted generation.
6. Return `NOT_RUN` for missing or ambiguous joins, a missing terminal marker, incomplete sink retention, or exhausted limits. Actual ChatGPT receipt visibility and account-side route and poller identity need separate qualification; local fixture tests cover server behavior only.

## Disable and restore

After the authorized collection window, unset `GPT_REPO_MCP_SESSION_DIAGNOSTICS` and restart the server through its approved operations procedure. Check that new tool results contain no diagnostic receipt and that no new session diagnostic records appear. Remove retained records within 24 hours. An abrupt process exit can omit the terminal marker; treat the collection as incomplete when it is missing.
