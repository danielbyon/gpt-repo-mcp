# MCP session diagnostics

Set `GPT_REPO_MCP_SESSION_DIAGNOSTICS=1` before the server starts to collect temporary session records. An unset value or `0` leaves collection disabled. Any other value makes startup fail. The setting is read when the HTTP application is created.

## Receipts and records

When the server can correlate a `tools/call` result and the diagnostic recorder accepts the receipt, it appends the receipt to the existing `content` array.

```text
MCP session diagnostic receipt: <UUID>
```

The same UUID is also exposed as an optional top-level `diagnostic_receipt` field in the structured results for `repo_list_roots` and `repo_fetch_file`. The field is included in structured `repo_fetch_file` errors, including `UNKNOWN_REPO`. It is omitted for other tools, when diagnostics are disabled, or when the recorder does not accept a receipt. The existing text receipt remains unchanged. JSON-RPC error responses do not carry receipts.

The recorder writes `tool_receipt_prepared` to stderr before adding the receipt to the response. It writes the matching `tool_receipt` after the SDK send call completes. Stderr can lose a line after the recorder accepts it, so a visible receipt qualifies only when both records appear in the complete retained capture.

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

1. Set `GPT_REPO_MCP_SESSION_DIAGNOSTICS=1` for the approved server process before startup. Use the existing owner-controlled ChatGPT connection.
2. Confirm the collector accepts only the diagnostic record stream, preserves complete lines, restricts access, and removes records within 24 hours.
3. Before any registry mutation, use the existing ChatGPT connection for C1: call `repo_list_roots` and confirm that the actual tool result shows `structuredContent.diagnostic_receipt`. Save that UUID and provisionally match it to exactly one accepted `tool_receipt_prepared` / `tool_receipt` pair. Do not require the terminal collection record during this active-window check. If the structured receipt is missing or the match is ambiguous, stop before changing the registry.
4. Continue the original five-call canary: enroll the fixture, use C2 to list the enrolled root and C3 to read its marker, revoke the fixture, then use C4 to verify the root is absent and C5 to confirm a fresh `repo_fetch_file` call returns `UNKNOWN_REPO`. Restore the approved registry state under the owner-controlled operations procedure after the canary.
5. Save each of the five ChatGPT receipt UUIDs beside its matching `tool_receipt` record. After collection stops, run the completeness check on the captured diagnostic lines. Confirm session labels, process label, generations, and lifecycle records match the intended connection and activation steps.
6. Leave the result `NOT_RUN` if a receipt is missing, a join is ambiguous, the capture fails validation, the terminal record is missing, retention is incomplete, or a collection limit is reached. C1 is provisional; only the complete retained capture can establish the final evidence result. Local HTTP fixtures verify server behavior; they do not establish receipt visibility in ChatGPT or identify an account-side route or poller.

The locked MCP SDK 1.32.1 ignores a cancellation notification with numeric request ID `0`, so the pending handler can still return its result. Diagnostics suppress the matching receipt for numeric zero as they do for any other active ID. A nonzero cancellation can abort the SDK handler.

## Disable collection

After the approved collection window, unset `GPT_REPO_MCP_SESSION_DIAGNOSTICS` and restart the server through its approved operations procedure. Confirm new tool results contain no diagnostic receipts and no new session diagnostic records appear. Remove retained records within 24 hours. An abrupt process exit can omit the terminal record, which makes the capture incomplete.
