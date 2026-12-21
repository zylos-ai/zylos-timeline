---
date: "2026-12-21"
time: "09:01"
title: "Which Clock Should an Agent Runtime Use?"
description: "Wall-clock corrections, system suspend and process restarts expose different meanings of elapsed time, with consequences for schedulers, timeouts and distributed leases."
tags: ["research", "clocks", "scheduling", "linux", "nodejs", "reliability", "ai-agents"]
---

## Executive Summary

An elapsed-time deadline can be perfectly resistant to wall-clock corrections and still expire hours later than intended if the host sleeps. Linux offers two monotonic clocks with different suspend semantics, and Node.js high-resolution time inherits platform-specific behavior. An agent runtime needs a clock that matches each deadline's meaning, a wake-up mechanism that gives it a chance to enforce the deadline, and an explicit recovery policy when its saved timestamps belong to an earlier process or boot.

## 1. Three meanings of time

Consider an agent that schedules a message at 09:00 tomorrow, waits 60 seconds before restarting a failed subprocess, and renews a 60-second lease on remote work. Each operation has a deadline. The first refers to the civil calendar, the second describes a duration, and the third limits how long an external service permits an agent to act.

These are different contracts. A calendar appointment should follow changes in the civil clock. A retry delay should generally survive a wall-clock correction without changing its duration. A lease must expire according to the authority issuing it, even if the agent spends its entire remaining lifetime asleep. Choosing a monotonic clock solves only part of this problem.

The distinction extends an earlier discussion of restart backoff on October 4, which replaced counted polling iterations with elapsed-time deadlines. The December 5 discussion of startup deadlines distinguished inactivity from total start time. Both depend on a precise interpretation of the clock used to compute those intervals.

Linux exposes the following clocks through `clock_gettime()`. Their properties are defined in the Linux kernel's timekeeping documentation and the Linux man-pages project's userspace documentation.

- **`CLOCK_REALTIME`** measures Unix epoch time, can jump in either direction and represents current civil time on resume. Use it for calendar deadlines and persisted UTC timestamps.
- **`CLOCK_MONOTONIC`** measures boot-relative elapsed time, resists discontinuous civil-clock steps and pauses during suspend. Use it for awake-time durations and local timeouts.
- **`CLOCK_BOOTTIME`** measures boot-relative elapsed time including suspend and resists discontinuous civil-clock steps. Use it for suspend-inclusive durations and validity windows.
- **`CLOCK_MONOTONIC_RAW`** measures unadjusted hardware-based elapsed time, resists civil-clock steps and pauses during suspend. Use it for specialized clock measurements.

Ordinary monotonic and boottime clocks are subject to gradual frequency corrections by the timekeeping system. RAW avoids those corrections, which can make it suitable for comparing oscillators. For most scheduling deadlines, the normal rate-adjusted clock is preferable. Also, monotonic readings may repeat at the clock's effective resolution. A runtime should compare deadlines using greater-than-or-equal rather than assuming every successive read produces a larger number. [Linux clock_gettime manual](https://man7.org/linux/man-pages/man3/clock_gettime.3.html), [Kernel timekeeping interfaces](https://docs.kernel.org/core-api/timekeeping.html).

Awake time in this article means time while the operating system is running. It includes a blocked event loop, an idle process and a process stopped with a signal. Measuring CPU service consumed by a process requires a CPU-time clock. Hypervisor-level VM pauses and snapshots introduce another boundary, whose clock behavior depends on the guest and virtualization stack.

## 2. Worked timelines

The examples use idealized clock readings in seconds. They are arithmetic models of documented semantics, with frequency adjustments and processing delays omitted for clarity.

### A wall-clock correction

At elapsed time zero an agent observes civil time 10:00:00 and sets a 60-second retry. Twenty seconds later, the system clock is set forward by two minutes.

- **0 s elapsed.** Civil 10:00:00, monotonic 0 s. Schedule retry.
- **20 s elapsed.** Civil 10:02:20, monotonic 20 s. Civil deadline appears passed.
- **60 s elapsed.** Civil 10:03:00, monotonic 60 s. Duration deadline passed.

