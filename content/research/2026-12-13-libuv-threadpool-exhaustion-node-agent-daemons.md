---
date: "2026-12-13"
title: "Libuv Thread Pool Exhaustion in Long-Running Node.js Agent Daemons: Why Healthy Event Loops Still Hang on Disk, DNS, and Crypto"
description: "A systems-level analysis of libuv thread pool exhaustion in long-running Node.js AI agent daemons and local dashboards—covering split-brain liveness, UV_THREADPOOL_SIZE mechanics, the UV__WORK_SLOW_IO cap, production diagnosis via getActiveResourcesInfo and OS thread stacks, worker_threads pitfalls, and bounded-concurrency mitigations."
tags: ["research", "nodejs", "libuv", "observability", "ai-agents", "reliability", "architecture"]
---

## Executive Summary

Long-running Node.js processes are now common infrastructure for local AI agent supervisors, channel bridges, webhook dispatchers, and observability dashboards. Operators routinely monitor them with `perf_hooks.monitorEventLoopDelay()`, timer drift checks, and in-memory HTTP `/health` endpoints. When an incident hits, those metrics often look pristine—event-loop lag under 1 ms, low CPU, HTTP health checks returning `200 OK`—even while the daemon has stopped reading state files, dispatching outbound HTTP calls, authenticating dashboard logins, or compressing logs (**Inference**).

The culprit is frequently **libuv thread pool exhaustion**: a "split-brain liveness" failure mode where the non-blocking event loop remains completely responsive while the fixed-size background worker pool that executes blocking OS and CPU operations is saturated or permanently wedged (**Inference**).

