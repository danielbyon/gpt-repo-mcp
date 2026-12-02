# MCP session diagnostics

Set `GPT_REPO_MCP_SESSION_DIAGNOSTICS=1` before the server starts to collect temporary session records. An unset value or `0` leaves collection disabled. Any other value makes startup fail. The setting is read when the HTTP application is created.

## Receipts and records

For each `tools/call` result, the server appends a text item to the existing `content` array:

```text
MCP session diagnostic receipt: <UUID>
```

The result keeps its structured content and schema. A single tool call uses the server-generated request UUID as its receipt. Each call in a batch gets a distinct UUID and a one-based `call_index`. The SDK may return tool validation failures as results with `isError: true`; these remain tool results and can carry receipts. JSON-RPC error responses do not carry receipts.

The server writes allowlisted JSON records to stderr. A `tool_receipt_prepared` record is written before the receipt is added to the response. A matching `tool_receipt` record is written only after the SDK send call completes. The checker rejects a prepared receipt without its matching sent record.

Records include a process label, a transport label, the server request UUID, admitted configuration generation, and fixed lifecycle fields. JSON-RPC IDs are held in memory for collision detection and never written. Records omit raw MCP session IDs, tool names, arguments, file paths, results, credentials, and error text. Existing audit records retain their current format.

Lifecycle events distinguish process start, session admission, transport registration, successful protocol initialization, and rejected initialization. They also record validated DELETE requests, session-store removal, idle expiration, and transport closure. A close caused by request failure carries `request_failure_close`. An application close after dispatch carries `post_dispatch_close`; an SDK-initiated close carries `transport_close_callback`.

## Check a complete capture

Keep the diagnostic JSON lines in their original order and preserve each line exactly. The checker expects a file containing only schema-version 1 diagnostic records, with a newline after every record. It checks the event and field allowlists, contiguous sequence numbers starting at 1, one process label, nondecreasing elapsed time, matching prepared and sent receipts, valid session-wide invalidation records, and exactly one final `collection_stopped` record. The terminal `record_count` must equal the number of records, including that terminal record.

Run the checker from the matching source checkout:

```sh
node --import tsx --input-type=module -e '
import { readFileSync } from "node:fs";
import { validateDiagnosticEvidence } from "./src/runtime/mcp-session-diagnostics.ts";
const result = validateDiagnosticEvidence(readFileSync(process.argv[1], "utf8"));
console.log(JSON.stringify(result));
if (!result.valid) process.exitCode = 1;
' ./session-diagnostics.ndjson
```

A missing line normally leaves a sequence gap or a terminal count mismatch. If the writer fails while recording an event, that line may never be written and the terminal record can reuse its sequence number. The checker therefore rejects captures whose terminal reason is `record_limit`, `active_entry_limit`, `sink_failure`, or `internal_failure`, even if the sequence and record count agree. Only `disabled` and `deadline` are accepted as complete collection boundaries; confirm that the qualification workflow finished before collection stopped. Duplicate lines fail the sequence check. Truncated JSON, a missing final newline, an absent or repeated terminal record, or an unpaired prepared receipt also fails validation. For example, removing a `correlation_ambiguous` line from otherwise complete evidence leaves the earlier receipts and terminal record intact, but the sequence and count checks reject the capture. Keep the original capture; do not renumber or rebuild it before validation. The checker detects accidental loss and structural inconsistencies. It does not authenticate a collector or detect deliberate edits that also rewrite the sequence and terminal count.

The recorder uses a monotonic clock and stops after 30 minutes. It writes at most 256 records total, including the terminal record, and tracks at most 255 active correlation entries across the process. The approved qualification fixture must use no more than 127 ordinary records. A sink failure may prevent the terminal record from being written or leave a `sink_failure` terminal reason; either capture is incomplete.

The checker validates the diagnostic stream. It does not prove that ChatGPT displayed a receipt or that the external collector preserved the stream. Restrict collector access, retain records for no more than 24 hours, and hash the captured file after collection. Verify each visible ChatGPT receipt against one `tool_receipt` record. Repeated calls in one logical session must share a `session_label`; separate sessions must have different labels. Check that the records use the intended process label and admitted generations.

## Qualification procedure

1. Set the environment value to `1` for the approved server process before startup. Use an isolated, owner-controlled ChatGPT connection.
2. Confirm the collector accepts only the diagnostic record stream, preserves complete lines, restricts access, and removes records within 24 hours.
3. List the baseline roots, read the known fixture marker, and make a call expected to return `UNKNOWN_REPO`. Activate the approved fixture configuration, list the enrolled root, and read its marker.
4. Revoke the fixture registration, confirm the root is absent, and make a fresh read that returns `UNKNOWN_REPO`. Restore the approved configuration and confirm the expected root and marker are available again.
5. Save each receipt returned by ChatGPT beside its matching `tool_receipt` record. Run the completeness check on the captured diagnostic lines. Confirm session labels, process label, generations, and lifecycle records match the intended connection and activation steps.
6. Leave the result `NOT_RUN` if a receipt is missing, a join is ambiguous, the capture fails validation, the terminal record is missing, retention is incomplete, or a collection limit is reached. Local HTTP fixtures verify server behavior; they do not establish receipt visibility in ChatGPT or identify an account-side route or poller.

The locked MCP SDK 1.32.1 ignores a cancellation notification with numeric request ID `0`; its cancellation handler treats that value as empty. A nonzero ID can cancel a pending handler. The qualification fixture records both behaviors without changing SDK routing.

## Disable collection

After the approved collection window, unset `GPT_REPO_MCP_SESSION_DIAGNOSTICS` and restart the server through its approved operations procedure. Confirm new tool results contain no diagnostic receipts and no new session diagnostic records appear. Remove retained records within 24 hours. An abrupt process exit can omit the terminal record, which makes the capture incomplete.