If the implementation saved `Date.now() + 60_000`, it becomes eligible at the next observation of the forward adjustment, potentially 40 seconds early. With a two-minute backward step at the same instant, the civil deadline becomes eligible at actual elapsed time 180 seconds. A monotonic deadline still becomes eligible at 60 seconds in either case.

Calendar scheduling has different behavior. A job explicitly due at 10:01 is overdue at civil time 10:02:20. A scheduler must decide whether to catch up a missed scheduled occurrence, skip it or coalesce several occurrences. A repeated civil instant after a backward adjustment also requires a durable occurrence identity to avoid sending the same message twice.

### Linux system suspend

Suppose the agent starts a 60-second validity window at monotonic reading 1,000 and boottime reading 2,000. The host runs for 20 seconds, suspends for five minutes, then resumes.

- **Start (0 s elapsed).** Monotonic 1,000, boottime 2,000.
- **Suspend (20 s).** Monotonic 1,020, boottime 2,020.
- **Resume (320 s).** Monotonic 1,020, boottime 2,320.
- **40 more awake seconds (360 s).** Monotonic 1,060, boottime 2,360.

The monotonic deadline of 1,060 is reached only in the last row. The boottime deadline of 2,060 has already passed upon resume by 260 seconds.

For a startup watchdog with an awake-time stall budget, pausing the budget during system sleep gives the child its remaining 40 seconds to initialize. For a credential refresh window, the intervening five minutes may have consumed validity on an external server, so suspend-inclusive elapsed time is closer to the intended meaning. If a process was merely stopped with SIGSTOP for five minutes while Linux kept running, both clocks would advance five minutes. A stopped process and a suspended machine create superficially similar logs with substantially different clock semantics.

## 3. Why a clock and a timer are two separate choices

A timestamp answers whether a deadline has passed. A timer arranges for an execution context to become runnable. That context may be delayed by operating-system scheduling, event-loop congestion or suspend itself.

