---
date: "2026-12-10"
title: "When Tools Ask Back: Preventing MCP Elicitation Deadlocks in Headless AI Agent Runtimes"
description: "A protocol-level analysis of MCP server-to-client elicitation/create deadlocks in unattended AI agent runtimes, covering 2025-11-25 bidirectional nesting, 2026-07-28 Multi Round-Trip Requests (MRTR), TypeScript SDK timeout traps, reproducible Node.js stdio benchmarks, and defense-in-depth patterns."
tags: ["research", "mcp", "ai-agents", "elicitation", "json-rpc", "headless-agents", "concurrency", "architecture"]
---

## Executive Summary

Most Model Context Protocol (MCP) tool integrations assume a simple, unidirectional call shape: the agent calls `tools/call`, the server computes a result, and the RPC returns. **MCP Elicitation** (`elicitation/create`) inverts that control flow. Mid-way through handling a `tools/call` (or another client request), an MCP server can pause execution and ask the *client* to collect structured data via an in-band form (`mode: "form"`) or direct a human to an external browser flow (`mode: "url"`) (**Verified**, [MCP 2025-11-25 Elicitation Specification](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)).

In an interactive desktop IDE or chat UI, a modal dialog appears, the user clicks Submit or Cancel, and the nested RPC unwinds cleanly. In a **headless, unattended, or messaging-bridged AI agent runtime**—a daemonized agent host, CI worker, cron-triggered workflow, or supervisor-managed runtime with no live modal UI—an unhandled or misconfigured `elicitation/create` turns a routine tool call into a **bidirectional JSON-RPC deadlock** that stalls the active turn, head-of-line blocks queued work, and can silently exhaust supervisor liveness budgets (**Inference**).

What primary-source protocol analysis and reproducible local measurements establish:

- **Bidirectional nesting turns missing UIs into head-of-line stalls.** In our reproducible Node.js v24.23.0 `stdio` JSON-RPC 2.0 micro-experiment (**Measured**, Section 3), a headless client that advertised `capabilities.elicitation: { form: {} }` without an active UI responder stalled `tools/call` for the entire **1,501.14 ms** test timeout window (positive control A) and delayed a queued 15.91 ms independent tool call to **1,517.18 ms** end-to-end. By contrast, omitting the capability on a spec-compliant server failed fast in **0.36 ms**, and a defensive `-32602` interceptor against a non-compliant server unblocked execution in **0.71 ms**.
- **Progress notifications can defeat per-request timeouts indefinitely.** In the official MCP TypeScript SDK, `DEFAULT_REQUEST_TIMEOUT_MSEC` is **60,000 ms** (`60_000`), and `RequestOptions` exposes `resetTimeoutOnProgress` alongside `maxTotalTimeout`—which is unbounded if omitted (**Verified**, [MCP TypeScript SDK `protocol.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/core-internal/src/shared/protocol.ts)). In positive control B (**Measured**), a server emitting `notifications/progress` every 150 ms kept a deadlocked elicitation alive past a 400 ms per-request timeout across **9 progress ticks** until an explicit 1,500 ms `maxTotalTimeout` cap terminated it at **1,500.31 ms**.
- **Capability omission is mandatory, not optional—and requires a defensive fallback.** Both `2025-11-25` and `2026-07-28` mandate that servers **MUST NOT** send elicitation requests with modes not declared by the client, and `2025-11-25` mandates that clients return JSON-RPC `-32602` (`Invalid params`) if a server violates that rule (**Verified**). Headless runtimes must treat truthful capability omission as layer 1 and an immediate deterministic error/cancel handler as layer 2 (**Inference**).
- **MCP `2026-07-28` eliminates nested server-to-client requests—but does not eliminate all blocking.** The `2026-07-28` specification replaces server-initiated requests with **Multi Round-Trip Requests (MRTR, SEP-2322)**: servers return an `InputRequiredResult` (`resultType: "input_required"`) with `inputRequests` and opaque `requestState`, immediately closing the initial RPC (**Verified**, [MCP 2026-07-28 MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)). In our MRTR experiment (**Measured**), the pause leg returned in **0.25 ms**, an independent tool ran immediately in **15.58 ms** with zero head-of-line blocking, and the retried leg completed in **0.53 ms** after an asynchronous 150 ms out-of-band human reply. However, deployed ecosystems remain mixed-era (`2025-11-25` servers persist), and even `2026-07-28` notes that URL-mode retry legs may still block server-side until out-of-band completion (**Verified**).

**Evidence labels used in this article:** **Verified** denotes protocol rules, error codes, and SDK defaults checked directly against the cited official MCP specifications and TypeScript SDK source code; **Measured** denotes quantitative results from our reproducible Node.js v24.23.0 `stdio` micro-experiment in Section 3; **Inference** denotes architectural synthesis and engineering recommendations derived from those facts.

---

## 1. The Inversion of Control: How MCP Elicitation Works on the Wire

### 1.1 Form Mode vs. URL Mode

MCP Elicitation lets servers gather additional information or user consent dynamically instead of requiring every possible parameter up front. In protocol revision `2025-11-25`, the specification defines two distinct modes (**Verified**, [MCP 2025-11-25 Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)):

1. **Form mode (`mode: "form"`, or omitted for backwards compatibility):**
   - Collects structured, **non-sensitive** data in-band through the client using a `requestedSchema` object restricted to flat JSON objects whose properties are strings (with optional `email`, `uri`, `date`, `date-time` formats), numbers/integers, booleans, or single-/multi-select enums. Complex nested objects and arbitrary arrays of objects are intentionally forbidden (**Verified**).
   - **Hard security rule:** Servers **MUST NOT** use form mode to request sensitive secrets such as passwords, API keys, access tokens, or payment credentials (**Verified**).
2. **URL mode (`mode: "url"`):**
   - Introduced in `2025-11-25` for sensitive out-of-band interactions—OAuth authorization, API key entry, or payment flows—whose inputs **must not** pass through the MCP client or LLM context (**Verified**).
   - Requires `url` (a valid URL) and, in `2025-11-25`, a unique `elicitationId`.
   - Clients **MUST NOT** pre-fetch the URL, **MUST NOT** open it without explicit user consent, **MUST** show the full URL, and **MUST** open it in a secure context where neither the client nor the LLM can inspect user inputs (**Verified**).

Both modes share a **three-action response model** (**Verified**):

| Response `action` | `content` field | Semantic meaning |
| --- | --- | --- |
| `"accept"` | Populated (form mode) or omitted (URL mode) | User explicitly approved and submitted data (form) or consented to open the external URL (URL—does **not** mean the out-of-band flow finished). |
| `"decline"` | Typically omitted | User explicitly rejected the request (e.g., clicked Decline / No). |
| `"cancel"` | Typically omitted | User dismissed without an explicit choice (e.g., closed dialog, pressed Escape, or browser failed to load). |

For URL mode in `2025-11-25`, two additional protocol mechanisms exist (**Verified**):

- **`URLElicitationRequiredError` (JSON-RPC error code `-32042`):** When a server cannot proceed without an out-of-band URL interaction, it **MAY** fail the request immediately with code `-32042` and a `data.elicitations` array of URL-mode elicitations that must complete before the client retries.
- **`notifications/elicitation/complete`:** An optional server-to-client notification carrying `elicitationId` once the out-of-band flow finishes. The spec explicitly warns that clients **SHOULD** still provide manual retry/cancel controls in case this notification never arrives (**Verified**).

### 1.2 Capability Negotiation Semantics

In MCP `2025-11-25`, clients declare elicitation support during the `initialize` handshake (**Verified**, [MCP 2025-11-25 Lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle); [Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)):

```json
{
  "capabilities": {
    "elicitation": {
      "form": {},
      "url": {}
    }
  }
}
```

Three subtle capability rules matter directly to headless runtimes (**Verified**):

1. **Empty object backwards compatibility:** Declaring `"elicitation": {}` is equivalent to declaring `{ "form": {} }` (form mode only). A client that initializes an empty `elicitation` object in a default config template has **accidentally opted into form-mode elicitation**.
2. **Server-side prohibition:** Servers **MUST NOT** send elicitation requests with modes not declared by the client. The official TypeScript SDK enforces this inside `Server.elicitInput()`, throwing `SdkErrorCode.CapabilityNotSupported` if `_clientCapabilities?.elicitation?.form` or `.url` is absent (**Verified**, [MCP TypeScript SDK `server.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/server/src/server/server.ts)).
3. **Client-side error contract:** If a server sends an `elicitation/create` request for a mode the client did not declare, the client **MUST** return JSON-RPC error `-32602` (`Invalid params`) (**Verified**, [MCP 2025-11-25 Elicitation — Error Handling](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)).

