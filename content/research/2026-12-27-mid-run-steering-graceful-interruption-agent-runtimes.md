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
2. **Graceful interruption (halt current step, preserve session):** The agent is heading down the wrong path (for example, running a slow test suite against the wrong directory). The runtime aborts the active model stream or tool execution, reconciles the transcript cleanly, and keeps the session open for immediate redirection.
3. **Hard termination (immediate stop):** A runaway loop, misbehaving subprocess, or emergency stop requires tearing down execution immediately without waiting for cooperative cleanup.

Modern agent APIs and durable execution engines explicitly distinguish these modes:

- **OpenAI Responses API (`response.steer` vs. `cancel`).** Over WebSockets, the Responses API exposes [`response.steer`](https://developers.openai.com/api/docs/guides/steering) for mid-turn redirection. Sending `response.steer` returns `response.steer.accepted`, which means the input is *queued*—not yet acted upon. The server finishes the current output item and any hosted tool work already running, ends the original response with `response.incomplete` (`incomplete_details.reason: "steered"`), and automatically creates a continuation response incorporating the steering input. By contrast, cancelling an in-flight asynchronous job uses [`POST /v1/responses/{response_id}/cancel`](https://developers.openai.com/api/docs/guides/background) (idempotent for `background: true` responses; synchronous requests are cancelled by closing the connection).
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

- **Anthropic Messages API:** When Claude responds with `stop_reason: "tool_use"`, the assistant message contains one or more `tool_use` blocks, each with a unique `id`. As documented in Anthropic's [Handle tool calls](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls) guide, the next request must preserve the assistant's `content` unchanged and follow it immediately with a `role: "user"` message containing one `tool_result` block (referencing the exact `tool_use_id`) for **every** `tool_use` block in that assistant turn—even if execution failed. Failures are reported on the `tool_result` block with `"is_error": true` and an instructive error string. Inserting a plain text user message before closing out all pending `tool_use` IDs triggers a 400 validation error.
- **OpenAI Responses API:** Client tool invocations emit `function_call` output items identified by `call_id`, which must be answered with matching `function_call_output` items carrying the same `call_id`. Crucially, OpenAI's [Mid-turn steering](https://developers.openai.com/api/docs/guides/steering) protocol enforces this invariant even when a user steers mid-turn: if the original response finishes with a client `function_call`, the server does *not* auto-continue. Instead, it emits `response.steer.pending` with `reason: "waiting_for_required_input"` and a `required_input` array listing the expected `function_call_output` `call_id`s. Only when the client submits `response.create` with those tool outputs does the server implicitly prepend the queued steer and continue.

### Two reconciliation strategies: Tombstones vs. atomic rollback

When a user interrupts an agent while one or more tool calls are pending or executing, the runtime must leave the transcript valid before starting the next turn. Two strategies work reliably:

1. **Synthesized `tool_result` tombstones (default for in-flight tools).** Keep the assistant's `tool_use` turn in history and emit a `tool_result` block for every pending `tool_use_id` with `is_error: true` (Anthropic) or a structured error payload (OpenAI). If parallel tools were running, preserve the real outputs of any tools that already completed cleanly, and synthesize tombstones for the ones that were aborted or skipped:
   ```json
   {
     "type": "tool_result",
     "tool_use_id": "toolu_01A09q90qw90lq917835lq9",
     "is_error": true,
     "content": "INTERRUPTED_BY_USER: Execution was cancelled while in flight. Side-effect status is UNKNOWN; inspect external state before retrying."
   }
   ```
   Follow this immediately with the user's steering message (either as an additional text block in the same `user` turn where supported, or as the next turn once the pairing is closed). Tombstones preserve auditability, keep completed sibling tool outputs in context, and explicitly warn the model about interrupted work.
2. **Atomic turn rollback (strictly for pre-execution aborts).** If the interruption arrived *while streaming* the assistant response—before any tool was dispatched and before any partial assistant output was committed to the user—the runtime can discard the incomplete assistant turn entirely and treat the steering message as a fresh user turn. Rollback is unsafe once a tool has started executing or partial text has been rendered to the user as committed state, because erasing it creates amnesia about actions the user already saw or side effects that may have landed.

| Interrupt point | Recommended strategy | Why |
|---|---|---|
| During model streaming, before any tool dispatch | Atomic turn rollback (or commit partial text without incomplete `tool_use` blocks) | No side effects occurred; avoids polluting context with truncated JSON arguments |
| After `tool_use` emitted, before tool starts | Synthesized tombstone (`NOT_EXECUTED: skipped due to user interrupt`) | Preserves assistant reasoning while proving the tool never ran |
| Mid-execution of read-only tool | Synthesized tombstone (`INTERRUPTED: cancelled before completion`) | Cleanly closes pairing; safe for the model to re-run if still needed |
| Mid-execution of mutating tool | Synthesized tombstone (`INTERRUPTED: outcome UNKNOWN`) | Closes pairing while preventing blind duplicate retries |
| Parallel batch (some finished, some running) | Real results for finished calls + tombstones for aborted calls | Retains already-paid work and satisfies all-or-nothing batch pairing |

## 3. In-Flight Side-Effect Boundaries and OS Process-Group Teardown

Transcript repair solves the API schema problem, but it does not undo reality. OpenAI's steering documentation states the boundary plainly: *"Steering does not rewrite output already sent to your application, undo earlier actions, or cancel tools that have already started."* [LangGraph's interrupts guide](https://docs.langchain.com/oss/python/langgraph/interrupts) highlights the complementary hazard in checkpointed graphs: because resuming from `interrupt()` re-executes the containing node from its beginning, any side effects placed *before* `interrupt()` will replay unless they are idempotent or isolated in separate nodes—and after a long pause, the runtime must re-read external state (prices, inventory, branch HEAD, policy) rather than assuming pre-pause observations remain valid.

### Classifying tools by cancellation safety

A production tool executor should classify every registered tool along its side-effect boundary rather than treating all tools identically during an interrupt:

- **Tier 1 — Pure / read-only tools** (file reads, grep, web search, `SELECT` queries): Safe to abort immediately via `AbortSignal` or process kill and mark as cancelled.
- **Tier 2 — Idempotent or compensatable tools** (upserts with idempotency keys, staging builds in disposable directories, Temporal Saga activities): Safe to abort and later retry or compensate, provided the runtime tracks the idempotency key.
- **Tier 3 — Non-idempotent mutating tools** (sending emails/messages, `POST`ing orders, `git push`, running arbitrary shell commands): Once dispatched past the network or OS boundary, cancellation can only *request* termination—it cannot prove the mutation did not commit.

Temporal's [`ActivityCancellationType`](https://docs.temporal.io/develop/typescript/workflows/cancellation) formalizes this exact trade-off for long-running work:

- **`TRY_CANCEL`:** Request cancellation and let the orchestrator proceed immediately while the activity winds down on its next [heartbeat](https://docs.temporal.io/encyclopedia/detecting-activity-failures).
- **`WAIT_CANCELLATION_COMPLETED`:** Hold the orchestrator until the activity explicitly acknowledges cancellation or finishes cleanup—essential when the next step would otherwise race with the old tool's writes to the same workspace or database.
- **`ABANDON`:** Stop waiting immediately without signalling the underlying work.

In agent runtimes, mutating workspace tools (file editors, shell commands, git operations) almost always need **`WAIT_CANCELLATION_COMPLETED` with a bounded timeout**: starting the next agent turn while the previous turn's shell command is still writing files in the same repository guarantees workspace corruption.

### OS subprocess-group teardown (`SIGTERM` → `SIGKILL`)

In coding and operations agents, the most common leak during interruption is a subprocess tree. A tool invokes `/bin/sh -c "npm test"` or `pytest`, which spawns worker processes. Calling `child.kill()` in Node.js (or `proc.terminate()` in Python) signals **only the direct child PID**—the shell exits while its grandchildren keep running as orphans, holding file locks, ports, or GPU memory.

On POSIX systems, the standard defense documented in [Node.js `child_process`](https://nodejs.org/api/child_process.html) is **process-group isolation**:

1. **Spawn each tool in its own process group.** Pass `{ detached: true }` to `child_process.spawn` (calling `setsid`/`setpgid` under the hood) so the child becomes the leader of a new process group whose PGID equals `child.pid`. (In Python, use `start_new_session=True`.)
2. **Wire `AbortSignal` to group escalation, not single-PID kill.** Passing `signal` directly to `spawn` only signals the direct child PID. Instead, listen on the `AbortSignal` and signal the **negative PID** (`-child.pid`) to address the entire process group:
   ```typescript
   async function terminateProcessGroup(
     pid: number,
     graceMs = 3000
   ): Promise<"exited" | "killed"> {
     const signalGroup = (sig: NodeJS.Signals) => {
       try {
         process.kill(-pid, sig);
       } catch (err: any) {
         if (err?.code !== "ESRCH") throw err; // ESRCH: group already gone
       }
     };

     signalGroup("SIGTERM");
     const exitedCleanly = await waitForExitOrTimeout(pid, graceMs);
     if (exitedCleanly) return "exited";

     signalGroup("SIGKILL");
     await waitForExitOrTimeout(pid, 1000);
     return "killed";
   }
   ```
3. **Handle `ESRCH` and close stdio descriptors.** Always ignore `ESRCH` (the group may have exited naturally right before the signal arrived), and destroy/unpipe `stdout`/`stderr` streams after teardown so a detached grandchild holding an inherited pipe FD cannot keep the parent's `close` event hanging indefinitely.
4. **Record partial output and unknown outcome.** Capture the last N kilobytes of `stdout`/`stderr` emitted before `SIGTERM` and include them in the interrupted `tool_result` tombstone so the agent sees *where* the command stopped.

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

The distributed-systems solution—popularized by Martin Kleppmann's analysis of [fencing tokens](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)—translates directly to single-process and distributed agent runtimes:

- Maintain a **monotonically increasing `generationId`** (an integer incremented atomically on every new turn and every interrupt transition) plus an optional per-generation `seq` counter for ordered stream frames.
- Stamp every outbound provider request, `AbortController`, tool invocation, timer, and queued UI update with the `generationId` under which it was created.
- At every state-mutation boundary (appending a token delta, recording a tool result, emitting a UI event, advancing the loop), enforce the fencing check:
  ```typescript
  if (event.generationId !== session.currentGenerationId) {
    logger.debug("Dropped stale event", {
      eventGen: event.generationId,
      currentGen: session.currentGenerationId,
      kind: event.kind,
    });
    return;
  }
  ```

Because `generationId` is strictly monotonic and checked at the exact point of state commitment, a delayed callback from generation `N` can *never* overwrite state belonging to generation `N + 1`—regardless of network jitter, GC pauses, or clock skew.

### Reconciling ephemeral connection state

When using stateful provider transports like OpenAI's WebSocket steering, remember that queued steers are **connection-scoped**. As OpenAI's [Mid-turn steering](https://developers.openai.com/api/docs/guides/steering) documentation explicitly notes, *"Queued steering input exists only on the current connection; it isn't stored with the original response."* Clients must track every submitted steer by its `steer.id` (and local `generationId`), watch for `response.steer.failed`, and—after any WebSocket disconnect—reconcile local steer records against persisted response history before deciding whether to replay them.

## 5. Reference Architecture: A Production Interruption & Steering State Machine

Bringing these invariants together yields a five-state runtime contract that handles soft steering, graceful interruption, and hard abort without race conditions:

```text
                       user message
           ┌─────────────────────────────────┐
           ▼                                 │
      ┌─────────┐    dispatch turn      ┌──────────────────┐
      │  IDLE   │ ────────────────────► │ STREAMING_MODEL  │
      └─────────┘                       └──────────────────┘
           ▲                               │            │
           │ done (no tools,               │ tool_use   │ hard interrupt /
           │ queue empty)                  ▼            │ fatal error
           │                       ┌────────────────┐   │
           │                       │ EXECUTING_TOOLS│   │
           │                       └────────────────┘   │
           │                         │            │     │
           │          tools finished │            │ hard interrupt
           │          (drain steer   │            ▼     ▼
           │           queue if any) │    ┌────────────────────┐
           │                         │    │ DRAINING_INTERRUPT │
           │                         │    │ (abort + PGID kill)│
           │                         │    └────────────────────┘
           │                         │              │
           │                         │              ▼
           │                         │    ┌────────────────────┐
           │                         └──► │    RECONCILING     │
           │                              │ (pair tool_results,│
           └──────────────────────────────┤  coalesce steers,  │
             next turn if steers queued   │  persist history)  │
             (loops to STREAMING_MODEL)   └────────────────────┘
```

### Core invariants of the state machine

1. **Single-writer generation transitions.** Every transition into `DRAINING_INTERRUPT` or a new `STREAMING_MODEL` turn atomically increments `currentGenerationId` and aborts the previous generation's `AbortController`. All async callbacks from earlier generations are fenced out before touching session state.
2. **Soft steer does not enter `DRAINING_INTERRUPT`.** A soft steering message arriving in `STREAMING_MODEL` or `EXECUTING_TOOLS` is appended to the steering queue (or forwarded via provider-native `response.steer` where supported). In `EXECUTING_TOOLS`, the runtime finishes the current atomic step, drains and coalesces the steering queue in `RECONCILING`, and injects the combined steering context into the next `STREAMING_MODEL` turn.
3. **Hard interrupt always drains before reconciling.** Entering `DRAINING_INTERRUPT` aborts the provider stream, sends `SIGTERM` to every active subprocess group (`-pgid`), waits up to the configured grace window, and escalates to `SIGKILL` for survivors. The runtime **never** starts the next `STREAMING_MODEL` turn until `DRAINING_INTERRUPT` finishes reaping (or timing out) active workspace writers.
4. **Reconciliation enforces schema validity before persistence.** `RECONCILING` inspects the uncommitted turn: if tool calls were emitted, it pairs every `tool_use_id` / `call_id` with either its real result (if completed cleanly before the fence) or a synthesized tombstone carrying explicit `NOT_EXECUTED` or `UNKNOWN` side-effect semantics. Only after the transcript passes the provider's pairing invariant is it persisted to durable storage.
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