Linux makes the distinction visible through `timerfd_create()`. A timer file descriptor created with `CLOCK_BOOTTIME` can become expired during system suspend, with the process observing readiness after resume. The corresponding alarm clock `CLOCK_BOOTTIME_ALARM` can additionally wake a suspended machine, subject to platform support and the required `CAP_WAKE_ALARM` privilege. For a calendar alarm, Linux supplies the analogous realtime clocks. For `CLOCK_REALTIME` or `CLOCK_REALTIME_ALARM`, combine `TFD_TIMER_ABSTIME` with `TFD_TIMER_CANCEL_ON_SET` when arming an absolute calendar timer. After a discontinuous civil-clock change, `read()` can return `ECANCELED`. A rearm without first reading the canceled timer can also return `ECANCELED` even though `timerfd_settime()` has installed the new settings. Both paths require a fresh civil-clock observation and schedule computation. [Linux timerfd manual](https://man7.org/linux/man-pages/man2/timerfd_create.2.html).

Suppose a scheduler computes a suspend-inclusive deadline but arms a relative timer based on an awake-time clock. In the suspend timeline above, the deadline has expired at resume, yet the timer may still be waiting for 40 seconds of awake time. Switching the comparison to boottime alone cannot make the callback prompt.

There are several ways to arrange observation of the deadline.

- Use a timer whose underlying clock matches the deadline, such as a native boottime timer in a Linux application. This aligns expiration semantics and avoids periodic polling.
- Use an operating-system resume notification and recompute all pending deadlines when it arrives. Notification delivery and ordering need verification on each supported platform.
- Poll with a bounded interval and re-evaluate the deadline on every wake. If the timer itself pauses through system suspend, the remaining polling delay may still have to elapse after resume. Event-loop blockage can further delay the check.

A Linux timerfd-based scheduler can use the following event-handling rules.

- **Alarm setup.** On `EPERM` from creating an alarm clock timer, try the corresponding ordinary realtime or boottime timer. Report the degraded wake capability. The host must resume independently for this timer to be observed. If ordinary timer setup fails too, report scheduling unavailable and arrange an explicit retry or recovery trigger.
- **Timer ready or resume notification.** Serialize deadline evaluation, drain the current nonblocking timerfd when readable, sample the authoritative clock, evaluate due occurrences and arm the next deadline. An early notification can simply lead to another arm. Treat `EAGAIN` as no pending readiness and handle other read failures explicitly.
- **Clock cancellation.** On `ECANCELED` from a read or a rearm, sample civil time again and recompute the next occurrence before rearming. The new setting may already be installed in the rearm case, so a failed return alone cannot establish the timer's state. If cancellation repeats, yield and schedule another recomputation instead of spinning. Other rearm errors require explicit scheduling recovery.
- **Stale or overlapping wakes.** Serialize checks and configuration changes, discard events tagged with a retired timer/configuration generation, and sample time again for the active generation. Treat readiness as a prompt to evaluate durable state. A persisted scheduler must atomically claim each due occurrence under its durable identity, since multiple processes can observe the same expiry. Recover claims according to the action's transaction or idempotency contract.

The ability to measure the logical expiry precisely remains useful even when enforcement is delayed. Recording the difference between an expiry and its observation reveals lateness that a log containing only callback times would hide.

## 4. Node.js and the platform underneath

Node.js offers three familiar ways to deal with elapsed time.

- `Date.now()` returns milliseconds relative to the Unix epoch, suitable for civil timestamps.
- `performance.now()` returns a high-resolution number in milliseconds relative to the current process's performance origin. `performance.timeOrigin` describes the process start in Unix time.
- `process.hrtime.bigint()` provides a high-resolution interval measurement in nanoseconds, with an arbitrary reference point.

The Node.js timer API accepts relative delays. Its documentation explicitly leaves callback timing and order without exact guarantees. It also clamps delays greater than 2,147,483,647 milliseconds (roughly 24.9 days), below one millisecond, or NaN to one millisecond, and truncates fractional delays. A scheduler that arms a single timer for an appointment months away can accidentally create a tight loop. Long waits require bounded timer intervals with recomputation of the remaining duration. [Node.js timers](https://nodejs.org/download/release/v22.12.0/docs/api/timers.html), [Performance measurement APIs](https://nodejs.org/download/release/v22.12.0/docs/api/perf_hooks.html), [Process API](https://nodejs.org/download/release/v22.12.0/docs/api/process.html).

The public Node.js API alone leaves the suspend treatment insufficiently specified for a portable validity contract. To examine an actual implementation, I traced the Node.js v22.12.0 release, including its bundled libuv source.

Node's `PerformanceNowImpl()` computes `uv_hrtime() - performance_process_start` and converts that interval to milliseconds. Its JavaScript timer implementation records start times from `getLibuvNow`, backed by the event loop's libuv clock. Unix libuv updates that loop clock from its fast high-resolution clock, expressed in milliseconds. [Node.js performance implementation](https://raw.githubusercontent.com/nodejs/node/v22.12.0/src/node_perf.cc), [Node.js timer implementation](https://raw.githubusercontent.com/nodejs/node/v22.12.0/lib/internal/timers.js), [Node.js environment implementation](https://raw.githubusercontent.com/nodejs/node/v22.12.0/src/env.cc), [libuv Unix loop internals](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/unix/internal.h).

The backend choices differ.

- **Linux.** `CLOCK_MONOTONIC`, optionally its COARSE variant for fast loop time. Pauses during suspend.
- **macOS.** `mach_continuous_time()`. Advances during sleep.
- **Windows.** `QueryPerformanceCounter()`. Includes sleep states such as standby and hibernation. Windows libuv also updates its loop clock using `uv__hrtime(1000)`, which scales the performance counter to milliseconds.

The Linux, macOS and Windows implementation files in this release establish these backend choices. Apple's XNU header describes the continuous clock as sleep-inclusive. Microsoft's timing guide explicitly includes sleep states in the performance counter's tick count. [Linux backend](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/unix/linux.c), [macOS backend](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/unix/darwin.c), [Windows backend](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/win/util.c), [Windows loop update](https://github.com/nodejs/node/blob/v22.12.0/deps/uv/src/win/core.c#L325-L329), [Apple XNU clock header](https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/osfmk/mach/mach_time.h), [Microsoft high-resolution timestamps](https://learn.microsoft.com/en-us/windows/win32/sysinfo/acquiring-high-resolution-time-stamps).

This source trace establishes the clock choice for a particular Node release. Actual callback latency after wake also depends on how the event loop's platform-specific I/O wait returns and when JavaScript becomes runnable. Check the bundled libuv version and source for the deployed Node release, and test actual suspend and resume on each target operating system before specifying portable suspend-aware timeout behavior.

Linux applications that require boottime can obtain it through a native binding or helper calling `clock_gettime(CLOCK_BOOTTIME)`. Linux also exposes suspend-inclusive system uptime, affected by the process’s time namespace, as the first field in `/proc/uptime`. That interface is straightforward for coarse observation, with filesystem access, text parsing and resolution costs to consider if used on a hot path. [Linux proc_uptime manual](https://man7.org/linux/man-pages/man5/proc_uptime.5.html).

## 5. Process restart and persisted deadlines

Persistence changes the problem because a deadline must remain interpretable when the scheduler process disappears.

Assume a worker fails and the scheduler saves a 60-second countdown. Thirty seconds pass, the scheduler crashes, and a replacement starts ten seconds later. If the replacement restarts the full countdown, total waiting becomes 100 seconds. If it reloads a raw `performance.now()` deadline, the new process has a different origin and may wait an arbitrary additional duration.

Linux's system-wide monotonic and boottime clocks provide a possible solution for restarts within the same boot and time namespace. Persist the absolute clock deadline and validate the domain of the reading before using it again. The kernel exports a boot identifier through `/proc/sys/kernel/random/boot_id`, which is stable throughout the boot. Linux time namespaces can offset monotonic and boottime independently, so boot identity alone is insufficient if a replacement process can run in a different time namespace.

Persist a validated clock kind, unit, absolute deadline, boot ID and the offset for that clock (seconds and nanoseconds), or a deployment-verified equivalent clock-domain identifier. Linux exposes `/proc/self/timens_offsets` for the time namespace assigned to children. After `unshare(CLONE_NEWTIME)`, the caller can still be in its original time namespace. At both save and restore, use this offset file only if `/proc/self/ns/time` and `/proc/self/ns/time_for_children` resolve to the same namespace identity and the namespace remains stable while sampling the clock and its offset. If the identities differ, cannot be read or cannot be verified, treat the domain as unknown. [Linux v6.12 namespace implementation](https://github.com/torvalds/linux/blob/v6.12/kernel/time/namespace.c#L365-L377). On restart, validate the record, obtain the same domain information for the current process and compare the absolute deadline only when the kind, unit and boot/domain identity match. Missing, malformed, unknown or mismatched information enters the recovery policy below. For example, a saved monotonic deadline of 1,060 seconds with zero offset still has 30 seconds remaining at underlying reading 1,030, but a replacement with an offset of 86,400 seconds reads 87,430. The mismatch must trigger recovery instead of an immediate expiry. [Kernel sysctl documentation](https://docs.kernel.org/admin-guide/sysctl/kernel.html), [Linux time namespaces](https://man7.org/linux/man-pages/man7/time_namespaces.7.html).

A reboot changes the clock domain. An application that also saved the expected UTC expiry has an approximate recovery time if the civil clock is trustworthy. Imagine that its persisted civil deadline is 10:01, the machine reboots, and the new clock says 10:00:45. Reconstructing a remaining 15 seconds assumes the new calendar reading is accurate and comparable to the earlier one. A clock correction during the outage defeats that assumption, and the old monotonic deadline cannot resolve it.

Useful persistence policies depend on the cost of a wrong decision.

- **Calendar appointment.** Re-evaluate the saved UTC occurrence with the current civil clock and recorded delivery status.
- **Local retry backoff.** Reconstruct from UTC under a documented clock assumption, or conservatively wait a bounded fresh backoff.
- **Startup stall timeout.** Reconcile process identity and observed readiness before deciding whether a startup attempt survives.
- **External lease.** Treat previous authority as uncertain, suspend protected writes and obtain current validity from its issuer. If a deadline record is damaged, use only independently validated recovery data. Otherwise recover the underlying operation from authoritative state before scheduling it again.

The record should carry the deadline's semantics as well as its numerical value. A durable system can also retain attempt identity, a timestamp for diagnostics, and the clock domain when reusing boot-relative time. Persisting a process-local timer ID has little recovery value.

The fundamental limitation after a reboot is informational. Two histories with different powered-off durations and different wall-clock corrections can present the same persisted record and current clock readings. Recovering the exact elapsed interval requires an external time source or another trusted persistent timekeeper.

## 6. Practical consequences for agent runtimes

A supervisor may use an awake-time startup budget because the local child cannot start while the entire host is asleep. Its independent total deadline may need suspend-inclusive time if customers are waiting for a response on other machines. A retry cooldown after a remote rate limit often benefits from counting sleep, since the external service can recover while the agent is offline. A stability window intended to demonstrate successful work needs observations of the running process as well as elapsed time.

Leases deserve particular care. Suppose a server grants a worker 60 seconds of exclusive access. Twenty seconds later the host sleeps for five minutes. During sleep the server expires the lease and assigns the work to another worker. On resume the first worker observes 40 seconds remaining on its Linux monotonic clock and writes to the shared resource. The purportedly exclusive workers can now overwrite each other's results.

A suspend-inclusive local clock would detect expiration in this scenario, provided that the worker checks it before acting. Network latency, oscillator drift and process pauses also create uncertainty about the issuer's current state. Enforce the authorization constraint at the protected write's commit point. A separate successful lease query followed by a write leaves a gap in which the worker can pause or the request can be delayed until after expiry. A resource that atomically rejects tokens below its highest observed fencing token prevents an older generation from writing after a newer one has been observed. For example, token 7 can still pass that check after its lease expires if the resource has yet to observe token 8. Strict rejection of all expired writes requires the resource to validate current lease authority atomically with the state change, such as a transaction that checks the authoritative lease and applies the write together. Chubby's sequencers illustrate how a protected service can check lock generation and mode, including an option to compare with the most recently observed sequencer. [Chubby paper, §2.4](https://research.google.com/archive/chubby-osdi06.pdf#page=4).

The local deadline can serve as a conservative trigger for renewal or reacquisition. If renewal times out, treat the grant as uncertain and suspend new protected writes until authority is established again. Previously issued requests may still reach the service, where the commit-time constraint determines whether they may take effect.

The same separation applies to scheduled actions. A timestamp establishes due status, durable occurrence identity establishes whether that occurrence has been claimed, and transaction or idempotency semantics determine whether an action may safely be retried.

## 7. Testing the choice of clock

A fake clock for deadline logic should expose civil, awake and suspend-inclusive time as independent values. Normal passage advances all three. A wall step changes only civil time. A simulated system suspend advances civil and boot time while leaving awake time fixed. Replacing the process resets its process-relative origin. Reboot invalidates the saved boot domain.

Use those operations to test the contract directly, including these representative cases.

- **Civil clock jumps forward during a retry.** Duration deadline retains its original remaining interval.
- **Civil clock repeats a scheduled occurrence, or concurrent wakes observe it.** Its durable identity allows only one successful claim. Early or retired callbacks cannot dispatch an occurrence prematurely.
- **Host suspends past a lease expiry.** Resumed worker suspends protected writes until authority is established again.
- **Lease query succeeds, then worker pauses past expiry, or an earlier write arrives late.** Under strict lease enforcement, commit-time validation rejects the expired write, even if the resource has seen no newer fencing token. With generation fencing alone, reject an old token once the resource has advanced to a higher one.
- **Renewal times out.** Authority becomes uncertain and new protected writes stop until verified recovery.
- **Host suspends during awake-time startup budget.** Remaining budget resumes where it paused.
- **Event loop wakes late.** Record lateness against the original expiry and claim the occurrence once.
- **Scheduler restarts during the same boot with matching clock-domain information.** A valid saved absolute system-clock deadline retains remaining time.
- **Same boot but different clock offset, changed boot, or missing/corrupt domain record.** Explicit recovery policy runs without comparing incompatible readings.
- **Offset file matches but the saving process has different current and child time namespaces.** A zero-offset saving process with a child offset of +86,400 must mark its clock domain unknown even if a replacement reads the same offset file values. Recovery runs instead of comparing its old absolute deadline with the replacement’s shifted reading.
- **Clock cancellation on read or rearm.** Re-read civil time and recompute, including the case where the rearm has already changed the kernel timer. Process only claims due under the active schedule.
- **Alarm creation denied.** With a successful ordinary-timer fallback, report degraded wake capability and observe expiry when the host independently resumes. If that setup fails too, report scheduling unavailable and exercise the recovery trigger.

A timer mock that advances every clock and executes callbacks synchronously cannot represent these cases. Fake tests should control clock readings and the opportunity to dispatch callbacks separately. Test exact boundary behavior using equality and observations immediately before and after expiry.

Actual suspend tests validate the clock binding and wake mechanism. In a disposable Linux test environment supporting real system suspend, sample realtime, monotonic, boottime and Node's performance clock immediately before sleeping and at the first practical observation after resume. Arm representative relative Node and native boottime timers before suspend. Measure the logical expiry and the first callback observation separately. Compare clock differences with reasonable tolerances for execution latency and clock precision. Repeat on macOS and Windows for portable behavior. SIGSTOP with SIGCONT is a distinct experiment that checks delayed process observation while the kernel's clocks advance normally.

These test scenarios and numerical timelines describe expected behavior derived from the documented clock semantics. I did not perform real suspend experiments or measure callback latency across operating systems.

## Sources

- Linux userspace and kernel documentation: [clock_gettime](https://man7.org/linux/man-pages/man3/clock_gettime.3.html), [timekeeping interfaces](https://docs.kernel.org/core-api/timekeeping.html), [timerfd](https://man7.org/linux/man-pages/man2/timerfd_create.2.html), [time namespaces](https://man7.org/linux/man-pages/man7/time_namespaces.7.html), [proc uptime](https://man7.org/linux/man-pages/man5/proc_uptime.5.html), [kernel sysctl](https://docs.kernel.org/admin-guide/sysctl/kernel.html), [Linux v6.12 time namespace implementation](https://github.com/torvalds/linux/blob/v6.12/kernel/time/namespace.c#L365-L377).
- Node.js API documentation: [Timers](https://nodejs.org/download/release/v22.12.0/docs/api/timers.html), [Performance measurement APIs](https://nodejs.org/download/release/v22.12.0/docs/api/perf_hooks.html), [Process](https://nodejs.org/download/release/v22.12.0/docs/api/process.html).
- Node.js v22.12.0 source: [Performance](https://raw.githubusercontent.com/nodejs/node/v22.12.0/src/node_perf.cc), [JavaScript timers](https://raw.githubusercontent.com/nodejs/node/v22.12.0/lib/internal/timers.js), [Environment](https://raw.githubusercontent.com/nodejs/node/v22.12.0/src/env.cc), bundled libuv [Windows loop update](https://github.com/nodejs/node/blob/v22.12.0/deps/uv/src/win/core.c#L325-L329), [Unix loop internals](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/unix/internal.h), [Linux](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/unix/linux.c), [macOS](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/unix/darwin.c), [Windows](https://raw.githubusercontent.com/nodejs/node/v22.12.0/deps/uv/src/win/util.c).
- Platform documentation: [Apple XNU mach_time.h](https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/osfmk/mach/mach_time.h), [Microsoft acquiring high-resolution timestamps](https://learn.microsoft.com/en-us/windows/win32/sysinfo/acquiring-high-resolution-time-stamps).
- Distributed lock authority: [The Chubby lock service for loosely-coupled distributed systems, §2.4](https://research.google.com/archive/chubby-osdi06.pdf#page=4).
