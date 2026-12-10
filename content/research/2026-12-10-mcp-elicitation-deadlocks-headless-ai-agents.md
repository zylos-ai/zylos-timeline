---
date: "2026-12-10"
title: "When Tools Ask Back: Preventing MCP Elicitation Deadlocks in Headless AI Agent Runtimes"
description: "A protocol-level analysis of MCP server-to-client elicitation/create deadlocks in unattended AI agent runtimes, covering 2025-11-25 bidirectional nesting, 2026-07-28 Multi Round-Trip Requests (MRTR), TypeScript SDK timeout traps, illustrative request traces, and defense-in-depth patterns."
tags: ["research", "mcp", "ai-agents", "elicitation", "json-rpc", "headless-agents", "concurrency", "architecture"]
---

## Executive Summary

Most Model Context Protocol (MCP) tool integrations assume a simple, unidirectional call shape: the agent calls `tools/call`, the server computes a result, and the RPC returns. **MCP Elicitation** (`elicitation/create`) inverts that control flow. Mid-way through handling a `tools/call` (or another client request), an MCP server can pause execution and ask the *client* to collect structured data via an in-band form (`mode: "form"`) or direct a human to an external browser flow (`mode: "url"`) (**Verified**, [MCP 2025-11-25 Elicitation Specification](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)).

In an interactive desktop IDE or chat UI, a modal dialog appears, the user clicks Submit or Cancel, and the nested RPC unwinds cleanly. In a **headless, unattended, or messaging-bridged AI agent runtime**—a daemonized agent host, CI worker, cron-triggered workflow, or supervisor-managed runtime with no live modal UI—an unhandled or misconfigured `elicitation/create` turns a routine tool call into a **bidirectional JSON-RPC deadlock** that stalls the active turn, head-of-line blocks queued work, and can silently exhaust supervisor liveness budgets (**Inference**).

- **Legacy elicitation can stall a serialized turn.** A client can wait on a tool that is itself waiting for a UI response. Omit capabilities the runtime cannot serve and answer unsolicited inbound requests promptly.
- **Progress resets an inactivity timer.** Matching progress can extend the wait. Use an independent end-to-end deadline and propagate cancellation to nested work.
- **Multi Round-Trip Requests (MRTR) let a runtime release the turn while waiting for input.** The initial RPC returns an input-required result. The runtime can schedule other work and resume on a fresh request when the input arrives. A URL-mode resume can still block while the server waits for out-of-band completion.

**Evidence labels.** **Verified** refers to the cited specification or SDK version. **Inference** identifies a design recommendation or an outcome that depends on the runtime. Section 3 uses illustrative traces.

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
   - Clients **MUST NOT** pre-fetch the URL, **MUST NOT** open it without explicit user consent, **MUST** show the full URL before consent, **SHOULD** highlight the domain, and **MUST** open it in a secure context where neither the client nor the LLM can inspect user inputs (**Verified**).

Both modes share a **three-action response model** (**Verified**):