- **Default capacity is small and fixed at first use.** libuv's thread pool defaults to **4 threads** and caps at **1024** (raised from 128 in libuv 1.30.0); each worker thread receives an 8 MB stack (since libuv 1.45.0) and the OS thread name `libuv-worker` (since libuv 1.50.0) (**Verified**, [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html), [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)). `UV_THREADPOOL_SIZE` is read once via `uv_once` when the pool initializes; mutating `process.env.UV_THREADPOOL_SIZE` afterward has no effect (**Verified**, [Node.js CLI docs](https://nodejs.org/api/cli.html#uv_threadpool_sizesize)).
- **Unrelated subsystems share one process-global pool—with an asymmetric DNS throttle.** All async `fs.*` calls (excluding watchers), `dns.lookup()`, async `crypto` (`pbkdf2`, `scrypt`, `randomBytes`, `randomFill`, `generateKeyPair`), async `zlib.*`, and native C++ addons using `uv_queue_work` / `napi_queue_async_work` share the same process-global pool across **all** event loops, including `worker_threads` (**Verified**, [Node.js CLI docs](https://nodejs.org/api/cli.html#uv_threadpool_sizesize), [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)). Because libuv classifies `getaddrinfo`/`getnameinfo` as `UV__WORK_SLOW_IO` and caps concurrent slow-I/O tasks at `(nthreads + 1) / 2`, just **two** hung `dns.lookup()` calls in a default 4-thread pool stall every subsequent `dns.lookup()` while cutting remaining `fs`/`crypto`/`zlib` capacity in half (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c), [libuv `src/unix/getaddrinfo.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/getaddrinfo.c)).
- **In-process introspection is partial; OS thread stacks are ground truth.** `process.getActiveResourcesInfo()` exposes piled-up `FSReqCallback`, `FSReqPromise`, and `GetAddrInfoReqWrap` requests, whereas `process.report.getReport()`'s `libuv` array walks active *handles* (`uv_walk`) and reports `loopIdleTimeSeconds` rather than enumerating queued `uv_work_t` requests (**Verified**, [Node.js `src/node_report.cc`](https://github.com/nodejs/node/blob/main/src/node_report.cc), [Node.js `process` docs](https://nodejs.org/api/process.html#processgetactiveresourcesinfo)). Inspecting `libuv-worker` stacks at the OS level (`/proc/<pid>/task/*/wchan`, `gdb`, macOS `sample`) pinpoints the exact blocked syscall or native function (**Inference**).
- **Mitigation requires isolation, not just a bigger number.** Blindly setting `UV_THREADPOOL_SIZE=128` increases memory footprint, thread contention, and cgroup `pids` pressure. Durable defenses combine modest pool sizing, c-ares `dns.resolve*()` or caching custom `lookup` functions, bounded concurrency semaphores around `crypto`/`zlib`/bulk `fs`, synchronous CPU offload inside dedicated `worker_threads`, and single-flight pool-availability probes (**Inference**).

**Evidence labels.** **Verified** denotes behavior confirmed directly against official Node.js documentation, libuv documentation, or upstream source code cited inline. **Inference** denotes operational analysis, failure-mode modeling, or architectural recommendations derived from those mechanisms.

---

## 1. Split-Brain Liveness: Why Healthy Event Loops Still Hang

Node.js achieves high concurrency on a single JavaScript thread by delegating true non-blocking network I/O (TCP, UDP, Unix domain sockets, HTTP/TLS sockets, timers, signals) directly to the OS kernel's event notification mechanism (`epoll` on Linux, `kqueue` on macOS/BSD, IOCP on Windows). Those operations never touch the libuv thread pool (**Verified**, [libuv Design Overview](https://docs.libuv.org/en/v1.x/design.html)).

However, POSIX lacks a universal, portable, non-blocking kernel interface for general filesystem operations and `getaddrinfo(3)` name resolution, and CPU-heavy C/C++ work (password hashing, compression, native addon computation) would block the JavaScript thread if executed inline. libuv bridges that gap with a **fixed-size background thread pool**:

```text
                        Node.js Process (single OS process)
  =============================================================================
  [JS Main Thread + Event Loop (epoll / kqueue / IOCP)]
    |-- Timers, setImmediate, monitorEventLoopDelay()  --> < 1 ms (HEALTHY!)
    |-- In-memory HTTP /api/health (TCP/UDS socket)    --> 200 OK (HEALTHY!)
    |
    +===> submits uv_fs_t / uv_getaddrinfo_t / uv_work_t
          |
          v
    [Shared Global libuv Work Queue (wq + slow_io_pending_wq)]
          |
          +--> libuv-worker #1  [BLOCKED: NFS/FUSE stat() in D-state]
          +--> libuv-worker #2  [BLOCKED: getaddrinfo() 30s timeout]
          +--> libuv-worker #3  [BLOCKED: getaddrinfo() 30s timeout]
          +--> libuv-worker #4  [BUSY:    crypto.scrypt() auth burst]
          |
          X--> Queued: config readFile(), log write(), new dns.lookup(),
               webhook TLS connect(), dashboard gzip() --> STALLED INDEFINITELY
```

This split architecture produces **split-brain liveness** in agent daemons and local dashboards (**Inference**):

1. **Liveness checks pass.** A supervisor pinging an in-memory HTTP `/api/health` endpoint over TCP or a Unix domain socket exercises only `epoll`/`kqueue` and the JS thread. `monitorEventLoopDelay()` measures timer-scheduling delay on the JS thread, which remains flat near zero because the event loop is mostly idle waiting on completions that never arrive (**Verified** for `monitorEventLoopDelay` scope, [Node.js `perf_hooks` docs](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions)).
2. **Real work silently stalls.** Any request path that reads a session transcript from disk (`fs.promises.readFile`), resolves an upstream LLM API hostname (`fetch` / `https.request` calling default `dns.lookup`), verifies a dashboard password (`crypto.scrypt`), or compresses an HTTP response (`zlib.gzip`) queues behind the wedged workers and hangs until client timeouts fire.
3. **Timeout cascades amplify the queue.** Because libuv cannot forcibly interrupt a worker thread already executing a blocking syscall (`uv_cancel()` only cancels *queued* requests that have not started running), timed-out callers often retry—appending even more work to `wq` and `slow_io_pending_wq` (**Verified** for `uv_cancel` semantics, [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html); **Inference** for retry amplification).

---

## 2. How the libuv Thread Pool Actually Works

### 2.1 Sizing, Initialization, and Process-Global Scope

Inspecting libuv's [`src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c) clarifies four behaviors that are frequently misunderstood in production:

- **Default `4`, hard cap `1024`.** `default_threads[4]` sets the default pool size to `4`. Values `<= 0` clamp to `1`, and values above `MAX_THREADPOOL_SIZE` (`1024`, increased from `128` in libuv 1.30.0) clamp to `1024` (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c), [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)).
- **Initialized once on first use.** `init_threads()` runs behind `uv_once(&once, init_threads)` the first time any thread-pool API is invoked, preallocating all `nthreads` worker threads immediately (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)). Node.js's CLI documentation explicitly warns that setting `process.env.UV_THREADPOOL_SIZE` inside JavaScript is **not guaranteed to work** because runtime initialization may already have created the pool before user code runs (**Verified**, [Node.js CLI docs](https://nodejs.org/api/cli.html#uv_threadpool_sizesize)). Always export `UV_THREADPOOL_SIZE` in the process manager or shell environment before spawning `node`.
- **8 MB stacks and explicit thread names.** Since libuv 1.45.0, every worker thread is created with `config.stack_size = 8u << 20` (8 MB virtual stack, lazily backed by physical pages on most OSes). Since libuv 1.50.0, each worker calls `uv_thread_setname("libuv-worker")` on startup—making them trivial to distinguish from V8 background threads and `worker_threads` in OS profilers (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c), [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)).
- **Global across all event loops (including `worker_threads`).** libuv states explicitly: *"The threadpool is global and shared across all event loops"* (**Verified**, [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)). Each Node.js `worker_threads.Worker` creates its own `uv_loop_t` inside the same OS process, so async `fs`, `dns.lookup`, `crypto`, and `zlib` calls made inside a `Worker` still contend for the exact same process-global libuv pool (**Inference**).

### 2.2 Work Classification and the `UV__WORK_SLOW_IO` Cap

libuv internally classifies submitted work into three kinds—`UV__WORK_CPU`, `UV__WORK_FAST_IO`, and `UV__WORK_SLOW_IO`—and applies a concurrency ceiling to slow I/O (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)):

```c
static unsigned int slow_work_thread_threshold(void) {
  return (nthreads + 1) / 2;
}
```

- **`getaddrinfo` / `getnameinfo`** (`dns.lookup()` and `dns.lookupService()`) submit as `UV__WORK_SLOW_IO` (**Verified**, [libuv `src/unix/getaddrinfo.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/getaddrinfo.c)). In a default 4-thread pool, `(4 + 1) / 2 = 2`: **at most 2 `dns.lookup()` calls can run concurrently**. This prevents DNS outages from consuming all 4 threads, but creates a sharp cliff: **just 2 stalled lookups freeze every other `dns.lookup()` in the daemon** in `slow_io_pending_wq` while leaving only 2 threads for `fs`, `crypto`, and `zlib` (**Inference**).
- **`fs.*` async methods** submit as `UV__WORK_FAST_IO` (**Verified**, [libuv `src/unix/fs.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c)), and **`uv_queue_work`** (used by async `crypto`, async `zlib`, and native addons via `napi_queue_async_work`) submits as `UV__WORK_CPU` (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c), [Node.js Node-API docs](https://nodejs.org/api/n-api.html#napi_queue_async_work)). Neither is throttled by `slow_work_thread_threshold()`, so **4 blocked `fs` calls or 4 slow `crypto`/`zlib`/addon jobs saturate 100% of a default pool**, starving every subsystem—including `dns.lookup()`.

### 2.3 Which Node.js APIs Use the Thread Pool?

| Node.js API / Subsystem | Uses libuv Thread Pool? | libuv Work Kind | Notes / Exceptions |
| :--- | :--- | :--- | :--- |
| Async `fs.*` & `fs.promises.*` | **Yes** (**Verified**) | `UV__WORK_FAST_IO` | Excludes `*Sync` (blocks JS thread) and `fs.watch` / `fs.watchFile` |
| `dns.lookup()`, `dns.lookupService()` | **Yes** (**Verified**) | `UV__WORK_SLOW_IO` | Synchronous OS `getaddrinfo(3)`; capped at `(nthreads + 1) / 2` |
| `dns.resolve*()`, `dns.reverse()` | **No** (**Verified**) | Non-blocking c-ares | Always issues async UDP/TCP DNS queries; bypasses `/etc/hosts` & `nsswitch.conf` |
| Async `crypto` (`pbkdf2`, `scrypt`, `randomBytes`, `randomFill`, `generateKeyPair`) | **Yes** (**Verified**) | `UV__WORK_CPU` | `*Sync` variants block the calling JS/Worker thread directly |
| Async `zlib.*` (gzip, brotli, deflate) | **Yes** (**Verified**) | `UV__WORK_CPU` | `*Sync` variants block the calling JS/Worker thread directly |
| Native C++ addons (`uv_queue_work` / `napi_queue_async_work`) | **Yes** (**Verified**) | `UV__WORK_CPU` | Common in SQLite, image processing, and ML/vector addons |
| TCP, UDP, UDS, HTTP/HTTPS sockets, TLS | **No** (**Verified**) | Kernel poller (`epoll`/`kqueue`) | **Caveat:** passing a hostname to `net.connect` / `http.request` invokes `dns.lookup()` first unless a custom `lookup` is supplied |

---

## 3. Four Real-World Exhaustion Modes in Long-Running Agent Daemons

Because an autonomous agent daemon mixes local file access, external API calls, dashboard authentication, and log/artifact handling inside one process, four failure modes recur in production (**Inference**):

### 3.1 Stalled Filesystems, FUSE, and Cloud-Synced Paths

Async `fs` calls are only "async" because libuv executes blocking syscalls (`openat`, `statx`, `read`, `fsync`) on a `libuv-worker`. On Linux and macOS, when an agent scans a workspace containing a hung NFS/SMB mount, a dead FUSE filesystem, an evicted iCloud/Dropbox/OneDrive placeholder directory, or a broken mountpoint symlink, the worker thread enters uninterruptible kernel sleep (`D` state on Linux). Four concurrent `fs.promises.stat()` calls against that path permanently wedge all four default workers. The daemon cannot recover even after caller promises time out, because the kernel syscall never returns (**Inference**).

### 3.2 `dns.lookup()` Fan-Out During Egress or Proxy Outages

Node.js's `net.Socket.connect()`, `http.request()`, and `https.request()` default to `dns.lookup()` whenever given a hostname (**Verified**, [Node.js `net` docs](https://nodejs.org/api/net.html#socketconnectoptions-connectlistener), [Node.js `dns` docs](https://nodejs.org/api/dns.html#implementation-considerations)). During an upstream VPN drop, local proxy stall, or misconfigured `/etc/resolv.conf` (where glibc retries unreachable nameservers for 5–30 seconds per `getaddrinfo(3)` call), an agent daemon polling multiple webhooks or MCP endpoints quickly triggers 2+ concurrent `dns.lookup()` calls. Because `getaddrinfo` runs as `UV__WORK_SLOW_IO`, 2 slow lookups immediately stall *all* subsequent `dns.lookup()` calls across the daemon—preventing even healthy local or cached-route connections from resolving—while cutting available worker slots for disk I/O in half (**Verified** mechanism; **Inference** operational impact).

### 3.3 Auth Crypto Bursts and Large `zlib` Payloads Starving Control-Plane `fs`

Local dashboards often authenticate sessions with `crypto.scrypt()` or `crypto.pbkdf2()` and compress large JSON/SSE transcripts with `zlib.gzip()` or `zlib.brotliCompress()`. A burst of 8–16 simultaneous login attempts or concurrent multi-megabyte log exports saturates `UV__WORK_CPU` across all 4 workers. While those CPU jobs grind for hundreds of milliseconds each, small control-plane `fs` operations—writing heartbeat files, rotating state, or appending JSONL logs—queue behind them, triggering false-positive supervisor timeouts (**Inference**).

### 3.4 Native C++ Addons Holding Worker Threads

Many agent stacks load native addons (embedded databases, audio/image encoders, local embedding engines) that offload work via `napi_queue_async_work`. If an addon acquires an uncontended-assumed mutex, waits on a SQLite `busy_timeout` lock inside the worker callback, or runs a multi-second native inference step on libuv's pool instead of a dedicated native thread, it silently steals worker slots from core Node.js `fs` and `dns` operations (**Inference**).

---

## 4. Diagnosing a Wedged Pool in Production Without Restarting Blind

Restarting a wedged daemon restores service temporarily but destroys the evidence needed to fix the root cause. A three-layer diagnostic workflow isolates thread pool exhaustion live:

### Layer 1: In-Process Introspection (`getActiveResourcesInfo` and `process.report`)

Two built-in Node.js APIs provide fast, zero-dependency signals—with an important difference in what they can see:

1. **`process.getActiveResourcesInfo()`** (stabilized in Node.js v22.16.0 / v24.0.0) returns an array of active resource type names keeping the event loop alive (**Verified**, [Node.js `process` docs](https://nodejs.org/api/process.html#processgetactiveresourcesinfo)). It **directly surfaces** piled-up `FSReqCallback`, `FSReqPromise`, and `GetAddrInfoReqWrap` requests (for example, seeing 40 `GetAddrInfoReqWrap` or 120 `FSReqPromise` entries alongside normal `TCPWrap` handles is an immediate smoking gun for `dns.lookup` or `fs` queueing). **Limitation:** `crypto`, `zlib`, and native `uv_queue_work` jobs do not necessarily appear as distinct entries in `getActiveResourcesInfo()`, so an absence of `FSReq*`/`GetAddrInfoReqWrap` does *not* rule out a `UV__WORK_CPU` saturation (**Verified** against Node.js runtime behavior).
2. **`process.report.getReport()`** (or sending `SIGUSR2` when started with `--report-on-signal`) dumps a structured JSON snapshot. Inspecting `src/node_report.cc` shows that its `libuv` array calls `uv_walk(env->event_loop(), ...)` to enumerate active **handles** (`tcp`, `pipe`, `timer`, `async`, `fs_event`) plus a `type: "loop"` entry containing `loopIdleTimeSeconds` (`uv_metrics_idle_time`) (**Verified**, [Node.js `src/node_report.cc`](https://github.com/nodejs/node/blob/main/src/node_report.cc)). It does **not** list individual queued `uv_work_t` / `uv_fs_t` requests. Its diagnostic value in a thread-pool hang is proving **split-brain liveness**: `loopIdleTimeSeconds` keeps climbing (the JS loop is idle) while open `tcp`/`pipe` handles remain stuck waiting for backend responses (**Inference**).

### Layer 2: OS-Level Thread Stack Sampling (Ground Truth)

When you need to know *exactly* what each worker thread is doing—including `crypto`, `zlib`, native addons, or kernel `D`-state stalls—inspect the `libuv-worker` threads directly from the OS (**Verified** thread name `libuv-worker` in libuv >= 1.50.0, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)):

```bash
# Linux: list libuv-worker TIDs, state (D/S/R), and kernel wait channel (wchan)
for t in /proc/$PID/task/*; do
  comm=$(cat "$t/comm" 2>/dev/null)
  [ "$comm" = "libuv-worker" ] || continue
  tid=$(basename "$t")
  state=$(awk '/^State:/ {print $2}' "$t/status")
  wchan=$(cat "$t/wchan" 2>/dev/null)
  echo "TID=$tid state=$state wchan=$wchan"
done

# Linux (with gdb): capture full user-space backtraces of all threads
gdb -batch -ex "thread apply all bt" -p "$PID"

# macOS: sample process for 5 seconds without killing it
sample "$PID" 5 -file /tmp/node-sample.txt
```

What to look for in the output (**Inference**):
- **`state=D` and NFS/FUSE `wchan`** (e.g., `rpc_wait_bit_killable`, `fuse_request_send`) → worker wedged in uninterruptible filesystem I/O.
- **`getaddrinfo` / `gaih_inet` / `__res_context_send` in stack** → `dns.lookup()` blocked on OS resolver.
- **`EVP_PBE_scrypt`, `PKCS5_PBKDF2_HMAC`, `deflate`, or native `.node` frames** → CPU-heavy `crypto`/`zlib`/addon saturating the pool.
- **`pthread_cond_wait` inside `worker()` (`threadpool.c`)** → worker is idle; the hang is elsewhere (e.g., upstream socket timeout or JS promise deadlock).

### Layer 3: Continuous Synthetic Queue-Latency Telemetry

Pair `monitorEventLoopDelay()` with a lightweight, **single-flight** synthetic pool probe (e.g., an async `crypto.randomBytes(1)` or `fs.promises.stat('.')` every 10 seconds, never overlapping a prior in-flight probe). Track both `eventLoopP99Ms` and `threadPoolQueueMs`:

```js
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function startThreadPoolProbe({ intervalMs = 10_000, warnMs = 500 } = {}) {
  let inFlightSince = 0;
  let lastQueueMs = 0;
  let lastCompletedAt = Date.now();

  const timer = setInterval(() => {
    if (inFlightSince !== 0) return; // single-flight: never pile up queued probes
    inFlightSince = performance.now();
    randomBytes(1, () => {
      lastQueueMs = performance.now() - inFlightSince;
      inFlightSince = 0;
      lastCompletedAt = Date.now();
    });
  }, intervalMs);
  timer.unref();

  return () => {
    const inFlightMs = inFlightSince ? performance.now() - inFlightSince : 0;
    const queueMs = Math.max(lastQueueMs, inFlightMs);
    return { ok: queueMs < warnMs, queueMs: Math.round(queueMs), lastCompletedAt };
  };
}
```

Using `randomBytes(1)` avoids touching any mountpoint that might fail on permissions while still traversing the exact same `wq` queue as `fs` and `crypto`. When the pool wedges, `inFlightMs` grows monotonically on every `/readyz` scrape without ever enqueuing a second `uv_work_t` (**Inference**).

| `eventLoopP99Ms` | `threadPoolQueueMs` | Diagnosis |
| :--- | :--- | :--- |
| Low (`< 20 ms`) | Low (`< 20 ms`) | Both JS loop and libuv thread pool are healthy |
| High (`> 200 ms`) | High (`> 200 ms`) | JS main thread is blocked (sync CPU/GC), delaying callback delivery |
| **Low (`< 20 ms`)** | **High (`> 500 ms`) or timed out** | **libuv thread pool saturation or wedging (split-brain liveness)** |

---

## 5. Architectural and Operational Mitigations

### 5.1 Tune `UV_THREADPOOL_SIZE` Deliberately—Not Blindly

Setting `UV_THREADPOOL_SIZE` in the service manager environment (e.g., systemd `Environment=UV_THREADPOOL_SIZE=16` or PM2 `env`) gives mixed I/O daemons headroom above the default `4`, and raises the `UV__WORK_SLOW_IO` DNS ceiling from `2` to `(16 + 1) / 2 = 8` (**Verified** formula, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)).

Resist setting it blindly to `128` or `1024` (**Inference**):
- **Memory & virtual address space:** Each thread reserves an 8 MB stack (128 threads = 1 GB virtual stack reservation, plus native heap/TLS arenas per thread).
- **CPU and lock contention:** Oversubscribing `UV_THREADPOOL_SIZE` far beyond physical CPU cores degrades throughput for CPU-bound `crypto`/`zlib` bursts due to context switching and cache thrashing, and increases lock contention on SQLite or local filesystems.
- **Container/cgroup limits:** In containers with tight `pids.max` or `RLIMIT_NPROC`, a huge thread pool can exhaust the PID budget before the agent spawns a single tool subprocess.

A practical starting heuristic for a local agent daemon is **`Math.min(Math.max(os.cpus().length * 2, 8), 32)`**, validated under load (**Inference**).

### 5.2 Eliminate `dns.lookup()` Bottlenecks

- **Use `dns.resolve4()` / `dns.resolve6()` (c-ares) where OS NSS behavior is not required.** Unlike `dns.lookup()`, `dns.resolve*()` performs non-blocking network DNS queries and never touches the libuv thread pool (**Verified**, [Node.js `dns` docs](https://nodejs.org/api/dns.html#implementation-considerations)). Caveat: `dns.resolve*()` bypasses `/etc/hosts`, mDNS, and `nsswitch.conf`, so preserve `dns.lookup()` for local/LAN hostnames or fall back explicitly.
- **Inject a caching custom `lookup` into HTTP/HTTPS `Agent` (or `undici` dispatcher).** Caching positive DNS results for their TTL (with a bounded stale-while-revalidate window and single-flight deduplication per hostname) collapses 50 simultaneous webhook calls to `api.example.com` into a single lookup instead of flooding `slow_io_pending_wq` (**Inference**).
- **Bound resolver timeouts at the OS layer.** On Linux hosts running agent daemons, configure `/etc/resolv.conf` with `options timeout:2 attempts:2` (or run a local caching resolver like `systemd-resolved`) so a dead upstream nameserver fails in 4 seconds rather than wedging a `libuv-worker` for 30+ seconds (**Inference**).

### 5.3 Isolate Workloads with Bounded Concurrency Queues

Even with `UV_THREADPOOL_SIZE=16`, an unbounded `Promise.all(files.map(fs.promises.readFile))` or unthrottled auth/compression burst will consume every worker slot. Place explicit **application-level semaphores** in front of bulk `fs` scans, `crypto.scrypt`/`pbkdf2`, and large `zlib` jobs, capping each category below `UV_THREADPOOL_SIZE` (for example, max 4 concurrent bulk `fs` reads and max 2 concurrent `scrypt` hashes on a 16-thread pool) so control-plane I/O always has spare worker capacity (**Inference**).

### 5.4 Offload CPU-Heavy Crypto and Compression to `worker_threads` (Correctly!)

A subtle architectural trap catches many Node.js teams:

- **WRONG:** Moving `await crypto.scrypt(...)` or `await zlib.gzip(...)` into a `worker_threads.Worker`. Because libuv's thread pool is **process-global and shared across all event loops**, calling the *async* API inside a `Worker` still submits to the exact same shared libuv pool (**Verified**, [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)).
- **RIGHT:** Run a small, bounded `worker_threads` pool (e.g., 1–2 workers) that calls the **synchronous** APIs—`crypto.scryptSync()`, `crypto.pbkdf2Sync()`, `zlib.gzipSync()`—directly on each Worker's own OS thread. That completely bypasses the libuv thread pool while keeping the main event loop non-blocking (**Inference**).

```text
  Main Event Loop ──(postMessage)──> Dedicated Worker Thread (own OS thread)
                                        └── crypto.scryptSync() / zlib.gzipSync()
                                            (BYPASSES libuv thread pool completely!)
```

### 5.5 Split-Brain-Aware Health and Readiness Probes

Separate **liveness** from **thread-pool readiness** in agent supervisors and dashboards (**Inference**):

- **`/livez` (event-loop liveness):** Purely in-memory check plus `monitorEventLoopDelay()` p99 threshold. Never touches disk or DNS.
- **`/readyz` (subsystem readiness):** Reads the **cached result** of the background single-flight thread-pool probe (Layer 3 above). Never trigger a fresh `fs.stat()` or `dns.lookup()` directly inside the HTTP `/readyz` handler—otherwise a health-check poller running every 5 seconds will itself pile up queued `FSReqPromise` requests during an outage and make recovery impossible.

---

## 6. Production Checklist

- [ ] **Set `UV_THREADPOOL_SIZE` in the process environment** (systemd / PM2 / container spec), never inside JS code after startup; size deliberately (typically 8–32) rather than blindly raising to 128+.
- [ ] **Audit every `dns.lookup()` caller** (`http.request`, `https.request`, `fetch`, `net.connect`); add TTL-cached single-flight custom `lookup` or c-ares `dns.resolve*()` for high-fan-out external endpoints.
- [ ] **Guard filesystem boundaries:** avoid recursive async `fs` scans over untrusted FUSE, NFS, or cloud-synced directories; enforce bounded concurrency on bulk file operations.
- [ ] **Cap `crypto` and `zlib` concurrency:** wrap `scrypt`/`pbkdf2`/`zlib` in a semaphore below `UV_THREADPOOL_SIZE`, or offload using `*Sync` variants inside a dedicated `worker_threads` pool.
- [ ] **Instrument both loops:** export `monitorEventLoopDelay()` p99 alongside a single-flight synthetic thread-pool queue-latency metric so split-brain liveness alerts immediately.
- [ ] **Document the live-triage runbook:** before restarting a hung daemon, capture `process.getActiveResourcesInfo()`, `process.report.getReport()`, and OS `libuv-worker` thread stacks (`wchan` / `gdb` / `sample`).

---

## Sources

1. libuv Documentation — **Thread pool work scheduling** (`UV_THREADPOOL_SIZE` default 4, max 1024 since 1.30.0, 8 MB stack since 1.45.0, `libuv-worker` thread name since 1.50.0, global across all loops): https://docs.libuv.org/en/v1.x/threadpool.html
2. libuv Source — **`src/threadpool.c`** (`MAX_THREADPOOL_SIZE`, `uv_once` initialization, `slow_work_thread_threshold() = (nthreads + 1) / 2`, `uv_thread_setname("libuv-worker")`): https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c
3. libuv Source — **`src/unix/getaddrinfo.c`** (`UV__WORK_SLOW_IO` submission) and **`src/unix/fs.c`** (`UV__WORK_FAST_IO` submission): https://github.com/libuv/libuv/blob/v1.x/src/unix/getaddrinfo.c and https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c
4. libuv Documentation — **Design overview** (non-blocking network I/O vs thread pool offload): https://docs.libuv.org/en/v1.x/design.html
5. Node.js Documentation — **CLI `UV_THREADPOOL_SIZE=size`** (APIs using the thread pool and why runtime mutation of `process.env.UV_THREADPOOL_SIZE` is not guaranteed to work): https://nodejs.org/api/cli.html#uv_threadpool_sizesize
6. Node.js Documentation — **`dns` Implementation considerations** (`dns.lookup()` via `getaddrinfo(3)` on libuv thread pool vs `dns.resolve*()` via c-ares): https://nodejs.org/api/dns.html#implementation-considerations
7. Node.js Documentation — **`net` API (`socket.connect` `lookup` option)**: https://nodejs.org/api/net.html#socketconnectoptions-connectlistener
8. Node.js Documentation — **Node-API `napi_queue_async_work`**: https://nodejs.org/api/n-api.html#napi_queue_async_work
9. Node.js Documentation — **`process.getActiveResourcesInfo()`** (stabilized in v22.16.0 / v24.0.0): https://nodejs.org/api/process.html#processgetactiveresourcesinfo
10. Node.js Documentation & Source — **Diagnostic Report (`process.report.getReport()`)** and **`src/node_report.cc`** (`uv_walk` handle traversal and `uv_metrics_idle_time`): https://nodejs.org/api/report.html and https://github.com/nodejs/node/blob/main/src/node_report.cc
11. Node.js Documentation — **`perf_hooks.monitorEventLoopDelay()`**: https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions
