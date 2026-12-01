---
date: "2026-12-01"
title: "Wake the Model Only When Something Needs Judgment: Script-Gated Scheduled Tasks for Always-On Agents"
description: "An always-on agent that sends a prompt to its LLM on every scheduled run pays tokens and attention even when nothing changed. This article draws on monitoring prior art (Nagios exit codes, cron silence, dead-man switches) and current agent tooling to design script-gated tasks: an exit-code contract that fails loud, bounded evidence, dedup, staleness detection, migration, and failure modes."
tags: ["research", "ai-agents", "scheduling", "cron", "monitoring", "reliability", "cost", "context-engineering", "llm-judgment"]
---

## Executive Summary

An always-on agent accumulates recurring chores: disk checks, a feedback-queue check, repository syncs, keep-alive pings, release trackers, PR-review polling. The first implementation is the obvious one: a scheduler sends a prompt to the agent at each tick ("check the disk, tell me if it is bad"). Every tick then costs a model turn, and most turns end with "nothing to report." The tokens are the visible cost. The less visible cost is that each turn lands in the agent's context and competes with real work for its attention.

The alternative is a **script gate**. Each recurring task becomes a shell script that runs first. Its exit code decides whether the model is involved at all: exit 0 means nothing needs judgment, stay silent, and do not wake the model. Exit 1 or 2 means something needs judgment, so the agent is woken with the script's gathered output as its input. The principle is the one stated in a companion article on memory consolidation, *Find Candidates with Code, Judge with the Model*: code gathers what code can determine, and the model keeps the judgment. That article asks what the model should see once it is asked to judge. This one asks the prior question: whether to ask at all.

The idea is old in operations and newly relevant for agents. The main findings:

- **Operations settled the exit-code contract decades ago.** Nagios plugins return 0/1/2/3 for OK, WARNING, CRITICAL, UNKNOWN, and the guidelines require a one-line status on stdout. Cron mails output only when there is some, `chronic` makes any command silent unless it fails, and Healthchecks.io stays quiet until a ping goes missing. "Silence means fine" is a well-trodden convention, but only if silence is earned (see the dead-man section below).
- **Current agent tooling is converging on the same shape.** GitHub's agentic workflows document a deterministic pre-activation job and a scripted "noop" gate, and say "the cheapest run is the one that never starts the agent." Claude Code hooks use exit codes (and an `asyncRewake` option that wakes the model on exit 2), its docs say a background Monitor is often more token-efficient than re-running a prompt on an interval, and its cloud scheduled tasks can filter GitHub events before a session starts. n8n and Zapier both put filter steps ahead of costly steps. By contrast, LangGraph's cron sends the same input to the model on every trigger, and OpenClaw's older heartbeat made the model itself the gate by replying with an acknowledgment token.
- **The asymmetry is the whole design problem.** A false wake costs a turn. A false silence costs a missed problem, and nobody sees it. So exit 0 must be the one code a script has to earn, and every other outcome (crash, timeout, signal, an unexpected code) must wake the agent loudly, labelled as a gate failure rather than as the condition the gate watches for.
- **Gating adds a failure mode that prompts did not have:** a silently broken gate looks identical to "all fine." The remedy is a dead-man's switch, an external heartbeat that expects a ping on every completed run, including silent ones, and alerts when pings stop.
- **Dedup is part of the gate.** A condition that stays true should wake the model once, then again only on change or after a re-notify interval, otherwise the gate merely converts a polling cost into a nagging cost.
- **Keep thresholds that are numbers in code and interpretation in the model, and bias the gate toward waking.** Encoding judgment in brittle code (a regex over free text, a magic constant for "looks bad") moves errors from visible to invisible.
- **Migrate one task at a time,** run old and new side by side for a few cycles, and read the first real wake-ups before trusting the quiet ones.

Where the sources give numbers, they are small and specific: GitHub documents a pre-activation job of about 10 to 30 seconds against an agent job of 1 to 15 minutes; one OpenClaw guide reports a 30-minute default heartbeat that amounts to 48 full agent turns per day per agent; Anthropic prices a cold prompt-cache write at 1.25 times the base input price, with a five-minute default cache lifetime, so a poll slower than five minutes pays for its context again each time. No source gives a general "percent saved" figure, and this article does not claim one. A worked example near the end shows the arithmetic with stated, hypothetical inputs.

## 1. The Problem: What a Quiet Wake Costs

Consider a task that runs every 15 minutes: "Check disk usage; if any filesystem is above 85%, investigate and report." Run as a prompt, each tick does the following:

1. The scheduler delivers a message to the agent.
2. The agent loads its context, calls a tool to run `df`, reads the result, compares it to a number, and replies "all fine" (or does not reply).
3. The turn, the tool call and the answer all stay in the conversation until the context is compacted or the session is rotated.

Three costs hide in that sequence.

**Tokens.** The turn pays for the agent's prefix (system prompt, instructions, memory, recent conversation) plus the tool output plus the reply. Anthropic's prompt-caching documentation states that the cache has a 5-minute lifetime by default, that cache writes cost 1.25 times the base input price, and that cache reads cost 0.1 times (with lower multipliers for some newer models) [35]. A task that fires every 15 minutes finds a cold cache each time. A task that fires more often than every 5 minutes keeps the cache warm and pays the cheap read price, but it also fills the context faster. Claude Code's own scheduler notes the same effect: its `*/5` jobs are started 15 seconds early so that a run does not begin just after the five-minute cache has expired [21].

