---
date: "2026-12-05"
title: "Startup Readiness Deadlines Under Load: Fixed Timeouts vs Progress-Based Deadlines for Slow-Starting Agent Runtimes"
description: "Why a fixed 'must be READY within N seconds' rule turns slow-but-healthy cold starts into a kill-and-restart storm, how Kubernetes, systemd, ECS, Nomad, Erlang/OTP and gRPC separate startup from liveness, and a layered design for agent supervisors: a progress signal, a configurable stall window, a hard ceiling, and limited concurrent starts."
tags: ["research", "ai-agents", "supervisor", "startup-probes", "timeouts", "systemd", "kubernetes", "reliability", "retry-storm", "tmux"]
---

## Executive Summary

A supervisor that launches an agent CLI in a terminal session usually has one rule for startup: if the runtime has not reported READY within N seconds, kill it and start again. On an idle machine that rule is harmless. On a busy machine it is a cliff. Startup work is CPU-bound and shared, so adding concurrent cold starts stretches every one of them at the same time. Once the stretched start time crosses N, every attempt is killed just before it would have finished, all progress is thrown away, and the restarts add the same load again.

What the sources show:

- **Mature systems split "is it starting" from "is it still alive."** Kubernetes added `startupProbe` because a liveness probe could not be both patient during startup and fast afterward. Its design proposal says that raising `initialDelaySeconds` "delays deadlock detection" and offers "no feedback loop on the actual startup time." ECS has `startPeriod` and a service grace period; Nomad has separate `healthy_deadline` and `progress_deadline`.
- **systemd has the closest precedent for progress-based deadlines.** `TimeoutStartSec=` is the fixed deadline (90 s by default in the system manager). A `Type=notify` service may send `EXTEND_TIMEOUT_USEC=...` before it expires and then repeat it; startup continues until `READY=1`. Missing a repeat means the timeout fires. MariaDB and Elasticsearch both adopted it for slow crash recovery or metadata upgrades.
- **A heartbeat is not progress.** Elasticsearch's implementation, as its pull request describes it, sends the extension from a scheduled timer. That proves the process is scheduled, not that startup is advancing. A progress-based deadline is only as good as the signal feeding it.
- **Configurability helps but does not adapt.** A single configured number is wrong on either the idle laptop or the crowded server. Kubernetes' own CrashLoopBackOff cap had to become tunable, and its design document calls the defaults "too conservative" for some workloads.
- **The amplification loop has a name and known controls.** The metastable-failure literature identifies retries as a typical sustaining effect. The standard controls are randomized exponential backoff, retry budgets and limiting concurrency ([Google SRE book](https://sre.google/sre-book/addressing-cascading-failures/), [AWS Builders' Library](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter)).
- **In a toy model I ran, limiting concurrent starts and progress-based extension both removed all kills.** At 32 sessions on 4 cores, a fixed 30 s deadline with immediate restart never got a single session ready in 900 simulated seconds (928 kills). Full-jitter backoff got all 32 ready after 262 s with 151 kills. A cap of 4 concurrent starts needed 64 s and no kills. Progress-based extension needed 62 s and no kills (section 1.2).

Recommendation in one paragraph: make progress the primary signal (observable activity from the runtime's process and terminal), treat a stall window with no progress as the real deadline, keep a configurable value only as the fallback for runtimes that emit no usable signal, put a hard ceiling on total startup time, cap concurrent cold starts, restart with jittered backoff and a retry budget, and record every start duration, including the killed ones.

Evidence labels: **Verified** means read in the cited source. **Simulated** means I ran my own toy model, described in section 1.2. **Inference** is my reasoning from the sources.

## 1. The Problem: A Fixed Deadline Is a Cliff, Not a Margin

### 1.1 Why the start time is not a constant

A fixed deadline assumes startup time is a property of the program. For an agent CLI it is a property of the program plus the machine's current load. Node-style runtimes load and compile code, read configuration and history, spawn helper processes, and may talk to a network service before reporting ready. Most of that is CPU and disk work. When several sessions cold-start at once on a machine with few cores, each gets a fraction of a core.

Google's SRE book makes the same observation about services: "Processes are often slower at responding to requests immediately after starting than they will be in steady state" ([SRE book, cascading failures](https://sre.google/sre-book/addressing-cascading-failures/)). Startup time under contention is a distribution with a long right tail, and the tail moves with load.

A fixed deadline cuts that distribution at one point. Anything slower is declared dead, regardless of whether it was seconds from finishing.

### 1.2 The kill-and-restart amplification loop

The loop has four steps:

1. A burst of sessions starts (boot, supervisor restart, upgrade, a user opening several sessions).
2. Concurrency stretches each start. Some cross the deadline and are killed.
3. The killed sessions restart from zero. Their earlier work is wasted, so the machine does more total work than if it had left them alone.
4. The extra load stretches the others further. More cross the deadline.

The trigger (the initial burst) can disappear while the loop keeps going. The metastable-failure literature calls this a sustaining effect: a feedback loop that keeps the system in a bad state after the trigger is gone. The HotOS 2021 paper defines metastable failures as ones where "a trigger causes the system to enter a bad state that persists even when the trigger is removed," and argues the sustaining effect, not the trigger, is the root cause ([Bronson et al.](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf)). A supervisor that restarts on a timeout is a retry mechanism, so it can be the sustaining effect.

The SRE book describes the same pattern for health checks: when a scheduler restarts tasks that fail a check, "health-checking itself" can make the service unhealthy, and temporarily disabling health checks "may permit the system to stabilize." Kubernetes' own probe page warns that liveness probes implemented badly "can lead to cascading failures," including "restarting of container under high load" ([Kubernetes: probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/)).

**Simulated.** To see the shape of the cliff, I wrote a small model; the script is temporary and not published. Assumptions: 4 cores shared evenly among running starts; each start needs 6 to 10 CPU-seconds of work (uniform, seeded); a killed attempt loses all progress and restarts at once unless the policy says otherwise; deadline 30 s. It is a model of the mechanism, not a measurement of any runtime. Policies:

- **Fixed:** kill at 30 s, restart immediately.
- **Fixed + jitter:** kill at 30 s, restart after full-jitter exponential backoff (base 5 s, cap 60 s).
- **Admission:** at most 4 concurrent starts; the 30 s clock starts when a start is admitted.
- **Progress:** the deadline moves out by 30 s whenever the attempt is advancing. The model has no hung starts, so the hard ceiling (300 s) is never exercised.

| Sessions starting at once | Fixed 30 s | Fixed + jitter | Admission (4 at a time) | Progress-based |
|---|---|---|---|---|
| 12 | all ready at 24 s, 0 kills | 24 s, 0 kills | 27 s, 0 kills | 24 s, 0 kills |
| 16 | all ready at 46 s, 7 kills | 48 s, 7 kills | 36 s, 0 kills | 32 s, 0 kills |
| 20 | 179 s, 89 kills | 96 s, 34 kills | 44 s, 0 kills | 40 s, 0 kills |
| 32 | none ready after 900 s, 928 kills | 262 s, 151 kills | 64 s, 0 kills | 62 s, 0 kills |

(Times are when the last session became ready.) Four things stand out:

- The cliff is sharp. Twelve sessions are fine and sixteen are not, because total work crosses cores times deadline (here 4 × 30 = 120 CPU-seconds; sixteen sessions need about 128).
- Past the cliff, a fixed deadline with immediate restart does not degrade gracefully. It livelocks.
- Jittered backoff recovers because it thins out concurrency, but it spends minutes and many wasted attempts getting there.
- Admission and progress-based extension reach roughly the same finish time, because the machine cannot do 32 starts' worth of work faster than that. The difference is that nothing is wasted.

## 2. How Mature Systems Separate "Starting" from "Alive"

The pattern is consistent: a separate, more generous rule for the startup phase, a stricter one afterward, and an explicit handoff when readiness is first reached.

| System | Startup-phase mechanism | Behavior on failure |
|---|---|---|
| Kubernetes | `startupProbe`; liveness and readiness are not run until it succeeds | kubelet kills the container; restart policy applies |
| Docker / ECS container checks | `startPeriod`: failures during it do not count toward retries; a success ends it | container marked unhealthy after retries |
| ECS service | `healthCheckGracePeriodSeconds` (default 0) | scheduler ignores unhealthy load balancer/container checks during it |
| systemd | `TimeoutStartSec=` plus optional `EXTEND_TIMEOUT_USEC` | unit failed and stopped; `Restart=` and start limits decide next |
| Nomad | `healthy_deadline` (5 m) inside `progress_deadline` (10 m), the latter reset on each healthy allocation | allocation unhealthy; deployment fails |
| Erlang/OTP | child start is synchronous; `gen_server` start has an init timeout | child killed, `{error, timeout}`; supervisor restart intensity applies |
| gRPC | minimum connect timeout of 20 s per attempt; backoff reset only on handshake | exponential backoff with jitter |

### 2.1 Kubernetes: why `startupProbe` exists

The design proposal for startup probes (KEP-950) states the problem as: slow-starting containers "are either killed before being up, or could be left deadlocked during a very long time before being killed." Slow starts, it says, come from long initial data loading, heavy workloads, and underpowered or overloaded nodes. It evaluated the alternatives that a supervisor author would try first, and rejected them for the reasons this article is about:

- Raising `initialDelaySeconds` avoids early kills, but "it also delays deadlock detection if the container starts faster than `initialDelaySeconds`," and "there is no feedback loop on the actual startup time of the container."
- Raising the liveness `failureThreshold` prevents the container "from being killed in a timely manner if it deadlocks or otherwise hangs."

([KEP-950](https://www.kubernetes.dev/resources/keps/950/); stages: alpha in 1.16, beta in 1.18, stable in 1.20.)

The documented fix is a separate probe with "a `failureThreshold * periodSeconds` long enough to cover the worst case startup time" (for example 30 × 10 s = 300 s). "Once the startup probe has succeeded once, the liveness probe takes over to provide a fast response to container deadlocks. If the startup probe never succeeds, the container is killed after 300s and subject to the pod's `restartPolicy`" ([Kubernetes task docs](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)).

Note what this is and is not. It is a larger fixed budget for the startup phase and a clean handoff. It is not progress-based: the probe has no notion of whether the container is advancing. Kubernetes does use a progress-based deadline one level up. `progressDeadlineSeconds` (default 600) on a Deployment counts as progress things like new pods becoming ready or a ReplicaSet scaling up, and "Kubernetes takes no action on a stalled Deployment other than to report a status condition" ([Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)).

Also note the kubelet's restart delay: "an exponential back-off delay (10s, 20s, 40s, …), that is capped at five minutes," which resets after 10 minutes of running; its purpose is to prevent "the starvation of kubelet by a misbehaving container" ([KEP-4603](https://www.kubernetes.dev/resources/keps/4603/)).

### 2.2 ECS and container health checks

The ECS container `HealthCheck` has `startPeriod`: "the optional grace period to provide containers time to bootstrap before failed health checks count towards the maximum number of retries." It is off by default and ranges from 0 to 300 s. "If a health check succeeds within the `startPeriod`, then the container is considered healthy and any subsequent failures count toward the maximum number of retries" ([ECS HealthCheck](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_HealthCheck.html)). That success-ends-the-grace-period rule is the same handoff as Kubernetes'. At the service level, `healthCheckGracePeriodSeconds` is "the period of time... that the Amazon ECS service scheduler ignores unhealthy Elastic Load Balancing, VPC Lattice, and container health checks after a task has first started," defaulting to 0 ([ECS CreateService](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_CreateService.html)). The default of 0 is itself a lesson: the safe-looking default kills slow starters.

### 2.3 Nomad: a per-attempt deadline inside a progress deadline

Nomad's `update` block has `healthy_deadline` (default 5 minutes, "the deadline in which the allocation must be marked as healthy") and `progress_deadline` (default 10 minutes). The progress deadline "is reset whenever an allocation as part of the deployment transitions to a healthy state." A rollout that keeps producing healthy instances is allowed to run long; one that stops producing them fails ([Nomad update block](https://developer.hashicorp.com/nomad/docs/job-specification/update)). That is progress-based extension at the aggregate level, with the per-attempt deadline still fixed.

### 2.4 Erlang/OTP: keep the start phase short and make slow work explicit

OTP supervisors treat starting a child as a synchronous operation: "Starting, restarting, and manually terminating children are synchronous operations," so the supervisor process "will be blocked while it is performing any of those operations," and "child processes are responsible for keeping their start and shutdown phases as short as possible" ([OTP supervisor principles](https://www.erlang.org/doc/system/sup_princ.html)). For `gen_server`, `start_link` "does not return until Module:init/1 has returned or failed," and a `{timeout, Timeout}` start option bounds initialization; on expiry the process is killed and the caller gets `{error, timeout}`. A process that has slow work to do can return `{continue, Continue}` from `init` and do that work in `handle_continue` before handling any message ([gen_server](https://www.erlang.org/doc/apps/stdlib/gen_server.html)).

The design lesson (**inference**) is to shrink what READY means. If "READY" covers "the process is alive and accepting input" and warm-up is a later phase, the deadline applies to a smaller, more predictable step.

OTP also bounds restarts rather than time: if more than `intensity` restarts occur within `period` seconds, "the supervisor terminates all the child processes and then itself," with defaults of 1 and 5 seconds ([same page](https://www.erlang.org/doc/system/sup_princ.html)). The stated intent is to prevent a process "repeatedly dies for the same reason." A deadline kill under load is not the same reason as a crash, which matters for how kills are counted (section 7).

### 2.5 gRPC and Envoy: handshakes, floors and jitter

gRPC's connection backoff specification sets `MIN_CONNECT_TIMEOUT = 20 seconds` as a floor on each attempt and says an attempt's timeout is `Max(current_deadline, now() + MIN_CONNECT_TIMEOUT)`, so backoff never shortens the time a single attempt is allowed. It uses `INITIAL_BACKOFF = 1 second`, `MULTIPLIER = 1.6`, `MAX_BACKOFF = 120 seconds` and `JITTER = 0.2`, and resets the backoff only "when the SETTINGS frame is received," because that is when "we know for sure that this connection was accepted by the server" ([gRPC connection backoff](https://github.com/grpc/grpc/blob/master/doc/connection-backoff.md)). Two ideas carry over: a minimum per-attempt time that retry policy cannot erode, and resetting backoff on application-level readiness, not on process spawn.

Envoy's active health checker randomizes its first check with `initial_jitter` ("a random time in ms between 0 and initial_jitter") and can add `interval_jitter` to every interval, specifically so that many checkers do not fire in lockstep ([Envoy health check proto](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/core/v3/health_check.proto)).

## 3. Progress-Based Extension: systemd's `EXTEND_TIMEOUT_USEC`

### 3.1 The mechanism

Verified from the systemd manuals:

- `TimeoutStartSec=` "configures the time to wait for start-up." If a daemon "does not signal start-up completion within the configured time, the service will be considered failed" and shut down. `infinity` disables the timeout. The manager default, `DefaultTimeoutStartSec=`, is 90 s ([systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html), [systemd-system.conf](https://www.freedesktop.org/software/systemd/man/latest/systemd-system.conf.html)).
- A `Type=notify` service signals completion with `READY=1` through `sd_notify`.
- The same service may send `EXTEND_TIMEOUT_USEC=...`. "The first receipt of this message must occur before `TimeoutStartSec=` is exceeded." After that, startup may continue "provided the service repeats" the message "within the interval specified," until `READY=1` arrives. The mechanism exists for runtime and stop timeouts too ([systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)).
- The value is "a time in microseconds during which the service must send a new message." A timeout occurs "if the message is not received," and only "if the runtime of the current state is beyond the original maximum times" ([sd_notify](https://www.freedesktop.org/software/systemd/man/latest/sd_notify.html)).
- `STATUS=...` carries a free-form single-line status, with the example "Completed 66% of file system check…". `WATCHDOG=1` is a separate keep-alive for the running phase.

Three properties of this design are worth copying:

1. **A base deadline remains.** The first extension must arrive before the original timeout expires, so a service that never reports cannot extend anything.
2. **Extensions are leases, not grants.** Each message buys a short window. Silence ends the lease. The deadline moves forward only as long as the process keeps proving it is working.
3. **Old managers ignore it.** MariaDB's tracking issue notes that on systemd versions without support the message "has no effect and is therefore compatible," so adoption is low-risk ([MDEV-14705](https://jira.mariadb.org/browse/MDEV-14705)).

### 3.2 How real projects used it

MariaDB sends the extension periodically during slow startup work (buffer pool dump, redo log recovery, undo recovery, and Galera state transfers), with the interval set to twice the 15-second progress-report cadence as margin. The work shipped in 10.1.33, 10.2.15 and 10.3.6 ([MDEV-14705](https://jira.mariadb.org/browse/MDEV-14705)). The issue also records the cost: follow-up bugs including one where the extension function "was being called too often," and later tickets for long Galera transfers that still timed out. Their documentation says that with systemd 236 or later you should not need to override `TimeoutStartSec` manually even when crash recovery runs long ([MariaDB docs](https://mariadb.com/docs/server/server-management/starting-and-stopping-mariadb/systemd/starting)).

Elasticsearch added it after startup timeouts following an upgrade that rewrote on-disk metadata. As the pull request describes it, a message is sent every 15 seconds and each adds 30 seconds, "so the deadline always stays ahead of the clock," and the scheduled notifications are cancelled once startup succeeds ([elastic/elasticsearch#49784](https://github.com/elastic/elasticsearch/pull/49784)).

### 3.3 Heartbeat versus progress

The Elasticsearch design, as described, extends on a timer. The PR text does not tie the extension to measured work. That is a liveness heartbeat: it says the process (or one thread in it) is still running. A deadlocked startup with a healthy timer thread would extend forever, up to whatever other limit exists. MariaDB's approach is closer to progress, since the message is sent from inside the slow phases. This is the central design question for a supervisor, which sees the runtime from outside:

- **Heartbeat** answers "is the process alive?" It is cheap to emit and cheap to fake by accident.
- **Progress** answers "is startup advancing?" It needs a signal that changes only when work happens.

Kubernetes' Deployment `progressDeadlineSeconds` and Nomad's `progress_deadline` define progress by discrete events (an instance became ready) rather than by a clock. Inside a single start, the analogous events are phase transitions or output.

### 3.4 What counts as a progress signal for an agent CLI

An external supervisor cannot call `sd_notify` on the runtime's behalf, but it can watch things that change only if work happens. These are candidates (**inference**; I did not measure which are reliable for any specific runtime):

- Cumulative CPU time of the runtime's process tree, read from `/proc/<pid>/stat`, increasing. Cheap and hard to fake, but a busy-looping hang also advances it.
- New bytes appearing in the terminal pane or a startup log. Good for runtimes that print banners or stages, and weak for ones that print nothing until ready.
- New child processes, file descriptors opened, or files touched.
- Explicit phase events from the runtime or its hooks (for example "config loaded," "auth checked"). This is the most trustworthy signal when available, and it matches systemd's `STATUS=`.

Combine at least two: CPU-time advance catches silent but busy starts; output or phase events distinguish busy-looping from useful work. A start that is blocked on the network typically shows neither CPU nor output. That is the case a stall window should kill.

## 4. Configurable Deadlines and Their Pitfalls

Making the deadline a setting is the cheapest change, and it is a reasonable fallback. It also has predictable failure modes.

- **One number for all conditions.** Kubernetes' proposal rejected `initialDelaySeconds` because there is "no feedback loop on the actual startup time." A static number tuned on a lightly loaded machine fails under burst; tuned for the worst case it delays failure detection for every genuinely broken start.
- **Large values silently remove detection.** systemd allows `infinity`, which "disable[s] the timeout logic." A supervisor that lets an operator set a very large value must still keep a ceiling.
- **Defaults age badly.** ECS's grace period defaults to 0, and systemd's global default of 90 s applies to every unit unless overridden. Elasticsearch's PR cites a 60 s default as the limit that startup exceeded, which shows how a default chosen for typical conditions becomes wrong after an upgrade changes the work done at start.
- **Config alone doesn't adapt to load.** The same machine needs different values at 2 sessions and 30.
- **Retry knobs need the same care.** Kubernetes' restart-delay cap and decay are being made tunable because the defaults are "considered too conservative" for pods that exit successfully or run under 10 minutes ([KEP-4603](https://www.kubernetes.dev/resources/keps/4603/)). Expect the same for any supervisor's restart policy.

A sound role for the configurable value is the stall window and the ceiling (section 7), not a single "READY within N" number.

## 5. Admission Control and Staggering

Deadlines decide when to give up on one start. Admission control decides how many starts to attempt at once, which controls the load that makes starts slow.

**Limit concurrent cold starts.** The SRE book advises that "when adding load to a cluster, slowly increase the load" and notes that cold caches can make "100% of requests costly." In the simulation (section 1.2), capping concurrent starts at the core count finished a 32-session burst in 64 s with zero kills, against 262 s and 151 kills for the best deadline-only policy. A start queue also makes the deadline meaningful again, provided the clock starts when a start is admitted, not when it is requested. The cost is that early sessions finish sooner and later ones wait, so queue position should be visible.

**Back off with jitter, and budget retries.** "If all the failed calls back off to the same time, they cause contention or overload again when they are retried," so "jitter adds some amount of randomness to the backoff to spread the retries around in time" ([AWS Builders' Library](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter)). The same source describes limiting retries locally with a token bucket, so retries stop being free when tokens run out. The SRE book recommends "randomized exponential backoff," limiting retries per request, and a server-wide budget, "only allow 60 retries per minute in a process," after which "don't retry; just fail the request." For a supervisor, the equivalent is a per-machine budget of deadline-triggered restarts per minute.

**Use the OS restart-rate limits as a backstop, not a fix.** systemd refuses starts after a burst: `DefaultStartLimitIntervalSec=` is 10 s and `DefaultStartLimitBurst=` is 5 ([systemd-system.conf](https://www.freedesktop.org/software/systemd/man/latest/systemd-system.conf.html)), and units that reach it "are not attempted to be restarted anymore" ([systemd.unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)). These limits count crash-looping, not slow starts, and they end in giving up. A supervisor of long-lived agent sessions probably wants to degrade instead of stop.

**Give startup more resources, or less competition.** GKE's CPU startup boost raises a pod's CPU request during initialization and scales it back after readiness, because a container sized for steady state "can be heavily throttled during boot" ([GKE docs](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/boost-application-startup); this feature is described as Preview). A single-host analogue is running startups at higher priority than idle sessions, or pausing optional work while cold starts are in flight (**inference**).

## 6. Choosing Numbers from Measured Distributions

The AWS Builders' Library gives a simple rule for timeouts: "we choose an acceptable rate of false timeouts (such as 0.1%)," then "look at the corresponding latency percentile" (p99.9 in the example). It warns the method needs padding when p99.9 is close to p50, "to avoid small latency increases that cause high numbers of timeouts." Applied to startup:

1. **Record every start**: spawn-to-READY duration, plus context at spawn time (concurrent starts, load average, core count). Without context, one distribution mixes idle and burst conditions.
2. **Record killed starts too, as right-censored.** This is the trap in the method (**inference**). If a fixed deadline kills every start at 30 s, the observed durations never exceed 30 s, and the measured p99 looks reassuring. In the simulation at 16 sessions, the median observed finish was 29.7 s, a pile-up just under the deadline. Log "killed at 30 s, not finished" so the tail is visible, and run measurement with the deadline relaxed.
3. **Group by load bucket** (for example, concurrent starts 1, 2–4, 5–8, more) and compute percentiles per bucket. The ceiling should come from the heavy bucket's p99.9 plus padding.
4. **Size the stall window from gaps, not totals.** Measure the time between consecutive progress signals during healthy starts. The stall window is a high percentile of that gap, plus padding. It is far shorter than the total start time and unaffected by queueing, so it can stay tight.
5. **Sanity-check the ceiling against queue math.** If a start needs about W CPU-seconds and a machine has C cores, a burst of N starts takes about N × W / C. If a configured ceiling is below that for the largest burst you support, the design has a deadline that cannot be met by construction.
6. **Re-measure after changes.** A runtime upgrade that adds startup work (an index build, a migration) shifts the distribution, as the Elasticsearch case shows.

## 7. Recommended Design for Agent Supervisors

The structure combines section 2's separation, section 3's lease semantics and section 5's admission control. Items 1–5 are the deadline; 6–8 are the surrounding policy.

1. **Name the phases.** SPAWNED, STARTING, READY, RUNNING. READY is the single handoff, after which liveness rules apply. Define READY as narrowly as the runtime allows (alive and accepting input), the lesson from OTP's `handle_continue`.
2. **Progress signal is primary.** The supervisor samples at a fixed period (for example every few seconds) and treats the start as advancing if any chosen signal changed since the last sample: CPU time of the process tree, new output, or an explicit phase event. Prefer phase events when the runtime offers them.
3. **Stall window is the real deadline.** Kill only when no progress has been seen for the stall window. This is systemd's lease: each sign of progress renews it, and silence ends it. Seed the value from the gap distribution in section 6.
4. **Hard ceiling bounds everything.** Total time in STARTING never exceeds the ceiling, however much progress is seen. This guards against heartbeat-style false progress (section 3.3) and busy-loop hangs. Choose it from the heavy-load bucket's p99.9, not from the idle case.
5. **Configurable fallback.** For runtimes with no usable signal, the stall window collapses to a fixed `startup_timeout` (the current behavior), now one setting among several, with documented defaults and a validated range. Kubernetes' startup probe and ECS's `startPeriod` show the same shape: a bounded budget during startup only.
6. **Admission control.** Limit concurrent STARTING sessions to a small multiple of the core count, queue the rest, and start each session's deadline clock at admission. Report "queued" separately from "starting" so a waiting session is not mistaken for a hung one.
7. **Restart policy that doesn't amplify.** After a deadline kill, restart with full-jitter exponential backoff, a per-machine budget of such restarts per minute, and a reset of the backoff only on READY (as gRPC resets on the handshake). Count deadline kills separately from crashes: OTP's intensity rule is meant for processes that "repeatedly die for the same reason," and a load-induced timeout is a different cause. When the budget is exhausted, pause new starts and tell the owner once instead of looping.
8. **Make it observable.** For every start, record spawn time, queue wait, duration to READY, which signal kept it alive, the load context, and the kill reason ("stalled," "ceiling," "crashed," "budget"). Those records feed the percentiles in section 6.

A skeleton of the decision, run on each sample tick:

```
if ready:              -> RUNNING
if now - spawned > ceiling:           kill("ceiling")
elif now - last_progress > stall:     kill("stalled")
else:                  keep waiting   # progress seen within the window
on kill: schedule restart = jittered_backoff(attempt), subject to restart budget
```

Test it with a fake clock rather than a real runtime. Scenarios that cover the logic: a slow start that keeps progressing (is not killed), a silent hang (killed at the stall window), a heartbeat-only hang (killed at the ceiling), a burst larger than the admission limit (queues, no kills), and a budget exhaustion (stops restarting and alerts once).

## 8. What I Could Not Confirm

- I did not measure real agent CLI startup times, so the sample numbers in section 1.2 are from a model, and the progress signals in section 3.4 are candidates, not a validated set for any runtime.
- The Elasticsearch behavior is as described in the pull request; I did not read the implementation, so whether it links to real progress is unconfirmed.
- Kubernetes' restart back-off figures were read in KEP-4603, not on the Pod lifecycle page, whose relevant section was not retrievable in my fetch. The back-off defaults and the startup CPU boost feature are also still changing between releases.
- The ECS `startPeriod` bounds and defaults come from the API reference; I did not verify the console documentation.
- The OSDI 2022 study of metastable failures is cited only for what its abstract says (22 failures from 11 organizations); I did not read the paper's treatment of retries.

## Sources

- Kubernetes: [Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/); [Liveness, Readiness and Startup Probes (concepts)](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/); [KEP-950: startup probes](https://www.kubernetes.dev/resources/keps/950/); [KEP-4603: Tune CrashLoopBackOff](https://www.kubernetes.dev/resources/keps/4603/); [Deployments: progress deadline](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)
- systemd: [sd_notify](https://www.freedesktop.org/software/systemd/man/latest/sd_notify.html); [systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html); [systemd-system.conf](https://www.freedesktop.org/software/systemd/man/latest/systemd-system.conf.html); [systemd.unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)
- In-the-wild use: [MariaDB MDEV-14705](https://jira.mariadb.org/browse/MDEV-14705); [MariaDB: starting on systemd](https://mariadb.com/docs/server/server-management/starting-and-stopping-mariadb/systemd/starting); [Elasticsearch PR 49784](https://github.com/elastic/elasticsearch/pull/49784)
- AWS: [ECS HealthCheck](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_HealthCheck.html); [ECS CreateService](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_CreateService.html); [Timeouts, retries, and backoff with jitter](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter)
- Nomad: [update block](https://developer.hashicorp.com/nomad/docs/job-specification/update)
- Erlang/OTP: [Supervisor behaviour](https://www.erlang.org/doc/system/sup_princ.html); [gen_server](https://www.erlang.org/doc/apps/stdlib/gen_server.html)
- gRPC and Envoy: [gRPC connection backoff](https://github.com/grpc/grpc/blob/master/doc/connection-backoff.md); [Envoy health check proto](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/core/v3/health_check.proto)
- Failure dynamics: [Google SRE book, Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/); [Bronson et al., Metastable Failures in Distributed Systems (HotOS 2021)](https://sigops.org/s/conferences/hotos/2021/papers/hotos21-s11-bronson.pdf); [Huang et al., Metastable Failures in the Wild (OSDI 2022)](https://www.usenix.org/conference/osdi22/presentation/huang-lexiang)
- GKE: [CPU startup boost](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/boost-application-startup)
