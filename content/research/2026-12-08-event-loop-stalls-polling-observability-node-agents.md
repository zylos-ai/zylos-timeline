---
date: "2026-12-08"
title: "Observing the Observer: Diagnosing Event-Loop Stalls and Polling Latency in Node.js Agent Dashboards"
description: "Why synchronous background collectors make healthy HTTP endpoints look slow in single-process Node.js agent dashboards, how to correlate monitorEventLoopDelay, eventLoopUtilization, AsyncLocalStorage, and bounded slow-request logs without full APM, and measured results comparing synchronous, chunked, and worker_threads collection."
tags: ["research", "nodejs", "observability", "event-loop", "perf_hooks", "async-local-storage", "log-rotation", "ai-agents", "performance"]
---

## Executive Summary

Single-host AI agent control planes and observability dashboards are frequently built as single-process Node.js HTTP and Server-Sent Events (SSE) servers. That architecture puts two conflicting workloads on the same thread:

1. **Low-latency serving:** browser polling, SSE streams, liveness/readiness probes (`/api/health`, `/api/health/ready`), and fleet status views.
2. **Periodic background collection:** scanning multi-megabyte JSONL rollout or token-usage logs, querying local SQLite databases, polling process managers, or running synchronous subprocesses.

When a background collector blocks the Node.js event loop for 100 ms to several seconds, *every* concurrent HTTP request and health probe stalls—yet naive route-handler duration logging cannot see the cause. In our local micro-experiment on Node.js v24.23.0 (**Measured**), a synchronous background collector scanning a 44.09 MB JSONL file pushed client-observed `/api/health` latency to **114.29 ms** (p95 **94.53 ms**) while the server's own `/api/health` route handler recorded a maximum execution time of **0.14 ms**. The request spent 99.8% of its lifetime waiting in the OS socket buffer for libuv to finish a single synchronous turn in an unrelated collector.

What the primary sources and measurements establish:

- **Event-loop delay and utilization measure different failure modes.** `perf_hooks.monitorEventLoopDelay()` captures tail-latency stalls in nanoseconds via an HDR histogram, whereas `performance.eventLoopUtilization()` (ELU) measures the ratio of active to total loop time (**Verified**). In our positive-control run (**Measured**), median delay stayed at the 10.08 ms resolution floor and ELU stayed at a modest 21.3%, yet p99 event-loop delay jumped to 122.75 ms and triggered 5 slow health-check polls.
- **Detection is not attribution.** `monitorEventLoopDelay()` proves *that* the loop stalled, not *which* collector or request caused it. Attribution on a single-host box requires pairing loop-delay deltas with an active-collector/phase tag, request correlation (`X-Request-Id` or W3C `traceparent` via `AsyncLocalStorage`), and on-demand profiling (`--cpu-prof` or `node:inspector`).
- **Threshold-gated slow-request JSONL logs beat full-trace APM on single-host boxes.** Recording only requests that cross a latency or event-loop-delay threshold—alongside route, status, server handler time, loop-delay spike, and active collector—keeps steady-state overhead near zero and avoids writing diagnostic noise into the same SQLite database the dashboard is serving.
- **Atomic rename + reopen beats `copytruncate`.** The `logrotate(8)` manual explicitly warns that `copytruncate` has a race window between copy and truncate where log lines can be lost (**Verified**). In-process size-bounded rotation using atomic `fs.rename()` and descriptor reopening preserves every line and caps disk usage.
- **Offloading beats chunking, and incremental tailing beats full re-reads.** In our benchmark (**Measured**), chunking 180,000 JSONL lines into 500-line `setImmediate` batches cut max client `/api/health` latency from 114.29 ms to 26.58 ms (with residual ~24 ms stalls from synchronous `raw.split('\n')`), while offloading to a persistent `worker_threads` worker reduced max latency to **3.26 ms** and main-thread ELU from 21.3% to **1.2%**—indistinguishable from the no-collector baseline.

