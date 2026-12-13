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
- **Unrelated subsystems share one process-global pool—with an asymmetric DNS throttle.** Async `fs.*` calls that take the thread-pool fallback path (excluding `*Sync` and event-based `fs.watch()`, while `fs.watchFile()` polls via async `stat` and uses the pool when Linux `io_uring` is not active), `dns.lookup()` (for non-IP hostnames) and `dns.lookupService()`, async `crypto` (`pbkdf2`, `scrypt`, `randomBytes`, `randomFill`, `generateKeyPair`), async `zlib.*`, and native C++ addons using `uv_queue_work` / `napi_queue_async_work` share the same process-global pool across **all** event loops, including `worker_threads` (**Verified**, [Node.js CLI docs](https://nodejs.org/api/cli.html#uv_threadpool_sizesize), [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html), [libuv `src/unix/fs.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c), [Node `src/node_stat_watcher.cc`](https://github.com/nodejs/node/blob/v24.23.0/src/node_stat_watcher.cc#L106-L126)). Because libuv classifies `getaddrinfo`/`getnameinfo` as `UV__WORK_SLOW_IO` and caps concurrent slow-I/O tasks at `(nthreads + 1) / 2`, just **two** hung slow-I/O lookups in a default 4-thread pool stall every subsequent request that enters `slow_io_pending_wq` while cutting remaining `fs`/`crypto`/`zlib` capacity in half (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c), [libuv `src/unix/getaddrinfo.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/getaddrinfo.c)).
- **In-process introspection is partial; OS thread stacks are ground truth.** `process.getActiveResourcesInfo()` exposes outstanding `FSReqCallback`, `FSReqPromise`, and `GetAddrInfoReqWrap` requests for the current Node.js environment, whereas `process.report.getReport()`'s `libuv` array walks active *handles* (`uv_walk`) and reports cumulative `loopIdleTimeSeconds` rather than enumerating queued `uv_work_t` requests (**Verified**, [Node.js `src/node_report.cc`](https://github.com/nodejs/node/blob/main/src/node_report.cc), [Node 24 `src/node_process_methods.cc`](https://github.com/nodejs/node/blob/v24.23.0/src/node_process_methods.cc#L329-L363), [Node.js `process` docs](https://nodejs.org/api/process.html#processgetactiveresourcesinfo)). Inspecting `libuv-worker` threads at the OS level (`/proc/<pid>/task/*/wchan`, `gdb`, macOS `sample`) pinpoints the exact blocked syscall or native function (**Inference**).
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
          +--> libuv-worker #2  [BLOCKED: getaddrinfo() stalled]
          +--> libuv-worker #3  [BLOCKED: getaddrinfo() stalled]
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

- **Default `4`, hard cap `1024`, unsigned wrap on negatives, and abort on creation failure.** `default_threads[4]` sets the default pool size to `4`. In libuv's `init_threads()`, `atoi(val)` is assigned to `unsigned int nthreads`: `0` (or non-numeric values) clamps to `1`, whereas a **negative value** such as `-1` wraps around to a large unsigned integer and hits the `MAX_THREADPOOL_SIZE` (`1024`, increased from `128` in libuv 1.30.0) upper cap (verified on Node.js v24.23.0 / libuv 1.52.1: `UV_THREADPOOL_SIZE=0` spawns 1 `libuv-worker`, while `UV_THREADPOOL_SIZE=-1` spawns 1,024 `libuv-worker` threads—1,031 total threads in the process). Furthermore, if `uv_thread_create_ex()` fails while spawning workers, `init_threads()` calls `abort()`, so an oversized or negative setting can crash the daemon at first pool use under a tight PID budget (**Verified**, [Node 24 bundled libuv `deps/uv/src/threadpool.c`](https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/threadpool.c#L198-L248), [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)).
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

- **`getaddrinfo` / `getnameinfo`** (`dns.lookup()` for non-IP hostnames and `dns.lookupService()` for reverse address/port lookups) submit as `UV__WORK_SLOW_IO`; note that Node.js's `dns.lookup()` short-circuits IP literals via `isIP(hostname)` on `process.nextTick` without touching libuv (**Verified**, [libuv `src/unix/getaddrinfo.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/getaddrinfo.c), [Node 24 `lib/dns.js#L214-L225`](https://github.com/nodejs/node/blob/v24.23.0/lib/dns.js#L214-L225)). In a default 4-thread pool, `(4 + 1) / 2 = 2`: **at most 2 slow-I/O resolver calls can run concurrently**. This prevents DNS outages from consuming all 4 threads, but creates a sharp cliff: **just 2 stalled lookups freeze every subsequent resolver request that enters `slow_io_pending_wq`** (all non-IP `dns.lookup()` and `dns.lookupService()` calls) while leaving only 2 threads for `fs`, `crypto`, and `zlib` (**Inference**).
- **`fs.*` async methods** submit as `UV__WORK_FAST_IO` when taking the thread-pool path—on Linux, libuv's Unix FS implementation can submit supported operations (`open`, `read`, `write`, `stat`/`fstat`/`lstat`, `fsync`, `unlink`, etc.) via `io_uring` only when the loop has `UV_LOOP_ENABLE_IO_URING_SQPOLL` enabled, the `UV_USE_IO_URING` gate permits it, and a usable kernel `io_uring` path is available (`UV_USE_IO_URING` controls the gate and does not enable `io_uring` on its own), with the thread pool as fallback (**Verified**, [libuv `src/unix/fs.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c), [Node 24 bundled libuv `deps/uv/src/unix/linux.c#L765-L776`](https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/unix/linux.c#L765-L776)). **`uv_queue_work`** (used by async `crypto`, async `zlib`, and native addons via `napi_queue_async_work`) submits as `UV__WORK_CPU` (**Verified**, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c), [Node.js Node-API docs](https://nodejs.org/api/n-api.html#napi_queue_async_work)). Neither `UV__WORK_FAST_IO` nor `UV__WORK_CPU` is throttled by `slow_work_thread_threshold()`, so **4 blocked thread-pool `fs` calls or 4 slow `crypto`/`zlib`/addon jobs saturate 100% of a default pool**, starving every subsystem—including `dns.lookup()`.

### 2.3 Which Node.js APIs Use the Thread Pool?

- **Async `fs.*` and `fs.promises.*`:** **Yes, on the thread-pool fallback path** (**Verified**, `UV__WORK_FAST_IO`). Excludes `*Sync` (blocks the JS thread) and event-based `fs.watch()`. On Linux, supported operations (`open`, `read`, `write`, `statx`, `fsync`, etc.) can bypass the thread pool via `io_uring` when the loop has `UV_LOOP_ENABLE_IO_URING_SQPOLL` enabled, `UV_USE_IO_URING` permits it, and the kernel supports it, falling back to `UV__WORK_FAST_IO` otherwise ([libuv `src/unix/fs.c`](https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c), [Node 24 bundled libuv `deps/uv/src/unix/linux.c#L765-L776`](https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/unix/linux.c#L765-L776)).
- **`fs.watchFile()` vs `fs.watch()`:** **`fs.watchFile()` uses the thread pool when `io_uring` is unavailable; `fs.watch()` does not** (**Verified**, `UV__WORK_FAST_IO`). `fs.watchFile()` starts a `StatWatcher` via `uv_fs_poll_start()`, whose initial and recurring polls issue callback-based `uv_fs_stat` calls that run on the thread pool unless handled by `io_uring` ([Node `src/node_stat_watcher.cc#L106-L126`](https://github.com/nodejs/node/blob/v24.23.0/src/node_stat_watcher.cc#L106-L126), [libuv `deps/uv/src/fs-poll.c#L95-L105`](https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/fs-poll.c#L95-L105), [libuv `deps/uv/src/unix/fs.c#L2155-L2162`](https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/unix/fs.c#L2155-L2162)). Event-based `fs.watch()` uses OS filesystem notifications instead of stat polling.
- **`dns.lookup()`:** **Yes, for non-IP hostnames** (**Verified**, `UV__WORK_SLOW_IO`). Runs synchronous OS `getaddrinfo(3)` capped at `(nthreads + 1) / 2`. IP-literal inputs take a fast path via `isIP(hostname)` on `process.nextTick` and never enter libuv ([Node 24 `lib/dns.js#L214-L225`](https://github.com/nodejs/node/blob/v24.23.0/lib/dns.js#L214-L225)).
- **`dns.lookupService()`:** **Yes** (**Verified**, `UV__WORK_SLOW_IO`). Runs synchronous OS `getnameinfo(3)` for reverse address/port resolution; shares the same `(nthreads + 1) / 2` slow-I/O cap.
- **`dns.resolve*()` and `dns.reverse()`:** **No** (**Verified**, non-blocking c-ares). Issues async UDP/TCP DNS queries on the event loop; bypasses `/etc/hosts` and `nsswitch.conf`.
- **Async `crypto` (`pbkdf2`, `scrypt`, `randomBytes`, `randomFill`, `generateKeyPair`):** **Yes** (**Verified**, `UV__WORK_CPU`). `*Sync` variants block the calling JS or `Worker` thread directly.
- **Async `zlib.*` (`gzip`, `brotli`, `deflate`):** **Yes** (**Verified**, `UV__WORK_CPU`). `*Sync` variants block the calling JS or `Worker` thread directly.
- **Native C++ addons (`uv_queue_work` / `napi_queue_async_work`):** **Yes** (**Verified**, `UV__WORK_CPU`). Common in SQLite, image processing, and local ML/vector addons.
- **TCP, UDP, UDS, HTTP/HTTPS sockets, TLS:** **No** (**Verified**, kernel poller `epoll`/`kqueue`/IOCP). **Caveat:** passing a hostname to `net.connect` or `http.request` invokes `dns.lookup()` first unless a custom `lookup` is supplied or an IP literal is used.

---

## 3. Four Real-World Exhaustion Modes in Long-Running Agent Daemons

Because an autonomous agent daemon mixes local file access, external API calls, dashboard authentication, and log/artifact handling inside one process, four failure modes recur in production (**Inference**):

### 3.1 Stalled Filesystems, FUSE, and Cloud-Synced Paths

On the thread-pool fallback path (whenever Linux `io_uring` is not active for that operation), libuv executes async `fs` syscalls (`openat`, `statx`, `read`, `fsync`) synchronously on a `libuv-worker`. On Linux and macOS, when an agent scans a workspace containing a hung NFS/SMB mount, a dead FUSE filesystem, an evicted iCloud/Dropbox/OneDrive placeholder directory, or a broken mountpoint symlink, a worker thread executing a syscall that remains stuck in uninterruptible kernel sleep (`D` state on Linux) stays occupied until the kernel returns. Four concurrent `fs.promises.stat()` calls taking that fallback path against a path whose syscalls remain blocked wedge all four default workers for as long as those syscalls fail to return; timing out the caller's JavaScript promise cannot free a worker whose kernel syscall stays blocked (**Inference**).

### 3.2 `dns.lookup()` Fan-Out During Egress or Proxy Outages

Node.js's `net.Socket.connect()`, `http.request()`, and `https.request()` default to `dns.lookup()` whenever given a hostname (**Verified**, [Node.js `net` docs](https://nodejs.org/api/net.html#socketconnectoptions-connectlistener), [Node.js `dns` docs](https://nodejs.org/api/dns.html#implementation-considerations)). During an upstream VPN drop, local proxy stall, or misconfigured `/etc/resolv.conf` (where [`resolv.conf(5)`](https://man7.org/linux/man-pages/man5/resolv.conf.5.html) resolver retry settings—default `timeout` 5 seconds, capped at 30 seconds per query—can stretch a full `getaddrinfo(3)` call across multiple queries, nameservers, search-domain iterations, or NSS sources), an agent daemon polling multiple webhooks or MCP endpoints quickly triggers 2+ concurrent non-IP `dns.lookup()` calls. Because `getaddrinfo` runs as `UV__WORK_SLOW_IO`, 2 slow lookups immediately stall all subsequent requests that enter `slow_io_pending_wq` (any non-IP `dns.lookup()` or `dns.lookupService()` call, though IP literals still take Node's `isIP` fast path) while cutting available worker slots for disk I/O in half (**Verified** mechanism; **Inference** operational impact).

### 3.3 Auth Crypto Bursts and Large `zlib` Payloads Starving Control-Plane `fs`

Local dashboards often authenticate sessions with `crypto.scrypt()` or `crypto.pbkdf2()` and compress large JSON/SSE transcripts with `zlib.gzip()` or `zlib.brotliCompress()`. A burst of 8–16 simultaneous login attempts or concurrent multi-megabyte log exports saturates `UV__WORK_CPU` across all 4 workers. While those CPU jobs grind for hundreds of milliseconds each, small control-plane `fs` operations—writing heartbeat files, rotating state, or appending JSONL logs—queue behind them, triggering false-positive supervisor timeouts (**Inference**).

### 3.4 Native C++ Addons Holding Worker Threads

Many agent stacks load native addons (embedded databases, audio/image encoders, local embedding engines) that offload work via `napi_queue_async_work`. If an addon acquires an uncontended-assumed mutex, waits on a SQLite `busy_timeout` lock inside the worker callback, or runs a multi-second native inference step on libuv's pool instead of a dedicated native thread, it silently steals worker slots from core Node.js `fs` and `dns` operations (**Inference**).

---

## 4. Diagnosing a Wedged Pool in Production Without Restarting Blind

Restarting a wedged daemon restores service temporarily but destroys the evidence needed to fix the root cause. A three-layer diagnostic workflow isolates thread pool exhaustion live:

### Layer 1: In-Process Introspection (`getActiveResourcesInfo` and `process.report`)

Two built-in Node.js APIs provide fast, zero-dependency signals—with an important difference in what they can see:

1. **`process.getActiveResourcesInfo()`** (stabilized in Node.js v22.16.0 / v24.0.0) walks `env->req_wrap_queue()`, `env->handle_wrap_queue()`, and active timers/immediates for the **current Node.js environment** (**Verified**, [Node 24 `src/node_process_methods.cc`](https://github.com/nodejs/node/blob/v24.23.0/src/node_process_methods.cc#L329-L363), [Node.js `process` docs](https://nodejs.org/api/process.html#processgetactiveresourcesinfo)). It surfaces outstanding `FSReqCallback`, `FSReqPromise`, and `GetAddrInfoReqWrap` requests—which include requests already executing on workers or awaiting completion delivery on the event loop, not only queued ones—so high counts alone indicate a backlog hypothesis rather than proving queueing (and do not include requests submitted by other `worker_threads` environments). **Limitation:** `crypto`, `zlib`, and native `uv_queue_work` jobs do not necessarily appear as distinct entries in `getActiveResourcesInfo()`, so an absence of `FSReq*`/`GetAddrInfoReqWrap` does *not* rule out a `UV__WORK_CPU` saturation (**Verified** against Node.js runtime behavior).
2. **`process.report.getReport()`** (or sending `SIGUSR2` when started with `--report-on-signal`) dumps a structured JSON snapshot. Inspecting `src/node_report.cc` shows that its `libuv` array calls `uv_walk(env->event_loop(), ...)` to enumerate active **handles** (`tcp`, `pipe`, `timer`, `async`, `fs_event`) plus a `type: "loop"` entry containing cumulative `loopIdleTimeSeconds` (`uv_metrics_idle_time`) (**Verified**, [Node.js `src/node_report.cc`](https://github.com/nodejs/node/blob/main/src/node_report.cc)). It does **not** list individual queued `uv_work_t` / `uv_fs_t` requests. A rising cumulative `loopIdleTimeSeconds` alongside stuck `tcp`/`pipe` handles supports the split-brain hypothesis (the JS loop spent time idle waiting for completions), but cannot by itself rule out a saturated `UV__WORK_SLOW_IO` DNS class or prove that every worker is wedged (**Inference**).

### Layer 2: OS-Level Thread Stack Sampling (Ground Truth)

When you need to know *exactly* what each worker thread is doing—including `crypto`, `zlib`, native addons, or kernel `D`-state stalls—inspect the `libuv-worker` threads directly from the OS (**Verified** thread name `libuv-worker` in libuv >= 1.50.0, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)). Note that `/proc/<pid>/task/*/wchan` is a lightweight **kernel wait hint** (a single symbolic wait address, not a full call stack), whereas attaching `gdb -p "$PID"` **pauses the live process** while collecting user-space backtraces and can trip active timeouts or heartbeats:

```bash
# Linux: list libuv-worker TIDs, state (D/S/R), and kernel wait hint (wchan)
for t in /proc/$PID/task/*; do
  comm=$(cat "$t/comm" 2>/dev/null)
  [ "$comm" = "libuv-worker" ] || continue
  tid=$(basename "$t")
  state=$(awk '/^State:/ {print $2}' "$t/status")
  wchan=$(cat "$t/wchan" 2>/dev/null)
  echo "TID=$tid state=$state wchan=$wchan"
done

# Linux (with gdb): capture full user-space backtraces (briefly pauses the live process)
gdb -batch -ex "thread apply all bt" -p "$PID"

# macOS: sample process for 5 seconds without killing it
sample "$PID" 5 -file /tmp/node-sample.txt
```

What to look for in the output (**Inference**):
- **`state=D` and NFS/FUSE `wchan` hint** (e.g., `rpc_wait_bit_killable`, `fuse_request_send`) → worker wedged in uninterruptible filesystem I/O.
- **`getaddrinfo` / `gaih_inet` / `__res_context_send` in stack** → `dns.lookup()` blocked on OS resolver.
- **`EVP_PBE_scrypt`, `PKCS5_PBKDF2_HMAC`, `deflate`, or native `.node` frames** → CPU-heavy `crypto`/`zlib`/addon saturating the pool.
- **`pthread_cond_wait` inside `worker()` (`threadpool.c`)** → that individual worker is idle; however, one or more idle workers do **not** rule out a saturated `UV__WORK_SLOW_IO` (DNS) class, because slow-I/O work is capped at `(nthreads + 1) / 2` and leaves the remaining workers parked unless `fs`/`crypto`/`zlib` work is also queued.

### Layer 3: Continuous Synthetic Round-Trip Latency Telemetry

Pair `monitorEventLoopDelay()` with a lightweight, **single-flight** synthetic pool probe—prefer async `crypto.randomBytes(1)` over `fs.promises.stat('.')`, because `randomBytes(1)` always submits `UV__WORK_CPU` to the thread pool without touching mountpoints or risking a Linux `io_uring` bypass. Track both `eventLoopP99Ms` and `probeRoundTripMs`, which measures **submit-to-JS-callback round-trip latency** (queue wait plus worker execution plus event-loop callback dispatch).

A readiness probe must fail closed before its first successful sample and whenever the callback reports an error ([Node.js `crypto.randomBytes` callback contract](https://nodejs.org/api/crypto.html#cryptorandombytessize-callback)):

```js
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function startThreadPoolProbe({ intervalMs = 10_000, warnMs = 500 } = {}) {
  let inFlightSince = null;
  let lastRoundTripMs = null;
  let lastSuccessAt = null;
  let lastError = null;

  const runProbe = () => {
    if (inFlightSince !== null) return; // single-flight: never pile up queued probes
    const startedAt = performance.now();
    inFlightSince = startedAt;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      const elapsed = performance.now() - startedAt;
      inFlightSince = null;
      if (err) {
        lastError = err instanceof Error ? err.message : String(err);
        return; // do not advance lastSuccessAt on RNG failure
      }
      lastError = null;
      lastRoundTripMs = elapsed;
      lastSuccessAt = Date.now();
    };

    try {
      randomBytes(1, (err) => finish(err));
    } catch (err) {
      finish(err);
    }
  };

  runProbe();
  const timer = setInterval(runProbe, intervalMs);
  timer.unref();

  return () => {
    const inFlightMs = inFlightSince !== null ? performance.now() - inFlightSince : 0;
    const roundTripMs = lastRoundTripMs === null
      ? inFlightMs
      : Math.max(lastRoundTripMs, inFlightMs);

    let status = 'ok';
    if (lastError !== null) {
      status = 'error';
    } else if (lastSuccessAt === null) {
      status = 'starting';
    } else if (lastRoundTripMs >= warnMs || inFlightMs >= warnMs) {
      status = 'degraded';
    }

    return {
      ok: status === 'ok',
      status,
      roundTripMs: Math.round(roundTripMs),
      lastRoundTripMs: lastRoundTripMs === null ? null : Math.round(lastRoundTripMs),
      inFlightMs: Math.round(inFlightMs),
      lastSuccessAt,
      lastError,
    };
  };
}
```

**State and recovery semantics** (**Inference**):
- **Initial state (`starting`):** Before the first probe completes successfully, `lastSuccessAt` is `null` and `ok` is `false`.
- **Probe errors (`error`):** Both asynchronous callback errors and synchronous throws record `lastError`, release the single-flight slot so the next interval can retry, keep `lastSuccessAt` unchanged, and report `ok: false`.
- **Stalls and recovery (`degraded` → `ok`):** While a probe is wedged, `inFlightMs` grows monotonically on every `/readyz` scrape without enqueuing a second `uv_work_t`. Once a slow sample completes (`lastRoundTripMs >= warnMs`), readiness stays `degraded` (`ok: false`) until a subsequent scheduled probe completes without error in `< warnMs` (and no currently in-flight probe has crossed `warnMs`).
- **Scope limit:** Green readiness (`ok: true`) only proves that the sampled `UV__WORK_CPU` / general `wq` path completed promptly. A fast `randomBytes(1)` probe can coexist with a completely wedged `dns.lookup()` queue when both `UV__WORK_SLOW_IO` slots are occupied while the remaining workers still serve `randomBytes(1)`.

**Triage patterns** (**Inference**):
- **Low `eventLoopP99Ms` (`< 20 ms`) + Low `probeRoundTripMs` (`< 20 ms`):** The JS loop and the sampled general thread-pool path are responsive; this does **not** by itself rule out a saturated `UV__WORK_SLOW_IO` (DNS) class or an upstream network stall.
- **High `eventLoopP99Ms` (`> 200 ms`) + High `probeRoundTripMs` (`> 200 ms`):** Likely JS main-thread blocking (sync CPU or GC) delaying timer and callback delivery, though concurrent pool saturation is still possible.
- **Low `eventLoopP99Ms` (`< 20 ms`) + High `probeRoundTripMs` (`> 500 ms`) or timed out:** Strong split-brain liveness hypothesis—the JS loop is responsive while the libuv thread pool is saturated or wedged.

---

## 5. Architectural and Operational Mitigations

### 5.1 Tune `UV_THREADPOOL_SIZE` Deliberately—Not Blindly

Setting `UV_THREADPOOL_SIZE` in the service manager environment (e.g., systemd `Environment=UV_THREADPOOL_SIZE=16` or PM2 `env`) gives mixed I/O daemons headroom above the default `4`, and raises the `UV__WORK_SLOW_IO` DNS ceiling from `2` to `(16 + 1) / 2 = 8` (**Verified** formula, [libuv `src/threadpool.c`](https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c)).

Resist setting it blindly to `128` or `1024` (**Inference**):
- **Memory & virtual address space:** Each thread reserves an 8 MB stack (128 threads = 1 GB virtual stack reservation, plus native heap/TLS arenas per thread).
- **CPU and lock contention:** Oversubscribing `UV_THREADPOOL_SIZE` far beyond physical CPU cores degrades throughput for CPU-bound `crypto`/`zlib` bursts due to context switching and cache thrashing, and increases lock contention on SQLite or local filesystems.
- **Container/cgroup limits and `abort()` on first use:** In containers with tight `pids.max` or `RLIMIT_NPROC`, an oversized pool (or an accidental negative value that wraps to `1024`) can cause `uv_thread_create_ex()` to fail and `abort()` the process on the very first thread-pool call—before the agent spawns a single tool subprocess (**Verified** abort path, [Node 24 bundled libuv `deps/uv/src/threadpool.c`](https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/threadpool.c#L244-L246)).

A practical starting heuristic for a local agent daemon is **`Math.min(Math.max(os.cpus().length * 2, 8), 32)`**, validated under load (**Inference**).

### 5.2 Eliminate `dns.lookup()` Bottlenecks

- **Use `dns.resolve4()` / `dns.resolve6()` (c-ares) where OS NSS behavior is not required.** Unlike `dns.lookup()`, `dns.resolve*()` performs non-blocking network DNS queries and never touches the libuv thread pool (**Verified**, [Node.js `dns` docs](https://nodejs.org/api/dns.html#implementation-considerations)). Caveat: `dns.resolve*()` bypasses `/etc/hosts`, mDNS, and `nsswitch.conf`, so preserve `dns.lookup()` for local/LAN hostnames or fall back explicitly.
- **Inject a caching custom `lookup` into HTTP/HTTPS `Agent` (or `undici` dispatcher).** Caching positive DNS results for their TTL (with a bounded stale-while-revalidate window and single-flight deduplication per hostname) collapses 50 simultaneous webhook calls to `api.example.com` into a single lookup instead of flooding `slow_io_pending_wq` (**Inference**).
- **Tune resolver retry settings at the OS layer.** On Linux hosts running agent daemons, configuring `/etc/resolv.conf` with lower `options timeout:2 attempts:2` (or running a local caching resolver like `systemd-resolved`) reduces per-nameserver DNS retry duration—note that `timeout` and `attempts` govern UDP resolver retries per nameserver and search-domain iteration rather than imposing a fixed 4-second wall-clock deadline on `getaddrinfo(3)` (**Verified** semantics, [`resolv.conf(5)`](https://man7.org/linux/man-pages/man5/resolv.conf.5.html); **Inference** operational benefit).

### 5.3 Isolate Workloads with Bounded Concurrency Queues

Even with `UV_THREADPOOL_SIZE=16`, an unbounded `Promise.all(files.map(fs.promises.readFile))` or unthrottled auth/compression burst will consume every worker slot. Place explicit **application-level semaphores** in front of bulk `fs` scans, `crypto.scrypt`/`pbkdf2`, and large `zlib` jobs, and budget **aggregate** concurrency across all pool users—including `dns.lookup()` slow-I/O slots, `fs.watchFile()` stat polling, native addons, and any work outside the application limiters—strictly below `UV_THREADPOOL_SIZE` (for example, capping bulk `fs` at 4 and `scrypt` at 2 on a 16-thread pool only leaves spare capacity for control-plane I/O if unthrottled callers such as DNS, `fs.watchFile()`, or native addons cannot consume the remaining 10 slots) (**Inference**).

### 5.4 Offload CPU-Heavy Crypto and Compression to `worker_threads` (Correctly!)

A subtle architectural trap catches many Node.js teams:

- **WRONG:** Moving `await promisify(crypto.scrypt)(...)` or `await promisify(zlib.gzip)(...)` (or their callback forms `crypto.scrypt(..., cb)` / `zlib.gzip(..., cb)`) into a `worker_threads.Worker`. Because libuv's thread pool is **process-global and shared across all event loops**, calling the *async* API inside a `Worker` still submits to the exact same shared libuv pool (**Verified**, [libuv Thread pool docs](https://docs.libuv.org/en/v1.x/threadpool.html)).
- **RIGHT:** Run a small, bounded `worker_threads` pool (e.g., 1–2 workers) that calls the **synchronous** APIs—`crypto.scryptSync()`, `crypto.pbkdf2Sync()`, `zlib.gzipSync()`—directly on each Worker's own OS thread. That completely bypasses the libuv thread pool while keeping the main event loop non-blocking (**Inference**).

```text
  Main Event Loop ──(postMessage)──> Dedicated Worker Thread (own OS thread)
                                        └── crypto.scryptSync() / zlib.gzipSync()
                                            (BYPASSES libuv thread pool completely!)
```

### 5.5 Split-Brain-Aware Health and Readiness Probes

Separate **liveness** from **thread-pool readiness** in agent supervisors and dashboards (**Inference**):

- **`/livez` (event-loop liveness):** Purely in-memory check plus `monitorEventLoopDelay()` p99 threshold. Never touches disk or DNS.
- **`/readyz` (subsystem readiness):** Reads the **cached state** of the background single-flight thread-pool probe (Layer 3 above): it stays unready (`starting`) until the first successful sample, turns red on probe errors or slow/stalled round-trip latency, and clears only after a subsequent clean sample under threshold—scoped to the sampled general pool path rather than `UV__WORK_SLOW_IO` DNS resolution. Never trigger a fresh `fs.stat()` or `dns.lookup()` directly inside the HTTP `/readyz` handler—otherwise a health-check poller running every 5 seconds will itself pile up queued requests during an outage and make recovery impossible.

---

## 6. Production Checklist

- [ ] **Set `UV_THREADPOOL_SIZE` in the process environment** (systemd / PM2 / container spec), never inside JS code after startup; size deliberately (typically 8–32) rather than blindly raising to 128+.
- [ ] **Audit every `dns.lookup()` caller** (`http.request`, `https.request`, `fetch`, `net.connect`); add TTL-cached single-flight custom `lookup` or c-ares `dns.resolve*()` for high-fan-out external endpoints.
- [ ] **Guard filesystem boundaries:** avoid recursive async `fs` scans over untrusted FUSE, NFS, or cloud-synced directories; enforce bounded concurrency on bulk file operations.
- [ ] **Cap `crypto` and `zlib` concurrency:** wrap `scrypt`/`pbkdf2`/`zlib` in a semaphore below `UV_THREADPOOL_SIZE`, or offload using `*Sync` variants inside a dedicated `worker_threads` pool.
- [ ] **Instrument both loops:** export `monitorEventLoopDelay()` p99 alongside a single-flight synthetic thread-pool round-trip latency probe (failing closed before first sample and on probe error) so split-brain liveness alerts immediately.
- [ ] **Document the live-triage runbook:** before restarting a hung daemon, capture `process.getActiveResourcesInfo()`, `process.report.getReport()`, and OS `libuv-worker` diagnostics (`wchan` wait hints / `gdb` noting the brief pause / `sample`).

---

## Sources

1. libuv Documentation — **Thread pool work scheduling** (`UV_THREADPOOL_SIZE` default 4, max 1024 since 1.30.0, 8 MB stack since 1.45.0, `libuv-worker` thread name since 1.50.0, global across all loops): https://docs.libuv.org/en/v1.x/threadpool.html
2. libuv Source — **`src/threadpool.c`** and **Node 24 bundled `deps/uv/src/threadpool.c`** (`MAX_THREADPOOL_SIZE`, unsigned `nthreads` wrap on negatives, `abort()` on worker creation failure, `uv_once` initialization, `slow_work_thread_threshold() = (nthreads + 1) / 2`, `uv_thread_setname("libuv-worker")`): https://github.com/libuv/libuv/blob/v1.x/src/threadpool.c and https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/threadpool.c#L198-L248
3. libuv & Node 24 FS / `io_uring` / stat-polling sources — **`src/unix/getaddrinfo.c`** (`UV__WORK_SLOW_IO`), **`src/unix/fs.c`** (`UV__WORK_FAST_IO` with `io_uring` fallback), **`deps/uv/src/unix/linux.c#L765-L776`** (`UV_LOOP_ENABLE_IO_URING_SQPOLL` and `UV_USE_IO_URING` gate), **`src/node_stat_watcher.cc#L106-L126`** and **`deps/uv/src/fs-poll.c#L95-L105`** (`fs.watchFile()` stat polling): https://github.com/libuv/libuv/blob/v1.x/src/unix/getaddrinfo.c, https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c, https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/unix/linux.c#L765-L776, https://github.com/nodejs/node/blob/v24.23.0/src/node_stat_watcher.cc#L106-L126, and https://github.com/nodejs/node/blob/v24.23.0/deps/uv/src/fs-poll.c#L95-L105
4. libuv Documentation — **Design overview** (non-blocking network I/O vs thread pool offload): https://docs.libuv.org/en/v1.x/design.html
5. Node.js Documentation — **CLI `UV_THREADPOOL_SIZE=size`** (APIs using the thread pool and why runtime mutation of `process.env.UV_THREADPOOL_SIZE` is not guaranteed to work): https://nodejs.org/api/cli.html#uv_threadpool_sizesize
6. Node.js Documentation & Source — **`dns` Implementation considerations** and **`lib/dns.js#L214`** (`dns.lookup()` via `getaddrinfo(3)` with `isIP` fast path, `dns.lookupService()` via `getnameinfo(3)`, `dns.resolve*()` via c-ares): https://nodejs.org/api/dns.html#implementation-considerations and https://github.com/nodejs/node/blob/v24.23.0/lib/dns.js#L214
7. Node.js Documentation — **`net` API (`socket.connect` `lookup` option)**: https://nodejs.org/api/net.html#socketconnectoptions-connectlistener
8. Node.js Documentation — **`crypto.randomBytes(size[, callback])`** (callback error contract): https://nodejs.org/api/crypto.html#cryptorandombytessize-callback
9. Node.js Documentation — **Node-API `napi_queue_async_work`**: https://nodejs.org/api/n-api.html#napi_queue_async_work
10. Node.js Documentation & Source — **`process.getActiveResourcesInfo()`** and **`src/node_process_methods.cc`** (outstanding requests/handles in current Node environment): https://nodejs.org/api/process.html#processgetactiveresourcesinfo and https://github.com/nodejs/node/blob/v24.23.0/src/node_process_methods.cc#L329-L363
11. Node.js Documentation & Source — **Diagnostic Report (`process.report.getReport()`)** and **`src/node_report.cc`** (`uv_walk` handle traversal and `uv_metrics_idle_time`): https://nodejs.org/api/report.html and https://github.com/nodejs/node/blob/main/src/node_report.cc
12. Node.js Documentation — **`perf_hooks.monitorEventLoopDelay()`**: https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions
13. Linux man-pages — **`resolv.conf(5)`** (`timeout` and `attempts` per-nameserver retry semantics): https://man7.org/linux/man-pages/man5/resolv.conf.5.html
