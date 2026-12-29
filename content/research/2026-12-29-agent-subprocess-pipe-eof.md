---
date: "2026-12-29"
time: "09:00"
title: "Why an Agent Can Still Be Waiting After a Command Exits"
description: "A one-second shell experiment shows how inherited stderr delays a tool result, how to distinguish it from a blocked writer, and when to stop collecting output."
tags: ["research", "ai-agents", "nodejs", "subprocesses", "streams"]
---

## Executive Summary

A shell prints `ready` and exits with code 0. A second later, the agent running it receives one more line of diagnostics. If the agent returned its result at exit, the model missed that line. If it waited for every stream to finish, a silent background worker could have held the turn open indefinitely.

A command runner needs to answer two questions separately. **What happened to the process it launched?** And **how much of the output did it collect?** The difference matters when an agent decides whether to retry a command that may already have changed something.

## A command that finishes twice

Save this as `observe.cjs` and run `node observe.cjs` on Linux with Node.js and a POSIX shell. The shell starts a background job, prints a status line and exits. The background job waits one second before writing to standard error.

```js
const { spawn } = require('node:child_process')
const start = performance.now()
function log(event, detail = '') {
  console.log(Math.round(performance.now() - start), event, detail)
}

const child = spawn('sh', ['-c', '(sleep 1; echo late >&2) > /dev/null & echo ready'])
child.stdout.on('data', chunk => log('out', chunk.toString().trim()))
child.stderr.on('data', chunk => log('err', chunk.toString().trim()))
child.stdout.on('end', () => log('stdout EOF'))
child.stderr.on('end', () => log('stderr EOF'))
child.on('exit', code => log('exit', code))
child.on('close', code => log('close', code))
```

Here is one run on Linux with Node.js 24.23.0. The first column is elapsed milliseconds. The order of events a few milliseconds apart can vary.

```text
2 out ready
3 exit 0
3 stdout EOF
1003 err late
1003 stderr EOF
1003 close 0
```

The shell is the direct child that Node tracks. The background job has its own copy of the shell's standard error descriptor. Redirecting its standard output to `/dev/null` lets the agent finish reading stdout promptly. The job can still write to stderr after the shell exits.

Node's [child process event documentation](https://nodejs.org/api/child_process.html#event-close) explains the gap. The [exit event](https://nodejs.org/api/child_process.html#event-exit) reports the direct child's termination. The child object's `close` event waits for both process termination and closure of its standard I/O streams. The example listens to each readable stream's `end` event so we can see which one held up completion.

## Change only the redirection

Keep the test harness and replace the redirection after the closing parenthesis. These three runs used the same one-second background job.

- `> /dev/null` left stderr connected. The runner received `late` on stderr and observed `close` at 1,003 ms.
- `> /dev/null 2>&1` sent both streams to the discard device. The runner observed `close` at 3 ms and received no diagnostic.
- `2>&1 > /dev/null` moved the delay to stdout. The runner received `late` on stdout and observed `close` at 1,003 ms.

Read the [shell redirections](https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html#tag_19_07) from left to right. In the second run, descriptor 1 already points at the discard device when descriptor 2 copies it. In the third, descriptor 2 takes a copy of the original stdout first. Changing descriptor 1 afterward leaves that copy intact. The runner now waits on stdout for a message the job wrote to stderr.

The second run also shows why a quick `close` tells us so little about background work. The job still has a second of sleeping to do. It simply has no remaining connection to either captured output stream.

To reproduce a completely quiet delay, replace the entire background command with `sleep 1 > /dev/null & echo ready`. The sleeper never writes a diagnostic. Holding stderr open is enough.

## Two reasons a tool can look stuck

For a Linux pipe, a reader that has consumed all available bytes sees end-of-file (EOF) once the last write descriptor closes. An empty pipe with a writer still attached can sit idle. At the opposite extreme, a full pipe can block a writer until the reader makes room. The [Linux pipe manual](https://man7.org/linux/man-pages/man7/pipe.7.html) describes both cases. Node also documents a portability detail in [its stdio options](https://nodejs.org/api/child_process.html#optionsstdio). The endpoints it calls pipes can use a different underlying transport. The experiment relies on the observable stream events.

These two failures call for different investigations.

- **The direct child has exited, but one stream is still open.** Record the end of each stream separately. Check whether a helper inherited the open stream. Redirect just that helper's descriptors in a controlled run and watch whether the delay moves or disappears.
- **The direct child is still running and output stopped at the preview limit.** Check whether the runner stopped reading when it had enough text for the model. A blocked write can keep the child from reaching exit. A timer that starts at exit will never fire in this case.

An agent that keeps the first 64 KiB of output can continue reading both streams and counting discarded bytes. That bounds the stored preview while allowing the command to make progress. A command that emits unlimited data still needs a runtime or output budget. If a result must contain valid JSON, treat a truncated preview as incomplete input to the parser.

## What to return when time runs out

For a foreground tool, I would start draining both streams at launch and enforce a deadline for the command itself. Once the direct child exits, I would allow a separate, fixed interval for the remaining output. New bytes during this interval should leave the deadline in place. A helper that prints a progress dot every few seconds could otherwise extend the turn forever.

Suppose the runner gives the example 250 ms after exit. It could return this result before the delayed diagnostic arrives.

```text
Shell exited with code 0.
stdout reached EOF. Captured "ready".
stderr was still open when capture stopped. Later output may be missing.
```

This is a proposed reporting policy. The sample program above waits for natural closure. A runner implementing the cutoff must remember which streams it closed itself. Otherwise a subsequent `close` can erase the distinction between observed EOF and abandoned capture. Closing the last reader of a Linux pipe can also cause a later write to raise `SIGPIPE` or fail with `EPIPE`. For a service intended to outlive the shell, give it a separate log destination and check readiness through the service itself.

Go has a useful precedent in [os/exec.Cmd.WaitDelay](https://pkg.go.dev/os/exec#Cmd). When the command manages I/O copying, a positive delay starts at the earlier of context cancellation or `Wait` observing process exit. If the timer forces pipes closed after an otherwise successful exit and no cancellation call occurred, the caller can receive [ErrWaitDelay](https://pkg.go.dev/os/exec#ErrWaitDelay). The [implementation](https://go.dev/src/os/exec/exec.go) waits for the copy routines to finish, so a destination stuck inside its own write still needs its own timeout.

For an agent, the next action depends on what the missing output was meant to prove. If the command created a ticket and printed its ID, look up the ticket using an existing request reference before trying again. If it launched a preview server, check the expected endpoint. Keeping the exit status and the missing evidence separate gives the model enough information to choose that check.
