---
date: "2026-12-26"
time: "09:05"
title: "Persistent WebSocket Gateways for AI Agents: Heartbeat Liveness, Session Resumption, and Zombie-Connection Recovery"
description: "Production patterns for long-lived AI agent WebSocket gateways across RFC 6455 control frames, Discord and Slack resumption protocols, MCP Streamable HTTP trade-offs, and Node.js daemon reliability."
tags: ["research", "ai-agents", "websocket", "reliability", "networking", "architecture"]
---

## Executive Summary

Always-on AI agents increasingly receive user messages, tool callbacks, and real-time events over persistent WebSocket gateways rather than inbound HTTP webhooks. Outbound WebSockets let an agent runtime operate behind NATs and corporate firewalls without exposing a public ingress endpoint, while supporting bidirectional, low-latency event delivery.

The operational catch is that a persistent TCP connection does not fail loudly. When a home router reboots, a NAT table entry expires, or an upstream edge node restarts silently, the operating system often delivers no `FIN` or `RST` packet to an idle reader. Without active liveness probing, an agent daemon can sit in an apparently `OPEN` state for hours—consuming zero CPU, logging zero errors, and silently missing every incoming message.

This article synthesizes the liveness, resumption, and recovery contracts used by production real-time gateways—RFC 6455, the Discord Gateway, Slack Socket Mode, enterprise IM long-connection SDKs, and the Model Context Protocol (MCP) Streamable HTTP specification—and translates them into concrete runtime engineering patterns for long-running Node.js and daemon-based agent gateways.

## 1. Why WebSockets Fail Silently: TCP Half-Open States and RFC 6455 Contracts

TCP provides reliable ordered delivery, not instantaneous disconnect detection. Under [RFC 9293 §§3.5.1–3.6.1](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.5.1), a `FIN` segment closes only **one direction** of a full-duplex TCP connection (leaving it half-closed while the other direction may remain open), and a sudden remote crash or power loss may send neither `FIN` nor `RST` at all. In real networks, connections also break silently at intermediate hops: stateful NAT gateways evict idle translations, mobile links switch interfaces, or cloud load balancers drain an upstream instance without forwarding a reset. When neither side is transmitting, the local TCP stack has no reason to probe the path, leaving a **half-open (zombie) socket** that looks healthy to the application until a write triggers TCP retransmission timeouts—which can take minutes under default OS settings.

[RFC 6455](https://datatracker.ietf.org/doc/html/rfc6455) (The WebSocket Protocol) defines three control frames (`Opcode` values `0x8`–`0xA`) to manage connection lifecycle and liveness at the framing layer:

- **Control-frame constraints (§5.5):** Control frames carry a payload of at most **125 bytes**, MUST NOT be fragmented, and may be injected into the middle of a fragmented data message so liveness checks do not stall behind large payloads.
- **Ping (`0x9`) and Pong (`0xA`) ([§5.5.2](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5.2)–5.5.3):** Either endpoint may send a Ping at any time after the connection is established and before it is closed; the peer must reply with a Pong echoing the exact application data payload as soon as practical, **unless it has already received a Close frame** (and if multiple Pings arrive before a response is sent, the peer may reply only to the most recent one). RFC 6455 also permits an **unsolicited Pong** as a unidirectional heartbeat—useful for refreshing NAT and proxy idle timers, though it proves nothing about remote responsiveness because no reply is expected.
- **Close handshake (`0x8`) and code `1006` (§5.5.1, §7.4.1):** A graceful close exchanges Close frames carrying an optional 2-byte status code (`1000` normal closure, `1001` going away) before tearing down TCP. When the underlying transport drops without a Close frame ever arriving, RFC 6455 designates the synthetic local status code **`1006` (Abnormal Closure)**—a status code that must never be sent on the wire, only synthesized locally to signal an ungraceful drop.

Crucially, RFC 6455 leaves Ping cadence, Pong timeouts, and reconnection policies entirely to the application protocol. A gateway that relies solely on OS TCP keepalives or passive `close` listeners will inevitably suffer silent blackouts.

## 2. Protocol Case Studies: Heartbeats, Resumption, and Graceful Rotation

Major messaging platforms have converged on explicit application-layer contracts on top of WebSockets to solve three distinct problems: detecting zombies quickly, replaying missed events without full state reloads, and rotating connections cleanly during server deployments.

### Discord Gateway: Jittered Heartbeats, Zombie Close Codes, and Resumption

The [Discord Gateway](https://docs.discord.com/developers/events/gateway) is one of the clearest reference designs for stateful, resumable WebSocket gateways:

1. **Hello and jittered first heartbeat:** Immediately after connecting, the server sends `Opcode 10 (Hello)` containing `heartbeat_interval` in milliseconds. The client must wait `heartbeat_interval * jitter` (where `jitter` is a random float in `(0, 1)`) before sending its first `Opcode 1 (Heartbeat)` carrying the **most recent non-null dispatch sequence number `s` received** (or `null` if no dispatch has been received yet), and then repeat at `heartbeat_interval`. Initial jitter prevents synchronized heartbeat spikes after mass reconnects.
2. **Zombie detection via Heartbeat ACK:** The server replies to every heartbeat with `Opcode 11 (Heartbeat ACK)`. If a client does not receive a Heartbeat ACK before the next heartbeat is due, Discord defines the connection as **zombied** and instructs the client to immediately terminate the socket with a **non-`1000` / non-`1001` close code** (for example `4000`), then reconnect and attempt to resume. Sending `1000` or `1001` tells Discord to invalidate the session on the server, forfeiting replay.
3. **Stateful resumption via `resume_gateway_url` and receive-vs-worker separation:** Upon successful authentication (`Opcode 2 Identify`), the `Ready` dispatch returns both `session_id` and a dedicated `resume_gateway_url`. When the server requests a reconnect (`Opcode 7 Reconnect`) or a recoverable drop occurs, the client connects to `resume_gateway_url` (not the initial discovery URL) and sends `Opcode 6 (Resume)` with `{ token, session_id, seq }` where `seq` is the **last dispatch sequence number received**; Discord then replays missed dispatches *before* emitting `Resumed` to mark the end of replay. Because Discord specifies the last *received* sequence rather than a business-processed watermark, an agent gateway must separate the protocol receive cursor from worker progress: durably persist accepted dispatches (with their event ID / `s`) on ingest—including during replay—so worker lag or a local crash recovers from the local durable queue without relying on unsupported rewind. If persisting a received dispatch itself fails (for example, dispatch 41 is committed, dispatch 42 is received, and writing 42 fails), normal `Resume` from 42 replays only subsequent dispatches and cannot repair the missing 42; the gateway must treat that as an explicit durability gap—reconciling from an authoritative REST/state API where available, or reporting degraded delivery when reconciliation is unavailable. If resumption fails, the server emits `Opcode 9 (Invalid Session)` with a boolean `d`: `d: true` indicates the session is still resumable on `resume_gateway_url`, whereas `d: false` requires discarding the session and performing a fresh `Identify` on the **initial gateway URL**.
4. **Fatal vs. recoverable close codes:** Discord's [Gateway Close Event Codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes) explicitly separate transient failures from configuration errors. Codes `4000`–`4003`, `4005`, `4007` (Invalid seq), `4008` (Rate limited), and `4009` (Session timed out) are reconnectable (`Reconnect: true`, with `4007`/`4009` requiring a fresh `Identify` on the initial gateway URL), whereas **`4004` (Authentication failed)** and **`4010`–`4014`** (Invalid shard, Sharding required, Invalid API version, Invalid/Disallowed intents) are **non-reconnectable (`Reconnect: false`)**. A compliant gateway must halt and alert on fatal codes instead of entering an infinite reconnect loop that triggers IP bans.

### Slack Socket Mode: Application ACKs and Proactive Connection Rotation

[Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) takes a complementary approach tailored to event-driven apps behind firewalls:

- **Short-lived URLs and `hello` lifetime hints:** Clients call `apps.connections.open` over HTTPS to obtain a fresh WebSocket URL. After connecting, Slack sends a `hello` message containing `debug_info.approximate_connection_time` (in seconds) estimating how long the connection will persist before a scheduled refresh. Developers can even append `&debug_reconnects=true` to shorten the rotation cycle to **360 seconds** for deterministic reconnect testing.
- **Explicit `envelope_id` acknowledgment:** Every incoming event envelope carries a unique `envelope_id` (and an `accepts_response_payload` flag indicating whether an immediate response body is accepted). The client must send back `{ "envelope_id": "<id>" }` over the WebSocket that received the envelope to acknowledge receipt; failing to acknowledge promptly causes Slack to retry delivery. Decoupling this fast ACK from slow LLM processing—while still handling immediate response payloads separately when required—is essential for agent runtimes.
- **Server-initiated rotation and multi-connection handoff:** Slack refreshes Socket Mode connections every few hours. It may send `{ "type": "disconnect", "reason": "warning" }` roughly **10 seconds** before closing, followed by `{ "type": "disconnect", "reason": "refresh_requested" }` (or `link_disabled` if Socket Mode was turned off). Slack allows up to **10 concurrent WebSocket connections** per app, and when multiple connections are active, **each payload may be delivered to any open connection** with no fixed distribution pattern. High-availability gateways can open a replacement connection *before* closing the old one, provided **both eligible open sockets continue ingesting events and sending per-socket ACKs** throughout the overlap and any failed replacement attempt leaves the old socket active.

### Enterprise IM Long-Connection Gateways (Lark / Feishu)

Enterprise collaboration platforms such as [Lark / Feishu Open Platform](https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/request-url-configuration-case) (implemented in the official [Lark Node SDK long-connection mode](https://github.com/larksuite/node-sdk#subscribing-to-events-using-long-connection-mode) via `Lark.WSClient`) expose a similar outbound persistent-connection model for enterprise self-built apps:

- **Strict ACK latency budget and SDK response encoding:** In the [Lark SDK receive path](https://github.com/larksuite/node-sdk/blob/main/ws-client/index.ts), `WSClient` awaits `eventDispatcher.invoke(...)` and encodes an HTTP-style status (`200` on resolved return, `500` on thrown error) into the response frame sent back over the WebSocket. Event handlers must return within **3 seconds** without throwing unhandled exceptions, or the platform treats delivery as failed and triggers retries.
- **Cluster-mode delivery semantics:** When multiple client instances connect with the same app credentials, events are delivered in **cluster mode**—each event goes to **one randomly selected active client** (not broadcast, and with no guaranteed 50/50 split). While convenient for horizontal scaling, this creates a subtle hazard for single-node AI agents: if an orphaned daemon process keeps a stale WebSocket open alongside a restarted process, an unpredictable subset of user messages silently routes into the dead or wrong consumer.

## 3. Transport Architecture: Persistent WebSockets vs. MCP Streamable HTTP

Not every agent transport benefits from a pinned WebSocket. The [Model Context Protocol (MCP) Streamable HTTP transport (2025-11-25 specification)](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) demonstrates how modern agent tool protocols support optional resumable streaming over standard HTTP + Server-Sent Events (SSE):

- **Unified endpoint, optional session IDs, and `405`/`404` handling:** Clients send JSON-RPC messages via HTTP `POST` and receive either a plain JSON response or an SSE stream; clients may also open a standalone HTTP `GET` SSE stream for unsolicited server-to-client messages, though a server that does not offer an SSE stream at that endpoint may return **`405 Method Not Allowed`**. A stateful server **may** assign a cryptographically secure `MCP-Session-Id` header on the `InitializeResult` response; when issued, the client **must** include it on all subsequent requests. If a request carrying an `MCP-Session-Id` receives **`404 Not Found`** (indicating the session expired or was terminated), the client **must** start a new session by sending a fresh `InitializeRequest` without a session ID.
- **Optional per-stream `Last-Event-ID` resumability:** Servers **may** attach per-stream event IDs to SSE events (and when initiating an SSE stream, **should** immediately send a priming event with an `id` and empty `data` field). If the connection drops and the client wishes to resume with a received event ID, it **should** issue an HTTP `GET` with `Last-Event-ID`, and the server **may** replay missed messages for **that disconnected stream**—while cross-stream replay is **forbidden** (`MUST NOT`). Because both event IDs and replay are optional server capabilities, holding a `Last-Event-ID` cursor does not by itself guarantee replay unless the server implements resumable streams.
- **Intentional server disconnect with `retry` pacing:** Unlike a WebSocket server that must hold idle TCP sockets open indefinitely, once an MCP Streamable HTTP server has sent an SSE event containing an event ID, it **may** close the HTTP connection at any time without terminating the logical stream so the client polls by reconnecting with `Last-Event-ID`. Before closing a live stream in this way, the server **should** send an SSE `retry` field (in milliseconds), and the client **must** honor that interval before reconnecting.

### Choosing between Persistent WebSockets and Streamable HTTP

- **Connection topology:** Persistent WebSockets excel when the agent runtime sits behind NAT and must receive unsolicited push events from an IM platform (Discord, Slack, Lark) with sub-second bidirectional latency. Streamable HTTP excels for agent-to-tool-server links running behind standard HTTP load balancers, serverless platforms, and API gateways.
- **Resumption model:** WebSockets require custom application-level cursors (Discord `seq` + `session_id`) or overlapping dual connections (Slack). Streamable HTTP defines optional per-stream resumption via `MCP-Session-Id` (when issued), `Last-Event-ID` (when supported by the server), and `retry` pacing (when supplied), with `404` falling back to fresh initialization—a standard HTTP contract, though replay remains server-optional rather than guaranteed.
- **Proxy and scale ergonomics:** Long-lived WebSockets pin TCP connections to stateful backend nodes (requiring sticky routing or session affinity); Streamable HTTP allows servers to shed idle sockets deliberately and resume from an event store when resumability is enabled.

## 4. Runtime Engineering for Long-Running Agent Gateways

Even when the upstream protocol is well-specified, most production outages happen in the local gateway process and the proxies between it and the upstream service.

### Gateway Connection Lifecycle State Machine

```text
               +------------------+
               |   DISCONNECTED   |
               +--------+---------+
                        | dial() [lease held, attemptId++]
                        v
               +--------------------+
  +----------->|   TRANSPORT_OPEN   |----------------+
  |            | (open + Hello;     |                |
  |            |  start heartbeat)  |                |
  |            +---+------------+---+                |
  |                |            |                    | timeout/error
  |   Identify     |            | Resume (last       | or Op 9(T/F)
  |   -> Ready /   |            | received seq)      |
  |   Slack hello  |            v                    |
  |                |    +-------------------+        |
  |                |    |     REPLAYING     |--------+
  |                |    | (heartbeat +      |        |
  |                |    |  durable dispatch |        |
  |                |    |  ingest)          |        |
  |                |    +--------+----------+        |
  |                |             | Resumed           |
  |                v             v                   |
  |            +------------------+                  |
  |    +------>|  SESSION_ACTIVE  |---------+        |
  |    |       | (monotonic ping  |         |        |
  |    |       |  & ACK watchdog) |         |        |
  |    |       +-+------+-------+-+         |        |
  |    |         |      |       |           |        |
  |    | refresh |      |       | fatal     |        |
  |    | (Slack) |      |       | close     |        |
  |    |         v      |       v           |        |
  |    | +------------+ | +------------+    |        |
  |    | |  ROTATING  | | | FATAL_HALT |    |        |
  |    | | old live + | | | (4004,     |    |        |
  |    | | pending    | | |  4010-14,  |    |        |
  |    | +-----+------+ | |  disabled) |    |        |
  |    |       |        | +------------+    |        |
  |    +-------+        |                   |        |
  |    ok: swap & drain | missed ACK / 1006 | Op 7 / |
  |    fail: keep old   |                   | Op 9   |
  |                     v                   | (T/F) /|
  |             +--------------+            | 4007 / |
  |             |    ZOMBIE    |            | 4009   |
  |             |  terminate() |            |        |
  |             +------+-------+            |        |
  |                    |                    v        v
  |                    |        +------------------------+
  |                    +------->|     BACKOFF_WAIT       |
  |                             |  (decorrelated jitter) |
  |                             +-----------+------------+
  |                                         |
  +-----------------------------------------+
    - Resumable (Op 7, Op 9 d:true, 1006):
      Resume on resume_gateway_url (last received seq)
    - Invalidated (Op 9 d:false, 4007, 4009):
      clear session -> fresh Identify on initial gateway URL
```

Key transitions (vertical view for narrow screens):

- **Transport open, heartbeat, replay, and session readiness:** `DISCONNECTED` → `TRANSPORT_OPEN` (TCP/TLS upgrade and server `Hello`, where heartbeat timers start immediately). Fresh auth (`Identify` → `Ready`, or Slack `hello`) enters `SESSION_ACTIVE` directly. On Discord `Resume`, the gateway enters `REPLAYING`, where **heartbeat handling and durable dispatch ingest must already be active** because Discord delivers missed dispatches before sending `Resumed` to mark the end of replay and transition to `SESSION_ACTIVE`.
- **Slack overlapping rotation (`ROTATING`):** On `disconnect` (`warning` / `refresh_requested`), open a **separate pending replacement attempt** while keeping the existing active socket ingesting and ACKing on its own socket. Once the replacement reaches `hello`, promote it and drain/close the old socket while still accepting and ACKing any in-flight envelopes on either open socket. If the replacement handshake fails, **retain the old active socket** and retry replacement with backoff (falling back to normal reconnect only if the old socket also drops).
- **Discord reconnect and invalidation paths:** `Opcode 7 (Reconnect)`, `Opcode 9 (Invalid Session, d: true)`, missed Heartbeat ACK (`terminate()`), or `1006` transition through `BACKOFF_WAIT` to `Resume` on `resume_gateway_url` using the last received dispatch `s`. `Opcode 9 (Invalid Session, d: false)`, `4007`, or `4009` clear session state and perform a fresh `Identify` on the **initial gateway URL**.
- **Fatal halt:** Non-reconnectable codes (`4004`, `4010`–`4014`, or Slack `link_disabled`) transition directly to `FATAL_HALT` and alert operators without retrying.

### Application-Level vs. RFC 6455 Ping/Pong Through Reverse Proxies

Reverse proxies enforce strict idle timeouts that silently kill quiet WebSockets:

- **NGINX:** By default, [NGINX WebSocket proxying](https://nginx.org/en/docs/http/websocket.html) closes a proxied WebSocket if the upstream server transmits no data within **60 seconds** (`proxy_read_timeout`). Operators must either raise `proxy_read_timeout` or emit periodic ping frames faster than the proxy timeout.
- **Cloudflare:** [Cloudflare WebSockets](https://developers.cloudflare.com/network/websockets/) terminate idle connections when no data flows in either direction for the configured idle window; Cloudflare explicitly recommends implementing a client-side heartbeat to keep long-lived connections alive and enabling **Session Affinity** on load-balanced origins so reconnects land on the same stateful backend.
- **Caddy:** [Caddy's `reverse_proxy`](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) upgrades WebSockets automatically without manual header wiring, but **forcibly closes upgraded streams on config unload/reload by default** unless `stream_close_delay` is configured. That reload behavior is distinct from its optional `stream_timeout` (default: no timeout) and upstream `read_timeout`/`write_timeout` (default: no timeout), as well as any CDN or NAT sitting in front of Caddy.

More importantly, **RFC 6455 Pong frames do not always prove application liveness**. In many stacks, the WebSocket library or an intermediate proxy auto-replies to protocol-level Pings on the I/O layer even if the application's message router or event loop is deadlocked. Use RFC 6455 Ping/Pong to keep NATs and proxies warm and detect dead TCP paths, and pair it with an **application-level heartbeat + ACK** whenever the upstream protocol supports one.

### Hard Termination and Monotonic Clocks

In Node.js runtimes using [`ws`](https://github.com/websockets/ws), the official broken-connection pattern tracks liveness across ping intervals and calls **`ws.terminate()`**—never `ws.close()`—when a peer misses a Pong. Calling `ws.close()` attempts a graceful RFC 6455 close handshake over a TCP socket that is already blackholed, delaying cleanup until the close timeout expires.

Similarly, never compute heartbeat deadlines or elapsed silence durations using wall-clock `Date.now()`. NTP clock steps, VM live migrations, or laptop sleep/wake events can jump wall-clock time backward (freezing a deadline) or forward (triggering false zombie kills across every socket at once). Measure elapsed durations with a **monotonic clock** via Node.js [`performance.now()`](https://nodejs.org/api/perf_hooks.html) (or `process.hrtime.bigint()`), and treat a sudden event-loop stall or host resume as a cue to send an immediate probe rather than blindly trusting stale timer state.

### Exponential Backoff with Decorrelated Jitter

When an upstream gateway restarts and drops thousands of agent connections simultaneously, naive fixed or plain exponential backoff causes synchronized retry waves (**thundering herds**) that knock the recovering gateway back offline. In his foundational [AWS Architecture Blog analysis](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/), Marc Brooker showed that randomizing backoff dramatically lowers server contention and improves recovery time. Two strategies stand out:

- **Full Jitter:** `sleep = random(0, min(cap, base * 2^attempt))` — minimizes total server work under heavy contention.
- **Decorrelated Jitter:** `sleep = min(cap, random(base, previous_sleep * 3))` — scales each delay from the previous sleep rather than a rigid attempt counter, spreading reconnects across a wide window while often achieving faster overall fleet recovery.

Reset the backoff state only after a connection has remained healthy past a minimum stability threshold (e.g., 30–60 seconds of active heartbeats), not immediately upon TCP `open`; otherwise, an instant server-side kick after handshake degenerates into a tight reconnect storm.

### Single-Connection Lease and Epoch Fencing

Long-running agent daemons frequently suffer from **duplicate-consumer bugs** during supervisor restarts or reconnect races:

1. **Role-aware epoch fencing (never drop live rotation traffic):** Assign a unique monotonic `socketEpoch` to each socket instance, but separate **shared connection-state mutations** from **message ingest**. On single-socket reconnects, fence `error`, `close`, and reconnect-timer callbacks against `activeEpoch` so a late `close` from a terminated zombie cannot tear down the healthy replacement. During **overlapping rotation** (such as Slack Socket Mode), track the `pending` replacement attempt separately from the `active` socket—do **not** increment a single `currentEpoch` on dial and drop old-socket messages before promotion, or an active old socket will silently discard envelopes while the replacement is handshaking (or after a failed replacement handshake). Keep ingest and per-socket ACKs enabled on every eligible open socket (`active`, and `draining` until closed), and fence only transitions that mutate shared gateway state.
2. **Cross-process single-consumer lease:** For single-instance bots on cluster-mode platforms (like Lark/Feishu) or single-session gateways, acquire an OS file lock or lease before opening the WebSocket so a stray background process cannot silently siphon incoming events.

### Bounded Buffers, `maxPayload`, and Decoupled ACKs

An AI agent turn can take 5–60 seconds of LLM reasoning and tool calls, while messaging gateways expect event acknowledgments in under 3 seconds. The two failure mechanisms are distinct: **starting asynchronous LLM I/O and awaiting it** before returning delays the platform ACK whenever the ACK depends on handler completion (for example, awaiting inside Lark's `eventDispatcher.invoke` or before sending Slack's `envelope_id`), whereas **synchronous CPU work** blocks the Node.js event loop itself and stalls heartbeat timers and all other sockets.

Instead, keep the WebSocket gateway loop thin, restart-safe, and strictly bounded:

- **Atomic durable admission before ACK:** Never record a dedup hit *before* admission succeeds (otherwise a failed enqueue suppresses upstream retries), and never treat an in-memory enqueue alone as restart-safe (a process crash after ACK loses the event with no upstream retry). For restart-safe delivery, **atomically commit both the recoverable work item and its dedup identity** to durable storage before returning a successful ACK. Distinguish **committed duplicates** (return a success ACK so the platform stops retrying) from **in-flight admissions** (do not suppress retries before commit).
- **Protocol-specific handling when admission fails (queue full or write error):**
  - *Slack Socket Mode:* Omit the `{ "envelope_id": ... }` ACK (or let the write fail) so Slack retries delivery.
  - *Lark Node SDK (`WSClient`):* Reject/throw from the handler so `WSClient` encodes an HTTP `500` response frame rather than `200`, triggering platform retry.
  - *Discord Gateway:* Because Discord has no per-event application ACK and `Resume` advances from the last *received* sequence `s`, a failed durable write creates an explicit **durability gap** that normal `Resume` cannot repair (for example, if dispatch 41 is committed, dispatch 42 is received, and persisting 42 fails, resuming from 42 replays 43+ while 42 is still missing from the durable queue). Keep the protocol receive cursor distinct from worker progress, record/surface the gap explicitly, and reconcile from an authoritative REST/state API where available—or report degraded delivery when reconciliation is unavailable.
- **Separate immediate-response payloads from async event ingest:** When a platform interaction requires an immediate response body within the 3-second budget (such as Slack envelopes with `accepts_response_payload: true` or interactive card callbacks), return a fast lightweight acknowledgment payload on that path and send the full LLM result asynchronously via follow-up API (`response_url` or message update).
- **Bound ingress and egress memory:** Configure an explicit `maxPayload` on `ws` servers/clients rather than accepting the **100 MiB** default, and monitor `ws.bufferedAmount` before writing outbound frames—applying backpressure or terminating chronically stalled peers before queued frames exhaust heap memory.

## 5. Failure Modes and Implementation Checklist

### Common production failure modes

- **Silent zombie blackout:** *Symptom:* Daemon is running and reports `OPEN`, but stops receiving messages for hours until restarted. *Root cause:* NAT/proxy evicted an idle TCP session with no `FIN`/`RST`, and the client lacked an active heartbeat + ACK watchdog. *Mitigation:* Send heartbeats below the shortest proxy idle timeout (e.g., 25–30 s) and call `ws.terminate()` immediately on a missed ACK.
- **Reconnect stomps the new socket (or rotation drops the old one):** *Symptom:* Gateway flaps in a rapid disconnect/reconnect loop after a transient drop, or silently drops events during Slack rotation. *Root cause:* Delayed `close` callback from an old zombie clears active timers, or a naive single-epoch guard drops messages from a still-live old socket while a replacement is handshaking. *Mitigation:* Track pending replacement attempts separately, keep ingest and per-socket ACKs active on eligible overlapping sockets, and fence shared state transitions by socket epoch/role.
- **Lost session replay, worker crash, or Discord admission gap:** *Symptom:* Every brief network hiccup triggers a full `Identify` and drops in-flight events, a worker crash loses already-received dispatches, or a failed local write drops a Discord dispatch even after a successful `Resume`. *Root cause:* Closing a dead Discord-style gateway with code `1000` or `1001` invalidates server-side session state, or assuming `Resume` can rewind to an older business-processed sequence or repair an unpersisted dispatch. *Mitigation:* Terminate zombies with a non-`1000`/`1001` code (or hard `terminate()`), reconnect to `resume_gateway_url` with the **last received** dispatch sequence `s` (keeping durable ingest active during replay before `Resumed`), recover lagging or crashed worker jobs from local durable storage, and treat any failed Discord admission as an explicit gap to reconcile via authoritative APIs or report as degraded delivery.
- **Duplicate event storm or silent loss on admission failure:** *Symptom:* Agent replies to the same user message 2–3 times, or drops messages across restarts or queue saturation. *Root cause:* Awaiting LLM I/O on the ACK path exceeded the ~3-second budget, or ACKing an in-memory queue / recording dedup before durable commit suppressed retries or lost uncommitted work on crash. *Mitigation:* Atomically commit work and dedup identity to durable storage before ACKing, ACK known committed duplicates, fail/omit ACK on admission failure per protocol (omit Slack `envelope_id`, throw in Lark `eventDispatcher.invoke`), and handle immediate-response payloads on a separate fast path.
- **Split-brain event loss:** *Symptom:* An unpredictable subset of incoming messages vanishes with no errors in the active daemon's logs. *Root cause:* An orphaned process holds a second cluster-mode WebSocket connection with the same credentials, causing the platform to route events randomly to the wrong or dead consumer. *Mitigation:* Enforce a single-instance lock/lease and verify old processes exit cleanly before starting replacements.
- **Infinite reconnect loop on bad credentials:** *Symptom:* Daemon hammers the gateway endpoint every few seconds after a token revocation or intent misconfiguration. *Root cause:* Treating fatal close codes (`4004`, `4010`–`4014`, `link_disabled`) identically to transient network errors. *Mitigation:* Classify close codes into resumable, re-identify, and fatal-halt buckets; stop and alert on fatal codes.

### Implementation checklist

1. **Enforce active heartbeat + ACK liveness.** Probe faster than the strictest intermediary timeout (e.g., under NGINX's 60 s default), add initial jitter on connect, and pair transport Ping/Pong with application-level Heartbeat ACKs wherever supported.
2. **Use monotonic clocks and hard termination.** Measure heartbeat elapsed times with `performance.now()` / `process.hrtime.bigint()`, and destroy unresponsive sockets with `terminate()` rather than waiting on a `close()` handshake.
3. **Fence shared state transitions without dropping overlapping rotation traffic.** Track pending replacement sockets separately from active/draining sockets so both eligible sockets keep ingesting and ACKing during Slack-style rotation while stale `close`/`error` callbacks cannot stomp shared state, and hold a process lease to prevent duplicate cluster-mode consumers.
4. **Implement explicit close-code routing and protocol-accurate resumption.** Separate resumable drops (Discord `Opcode 7`, `Opcode 9 d: true`, `1006` → `resume_gateway_url` with `session_id` + last received `seq`; MCP Streamable HTTP `Last-Event-ID` when supported + `MCP-Session-Id` when issued + `retry` when supplied), fresh-identify errors (Discord `4007`/`4009`/`Opcode 9 d: false` on the initial gateway URL; MCP `404` → fresh `InitializeRequest`), and fatal non-retryable codes (`4004`, `4010`–`4014`, `link_disabled`).
5. **Back off with decorrelated or full jitter, and reset only after stability.** Compute retry delays with `min(cap, random(base, prev * 3))` (or full jitter) and reset the backoff state only after the new connection survives a stability window.
6. **Decouple durable admission and ACK from agent execution.** Atomically commit work and dedup identity before returning a success ACK, ACK committed duplicates, omit/fail ACKs on admission failure per protocol (or surface and reconcile/report durability gaps on ACK-less protocols like Discord), separate immediate-response payloads from async LLM turns, and avoid both awaiting LLM I/O on the ACK path and synchronous CPU work on the event loop.
7. **Bound memory and instrument gateway health.** Set an explicit `maxPayload`, monitor `ws.bufferedAmount`, and log structured metrics for connection uptime, reconnect reasons/close codes, zombie terminations, ACK latency, admission failures, and missed-heartbeat counts.

---

## References

- IETF RFC 9293, *Transmission Control Protocol (TCP)* (§§3.5.1–3.6.1 Half-Open and Half-Closed Connections) — [rfc-editor.org/rfc/rfc9293.html#section-3.5.1](https://www.rfc-editor.org/rfc/rfc9293.html#section-3.5.1)
- IETF RFC 6455, *The WebSocket Protocol* (§5.5 Control Frames, §5.5.2 Ping, §7.4 Status Codes) — [datatracker.ietf.org/doc/html/rfc6455#section-5.5.2](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5.2)
- Discord Developer Documentation, *Gateway* (Hello, Heartbeating, Resuming, Reconnect, Invalid Session, Zombie Connections) — [docs.discord.com/developers/events/gateway](https://docs.discord.com/developers/events/gateway)
- Discord Developer Documentation, *Opcodes and Status Codes* (Gateway Close Event Codes 4000–4014) — [docs.discord.com/developers/topics/opcodes-and-status-codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes)
- Slack Developer Documentation, *Using Socket Mode* (`envelope_id`, `accepts_response_payload`, `disconnect`, `refresh_requested`, multi-connection handoff) — [docs.slack.dev/apis/events-api/using-socket-mode/](https://docs.slack.dev/apis/events-api/using-socket-mode/)
- Lark Open Platform, *Receive Events via Persistent Connection* & Official Node.js SDK (`WSClient`, long-connection mode and receive path) — [open.larksuite.com event-subscription-configure](https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/request-url-configuration-case), [github.com/larksuite/node-sdk (long-connection mode)](https://github.com/larksuite/node-sdk#subscribing-to-events-using-long-connection-mode), [ws-client/index.ts](https://github.com/larksuite/node-sdk/blob/main/ws-client/index.ts)
- Model Context Protocol (MCP), *Transports Specification (2025-11-25)* (Streamable HTTP, `MCP-Session-Id`, `Last-Event-ID`, `retry`, `405`/`404`) — [modelcontextprotocol.io/specification/2025-11-25/basic/transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- Brooker, M. (AWS Architecture Blog), *Exponential Backoff And Jitter* — [aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
- `websockets/ws` for Node.js, *Documentation & Broken Connection Detection* (`terminate()`, `maxPayload`, `bufferedAmount`) — [github.com/websockets/ws](https://github.com/websockets/ws)
- Node.js Documentation, *Performance measurement APIs (`perf_hooks`)* — [nodejs.org/api/perf_hooks.html](https://nodejs.org/api/perf_hooks.html)
- NGINX Documentation, *WebSocket proxying* (`proxy_read_timeout`, ping frames) — [nginx.org/en/docs/http/websocket.html](https://nginx.org/en/docs/http/websocket.html)
- Cloudflare Documentation, *WebSockets* (Idle timeout, client heartbeats, Session Affinity) — [developers.cloudflare.com/network/websockets/](https://developers.cloudflare.com/network/websockets/)
- Caddy Documentation, *`reverse_proxy` directive* — [caddyserver.com/docs/caddyfile/directives/reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
