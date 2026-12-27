---
date: "2026-12-27"
time: "09:00"
title: "Mid-Run Steering and Graceful Interruption in Long-Running AI Agent Runtimes"
description: "Engineering patterns for interrupting and redirecting long-running AI agents without corrupting provider transcripts, leaking subprocess trees, or racing stale async callbacks."
tags: ["research", "ai-agents", "agent-runtimes", "steering", "interruption", "architecture"]
---

## Executive Summary

Single-turn chat completions rarely need sophisticated cancellation: if a user clicks "Stop," closing the HTTP stream discards the trailing tokens and leaves the conversation intact. Long-running autonomous agents break that simplicity. An active agent turn may span dozens of model round-trips, parallel tool invocations, long-lived shell subprocess trees, and external API writes. When a user types a mid-run correction ("stop—use the staging database instead") or hits abort, naive cancellation—dropping the socket, rejecting an in-flight promise, or killing a single PID—regularly corrupts the conversation transcript, orphans grandchild processes, and lets stale async callbacks race into the next turn.

Across production agent runtimes—including Anthropic's Messages API and Claude Agent SDK, OpenAI's Responses API and WebSocket mid-turn steering, LangGraph's checkpointed interrupts, and Temporal's workflow/activity cancellation model—a consistent set of engineering contracts has emerged. Safe mid-run control separates **soft steering** from **graceful interruption** and **hard termination**, enforces provider tool-call pairing invariants via synthesized tombstones or atomic turn rollback, models in-flight mutating tools with explicit **unknown-outcome** semantics, tears down OS subprocess trees by process group, and fences every asynchronous callback behind a monotonically increasing generation counter.

This article synthesizes those primitives into a concrete state-machine contract for production AI agent runtimes.

## 1. Steering vs. Hard Abort: Why Naive Cancellation Breaks Multi-Step Agent Loops

Users interact with a running agent for three distinct reasons, and collapsing them into a single "cancel" path guarantees bad UX or broken state:

1. **Soft steering (redirect at the next safe boundary):** The agent is on the right track broadly, but the user wants to add a constraint or narrow scope without discarding work already in progress. The runtime queues the message and injects it at the next step or turn boundary.
2. **Graceful interruption (halt current step, preserve session):** The agent is heading down the wrong path (for example, running a slow test suite against the wrong directory). The runtime aborts the active model stream or signals tool execution cooperatively (for example, `SIGTERM` with a bounded grace window before escalating to `SIGKILL`), reconciles the transcript cleanly, and keeps the session open for immediate redirection.
3. **Hard termination (immediate stop):** A runaway loop, misbehaving subprocess, or emergency stop requires tearing down execution immediately (for example, immediate `SIGKILL` or Temporal `Terminate`) without waiting for cooperative cleanup, quarantining affected resources until teardown is confirmed.

Modern agent APIs and durable execution engines explicitly distinguish these modes:

- **OpenAI Responses API (`response.steer` vs. `cancel`).** Available on the **GPT-6 model family** over a WebSocket connection to the Responses API (GPT-5.6 and earlier do not support steering), [`response.steer`](https://developers.openai.com/api/docs/guides/steering) enables mid-turn redirection when sent on the **same WebSocket connection** with the original response's ID as `previous_response_id`. Sending `response.steer` returns `response.steer.accepted`, which means the input is *queued*—not yet acted upon. The server finishes the current output item and any hosted tool work already running. If steering interrupts the original response, it ends with `response.incomplete` (`incomplete_details.reason: "steered"`); if the original response finishes normally first, it keeps its `completed` status. Only when no client tool result or approval is required does the server automatically create a continuation response incorporating the steering input. By contrast, cancelling an in-flight asynchronous job uses [`POST /v1/responses/{response_id}/cancel`](https://developers.openai.com/api/docs/guides/background) (idempotent for `background: true` responses; synchronous requests are cancelled by closing the connection).
- **Claude Agent SDK (streaming input vs. `interrupt()`).** In [streaming input mode](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode), the session stays open across multiple messages. Queued messages sent while Claude is busy are consumed once the active step yields. Calling `Query.interrupt()` (TypeScript) or `ClaudeSDKClient.interrupt()` (Python) halts the active response immediately, ends that response with an `error_during_execution` result, and preserves the underlying session context so the caller can redirect the agent on the next message—while messages queued before the interrupt that Claude had not yet read still arrive once the interrupted response finishes.
- **Temporal (Cancel vs. Terminate).** Durable workflow engines draw the same boundary at the orchestration layer. In [Temporal](https://docs.temporal.io/develop/typescript/workflows/cancellation), **Cancel** delivers a cooperative cancellation request (analogous to `SIGTERM`) so workflow code can run cleanup or Saga compensation, whereas **Terminate** halts execution immediately without running any cleanup handlers.

When an agent runtime lacks these distinct paths and implements cancellation by simply aborting the outer `Promise` or closing the upstream HTTP socket, four failure modes follow immediately:

- **Orphaned tool calls in history:** The assistant message containing `tool_use` / `function_call` blocks was already persisted, but no matching tool output was appended. The very next API request fails with HTTP 400.
- **Leaked OS subprocesses:** Sending `SIGTERM` to a shell wrapper (`bash -c ...`) kills the shell while its child build/test processes keep running and mutating the workspace in the background.
- **Stale callback races:** A tool call or token stream from the cancelled turn resolves 300 ms later and appends its output to the *new* turn's state.
- **False certainty about side effects:** Telling the model "tool execution was cancelled" when an HTTP `POST` or database migration was already in flight tricks the model into retrying a non-idempotent operation and duplicating the mutation.

## 2. Provider Transcript and Tool-Call Pairing Invariants

LLM providers treat tool calls as a strict syntactic handshake in the conversation log. Violating that handshake during an interruption leaves the session permanently wedged until the history is repaired.

### Provider contracts

- **Anthropic Messages API:** When Claude responds with `stop_reason: "tool_use"`, the assistant message contains one or more **client** `tool_use` blocks, each with a unique `id`. As documented in Anthropic's [Handle tool calls](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls) guide, manual `tool_result` pairing applies to these client tools: the next request must preserve the assistant's `content` unchanged and follow it immediately with a `role: "user"` message containing one `tool_result` block (referencing the exact `tool_use_id`) for **every** client `tool_use` block in that assistant turn—even if execution failed. Failures are reported on the `tool_result` block with `"is_error": true` and an instructive error string. Server-side tools (`server_tool_use`) are executed and paired by the provider rather than the client; in a **mixed batch** containing both a client `tool_use` and an unsettled `server_tool_use` (whose result block has not arrived yet), the next `user` message must contain **only** the `tool_result` blocks for the client tools (keeping the same `tools` array). Appending plain steering text directly into that `user` message—or inserting a plain text user message before closing out pending client `tool_use` IDs—can trigger a 400 validation error; steering text must wait until the mixed batch settles.
- **OpenAI Responses API:** Client tool invocations emit `function_call` output items identified by `call_id`, which must be answered with matching `function_call_output` items carrying the same `call_id`. Crucially, OpenAI's [Mid-turn steering](https://developers.openai.com/api/docs/guides/steering) protocol enforces this invariant even when a user steers mid-turn: if the original response needs a client tool result or approval, the server does *not* auto-continue. After the original response completes, it emits `response.steer.pending` with `reason: "waiting_for_required_input"` and a `required_input` array listing the expected `function_call_output` `call_id`s or approvals—though clients do not need to wait for `response.steer.pending` before submitting outputs, and if a matching `response.create` has already arrived, the server can proceed without sending `response.steer.pending`. There are two distinct continuation modes to keep straight: when continuing via **`previous_response_id`** on the same WebSocket connection, the client sends `response.create` with `previous_response_id` and the required `function_call_output` items (without repeating the accepted steer, which the server implicitly prepends); when **reconstructing history client-side** (for example, after a disconnect or with stateless `store: false` replay), the client must explicitly include the prior `function_call` items alongside their matching `function_call_output` items and any unapplied steering messages.

### Two reconciliation strategies: Tombstones vs. atomic rollback

When a user interrupts an agent while one or more client tool calls are pending or executing, the runtime must leave the transcript valid before starting the next turn. Two strategies work reliably:

1. **Synthesized tool-output tombstones (default for in-flight client tools).** Keep the assistant's `tool_use` / `function_call` turn in history and emit a matching error output for every pending client call—a `tool_result` block with `is_error: true` on Anthropic, or a `function_call_output` item with the matching `call_id` and a structured error payload on OpenAI. If parallel tools were running, preserve the real outputs of any tools that already completed cleanly, and synthesize tombstones for the ones that were aborted or skipped:

   Anthropic Messages API (client `tool_use` tombstone):
   ```json
   {
     "type": "tool_result",
     "tool_use_id": "toolu_01A09q90qw90lq917835lq9",
     "is_error": true,
     "content": "INTERRUPTED_BY_USER: Execution was cancelled while in flight. Side-effect status is UNKNOWN; inspect external state before retrying."
   }
   ```

   OpenAI Responses API (`function_call_output` tombstone):
   ```json
   {
     "type": "function_call_output",
     "call_id": "call_project",
     "output": "{\"status\":\"INTERRUPTED_BY_USER\",\"side_effect\":\"UNKNOWN\",\"message\":\"Execution was cancelled while in flight; inspect external state before retrying.\"}"
   }
   ```
   Follow this with the user's steering message—either as an additional text block in the same `user` turn where the provider allows it (never in an Anthropic mixed batch with an unsettled `server_tool_use`), via `previous_response_id` implicit steer prepending on OpenAI WebSocket mode, or as the next turn once the pairing is closed. Tombstones preserve auditability, keep completed sibling tool outputs in context, and explicitly warn the model about interrupted work.
2. **Atomic turn rollback (strictly for pre-execution, pre-commit aborts).** If the interruption arrived *while streaming* the assistant response—before any client tool was dispatched, before any partial assistant output was committed to the user, and before any provider-hosted tool work began—the runtime can discard the incomplete assistant turn entirely and treat the steering message as a fresh user turn. Rollback is unsafe once a tool has started executing, provider-hosted work has begun, or partial text has been rendered to the user as committed state, because erasing it creates amnesia about actions the user already saw or side effects that may have landed.

**Strategy by interrupt point:**

- **During model streaming, before any tool dispatch:** *Recommended strategy:* Atomic turn rollback **only** if no partial text was committed to the user and no provider-hosted tool work started; otherwise commit the already-shown partial text cleanly while stripping any truncated `tool_use` / `function_call` blocks. *Why:* Avoids polluting context with broken JSON arguments without erasing output the user already saw or provider-hosted work that already began.
- **After `tool_use` / `function_call` emitted, before tool starts:** *Recommended strategy:* Synthesized tombstone (`NOT_EXECUTED: skipped due to user interrupt`). *Why:* Preserves assistant reasoning while proving the tool never crossed the execution boundary.
- **Mid-execution of read-only tool:** *Recommended strategy:* Synthesized tombstone (`INTERRUPTED: cancelled before completion`). *Why:* Cleanly closes provider pairing; safe for the model to re-run if still needed.
- **Mid-execution of mutating tool:** *Recommended strategy:* Synthesized tombstone (`INTERRUPTED: outcome UNKNOWN`). *Why:* Closes provider pairing while preventing blind duplicate retries of potentially committed side effects.
- **Parallel batch (some finished, some running):** *Recommended strategy:* Real results for finished client calls plus tombstones for aborted or skipped client calls (deferring steering text if an Anthropic `server_tool_use` is still unsettled). *Why:* Retains already-paid work and satisfies all-or-nothing batch pairing.

## 3. In-Flight Side-Effect Boundaries and OS Process-Group Teardown

Transcript repair solves the API schema problem, but it does not undo reality. OpenAI's steering documentation states the boundary plainly: *"Steering does not rewrite output already sent to your application, undo earlier actions, or cancel tools that have already started."* [LangGraph's interrupts guide](https://docs.langchain.com/oss/python/langgraph/interrupts) highlights the complementary hazard in checkpointed graphs: because resuming from `interrupt()` re-executes the containing node from its beginning, any side effects placed *before* `interrupt()` will replay unless they are idempotent or isolated in separate nodes—and after a long pause, the runtime must re-read external state (prices, inventory, branch HEAD, policy) rather than assuming pre-pause observations remain valid.

### Classifying tools by cancellation safety

A production tool executor should classify every registered tool along its side-effect boundary rather than treating all tools identically during an interrupt:

- **Tier 1 — Pure / read-only tools** (file reads, grep, web search, `SELECT` queries): Safe to abort immediately via `AbortSignal` or process kill and mark as cancelled.
- **Tier 2 — Idempotent vs. compensatable tools** (distinguish the two):
  - *Downstream-idempotent tools* (for example, upserts or APIs that enforce a caller-supplied idempotency key on the server, or builds isolated in disposable staging directories): Safe to abort and later retry with the same key **only** when the downstream resource actually deduplicates on that key—merely recording a key locally in the agent runtime does not prove a retry is safe.
  - *Compensatable tools* (for example, Temporal Saga activities that pair a mutation with an explicit undo action): Having a compensation handler does **not** make blind retries safe; after an interrupt, the runtime must reconcile whether the original action committed and either run compensation or wait for cleanup before retrying, because a compensating action can otherwise overlap with an activity that is still running.
- **Tier 3 — Non-idempotent mutating tools** (sending emails/messages, `POST`ing orders, `git push`, running arbitrary shell commands): Once dispatched past the network or OS boundary, cancellation can only *request* termination—it cannot prove the mutation did not commit.

Temporal's [`ActivityCancellationType`](https://docs.temporal.io/develop/typescript/workflows/cancellation) formalizes this exact trade-off for long-running work:

- **`TRY_CANCEL`:** Request cancellation and let the orchestrator proceed immediately while the activity winds down on its next [heartbeat](https://docs.temporal.io/encyclopedia/detecting-activity-failures).
- **`WAIT_CANCELLATION_COMPLETED`:** Hold the orchestrator until the activity explicitly acknowledges cancellation or finishes cleanup—essential when the next step would otherwise race with the old tool's writes to the same workspace or database.
- **`ABANDON`:** Stop waiting immediately without signalling the underlying work.

In agent runtimes, mutating workspace tools (file editors, shell commands, git operations) almost always need **`WAIT_CANCELLATION_COMPLETED` with a bounded timeout**: starting the next agent turn while the previous turn's shell command is still writing files in the same repository guarantees workspace corruption.

### OS subprocess-group teardown (`SIGTERM` → `SIGKILL`)

In coding and operations agents, the most common leak during interruption is a subprocess tree. A tool invokes `/bin/sh -c "npm test"` or `pytest`, which spawns worker processes. Calling `child.kill()` in Node.js (or `proc.terminate()` in Python) signals **only the direct child PID**—the shell exits while its grandchildren keep running as orphans, holding file locks, ports, or GPU memory.

On POSIX systems, the standard defense documented in [Node.js `child_process`](https://nodejs.org/api/child_process.html) is **process-group isolation**:

1. **Spawn each tool in its own process group.** Pass `{ detached: true }` to `child_process.spawn` (calling `setsid`/`setpgid` under the hood) so the child becomes the leader of a new process group whose PGID equals `child.pid`. (In Python, use `start_new_session=True`.) Note the scope limit: a process group only covers members that remain in that PGID. A descendant that calls `setsid()` or `setpgid()` to start its own session or group escapes `-pgid` signaling; guaranteeing containment for arbitrary untrusted subprocess trees requires OS-level isolation such as a dedicated cgroup (`cgroup.kill`) or PID/mount namespace.
2. **Wire `AbortSignal` to group escalation and verify group exit—never assume `SIGKILL` succeeded.** Passing `signal` directly to `spawn` only signals the direct child PID. Instead, listen on the `AbortSignal`, signal the **negative PID** (`-pgid`) to address the entire process group, and wait until the **actual group members** are confirmed gone (reaping the direct child so a zombie leader does not mask exit, and checking `process.kill(-pgid, 0)` returns `ESRCH` rather than watching only the leader PID, because grandchildren that inherited the PGID may still be writing after the leader exits). Check the result of the post-`SIGKILL` wait explicitly and return `"timed_out"` if teardown cannot be confirmed:
   ```typescript
   async function terminateProcessGroup(
     pgid: number,
     waitForGroupGone: (pgid: number, timeoutMs: number) => Promise<boolean>,
     graceMs = 3000,
     killWaitMs = 1000
   ): Promise<"exited" | "killed" | "timed_out"> {
     const signalGroup = (sig: NodeJS.Signals) => {
       try {
         process.kill(-pgid, sig);
       } catch (err: any) {
         if (err?.code !== "ESRCH") throw err; // ESRCH: group already gone
       }
     };

     signalGroup("SIGTERM");
     if (await waitForGroupGone(pgid, graceMs)) return "exited";

     signalGroup("SIGKILL");
     if (await waitForGroupGone(pgid, killWaitMs)) return "killed";

     // Process group still alive (e.g., uninterruptible D-state I/O) or unconfirmed.
     // Caller must NOT release the workspace lock for the next turn.
     return "timed_out";
   }
   ```
   When `terminateProcessGroup()` returns `"timed_out"` (unknown teardown state), the runtime must **quarantine the resource**: block further mutating turns against the same workspace/database until a background reaper confirms exit, or route the next turn into a fresh isolated workspace.
3. **Handle `ESRCH` and close stdio descriptors.** Always ignore `ESRCH` (the group may have exited naturally right before the signal arrived), and destroy/unpipe `stdout`/`stderr` streams after teardown so a detached grandchild holding an inherited pipe FD cannot keep the parent's `close` event hanging indefinitely.
4. **Record bounded, sanitized partial output as untrusted tool data.** Capturing the trailing bytes of `stdout`/`stderr` emitted before `SIGTERM` can help the model see *where* a command stopped, but per Anthropic's [tool output boundary](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls), command output remains **untrusted tool data**: cap its length, redact secrets/credentials before attaching it, keep it strictly inside the `tool_result` / `function_call_output` payload (never promote it into system prompts or plain user text), and never allow it to carry user control instructions.

## 4. Ordering, Coalescing, and Generation/Sequence Fencing

Even with valid transcripts and clean process teardown, asynchronous agent runtimes suffer from a subtler class of bugs: **temporal races** between user inputs, provider streams, and tool completions.

### Burst coalescing and control-plane priority

Humans rarely type a single perfectly formed steering message. In interactive chat or IDE interfaces, a user often sends three rapid messages in four seconds ("wait", "don't touch auth.ts", "only update the billing handler"). If the runtime triggers a new model turn for each message individually, it wastes tokens and thrashes tool state.

Production runtimes separate the ingress queue into two lanes:

- **Control lane (preemptive):** Explicit stop/abort commands bypass the message queue immediately and transition the runtime into `DRAINING_INTERRUPT`.
- **Steering lane (coalesced):** Non-abort user messages arriving while a turn is active are buffered in FIFO order. At the next safe injection boundary (between tool steps, or after an interrupt finishes draining), the runtime drains *all* buffered steering messages atomically and merges them—preserving arrival order—into a single user turn.

### Why monotonic generation fencing beats wall-clock timestamps

Suppose Turn 4 is executing a slow HTTP tool call. At `t = 10.000s`, the user interrupts Turn 4 and steers the agent into Turn 5. At `t = 10.120s`, the HTTP client's promise from Turn 4 finally rejects or resolves, or a buffered WebSocket delta from the cancelled provider stream fires its event listener. If the handler mutates shared session state without checking whether it still owns the active turn, Turn 4's zombie callback corrupts Turn 5.

Wall-clock timestamps (`event.timestamp < interruptTime`) are a brittle guard against this race: clock adjustments (NTP), event-loop stalls, GC pauses, and sub-millisecond ties can make a stale callback carry a timestamp newer than the interrupt.

The distributed-systems solution—popularized by Martin Kleppmann's analysis of [fencing tokens](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)—translates directly to single-process and distributed agent runtimes, with three essential caveats:

- Maintain a **monotonically increasing `generationId`** (an integer incremented atomically on every new turn and every interrupt transition) plus an optional per-generation `seq` counter for ordered stream frames.
- Stamp every outbound provider request, `AbortController`, tool invocation (`operationId`), timer, and queued UI update with the `generationId` under which it was created.
- **Close the dispatch-to-handle registration gap.** Recording `DISPATCHED_UNKNOWN` before spawning a subprocess does not by itself prevent a race: if a task records `DISPATCHED_UNKNOWN` and yields before `spawn()` runs, `DRAINING_INTERRUPT` can observe an empty writer table, finish draining, and leave the old task free to spawn a writer into the next turn's workspace. Close this window in one of two ways: (1) execute the `generationId`/abort check, `spawn()`, and writer-handle (`pgid` / isolation-unit) registration inside a single critical section serialized with interruption so no drain can complete mid-launch, or (2) record a revocable **dispatch reservation** before entering the launch path and require `DRAINING_INTERRUPT` to wait until every pending reservation resolves to either `NOT_EXECUTED` (aborted before launch), a killable writer handle (which is then torn down), or timeout quarantine. On external network paths, draw the same boundary between a revocable pre-send reservation and `DISPATCHED_UNKNOWN` once the request crosses the outbound send boundary.
- **Separate active-turn mutation from post-interrupt cleanup and audit reconciliation.** Unconditionally discarding stale callbacks loses late teardown confirmations (needed to lift a workspace quarantine after a teardown timeout) and late external commit receipts (needed for audit logs or Saga reconciliation). Instead, fence stale callbacks out of **active turn state**, while routing late completions and teardown notices to an archive keyed by the old `operationId`. Crucially, lifting a workspace quarantine requires **whole process-group or isolation-unit exit confirmation** (`process_group_exited` / `isolation_unit_exited`), never a generic single-PID `process_exited` event (which can fire for a group leader while grandchildren are still writing):
  ```typescript
  if (event.generationId !== session.currentGenerationId) {
    // Never mutate the active turn's transcript, tool loop, or UI stream.
    // Still archive late group/unit teardown confirmations or external receipts by operationId.
    if (
      event.kind === "process_group_exited" ||
      event.kind === "isolation_unit_exited" ||
      event.kind === "external_receipt"
    ) {
      auditReconciler.recordLateOutcome(event.operationId, event);
    }
    return;
  }
  ```
- **Advance the fence durably before declaring an interrupt effective.** Kleppmann's highest-seen-token rule (`writeGen < highestAccepted`) alone has a pre-arrival window: if storage has accepted generation 4, the runtime bumps `currentGenerationId` to 5 only in memory, and an already-queued generation-4 write reaches storage *before* any generation-5 request arrives, `4 < 4` is false and the stale write still commits. To close this window for asynchronous persistence or multi-instance writers, **atomically advance the authoritative `current_generation` in storage (or have the target resource acknowledge the new fence) before declaring the interrupt active**, and have every active-state write verify `writeGen === current_generation` inside the same transaction. If persisting the new generation fails, fail closed: keep the session paused and do not treat an in-memory increment as an effective interrupt fence.

Because `generationId` is strictly monotonic, durably advanced at the authoritative store before the interrupt takes effect, and enforced at commit time, a delayed callback or in-flight write from generation `N` can *never* overwrite state belonging to generation `N + 1`—while late group/unit teardown confirmations and external receipts are still preserved for cleanup and reconciliation.

### Reconciling ephemeral connection state

When using stateful provider transports like OpenAI's WebSocket steering, remember that queued steers are **connection-scoped**. As OpenAI's [Mid-turn steering](https://developers.openai.com/api/docs/guides/steering) documentation explicitly notes, *"Queued steering input exists only on the current connection; it isn’t stored with the original response."* Clients must track every submitted steer by its `steer.id` (and local `generationId`), watch for `response.steer.failed`, and—after any WebSocket disconnect—reconcile local steer records against persisted response history before deciding whether to replay them.

## 5. Reference Architecture: A Production Interruption & Steering State Machine

Bringing these invariants together yields a five-state runtime contract that handles soft steering, graceful interruption, and hard termination without race conditions:

```text
                       user message
           ┌─────────────────────────────────┐
           ▼                                 │
      ┌─────────┐    dispatch turn      ┌──────────────────┐
      │  IDLE   │ ────────────────────► │ STREAMING_MODEL  │◄───────────────┐
      └─────────┘                       └──────────────────┘                │
           ▲                               │     │        │                 │
           │ done (no tools,               │     │        │ done (no tools, │
           │ steer queue empty)            │     │        │ steers queued)  │
           │                               │     │        └──────┐          │
           │                      tool_use │     │ graceful      │          │
           │                               ▼     │ interrupt /   │          │
           │                       ┌────────────────┐ hard term  │          │
           │                       │ EXECUTING_TOOLS│     │      │          │
           │                       └────────────────┘     │      │          │
           │                         │            │       │      │          │
           │          tools finished │            │       ▼      │          │
           │          (continue loop │   graceful/│ ┌────────────────────┐  │
           │           + drain steer │   hard stop│ │ DRAINING_INTERRUPT │  │
           │           queue if any) │            └►│ (abort + PGID/     │  │
           │                         │              │  quarantine check) │  │
           │                         │              └────────────────────┘  │
           │                         │                        │             │
           │                         │                        ▼             │
           │                         │              ┌────────────────────┐  │
           │                         └─────────────►│    RECONCILING     │◄─┘
           │                                        │ (pair tool_results,│
           └────────────────────────────────────────┤  coalesce steers,  │
             interrupted with no steers queued      │  persist w/ fence) │
             (or workspace quarantined)             └─────────┬──────────┘
                                                              │
                     tool results submitted (even w/o steer)  │
                     OR queued steers drained                 │
                     (unless workspace quarantined) ──────────┘
```

**State transitions (mobile-friendly summary):**

- **`IDLE` → `STREAMING_MODEL`:** A new user message dispatches a turn after durably advancing `currentGenerationId`.
- **`STREAMING_MODEL` → `IDLE`:** Model finishes normally with no tool calls and an empty steering queue.
- **`STREAMING_MODEL` → `RECONCILING`:** Model finishes normally with no tool calls, but one or more soft steers are queued; `RECONCILING` coalesces the steers and loops back to `STREAMING_MODEL`.
- **`STREAMING_MODEL` → `EXECUTING_TOOLS`:** Model emits client `tool_use` / `function_call` blocks; each tool enters a revocable dispatch reservation serialized with interruption, transitioning to `DISPATCHED_UNKNOWN` with a registered writer handle (or outbound send boundary) only if the generation is still active.
- **`STREAMING_MODEL` / `EXECUTING_TOOLS` → `DRAINING_INTERRUPT`:** Graceful interruption (cooperative `SIGTERM` → grace window → `SIGKILL` escalation) or hard termination (immediate `SIGKILL`, no cooperative wait) first durably advances `currentGenerationId` in authoritative storage (halting/pausing if persistence fails), aborts the stream, drains all pending dispatch reservations, and tears down every registered writer handle.
- **`EXECUTING_TOOLS` → `RECONCILING`:** Tools finish normally; `RECONCILING` persists tool results (and drains any queued soft steers) and loops back to `STREAMING_MODEL` **even when no steer is queued** to continue the normal tool loop.
- **`DRAINING_INTERRUPT` → `RECONCILING`:** Teardown either confirms whole-group/unit exit (`exited` / `killed`) or times out (`timed_out`, quarantining the workspace until a late `process_group_exited` / `isolation_unit_exited` confirmation arrives).
- **`RECONCILING` → `STREAMING_MODEL` or `IDLE`:** After verifying provider pairing invariants and persisting under the active `current_generation` transaction check, the runtime loops to `STREAMING_MODEL` if normal tool results are ready or queued steers remain (and the workspace is not quarantined); otherwise it returns to `IDLE` (or holds mutating turns until quarantine clears).

### Core invariants of the state machine

1. **Durably fenced generation transitions with separate audit archival.** Every transition into `DRAINING_INTERRUPT` or a new `STREAMING_MODEL` turn atomically advances `current_generation` in the authoritative store (failing closed and pausing the session if persistence fails) before declaring the interrupt active and aborting the previous generation's `AbortController`. Every active-state write checks `writeGen === current_generation` inside the same storage transaction so an in-flight stale write arriving ahead of the next turn cannot slip through, while late `process_group_exited` / `isolation_unit_exited` confirmations and `external_receipt` records are still archived by `operationId` for cleanup and reconciliation.
2. **Soft steer does not enter `DRAINING_INTERRUPT`.** A soft steering message arriving in `STREAMING_MODEL` or `EXECUTING_TOOLS` is appended to the steering queue (or forwarded via provider-native `response.steer` where supported). When the model finishes with no tools but steers are queued—or after `EXECUTING_TOOLS` finishes its current step—`RECONCILING` drains and coalesces the steering queue and injects the combined steering context into the next `STREAMING_MODEL` turn (respecting provider batch rules such as Anthropic's mixed server/client tool restriction).
3. **Graceful interruption drains with escalation; hard termination stops immediately; both serialize with launch and gate on confirmed group/unit exit.** In `DRAINING_INTERRUPT`, the runtime first drains every pending dispatch reservation (serialized with `spawn()` and handle registration so no reserved task can launch a late writer after drain completes). For every active writer handle, a **graceful interruption** aborts the provider stream, sends `SIGTERM` to each subprocess group (`-pgid`), waits up to the configured grace window, and escalates to `SIGKILL` for survivors; a **hard termination** skips cooperative cleanup and issues `SIGKILL` immediately. In either mode, the runtime **never** starts a new mutating turn on the same resource unless whole-group (or isolation-unit) exit is confirmed—if `terminateProcessGroup()` returns `"timed_out"`, the workspace is quarantined (blocking further writes or routing to a fresh isolated workspace) until a late `process_group_exited` / `isolation_unit_exited` confirmation arrives.
4. **Reconciliation enforces schema validity before persistence.** `RECONCILING` inspects the uncommitted turn: if client tool calls were emitted, it pairs every `tool_use_id` / `call_id` with either its real result (if completed cleanly before the fence) or a synthesized tombstone carrying explicit `NOT_EXECUTED` or `UNKNOWN` side-effect semantics (with any trailing output bounded, redacted, and kept strictly as untrusted tool data). Only after the transcript passes the provider's pairing invariant is it persisted to durable storage with the current `generationId` fencing token.
5. **Re-validate external state after long pauses.** If a session pauses in `IDLE` or at a human-in-the-loop approval gate (as in LangGraph `interrupt()`), the runtime treats pre-pause observations as stale and prompts or forces the agent to re-read mutable external state before executing Tier 3 mutations.

Long-running agents earn operator trust not by never making mistakes, but by responding to course corrections predictably. Treating interruption as a first-class state machine—with strict transcript pairing, honest unknown-outcome reporting, process-group teardown, and monotonic generation fencing—turns mid-run steering from a fragile UI button into a reliable control plane.

## References

- Anthropic — [Handle tool calls (`tool_use`, `tool_result`, and `is_error`)](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)
- Anthropic — [Claude Agent SDK: Send messages to a running agent (Streaming input and `interrupt()`)](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)
- OpenAI — [Responses API: Mid-turn steering (`response.steer`, `response.steer.pending`)](https://developers.openai.com/api/docs/guides/steering)
- OpenAI — [Responses API: Background mode and cancellation](https://developers.openai.com/api/docs/guides/background)
- LangGraph — [Interrupts (`interrupt()`, `Command(resume=...)`, and side-effect idempotency)](https://docs.langchain.com/oss/python/langgraph/interrupts)
- Temporal — [Workflow and Activity Cancellation (TypeScript SDK)](https://docs.temporal.io/develop/typescript/workflows/cancellation)
- Temporal — [Detecting Activity Failures and Heartbeats](https://docs.temporal.io/encyclopedia/detecting-activity-failures)
- Node.js Documentation — [`child_process` (`detached`, process groups, and `AbortSignal`)](https://nodejs.org/api/child_process.html)
- Martin Kleppmann — [How to do distributed locking (Fencing tokens and monotonic counters)](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
