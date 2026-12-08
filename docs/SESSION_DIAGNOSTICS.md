# MCP session diagnostics

Set `GPT_REPO_MCP_SESSION_DIAGNOSTICS=1` before the server starts to collect temporary session records. An unset value or `0` leaves collection disabled. Any other value makes startup fail. The setting is read when the HTTP application is created.

## Receipts and records

When the server can correlate a `tools/call` result, it appends a receipt to the existing `content` array.

```text
MCP session diagnostic receipt: <UUID>
```

The result keeps its structured content and schema. A single tool call uses the server-generated request UUID as its receipt. Each call in a batch gets a distinct UUID and a one-based `call_index`. The SDK may return tool validation failures as results with `isError: true`; these remain tool results and can carry receipts. JSON-RPC error responses do not carry receipts.

The recorder submits a `tool_receipt_prepared` record to stderr before adding the receipt to the response. It submits the matching `tool_receipt` record after the SDK send call completes. Stderr can lose a write after the recorder accepts it. A visible receipt qualifies only when both records appear in the complete retained capture.

Records include a process label, a transport label, the server request UUID, admitted configuration generation, and fixed lifecycle fields. JSON-RPC IDs are held in memory for collision detection and never written. Records omit raw MCP session IDs, tool names, arguments, file paths, results, credentials, and error text. Existing audit records retain their current format.

During initialization, `session_admitted` records the request and its captured generation. Registration, successful protocol initialization and rejected initialization have separate events. On later POST, GET and DELETE requests, `registered_transport_selected` means the store found the registered transport. The selection record carries the new request UUID and the existing session label. The recorder reserves a POST's IDs before SDK routing. If the SDK returns a client error before dispatch, the selection record remains and the recorder releases that POST's own reservation. Configuration capture is a separate step on POST. Use the generation on the receipt for the call.

The server also records validated DELETE requests, session removal, idle expiration and transport closure. A close caused by request failure carries `request_failure_close`. An application close after dispatch carries `post_dispatch_close`. An SDK-initiated close carries `transport_close_callback`.

A cancellation notification that matches an active request suppresses that request's receipt. The `cancellation_observed` record identifies the original request UUID, generation and, for tool calls, the batch call index. The mapping stays active until the SDK sends every response in the batch or the session ends. If the receipt was already prepared, the server records a session-wide `correlation_ambiguous` event with reason `cancelled_after_receipt`. A send already in progress can still deliver that receipt.

## Check a complete capture

Keep the diagnostic JSON lines in their original order and preserve each line exactly. The checker expects a file containing only schema-version 1 diagnostic records, with a newline after every record. It checks the event and field allowlists, contiguous sequence numbers starting at 1, one process label, nondecreasing elapsed time, matching prepared and sent receipts, valid session-wide invalidation records, and exactly one final `collection_stopped` record. The terminal `record_count` must equal the number of records, including that terminal record.

Run the checker from the matching source checkout. Pass one distinct receipt UUID from each ChatGPT tool result being qualified. Omit the UUIDs to check capture integrity alone.

```sh
node --import tsx --input-type=module -e '
import { readFileSync } from "node:fs";
import { validateDiagnosticEvidence } from "./src/runtime/mcp-session-diagnostics.ts";
const [file, ...requiredReceipts] = process.argv.slice(1);
const raw = readFileSync(file, "utf8");
const result = validateDiagnosticEvidence(raw);
console.log(JSON.stringify(result));
if (!result.valid) process.exitCode = 1;
else if (requiredReceipts.length) {
  const rows = raw.trimEnd().split("\n").map(line => JSON.parse(line));
  const eligible = rows.filter(row => row.event === "tool_receipt" && !result.invalidated_session_labels.includes(row.session_label));
  if (new Set(requiredReceipts).size !== requiredReceipts.length ||
      requiredReceipts.some(id => !eligible.some(row => row.receipt_id === id))) process.exitCode = 1;
}
' ./session-diagnostics.ndjson "$FIRST_VISIBLE_RECEIPT" "$NEXT_VISIBLE_RECEIPT"
```

A missing line normally leaves a sequence gap or a terminal count mismatch. If the writer fails while recording an event, that line may never be written and the terminal record can reuse its sequence number. The checker therefore rejects captures whose terminal reason is `record_limit`, `active_entry_limit`, `sink_failure`, or `internal_failure`, even if the sequence and record count agree. Only `disabled` and `deadline` are accepted as complete collection boundaries; confirm that the qualification workflow finished before collection stopped. Duplicate lines fail the sequence check. Truncated JSON, a missing final newline, an absent or repeated terminal record, or an unpaired prepared receipt also fails validation. For example, removing a `correlation_ambiguous` line from otherwise complete evidence leaves the earlier receipts and terminal record intact, but the sequence and count checks reject the capture. Keep the original capture; do not renumber or rebuild it before validation. The checker detects accidental loss and structural inconsistencies. It does not authenticate a collector or detect deliberate edits that also rewrite the sequence and terminal count.

The recorder uses a monotonic clock and stops after 30 minutes. If time runs out between detecting a collision and recording its invalidation, the terminal reason is `internal_failure` and the capture fails validation. The recorder writes at most 256 records total, including the terminal record, and tracks at most 255 active correlation entries across the process. The approved qualification fixture must use no more than 127 ordinary records. A sink failure may prevent the terminal record from being written or leave a `sink_failure` terminal reason. Either capture is incomplete.

A structurally complete capture returns `valid: true` and an `invalidated_session_labels` array. Reject **every receipt** from each listed session, including receipts prepared or sent before invalidation. If a required call belongs to a listed session, report `NOT_RUN` even when every expected receipt is present. Other sessions can still be checked in the same capture.

Restrict collector access, retain records for no more than 24 hours, and hash the captured file after collection. Verify each visible ChatGPT receipt against one eligible `tool_receipt` record. Repeated calls in one logical session must share a `session_label`. Separate sessions must have different labels. Check that the records use the intended process label and admitted generations.

## Qualification procedure

1. Set the environment value to `1` for the approved server process before startup. Use an isolated, owner-controlled ChatGPT connection.
2. Confirm the collector accepts only the diagnostic record stream, preserves complete lines, restricts access, and removes records within 24 hours.
3. List the baseline roots, read the known fixture marker, and make a call expected to return `UNKNOWN_REPO`. Activate the approved fixture configuration, list the enrolled root, and read its marker.
4. Revoke the fixture registration, confirm the root is absent, and make a fresh read that returns `UNKNOWN_REPO`. Restore the approved configuration and confirm the expected root and marker are available again.
5. Save each receipt returned by ChatGPT beside its matching `tool_receipt` record. Run the completeness check on the captured diagnostic lines. Confirm session labels, process label, generations, and lifecycle records match the intended connection and activation steps.
6. Leave the result `NOT_RUN` if a receipt is missing, a join is ambiguous, the capture fails validation, the terminal record is missing, retention is incomplete, or a collection limit is reached. Local HTTP fixtures verify server behavior; they do not establish receipt visibility in ChatGPT or identify an account-side route or poller.

The locked MCP SDK 1.32.1 ignores a cancellation notification with numeric request ID `0`, so the pending handler can still return its result. Diagnostics suppress the matching receipt for numeric zero as they do for any other active ID. A nonzero cancellation can abort the SDK handler.

## Disable collection

After the approved collection window, unset `GPT_REPO_MCP_SESSION_DIAGNOSTICS` and restart the server through its approved operations procedure. Confirm new tool results contain no diagnostic receipts and no new session diagnostic records appear. Remove retained records within 24 hours. An abrupt process exit can omit the terminal record, which makes the capture incomplete.
