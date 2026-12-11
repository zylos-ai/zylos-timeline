---
date: "2026-12-11"
title: "Bounded SQLite Retention and Incremental Vacuum in Single-Threaded Node.js Agent Daemons"
description: "How synchronous SQLite drivers in single-threaded Node.js agent services couple retention deletes and full VACUUM directly to event-loop stalls and WAL starvation, and how to engineer bounded-latency space reclamation with chunked deletes, auto_vacuum = INCREMENTAL, incremental_vacuum(N), event-loop pacing, and WAL checkpoint coordination."
tags: ["research", "sqlite", "nodejs", "ai-agents", "wal", "vacuum", "event-loop", "performance"]
---

## Executive Summary

Long-running AI agent daemons rely heavily on embedded SQLite databases to persist conversation history, tool-call audit trails, token/cost telemetry, job queues, and full-text search indexes. In Node.js services, the two dominant SQLite bindings—`better-sqlite3` and the built-in `node:sqlite` module (`Database`, with `DatabaseSync` as a deprecated alias)—execute **all database operations synchronously on the calling JavaScript thread** (**Verified**, [Node.js `node:sqlite` Documentation](https://nodejs.org/api/sqlite.html); [`better-sqlite3` API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md)). When retention policies expire old rows or attempt to reclaim disk space naively, storage maintenance stops being a background concern and becomes a **main-thread event-loop stall** that freezes HTTP/SSE responses, IPC dispatch, timers, and liveness heartbeats (**Inference**).

- **Deleting rows does not shrink the database file by default.** Under SQLite's default `PRAGMA auto_vacuum = NONE`, freed pages move to an internal freelist for reuse without truncating the file (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)).
- **Full `VACUUM` is an unbounded stop-the-world rebuild.** `VACUUM` copies the entire database into a temporary file and overwrites the original, requiring up to **twice the original database size** in free disk space and holding a write lock across the rebuild—making it hazardous on live single-threaded agent daemons (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html); **Inference**).
- **Bounded reclamation requires coordinating three stages.** Effective online space reclamation combines (1) small indexed batch deletes (`LIMIT B`, yielded to the event loop between batches), (2) `PRAGMA auto_vacuum = INCREMENTAL` with chunked `PRAGMA incremental_vacuum(N)` calls, and (3) WAL checkpoint awareness (`PASSIVE` by default, with `journal_size_limit` or gated `TRUNCATE` checkpoints) so relocated pages actually leave the `-wal` file and shrink the main database on disk (**Verified** mechanics; **Inference** architecture).
- **`busy_timeout` is a double-edged sword on the main thread.** SQLite's busy handler sleeps synchronously in the OS thread while retrying a locked database (**Verified**, [`sqlite3_busy_timeout`](https://sqlite.org/c3ref/busy_timeout.html)). On a single-threaded Node.js daemon, a multi-second `busy_timeout` turns cross-process write contention into a multi-second event-loop freeze (**Inference**).

**Evidence labels.** **Verified** refers to behavior confirmed directly against official SQLite (`sqlite.org`), Node.js (`nodejs.org`), or `better-sqlite3` documentation. **Inference** identifies architectural consequences, workload trade-offs, and recommended engineering patterns derived from those verified primitives.

---

## 1. Why Agent Daemons Accumulate SQLite Bloat—and Why Synchronous Node.js Drivers Amplify It

### 1.1 Append-Heavy Agent Workloads and Silent File Growth

Unlike stateless request-response web backends, an autonomous AI agent daemon is a continuous state machine. Over weeks and months of unattended operation, its local SQLite databases absorb high-churn, append-dominant streams (**Inference**):

1. **Token and cost telemetry:** per-turn model usage rows, prompt/completion token counts, cache hit counters, and tool latency metrics logged every few seconds during active sessions.
2. **Conversation and message bridges:** raw inbound/outbound payloads across chat platforms, delivery state transitions, and webhook deduplication records.
3. **Tool execution and audit logs:** JSON-serialized tool inputs/outputs, shell stdout excerpts, and structured event traces—often spanning multiple overflow pages per row.
4. **Search and scheduling metadata:** FTS5 shadow tables, cron/interval execution histories, and transient scratch indexes.

Operators naturally add time-based retention jobs (for example, keeping 30 or 90 days of telemetry and pruning older rows nightly). Two surprises follow almost immediately (**Inference**):

- First, even after deleting millions of expired rows, `ls -lh` shows the `.db` file has **not shrunk by a single byte** because SQLite defaults to `auto_vacuum = NONE` (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)).
- Second, when someone adds a periodic `VACUUM` or a single-statement `DELETE FROM events WHERE created_at < ?` to reclaim that space, the daemon's HTTP health checks time out, SSE streams stall, and supervisor watchdogs restart the process.

### 1.2 Synchronous Execution on the Single-Threaded Event Loop

Both `better-sqlite3` and Node.js's built-in `node:sqlite` execute SQLite C API calls synchronously on the V8/libuv main thread. There is no implicit libuv thread-pool offload for `statement.run()`, `db.exec()`, or `db.pragma()`.

| Property | `better-sqlite3` | Node.js `node:sqlite` (`Database`) |
| --- | --- | --- |
| **Execution model** | Synchronous on calling thread (**Verified**) | Synchronous on calling thread (**Verified**) |
| **Class / entry point** | `new Database(path, options)` (**Verified**) | `new Database(path, options)` (`DatabaseSync` is a deprecated alias under `DEP0210`) (**Verified**) |
| **Default `timeout` (`busy_timeout`)** | `5000` ms (**Verified**) | `0` ms (immediate `SQLITE_BUSY` unless configured) (**Verified**) |
| **WAL default `synchronous` level** | Compiled with `SQLITE_DEFAULT_WAL_SYNCHRONOUS=1` (`NORMAL` in WAL mode) (**Verified**) | Standard SQLite default (`FULL` unless explicitly set via `PRAGMA synchronous`) (**Verified**) |
| **Event-loop impact of a 400 ms write** | Blocks the entire Node.js event loop for 400 ms (**Inference**) | Blocks the entire Node.js event loop for 400 ms (**Inference**) |

