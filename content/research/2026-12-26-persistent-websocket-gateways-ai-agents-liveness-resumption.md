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

TCP provides reliable ordered delivery, not instantaneous disconnect detection. If a remote peer crashes cleanly, its kernel sends a `FIN` or `RST` segment and the local socket transitions to closed immediately. In real networks, however, connections frequently break at intermediate hops: stateful NAT gateways evict idle translations, mobile links switch interfaces, or cloud load balancers drain an upstream instance without forwarding a reset. When neither side is transmitting, the local TCP stack has no reason to probe the path, leaving a **half-open (zombie) socket** that looks healthy to the application until a write triggers TCP retransmission timeouts—which can take minutes under default OS settings.

[RFC 6455](https://datatracker.ietf.org/doc/html/rfc6455) (The WebSocket Protocol) defines three control frames (`Opcode` values `0x8`–`0xA`) to manage connection lifecycle and liveness at the framing layer:

- **Control-frame constraints (§5.5):** Control frames carry a payload of at most **125 bytes**, MUST NOT be fragmented, and may be injected into the middle of a fragmented data message so liveness checks do not stall behind large payloads.
- **Ping (`0x9`) and Pong (`0xA`) (§5.5.2–5.5.3):** Either endpoint may send a Ping at any time; the peer must reply with a Pong echoing the exact application data payload as soon as practical (if multiple Pings arrive before a response is sent, the peer may reply only to the most recent one). RFC 6455 also permits an **unsolicited Pong** as a unidirectional heartbeat—useful for refreshing NAT and proxy idle timers, though it proves nothing about remote responsiveness because no reply is expected.
- **Close handshake (`0x8`) and code `1006` (§5.5.1, §7.4.1):** A graceful close exchanges Close frames carrying an optional 2-byte status code (`1000` normal closure, `1001` going away) before tearing down TCP. When the underlying transport drops without a Close frame ever arriving, RFC 6455 designates the synthetic local status code **`1006` (Abnormal Closure)**—a status code that must never be sent on the wire, only synthesized locally to signal an ungraceful drop.

Crucially, RFC 6455 leaves Ping cadence, Pong timeouts, and reconnection policies entirely to the application protocol. A gateway that relies solely on OS TCP keepalives or passive `close` listeners will inevitably suffer silent blackouts.

## 2. Protocol Case Studies: Heartbeats, Resumption, and Graceful Rotation

Major messaging platforms have converged on explicit application-layer contracts on top of WebSockets to solve three distinct problems: detecting zombies quickly, replaying missed events without full state reloads, and rotating connections cleanly during server deployments.

### Discord Gateway: Jittered Heartbeats, Zombie Close Codes, and Resumption

The [Discord Gateway](https://docs.discord.com/developers/events/gateway) is one of the clearest reference designs for stateful, resumable WebSocket gateways:

1. **Hello and jittered first heartbeat:** Immediately after connecting, the server sends `Opcode 10 (Hello)` containing `heartbeat_interval` in milliseconds. The client must wait `heartbeat_interval * jitter` (where `jitter` is a random float in `(0, 1)`) before sending its first `Opcode 1 (Heartbeat)` carrying the last received dispatch sequence number `s` (or `null`), and then repeat at `heartbeat_interval`. Initial jitter prevents synchronized heartbeat spikes after mass reconnects.
2. **Zombie detection via Heartbeat ACK:** The server replies to every heartbeat with `Opcode 11 (Heartbeat ACK)`. If a client does not receive a Heartbeat ACK before the next heartbeat is due, Discord defines the connection as **zombied** and instructs the client to immediately terminate the socket with a **non-`1000` / non-`1001` close code** (for example `4000`), then reconnect and attempt to resume. Sending `1000` or `1001` tells Discord to invalidate the session on the server, forfeiting replay.
3. **Stateful resumption via `resume_gateway_url`:** Upon successful authentication (`Opcode 2 Identify`), the `Ready` dispatch returns both `session_id` and a dedicated `resume_gateway_url`. On reconnect, the client connects to `resume_gateway_url` (not the initial discovery URL) and sends `Opcode 6 (Resume)` with `{ token, session_id, seq }` so the server replays missed events. If resumption fails, the server emits `Opcode 9 (Invalid Session)` with a boolean indicating whether the session is resumable or requires a fresh `Identify`.
4. **Fatal vs. recoverable close codes:** Discord's [Gateway Close Event Codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes) explicitly separate transient failures from configuration errors. Codes `4000`–`4003`, `4005`, `4007` (Invalid seq), `4008` (Rate limited), and `4009` (Session timed out) are reconnectable (`Reconnect: true`), whereas **`4004` (Authentication failed)** and **`4010`–`4014`** (Invalid shard, Sharding required, Invalid API version, Invalid/Disallowed intents) are **non-reconnectable (`Reconnect: false`)**. A compliant gateway must halt and alert on fatal codes instead of entering an infinite reconnect loop that triggers IP bans.

### Slack Socket Mode: Application ACKs and Proactive Connection Rotation

[Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) takes a complementary approach tailored to event-driven apps behind firewalls:

- **Short-lived URLs and `hello` lifetime hints:** Clients call `apps.connections.open` over HTTPS to obtain a fresh WebSocket URL. After connecting, Slack sends a `hello` message containing `debug_info.approximate_connection_time` (in seconds) estimating how long the connection will persist before a scheduled refresh. Developers can even append `&debug_reconnects=true` to shorten the rotation cycle to **360 seconds** for deterministic reconnect testing.
- **Explicit `envelope_id` acknowledgment:** Every incoming event envelope carries a unique `envelope_id`. The client must send back `{ "envelope_id": "<id>" }` over the WebSocket to acknowledge receipt; failing to acknowledge promptly causes Slack to retry delivery. Decoupling this fast ACK from slow LLM processing is essential for agent runtimes.
- **Server-initiated rotation and multi-connection handoff:** Slack refreshes Socket Mode connections every few hours. It may send `{ "type": "disconnect", "reason": "warning" }` roughly **10 seconds** before closing, followed by `{ "type": "disconnect", "reason": "refresh_requested" }` (or `link_disabled` if Socket Mode was turned off). Because Slack allows up to **10 concurrent WebSocket connections** per app, high-availability gateways can open the replacement connection *before* draining and closing the old one—eliminating the blind window during routine rotations.

### Enterprise IM Long-Connection Gateways (Lark / Feishu)

Enterprise collaboration platforms such as [Lark / Feishu Open Platform](https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/request-url-configuration-case) (implemented in the official [Lark Node SDK](https://github.com/larksuite/node-sdk) via `Lark.WSClient`) expose a similar outbound persistent-connection model for enterprise self-built apps:

- **Strict ACK latency budget:** Event handlers invoked over the persistent connection must return within **3 seconds** without throwing unhandled exceptions, or the platform treats delivery as failed and triggers retries.
- **Cluster-mode delivery semantics:** When multiple client instances connect with the same app credentials, events are delivered in **cluster mode** (to one active connection) rather than broadcast to all connections. While convenient for horizontal scaling, this creates a subtle hazard for single-node AI agents: if an orphaned daemon process keeps a stale WebSocket open alongside a restarted process, half of the user's messages silently disappear into the dead or wrong consumer.

## 3. Transport Architecture: Persistent WebSockets vs. MCP Streamable HTTP

Not every agent transport benefits from a pinned WebSocket. The [Model Context Protocol (MCP) Streamable HTTP transport (2025-11-25 specification)](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) demonstrates how modern agent tool protocols achieve resumable streaming over standard HTTP + Server-Sent Events (SSE):

- **Unified endpoint with request-scoped and standalone SSE:** Clients send JSON-RPC messages via HTTP `POST` and may receive either a plain JSON response or an SSE stream; clients can also open an HTTP `GET` SSE stream for unsolicited server-to-client messages. Stateful servers assign a cryptographically secure `Mcp-Session-Id` header at initialization, which clients attach to all subsequent requests.
- **Primed `Last-Event-ID` resumability:** When initiating an SSE stream, the server SHOULD immediately send an SSE event with an `id` and an empty data field to prime the client's resume cursor. Event IDs encode enough context to correlate back to the originating stream. If the connection drops, the client issues an HTTP `GET` with the `Last-Event-ID` header, and the server replays missed messages for that stream.
- **Intentional server disconnect with `retry` pacing:** Unlike a WebSocket server that must hold idle TCP sockets open indefinitely, an MCP Streamable HTTP server MAY close an SSE connection at any time without terminating the logical stream—sending a standard SSE `retry` field (in milliseconds) before closing so the client respects backoff before reconnecting with `Last-Event-ID`.

### Choosing between Persistent WebSockets and Streamable HTTP

- **Connection topology:** Persistent WebSockets excel when the agent runtime sits behind NAT and must receive unsolicited push events from an IM platform (Discord, Slack, Lark) with sub-second bidirectional latency. Streamable HTTP excels for agent-to-tool-server links running behind standard HTTP load balancers, serverless platforms, and API gateways.
- **Resumption model:** WebSockets require custom application-level cursors (Discord `seq` + `session_id`) or overlapping dual connections (Slack). Streamable HTTP standardizes resumption on `Mcp-Session-Id` + `Last-Event-ID` + `retry` over plain HTTP semantics.
- **Proxy and scale ergonomics:** Long-lived WebSockets pin TCP connections to stateful backend nodes (requiring sticky routing or session affinity); Streamable HTTP allows servers to shed idle sockets deliberately and resume from an event store.

## 4. Runtime Engineering for Long-Running Agent Gateways

Even when the upstream protocol is well-specified, most production outages happen in the local gateway process and the proxies between it and the upstream service.

### Gateway Connection Lifecycle State Machine

```text
                    +------------------+
                    |   DISCONNECTED   |
                    +--------+---------+
                             | connect() [acquire lease, epoch++]
                             v
                    +------------------+
          +-------->|    CONNECTING    |--------+
          |         +--------+---------+        |
          |                  | open + Hello     | timeout / error
          |                  v                  |
          |         +------------------+        |
          |         |    CONNECTED     |        |
          |         | (monotonic ping  |        |
          |         |  & ACK watchdog) |        |
          |         +---+-----+-----+--+        |
          |             |     |     |           |
   refresh_requested    |     |     | fatal     |
   (open replacement    |     |     | close     |
    before draining)    |     |     | (4004,    |
          |             |     |     | 4010-14)  |
          |     missed  |     |     v           |
          |     ACK /   |     | +------------+  |
          |     1006    |     | | FATAL_HALT |  |
          |             |     | +------------+  |
          |             v     |                 |
          |     +-----------+ |                 |
          |     |  ZOMBIE   | |                 |
          |     | terminate | |                 |
          |     +-----+-----+ |                 |
          |           |       |                 |
          |           v       v                 v
          |     +----------------------------------+
          +-----+ BACKOFF_WAIT (decorrelated jitter)|
                | -> Resume (if session valid)     |
                | -> Fresh Identify (if expired)   |
                +----------------------------------+
```

### Application-Level vs. RFC 6455 Ping/Pong Through Reverse Proxies

Reverse proxies enforce strict idle timeouts that silently kill quiet WebSockets:

- **NGINX:** By default, [NGINX WebSocket proxying](https://nginx.org/en/docs/http/websocket.html) closes a proxied WebSocket if the upstream server transmits no data within **60 seconds** (`proxy_read_timeout`). Operators must either raise `proxy_read_timeout` or emit periodic ping frames faster than the proxy timeout.
- **Cloudflare:** [Cloudflare WebSockets](https://developers.cloudflare.com/network/websockets/) terminate idle connections when no data flows in either direction for the configured idle window; Cloudflare explicitly recommends implementing a client-side heartbeat to keep long-lived connections alive and enabling **Session Affinity** on load-balanced origins so reconnects land on the same stateful backend.
- **Caddy:** [Caddy's `reverse_proxy`](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) upgrades WebSockets automatically without manual header wiring, but connections still remain subject to upstream read/write timeouts and any CDN or NAT sitting in front of Caddy.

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

1. **In-process epoch fencing:** Assign a monotonically increasing `connectionEpoch` integer to every outbound socket attempt. Every `message`, `pong`, `error`, and `close` handler checks `if (epoch !== currentEpoch) return;` before mutating gateway state. Without epoch fencing, a late `close` event from a terminated zombie socket can tear down the newly established healthy replacement.
2. **Cross-process single-consumer lease:** For single-instance bots on cluster-mode platforms (like Lark/Feishu) or single-session gateways, acquire an OS file lock or lease before opening the WebSocket so a stray background process cannot silently siphon half of the incoming events.

### Bounded Buffers, `maxPayload`, and Decoupled ACKs

An AI agent turn can take 5–60 seconds of LLM reasoning and tool calls, while messaging gateways expect event acknowledgments in under 3 seconds. Running agent inference inline inside a WebSocket `message` handler blocks the event loop, misses ACKs, triggers duplicate event redeliveries, and stalls heartbeat timers.

Instead, keep the WebSocket gateway loop thin and strictly bounded:

- **Acknowledge and enqueue immediately:** Validate and deduplicate incoming event IDs, push the payload onto a **bounded in-memory or durable queue**, and return the platform ACK (`envelope_id` or SDK callback) within milliseconds.
- **Bound ingress and egress memory:** Configure an explicit `maxPayload` on `ws` servers/clients rather than accepting the **100 MiB** default, and monitor `ws.bufferedAmount` before writing outbound frames—applying backpressure or terminating chronically stalled peers before queued frames exhaust heap memory.

## 5. Failure Modes and Implementation Checklist

### Common production failure modes

- **Silent zombie blackout:** *Symptom:* Daemon is running and reports `OPEN`, but stops receiving messages for hours until restarted. *Root cause:* NAT/proxy evicted an idle TCP session with no `FIN`/`RST`, and the client lacked an active heartbeat + ACK watchdog. *Mitigation:* Send heartbeats below the shortest proxy idle timeout (e.g., 25–30 s) and call `ws.terminate()` immediately on a missed ACK.
- **Reconnect stomps the new socket:** *Symptom:* Gateway flaps in a rapid disconnect/reconnect loop after a single transient drop. *Root cause:* Delayed `close` callback from the old zombie socket clears active timers or triggers another reconnect on the newly opened socket. *Mitigation:* Fence every socket event handler with a monotonic `connectionEpoch`.
- **Lost session replay on zombie close:** *Symptom:* Every brief network hiccup triggers a full `Identify` and drops in-flight events. *Root cause:* Closing a dead Discord-style gateway with code `1000` or `1001`, invalidating server-side session state. *Mitigation:* Terminate zombies with a non-`1000`/`1001` code (or hard `terminate()`), reconnect to `resume_gateway_url`, and replay from the last processed sequence number.
- **Duplicate event storm during slow LLM turns:** *Symptom:* Agent replies to the same user message 2–3 times. *Root cause:* Blocking the WebSocket handler on LLM execution exceeded the platform's ~3-second ACK timeout, triggering retries. *Mitigation:* Persist/enqueue and ACK immediately, and deduplicate by platform event ID with a bounded TTL cache.
- **Split-brain event loss:** *Symptom:* Roughly half of incoming messages vanish with no errors in the active daemon's logs. *Root cause:* An orphaned process holds a second cluster-mode WebSocket connection with the same credentials. *Mitigation:* Enforce a single-instance lock/lease and verify old processes exit cleanly before starting replacements.
- **Infinite reconnect loop on bad credentials:** *Symptom:* Daemon hammers the gateway endpoint every few seconds after a token revocation or intent misconfiguration. *Root cause:* Treating fatal close codes (`4004`, `4010`–`4014`, `link_disabled`) identically to transient network errors. *Mitigation:* Classify close codes into resumable, re-identify, and fatal-halt buckets; stop and alert on fatal codes.

### Implementation checklist

1. **Enforce active heartbeat + ACK liveness.** Probe faster than the strictest intermediary timeout (e.g., under NGINX's 60 s default), add initial jitter on connect, and pair transport Ping/Pong with application-level Heartbeat ACKs wherever supported.
2. **Use monotonic clocks and hard termination.** Measure heartbeat elapsed times with `performance.now()` / `process.hrtime.bigint()`, and destroy unresponsive sockets with `terminate()` rather than waiting on a `close()` handshake.
3. **Fence every socket callback with a monotonic `connectionEpoch`.** Ignore late `close`, `error`, and `message` events from superseded sockets, and use a process lease to prevent duplicate cluster-mode consumers.
4. **Implement explicit close-code routing and session resumption.** Separate resumable drops (reconnect to `resume_gateway_url` with `session_id`/`seq`, or `Last-Event-ID` for MCP Streamable HTTP), fresh-identify errors (`4007`/`4009`/non-resumable `Invalid Session`), and fatal non-retryable codes (`4004`, `4010`–`4014`).
5. **Back off with decorrelated or full jitter, and reset only after stability.** Compute retry delays with `min(cap, random(base, prev * 3))` (or full jitter) and reset the backoff state only after the new connection survives a stability window.
6. **Decouple WebSocket ingest from agent execution.** Deduplicate by event ID, enqueue to a bounded queue, and send platform ACKs immediately—never await LLM or tool execution on the socket read path.
7. **Bound memory and instrument gateway health.** Set an explicit `maxPayload`, monitor `ws.bufferedAmount`, and log structured metrics for connection uptime, reconnect reasons/close codes, zombie terminations, ACK latency, and missed-heartbeat counts.

---

## References

- IETF RFC 6455, *The WebSocket Protocol* (§5.5 Control Frames, §7.4 Status Codes) — [datatracker.ietf.org/doc/html/rfc6455](https://datatracker.ietf.org/doc/html/rfc6455)
- Discord Developer Documentation, *Gateway* (Hello, Heartbeating, Resuming, Zombie Connections) — [docs.discord.com/developers/events/gateway](https://docs.discord.com/developers/events/gateway)
- Discord Developer Documentation, *Opcodes and Status Codes* (Gateway Close Event Codes 4000–4014) — [docs.discord.com/developers/topics/opcodes-and-status-codes](https://docs.discord.com/developers/topics/opcodes-and-status-codes)
- Slack Developer Documentation, *Using Socket Mode* (`envelope_id`, `disconnect`, `refresh_requested`, multi-connection handoff) — [docs.slack.dev/apis/events-api/using-socket-mode/](https://docs.slack.dev/apis/events-api/using-socket-mode/)
- Lark Open Platform, *Receive Events via Persistent Connection* & Official Node.js SDK (`WSClient`) — [open.larksuite.com event-subscription-configure](https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-/request-url-configuration-case), [github.com/larksuite/node-sdk](https://github.com/larksuite/node-sdk)
- Model Context Protocol (MCP), *Transports Specification (2025-11-25)* (Streamable HTTP, `Mcp-Session-Id`, `Last-Event-ID`, `retry`) — [modelcontextprotocol.io/specification/2025-11-25/basic/transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- Brooker, M. (AWS Architecture Blog), *Exponential Backoff And Jitter* — [aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
- `websockets/ws` for Node.js, *Documentation & Broken Connection Detection* (`terminate()`, `maxPayload`, `bufferedAmount`) — [github.com/websockets/ws](https://github.com/websockets/ws)
- Node.js Documentation, *Performance measurement APIs (`perf_hooks`)* — [nodejs.org/api/perf_hooks.html](https://nodejs.org/api/perf_hooks.html)
- NGINX Documentation, *WebSocket proxying* (`proxy_read_timeout`, ping frames) — [nginx.org/en/docs/http/websocket.html](https://nginx.org/en/docs/http/websocket.html)
- Cloudflare Documentation, *WebSockets* (Idle timeout, client heartbeats, Session Affinity) — [developers.cloudflare.com/network/websockets/](https://developers.cloudflare.com/network/websockets/)
- Caddy Documentation, *`reverse_proxy` directive* — [caddyserver.com/docs/caddyfile/directives/reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
