# Cloud ACP dispatch and completion

## Incident and scope

The supervisor awaits the entire ACP turn before sending its JSON-RPC response.
The fleet's ordinary RPC timer expires after 15 seconds. A late reply used to
find no waiter. Even a normal end of turn could subsequently appear as stalled.
This fix applies to new Cloud `acp_run_start` requests. Existing runners keep
their wire format. Previously lost replies cannot be recovered.

## Clarifications and acceptance criteria

1. **ACP-01** Require an active lease on the requested runner, held by the
   caller, with the same project and feature. Refuse mismatches before dispatch.
   The command returns its usual run ID and RPC envelope immediately after
   sending the frame. `rpc.ok` together with `rpc.dispatched` acknowledges
   submission only. A confirmed pre-send error leaves no run waiting for a reply.
   Other RPCs retain request/reply behavior and their own timeouts.
2. **ACP-02** Correlate an outstanding call across WebSocket hibernation by
   RPC ID, authenticated runner, project and run. The existing supervisor
   sends a JSON-RPC 2.0 result object or error on the original ID. Only
   `ok: true`, the matching run ID, `stopReason: "end_turn"` and no cancellation
   can produce PASS. Explicit cancellation yields cancelled. RPC errors,
   unsuccessful or malformed returns and incomplete turns cannot pass.
   PASS means the ACP turn ended normally. Quality requires separate evidence.
3. **ACP-03** Ignore foreign or replayed replies. An already cancelled, stalled
   or completed run cannot be revived by a late response. A progress event,
   session message or launcher notification alone never closes a run.
   Never forward raw launcher responses, stderr, agent session IDs, worktree
   paths or MCP credentials in an acknowledgement, result summary or failure.
4. **ACP-04** `run_status` and `run_wait` expose the existing RunDO terminal
   status, duration and completion event. Stop the stall watchdog on completion.
   Retain its normal behavior for lost responses. Releasing a lease remains
   the caller's responsibility. This change grants no new human decision,
   desktop, merge, proof or release privileges.
5. **ACP-05** A runner may report `session/launcher-return` in an `acp.event`.
   Keep the run ID and only the following diagnostic fields under
   `params.payload` when valid. `elapsedMs` is a finite nonnegative number,
   `updatesCount` a nonnegative safe integer, `ok` a boolean and `stopReason`
   one of `end_turn`, `max_tokens`, `max_turn_requests`, `refusal` or `cancelled`.
   Discard all other fields and malformed values, including free text.
   The event remains informational even when it reports a normal return.
   A caller can compare reported elapsed time with Cloud duration without
   exposing the operator's workspace. Reject unrelated runner updates on a
   bound run. Existing progress on unbound runs keeps its original semantics.
6. **ACP-06** A lease acquired without a project cannot authorize an ACP
   start. Supply `projectId` when leasing, including for a caller without
   a scoped token. Bind each dispatch to that lease ID. Check it again at
   reply time. A released, replaced or expired lease cannot produce PASS.
   A verified reply after lease loss ends a still-active run as FAIL.
7. **ACP-07** A lost dispatch acknowledgement is ambiguous. Return the run ID
   with `rpc.ok: false` and `rpc.uncertain: true`, keep the watchdog active
   and accept a later correlated reply. Follow that run via `run_wait` or
   `run_status`. Do not automatically start a second turn. A new start creates
   a new run and may repeat work. Retry deliberately only after reconciling the
   first run and its outputs. Retire orphaned dispatch records on later starts
   after 24 hours, well beyond the one-hour maximum lease.

## Plan and tasks

Keep RunDO as the sole authority on run state. Use the existing authenticated
fleet socket and durable storage for correlation. Reuse existing completion,
wait, cancellation and dashboard paths. No new dependency or public completion
endpoint. This preserves the constitution's single writer, live status,
project rules, human controls, visible result and minimal implementation.

1. Reproduce the dropped return through a local Worker test with a simulated
   leased runner and the supervisor's reply format before changing the server.
2. Separate dispatch from completion and cover mismatches, failures, duplicate
   messages, cancellation races and unrelated RPCs.
3. Typecheck and run the Cloud suite. Live qualification remains a separate
   deployment step requiring a real runner, a turn longer than 15 seconds and
   an independent check of the requested output.