For small, indexed point lookups and single-row inserts (typically sub-millisecond in WAL mode), synchronous execution is an advantage: it avoids Promise allocation, thread-pool marshaling overhead, and out-of-order transaction interleaving (**Inference**). For **bulk retention deletes, full `VACUUM`, or blocking WAL checkpoints**, the exact same property turns storage I/O and lock waits directly into event-loop lag:

```text
  Node.js Main Thread (Single Event Loop)
  =======================================

  [HTTP /health] [SSE push] [Retention DELETE 100k rows / VACUUM (1,800 ms)] [Timers + HTTP queue...]
       |             |      |<========== EVENT LOOP FROZEN ================>|   ^
     1 ms          1 ms     |  - No socket reads/writes                     |   |
                            |  - No keepalive / watchdog heartbeats         |   +-- Tail latency spike
                            |  - No IPC / webhook ACKs                      |       >= 1,800 ms
                            |  - Single SQLite WAL writer lock held         |
```

In a multi-process agent deployment (for example, a main daemon process plus a dashboard server, scheduler worker, or CLI inspector sharing the same SQLite file), a long synchronous write simultaneously **freezes the maintenance process's own event loop** and **blocks every other process attempting to write** to the WAL (**Inference**).

---

## 2. Space Reclamation Mechanics: Full `VACUUM` vs. `auto_vacuum = FULL` vs. `auto_vacuum = INCREMENTAL`

Understanding why naive space reclamation fails requires looking at how SQLite organizes unused pages on disk.

### 2.1 The Freelist: Why `DELETE` Does Not Shrink the File

When rows are deleted from an SQLite table or index, empty pages are not returned to the operating system by default. Instead, SQLite places unused pages onto an internal **freelist**, structured as a linked list of **freelist trunk pages**, each holding an array of 4-byte big-endian page numbers pointing to **freelist leaf pages** (**Verified**, [SQLite Database File Format §1.5](https://sqlite.org/fileformat2.html)). The database header records the total freelist page count at byte offset 36 and the first freelist trunk page at offset 32 (**Verified**).

You can inspect the ratio of wasted space at any time using two O(1) metadata pragmas (**Verified**, [SQLite PRAGMA Statements](https://sqlite.org/pragma.html)):

```sql
PRAGMA page_count;      -- Total pages in the main database file
PRAGMA freelist_count;  -- Unused pages currently on the freelist
PRAGMA page_size;       -- Bytes per page (default 4096 since SQLite 3.12.0)
```

With `auto_vacuum = NONE` (the default unless compiled with `SQLITE_DEFAULT_AUTOVACUUM`), SQLite reuses freelist pages for future inserts, so steady-state workloads eventually plateau. However, after an abnormal traffic spike, a one-time backfill cleanup, or a retention window reduction (for example, tightening retention from 180 days to 30 days), the file remains permanently stuck at its historical high-water mark (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum); **Inference**).

### 2.2 Full `VACUUM`: Mechanics and Failure Modes in Live Daemons

Running `VACUUM` rebuilds the entire database file from scratch (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html)):

1. **Temp-file rebuild and 2x disk requirement:** SQLite copies all live logical content into a temporary database file, then overwrites the original database file using a rollback journal or WAL transaction. As a result, `VACUUM` can require **up to twice the size of the original database file** in free disk space (**Verified**). On constrained containers or edge hosts where an operator runs `VACUUM` *because* disk space is low, `VACUUM` often fails with `SQLITE_FULL` (**Inference**).
2. **Write lock across the entire rebuild:** `VACUUM` (unlike `VACUUM INTO`) is a write operation on the original database; if another connection holds a lock preventing writes, `VACUUM` fails, and while `VACUUM` runs it prevents concurrent writers from committing (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html)).
3. **Open transaction / unfinalized statement trap:** `VACUUM` fails if there is an open transaction on the connection invoking it, and unfinalized prepared statements typically hold a read transaction open (**Verified**).
4. **ROWID mutation:** `VACUUM` may change the `ROWID` values of rows in tables that do not declare an explicit `INTEGER PRIMARY KEY` (**Verified**).
5. **Main-thread freeze:** On a multi-hundred-megabyte or multi-gigabyte database, a synchronous `VACUUM` from `better-sqlite3` or `node:sqlite` blocks the Node.js event loop for seconds to minutes (**Inference**).

`VACUUM` does provide three capabilities that `auto_vacuum` cannot match: it **defragments** scattered table and index B-trees into contiguous runs, **repacks partially filled pages**, and **purges forensic traces** of deleted content (an alternative to `PRAGMA secure_delete = ON`) (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html)).

### 2.3 Pointer-Map (`ptrmap`) Pages: How `auto_vacuum` Relocates Pages Without Rebuilding

To truncate a file without rebuilding it, SQLite must move live pages located near the end of the file into lower-numbered freelist slots, then truncate the tail. Normal B-tree pages only store forward pointers (parent to child). Finding the parent of an arbitrary tail page would otherwise require scanning the entire database.

When `auto_vacuum` is enabled (`FULL` or `INCREMENTAL`), SQLite inserts **pointer-map (`ptrmap`) pages** at deterministic intervals to store **reverse (child-to-parent) links** (**Verified**, [SQLite Database File Format §1.8](https://sqlite.org/fileformat2.html)):

- The first `ptrmap` page is always **page 2**.
- Each `ptrmap` entry is **5 bytes** (1 byte page type + 4-byte big-endian parent page number).
- With usable page space $U$ (4,096 bytes for the default 4 KB page size with zero reserved bytes), each `ptrmap` page holds $J = \lfloor U / 5 \rfloor = \lfloor 4096 / 5 \rfloor = 819$ entries, covering pages $3$ through $J+2$ (pages 3–821). The next `ptrmap` page sits at page $J+3$ (page 822), covering pages 823–1641, and so on (shifting by one page if a `ptrmap` page would collide with the byte-lock page) (**Verified**).
- The direct storage overhead of `ptrmap` pages at 4 KB page size is therefore $1 / (819 + 1) \approx 0.122\%$—about 1.25 MB per gigabyte of database (**Inference** from verified formula).

Because `ptrmap` pages alter the physical page layout of the file, **auto-vacuum cannot simply be toggled on in place** after tables exist (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)):

- On a **brand-new database** (before any tables are created), execute `PRAGMA auto_vacuum = INCREMENTAL;` first.
- On an **existing database** currently in `NONE` mode, execute `PRAGMA auto_vacuum = INCREMENTAL;` followed immediately by a **one-time `VACUUM`** to rewrite the file with `ptrmap` pages. (Notably, SQLite *does* allow changing `auto_vacuum` via `VACUUM` while in WAL mode, whereas changing `page_size` via `VACUUM` is disallowed in WAL mode (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html); [SQLite WAL](https://sqlite.org/wal.html)).)
- Switching between `FULL` and `INCREMENTAL` can be done at any time without `VACUUM`, because both modes already maintain `ptrmap` pages. Switching *back* to `NONE` always requires `VACUUM` (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)).

### 2.4 Why `auto_vacuum = INCREMENTAL` Beats `auto_vacuum = FULL` for Agent Daemons

With `auto_vacuum = FULL`, SQLite moves freelist pages to the end of the file and truncates the database **on every transaction commit** (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)). In a Node.js daemon, this couples reclamation latency directly to foreground delete commits—a single commit that frees 2,000 pages forces synchronous page relocation right inside the request or retention commit path (**Inference**).

With `auto_vacuum = INCREMENTAL`, SQLite maintains the `ptrmap` pages on writes but **does not relocate or truncate on commit**. Instead, the application controls exactly when and how much reclamation work happens via (**Verified**, [SQLite `PRAGMA incremental_vacuum`](https://sqlite.org/pragma.html#pragma_incremental_vacuum)):

```sql
PRAGMA incremental_vacuum(N);
```

Key verified semantics of `PRAGMA incremental_vacuum(N)`:

- Moves **up to `N` pages** off the freelist and truncates the database by the same number of pages (**Verified**).
- If the freelist has fewer than `N` pages, it clears the remaining freelist (**Verified**).
- **Watch out for `N <= 0` or omitted `N`:** calling `PRAGMA incremental_vacuum;` or `PRAGMA incremental_vacuum(0);` clears the **entire freelist in one unbounded call**, defeating bounded latency (**Verified**). Always validate `N >= 1` in application code.
- If the database is not in `auto_vacuum = INCREMENTAL` mode, or if `freelist_count = 0`, the pragma is a harmless no-op (**Verified**).

| Mode / Operation | Reclaims Disk Space? | Defragments / Repacks Partial Pages? | Commit-Time Overhead | Latency Boundable Per Tick? | Extra Disk Space Needed |
| --- | --- | --- | --- | --- | --- |
| `NONE` + `DELETE` | No (freelist reuse only) | No | Lowest | N/A | Minimal |
| `NONE` + full `VACUUM` | Yes (full rebuild) | Yes | None until `VACUUM` | No (single blocking rebuild) | Up to 2x DB size |
| `auto_vacuum = FULL` | Yes (every commit) | No (can increase fragmentation) | High on delete commits | No (proportional to commit's freed pages) | WAL frames for moved pages |
| `auto_vacuum = INCREMENTAL` + `incremental_vacuum(N)` | Yes (on demand, up to `N` pages) | No (can increase fragmentation) | Low (`ptrmap` maintenance only) | **Yes** (bounded by `N` + yield between calls) | Bounded WAL frames per chunk |

---

## 3. Bounded Retention Deletion: Keeping Transactions and Event-Loop Stalls Small

Configuring `auto_vacuum = INCREMENTAL` solves only half the problem. If the retention job itself deletes 50,000 expired rows in a single SQL statement, the event loop still freezes before `incremental_vacuum(N)` ever runs.

### 3.1 Why Monolithic Deletes and Oversized Batches Stall the Daemon

A single `DELETE FROM tool_events WHERE created_at < ?` touching thousands of rows triggers a cascade of synchronous work inside one write transaction (**Inference**):

1. **Secondary index maintenance:** Every secondary index on the table (for example, `(session_id, created_at)` or `(status, created_at)`) requires random B-tree lookups and key deletions for every removed row.
2. **Overflow page traversal:** Wide JSON or text payloads span overflow page chains; freeing each row walks and frees its overflow chain.
3. **Triggers and FTS5 sync:** If the table has `AFTER DELETE` triggers keeping an FTS5 virtual table synchronized, each deleted row amplifies into multiple shadow-table writes.
4. **WAL write-lock monopoly and frame bursts:** In WAL mode, there can only be **one writer at a time** (**Verified**, [SQLite WAL §2.2](https://sqlite.org/wal.html)). A large delete transaction holds that single writer slot continuously, appends thousands of frames to `-wal` (potentially crossing the 1,000-page auto-checkpoint threshold on `COMMIT`), and blocks the Node.js event loop for the entire duration (**Verified** WAL concurrency + auto-checkpoint; **Inference** event-loop impact).

Even a "batched" delete of 5,000 rows per transaction can easily stall the event loop for 100–500 ms on NVMe—and far longer on shared cloud block storage or under concurrent read load—if rows carry large JSON blobs or FTS triggers (**Inference**).

### 3.2 Portable Bounded Batch Deletion (`rowid` Subquery Pattern)

A common mistake in SQLite retention scripts is writing:

```sql
-- NOT PORTABLE: requires compile-time flag SQLITE_ENABLE_UPDATE_DELETE_LIMIT
DELETE FROM telemetry_events
WHERE created_at < ?
LIMIT 100;
```

In SQLite, `ORDER BY` and `LIMIT` clauses on `DELETE` are **optional syntax extensions** available only when SQLite is compiled with `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` (**Verified**, [SQLite `DELETE` §3](https://sqlite.org/lang_delete.html)). Standard builds (and many prebuilt Node.js binaries) omit this flag, causing a syntax error at runtime (**Inference**).

The portable pattern that works on every SQLite build uses a bounded `rowid` subquery backed by an index on the retention timestamp column:

```sql
-- Index supporting fast prefix scans of expired rows
CREATE INDEX IF NOT EXISTS idx_telemetry_created_at
  ON telemetry_events (created_at);

-- Portable bounded batch delete
DELETE FROM telemetry_events
WHERE rowid IN (
  SELECT rowid
  FROM telemetry_events
  WHERE created_at < ?
  LIMIT ?
);
```

For `WITHOUT ROWID` tables, substitute the declared primary key column (for single-column primary keys) or use a CTE/row-value match on composite primary keys.

**Choosing batch size `B`:** For single-threaded Node.js daemons serving interactive HTTP/SSE/IPC traffic, start with **`B = 50` to `200`** for narrow telemetry rows and **`B = 10` to `50`** for wide JSON/transcript rows or FTS-indexed tables (**Inference**). Measure actual per-batch wall-clock duration with `performance.now()` and tune `B` so each synchronous call stays well under your event-loop stall budget (for example, `< 10–15 ms` p99).

### 3.3 Yielding Between Batches and Enforcing a Per-Run Time Budget

Running a `while (changes > 0)` loop synchronously in JavaScript defeats batching completely: even if each 50-row delete takes only 3 ms, running 400 batches back-to-back without yielding still blocks the event loop for 1,200 ms (**Inference**).

Between every batch, yield back to the Node.js event loop:

- **`setImmediate` yield** lets pending I/O callbacks, incoming HTTP requests, timers, and IPC messages execute between batches while still draining a backlog quickly during low traffic.
- **Short timer pacing** (`setTimeout(resolve, pauseMs)`, e.g. `10–50 ms`) deliberately spaces out disk writes and gives external processes sharing the SQLite file generous windows to acquire the single WAL writer lock without hitting `SQLITE_BUSY` (**Inference**).
- **Per-run wall-clock budget** (for example, stop after 2,000 ms of cumulative work or `maxBatches` per scheduled maintenance tick) ensures that a sudden retention backlog drains smoothly across multiple ticks rather than running continuously for an hour during peak agent activity (**Inference**).

---

## 4. WAL Mode Coordination: Where Reclaimed Space Actually Goes

A subtle trap trips up teams who enable `auto_vacuum = INCREMENTAL`, run `PRAGMA incremental_vacuum(64)`, and immediately check the `.db` file size on disk: **nothing appears to shrink—and the `-wal` file actually grows.**

### 4.1 Why `incremental_vacuum(N)` Writes to the WAL First

In WAL mode, **all database modifications are appended as frames to the `-wal` file** rather than written directly to the main `.db` file (**Verified**, [SQLite File Format §4.1](https://sqlite.org/fileformat2.html)). Each WAL frame consists of a 24-byte header plus one page of data. For commit frames, bytes 4–7 of the frame header record the new **size of the database file in pages after the commit** (**Verified**).

When `PRAGMA incremental_vacuum(N)` runs in WAL mode:

1. SQLite relocates up to `N` active pages from the tail of the database into lower-numbered freelist slots, updating their parent pages, `ptrmap` pages, freelist trunk pages, and page 1 header.
2. Every modified page is appended as a frame to the `-wal` file, ending with a commit frame whose `db_size` field is smaller by up to `N` pages (**Verified** WAL commit format; **Inference** interaction with `incremental_vacuum`).
3. At this moment, the **main `.db` file has not been truncated yet**, and the **`-wal` file is temporarily larger** by the number of frames written during the relocation (**Inference**).
4. Only when a **checkpoint** transfers all frames up to and including that commit frame from `-wal` back into the main `.db` file does SQLite apply the smaller committed page count and shrink the main `.db` file (**Verified** WAL checkpointing transfers committed WAL state to the main DB; **Inference** timing of physical truncation).
5. Even after a complete `PASSIVE` or `RESTART` checkpoint shrinks the main `.db` file, **SQLite does not truncate the `-wal` file by default**—it resets and overwrites `-wal` from the beginning because overwriting an existing file is typically faster than growing it (**Verified**, [SQLite WAL §6](https://sqlite.org/wal.html); [File Format §4.4](https://sqlite.org/fileformat2.html)). To reclaim the `-wal` file's disk space too, you must either set `PRAGMA journal_size_limit` or run `PRAGMA wal_checkpoint(TRUNCATE)` (**Verified**, [SQLite `PRAGMA journal_size_limit`](https://sqlite.org/pragma.html#pragma_journal_size_limit); [SQLite `PRAGMA wal_checkpoint`](https://sqlite.org/pragma.html#pragma_wal_checkpoint)).

### 4.2 WAL Checkpoint Modes and Their Blocking Behavior

Choosing the wrong checkpoint mode on a single-threaded Node.js daemon can reintroduce the exact event-loop stalls you eliminated from `DELETE` and `VACUUM`. SQLite exposes five checkpoint modes via `PRAGMA wal_checkpoint(MODE)` (wrapping `sqlite3_wal_checkpoint_v2`) (**Verified**, [SQLite `PRAGMA wal_checkpoint`](https://sqlite.org/pragma.html#pragma_wal_checkpoint); [`sqlite3_wal_checkpoint_v2`](https://sqlite.org/c3ref/wal_checkpoint_v2.html)):

| Mode | Invokes `busy_handler` (Blocks)? | Blocks New Writers? | Truncates `-wal` to 0 Bytes? | Safe on Main Node.js Thread? |
| --- | --- | --- | --- | --- |
| `PASSIVE` | **Never** (**Verified**) | No (**Verified**) | No (unless `journal_size_limit` applies on reset) (**Verified**) | **Yes**—bounded by current WAL frames; never waits on readers/writers (**Inference**) |
| `FULL` | Yes, waits for writers & older readers (**Verified**) | Yes, while pending/running (**Verified**) | No (**Verified**) | Caution—can block up to `busy_timeout` (**Inference**) |
| `RESTART` | Yes, plus waits for all readers to leave WAL (**Verified**) | Yes, while pending/running (**Verified**) | No (**Verified**) | Caution—only with bounded timeout or off-thread (**Inference**) |
| `TRUNCATE` | Yes (same as `RESTART`) (**Verified**) | Yes, while pending/running (**Verified**) | **Yes**, on successful completion (**Verified**) | Only during idle/gated windows with short timeout, or in a worker thread (**Inference**) |
| `NOOP` | Never (checkpoints 0 frames; reports counts only) (**Verified**) | No (**Verified**) | No (**Verified**) | **Yes**—ideal for telemetry/monitoring (**Inference**) |

Every `PRAGMA wal_checkpoint(MODE)` returns a single row with three integers: `(busy, log, checkpointed)` (**Verified**, [SQLite `PRAGMA wal_checkpoint`](https://sqlite.org/pragma.html#pragma_wal_checkpoint)):

- `busy`: `0` if the checkpoint completed without being blocked (`SQLITE_OK`), or `1` if blocked (`SQLITE_BUSY`).
- `log`: total frames currently in the WAL (or `-1` if not in WAL mode; `0` after a successful `TRUNCATE`).
- `checkpointed`: total frames in the WAL that have been checkpointed back into the main database (or `-1` if not in WAL mode; `0` after a successful `TRUNCATE`).

### 4.3 Checkpoint Starvation and Long-Lived Readers

A checkpoint can only advance up to the oldest active reader's snapshot (`mxFrame` / end mark); overwriting pages in the main database beyond an active reader's end mark would destroy the snapshot that reader is still reading (**Verified**, [SQLite WAL §2.2 & §6](https://sqlite.org/wal.html); [File Format §4.3](https://sqlite.org/fileformat2.html)).

In AI agent daemons, **checkpoint starvation** commonly happens in three ways (**Inference**):

1. **Unclosed iterators:** Using `statement.iterate()` in `node:sqlite` or `better-sqlite3` and abandoning the generator early (or `await`-ing network I/O inside a `for (const row of stmt.iterate())` loop), leaving a read transaction open for seconds or minutes.
2. **Streaming export / dashboard queries:** Another process (such as a web dashboard or analytics script) holding a read transaction open across slow HTTP chunked responses.
3. **High-rate continuous writes + overlapping readers:** Rapid retention deletes and `incremental_vacuum` chunks appending frames continuously while overlapping readers prevent any `PASSIVE` checkpoint from reaching the end of the WAL.

Because automatic checkpoints (`PRAGMA wal_autocheckpoint`, default **1,000 pages** $\approx 4\text{ MB}$ at 4 KB/page) are always `PASSIVE` (**Verified**, [SQLite `PRAGMA wal_autocheckpoint`](https://sqlite.org/pragma.html#pragma_wal_autocheckpoint)), starvation causes `-wal` to grow without bound—degrading read latency as the `wal-index` grows and consuming gigabytes of disk (**Verified**, [SQLite WAL §6](https://sqlite.org/wal.html)).

### 4.4 The Three-Stage Bounded Reclamation Loop

To prevent `DELETE` and `incremental_vacuum(N)` from ballooning the WAL while keeping every main-thread tick short, coordinate all three stages in a paced loop (**Inference**):

```text
  Scheduled Maintenance Tick (e.g. every 5–15 min, bounded wall-clock budget)
  ===========================================================================

     +---------------------------------------------------------------+
     | Stage 1: Bounded Retention Deletes                            |
     |   DELETE ... WHERE rowid IN (SELECT rowid ... LIMIT B)        |
     |   -> Yield to event loop (setImmediate / timer) between steps |
     +-------------------------------+-------------------------------+
                                     |
                                     v  (check WAL size & budget)
     +---------------------------------------------------------------+
     | Stage 2: Bounded Incremental Vacuum                           |
     |   Read PRAGMA freelist_count                                  |
     |   If freelist_count > threshold:                              |
     |     PRAGMA incremental_vacuum(N)   (e.g. N = 64–256 pages)    |
     |   -> Yield to event loop between chunks                       |
     +-------------------------------+-------------------------------+
                                     |
                                     v  (after M chunks or WAL > cap)
     +---------------------------------------------------------------+
     | Stage 3: WAL Checkpoint Coordination                          |
     |   1) Run PRAGMA wal_checkpoint(PASSIVE)                       |
     |   2) Inspect (busy, log, checkpointed):                       |
     |      - If checkpointed < log (reader pinning WAL):            |
     |        STOP vacuuming this tick! Avoid further WAL growth.    |
     |      - If WAL file exceeds high-water cap & daemon is idle:   |
     |        Run PRAGMA wal_checkpoint(TRUNCATE) with short timeout |
     +---------------------------------------------------------------+
```

Notice the critical backpressure rule in Stage 3: **if `PASSIVE` checkpointing cannot drain the WAL (`checkpointed < log`), stop calling `incremental_vacuum(N)` for this tick** (**Inference**). Continuing to relocate pages while a reader pins the WAL only appends more frames to `-wal` without reclaiming a single byte from the main `.db` file.

Additionally, setting `PRAGMA journal_size_limit` (for example, `PRAGMA journal_size_limit = 67108864;` for 64 MB) instructs SQLite to automatically truncate the WAL file down to that ceiling whenever a checkpoint resets the WAL—bounding steady-state WAL disk footprint without needing frequent aggressive `TRUNCATE` checkpoints (**Verified**, [SQLite `PRAGMA journal_size_limit`](https://sqlite.org/pragma.html#pragma_journal_size_limit); **Inference**).

---

## 5. Production Implementation Patterns, Measurement, and Safe Migration

### 5.1 Bounded Maintenance Runner Pattern (Node.js / TypeScript)

The following pattern works with both `node:sqlite` (`Database`) and `better-sqlite3` (adapting the `pragma` helper). It enforces a batch size `B`, a vacuum page chunk `N`, event-loop yielding between synchronous steps, a total wall-clock budget per tick, and WAL backpressure before continuing vacuum chunks (**Inference**).

```typescript
import { Database } from 'node:sqlite';
import { performance } from 'node:perf_hooks';

export interface MaintenanceOptions {
  retentionCutoffMs: number;
  deleteBatchSize?: number;      // Rows per DELETE transaction (e.g., 50-100)
  vacuumPagesPerChunk?: number;  // Pages per incremental_vacuum(N) (e.g., 64-256)
  minFreelistPages?: number;     // Hysteresis floor to avoid churn (e.g., 256)
  maxWallTimeMs?: number;        // Hard time budget for this tick (e.g., 1500)
  pauseMs?: number;              // Yield interval between steps (0 = setImmediate)
  walBackpressureFrames?: number;// Pause vacuum if uncheckpointed WAL exceeds this
}

export interface MaintenanceResult {
  deletedRows: number;
  reclaimedPages: number;
  freelistRemaining: number;
  walLogFrames: number;
  walCheckpointedFrames: number;
  stoppedReason: 'complete' | 'budget_exhausted' | 'wal_backpressure' | 'busy';
}

function yieldEventLoop(pauseMs: number): Promise<void> {
  if (pauseMs <= 0) {
    return new Promise((resolve) => setImmediate(resolve));
  }
  return new Promise((resolve) => setTimeout(resolve, pauseMs));
}

function isBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { errcode?: number; code?: string }).code;
  return code === 'ERR_SQLITE_ERROR' && String(err).includes('locked')
    || code === 'SQLITE_BUSY';
}

export async function runBoundedMaintenance(
  db: Database,
  opts: MaintenanceOptions,
): Promise<MaintenanceResult> {
  const deleteBatchSize = Math.max(1, opts.deleteBatchSize ?? 100);
  const vacuumPages = Math.max(1, opts.vacuumPagesPerChunk ?? 128);
  const minFreelist = Math.max(0, opts.minFreelistPages ?? 256);
  const maxWallTimeMs = opts.maxWallTimeMs ?? 1500;
  const pauseMs = opts.pauseMs ?? 10;
  const walCap = opts.walBackpressureFrames ?? 2000;

  const deadline = performance.now() + maxWallTimeMs;

  const deleteStmt = db.prepare(`
    DELETE FROM telemetry_events
    WHERE rowid IN (
      SELECT rowid
      FROM telemetry_events
      WHERE created_at < ?
      LIMIT ?
    )
  `);
  const getFreelist = db.prepare('PRAGMA freelist_count');
  const getAutoVacuum = db.prepare('PRAGMA auto_vacuum');
  const passiveCkpt = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');

  let deletedRows = 0;
  let reclaimedPages = 0;
  let walLogFrames = 0;
  let walCheckpointedFrames = 0;
  let stoppedReason: MaintenanceResult['stoppedReason'] = 'complete';

  // Stage 1: Bounded batched deletes
  while (performance.now() < deadline) {
    try {
      const info = deleteStmt.run(opts.retentionCutoffMs, deleteBatchSize);
      const changes = Number(info.changes ?? 0);
      deletedRows += changes;
      if (changes < deleteBatchSize) break;
    } catch (err) {
      if (isBusyError(err)) {
        stoppedReason = 'busy';
        break;
      }
      throw err;
    }
    await yieldEventLoop(pauseMs);
  }

  if (stoppedReason === 'complete' && performance.now() >= deadline) {
    stoppedReason = 'budget_exhausted';
  }

  // Stage 2 & 3: Chunked incremental_vacuum + PASSIVE WAL checkpoint
  const avRow = getAutoVacuum.get() as { auto_vacuum?: number } | undefined;
  const isIncremental = avRow?.auto_vacuum === 2;

  if (stoppedReason === 'complete' && isIncremental) {
    let chunksSinceCkpt = 0;
    while (performance.now() < deadline) {
      const flRow = getFreelist.get() as { freelist_count?: number } | undefined;
      const before = flRow?.freelist_count ?? 0;
      if (before <= minFreelist) break;

      const pagesToFree = Math.min(vacuumPages, before - minFreelist);
      if (pagesToFree < 1) break;

      try {
        // N is validated as a positive integer; never pass 0 or omit N
        db.exec(`PRAGMA incremental_vacuum(${Math.trunc(pagesToFree)})`);
      } catch (err) {
        if (isBusyError(err)) {
          stoppedReason = 'busy';
          break;
        }
        throw err;
      }

      const afterRow = getFreelist.get() as { freelist_count?: number } | undefined;
      const after = afterRow?.freelist_count ?? 0;
      reclaimedPages += Math.max(0, before - after);
      chunksSinceCkpt += 1;

      // Checkpoint periodically to flush relocated pages and detect reader pinning
      if (chunksSinceCkpt >= 4 || after <= minFreelist) {
        chunksSinceCkpt = 0;
        const ckpt = passiveCkpt.get() as
          | { busy?: number; log?: number; checkpointed?: number }
          | undefined;
        walLogFrames = ckpt?.log ?? 0;
        walCheckpointedFrames = ckpt?.checkpointed ?? 0;

        if (walLogFrames > walCap && walCheckpointedFrames < walLogFrames) {
          stoppedReason = 'wal_backpressure';
          break;
        }
      }

      await yieldEventLoop(pauseMs);
    }

    if (stoppedReason === 'complete' && performance.now() >= deadline) {
      stoppedReason = 'budget_exhausted';
    }
  }

  // Final non-blocking PASSIVE checkpoint to publish remaining frames
  const finalCkpt = passiveCkpt.get() as
    | { busy?: number; log?: number; checkpointed?: number }
    | undefined;
  walLogFrames = finalCkpt?.log ?? 0;
  walCheckpointedFrames = finalCkpt?.checkpointed ?? 0;

  const finalFl = getFreelist.get() as { freelist_count?: number } | undefined;

  return {
    deletedRows,
    reclaimedPages,
    freelistRemaining: finalFl?.freelist_count ?? 0,
    walLogFrames,
    walCheckpointedFrames,
    stoppedReason,
  };
}
```

Two practical details stand out in this implementation (**Inference**):

- **Hysteresis (`minFreelistPages`):** Leaving a small buffer of freelist pages (for example, 256 pages = 1 MB at 4 KB/page) avoids pathological thrashing where maintenance truncates pages only for the next minute's telemetry inserts to immediately re-grow the file via filesystem allocation.
- **Graceful `SQLITE_BUSY` bail-out:** Background retention is low-priority work. If a foreground agent writer holds the WAL lock, bailing out early and resuming on the next tick is far healthier than blocking the main thread waiting for the lock.

### 5.2 The `busy_timeout` Trap on Synchronous Main Threads

SQLite's `sqlite3_busy_timeout(db, ms)` (and `PRAGMA busy_timeout = ms`) installs a busy handler that **sleeps synchronously** in progressively longer intervals until at least `ms` milliseconds of sleeping have accumulated, then returns `SQLITE_BUSY` (**Verified**, [`sqlite3_busy_timeout`](https://sqlite.org/c3ref/busy_timeout.html)).

In `better-sqlite3`, `options.timeout` defaults to **`5000` ms** (**Verified**, [`better-sqlite3` API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md)); in `node:sqlite`, `options.timeout` defaults to **`0` ms** (**Verified**, [Node.js `node:sqlite`](https://nodejs.org/api/sqlite.html)).

When a single-threaded Node.js daemon sets `busy_timeout = 5000` on its main connection and another process holds the WAL write lock for 2 seconds, **the Node.js event loop sleeps synchronously for 2 full seconds**—freezing every concurrent HTTP request and timer even though the daemon itself is doing zero useful work (**Inference**).

Three ways to resolve this tension (**Inference**):

1. **Use a short `busy_timeout` on background maintenance connections** (for example, `50–100 ms`), and treat `SQLITE_BUSY` as a signal to yield and retry on the next scheduled tick.
2. **Keep foreground write transactions tiny** (single-digit milliseconds) so cross-process `busy_timeout` waits rarely exceed a few milliseconds.
3. **Offload heavy maintenance to a `worker_threads` worker:** Because `worker_threads` runs its own V8 isolate and event loop on a separate OS thread, running `runBoundedMaintenance` or an occasional `PRAGMA wal_checkpoint(TRUNCATE)` inside a dedicated maintenance worker completely decouples synchronous SQLite I/O and `busy_timeout` sleeps from the main daemon's HTTP/IPC event loop—while still keeping batches small so the worker does not starve the main thread's WAL writer lock!

### 5.3 Measuring Event-Loop Lag with `monitorEventLoopDelay`

Never guess whether your batch size `B` and vacuum chunk `N` are small enough—measure event-loop delay directly using Node.js's built-in `node:perf_hooks` histogram (**Verified**, [Node.js `perf_hooks.monitorEventLoopDelay`](https://nodejs.org/api/perf_hooks.html)):

```typescript
import { monitorEventLoopDelay } from 'node:perf_hooks';

// Reports delays in nanoseconds; default resolution is 10 ms.
// Node.js v26.5.0+ also supports { samplePerIteration: true } using uv_prepare/uv_check hooks.
const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();

const result = await runBoundedMaintenance(db, {
  retentionCutoffMs: Date.now() - 30 * 86_400_000,
  deleteBatchSize: 100,
  vacuumPagesPerChunk: 128,
  pauseMs: 10,
});

eld.disable();

console.log({
  ...result,
  eldMeanMs: +(eld.mean / 1e6).toFixed(2),
  eldP99Ms: +(eld.percentile(99) / 1e6).toFixed(2),
  eldMaxMs: +(eld.max / 1e6).toFixed(2),
});
eld.reset();
```

Note that `monitorEventLoopDelay` returns values in **nanoseconds** (divide by `1e6` for milliseconds), and interval-based sampling (`resolution`) vs. per-iteration sampling (`samplePerIteration: true`, added in Node.js v26.5.0) measure slightly different quantities and should not be compared directly (**Verified**, [Node.js `perf_hooks`](https://nodejs.org/api/perf_hooks.html)). Track `eldP99Ms` and `eldMaxMs` during retention runs against your daemon's SLO (for example, `eldMaxMs < 50 ms`).

### 5.4 Safe One-Time Migration from `auto_vacuum = NONE` to `INCREMENTAL`

New databases should set `PRAGMA auto_vacuum = INCREMENTAL;` **before creating any tables** (alongside `PRAGMA journal_mode = WAL;`). For existing production databases already stuck in `auto_vacuum = NONE`, enabling incremental vacuum requires a one-time `VACUUM` (**Verified**, [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)).

Follow a disciplined migration procedure (**Inference**):

1. **Check current mode and disk headroom:** Query `PRAGMA auto_vacuum;` (returns `0` for `NONE`, `1` for `FULL`, `2` for `INCREMENTAL`). Verify free space on both the database filesystem and SQLite's temp directory (`SQLITE_TMPDIR` / `/tmp`) is **at least 2.2x the current `.db` + `-wal` size** (accounting for SQLite's up-to-2x `VACUUM` requirement plus safety margin) (**Verified** 2x requirement; **Inference** margin).
2. **Quiesce concurrent writers and finalize statements:** Stop or pause the daemon (or run the migration in an offline startup hook before opening HTTP listeners and worker connections). Because `VACUUM` fails on open transactions, unfinalized statements, or competing write locks, running it during a clean startup/maintenance window avoids partial failures (**Verified** failure conditions; **Inference** procedure).
3. **Execute the mode switch:**
   ```sql
   PRAGMA auto_vacuum = INCREMENTAL;
   VACUUM;
   PRAGMA wal_checkpoint(TRUNCATE);
   ```
4. **Verify:** Confirm `PRAGMA auto_vacuum;` returns `2` and `PRAGMA integrity_check;` returns `ok`.
5. **Alternative for large databases with tight downtime budgets:** Run `VACUUM INTO '/path/to/new.db'` (which does not hold an exclusive write lock on the live database, though it requires a consistent read snapshot and only copies data up to that snapshot—so you must quiesce writes before atomic rename swap) after preparing the target or re-creating with `auto_vacuum = INCREMENTAL` (**Verified** `VACUUM INTO` behavior; **Inference** operational trade-off).

### 5.5 When `incremental_vacuum` Is *Not* Enough

Incremental vacuum is the right tool for steady-state space reclamation in live daemons, but it is **not** a complete replacement for occasional offline `VACUUM` (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html); [SQLite `PRAGMA auto_vacuum`](https://sqlite.org/pragma.html#pragma_auto_vacuum)):

- **Internal B-tree fragmentation and sparse pages:** `incremental_vacuum` only removes completely free pages from the freelist; it does **not** merge or repack partially filled B-tree leaf pages, and relocating pages can actually increase physical fragmentation (**Verified**). If random deletes leave thousands of leaf pages 20% full, `freelist_count` stays low while the database remains bloated until a full `VACUUM` repacks them (**Inference**).
- **Changing `page_size`:** Changing `page_size` requires a full `VACUUM` while **not in WAL mode** (you must switch temporarily to `PRAGMA journal_mode = DELETE`, set `PRAGMA page_size`, run `VACUUM`, and switch back to `WAL`) (**Verified**, [SQLite `PRAGMA page_size`](https://sqlite.org/pragma.html#pragma_page_size); [SQLite WAL §1](https://sqlite.org/wal.html)).
- **Forensic data erasure:** Deleting rows leaves stale bytes on freelist/unallocated pages unless `PRAGMA secure_delete = ON` is enabled or a full `VACUUM` rebuilds the file (**Verified**, [SQLite `VACUUM`](https://sqlite.org/lang_vacuum.html)).

For most long-running agent daemons, the pragmatic hybrid policy is: **continuous bounded `DELETE` + `incremental_vacuum(N)` + `PASSIVE` checkpointing online**, paired with a rare, scheduled offline `VACUUM` (e.g., quarterly or when `page_count` diverges sharply from live logical payload size) (**Inference**).

---

## 6. Engineering Verification Checklist

- [ ] **Initialize new databases with `auto_vacuum = INCREMENTAL` before creating tables:** Execute `PRAGMA auto_vacuum = INCREMENTAL;` and `PRAGMA journal_mode = WAL;` at DB bootstrap; verify `PRAGMA auto_vacuum;` returns `2`.
- [ ] **Bound `journal_size_limit`:** Configure a sane ceiling (e.g., `PRAGMA journal_size_limit = 67108864;`) so WAL resets automatically cap `-wal` file size on disk.
- [ ] **Use portable indexed batch deletes:** Avoid `DELETE ... LIMIT` (non-portable unless `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` is compiled in); use `DELETE FROM t WHERE rowid IN (SELECT rowid FROM t WHERE ts < ? LIMIT ?)` backed by an index on `ts`.
- [ ] **Always pass a positive `N >= 1` to `PRAGMA incremental_vacuum(N)`:** Never pass `0`, negative values, or omit `N` on the main thread, as SQLite interprets those as clearing the entire freelist at once.
- [ ] **Yield between every batch and enforce a wall-clock budget:** Insert `setImmediate` or a short timer pause between batches and cap total work per maintenance tick so foreground traffic and concurrent writers interleave.
- [ ] **Coordinate with WAL checkpoints and respect backpressure:** Run `PRAGMA wal_checkpoint(PASSIVE)` during/after vacuum chunks; if `checkpointed < log`, halt further vacuum chunks for that tick and investigate long-lived readers or unclosed `statement.iterate()` generators.
- [ ] **Keep `busy_timeout` bounded on the main thread:** Remember that `better-sqlite3` defaults to `5000` ms while `node:sqlite` defaults to `0` ms; avoid multi-second synchronous busy waits on the main event loop, or move maintenance/checkpointing to a `worker_threads` worker.
- [ ] **Verify event-loop lag under realistic load:** Instrument retention + vacuum runs with `perf_hooks.monitorEventLoopDelay` and confirm `eldP99Ms` and `eldMaxMs` stay within your daemon's latency budget while concurrent HTTP/IPC traffic is active.
- [ ] **Plan disk headroom before migrating legacy `NONE` databases:** Confirm $\ge 2\times$ database size free space and quiesce active writers/statements before running the one-time `PRAGMA auto_vacuum = INCREMENTAL; VACUUM;` migration.

---

## References

1. SQLite Documentation — **VACUUM**: https://sqlite.org/lang_vacuum.html
2. SQLite Documentation — **PRAGMA Statements** (`auto_vacuum`, `incremental_vacuum`, `wal_checkpoint`, `wal_autocheckpoint`, `busy_timeout`, `freelist_count`, `journal_size_limit`, `page_size`, `synchronous`): https://sqlite.org/pragma.html
3. SQLite Documentation — **Write-Ahead Logging (WAL)**: https://sqlite.org/wal.html
4. SQLite Documentation — **Database File Format** (§1.5 Freelist, §1.8 Pointer Map Pages, §4.1–4.5 WAL Format and Checkpointing): https://sqlite.org/fileformat2.html
5. SQLite Documentation — **DELETE Statement** (§3 Optional `LIMIT` and `ORDER BY` clauses / `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`): https://sqlite.org/lang_delete.html
6. SQLite C/C++ Interface — **`sqlite3_busy_timeout`**: https://sqlite.org/c3ref/busy_timeout.html
7. SQLite C/C++ Interface — **`sqlite3_wal_checkpoint_v2`**: https://sqlite.org/c3ref/wal_checkpoint_v2.html
8. Node.js Documentation — **`node:sqlite` (`Database` / `DatabaseSync`)**: https://nodejs.org/api/sqlite.html
9. Node.js Documentation — **`node:perf_hooks` (`monitorEventLoopDelay`)**: https://nodejs.org/api/perf_hooks.html
10. `better-sqlite3` Documentation — **API Reference**: https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md
11. `better-sqlite3` Documentation — **Performance & WAL Checkpoint Starvation**: https://github.com/WiseLibs/better-sqlite3/blob/master/docs/performance.md