**Attention.** Anthropic's context-engineering guidance describes context as "a finite resource with diminishing marginal returns" and defines the goal as the smallest possible set of high-signal tokens [34]. Dozens of "all fine" exchanges per hour are the opposite of high-signal. They also train the agent, in-context, that these messages never need action, which is exactly the habit you do not want when one of them does.

**Cadence pressure.** If each check costs a turn, you check less often than you would like. If a check is a free shell script, you can run it every minute. The gate therefore improves detection latency as well as cost, which is the same argument GitHub's agentic-workflow docs make from the other side: "the primary cost lever for most workflows is how often they run," and when an event-based trigger fires far more often than the agent needs to act, a schedule is almost always cheaper [25].

The research question is not whether to filter (nearly every tool surveyed below does), but how to make the filter trustworthy enough that silence can be believed.

## 2. Prior Art from Operations

### 2.1 Nagios and Icinga: the exit-code contract

The Nagios Plugins development guidelines define the return codes: 0 OK ("able to check the service and it appeared to be functioning properly"), 1 WARNING, 2 CRITICAL, and 3 UNKNOWN, which is reserved for invalid arguments or low-level failures inside the plugin that stop it from doing its job [1]. The guidelines also require that a plugin always print something to STDOUT saying whether the service is working or why it is failing, keep it short (ideally under 80 characters, so it fits in a pager message), and that plugins time out gracefully, typically within about 10 seconds. The page does not say which code a timeout should produce [1].

Icinga's documentation fills that gap and adds a distinction that matters for gating. Invalid parameters and low-level resource errors (no fork resources, a busy IO device) are UNKNOWN, but higher-level errors such as DNS resolution failures and TCP connection timeouts "should be treated as Critical instead." And: "Whenever the plugin reaches its timeout (best practice) it should also terminate with Unknown," with the timeout controlled inside the plugin, accompanied by a clear message [2].

Three lessons carry over:

- The exit code is a coarse, machine-readable verdict, and the stdout text is the human-readable evidence. That is the same split we want between the gate and the model.
- UNKNOWN is a first-class state, not a variant of OK. A monitoring system that folded UNKNOWN into OK would be useless, and a gate that folds "I could not tell" into "nothing to do" is worse.
- In monitoring, UNKNOWN still goes to a human, usually with lower urgency. In a gate, there is no equivalent of "lower urgency, still visible" unless you build one, so the safe default is that UNKNOWN wakes the model (section 4.1).

### 2.2 Cron, MAILTO and `chronic`: silence when fine

POSIX specifies that when a crontab command does not redirect its output, "any generated output or errors shall be mailed, via an implementation-defined method, to the user" [4]. Vixie-style cron adds `MAILTO`: if it is defined and non-empty, mail goes to that address; if it is defined but empty, no mail is sent; otherwise mail goes to the crontab's owner [3]. The system therefore turns "the job printed something" into "a human is notified" without any explicit alerting logic, which is why a well-behaved cron job is silent on success.

`chronic` from moreutils makes that discipline explicit: it "runs a command quietly unless it fails," displaying standard output and error only if the command exits non-zero or crashes, and with `-e` also when anything is written to stderr [5]. It is a gate with one threshold, and the evidence is the command's own output.

The weakness of this model is also instructive. If the job never runs, cron says nothing. Silence from cron is consistent with both "all fine" and "the daemon is down, the crontab was overwritten, or the machine was off." Cron has no concept of an expected run, which is why section 4.4 exists.

### 2.3 Kubernetes: probes and CronJobs

A Kubernetes exec probe is the gate pattern in miniature: the kubelet runs a command, and 0 means healthy while any non-zero value means failure [7]. The docs add two practical features. A built-in probe fails on timeout, so a hung probe is a failure and not a pass [7]. And a startup probe example sets `failureThreshold` to 30 with `periodSeconds` of 10, which allows five minutes for startup before the failure counts [7], an example of debouncing by requiring consecutive failures.

CronJobs contribute scheduling semantics that every scheduled-agent design has to answer. The docs state that scheduling is approximate: there are circumstances where two Jobs might be created or none, so "the Jobs that you define should be idempotent" [6]. `concurrencyPolicy: Forbid` skips a new run when the previous one is still running. `startingDeadlineSeconds` lets a run be skipped if it cannot start in time, with the example that a backup run too late is no longer useful. If more than 100 schedules were missed, the controller logs a warning and starts only the most recent one [6]. The relevant lessons are single-flight execution, no catch-up storm after downtime, and idempotent tasks.

### 2.4 GitHub Actions: conditional jobs, and the danger of "skipped means success"

A job-level `if` prevents a job from running unless a condition holds; otherwise it is marked skipped. The documentation adds a sentence that is a warning for gate design: a skipped job "will report its status as Success" and "will not prevent a pull request from merging, even if it is a required check" [8]. If the condition itself is broken (a wrong context name, an empty variable), the gate skips forever and the system reports green. A related operational fact is that scheduled workflows can be delayed under load, queued jobs may be dropped when load is high enough, and in public repositories scheduled workflows are automatically disabled after 60 days without repository activity [9]. The scheduler itself can go quiet.

### 2.5 Prometheus and the SRE book: alert on symptoms, page only for actionable things

The Prometheus alerting practices page advises: "keep alerting simple, alert on symptoms, have good consoles to allow pinpointing causes," and "aim to have as few alerts as possible" [10]. For batch jobs, it says to page only when a job "has not succeeded recently enough" and this will cause user-visible problems. Google's SRE book is blunter: "Every page should be actionable," "If a page merely merits a robotic response, it shouldn't be a page," and "Paging a human is a quite expensive use of an employee's time" [11].

Replace "page a human" with "wake the model" and the argument transfers. Waking the model is an expensive use of its context. If the response to a wake is always the same robotic action, a script can take that action and the model is not needed. If the response requires judgment (is this growth normal? which of these three PRs matters?), the wake is justified. The same sources also explain why gates should look at symptoms ("the disk is at 91%") and not enumerate causes.

Prometheus also supplies the vocabulary for dedup. The `for` clause holds an alert "pending" until the condition has held for a duration, and `keep_firing_for` keeps an alert firing after the condition last held, to avoid flapping and false resolutions caused by missing data [12]. Alertmanager groups similar alerts into one notification, can inhibit notifications while other alerts are firing, and deduplicates [13].

### 2.6 Dead-man switches: how silence becomes trustworthy

Healthchecks.io inverts the polarity: the monitored job sends a ping on every run, the service stays quiet while pings arrive on time, and it alerts when one does not. It has explicit states (New, Up, Late, Down), a *period* and a *grace time*, and for cron-style schedules a check becomes late at the moment the wall clock matches the schedule and down after the grace time [15]. Appending `/start` and `/fail` or an exit code to the ping URL gives it run durations and explicit failures. With `/start`, the grace time also caps how long a run may take. Exit status 0 is success and every non-zero value is failure [15][16].

The same idea appears in two other places. The kube-prometheus **Watchdog** alert is deliberately always firing, and its runbook says that "if not firing then it should alert external systems that this alerting system is no longer working" [14]. Nagios Core's **freshness checking** exists "to ensure that host and service checks are being provided passively by external applications on a regular basis": if the age of the last result exceeds a threshold, the result is stale and Nagios forces an active check; the docs' example is a nightly backup with a 26-hour threshold that goes CRITICAL if no report arrives [17].

All three share one property: the absence of a signal is itself the signal, and the watcher lives outside the thing being watched. That is what we need for gates.

## 3. How Agent Tooling Handles Scheduled and Event-Triggered Runs

This section only states what the documentation says. Where a page was silent, that is noted.

| System | What starts a model run | Pre-model gate? | Source |
|---|---|---|---|
| GitHub Agentic Workflows | schedule, events, dispatch | Yes: `skip-if-match` / `skip-if-no-match`, custom pre-activation steps, scripted `noop` | [25][26] |
| Claude Code hooks | tool and session events | Hook exit code decides; `asyncRewake` wakes the model on exit 2 | [20] |
| Claude Code `/loop` and cron tools | timer inside a session | None: the prompt runs each time; the docs point to Monitor to avoid polling | [21][22] |
| Claude Code Monitor | each stdout line of a background script | The script is the filter; only emitted lines reach the model | [22] |
| Claude Code cloud scheduled tasks | schedule, API, GitHub event | GitHub triggers have field filters (author, labels, branch, draft, merged) | [24] |
| Claude Code channels | push from an MCP server | Server decides what to push | [23] |
| LangGraph cron (LangSmith Agent Server) | schedule | None documented: same input sent on every trigger | [27] |
| OpenClaw heartbeat (older design) | periodic agent turn | The model is the gate: it replies with an ack token that is suppressed | [28][29] |
| n8n, Zapier | trigger | Filter / IF nodes drop items before later steps | [30][31][32] |

### 3.1 GitHub Agentic Workflows: the closest published analogue

GitHub's agentic-workflow documentation is the most explicit source on the pattern. Its cost-management page says: "If a task can be solved using deterministic tools, use deterministic tools," and "The cheapest run is the one that never starts the agent." For simple GitHub-search conditions, `skip-if-match` and `skip-if-no-match` run in a low-cost pre-activation job. For arbitrary logic, a step writes a `noop` entry to `$GH_AW_SAFE_OUTPUTS`, after which "the harness exits before starting the AI engine, so no AI Credits are charged." The page's own example counts open issues with `gh issue list` and emits a noop if there are none [25].

Details that matter: skip-if-match has a `max` threshold (default 1) and skipped runs are reported as skipped, not failed [26]. The docs recommend preferring the built-in skip options because they also avoid scheduling the agent job at all [25]. They give typical timings of 10 to 30 seconds for the pre-activation job and 1 to 15 minutes for the agent job, plus per-run and per-day credit caps as a backstop [25]. Note the design choice that a skip is a distinct state, not "success," which avoids the Actions problem in section 2.4.

### 3.2 Claude Code: exit codes, wake-up hooks and Monitor

Claude Code hooks use the Unix contract directly: exit 0 is success (and "Claude never sees stderr from a hook that exits 0"), exit 2 is a blocking error whose stderr is fed to the model, and any other code is a non-blocking error, with the explicit caveat that exit 1 is "the conventional Unix failure code" but does not enforce policy [20]. Timeouts and missing scripts are non-blocking errors unless `onFailure` is set to block [20]. For our purposes the most relevant feature is `asyncRewake`: a command hook that "runs in the background and wakes Claude on exit code 2," with stderr (or stdout, if stderr is empty) shown to the model as a system reminder [20]. That is a script gate built into the product. Hook output injected as context is capped at 10,000 characters; longer output is saved to a file and the model receives the path plus a preview of up to 2,000 characters [20].

The scheduled-task docs for `/loop` describe a plain timer that re-runs a prompt: the scheduler checks every second, enqueues due prompts at low priority, and fires them between turns, not mid-response [21]. Recurring tasks expire after 30 days (7 days before v2.1.330), there is no catch-up for missed fires, and runs are jittered [21]. The same page notes that, where the Monitor tool is available, Claude may use it for a dynamic loop: it "runs a background script and streams each output line back, which avoids polling altogether and is often more token-efficient and responsive than re-running a prompt on an interval" [21]. The tools reference describes Monitor the same way, and adds that every watch has a deadline (5 minutes by default, at most 30) after which Claude gets one notice [22]. Monitor is an event-stream cousin of the exit-code gate: the script decides what to print, and printing is the wake-up.

Cloud scheduled tasks (formerly routines) add a different kind of gate. GitHub triggers can be filtered by author, title, body, branches, labels, draft and merged state so that only matching pull requests start a session, and the docs warn that the run status shows "how the session ended, not whether Claude completed the work your prompt describes" [24]. The same page documents hourly caps, with events beyond a cap dropped until the window resets [24], which is a reminder that a gate in front of a rate-limited resource also protects the cap.

### 3.3 LangGraph: scheduling without a gate

LangGraph's cron jobs take a schedule, an assistant and an input; on each trigger the server creates a thread and sends that input, and "this sends the same input to the thread every time" [27]. The docs warn: "it is very important to delete Cron jobs that are no longer useful. Otherwise you could rack up unwanted API charges to the LLM!" [27]. The page documents no conditional skip. That is a legitimate design (the platform runs graphs and a graph could begin with a deterministic node that returns early), but it shows that scheduling primitives and gating are separate concerns and the gate is the application's job.

### 3.4 OpenClaw heartbeats: the model as gate

OpenClaw's heartbeat is a useful contrast. A third-party guide describes the older design: the model receives a periodic turn, and the reply `HEARTBEAT_OK` is dropped if it is at the start or end and the rest is at most 300 characters; "each heartbeat is a full agent turn," and at the default 30-minute cadence "that is 48 turns a day per agent, before any automation jobs." The same guide reports that an isolated session cuts per-run prompt size from about 100K tokens to 2 to 5K [29]. The suppression hides the answer, not the cost. The current official documentation has retired that file-based design in favor of ordinary automation jobs: a check returns `NO_REPLY` when there is no visible update, and a job can skip a run whose scratch checklist is explicitly empty [28]. The direction of travel is toward doing less model work on a quiet tick.

### 3.5 Workflow tools: filter before the model

n8n's Filter node "omits the item from its output" if it does not meet the condition [30]; its production-AI playbook says to add an IF node right after normalization that checks for the minimum viable input, "start deterministic, add AI last," and "the AI suggests; the workflow decides" [31]. Zapier's Filter lets a Zap "only continue if the data from your app meets that condition" [32]; the page states that filters are available on paid plans and says nothing about whether filtered runs count toward task usage, so we make no billing claim. Anthropic's "Building Effective Agents" frames the general principle: workflows are "orchestrated through predefined code paths," agents let the model direct its own process, and "agentic systems often trade latency and cost for better task performance," so the authors recommend "finding the simplest solution possible, and only increasing complexity when needed" [33].

None of these sources ran a controlled study of gating, and this article cites none. What they provide is convergent design practice, and in GitHub's case, explicit timing and credit numbers.

## 4. Design Questions

### 4.1 The exit-code contract

A minimal contract for a script gate:

| Outcome | Meaning | Model woken? | What the model is told |
|---|---|---|---|
| exit 0 | Checked, nothing needs judgment | No | nothing |
| exit 1 | Something needs judgment | Yes | stdout evidence |
| exit 2 | Something needs judgment, more urgent | Yes | stdout evidence |
| any other code, signal, or timeout | The gate could not decide | Yes | "gate failure", exit code, stderr tail |

The first three rows are the contract as described in our own setup (0 is silent; 1 and 2 wake). The fourth row is the recommendation this research supports: **there is exactly one silent outcome**.

Why this shape:

- **Fail loud, not silent.** Nagios gives the check author UNKNOWN for "I could not tell," and Icinga says a timeout should end as UNKNOWN [1][2]. Kubernetes treats a probe timeout as a failure [7]. In a gate that decides whether a model is woken, "I could not tell" must not collapse into "nothing to do." The Claude Code hooks documentation shows the opposite default is easy to fall into: for most hook events, an exit code other than 0 or 2 is non-blocking and the action goes ahead [20]. That is the right trade-off for a pre-tool-use policy check, where failing closed would freeze the agent, and the wrong one for a gate whose silence is read as health.
- **Label gate failures differently from findings.** When the gate crashes, the model should not be told that the disk is full. It should be told the gate failed, with the exit code and the tail of stderr. Otherwise the agent investigates a condition that does not exist, or worse, reasons from an error message as if it were evidence. Nagios's UNKNOWN is separate from CRITICAL for the same reason.
- **Exit 0 must be earned.** Most failures happen on the quiet path. Bash's pipeline status is the last command's status unless `pipefail` is enabled [19], so `check | sort | head` can swallow the failure of `check`. A trailing `|| true` converts any error into silence. Use `set -euo pipefail`, validate that the gathered data is non-empty and well-formed before comparing it to a threshold (an empty `df` output is not "no disk problems"), and reach `exit 0` only at the bottom of the script after those checks.
- **Timeouts and the code namespace.** GNU `timeout` exits 124 when the command times out, 125 if `timeout` itself fails, 126 and 127 for "cannot be invoked" and "not found," and 137 for a KILL signal [18]. Those values collide with nothing in a 0/1/2 contract, which is convenient: the "any other code wakes the model as a gate failure" rule catches all of them with no per-code logic. If instead the contract were "non-zero except 3," the collisions would matter.
- **Why two non-zero codes?** In Nagios the difference between 1 and 2 is severity. For a gate, the minimal useful version is that both wake the model. A second code is justified only if the system uses it, for example to choose how loud the notification is or whether the wake interrupts or queues. Without that, it is complexity with no consumer.
- **The timeout belongs to the gate.** Nagios's guidelines expect plugins to enforce their own limit, and Healthchecks.io uses the grace time as a run-duration cap when a start signal was sent [1][15]. A gate that hangs holds a scheduler slot and, if the scheduler waits for it, blocks every later run; K8s's `concurrencyPolicy` exists for this case [6]. Use an explicit timeout, treat expiry as a gate failure, and let the dead-man switch catch the rest.

### 4.2 What the script passes to the model

On a wake, the script's stdout is the model's input. Treat it as an evidence packet:

- **Say why the model was woken, in the first line.** "disk-gate: 2 filesystems at or above 85%" is better than raw `df` output. This is the Nagios rule that a plugin should say whether a service is working or why not [1], but at a few hundred characters rather than 80.
- **Include the facts the model needs to avoid re-gathering them, and identifiers for the rest.** This is the context-engineering tradeoff Anthropic describes: pre-computed data is faster, and lightweight identifiers let the agent load more just in time, with hybrids often best [34]. For a PR poll, pass the PR number, title, author, what changed since last run and the review state, not the diff; the agent can fetch the diff if it decides to look.
- **Bound the size, and say when you truncated.** Claude Code caps hook-injected context at 10,000 characters and substitutes a file path and a 2,000-character preview beyond that [20], a reasonable shape to copy. Cap the number of items (the example below uses `head -n 20`) and print "and 37 more" so the model knows the list is partial. Unbounded output turns a cheap gate into the context flood it was meant to prevent.
- **Plain text with stable labels is enough.** The reader is a model. Key-value lines and one item per line are easy for both the model and a human skimming the log. JSON adds quoting failures for little benefit unless another program also consumes the output.
- **Separate evidence from instruction.** The script reports what it found. Whether the finding matters, and what to do, is the model's job. A script that prints "please restart the service" has smuggled judgment into code, and has also made the packet an instruction source, which raises the injection stakes if the gathered data includes text written by others (a feedback queue, PR titles). Treat gathered text from third parties as data, as the companion article on push-triggered sync argues for push payloads.

### 4.3 Idempotency and dedup: do not wake on the same fact twice

A condition that remains true on every run (the disk stays at 91% for a week) wakes the model every 15 minutes unless the gate remembers. Options, from simple to elaborate:

1. **Wake on transition.** Keep a small state file; wake only when the set of offending items changes. The example script stores a fingerprint of the offending filesystems.
2. **Re-notify on a schedule.** Same fingerprint, but wake again after an interval (6 hours in the example) so that "handled but not resolved" does not stay invisible forever. Prometheus separates the two concerns explicitly: `for` delays firing until the condition has held, and Alertmanager handles deduplication, grouping and inhibition downstream [12][13].
3. **Clear on recovery.** When the condition returns to normal, delete the state, so a recurrence wakes the model again. Prometheus's `keep_firing_for` addresses the inverse problem (flapping and false resolutions from missing data) by holding the alert open for a while after the condition clears [12]. A gate that flaps around its threshold needs hysteresis in the same spirit: wake at 85%, clear at 80%.
4. **Debounce transient failures where the cost of delay is low.** Kubernetes uses consecutive-failure thresholds [7]. For a network keep-alive, require two consecutive failures. For a disk, do not wait.

Two subtleties. First, **when to record the state.** If you write the fingerprint before the agent has taken delivery and the delivery fails, the wake is lost and the dedup will suppress it until the re-notify interval. If you write it after, a crash between delivery and write produces a duplicate wake. Prefer at-least-once (record after delivery, tolerate duplicates) and make the agent's handling idempotent, which is the advice Kubernetes gives for CronJobs [6], and the same posture as the dedup-by-id and single-flight advice in the companion push-sync article. Second, **overlapping runs.** If the gate takes longer than its interval, two copies may run and race on the state file. Use a lock or a single-flight policy; CronJob's `Forbid` is the reference behavior (skip, do not queue) [6]. Claude Code's scheduler does the equivalent by coalescing missed fires into one when the session becomes idle [21].

### 4.4 Staleness: a broken gate must not look like "all fine"

Prompt-based tasks failed visibly: the agent said something odd or nothing arrived. Gated tasks fail silently by construction, because quiet is the success case. The prior art is unambiguous about the remedy [14][15][17]:

- **Ping on every completed run, including the quiet ones.** The example script calls a heartbeat URL on the exit-0 paths as well as before the wake. A Healthchecks.io-style service alerts when the ping is overdue past period plus grace [15].
- **Put the watcher outside the thing watched.** Watchdog alerts only help if something external notices their absence [14]. A heartbeat consumed by the same agent or scheduler that may have died proves nothing.
- **Alert on the absence, route it to a place that can reach a human or a model that is awake.** The dead-man alert is itself a wake-up. It is rare by design, and it is the one case where waking the model for "nothing happened" is correct.
- **Record last-run time and last exit code per task.** Nagios freshness checking is this idea: compare the age of the last result to a threshold [17]. A "gate inventory" that lists each task, its expected interval, last run and last code lets one cheap script (or one cheap model glance per day) spot tasks that stopped.
- **Expect the scheduler itself to go quiet.** GitHub documents scheduled workflows being disabled after 60 days of repository inactivity and queued jobs being dropped under load [9]. Claude Code's recurring tasks expire after 30 days and are not restored for missed runs [21]. Whatever scheduler you use has such limits, and the dead-man switch is what makes them visible.
- **Test it by breaking it.** Kill the gate once, and confirm the dead-man alert arrives. The same applies to a Watchdog: break the thing it watches and confirm the alert fires [14].

### 4.5 Where the threshold logic belongs

The principle says the script gathers what code can determine and the model judges. The hard part is drawing the line.

**Belongs in the script:** facts with a definition. Disk usage percentage, queue length, age of the oldest item, whether a commit exists that the local branch lacks, whether a process answers a ping, whether a new release tag appeared. These are deterministic, testable with fixtures, and cost nothing to run.

**Belongs in the model:** interpretation. Is this growth expected given what the agent knows is running? Is this feedback item a duplicate of one it handled yesterday? Does this PR need review now or can it wait? These depend on context, wording and history that the script lacks.

**The gray zone is where the risk concentrates.** A numeric threshold is judgment in disguise: "85% is bad" encodes knowledge about the machine. A regex over a feedback queue that wakes the model only for items containing "error" encodes a belief about what matters. When code decides, mistakes are invisible: the model never sees what the gate suppressed. Some guidance, offered as engineering judgment and not as a published result:

- **Bias toward waking.** Set thresholds so the gate over-wakes slightly. A false wake costs one turn; a false silence costs the problem. Prometheus's guidance to allow slack for small blips [10] is a counterweight: do not over-tune in either direction, but on the first migration, err loud.
- **Gate on simple, objective predicates (changed, new, over a number, older than).** Avoid semantic predicates (looks suspicious, seems important) in code. If the question really is semantic, the right gate is "is there anything new?", then let the model decide.
- **Keep thresholds in one visible place per script** and name them. The model can then read the script when it wonders why it was or was not woken.
- **Let the model tune the gate.** The agent can propose a new threshold from what it sees after a wake ("this fires every day and I always dismiss it"), through whatever review path changes the script. The loop closes only if wakes carry enough information for that, which is a further argument for evidence packets (section 4.2).
- **Sample the quiet runs.** Occasionally (weekly, say) run the evidence-gathering part of a gate in "verbose" mode and let the model skim what it would have suppressed. This is the same recall check the companion article proposes for blockers: measure what the cheap step misses, since the cheap step cannot report its own false negatives.

### 4.6 Migration: one task at a time

Converting a dozen prompt-based tasks at once makes any regression hard to attribute. A practical order:

1. **Start with the task whose answer is almost always "nothing" and whose check is a plain command** (a disk check, a keep-alive, a repository sync that either fast-forwards or does not). These have the best savings and the least judgment to mis-encode.
2. **Write the script from the old prompt's own instructions.** The prompt already states the condition ("if any filesystem is above 85%..."); the script is that sentence in code. Keep the model's follow-up prompt for the wake path.
3. **Run old and new side by side for a few cycles.** The prompt-based task is the reference; the script should wake whenever the model would have found something. Disagreements are the useful output: each one is a gate bug or a prompt that was over-reporting.
4. **Read the first real wake-ups closely.** Check that the packet is sufficient (the agent did not need to re-gather), bounded, and correctly labelled.
5. **Verify the quiet path positively.** Confirm the heartbeat arrives, last-run time advances, and a deliberately induced condition (fill a scratch filesystem, add a test item to a queue) does wake the model. Verification of "nothing happened" needs an induced event, or it verifies nothing.
6. **Convert the next task.** Leave judgment-heavy tasks as prompts for now (see section 6).
7. **Keep the old prompt around for rollback** until the dead-man switch has been exercised once.

The tasks in our own setting sort naturally. Disk checks, keep-alive pings and repository syncs are pure facts. A feedback-queue check and PR-review polling reduce to "is there anything new since last run?", with the judgment about what to do remaining with the agent. A release tracker is "did a new version appear?" against a stored last-seen value. All of them have a dedup story (last-seen id or fingerprint).

### 4.7 Cost and attention: what the sources support

No source we found measures savings from gating agent schedules in general. What can be said, with sources:

- A quiet gate run is a shell script. GitHub reports pre-activation at about 10 to 30 seconds and agent jobs at 1 to 15 minutes, plus a default per-workflow-run cap of 1000 AI Credits and 5000 per workflow per day, where 1 AIC is $0.01 [25].
- Frequency is the lever. GitHub: "The primary cost lever for most workflows is how often they run" [25]. OpenClaw's guide: 48 turns per day per agent at the default 30-minute heartbeat [29].
- Cold caches matter for slow polls: 1.25 times base input for a 5-minute cache write, 0.1 times for a read, and a 5-minute default lifetime that each use refreshes [35].

An illustrative calculation (hypothetical inputs, not a measurement): suppose 10 recurring tasks each run every 30 minutes (480 runs per day), each model turn carries a 10,000-token prefix, the cache is cold at that cadence, and input is priced at the documentation's Opus-class example of $5 per million tokens, so a 5-minute cache write is $6.25 per million [35]. Then input alone is 480 × 10,000 = 4.8 million tokens, about $30 per day, before output, tool results and the extra context they leave behind. If 2% of runs need judgment, a gated version wakes the model about 10 times a day, about $0.60. The scripts themselves cost a few seconds of CPU. Change any assumption (shorter prefix, warm cache, cheaper model) and the dollar figure moves a lot, but the ratio is set by the fraction of quiet runs, which is why the best candidates are tasks that are quiet 95% of the time or more. The attention saving does not fit in a formula: 470 fewer "all fine" turns per day is 470 fewer entries competing for the agent's context.

## 5. Failure Modes and Trade-offs

| Failure mode | How it happens | Mitigation |
|---|---|---|
| Silent gate death | Script stops running (scheduler disabled, crontab lost, host off); quiet looks like fine | External dead-man heartbeat on every completed run; last-run inventory [14][15][17] |
| False "OK" from masked errors | Pipeline swallows a failure; `|| true`; empty input compared to a threshold | `set -euo pipefail` [19]; validate data before comparing; exit 0 only at the end |
| Skipped treated as success | Broken condition skips every run and the system reports green [8] | Distinguish "skipped" from "ran and found nothing"; heartbeat only on actual completion |
| Crash looks like a finding | Exit 1 from a crash is read by the model as "condition detected" | Wrapper or contract that labels non-0/1/2 and crash output as gate failure; include stderr |
| Gate hangs | Network call without timeout blocks the slot and every later run [1][6] | Explicit timeout inside the script; single-flight; timeout expiry wakes as gate failure |
| Alert storms | Condition stays true and wakes the model every run | Fingerprint dedup with re-notify interval; hysteresis [12] |
| Lost wake | State recorded before delivery; delivery fails; dedup suppresses retries | Record after delivery; accept duplicates; idempotent handling [6] |
| Brittle judgment in code | Regex or magic number encodes a belief that stops being true | Gate on objective predicates; bias toward waking; thresholds named and visible; sample quiet runs |
| Evidence flood | Unbounded output on wake fills the context the gate was meant to protect | Cap items and bytes; say when truncated [20] |
| Untrusted text in the packet | Gathered feedback or PR text contains instructions | Treat as data; label its source; the script reports, the model decides |
| Evidence not enough | Model must re-gather everything, costing the turns the gate saved | Review the first real wake packets; include facts plus identifiers [34] |
| Scheduler limits | Expiry, drops, disabling [9][21] | Dead-man switch covers scheduler and script alike |
| Maintenance burden | N scripts, each with thresholds, state files and tests | One shared wrapper for timeout, heartbeat, state and labelling; keep scripts short |
| Over-gating | Judgment-heavy work forced into a brittle predicate | Leave it as a prompt (section 6) |

The trade-off underneath all of these: a prompt-based task spends tokens for robustness, because the model notices odd situations the author did not anticipate. A script gate spends engineering effort for efficiency and accepts that the script sees only what its author thought to look at. The mitigations above are ways of buying robustness back cheaply.

## 6. When Not to Gate

- **Inputs are unstructured and meaning is the question.** An inbox, a free-text feedback queue where "is there anything that matters?" has no objective predicate. The right gate may be only "anything new since last run?", and that is already most of the saving.
- **The task is the model's job.** A daily digest or a periodic reflection is not a check; it is the work.
- **The check is cheap and rare.** A weekly task costing one turn does not need a script. The migration has a cost too, and the saving scales with frequency times quiet fraction.
- **An event is available.** If the source can push, a hint-triggered sync with a backstop poll is better than a tight poll with a gate; see the companion article *Push as a Hint, Not a Message*. Gates are for sources you have to poll. Claude Code's Monitor and Channels are the product versions of the same preference for events over timers [21][22][23].
- **The gate would need the model to decide.** If writing the script means calling the LLM to decide whether to call the LLM, the second call is the gate and it should be the cheap one: a small, fast model call with a narrow prompt is a legitimate pre-filter, but it is a different design with its own recall problem, and this article does not evaluate it.

## 7. A Practical Checklist

**Contract**
- [ ] Exit 0 is the only silent outcome; 1 and 2 wake with evidence; everything else (crash, timeout, signal, unknown code) wakes as "gate failure" with the exit code and stderr tail.
- [ ] `set -euo pipefail`; no `|| true` on the checking path; input validated before comparison; `exit 0` only at the end.
- [ ] Explicit timeout in or around the script; single-flight or lock.

**Evidence**
- [ ] First line says why the model was woken.
- [ ] Facts needed to decide, plus identifiers for anything larger; capped by items and bytes; truncation stated.
- [ ] Third-party text labelled as data; the script reports, it does not instruct.

**Dedup**
- [ ] State keyed on a fingerprint of the condition; wake on change; re-notify after a stated interval; clear on recovery; hysteresis for flapping values.
- [ ] State recorded after successful delivery; handling idempotent.

**Staleness**
- [ ] External dead-man heartbeat on every completed run, quiet or not, with period and grace set per task.
- [ ] Last-run time and last exit code recorded per task; scheduler expiry or disabling covered by the same heartbeat.
- [ ] Dead-man alert tested by breaking the gate once.

**Thresholds**
- [ ] Numeric and objective predicates in the script, named and visible; interpretation in the model.
- [ ] Biased toward waking on first rollout; quiet runs sampled periodically for missed cases.

**Migration**
- [ ] One task at a time, starting with high-frequency, low-judgment tasks.
- [ ] Old prompt and new gate run side by side for a few cycles; disagreements reviewed.
- [ ] First real wakes read in full; quiet path verified with an induced condition.
- [ ] Old prompt retained for rollback until the dead-man switch has fired once in a test.