- **Accept.** In form mode, the user submits data in `content`. In URL mode, the user consents to the interaction and the response omits form content.
- **Decline.** The user explicitly rejects the request.
- **Cancel.** The interaction ends without an explicit choice.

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
2. **Server-side prohibition:** Servers **MUST NOT** send elicitation requests with modes not declared by the client. On the legacy wire path, TypeScript SDK v2.5.0 checks capabilities inside `Server.elicitInput()`, throwing `SdkErrorCode.CapabilityNotSupported` if `_clientCapabilities?.elicitation?.form` or `.url` is absent (**Verified**, [MCP TypeScript SDK `server.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.5.0/packages/server/src/server/server.ts#L1197-L1220)).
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

TypeScript SDK v1.32.2 (`@modelcontextprotocol/sdk`) and v2.5.0 (`@modelcontextprotocol/client`) default a single request to a 60,000 ms inactivity timeout. The normal timer reports a local timeout as `-32001` in v1 and `SdkErrorCode.RequestTimeout` (`REQUEST_TIMEOUT`) in v2. [v1.32.2 implementation](https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/shared/protocol.ts) · [v2.5.0 implementation](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.5.0/packages/core-internal/src/shared/protocol.ts)

With `onprogress` configured, the SDK assigns a progress token. When `resetTimeoutOnProgress` is enabled, matching updates can repeatedly extend the inactivity timeout. The SDK checks elapsed time against `maxTotalTimeout` while processing matching progress, then otherwise rearms the full inactivity timer. If progress stops just before the configured budget, the inactivity timer can fire after it. The progress-triggered rejection clears local handlers through a separate path from ordinary timer or signal cancellation. An independent deadline gives the caller a stop condition even when progress stops.

### 2.3 Failure Mode 3: Non-Compliant Servers Ignoring Omitted Capabilities

Even when a headless client properly omits `capabilities.elicitation`, real-world third-party MCP servers do not always check client capabilities before emitting `elicitation/create` (**Inference**).

- In the v1.32.2 generic dispatcher, an incoming request with no registered handler can produce a JSON-RPC `-32601` (`Method not found`) error response (**Verified**, [MCP TypeScript SDK `protocol.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/shared/protocol.ts)).
- However, lightweight custom MCP clients, JSON-RPC proxies, or adapters that only dispatch `id`-matched responses to `pendingRequests`—and ignore or log-and-drop unexpected inbound objects containing a `method` field—leave the server's `await elicitInput()` promise hanging forever until transport teardown (**Inference**).

### 2.4 Failure Mode 4: URL-Mode Out-of-Band Orphans and Identity Traps

URL-mode elicitation introduces a subtler trap. Even if a headless client responds `{ "action": "accept" }` after forwarding the URL to an operator over a messaging channel, the `2025-11-25` spec explicitly states:

> *"The response with `action: "accept"` indicates that the user has consented to the interaction. It does not mean that the interaction is complete."* (**Verified**, [MCP 2025-11-25 Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation))

If the server holds the `tools/call` open waiting for the out-of-band browser callback (instead of failing fast with `-32042` `URLElicitationRequiredError`), and the human never opens the link—or closes the browser tab halfway through OAuth—the tool call stalls until timeout. Furthermore, the spec highlights a **phishing / account-takeover risk** if an elicitation URL is forwarded to a different user than the one bound to the MCP authorization session: servers **MUST** verify that the user completing the URL flow matches the user who initiated it. The specification gives the authenticated `sub` claim as one example. Forwarding an elicitation URL blindly into a multi-user team chat channel violates that trust boundary (**Inference**).

### 2.5 Failure Mode 5: `tasks/result` Blocking and Streamable HTTP Disconnect Semantics

Two subtle clauses in the `2025-11-25` specification can surprise engineers who assume "async tasks" or "closing the HTTP socket" automatically solves deadlocks (**Verified**):

1. **`tasks/result` blocks on `input_required`:** In `2025-11-25` experimental Tasks, when a task transitions to `input_required`, the spec says the requestor **SHOULD** preemptively call `tasks/result`, and the receiver **MUST** block the `tasks/result` response until the task reaches a terminal state (`completed`, `failed`, or `cancelled`) (**Verified**, [MCP 2025-11-25 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)). Calling `tasks/result` from a headless client that cannot answer the nested elicitation re-creates the exact same blocking stall!
2. **Dropping an SSE stream is not cancellation:** In Streamable HTTP, *"Disconnection **SHOULD NOT** be interpreted as the client cancelling its request. To cancel, the client **SHOULD** explicitly send an MCP `CancelledNotification`."* (**Verified**, [MCP 2025-11-25 Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)). Simply aborting an HTTP connection without sending `notifications/cancelled` (or `tasks/cancel` for task-augmented requests) can leave the remote server holding locks or pending elicitation state (**Verified**, [MCP 2025-11-25 Cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)).