### 1.3 Bidirectional Nesting Across `stdio` and Streamable HTTP

In `2025-11-25`, elicitation is *nested* inside an active client-to-server request. The wire mechanics depend on the transport (**Verified**, [MCP 2025-11-25 Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)):

- **Over `stdio`:** Client and server exchange newline-delimited UTF-8 JSON-RPC messages over `stdin` and `stdout` (no embedded newlines). While `tools/call` (say `id: 1`) is in flight, the server writes an `elicitation/create` request (say `id: 1000`) to `stdout` and awaits the client's JSON-RPC response for `id: 1000` on `stdin` before writing the `tools/call` result for `id: 1`.
- **Over Streamable HTTP:** The client sends `tools/call` via HTTP `POST` with `Accept: application/json, text/event-stream`. To issue a nested `elicitation/create`, the server upgrades the POST response to `Content-Type: text/event-stream` (SSE) and emits the server-to-client `elicitation/create` JSON-RPC request on that SSE stream before sending the `tools/call` response. The client replies with a *separate* HTTP `POST` carrying the JSON-RPC response (which the server acknowledges with HTTP `202 Accepted` and an empty body), after which the server emits the final `tools/call` result on the original SSE stream (**Verified**).

```text
  Headless Agent (MCP Client)                     MCP Server (2025-11-25)
  ===========================                     =======================
               |                                             |
               |--- tools/call (id: 1) --------------------->|
               |    [Turn lock held; awaiting id: 1]         |
               |                                             | (needs user input)
               |<-- elicitation/create (id: 1000) -----------|
               |    [On stdout or POST SSE stream]           | [awaiting id: 1000]
               |                                             |
          (DEADLOCK)                                    (DEADLOCK)
     No interactive UI to                          Cannot finish id: 1
     resolve id: 1000                              until id: 1000 returns
```

This mutual dependency—client waiting on `id: 1`, server waiting on `id: 1000`—is the structural root of MCP elicitation deadlocks.

---

## 2. Why Headless AI Agent Runtimes Deadlock

Interactive coding assistants and desktop chat apps have a synchronous human sitting at the keyboard. Autonomous agent runtimes do not. Daemonized agent hosts, scheduled background workers, CI/CD review bots, and messaging-bridged agents (where a human might reply minutes or hours later over Slack, Telegram, or email—or not at all) violate the interactive-UI assumption in five distinct ways.

### 2.1 Failure Mode 1: False Capability Advertisement (Ghost UI Deadlock)

The most common failure occurs when a headless runtime reuses a shared MCP client wrapper or SDK preset originally configured for an interactive desktop app (**Inference**). The runtime sends `capabilities: { elicitation: { form: {} } }` (or `elicitation: {}`, which implies form mode (**Verified**)) during `initialize`, then either:

- parks `elicitation/create` on a UI callback queue that no frontend is connected to drain, or
- waits on a promise awaiting human approval over an asynchronous chat bridge while holding the MCP tool-call RPC open.

Because agent turn loops typically serialize tool execution within a session—and because a supervisor may treat a single stuck tool call as an active, non-idle turn—one unanswered elicitation blocks subsequent tool calls, health/maintenance turns, and inbound messages behind it (**Inference**).

### 2.2 Failure Mode 2: The 60-Second Default Cliff and Progress-Reset Livelock

In the official MCP TypeScript SDK (`packages/core-internal/src/shared/protocol.ts`), every outgoing RPC uses `DEFAULT_REQUEST_TIMEOUT_MSEC = 60_000` (60 seconds) unless overridden (**Verified**). Two failure patterns emerge at opposite ends of that knob:

