# Issue #27 owner-assisted deployed-session smoke

Status: NOT_RUN. This is a final qualification gate. It may follow an owner-authorized merge and deployment when those are needed to obtain the approved build.

1. **Bind the deployment.** Identify the reviewed commit or deployed artifact digest from the launch record. Verify the running server PID and start identity, absolute registry path, server working directory, tunnel identity, and the client connection that routes through it. Record redacted evidence of those identities. If the reviewed build is not deployed, the owner performs deployment using their normal lifecycle. Start qualification only after the owner has established a session through the deployed tunnel.
2. **Prepare a canary.** Use an owner-approved disposable Git root with a distinct ID and a harmless marker. Resolve its canonical absolute path and confirm the ID and root are both absent from the saved registry and the active MCP listing. Account for other clients and coordinate to keep canary use limited to the explicit smoke calls. Do not run indexing, writes, validation, or a runner against the canary. Confirm the intended registry passes offline checking from the server's working directory if it includes relative roots.
3. **Capture the baseline.** From the supported CLI for the deployed version, run targeted config status using the verified absolute registry path and PID. Record accepted and saved fingerprints and generation. Use the established client to run repo_list_roots and record the session and tunnel continuity evidence available from the client or trusted logs. Redact session identifiers and private paths where needed; stable digests can correlate them.
4. **Enroll and verify.** The owner runs targeted read-only add. Require confirmed activation, a corresponding status snapshot, and the exact ID and canonical root in repo_list_roots. Fetch the known marker through the already-established session. Confirm the process start identity, tunnel, and client session stayed continuous.
5. **Revoke and reconcile.** Leave the canary directory in place. The owner runs targeted remove, validates the saved registry, and checks targeted status. Require exact disk absence and an accepted current file. On the same session, require the canary to disappear from repo_list_roots and a new marker read to fail with UNKNOWN_REPO. Check the process, tunnel, and session identity again. On an uncertain response, reconcile with targeted status before taking a further action.
6. **Establish quiescence before removal.** Account for every instance that could still serve the canary, including those that may have read the registry during the smoke. Reconcile disk and active absence for those instances. Verify all canary calls have returned and no accepted work, provider job, validation process or runner can still use the root. Recheck absence immediately before ordinary exact-target cleanup. Keep the canary if prior activity or registration state remains uncertain.
7. **Record the verdict.** PASS requires direct evidence of the expected MCP operations, continuity, and safe canary removal. An observed interruption or contract violation is FAIL. Missing deployment identity, evidence, or an unperformed step is NOT_RUN. Keep Issue #27 open until this gate and the remaining qualification requirements pass.

Example owner command forms, with the verified values substituted:

```bash
gpt-repo config status --config "$REGISTRY" --instance "$SERVER_PID"
gpt-repo check --config "$REGISTRY"
gpt-repo add "$CANARY_ROOT" --id "$CANARY_ID" --mode read --config "$REGISTRY" --instance "$SERVER_PID"
gpt-repo config status --config "$REGISTRY" --instance "$SERVER_PID"
gpt-repo remove "$CANARY_ID" --config "$REGISTRY" --instance "$SERVER_PID"
gpt-repo check --config "$REGISTRY"
gpt-repo config status --config "$REGISTRY" --instance "$SERVER_PID"
```