---

## 3. Request Traces for a Headless Runtime

Consider a client that runs one tool call at a time. These traces illustrate how to distinguish a blocked turn from a prompt failure or a released turn.

- **Healthy control.** An ordinary health call returns a result and the scheduler advances.
- **Unanswered form.** The client declares form support and has no UI responder. The tool waits until the client's deadline. A health call queued behind it starts only after the scheduler releases the turn.
- **Progress reset.** A request subscribes to progress and uses a 400 ms inactivity timer. Matching updates every 150 ms can keep it open. An independent 1,500 ms watchdog ends the local wait even if progress continues or stops near the deadline. These intervals are illustrative.
- **Capability omitted.** A server checks the declared modes and returns a structured missing-input result. The scheduler can run the next call as soon as the first returns.
- **Undeclared request.** A legacy server requests an undeclared mode. The client returns `-32602` promptly. A cooperating server receives the error and completes or fails the original call.
- **Manual MRTR.** The initial call returns input-required. The client persists the continuation and releases the turn. A health call can proceed before the human responds. After the reply, a fresh request resumes the tool.

In an isolated runtime check, record both the caller's result and whether the server released nested work. A known-bad form handler should reach the full deadline. A separate mitigation case should return before the fast-fail threshold chosen for the test environment. The queue delay depends on the serialized scheduler.

---

## 4. The Protocol Evolution: How MCP `2026-07-28` Redesigns Elicitation Around MRTR

The deadlock and stateful-load-balancing problems of nested server-to-client requests were severe enough that the MCP specification redesigned elicitation in revision **`2026-07-28`** (**Verified**, [MCP 2026-07-28 Changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog); [MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr); [Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)):

1. **Multi Round-Trip Requests (MRTR, SEP-2322) replace server-initiated requests:**
   - The previous pattern of nested server-initiated requests (`elicitation/create`, `sampling/createMessage`, `roots/list`) is **no longer supported** in `2026-07-28` (**Verified**).
   - An MRTR-capable result carries a required `resultType` field (`"complete"` or `"input_required"`). When a server needs another round, returning an `InputRequiredResult` completes that leg. It includes at least one of `inputRequests` and `requestState`. Either field can be omitted individually.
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
   - The client gathers requested input asynchronously and resumes with the same method and original arguments under a fresh JSON-RPC ID. It adds responses keyed by the input request IDs when applicable and echoes `requestState` exactly when present. [MRTR requirements](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)