1. **Silent 60-second stalls:** A headless agent hits a deadlocked elicitation, hangs silently for 60 seconds, throws `SdkErrorCode.RequestTimeout`, and—if the LLM treats the timeout as a transient error—**retries the exact same tool call**, burning minutes of wall-clock time and tokens in a retry loop (**Inference**).
2. **Progress-reset livelock:** `RequestOptions` provides `resetTimeoutOnProgress?: boolean` (default `false`) and `maxTotalTimeout?: number` (default `undefined`, meaning *"there is no maximum total timeout"*) (**Verified**, [MCP TypeScript SDK `protocol.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/core-internal/src/shared/protocol.ts)). When a client enables `resetTimeoutOnProgress: true` to accommodate legitimately slow tools (such as builds or deep searches) without also setting `maxTotalTimeout`, any MCP server that emits periodic `notifications/progress` keep-alives while awaiting an unanswered `elicitation/create` **resets the client's timeout forever**. The RPC never times out on its own.

### 2.3 Failure Mode 3: Non-Compliant Servers Ignoring Omitted Capabilities

Even when a headless client properly omits `capabilities.elicitation`, real-world third-party MCP servers do not always check client capabilities before emitting `elicitation/create` (**Inference**).

- In the official TypeScript SDK, an incoming request with no registered handler produces a JSON-RPC `-32601` (`Method not found`) error response (**Verified**, [MCP TypeScript SDK `protocol.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/core-internal/src/shared/protocol.ts)).
- However, lightweight custom MCP clients, JSON-RPC proxies, or adapters that only dispatch `id`-matched responses to `pendingRequests`—and ignore or log-and-drop unexpected inbound objects containing a `method` field—leave the server's `await elicitInput()` promise hanging forever until transport teardown (**Inference**).

### 2.4 Failure Mode 4: URL-Mode Out-of-Band Orphans and Identity Traps

URL-mode elicitation introduces a subtler trap. Even if a headless client responds `{ "action": "accept" }` after forwarding the URL to an operator over a messaging channel, the `2025-11-25` spec explicitly states:

> *"The response with `action: "accept"` indicates that the user has consented to the interaction. It does not mean that the interaction is complete."* (**Verified**, [MCP 2025-11-25 Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation))

If the server holds the `tools/call` open waiting for the out-of-band browser callback (instead of failing fast with `-32042` `URLElicitationRequiredError`), and the human never opens the link—or closes the browser tab halfway through OAuth—the tool call stalls until timeout. Furthermore, the spec highlights a **phishing / account-takeover risk** if an elicitation URL is forwarded to a different user than the one bound to the MCP authorization session: servers **MUST** verify that the browser user completing the URL flow matches the authenticated MCP user (`sub` claim) (**Verified**). Forwarding an elicitation URL blindly into a multi-user team chat channel violates that trust boundary (**Inference**).

### 2.5 Failure Mode 5: `tasks/result` Blocking and Streamable HTTP Disconnect Semantics

Two subtle clauses in the `2025-11-25` specification can surprise engineers who assume "async tasks" or "closing the HTTP socket" automatically solves deadlocks (**Verified**):

1. **`tasks/result` blocks on `input_required`:** In `2025-11-25` experimental Tasks, when a task transitions to `input_required`, the spec says the requestor **SHOULD** preemptively call `tasks/result`, and the receiver **MUST** block the `tasks/result` response until the task reaches a terminal state (`completed`, `failed`, or `cancelled`) (**Verified**, [MCP 2025-11-25 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)). Calling `tasks/result` from a headless client that cannot answer the nested elicitation re-creates the exact same blocking stall!
2. **Dropping an SSE stream is not cancellation:** In Streamable HTTP, *"Disconnection **SHOULD NOT** be interpreted as the client cancelling its request. To cancel, the client **SHOULD** explicitly send an MCP `CancelledNotification`."* (**Verified**, [MCP 2025-11-25 Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)). Simply aborting an HTTP connection without sending `notifications/cancelled` (or `tasks/cancel` for task-augmented requests) can leave the remote server holding locks or pending elicitation state (**Verified**, [MCP 2025-11-25 Cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)).

---

## 3. Reproducible Micro-Experiment: Measuring Deadlocks, Progress Livelocks, and Mitigations

To verify these failure modes and mitigations empirically rather than relying on spec prose alone, we ran a self-contained Node.js v24.23.0 micro-experiment using real child-process `stdio` pipes (`node:child_process` `spawn`) exchanging newline-delimited JSON-RPC 2.0 messages across six scenarios (**Measured**).

### 3.1 Experimental Controls and Setup

- **Runtime:** Node.js `v24.23.0` on Linux, local `stdio` subprocess transport.
- **Negative control (`negative_control_healthy_tool`):** A non-interactive tool (`health_ping`) that replies after a 15 ms timer, proving the framing, timeout machinery, and subprocess harness produce zero false-positive timeouts.
- **Positive control A (`positive_control_deadlock_no_ui`):** Known-bad deadlock configuration—headless client declares `capabilities.elicitation: { form: {} }` with an unresolved UI promise, calling `deploy_with_elicitation` under a 1,500 ms request timeout, followed by a queued `health_ping` in a serialized turn loop to measure head-of-line blocking.
- **Positive control B (`positive_control_progress_reset_livelock`):** Known-bad livelock configuration—400 ms per-request timeout with `resetTimeoutOnProgress: true` while the server emits `notifications/progress` every 150 ms during an unanswered `elicitation/create`, guarded by a 1,500 ms `maxTotalTimeout` watchdog so the experiment terminates deterministically.
- **Mitigation 1 (`mitigation_capability_omitted_fast_fail`):** Headless client omits `capabilities.elicitation`; spec-compliant server checks capabilities and returns a structured tool error (`isError: true`) immediately.
- **Mitigation 2 (`mitigation_defensive_interceptor_invalid_params`):** Non-compliant server ignores omitted capabilities and emits `elicitation/create` anyway; client's defensive handler immediately returns JSON-RPC `-32602` (`Invalid params`).
- **Mitigation 3 (`mitigation_mrtr_nonblocking_async_resume`):** `2026-07-28` MRTR pattern (`resultType: "input_required"` + opaque `requestState`), followed immediately by an interleaved `health_ping`, a simulated 150 ms asynchronous out-of-band human reply, and a retried `tools/call` carrying `inputResponses` + `requestState`.

### 3.2 Measured Results

| Scenario | Control / Role | Tool / Leg 1 Latency | Queued / Interleaved `health_ping` | Outcome |
| --- | --- | ---: | ---: | --- |
| `negative_control_healthy_tool` | Negative control | **15.41 ms** | — | `ok` (no false timeout) |
| `positive_control_deadlock_no_ui` | Positive control A | **1,501.14 ms** | **1,517.18 ms** total (15.91 ms own) | `-32001: Request timed out` (full stall + HOL block) |
| `positive_control_progress_reset_livelock` | Positive control B | **1,500.31 ms** | — | `-32001: Maximum total timeout exceeded` after **9** progress ticks (defeated 400 ms per-request timeout) |
| `mitigation_capability_omitted_fast_fail` | Mitigation 1 | **0.36 ms** | **15.95 ms** own | Structured `isError: true` naming missing `"environment"` param |
| `mitigation_defensive_interceptor_invalid_params` | Mitigation 2 | **0.71 ms** | — | Server unblocked via `-32602`; returned `elicitation_rpc_error:-32602` |
| `mitigation_mrtr_nonblocking_async_resume` | Mitigation 3 (MRTR) | **0.25 ms** (leg 1) / **0.53 ms** (leg 2) | **15.58 ms** (zero HOL block) | `input_required` -> interleaved work -> `deployed:staging` |

Three quantitative takeaways stand out (**Measured**):

1. **4,170x latency difference on failure:** Omitting `capabilities.elicitation` turned a full-timeout 1,501.14 ms stall (60,000 ms under default SDK settings) into a **0.36 ms** structured error that the LLM can act on immediately.
2. **Progress resets completely bypass per-request timeouts:** With `resetTimeoutOnProgress: true`, the 400 ms per-request timeout never fired across 9 consecutive 150 ms progress notifications; only the outer `maxTotalTimeout` cap broke the livelock at **1,500.31 ms**.
3. **MRTR eliminates head-of-line blocking completely:** Because leg 1 returned `resultType: "input_required"` in **0.25 ms**, the independent `health_ping` completed in **15.58 ms**—nearly 100x faster than the 1,517.18 ms head-of-line blocked wait in positive control A—even though the human took 150 ms to answer out-of-band.

---

## 4. The Protocol Evolution: How MCP `2026-07-28` Redesigns Elicitation Around MRTR