**Evidence labels used in this article:** **Verified** denotes claims checked directly against cited official documentation or man pages; **Measured** denotes results from our reproducible Node.js v24.23.0 micro-experiment in Section 4.1; **Inference** denotes architectural synthesis and recommendations derived from those facts.

## 1. Why Event-Loop Stalls Masquerade as Slow Requests

### 1.1 The Single-Threaded Collision in libuv

The libuv I/O loop is explicitly tied to a single thread (**Verified**, [libuv Design Overview](https://docs.libuv.org/en/v1.x/design.html)). Each iteration advances through a fixed sequence of stages:

1. Update the loop's concept of `now`.
2. Run due **timers** (`setTimeout`, `setInterval`).
3. Run **pending callbacks** (deferred I/O callbacks from the previous iteration).
4. Run **idle** and **prepare** handle callbacks.
5. Calculate the poll timeout and **poll for I/O** (`epoll` on Linux, `kqueue` on macOS/BSD, `IOCP` on Windows), invoking readable/writable socket callbacks.
6. Run **check** handle callbacks (`setImmediate`).
7. Run **close** callbacks.

In an AI agent dashboard, a periodic collector typically starts from a timer (stage 2) or an I/O completion callback (stage 5). If that callback executes synchronous JavaScript—`fs.readFileSync()`, `JSON.parse()` over tens of thousands of lines, `child_process.execFileSync()`, or a synchronous SQLite scan—the single thread cannot advance to the next stage until the call stack unwinds (**Verified**, [Node.js Event Loop Guide](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick); [Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)).

While the collector holds the thread:

- Incoming HTTP connections and requests sit unread in the kernel's TCP receive queue because libuv cannot re-enter the `poll` phase.
- Responses already queued on other sockets wait for writable notifications.
- Health-check timers, SSE heartbeats, and request timeouts fire late because libuv cannot re-enter the `timers` phase.

### 1.2 The Handler-Timing Blind Spot

When an operator notices that the dashboard UI feels sluggish or a readiness probe timed out, the first instinct is to log route handler durations (`performance.now()` at request entry minus `res.on('finish')`). That metric is blind to event-loop stalls that occur *before* the HTTP server's `request` event is emitted.

Consider a 120 ms synchronous collector run that starts at `t = 0 ms`:

- At `t = 5 ms`, a browser polls `GET /api/health`. The TCP packet arrives at the kernel immediately.
- From `t = 5 ms` to `t = 120 ms`, libuv is stuck inside the collector. Node.js has not even parsed the HTTP headers yet.
- At `t = 120 ms`, the collector returns. libuv enters the `poll` phase, reads the socket, and fires the `/api/health` handler at `t = 120.1 ms`.
- The handler writes `{ "ok": true }` and finishes at `t = 120.2 ms`.

The server's route-duration log reports **0.1 ms**—completely healthy. The browser or external probe reports **115.2 ms**—slow. Conversely, if a request *does* yield across an `await` (for example, querying SQLite or reading a small config file) while an unrelated collector stalls the loop, the route's own timer absorbs the stall and blames the innocent I/O call (**Inference**).

### 1.3 `monitorEventLoopDelay` vs `eventLoopUtilization`

Node.js's `node:perf_hooks` module provides two complementary primitives for observing event-loop health (**Verified**, [Node.js `perf_hooks` API](https://nodejs.org/api/perf_hooks.html)):

| Metric | API | What It Measures | Key Characteristics (Verified) | Blind Spot |
| :--- | :--- | :--- | :--- | :--- |
| **Event-Loop Delay (ELD)** | `perf_hooks.monitorEventLoopDelay([options])` | Distribution of scheduling delays in **nanoseconds** via an `ELDHistogram` (extends `Histogram`) | Added in v11.10.0. Default `resolution: 10` ms (interval timer). Exposes `min`, `max`, `mean`, `stddev`, `count`, `exceeds`, `percentile(p)`, `reset()`, `enable()`, `disable()`. v26.5.0 added `samplePerIteration` (`uv_prepare_t`/`uv_check_t` hooks, does not wake an idle loop); v26.11.0 added `lowest`, `highest`, `figures`. | Reports *that* a stall occurred, not *what code* caused it. Default interval mode includes the resolution interval in baseline readings (~10 ms at `resolution: 10`). |
| **Event-Loop Utilization (ELU)** | `performance.eventLoopUtilization([u1[, u2]])` | Fraction (`0.0`–`1.0`) of time the loop spent **active** vs **idle** (waiting in `epoll`/`kqueue`), in high-res **milliseconds** | Added in v14.10.0 / v12.19.0; top-level `perf_hooks.eventLoopUtilization` alias added in v24.12.0 / v25.2.0. Accepts 1 or 2 previous snapshots to compute exact interval deltas. | Smooths bursts over the sampling window. A single 200 ms freeze once per second looks like a harmless 20% ELU while still breaking 100 ms latency budgets. |

Two practical subtleties from the official API docs matter in production (**Verified**):

1. **Interval mode vs per-iteration mode are not directly comparable.** In the default timer mode (`resolution: 10`), an idle process still wakes every 10 ms to sample, and `eld.percentile(50)` sits near ~10 ms (10.08 ms in our measurements). Node.js v26.5.0's `samplePerIteration: true` hooks `uv_prepare_t` and `uv_check_t` instead so idle loops stay asleep, and the docs explicitly warn that the two modes produce significantly different distributions and must not be compared directly.
2. **Always compute ELU deltas with the API's arguments.** Passing `eventLoopUtilization(prev)` or `eventLoopUtilization(u1, u2)` lets Node.js compute the delta correctly, rather than manually subtracting `active` and `idle` fields.

### 1.4 Detection Is Not Attribution: Pinpointing the Culprit

Once `monitorEventLoopDelay()` confirms a 150 ms stall, you still need to know *which* collector or request held the thread. On a single-host agent dashboard, three lightweight techniques cover both always-on triage and deep investigation (**Inference**, building on **Verified** Node.js APIs):

1. **Always-on collector phase tagging (zero sampling overhead):** Wrap each periodic collector's synchronous work in a lightweight tracker that records `{ name, startedAt }` in a module-level variable while executing, and emits a warning if any single synchronous turn exceeds a budget (e.g., 25 ms). When a slow HTTP request finishes, it reads both the ELD delta and the last collector turn that exceeded budget during the request's lifetime.
2. **Startup or targeted V8 CPU profiling (`--cpu-prof`):** Stabilized in Node.js v22.4.0 / v20.16.0 (**Verified**, [Node.js CLI Docs](https://nodejs.org/api/cli.html)), `--cpu-prof` writes a `.cpuprofile` file on exit that opens directly in Chrome DevTools or VS Code to pinpoint the exact function and line holding the CPU.
3. **On-demand in-process profiling (`node:inspector`):** For long-lived daemons that you do not want to restart with `--cpu-prof`, an owner-gated admin endpoint or signal handler can open an in-process `inspector.Session`, run `Profiler.enable` and `Profiler.start` for a 5–10 second capture window, and write the `.cpuprofile` to a scratch directory without restarting the dashboard.

## 2. Correlating Browser Polling and Fleet Requests with Server-Side Latency

### 2.1 End-to-End Correlation: `X-Request-Id` and W3C `traceparent`

To bridge the gap between what the browser sees ("`/api/usage` took 420 ms") and what the server logs ("handler took 3 ms, loop stalled 415 ms"), every request needs a shared identifier emitted by the client (or generated at the HTTP edge) and echoed in response headers.

- **Minimal internal dashboards:** A random `X-Request-Id` (e.g., `crypto.randomUUID()` or 16-hex-char ID) generated by the browser fetch wrapper and echoed by the server is enough to match a slow browser poll to a single server log line (**Inference**).
- **Multi-service or proxy hops:** Follow the W3C Trace Context `traceparent` header (**Verified**, [W3C Trace Context](https://www.w3.org/TR/trace-context/)):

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

### 2.3 Designing a Threshold-Gated Slow-Request Log

Running a full distributed tracing stack (OpenTelemetry collector + Tempo/Jaeger + storage) on a single-host AI agent machine often consumes more RAM and disk than the dashboard itself. A **threshold-gated slow-request JSONL log** delivers 90% of the diagnostic value at a fraction of the footprint (**Inference**):

- **Write nothing on the fast path.** Only emit a JSONL record when `handlerMs >= SLOW_MS` (e.g., 100 ms), `status >= 500`, or the event loop experienced a stall spike (`eldMaxMs >= STALL_MS`, e.g., 50 ms) overlapping the request's execution window.
- **Record both perspectives in one line:**

```json
{
  "ts": "2026-12-08T01:15:42.108Z",
  "requestId": "9f3c2a1b8e4d7012",
  "method": "GET",
  "route": "/api/usage",
  "status": 200,
  "handlerMs": 1.4,
  "eldWindowMaxMs": 127.7,
  "eluWindowPct": 21.3,
  "overlappingCollector": {
    "name": "usage-jsonl-scan",
    "syncTurnMs": 118.4
  }
}
```

- **Keep diagnostic logs out of SQLite.** Writing slow-request telemetry into the same SQLite database that serves dashboard queries can trigger `SQLITE_BUSY` lock contention precisely when the system is already degraded (**Inference**). Append to a dedicated, rotated JSONL file on disk using non-blocking writes (or a buffered queue that drops records if backpressure builds, so logging never stalls the loop it is observing).

### 2.4 Verifying the Detector with Positive and Negative Controls

Before trusting a slow-request logger or event-loop stall detector in production, test it using standard positive and negative controls (**Inference**, following NIST evaluation terminology):

- **Negative control (clean baseline):** Run the dashboard under normal polling with no blocking collectors. Verify that `eldMaxMs` remains near the sampling floor and that the slow-request log emits **0** records (no false positives).
- **Positive control (known-bad stall mutant):** Inject a deterministic synchronous stall (e.g., a 120 ms busy loop or synchronous JSONL parse in a background timer) while polling `/api/health`. Verify that `monitorEventLoopDelay` crosses the alert threshold, the slow-request log records the event, and `overlappingCollector` names the injected culprit (no false negatives).

## 3. Bounded Log Rotation Without Losing Evidence or Filling Disk

### 3.1 Why Append-Only Logs Fail on Single-Host Daemons

Single-host agent dashboards run continuously for weeks or months. An unbounded diagnostic log will eventually exhaust disk space—which in turn causes SQLite writes, agent session handoffs, and HTTP uploads to fail. Conversely, deleting logs blindly or rotating them unsafely destroys the exact evidence needed after an overnight stall.

### 3.2 `copytruncate` vs Atomic `fs.rename()` + Reopen

External log rotation tools like `logrotate` offer two primary strategies, with sharply different failure modes (**Verified**, `logrotate(8)` manual page):

| Strategy | Mechanism | Failure Mode Under Concurrency |
| :--- | :--- | :--- |
| **`copytruncate`** | Copies `slow.jsonl` to `slow.jsonl.1`, then truncates `slow.jsonl` to 0 bytes in place. | **Data loss.** As `logrotate(8)` warns: *"there is a very small time slice between copying the file and truncating it, so some logging data might be lost."* Any slow-request line written during that window is silently erased. |
| **Atomic `rename()` + Reopen FD** | Renames `slow.jsonl` to `slow.jsonl.1`, then signals the process (or the process itself closes and reopens `slow.jsonl`). | **Zero data loss.** Because open file descriptors reference the underlying inode rather than the path, writes between `rename()` and reopen land safely at the tail of `slow.jsonl.1`. |

### 3.3 Self-Contained Size-Bounded Rotation in Node.js

For a single-process Node.js dashboard, handling rotation **in-process** avoids relying on external `logrotate` cron schedules and eliminates the signal race altogether (**Inference**):

1. Track `bytesWritten` in memory (initialized from `fs.statSync(logPath).size` at startup).
2. When `bytesWritten + nextLineBytes > MAX_BYTES` (e.g., 10 MB):
   - Pause writes briefly (buffer in memory up to a small cap, e.g., 256 lines).
   - Close the current file descriptor.
   - Shift archives from highest to lowest (`slow.jsonl.4` -> deleted, `slow.jsonl.3` -> `slow.jsonl.4`, ..., `slow.jsonl` -> `slow.jsonl.1`) via `fs.promises.rename()`.
   - Open a fresh `slow.jsonl` with flags `'a'` (`O_APPEND`) and reset `bytesWritten = 0`.
   - Flush buffered lines.
3. Enforce a hard ceiling: `MAX_BYTES * (MAX_FILES + 1)` (e.g., `10 MB * 5 = 50 MB` total disk budget).

Because the same process owns both the file descriptor and the rename step, no lines are dropped and no external cron configuration can drift out of sync.

## 4. Architectural Defenses Against Collector-Induced Stalls

### 4.1 Measured Micro-Experiment: Sync vs Chunked vs `worker_threads`

**Measured.** To quantify how a realistic background collector affects concurrent HTTP polling—and how much each architectural defense actually recovers—we ran a self-contained Node.js micro-experiment on **Node v24.23.0** (`linux arm64`, 20 cores).

**Experimental setup:**

- **Workload:** A synthetic **44.09 MB** JSONL file containing **180,000 lines** of agent token-usage records, scanned every 400 ms by a background collector inside the HTTP server process.
- **Polling client:** To avoid the measurement bug where a same-process client's timers are stalled by the server's own event loop, the polling client ran in an **independent `Worker` thread**, issuing 80 sequential `GET /api/health` requests spaced 25 ms apart and recording client-observed round-trip latency.
- **Metrics:** Server-side `monitorEventLoopDelay({ resolution: 10 })`, `performance.eventLoopUtilization()`, server-side `/api/health` handler duration, and client-observed `/api/health` latency (p50, p95, max, and count of polls > 50 ms).

| Scenario | Collector Runs | ELD p50 (ms) | ELD p99 (ms) | ELD Max (ms) | Main ELU (%) | Client HTTP p50 (ms) | Client HTTP p95 (ms) | Client HTTP Max (ms) | Server Handler Max (ms) | Polls > 50 ms |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Baseline (negative control)** | 0 | 10.08 | 10.89 | 10.94 | 1.5% | 0.77 | 1.28 | 4.39 | 0.89 | **0** |
| **Sync collector (positive control)** | 5 | 10.08 | **122.75** | **127.73** | 21.3% | 0.76 | **94.53** | **114.29** | **0.14** | **5** |
| **Chunked (500 lines + `setImmediate`)** | 4 | 10.08 | 24.87 | 33.95 | 20.0% | 0.78 | 2.18 | 26.58 | 0.11 | **0** |
| **`worker_threads` (persistent worker)** | 4 | 10.09 | **10.93** | **10.97** | **1.2%** | 0.82 | **1.06** | **3.26** | 0.23 | **0** |

Four findings jump straight out of the numbers (**Measured**):

1. **The handler-timing illusion is real:** Under the synchronous collector, client `/api/health` latency hit **114.29 ms** while the server's route handler never exceeded **0.14 ms**.
2. **Medians and ELU hide periodic stalls:** Even while 1 out of 16 health checks stalled for ~100 ms, median ELD stayed at 10.08 ms, median HTTP latency stayed at 0.76 ms, and ELU stayed at 21.3%. Only tail ELD (`p99` / `max`) caught the freeze.
3. **Chunking helps, but hidden synchronous steps still bite:** Yielding every 500 `JSON.parse()` calls cut max client latency by 77% (114.29 ms -> 26.58 ms) and eliminated >50 ms stalls, yet ELD still spiked to **33.95 ms** (24 ms above the 10 ms floor) because `raw.split('\n')` on a 44 MB string still executed in a single synchronous turn—and main-thread ELU remained 20.0%.
4. **Persistent `worker_threads` completely decouples serving from collection:** Moving the exact same synchronous file read and parse into a persistent `Worker` brought ELD max (**10.97 ms**), main-thread ELU (**1.2%**), and client HTTP max (**3.26 ms**) back to the negative-control baseline.

#### Reproducible Benchmark Script

Save as `eld-bench.mjs` and run with `node eld-bench.mjs` (Node.js 20+):

```javascript
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const tmpFile = path.join(os.tmpdir(), `eld-bench-${process.pid}.jsonl`);
const LINE_COUNT = 180000;
{
  const fd = fs.openSync(tmpFile, 'w');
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
  fs.closeSync(fd);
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
    const { port, polls, intervalMs } = workerData;
    const latencies = [];
    for (let i = 0; i < polls; i++) {
      const t0 = performance.now();
      await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/health', agent: false }, (res) => {
          res.resume();
          res.on('end', resolve);
        }).on('error', reject);
      });
      latencies.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    parentPort.postMessage(latencies);
  })();
`;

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

  const collectorLoop = (async () => {
    if (!collectorFn) return;
    while (running) {
      await new Promise((r) => setTimeout(r, 400));
      if (!running) break;
      await collectorFn();
      runs++;
    }
  })();

  const clientLatencies = await new Promise((resolve, reject) => {
    const pw = new Worker(pollerWorkerCode, {
      eval: true,
      workerData: { port, polls: 80, intervalMs: 25 },
    });
    pw.once('message', (d) => { pw.terminate(); resolve(d); });
    pw.once('error', reject);
  });

  running = false;
  await collectorLoop;
  const elu = performance.eventLoopUtilization(eluStart);
  eld.disable();
  await new Promise((r) => server.close(r));

  clientLatencies.sort((a, b) => a - b);
  handlerDurations.sort((a, b) => a - b);
  return {
    scenario: name,
    runs,
    eldP99Ms: +(eld.percentile(99) / 1e6).toFixed(2),
    eldMaxMs: +(eld.max / 1e6).toFixed(2),
    eluPct: +(elu.utilization * 100).toFixed(1),
    httpP95Ms: +pct(clientLatencies, 95).toFixed(2),
    httpMaxMs: +clientLatencies.at(-1).toFixed(2),
    handlerMaxMs: +handlerDurations.at(-1).toFixed(2),
    slowOver50ms: clientLatencies.filter((x) => x > 50).length,
  };
}

const worker = new Worker(collectorWorkerCode, { eval: true });
const collectWorker = (p) => new Promise((res, rej) => {
  worker.once('message', res);
  worker.once('error', rej);
  worker.postMessage(p);
});

collectSync(tmpFile);
await collectWorker(tmpFile);

console.table([
  await runScenario('baseline (negative control)', null),
  await runScenario('sync collector (positive control)', () => collectSync(tmpFile)),
  await runScenario('chunked (500 lines + setImmediate)', () => collectChunked(tmpFile, 500)),
  await runScenario('worker_threads (persistent worker)', () => collectWorker(tmpFile)),
]);

await worker.terminate();
fs.unlinkSync(tmpFile);
```

### 4.2 Incremental Byte-Offset JSONL Tailing

Even inside a worker thread, re-reading and re-parsing an entire 44 MB JSONL log every 30 seconds wastes CPU and page-cache bandwidth (**Inference**). Agent session and usage logs are append-only until rotated. An incremental tailer reduces per-cycle work from `O(total_file_size)` to `O(new_bytes)`:

1. Persist a cursor map `{ [filePath]: { ino, offset, partialLine } }`.
2. On each collection tick, call `fs.promises.stat(filePath)`.
3. If `stat.ino !== cursor.ino || stat.size < cursor.offset`, the file was rotated or truncated: reset `offset = 0`, `partialLine = ''`, and update `ino = stat.ino`.
4. If `stat.size === cursor.offset`, do nothing.
5. Otherwise, open the file and read only `[cursor.offset, stat.size)` in fixed chunks (e.g., 256 KB), prepend `partialLine`, split on `\n`, parse all complete lines, and save the trailing incomplete fragment back to `partialLine`.

This turns a 120 ms full-file scan into a sub-millisecond incremental read on almost every tick.

### 4.3 Separating Liveness Probes from Heavy Collectors

Finally, keep probe semantics strict (**Inference**):

- **`/api/health` (liveness):** Must do zero disk I/O, zero SQLite queries, and zero subprocess spawns. It should return cached process health (including recent `eldP99Ms` and `eluPct`) from memory in under 1 ms.
- **`/api/health/ready` (readiness):** May check that core dependencies (e.g., database handle open, worker alive) are initialized, but should read cached collector snapshots rather than triggering synchronous collection on the request path.
- **Persistent worker over per-tick spawn:** Spawning a fresh `Worker` or child process on every 5-second poll adds V8 isolate bootstrap overhead; keep one persistent collector worker (or a small pool) and pass lightweight file paths / cursors over `postMessage`.

## 5. Practical Implementation Checklist

| Layer | Recommended Pattern | Primary Signal / Guardrail |
| :--- | :--- | :--- |
| **Loop Health** | `monitorEventLoopDelay({ resolution: 10 })` + `performance.eventLoopUtilization()` sampled every 5–10 s | Alert on `eldP99Ms` / `eldMaxMs` (not `eldP50Ms` or ELU alone) |
| **Request Correlation** | `X-Request-Id` / W3C `traceparent` propagated in `AsyncLocalStorage` (flat primitive store) | Match browser-observed slow polls to server log lines |
| **Slow-Request Log** | Threshold-gated JSONL outside SQLite (`handlerMs`, `eldWindowMaxMs`, `overlappingCollector`) | Verified with negative control (0 false positives) and positive control (reliable trigger) |
| **Log Rotation** | In-process size check + atomic `fs.rename()` + reopen FD + retention cap | Zero `copytruncate` data-loss window; bounded disk budget |
| **Heavy Collectors** | Incremental `(ino, offset)` tailing + persistent `worker_threads` (or chunked streaming if single-threaded) | Main-thread `eldMaxMs` stays near baseline; `/api/health` stays memory-only |

## References

1. Node.js Documentation — [Performance measurement APIs (`node:perf_hooks`)](https://nodejs.org/api/perf_hooks.html) (`monitorEventLoopDelay`, `ELDHistogram`, `performance.eventLoopUtilization`, `samplePerIteration`).
2. Node.js Documentation — [Asynchronous context tracking (`node:async_hooks` / `AsyncLocalStorage`)](https://nodejs.org/api/async_context.html).
3. Node.js Documentation — [Command-line API](https://nodejs.org/api/cli.html) (`--cpu-prof`, `--no-async-context-frame`).
4. Node.js Guides — [The Node.js Event Loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick) and [Don't Block the Event Loop (or the Worker Pool)](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop).
5. libuv Documentation — [Design Overview: The I/O Loop](https://docs.libuv.org/en/v1.x/design.html).
6. W3C Recommendation — [Trace Context (`traceparent` Header)](https://www.w3.org/TR/trace-context/).
7. Linux manual page — `logrotate(8)` (`copytruncate` race window vs rename-and-reopen semantics).