2. **Per-request stateless capabilities and explicit missing-capability error (SEP-2575):**
   - `2026-07-28` removes the `initialize` handshake and protocol-level sessions; every request carries `_meta.io.modelcontextprotocol/clientCapabilities` (**Verified**).
   - This is a major win for hybrid agent runtimes: the **same** MCP connection can declare `elicitation: { form: {}, url: {} }` when handling a live interactive web session, and omit `elicitation` on the very next request when executing a background cron job (**Inference**).
   - If a server requires a capability omitted from `_meta`, `2026-07-28` defines standard error code **`-32021` (`MissingRequiredClientCapability`)** (replacing ad-hoc errors; `-32042` and `notifications/elicitation/complete` are removed under MRTR) (**Verified**, [MCP 2026-07-28 Basic — Error Codes](https://modelcontextprotocol.io/specification/2026-07-28/basic)).
3. **Redesigned Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663):**
   - Moves Tasks into an official extension, removes the blocking `tasks/result` method, and replaces it with non-blocking `tasks/get` polling plus `tasks/update` for client-to-server input (**Verified**, [MCP 2026-07-28 Changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).

### Why Headless Runtimes Still Need Guardrails in `2026-07-28`

Even as servers migrate to `2026-07-28`, three realities prevent engineers from treating deadlocks as "solved by the spec":

- **Mixed-era fleets:** Deployed MCP servers implementing `2025-06-18` and `2025-11-25` will remain in production for a long time; headless clients must negotiate and defend both eras (**Inference**).
- **Auto-fulfillment drivers in SDKs:** TypeScript SDK v2.5.0's `RequestOptions` notes that for `2026-07-28` MRTR auto-fulfillment, `maxTotalTimeout` sets the budget for that auto-fulfillment driver, and callers can opt into manual mode to receive `input_required` directly instead of letting an auto-driver block (**Verified**, [MCP TypeScript SDK `protocol.ts`](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.5.0/packages/core-internal/src/shared/protocol.ts)).
- **URL-mode retry legs can still block:** In `2026-07-28`'s URL-mode sequence diagram, after the client retries with `action: "accept"` and `requestState`, the spec explicitly notes: *"Server uses `requestState` to discover url info. It may need to block until the request is fulfilled."* (**Verified**, [MCP 2026-07-28 Elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)). Headless clients must still enforce bounded timeouts on URL-mode retry legs.

---

## 5. Defense-in-Depth Architecture for Headless Agent Runtimes

Production headless MCP clients should implement five complementary layers so that no single misbehaving server or configuration drift can wedge an agent host (**Inference**, grounded in the cited protocol contracts and request traces).

### 5.1 Layer 1: Truthful, Session-Aware Capability Negotiation

Never hardcode `capabilities.elicitation` in a shared client constructor. Compute it from the **live interaction surface** attached to the current execution context:

- **Unattended / cron / CI / headless daemon turn:** Omit `elicitation` completely (never pass `elicitation: {}`, which declares form-mode support (**Verified**)).
- **Messaging-bridged turn (async human via chat):**
  - On `2025-11-25` servers: **Still omit `elicitation`** unless you have a strict, short synchronous wait budget (e.g., 15–30 seconds) and explicit cancellation, because holding an open RPC while waiting hours for a chat reply invites transport drops and turn starvation.
  - On `2026-07-28` MRTR servers (manual MRTR mode): You **may** declare `elicitation` in per-request `_meta.io.modelcontextprotocol/clientCapabilities` *only if* your runtime persists `requestState` + tool call metadata to a durable continuation store and releases the active turn immediately upon receiving `InputRequiredResult`.

### 5.2 Layer 2: Defensive Inbound Request Interception

On the 2025-11-25 wire path, custom clients should answer requests for undeclared elicitation modes with `-32602`. In TypeScript SDK v1.32.2, registering an elicitation handler installs a validation wrapper that returns `-32602` for an undeclared mode before the application callback runs. With no handler, the generic dispatcher can return `-32601`. For a declared mode, an application handler can return `{ "action": "cancel" }` if the UI detaches. That response completes the elicitation interaction. The original tool call has its own result and cancellation path. [v1.32.2 client handler](https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/client/index.ts#L321-L367)

### 5.3 Layer 3: Hard Timeout Envelopes and Explicit Cancellation

Use the SDK inactivity timer to detect silence. Set an independent end-to-end deadline that bounds all legs and propagates abort to the active request. At expiry, release the caller even if remote cleanup takes longer. The server must cooperate to stop nested work and release its resources. A timeout can race with completion, so record the outcome as unknown until it can be reconciled.

- **2025-11-25 requests.** Send `notifications/cancelled` referencing the original RPC ID. Closing an SSE stream alone leaves a potentially resumable request. For legacy task work with a known task ID, use `tasks/cancel` to target the task. [Legacy cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation) · [Legacy tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks)
- **2026-07-28 Streamable HTTP.** Close the active per-request stream to signal cancellation.
- **2026-07-28 stdio.** Send `notifications/cancelled` with the active request ID. [2026-07-28 cancellation](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation)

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
             Server returns InputRequiredResult (one or both fields)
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
      arguments, or resumes under a fresh ID with inputResponses and
      the exact requestState when present
```

Persist the initiating user, original tool call, any response correlation keys and server state, and the local expiry. On explicit decline or cancel, record the decision and send the applicable input response where the protocol can use it to finish the continuation. On no reply, expire locally and close any active leg through its transport. If the server rejects expired state, close the continuation and start fresh only when the operation can safely be attempted again. For deployments after a timeout, first reconcile status or retry under a server-guaranteed idempotency key. A remote deployment may have completed even if its response never arrived.

### 5.5 Layer 5: Security Boundaries for Messaging-Bridged Elicitation

If your runtime bridges MCP elicitations to a human over a dashboard or chat channel, enforce the specification's security invariants at the bridge boundary (**Verified**, [MCP 2025-11-25 Elicitation — Security Considerations](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)):

- **Reject secret collection in form mode:** If a server uses `mode: "form"` to ask for fields named `password`, `api_key`, `token`, or `secret`, block or flag it; secrets belong in URL mode or a dedicated secret vault, never in LLM-visible tool context.
- **Never auto-fetch URL-mode links:** Disable link previews/unfurling in chat bridges for URL-mode elicitations; the spec mandates clients **MUST NOT** automatically pre-fetch the URL or its metadata (**Verified**).
- **Show who is asking and where the link goes.** Display the requesting server and the full URL before consent. Highlight the domain as recommended by the specification. Return URL-mode `accept` only after the initiating user explicitly consents.
- **Send the URL privately to the initiating user.** The server must verify that the same user completes the interaction. Private delivery is a bridge design recommendation.

---

## 6. Engineering Checklist for Production Headless MCP Clients & Servers

### For Headless MCP Client / Agent Runtime Engineers

- [ ] **Omit `capabilities.elicitation` by default** in unattended/headless profiles; verify that no default config template emits `"elicitation": {}` (which silently enables form mode).
- [ ] **Register a defensive `elicitation/create` handler** that immediately returns `-32602` (`Invalid params`) for undeclared modes or `{ "action": "cancel" }` if an interactive UI detaches mid-call.
- [ ] **Enforce an independent deadline** for each tool call and its continuation legs, including calls with progress resets.
- [ ] **Cancel using the negotiated revision and transport** as described in Section 5.3.
- [ ] **Use manual MRTR mode on `2026-07-28` servers** when bridging to async humans: persist `requestState`, release the turn lock, and resume on a fresh turn once the human replies.
- [ ] **Check timeout and fast-fail separately.** Let an unanswered form reach the configured deadline in the known-bad control. In the mitigation case, require the undeclared mode to fail before the fast-fail threshold.

- [ ] **Guard URL-mode bridges:** disable link-preview pre-fetching, display the requesting server name and full URL before explicit consent, and deliver URLs only to the verified session owner.

### For MCP Server Authors Supporting Autonomous Agents

- [ ] **Check client capabilities before eliciting:** inspect `capabilities.elicitation.form` / `.url` (or `_meta.io.modelcontextprotocol/clientCapabilities` in `2026-07-28`) before eliciting. Use the legacy `elicitInput()` helper only on the legacy wire path.
- [ ] **Provide non-interactive parameter fallbacks:** every piece of data collectable via form-mode elicitation should also be passable directly in `tools/call` arguments so headless agents can supply it or ask their user out-of-band.
- [ ] **Return actionable structured errors when elicitation is unavailable:** return `isError: true` naming the missing parameter (or `-32042` `URLElicitationRequiredError` in `2025-11-25` / `-32021` `MissingRequiredClientCapability` in `2026-07-28`) instead of hanging.
- [ ] **Adopt `2026-07-28` MRTR** for new interactive tools to release the initial RPC while waiting for input. Keep URL-mode resume bounded.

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
11. TypeScript SDK v1.32.2 — Shared protocol. https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/shared/protocol.ts
12. TypeScript SDK v2.5.0 — Shared protocol. https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.5.0/packages/core-internal/src/shared/protocol.ts
13. Model Context Protocol Specification (`2026-07-28`) — Cancellation. https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation
