---
date: "2026-12-08"
title: "Observing the Observer: Diagnosing Event-Loop Stalls and Polling Latency in Node.js Agent Dashboards"
description: "Why synchronous background collectors make healthy HTTP endpoints look slow in single-process Node.js agent dashboards, how to correlate client/edge latency, timestamped collector turns, monitorEventLoopDelay, eventLoopUtilization, and AsyncLocalStorage without full APM, and measured results comparing synchronous, chunked, and worker_threads collection."
tags: ["research", "nodejs", "observability", "event-loop", "perf_hooks", "async-local-storage", "log-rotation", "ai-agents", "performance"]
---

## Executive Summary

Single-host AI agent control planes and observability dashboards are frequently built as single-process Node.js HTTP and Server-Sent Events (SSE) servers. That architecture puts two conflicting workloads on the same thread:

1. **Low-latency serving:** browser polling, SSE streams, liveness/readiness probes (`/api/health`, `/api/health/ready`), and fleet status views.
2. **Periodic background collection:** scanning multi-megabyte JSONL rollout or token-usage logs, querying local SQLite databases, polling process managers, or running synchronous subprocesses.

When a background collector blocks the Node.js event loop for 100 ms to several seconds, *every* concurrent HTTP request and health probe stalls—yet naive route-handler duration logging cannot see the cause. In our local micro-experiment on Node.js v24.23.0 (**Measured**), a synchronous background collector scanning a 45.87 MB (43.75 MiB, 45,870,000 bytes) JSONL file pushed client-observed `/api/health` latency to **108.99 ms** (p95 **90.98 ms**) while the server's own `/api/health` route handler recorded a maximum execution time of **0.26 ms**. Over 99% of the client-observed round-trip time—which includes a fresh TCP connection, kernel queuing, and response transit, since the script does not capture per-request kernel timestamps—elapsed outside the server's synchronous handler body while libuv was held in an unrelated collector (**Inference** from the **Measured** client-versus-handler gap).

What the primary sources and measurements establish:

- **Event-loop delay and utilization measure different failure modes.** `perf_hooks.monitorEventLoopDelay()` captures tail-latency stalls in nanoseconds via an HDR histogram, whereas `performance.eventLoopUtilization()` (ELU) measures the ratio of active to total loop time (**Verified**). In our positive-control run (**Measured**), median delay stayed at the 10.06 ms resolution floor and ELU stayed at a modest 23.9%, yet p99 event-loop delay jumped to 120.85 ms and triggered 5 slow health-check polls (> 50 ms).
- **Detection is not attribution—and handler-only logging misses post-stall requests.** `monitorEventLoopDelay()` proves *that* the loop stalled within a window, not *which* collector caused it, and carries no per-sample timestamp. A healthy `/api/health` handler dispatched *after* a 120 ms collector finishes never overlaps the collector's execution window. Attribution requires correlating **client/edge elapsed time** (keyed by `X-Request-Id` or W3C `traceparent`) with **separate timestamped collector-turn logs**, backed by on-demand profiling (`--cpu-prof` or `node:inspector`).
- **Threshold-gated JSONL logs beat full-trace APM on single-host boxes.** Emitting records only when client/edge latency, server handler latency, HTTP 5xx status, or a synchronous collector turn crosses a threshold keeps steady-state overhead near zero and avoids writing diagnostic noise into the same SQLite database the dashboard is serving.
- **Atomic rename + reopen beats `copytruncate` during successful, serialized rotation.** The `logrotate(8)` manual explicitly warns that `copytruncate` has a race window between copy and truncate where log lines can be lost (**Verified**). In-process size-bounded rotation using atomic `fs.rename()` and descriptor reopening eliminates that race window while capping disk usage, provided bounded queue overflow, reopen failures, and crash-buffered lines are handled explicitly.
- **Offloading beats chunking, and incremental tailing beats full re-reads.** In our benchmark (**Measured**), chunking 180,000 JSONL lines into 500-line `setImmediate` batches cut max client `/api/health` latency from 108.99 ms to 15.20 ms (with residual ~30 ms stalls above the 10 ms floor from synchronous `raw.split('\n')`), while offloading to a persistent `worker_threads` worker reduced max latency to **3.25 ms** and main-thread ELU from 23.9% to **1.4%**—matching the no-collector baseline.

**Evidence labels used in this article:** **Verified** denotes claims checked directly against cited official documentation or man pages; **Measured** denotes results from our reproducible Node.js v24.23.0 micro-experiment in Section 4.1; **Inference** denotes architectural synthesis and recommendations derived from those facts.

## 1. Why Event-Loop Stalls Masquerade as Slow Requests

### 1.1 The Single-Threaded Collision in libuv

The libuv I/O loop is explicitly tied to a single thread (**Verified**, [libuv Design Overview](https://docs.libuv.org/en/v1.x/design.html)). Starting with libuv 1.45.0 (Node.js 20 onward, including the Node.js v24.23.0 runtime used in Section 4.1), libuv runs an **initial backwards-compatibility `timers` pass once before entering the loop**, and then advances through the following steady-state phases on each iteration (**Verified**, [Node.js Event Loop Guide](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)):

1. **Pending callbacks:** deferred I/O callbacks from the previous iteration.
2. **Idle, prepare:** internal libuv handles.
3. **Poll:** calculate the poll timeout, wait for new I/O events (`epoll` on Linux, `kqueue` on macOS/BSD, `IOCP` on Windows), and invoke readable/writable socket callbacks.
4. **Check:** `setImmediate()` callbacks.
5. **Close callbacks:** close handlers such as `socket.on('close', ...)`.
6. **Timers:** due `setTimeout()` and `setInterval()` callbacks (moved *after* `poll` in libuv 1.45.0 / Node.js 20, whereas earlier versions ran timers before polling).

In an AI agent dashboard, a periodic collector typically starts from a timer (stage 6) or an I/O completion callback (stage 3). If that callback executes synchronous JavaScript—`fs.readFileSync()`, `JSON.parse()` over tens of thousands of lines, `child_process.execFileSync()`, or a synchronous SQLite scan—the single thread cannot advance to the next phase until the call stack unwinds (**Verified**, [Node.js Event Loop Guide](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick); [Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)).

While the collector holds the thread:

- Incoming HTTP connections and requests sit unread in the kernel's TCP receive queue because libuv cannot re-enter the `poll` phase.
- Responses already queued on other sockets wait for writable notifications.
- Health-check timers, SSE heartbeats, and request timeouts fire late because libuv cannot re-enter the `timers` phase.

### 1.2 The Handler-Timing Blind Spot

When an operator notices that the dashboard UI feels sluggish or a readiness probe timed out, the first instinct is to log route handler durations (`performance.now()` at request entry minus `res.on('finish')`). That metric is blind to event-loop stalls that occur *before* the HTTP server's `request` event is emitted.

Consider a 120 ms synchronous collector run that starts at `t = 0 ms`:

- At `t = 5 ms`, a browser polls `GET /api/health`. The TCP packet arrives at the kernel immediately.
- From `t = 5 ms` to `t = 120 ms`, libuv is stuck inside the collector. Node.js has not yet entered `poll` to accept the socket or parse the HTTP headers.
- At `t = 120 ms`, the collector returns. libuv enters `poll`, reads the socket, and fires the `/api/health` handler at `t = 120.1 ms`.
- The handler writes `{ "ok": true }` and finishes at `t = 120.2 ms`.

Notice two crucial consequences:

1. **The handler log sees a healthy 0.1 ms response**, while the browser or external probe observes **115.2 ms** (covering TCP setup, kernel wait, handler execution, and response transit).
2. **The collector window `[0, 120 ms]` and the handler window `[120.1, 120.2 ms]` do not overlap.** Any server-side detector that only checks for an active collector *during* the handler's execution window will miss this incident completely.

Conversely, if a request *does* yield across an `await` (for example, querying SQLite or reading a small config file) while an unrelated collector stalls the loop, the route's own timer absorbs the stall and blames the innocent I/O call (**Inference**).

### 1.3 `monitorEventLoopDelay` vs `eventLoopUtilization`

Node.js's `node:perf_hooks` module provides two complementary primitives for observing event-loop health (**Verified**, [Node.js `perf_hooks` API](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions)):

- **Event-Loop Delay (ELD) — `perf_hooks.monitorEventLoopDelay([options])`:**
  - **Measures:** Distribution of scheduling delays in **nanoseconds** via an `ELDHistogram` (extends `Histogram`).
  - **Key characteristics (Verified):** Added in v11.10.0. Default `resolution: 10` ms (interval timer). Exposes `min`, `max`, `mean`, `stddev`, `count`, `exceeds`, `percentile(p)`, `reset()`, `enable()`, and `disable()`. v26.5.0 added `samplePerIteration` (`uv_prepare_t`/`uv_check_t` hooks, which do not wake an idle loop); v26.11.0 added `lowest`, `highest`, and `figures`.
  - **Blind spot:** Reports *that* a stall occurred within a sampling window, not *what code* caused it, and carries no per-sample timestamp. Default interval mode includes the resolution interval in baseline readings (~10 ms at `resolution: 10`), and a stall may only appear on a subsequent timer tick.

- **Event-Loop Utilization (ELU) — `performance.eventLoopUtilization([u1[, u2]])`:**
  - **Measures:** Fraction (`0.0`–`1.0`) of time the loop spent **active** versus **idle** (waiting in `epoll`/`kqueue`/`IOCP`), in high-resolution **milliseconds**.
  - **Key characteristics (Verified):** Added in v14.10.0 / v12.19.0; top-level `perf_hooks.eventLoopUtilization` alias added in v24.12.0 / v25.2.0. Accepts 1 or 2 previous snapshots to compute exact interval deltas.
  - **Blind spot:** Smooths bursts over the sampling window. A single 200 ms freeze once per second looks like a harmless 20% ELU while still breaking 100 ms latency budgets.

Two practical subtleties from the official API docs matter in production (**Verified**):

1. **Interval mode vs per-iteration mode are not directly comparable.** In the default timer mode (`resolution: 10`), an idle process still wakes every 10 ms to sample, and `eld.percentile(50)` sits near ~10 ms (10.06–10.08 ms in our measurements). Node.js v26.5.0's `samplePerIteration: true` hooks `uv_prepare_t` and `uv_check_t` instead so idle loops stay asleep, and the docs explicitly warn that the two modes produce significantly different distributions and must not be compared directly.
2. **Always compute ELU deltas with the API's arguments.** Passing `eventLoopUtilization(prev)` or `eventLoopUtilization(u1, u2)` lets Node.js compute the delta correctly, rather than manually subtracting `active` and `idle` fields.

### 1.4 Detection Is Not Attribution: Pinpointing the Culprit

Once `monitorEventLoopDelay()` confirms a 120 ms stall in a window, you still need to know *which* collector or request held the thread—including when the victim HTTP handler only started *after* the stall ended. On a single-host agent dashboard, three lightweight techniques cover both always-on triage and deep investigation (**Inference**, building on **Verified** Node.js APIs):

1. **Always-on timestamped collector-turn tracking (zero sampling overhead):** Wrap each periodic collector's synchronous work in a lightweight tracker that records `{ name, startedAt, endedAt, syncTurnMs }` (using wall-clock ISO timestamps plus monotonic duration) in a bounded ring buffer, and emits a `slow-collector` JSONL record whenever a single synchronous turn exceeds a budget (e.g., 25 ms). Keeping collector intervals as their own timestamped stream—rather than checking only whether a collector overlaps a request handler—lets you attribute a stall even when `/api/health` runs 0.1 ms *after* the collector unwinds.
2. **Startup or targeted V8 CPU profiling (`--cpu-prof`):** Stabilized in Node.js v22.4.0 / v20.16.0 (**Verified**, [Node.js CLI Docs](https://nodejs.org/api/cli.html)), `--cpu-prof` writes a `.cpuprofile` file on exit that opens directly in Chrome DevTools or VS Code to pinpoint the exact function and line holding the CPU.
3. **On-demand in-process profiling (`node:inspector`):** For long-lived daemons that you do not want to restart with `--cpu-prof`, an owner-gated admin endpoint or signal handler can open an in-process `inspector.Session`, run `Profiler.enable` and `Profiler.start` for a 5–10 second capture window, and write the `.cpuprofile` to a scratch directory without restarting the dashboard.

## 2. Correlating Browser Polling and Fleet Requests with Server-Side Latency

### 2.1 End-to-End Correlation: `X-Request-Id` and W3C `traceparent`

To bridge the gap between what the browser or reverse proxy sees ("`/api/health` took 115 ms") and what the server logs ("handler took 0.1 ms; collector `usage-jsonl-scan` held the loop for 120 ms immediately prior"), every request needs a shared identifier emitted by the client (or generated at the HTTP edge) and echoed in response headers.

- **Minimal internal dashboards:** A random `X-Request-Id` (e.g., `crypto.randomUUID()` or 16-hex-char ID) generated by the browser fetch wrapper and echoed by the server is enough to match a slow browser poll to a single server log line (**Inference**).
- **Multi-service or proxy hops:** Follow the W3C Trace Context `traceparent` header (**Verified**, [W3C Trace Context](https://www.w3.org/TR/trace-context/#traceparent-header)):

```text
traceparent: <version>-<trace-id>-<parent-id>-<trace-flags>
Example:     00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01
```

Specifically, `version` is 2 hex characters (`00`; `ff` is forbidden), `trace-id` is 32 lowercase hex characters (16 bytes, all-zero invalid), `parent-id` is 16 lowercase hex characters (8 bytes, all-zero invalid), and `trace-flags` is 2 hex characters (`01` indicates sampled) (**Verified**). Adopting `traceparent` from day one costs no extra dependencies and remains compatible if you later add a reverse proxy or OpenTelemetry collector.

### 2.2 `AsyncLocalStorage` in Modern Node.js

Passing `requestId` manually through every route, cache lookup, and SQLite helper is error-prone. `AsyncLocalStorage` in `node:async_hooks` (added in v13.10.0 / v12.17.0, stabilized in v16.4.0) propagates a request-scoped store automatically across `async`/`await`, promises, timers, and I/O callbacks (**Verified**, [Node.js `async_context` API](https://nodejs.org/api/async_context.html)).

Historically, `AsyncLocalStorage` relied on `async_hooks`, which added measurable overhead on promise-heavy workloads. Starting in **Node.js 24.0.0**, `AsyncLocalStorage` is backed by V8's `AsyncContextFrame` by default, with `--no-async-context-frame` retained only as a compatibility escape hatch (**Verified**, [Node.js CLI Docs](https://nodejs.org/api/cli.html)).

Two operational rules keep `AsyncLocalStorage` safe and cheap (**Inference**):

- **Store flat primitives, never `req`/`res` objects.** Store `{ requestId, route, startedAt }` rather than full HTTP stream objects so a lingering timer or background promise cannot pin large buffers in the V8 heap.
- **Enter via `als.run(store, fn)` at the HTTP server boundary**, not `enterWith()`, so the store's lifetime is lexically scoped to the request handler.

### 2.3 Designing a Threshold-Gated Slow-Request and Collector Log

Running a full distributed tracing stack (OpenTelemetry collector + Tempo/Jaeger + storage) on a single-host AI agent machine often consumes more RAM and disk than the dashboard itself. A **threshold-gated JSONL telemetry design** delivers most of the diagnostic value at a fraction of the footprint—*provided* it does not rely solely on server handler-window overlap (**Inference**).

Why a server-only handler rule is not enough: in the Section 1.2 incident, the collector finishes at `t = 120 ms` and the healthy `/api/health` handler runs from `120.1 ms` to `120.2 ms`. If the server only logs requests where `handlerMs >= SLOW_MS` or where an active collector overlaps `[handlerStartedAt, handlerEndedAt]`, it emits **zero** records for that slow `200 OK` response, even when `X-Request-Id` is attached. Meanwhile, `eldWindowMaxMs` from `monitorEventLoopDelay()` is a coarse interval maximum without per-sample timestamps and may not update until a later tick—useful to confirm loop distress, not to attribute a specific request.

Instead, record **two complementary, threshold-gated streams** and correlate them by `requestId` and time interval:

1. **Client or HTTP-edge slow-request record** (emitted by the reverse proxy access log or browser fetch wrapper when `clientMs >= SLOW_MS`, e.g., 100 ms, or `status >= 500`): captures the full request interval `[clientStartedAt, clientEndedAt]` and `requestId`, catching slow `200 OK` responses whose server handler was fast. Optionally echo `Server-Timing: handler;dur=0.14` from Node.js so the client/edge record already distinguishes server-handler time from pre-handler queue delay.
2. **Server slow-handler and timestamped collector-turn records** (emitted by Node.js to its rotated JSONL file):
   - Emit a `slow-handler` record when `handlerMs >= SLOW_MS` or `status >= 500`.
   - Separately emit a `slow-collector` record whenever any wrapped synchronous collector turn exceeds budget (e.g., `syncTurnMs >= 25 ms`), recording its exact `[startedAt, endedAt]` interval alongside the latest window ELD/ELU snapshot as coarse context.

**Stream 1 — Client or HTTP-edge slow-request record** (flags the slow `200 OK`):

```json
{
  "type": "edge-slow-request",
  "requestId": "9f3c2a1b8e4d7012",
  "method": "GET",
  "route": "/api/health",
  "status": 200,
  "clientStartedAt": "2026-12-08T01:15:42.005Z",
  "clientEndedAt": "2026-12-08T01:15:42.120Z",
  "clientMs": 115.2,
  "serverHandlerMs": 0.14
}
```

**Stream 2 — Server timestamped collector-turn record** (logged independently):

```json
{
  "type": "slow-collector",
  "collector": "usage-jsonl-scan",
  "startedAt": "2026-12-08T01:15:42.000Z",
  "endedAt": "2026-12-08T01:15:42.120Z",
  "syncTurnMs": 120.0,
  "eldWindowMaxMs": 127.0,
  "eluWindowPct": 23.9
}
```

When triaging a slow `requestId`, join the client/edge interval `[clientStartedAt, clientEndedAt]` against all `slow-collector` intervals that overlap it (allowing for small clock skew if the browser is remote; on a same-host reverse proxy like Caddy or Nginx, clocks are shared). That catches both mid-handler stalls *and* pre-handler stalls where the handler ran cleanly afterward.

- **Keep diagnostic logs out of SQLite.** Writing slow-request or collector telemetry into the same SQLite database that serves dashboard queries can trigger `SQLITE_BUSY` lock contention precisely when the system is already degraded (**Inference**). Append to a dedicated, rotated JSONL file on disk using non-blocking writes with a bounded in-memory buffer that drops excess telemetry lines if backpressure builds, so logging never stalls the loop it is observing.

### 2.4 Verifying the Detector with Positive and Negative Controls

Before trusting a slow-request logger or event-loop stall detector in production, test it using standard positive and negative controls (**Inference**, following NIST evaluation terminology):

- **Negative control (clean baseline):** Run the dashboard under normal polling with no blocking collectors. Verify that `eldMaxMs` remains near the sampling floor and that both the edge slow-request log and the server `slow-collector` log emit **0** records (no false positives).
- **Positive control (fast handler dispatched after the stall):** Inject a deterministic 120 ms synchronous stall in a background collector while an external client polls `GET /api/health` (whose handler completes in < 1 ms *after* the collector finishes). Verify all four signals:
  1. The client/edge stream emits an `edge-slow-request` record for the `200 OK` poll with its `requestId` and `clientMs > 100 ms`, while `serverHandlerMs` stays < 1 ms.
  2. The server stream emits a `slow-collector` record whose `[startedAt, endedAt]` interval overlaps `[clientStartedAt, clientEndedAt]` and names the injected collector.
  3. `monitorEventLoopDelay()` crosses the alert threshold in the enclosing window.
  4. Joining the two streams by interval attributes the slow `/api/health` poll to the injected collector even though the handler executed *after* the collector unwound (no false negatives).

## 3. Bounded Log Rotation Without Losing Evidence or Filling Disk

### 3.1 Why Append-Only Logs Fail on Single-Host Daemons

Single-host agent dashboards run continuously for weeks or months. An unbounded diagnostic log will eventually exhaust disk space—which in turn causes SQLite writes, agent session handoffs, and HTTP uploads to fail. Conversely, deleting logs blindly or rotating them unsafely destroys the exact evidence needed after an overnight stall.

### 3.2 `copytruncate` vs Atomic `fs.rename()` + Reopen

External log rotation tools like `logrotate` offer two primary strategies, with sharply different concurrency behavior (**Verified**, [logrotate(8) upstream manual](https://github.com/logrotate/logrotate/blob/main/logrotate.8.in#L470-L480)):

- **`copytruncate`:**
  - **Mechanism:** Copies `slow.jsonl` to `slow.jsonl.1`, then truncates `slow.jsonl` to 0 bytes in place.
  - **Failure mode under concurrency:** **Data loss window by design.** As the `logrotate(8)` manual warns: *"there is a very small time slice between copying the file and truncating it, so some logging data might be lost."* Any diagnostic line written during that window is silently erased.

- **Atomic `rename()` + Reopen FD:**
  - **Mechanism:** Renames `slow.jsonl` to `slow.jsonl.1`, then signals the process (or the process itself closes and reopens `slow.jsonl`).
  - **Guarantee and limits:** **No copy-vs-truncate race during a successful, serialized rotation.** Because open file descriptors reference the underlying inode rather than the directory entry, writes between `rename()` and reopen land safely at the tail of `slow.jsonl.1`. However, atomic `rename()` alone does not guarantee zero loss across *all* failures: bounded in-memory queue overflow during rotation, a failed `rename()` or reopen, or a process crash with un-flushed lines in memory can still lose records.

### 3.3 Self-Contained Size-Bounded Rotation in Node.js

For a single-process Node.js dashboard, handling rotation **in-process** avoids relying on external `logrotate` cron schedules and eliminates the signal race during normal rotation (**Inference**):

1. Track `bytesWritten` in memory (initialized from `fs.statSync(logPath).size` at startup, or `0` if the file does not exist).
2. Serialize all writes and rotations through a single async queue so only one rotation can run at a time, and enforce a per-record size cap (`MAX_RECORD_BYTES`, e.g., 64 KB—well below `MAX_BYTES`): truncate oversized fields or drop/summarize any single record above `MAX_RECORD_BYTES` so one giant line cannot breach the disk cap.
3. When `bytesWritten + nextLineBytes > MAX_BYTES` (e.g., 10 MB):
   - Buffer incoming lines in memory up to **both** a line cap and a byte cap (e.g., 256 lines and 256 KB total queued bytes).
   - Flush and close the current file descriptor.
   - Shift archives from highest to lowest (`slow.jsonl.4` -> deleted, `slow.jsonl.3` -> `slow.jsonl.4`, ..., `slow.jsonl` -> `slow.jsonl.1`) via `fs.promises.rename()`.
   - Open a fresh `slow.jsonl` with flags `'a'` (`O_APPEND`) and reset `bytesWritten = 0`.
   - Drain buffered lines into the new descriptor.
4. With `MAX_RECORD_BYTES <= MAX_BYTES`, total retained size stays within `MAX_BYTES * (MAX_FILES + 1)` (e.g., `10 MB * 5 = 50 MB` hard disk budget).

**Explicit failure policies (what gets dropped or retried):**

- **Bounded queue overflow (lines or bytes):** If incoming diagnostic lines would exceed either the 256-line cap or the 256 KB byte cap while rotation or disk I/O is in flight, drop excess lines and increment a `droppedLines` counter (emitted once space clears) rather than letting heap usage grow unbounded or blocking the event loop.
- **Failed `rename()` or failed reopen (`ENOSPC`, `EACCES`):** Log a rate-limited warning to `stderr`, shed new diagnostic lines into the drop counter, and retry reopening the log file on an exponential backoff timer. Diagnostic logging must fail open for the dashboard—never crash or stall request serving.
- **Process crash (`SIGKILL` / OOM) vs machine crash or power loss:** A dashboard `SIGKILL` loses only lines still sitting in the Node.js **userspace** queue; bytes already accepted by the kernel via `write(2)` remain in the OS page cache and typically survive process exit. However, unsynced page-cache bytes can still be lost on a **system crash or power loss** unless flushed with `fsync(2)` (**Verified**, [Linux `fsync(2)`](https://man7.org/linux/man-pages/man2/fsync.2.html)). Skipping per-line `fsync(2)` is an intentional trade-off for diagnostic telemetry so logging does not re-introduce blocking disk I/O on the thread you are protecting.

## 4. Architectural Defenses Against Collector-Induced Stalls

### 4.1 Measured Micro-Experiment: Sync vs Chunked vs `worker_threads`

**Measured.** To quantify how a realistic background collector affects concurrent HTTP polling—and how much each architectural defense recovers—we ran the self-contained Node.js micro-experiment below on **one synthetic workload on one host**: **Node v24.23.0** (`linux arm64`, 20 cores). Note that worker threads still share host CPU, memory bandwidth, and disk/page cache with the main thread; results on a saturated or low-core host will differ in magnitude even though the main-thread decoupling mechanism holds.

**Experimental setup:**

- **Workload:** A synthetic **45.87 MB (43.75 MiB, 45,870,000 bytes)** JSONL file containing **180,000 lines** of agent token-usage records. The collector loop sleeps **400 ms after each completed scan** (`setTimeout(r, 400)`), so collection cadence and total completed scans (`runs`) vary slightly across scenarios depending on how long each scan takes.
- **Polling client:** To avoid the measurement bug where a same-process client's timers are stalled by the server's own event loop, the polling client ran in an **independent `Worker` thread**, issuing 80 sequential `GET /api/health` requests spaced 25 ms apart (fresh TCP connection per request via `agent: false`) and recording full client-observed round-trip latency.
- **Metrics:** Server-side `monitorEventLoopDelay({ resolution: 10 })` (p50, p99, max), `performance.eventLoopUtilization()`, server-side `/api/health` handler duration (max), and client-observed `/api/health` latency (p50, p95, max, and count of polls > 50 ms).

**Headline comparison (compact view):**

- **Baseline (negative control, 0 collector runs):** ELD max **10.93 ms**, main ELU **1.7%**, client HTTP max **4.42 ms**, server handler max **0.90 ms**, polls > 50 ms: **0**.
- **Sync collector (positive control, 5 runs):** ELD max **127.01 ms**, main ELU **23.9%**, client HTTP max **108.99 ms**, server handler max **0.26 ms**, polls > 50 ms: **5**.
- **Chunked (500 lines + `setImmediate`, 4 runs):** ELD max **40.73 ms**, main ELU **23.4%**, client HTTP max **15.20 ms**, server handler max **0.13 ms**, polls > 50 ms: **0**.
- **`worker_threads` (persistent worker, 4 runs):** ELD max **11.31 ms**, main ELU **1.4%**, client HTTP max **3.25 ms**, server handler max **0.14 ms**, polls > 50 ms: **0**.

**Full numerical reference (actual output from `node eld-bench.mjs` below):**

| Scenario | Runs | ELD p50 (ms) | ELD p99 (ms) | ELD Max (ms) | Main ELU (%) | HTTP p50 (ms) | HTTP p95 (ms) | HTTP Max (ms) | Handler Max (ms) | Polls > 50 ms |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Baseline (negative control) | 0 | 10.07 | 10.85 | 10.93 | 1.7% | 0.69 | 1.38 | 4.42 | 0.90 | 0 |
| Sync collector (positive control) | 5 | 10.06 | 120.85 | 127.01 | 23.9% | 0.81 | 90.98 | 108.99 | 0.26 | 5 |
| Chunked (500 lines + `setImmediate`) | 4 | 10.07 | 29.82 | 40.73 | 23.4% | 0.83 | 3.39 | 15.20 | 0.13 | 0 |
| `worker_threads` (persistent worker) | 4 | 10.08 | 10.98 | 11.31 | 1.4% | 0.78 | 1.05 | 3.25 | 0.14 | 0 |

Four findings jump straight out of the numbers (**Measured**):

1. **The handler-timing illusion is real:** Under the synchronous collector, client `/api/health` latency hit **108.99 ms** while the server's route handler never exceeded **0.26 ms**.
2. **Medians and ELU hide periodic stalls:** Even while 5 out of 80 health checks stalled past 50 ms (up to 108.99 ms), median ELD stayed at 10.06 ms, median HTTP latency stayed at 0.81 ms, and ELU stayed at 23.9%. Only tail ELD (`p99` / `max`) caught the freeze.
3. **Chunking helps, but hidden synchronous steps still bite:** Yielding every 500 `JSON.parse()` calls cut max client latency by 86% (108.99 ms -> 15.20 ms) and eliminated > 50 ms stalls, yet ELD still spiked to **40.73 ms** (~30 ms above the 10 ms floor) because `raw.split('\n')` on a 45.87 MB string still executed in a single synchronous turn—and main-thread ELU remained 23.4%.
4. **Persistent `worker_threads` decouples serving from collection on the main thread:** Moving the exact same synchronous file read and parse into a persistent `Worker` brought ELD max (**11.31 ms**), main-thread ELU (**1.4%**), and client HTTP max (**3.25 ms**) back to the negative-control baseline on this host.

#### Reproducible Benchmark Script

Save as `eld-bench.mjs` and run with `node eld-bench.mjs` (Node.js 20+). Both workers keep an owner-level `error` listener attached until termination so a late error after a request timeout cannot crash the main process and skip `finally` cleanup; `waitForWorkerReply` settles on `message`, `error`, unexpected `exit` (including exit code 0 without replying), and timeout, terminates timed-out workers promptly, removes per-call listeners on completion, bounds both worker and HTTP poll waits, and cleans up workers, server, histogram, and temp file in `finally` (**Verified** against [Node.js `Worker` events](https://nodejs.org/api/worker_threads.html#class-worker)):

```javascript
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const tmpFile = path.join(os.tmpdir(), `eld-bench-${process.pid}.jsonl`);
const LINE_COUNT = 180000;

function createFixture(filePath) {
  const fd = fs.openSync(filePath, 'w');
  try {
    let buf = '';
    for (let i = 0; i < LINE_COUNT; i++) {
      buf += JSON.stringify({
        ts: 1733619600000 + i * 10,
        session: `sess-${i % 12}`,
        model: 'agent-model',
        input_tokens: 1200 + (i % 500),
        output_tokens: 340 + (i % 200),
        tool: i % 3 === 0 ? 'run_command' : 'read_file',
        payload: 'x'.repeat(120),
      }) + '\n';
      if (buf.length > 1024 * 1024) {
        fs.writeSync(fd, buf);
        buf = '';
      }
    }
    if (buf) fs.writeSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
  return fs.statSync(filePath).size;
}

function collectSync(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    const obj = JSON.parse(lines[i]);
    total += obj.input_tokens + obj.output_tokens;
  }
  return total;
}

async function collectChunked(filePath, batchSize = 500) {
  const lines = (await fs.promises.readFile(filePath, 'utf8')).split('\n');
  let total = 0;
  for (let i = 0; i < lines.length; i += batchSize) {
    const end = Math.min(i + batchSize, lines.length);
    for (let j = i; j < end; j++) {
      if (!lines[j]) continue;
      const obj = JSON.parse(lines[j]);
      total += obj.input_tokens + obj.output_tokens;
    }
    await new Promise((r) => setImmediate(r));
  }
  return total;
}

const collectorWorkerCode = `
  const { parentPort } = require('node:worker_threads');
  const fs = require('node:fs');
  parentPort.on('message', (filePath) => {
    const lines = fs.readFileSync(filePath, 'utf8').split('\\n');
    let total = 0;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      const obj = JSON.parse(lines[i]);
      total += obj.input_tokens + obj.output_tokens;
    }
    parentPort.postMessage(total);
  });
`;

const pollerWorkerCode = `
  const { parentPort, workerData } = require('node:worker_threads');
  const http = require('node:http');
  const { performance } = require('node:perf_hooks');
  (async () => {
    const { port, polls, intervalMs, reqTimeoutMs } = workerData;
    const latencies = [];
    for (let i = 0; i < polls; i++) {
      const t0 = performance.now();
      await new Promise((resolve, reject) => {
        const req = http.get(
          { host: '127.0.0.1', port, path: '/api/health', agent: false, timeout: reqTimeoutMs },
          (res) => {
            res.resume();
            res.on('end', resolve);
            res.on('error', reject);
          },
        );
        req.on('timeout', () => req.destroy(new Error('poll request timed out')));
        req.on('error', reject);
      });
      latencies.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    parentPort.postMessage(latencies);
  })().catch((err) => {
    setImmediate(() => { throw err; });
  });
`;

function createOwnedWorker(code, options = {}) {
  const w = new Worker(code, { eval: true, ...options });
  // Keep an owner-level error listener until termination so a late worker
  // error after a timeout never becomes an unhandled EventEmitter crash.
  w.on('error', () => {});
  return w;
}

function waitForWorkerReply(worker, sendFn, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const onMessage = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} exited with code ${code} before replying`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate().catch(() => {});
      reject(new Error(`${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
    if (sendFn) {
      try {
        sendFn();
      } catch (err) {
        onError(err);
      }
    }
  });
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

async function runScenario(name, collectorFn) {
  const handlerDurations = [];
  const server = http.createServer((req, res) => {
    const t0 = performance.now();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    handlerDurations.push(performance.now() - t0);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();
  const eluStart = performance.eventLoopUtilization();

  let running = true;
  let runs = 0;
  let sleepTimer = null;
  let wakeSleep = null;
  let collectorErr = null;
  let pw = null;

  const collectorLoop = (async () => {
    if (!collectorFn) return;
    while (running) {
      await new Promise((r) => {
        wakeSleep = r;
        sleepTimer = setTimeout(r, 400);
      });
      sleepTimer = null;
      wakeSleep = null;
      if (!running) break;
      await collectorFn();
      runs++;
    }
  })().catch((err) => {
    collectorErr = err;
    running = false;
    if (pw) pw.terminate().catch(() => {});
  });

  let clientLatencies;
  let elu;
  try {
    pw = createOwnedWorker(pollerWorkerCode, {
      workerData: { port, polls: 80, intervalMs: 25, reqTimeoutMs: 5000 },
    });
    clientLatencies = await waitForWorkerReply(pw, null, 15000, 'poller worker');
    running = false;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
      wakeSleep?.();
    }
    await collectorLoop;
    if (collectorErr) throw collectorErr;
    elu = performance.eventLoopUtilization(eluStart);
  } catch (err) {
    throw collectorErr ?? err;
  } finally {
    running = false;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
      wakeSleep?.();
    }
    await collectorLoop;
    if (pw) await pw.terminate().catch(() => {});
    eld.disable();
    await new Promise((r) => {
      server.close(r);
      server.closeAllConnections?.();
    });
  }

  clientLatencies.sort((a, b) => a - b);
  handlerDurations.sort((a, b) => a - b);
  return {
    scenario: name,
    runs,
    eldP50Ms: +(eld.percentile(50) / 1e6).toFixed(2),
    eldP99Ms: +(eld.percentile(99) / 1e6).toFixed(2),
    eldMaxMs: +(eld.max / 1e6).toFixed(2),
    eluPct: +(elu.utilization * 100).toFixed(1),
    httpP50Ms: +pct(clientLatencies, 50).toFixed(2),
    httpP95Ms: +pct(clientLatencies, 95).toFixed(2),
    httpMaxMs: +clientLatencies.at(-1).toFixed(2),
    handlerMaxMs: +handlerDurations.at(-1).toFixed(2),
    slowOver50ms: clientLatencies.filter((x) => x > 50).length,
  };
}

let worker = null;
try {
  const bytes = createFixture(tmpFile);
  console.log(
    `Fixture: ${LINE_COUNT} lines, ${bytes} bytes (${(bytes / 1e6).toFixed(2)} MB / ${(bytes / (1024 * 1024)).toFixed(2)} MiB)`
  );

  worker = createOwnedWorker(collectorWorkerCode);
  const collectWorker = (p, timeoutMs = 10000) =>
    waitForWorkerReply(worker, () => worker.postMessage(p), timeoutMs, 'collector worker');

  collectSync(tmpFile);
  await collectWorker(tmpFile);

  console.table([
    await runScenario('baseline (negative control)', null),
    await runScenario('sync collector (positive control)', () => collectSync(tmpFile)),
    await runScenario('chunked (500 lines + setImmediate)', () => collectChunked(tmpFile, 500)),
    await runScenario('worker_threads (persistent worker)', () => collectWorker(tmpFile)),
  ]);
} finally {
  if (worker) await worker.terminate().catch(() => {});
  fs.rmSync(tmpFile, { force: true });
}
```

### 4.2 Incremental Byte-Offset JSONL Tailing

Even inside a worker thread, re-reading and re-parsing an entire 45.87 MB JSONL log every 30 seconds wastes CPU and page-cache bandwidth (**Inference**). Agent session and usage logs are append-only until rotated. An incremental tailer reduces per-cycle work from `O(total_file_size)` to `O(new_bytes)`—if it avoids three classic file-tailing bugs:

1. **Persist a newline-aligned byte cursor** `{ [filePath]: { dev, ino, offset } }`.
2. **Open first, then `stat` the open descriptor** (`const fh = await fs.promises.open(filePath, 'r')`, followed by `const stat = await fh.stat()` — **Verified**, [Node.js `FileHandle.stat()`](https://nodejs.org/api/fs.html#filehandlestatoptions)). Do **not** call `fs.promises.stat(filePath)` before `open(filePath)`: if rotation happens between `stat` and `open`, the tailer would apply the old file's offset to the replacement file and silently skip its prefix.
3. **Compare identity and size on that descriptor:**
   - **Rotation (`stat.dev !== cursor.dev || stat.ino !== cursor.ino`):** Handle the old inode's unread tail explicitly, and be honest about the writer handoff. You can drain the old inode by keeping the previous `FileHandle` open until rotation is detected or by opening `${filePath}.1` and verifying via `fhOld.stat()` that its `(dev, ino)` matches `cursor`. However, **observing EOF once on the old inode does not guarantee zero gaps** if a writer still holds the old file descriptor open and appends lines afterward. Achieving zero gaps requires a writer handoff (for example, draining the old inode only after the writer has closed its old descriptor—via in-process coordination or a writer-emitted rotation marker/grace period); otherwise, document explicitly that late writes to an unclosed old descriptor may be missed. Once handled, reset `offset = 0` and update `(dev, ino)`.
   - **Truncation (`stat.size < cursor.offset` on the same inode):** Reset `offset = 0`.
   - **No growth (`stat.size === cursor.offset`):** Close `fh` and return.
4. **Keep the cursor resumable across polls, restarts, and split UTF-8 characters:** Read `[cursor.offset, stat.size)` in fixed byte chunks (e.g., 256 KB) using `fh.read()`, accumulate raw `Buffer` slices (up to a per-line safety cap), and split on raw byte `0x0A` (`\n`). Because `0x0A` never appears inside any multi-byte UTF-8 sequence, **checkpoint `cursor.offset` only at the byte immediately after the last complete `\n`**, and decode each complete line slice to UTF-8. Do **not** advance `cursor.offset` past the end of a raw read while holding an incomplete UTF-8 sequence inside an in-memory [`StringDecoder`](https://nodejs.org/api/string_decoder.html) (**Verified**): if a poll ends or the process restarts after the first two bytes of a 4-byte emoji, those bytes would be checkpointed past and missing from any saved text fragment. Checkpointing at the last `\n` (or persisting the raw pending bytes alongside `offset`) ensures any unfinished line or split multi-byte character is cleanly re-read on the next tick or after a restart. Always close `fh` in `finally`.

This turns a ~120 ms full-file scan into a sub-millisecond incremental read on almost every tick.

### 4.3 Separating Liveness Probes from Heavy Collectors

Finally, keep probe semantics strict (**Inference**):

- **`/api/health` (liveness):** Must do zero disk I/O, zero SQLite queries, and zero subprocess spawns. It should return cached process health (including recent `eldP99Ms` and `eluPct`) from memory in under 1 ms.
- **`/api/health/ready` (readiness):** May check that core dependencies (e.g., database handle open, worker alive) are initialized, but should read cached collector snapshots rather than triggering synchronous collection on the request path.
- **Persistent worker over per-tick spawn:** Spawning a fresh `Worker` or child process on every 5-second poll adds V8 isolate bootstrap overhead; keep one persistent collector worker (or a small pool) and pass lightweight file paths / cursors over `postMessage`.

## 5. Practical Implementation Checklist

- **Loop Health:** Run `monitorEventLoopDelay({ resolution: 10 })` + `performance.eventLoopUtilization()` sampled every 5–10 s. Alert on `eldP99Ms` / `eldMaxMs` (not `eldP50Ms` or ELU alone), and remember ELD is a window-level signal without per-sample timestamps.
- **Request Correlation:** Propagate `X-Request-Id` or W3C `traceparent` in `AsyncLocalStorage` (flat primitive store only, entered via `als.run()`). Echo `Server-Timing` or `X-Request-Id` so browser/edge logs match server telemetry.
- **Slow-Request and Collector Logs:** Keep two threshold-gated JSONL streams outside SQLite—client/edge slow-request records (`clientMs >= SLOW_MS`) and server slow-handler + timestamped `slow-collector` turn records (`startedAt`, `endedAt`, `syncTurnMs`). Verify with a negative control (0 false positives) and a positive control where a fast handler runs *after* a 120 ms stall.
- **Log Rotation:** Use in-process serialized size checks + per-record size cap + atomic `fs.rename()` + reopen FD + retention cap. Eliminates `copytruncate`'s race window on successful rotation; bound in-memory buffers by both lines and bytes (drop with counter on overflow), retry failed reopens with backoff, and note that `SIGKILL` loses userspace queues while power loss can also lose unsynced page-cache bytes.
- **Heavy Collectors:** Use incremental open-first `FileHandle.stat()` `(dev, ino, offset)` tailing that checkpoints at the last complete `\n` byte boundary (preserving split UTF-8 sequences across polls/restarts) with an explicit writer-handoff or gap caveat on rotation, offloaded to a persistent `worker_threads` worker. Keep `/api/health` memory-only so main-thread `eldMaxMs` stays near baseline.

## References

1. Node.js Documentation — [Performance measurement APIs (`node:perf_hooks`)](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions) (`monitorEventLoopDelay`, `ELDHistogram`, `performance.eventLoopUtilization`, `samplePerIteration`).
2. Node.js Documentation — [Asynchronous context tracking (`node:async_hooks` / `AsyncLocalStorage`)](https://nodejs.org/api/async_context.html).
3. Node.js Documentation — [Command-line API](https://nodejs.org/api/cli.html) (`--cpu-prof`, `--no-async-context-frame`).
4. Node.js Documentation — [Worker threads (`Class: Worker`)](https://nodejs.org/api/worker_threads.html#class-worker), [File system (`FileHandle.stat`)](https://nodejs.org/api/fs.html#filehandlestatoptions), and [String decoder (`node:string_decoder`)](https://nodejs.org/api/string_decoder.html).
5. Node.js Guides — [The Node.js Event Loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick) and [Don't Block the Event Loop (or the Worker Pool)](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop).
6. libuv Documentation — [Design Overview: The I/O Loop](https://docs.libuv.org/en/v1.x/design.html).
7. W3C Recommendation — [Trace Context (`traceparent` Header)](https://www.w3.org/TR/trace-context/#traceparent-header).
8. `logrotate` Upstream Manual — [`logrotate.8.in` (`copytruncate` race window vs rename-and-reopen semantics)](https://github.com/logrotate/logrotate/blob/main/logrotate.8.in#L470-L480).
9. Linux manual page — [`fsync(2)`](https://man7.org/linux/man-pages/man2/fsync.2.html) (process userspace buffer vs kernel page cache vs durable storage).