The deadlock and stateful-load-balancing problems of nested server-to-client requests were severe enough that the MCP specification redesigned elicitation in revision **`2026-07-28`** (**Verified**, [MCP 2026-07-28 Changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog); [MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr); [Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)):

1. **Multi Round-Trip Requests (MRTR, SEP-2322) replace server-initiated requests:**
   - The previous pattern of nested server-initiated requests (`elicitation/create`, `sampling/createMessage`, `roots/list`) is **no longer supported** in `2026-07-28` (**Verified**).
   - Every result carries a required `resultType` field (`"complete"` or `"input_required"`). When a server needs user input, it closes the initial RPC immediately with an `InputRequiredResult`:
     ```json
     {
       "jsonrpc": "2.0",
       "id": 1,
       "result": {
         "resultType": "input_required",
         "requestState": "opaque-server-token",
         "inputRequests": {
           "env_choice": {
             "method": "elicitation/create",
             "params": {
               "mode": "form",
               "message": "Select target environment",
               "requestedSchema": {
                 "type": "object",
                 "properties": {
                   "environment": { "type": "string", "enum": ["staging", "production"] }
                 },
                 "required": ["environment"]
               }
             }
           }
         }
       }
     }
     ```
   - The client gathers the input asynchronously (immediately or hours later, even across process restarts if it persists `requestState` and the original tool arguments) and retries the original request with `inputResponses` and the echoed `requestState` (**Verified**).
2. **Per-request stateless capabilities and explicit missing-capability error (SEP-2575):**
   - `2026-07-28` removes the `initialize` handshake and protocol-level sessions; every request carries `_meta.io.modelcontextprotocol/clientCapabilities` (**Verified**).
   - This is a major win for hybrid agent runtimes: the **same** MCP connection can declare `elicitation: { form: {}, url: {} }` when handling a live interactive web session, and omit `elicitation` on the very next request when executing a background cron job (**Inference**).
   - If a server requires a capability omitted from `_meta`, `2026-07-28` defines standard error code **`-32021` (`MissingRequiredClientCapability`)** (replacing ad-hoc errors; `-32042` and `notifications/elicitation/complete` are removed under MRTR) (**Verified**, [MCP 2026-07-28 Basic — Error Codes](https://modelcontextprotocol.io/specification/2026-07-28/basic)).
3. **Redesigned Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663):**
   - Moves Tasks into an official extension, removes the blocking `tasks/result` method, and replaces it with non-blocking `tasks/get` polling plus `tasks/update` for client-to-server input (**Verified**, [MCP 2026-07-28 Changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).

### Why Headless Runtimes Still Need Guardrails in `2026-07-28`

Even as servers migrate to `2026-07-28`, three realities prevent engineers from treating deadlocks as "solved by the spec":

- **Mixed-era fleets:** Deployed MCP servers implementing `2025-06-18` and `2025-11-25` will remain in production for a long time; headless clients must negotiate and defend both eras (**Inference**).
- **Auto-fulfillment drivers in SDKs:** The TypeScript SDK's `RequestOptions` notes that for `2026-07-28` MRTR auto-fulfillment, `maxTotalTimeout` bounds the entire multi-round-trip flow, and callers can opt into manual mode to receive `input_required` directly instead of letting an auto-driver block (**Verified**, [MCP TypeScript SDK `protocol.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/core-internal/src/shared/protocol.ts)).
- **URL-mode retry legs can still block:** In `2026-07-28`'s URL-mode sequence diagram, after the client retries with `action: "accept"` and `requestState`, the spec explicitly notes: *"Server uses `requestState` to discover url info. It may need to block until the request is fulfilled."* (**Verified**, [MCP 2026-07-28 Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)). Headless clients must still enforce bounded timeouts on URL-mode retry legs.

---

## 5. Defense-in-Depth Architecture for Headless Agent Runtimes

Production headless MCP clients should implement five complementary layers so that no single misbehaving server or configuration drift can wedge an agent host (**Inference**, grounded in **Verified** protocol contracts and **Measured** behaviors).

### 5.1 Layer 1: Truthful, Session-Aware Capability Negotiation

Never hardcode `capabilities.elicitation` in a shared client constructor. Compute it from the **live interaction surface** attached to the current execution context:

- **Unattended / cron / CI / headless daemon turn:** Omit `elicitation` completely (never pass `elicitation: {}`, which declares form-mode support (**Verified**)).
- **Messaging-bridged turn (async human via chat):**
  - On `2025-11-25` servers: **Still omit `elicitation`** unless you have a strict, short synchronous wait budget (e.g., 15–30 seconds) and explicit cancellation, because holding an open RPC while waiting hours for a chat reply invites transport drops and turn starvation.
  - On `2026-07-28` MRTR servers (manual MRTR mode): You **may** declare `elicitation` in per-request `_meta.io.modelcontextprotocol/clientCapabilities` *only if* your runtime persists `requestState` + tool call metadata to a durable continuation store and releases the active turn immediately upon receiving `InputRequiredResult`.

### 5.2 Layer 2: Defensive Inbound Request Interception

Always register an explicit client-side handler for `elicitation/create`—even when `capabilities.elicitation` was omitted:

- **When elicitation was not declared (or mode was not declared):** Immediately return JSON-RPC error **`-32602` (`Invalid params`)** per the `2025-11-25` Error Handling MUST (**Verified**), with a clear diagnostic message (`"Headless runtime does not support elicitation mode: <mode>"`).
- **When elicitation was declared but the UI detached mid-call (e.g., WebSocket closed or user disconnected):** Immediately return `{ "action": "cancel" }` so the server unwinds cleanly instead of timing out.
- **Never silently drop inbound JSON-RPC requests** that carry an `id` and `method`. Every unrouted inbound request must get an immediate error response (`-32601` or `-32602`) and a structured warning log naming the offending MCP server.

### 5.3 Layer 3: Hard Timeout Envelopes and Explicit Cancellation

Every MCP tool call in a headless runtime must run inside a two-tier timeout envelope:

1. **Per-request `timeout`:** Tuned to the tool class (e.g., 15–30 s for fast API tools, rather than blindly inheriting the 60 s SDK default).
2. **Mandatory `maxTotalTimeout` whenever `resetTimeoutOnProgress: true`:** Never enable progress-based timeout resets without a hard wall-clock ceiling (e.g., 120–300 s). As Section 3 demonstrated, an unbounded progress reset turns a deadlocked elicitation into a permanent livelock (**Measured**).
3. **Explicit cancellation on timeout:** When a client aborts a timed-out `tools/call`, always emit `notifications/cancelled` (with the original `requestId` and reason) before returning the error to the agent—or `tasks/cancel` for task-augmented requests (**Verified**, [MCP 2025-11-25 Cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)). On Streamable HTTP, do not rely on closing the SSE socket alone (**Verified**).

### 5.4 Layer 4: Asynchronous Human-in-the-Loop Escalation Without Holding RPCs

When a headless agent genuinely needs human input or OAuth consent to complete a workflow, decouple **human latency** (minutes to hours) from **RPC lifetime** (milliseconds to seconds):

```text
  [1] Agent calls tools/call
       |
       +--> (2025-11-25, capability omitted)
       |     Server returns structured isError: true (missing param)
       |     OR -32042 URLElicitationRequiredError (with URL + elicitationId)
       |
       +--> (2026-07-28, MRTR manual mode)
             Server returns InputRequiredResult (requestState + inputRequests)
       |
       v
  [2] Runtime persists pending continuation (tool, args, requestState / URL)
      and RELEASES the active turn lock immediately (other work proceeds)
       |
       v
  [3] Runtime notifies the verified owner out-of-band (dashboard card / DM)
       |
       v
  [4] Human responds later (form values or OAuth completion)
       |
       v
  [5] Runtime wakes a fresh turn and retries tools/call with the collected
      arguments or (inputResponses + requestState)
```

Notice how cleanly this works across both protocol generations: the agent never holds a `stdio` pipe or SSE stream hostage while a human is asleep or in a meeting.

### 5.5 Layer 5: Security Boundaries for Messaging-Bridged Elicitation

If your runtime bridges MCP elicitations to a human over a dashboard or chat channel, enforce the specification's security invariants at the bridge boundary (**Verified**, [MCP 2025-11-25 Elicitation — Security Considerations](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)):

- **Reject secret collection in form mode:** If a server uses `mode: "form"` to ask for fields named `password`, `api_key`, `token`, or `secret`, block or flag it; secrets belong in URL mode or a dedicated secret vault, never in LLM-visible tool context.
- **Never auto-fetch URL-mode links:** Disable link previews/unfurling in chat bridges for URL-mode elicitations; the spec mandates clients **MUST NOT** automatically pre-fetch the URL or its metadata (**Verified**).
- **Display server identity and full URL domain:** Always attribute which MCP server originated the request and highlight the target host before the human clicks (**Verified**).
- **Never broadcast URL-mode links to group chats:** Route URL-mode elicitations exclusively to the authenticated owner/user whose identity is bound to the MCP session to prevent cross-user OAuth phishing (**Verified**).

---

## 6. Engineering Checklist for Production Headless MCP Clients & Servers

### For Headless MCP Client / Agent Runtime Engineers

- [ ] **Omit `capabilities.elicitation` by default** in unattended/headless profiles; verify that no default config template emits `"elicitation": {}` (which silently enables form mode).
- [ ] **Register a defensive `elicitation/create` handler** that immediately returns `-32602` (`Invalid params`) for undeclared modes or `{ "action": "cancel" }` if an interactive UI detaches mid-call.
- [ ] **Enforce `maxTotalTimeout`** on every request that sets `resetTimeoutOnProgress: true`; never allow unbounded progress resets.
- [ ] **Send explicit `notifications/cancelled`** (or `tasks/cancel`) on timeout rather than merely dropping the transport socket.
- [ ] **Use manual MRTR mode on `2026-07-28` servers** when bridging to async humans: persist `requestState`, release the turn lock, and resume on a fresh turn once the human replies.
- [ ] **Add a CI positive-control test** (like Section 3's harness) that spawns a mock MCP server emitting an unsolicited `elicitation/create` plus periodic `notifications/progress` and asserts the headless client unblocks in under 100 ms.
- [ ] **Guard URL-mode bridges:** disable link-preview pre-fetching, display the requesting server name and full host, and deliver URLs only to the verified session owner.

### For MCP Server Authors Supporting Autonomous Agents

- [ ] **Check client capabilities before eliciting:** inspect `capabilities.elicitation.form` / `.url` (or `_meta.io.modelcontextprotocol/clientCapabilities` in `2026-07-28`) before calling `elicitInput()`.
- [ ] **Provide non-interactive parameter fallbacks:** every piece of data collectable via form-mode elicitation should also be passable directly in `tools/call` arguments so headless agents can supply it or ask their user out-of-band.
- [ ] **Return actionable structured errors when elicitation is unavailable:** return `isError: true` naming the missing parameter (or `-32042` `URLElicitationRequiredError` in `2025-11-25` / `-32021` `MissingRequiredClientCapability` in `2026-07-28`) instead of hanging.
- [ ] **Adopt `2026-07-28` MRTR** for new interactive tools so servers stay stateless and never pin worker threads or SSE connections on human think-time.

---

## References

1. Model Context Protocol Specification (`2025-11-25`) — **Elicitation**: https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation
2. Model Context Protocol Specification (`2025-11-25`) — **Lifecycle**: https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
3. Model Context Protocol Specification (`2025-11-25`) — **Transports (`stdio` and Streamable HTTP)**: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
4. Model Context Protocol Specification (`2025-11-25`) — **Cancellation**: https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation
5. Model Context Protocol Specification (`2025-11-25`) — **Progress**: https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress
6. Model Context Protocol Specification (`2025-11-25`) — **Tasks (Experimental)**: https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks
7. Model Context Protocol Specification (`2026-07-28`) — **Elicitation**: https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation
8. Model Context Protocol Specification (`2026-07-28`) — **Multi Round-Trip Requests (MRTR)**: https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
9. Model Context Protocol Specification (`2026-07-28`) — **Basic Protocol & Error Codes**: https://modelcontextprotocol.io/specification/2026-07-28/basic
10. Model Context Protocol Specification (`2026-07-28`) — **Key Changes (Changelog)**: https://modelcontextprotocol.io/specification/2026-07-28/changelog
11. Model Context Protocol TypeScript SDK (`packages/core-internal/src/shared/protocol.ts`, `packages/core-internal/src/types/enums.ts`, `packages/server/src/server/server.ts`): https://github.com/modelcontextprotocol/typescript-sdk