## Conclusion

Operations engineering has long separated detection from response: a cheap, deterministic check runs often and speaks only when something is wrong, and a more expensive responder acts on what it says. Agent frameworks are rediscovering that split in their own vocabulary (pre-activation jobs, `noop` outputs, hook exit codes, monitors, filters), and the strongest documented statement is also the simplest: the cheapest run is the one that never starts the agent. For an always-on agent with many recurring chores, script gates give back tokens, context and cadence. What they take is the safety net a prompt provides, which is that a model reading "all fine" at least looks. The design therefore has to earn its silence: one silent exit code, loud failure for everything else, bounded evidence on wake, dedup that remembers, and an external dead-man switch that notices when the gate itself has gone quiet. Judgment stays where it belongs, with the model, and the script's job is to decide when to ask for it.

## References

1. Nagios Plugins. [Plugin Development Guidelines](https://nagios-plugins.org/doc/guidelines.html) (return codes, output, timeouts).
2. Icinga. [Icinga 2 Service Monitoring: Plugin API](https://icinga.com/docs/icinga-2/latest/doc/05-service-monitoring/) (exit codes, UNKNOWN, timeouts).
3. [crontab(5), Linux manual page](https://man7.org/linux/man-pages/man5/crontab.5.html) (MAILTO).
4. The Open Group. [crontab, POSIX.1-2017](https://pubs.opengroup.org/onlinepubs/9699919799/utilities/crontab.html) (unredirected output is mailed to the user).
5. [chronic(1), moreutils](https://manpages.debian.org/testing/moreutils/chronic.1.en.html).
6. Kubernetes. [CronJob](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/) (concurrencyPolicy, startingDeadlineSeconds, missed schedules, idempotency).
7. Kubernetes. [Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/).
8. GitHub Docs. [Using conditions to control job execution](https://docs.github.com/en/actions/using-jobs/using-conditions-to-control-job-execution).
9. GitHub Docs. [Events that trigger workflows: schedule](https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows).
10. Prometheus. [Alerting practices](https://prometheus.io/docs/practices/alerting/).
11. Google. [Site Reliability Engineering, Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/).
12. Prometheus. [Alerting rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/) (`for`, `keep_firing_for`).
13. Prometheus. [Alertmanager overview](https://prometheus.io/docs/alerting/latest/alertmanager/).
14. Prometheus Operator runbooks. [Watchdog](https://runbooks.prometheus-operator.dev/runbooks/general/watchdog/).
15. Healthchecks.io. [Documentation: how the dead man's switch works](https://healthchecks.io/docs/).
16. Healthchecks.io. [Signaling failures](https://healthchecks.io/docs/signaling_failures/).
17. Nagios Core. [Service and host freshness checks](https://assets.nagios.com/downloads/nagioscore/docs/nagioscore/4/en/freshness.html).
18. GNU Coreutils. [timeout invocation](https://www.gnu.org/software/coreutils/manual/html_node/timeout-invocation.html) (exit statuses 124, 125, 126, 127, 137).
19. GNU Bash Reference Manual. [Pipelines](https://www.gnu.org/software/bash/manual/html_node/Pipelines.html) (pipeline status, `pipefail`).
20. Anthropic. [Claude Code hooks reference](https://code.claude.com/docs/en/hooks) (exit codes, `asyncRewake`, context caps).
21. Anthropic. [Claude Code: Run prompts on a schedule](https://code.claude.com/docs/en/scheduled-tasks) (`/loop`, cron tools, jitter, expiry, limitations).
22. Anthropic. [Claude Code tools reference: Monitor tool](https://code.claude.com/docs/en/tools-reference).
23. Anthropic. [Claude Code: Push events into a running session with channels](https://code.claude.com/docs/en/channels).
24. Anthropic. [Claude Code: Automate work with scheduled tasks (cloud)](https://code.claude.com/docs/en/routines) (GitHub triggers and filters, hourly limits, run status).
25. GitHub. [GitHub Agentic Workflows: Cost Management](https://github.github.com/gh-aw/reference/cost-management/).
26. GitHub. [GitHub Agentic Workflows: Triggers](https://github.github.com/gh-aw/reference/triggers/) (`skip-if-match`, pre-activation).
27. LangChain. [Use cron jobs (LangSmith Agent Server / LangGraph Platform)](https://docs.langchain.com/langgraph-platform/cron-jobs).
28. OpenClaw. [Heartbeat / automation migration guide](https://docs.openclaw.ai/gateway/heartbeat) (`NO_REPLY`, empty-scratch skip). The page redirects older heartbeat settings to automation jobs.
29. ClawDocs. [Heartbeat Guide](https://clawdocs.org/guides/heartbeat) (third-party documentation of the legacy heartbeat: ack token, 48 turns per day, isolated session token figures).
30. n8n. [Filter node](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.filter/).
31. n8n. [Production AI Playbook: Deterministic Steps and AI Steps](https://blog.n8n.io/production-ai-playbook-deterministic-steps-ai-steps/).
32. Zapier. [Add conditions to Zaps with Filter](https://help.zapier.com/hc/en-us/articles/8496276332557-Add-conditions-to-Zaps-with-Filter).
33. Anthropic. [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) (Dec 2024).
34. Anthropic. [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents).
35. Anthropic. [Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) (5-minute lifetime, write and read multipliers).

Companion articles in this section: *Find Candidates with Code, Judge with the Model* (2026-11-28) and *Push as a Hint, Not a Message* (2026-11-29).
