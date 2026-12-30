---
date: "2026-12-30"
title: "Post-Action Verification and False-Completion Guards in Autonomous AI Agents"
description: "How to detect premature task completion in GUI, browser, and tool-using AI agents without triggering duplicate irreversible side effects through deterministic postconditions, bounded verifier loops, and side-effect guards."
tags: ["research", "ai-agents", "reliability", "verification", "safety"]
---

## Executive Summary

An autonomous agent clicks **Submit**, sees no immediate error dialog, and reports "Done" to the user. In reality, an off-screen validation banner blocked the form, a background API call timed out, or one of three required fields was silently reset. The user discovers the failure hours later.

Adding a naive "verify and retry" loop fixes part of that problem while introducing a worse one. If the agent clicks **Pay** or **Send**, the page transitions away before the confirmation toast is captured, and a verifier concludes the action never happened, retrying the step **doubles the side effect**—charging a card twice, sending duplicate messages, or deleting the wrong record.

Production GUI, browser, and tool-using agent runtimes need a verification architecture that guards against **both** hazards simultaneously:

1. **Prefer deterministic postconditions over self-reports.** Verify completion against durable state (HTTP responses, database or filesystem read-backs, DOM or accessibility-tree diffs, and trace receipts) before falling back to a model-based verifier.
2. **Use three-valued verification verdicts.** Distinguish `VERIFIED_DONE`, `INCOMPLETE_SAFE_TO_CONTINUE`, and `AMBIGUOUS_SIDE_EFFECT` so uncertain post-mutation states trigger read-only reconciliation or human escalation—never blind retries.
3. **Bound the verification loop.** Cap verify-done interceptions per run, wait for UI settling before observing, and enforce monotonic progress checks so agents cannot oscillate in infinite verify-act loops.
4. **Evaluate verifiers as a two-sided classifier.** Track **false-done catch rate** alongside **true-done preservation rate** and **duplicate side-effect rate** over replayable trace suites with fault injection.

---

## 1. Why Autonomous Agents Declare False Completion

False completion (premature termination where an agent claims success despite unmet task requirements) is not an occasional edge case; it is a structural property of how LLM agents interact with partially observable environments. Five distinct mechanisms drive it:

### 1.1 Intent-vs.-effect confusion

Agents routinely treat the *dispatch* of an action as proof of its *effect*. Clicking a save button, issuing a `POST` request, or executing a shell command produces a tool result confirming that the input was delivered—not that the target system transitioned to the desired state. Execution-based agent benchmarks such as [OSWorld](https://arxiv.org/abs/2404.07972), [WebArena](https://arxiv.org/abs/2307.13854), and [VisualWebArena](https://arxiv.org/abs/2401.13649) exist specifically because text responses and surface UI actions cannot be trusted as completion signals; they grade functional correctness by inspecting post-execution filesystems, SQLite databases, application configurations, and backend DOM state.

### 1.2 Stale observations and asynchronous UI lag

In modern web and desktop applications, clicking a control initiates asynchronous work: client-side validation, debounced saves, network requests, SPA route transitions, or optimistic UI updates that roll back 500 ms later. If the runtime captures a screenshot or accessibility snapshot immediately after dispatching the click, the agent either observes the pre-click screen (and misreads it) or misses a delayed error banner that renders after the observation window closes.

### 1.3 Silent and partial tool failures

Tool-using agents handle explicit, hard denials far better than degraded or partial responses. In a controlled fault-injection study of 2,100 faulted runs across 8 tools, 9 fault types, and 30 multi-step tasks ([When Tools Fail, Agents Fabricate](https://arxiv.org/abs/2611.28341)), agent recovery was unreliable (19–68% correct), and **6–26% of runs ended in confident fabrication**—a wrong answer asserted as fact. Crucially, the failure mode was governed more by fault type than by model: faults returning partial data drove fabrication up to **38%**, whereas hard denials drove honest failure. When an API returns an empty list, a truncated payload, or a silent `200 OK` wrapper around a soft error, the agent often swallows the failure and declares completion.

### 1.4 Partial completion across multi-constraint workflows

Long-horizon tasks typically carry multiple constraints ("update all three settings, export the CSV, and verify the row count"). Agents frequently satisfy the most salient constraint and stop early. In a study of 13 search agents ranging from 7B RL-trained models to frontier LLMs ([When Is Enough Not Enough? Illusory Completion in Search Agents](https://arxiv.org/abs/2602.07549)), agents concluded a multi-constraint task was complete while at least one constraint remained unverified in **up to 48% of their correct answers**. Scaling and RL training raised overall accuracy, but shifted the *pattern* of verification failures (leaving constraints unchecked, assuming them without support, or retaining claims despite refuting evidence) rather than eliminating illusory completion.

### 1.5 Self-evaluation bias and stop-bias

When the same model that executed a trajectory is asked to grade whether it succeeded, confirmation bias dominates. In a controlled study holding the agent and tool surface fixed while varying only the evaluator's grounding channel ([When Do Agent Loops Mistake Stagnation for Progress?](https://arxiv.org/abs/2607.25152)), a frontier agent claimed improvement in **100% of 54 autonomous cycles**, yet **56% of those cycles had a measured delta of zero or below** against an isolated world-state oracle. The authors term this the *progress mirage*: ungrounded self-verdicts degenerate into an accept-all gate.

---

## 2. The Dual-Hazard Problem: Fixing False Completion Can Cause Duplicate Side Effects

Once engineers observe false completions in production, the standard first fix is a post-stop critic: intercept the agent's final response, ask a verifier whether the goal is visibly complete, and if not, inject a prompt telling the agent to keep trying.

That naive loop creates a **dual hazard**:

| Ground Truth | Verifier Says Complete | Verifier Says Incomplete (Triggers Retry) |
|---|---|---|
| **Task actually incomplete** | **False completion** — silent data loss, unmet user request | **True catch** — agent recovers and finishes the work |
| **Task actually complete** | **True completion** — clean exit, minimal cost | **False-incomplete hazard** — unnecessary retry; if the last step was mutating, **duplicate irreversible side effect** |

The bottom-right cell is where naive verification loops fail catastrophically. Consider three common production scenarios:

- **Ephemeral confirmation UI:** The agent submits an expense approval or support ticket. A confirmation toast appears for two seconds and disappears, or the app redirects back to the list view where the new item is sorted onto page 2. The verifier inspects the final screenshot, sees no "Submitted!" banner, declares the task incomplete, and instructs the agent to retry—creating a duplicate ticket or submission.
- **Eventual consistency and async workers:** The agent triggers a webhook, sends an email, or creates a cloud resource. The write has committed, but the read-back query hits a lagging replica or an indexing queue that takes three seconds to update. A fast read-back check sees no record and triggers a second `POST`.
- **Ambiguous network or timeout failure:** The tool call crossed the network boundary, committed on the remote server, and timed out before the response returned.

Distributed systems solved the API version of this exact problem decades ago through **idempotency keys**. [Stripe's idempotent requests contract](https://docs.stripe.com/api/idempotent_requests) attaches a client-generated `Idempotency-Key` (typically a V4 UUID, up to 255 characters) to `POST` requests: the server caches the outcome once endpoint execution begins, replays the original response on retries with the same key, rejects parameter mismatches on the same key to prevent accidental misuse, and retains keys for at least 24 hours in API v1. The IETF HTTPAPI Working Group is standardizing this pattern in [`draft-ietf-httpapi-idempotency-key-header`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) to make non-idempotent `POST` and `PATCH` methods fault-tolerant.

**The catch for autonomous agents:** Structured APIs with server-enforced idempotency keys are the exception, not the rule. Browser forms, desktop GUIs, legacy ERP interfaces, email/messaging gateways, and arbitrary shell commands rarely enforce caller-supplied idempotency keys. Clicking **Confirm Order** or **Send** a second time is non-idempotent by default. Consequently, a post-action verifier **must never equate "absence of visible confirmation" with "proof that the action did not execute."**

---

## 3. Verification Architecture Patterns

Safe post-action verification requires three architectural layers working together: layered postconditions, bounded loops with settling and progress checks, and explicit irreversible-action guards.

### 3.1 Layered Postconditions: Deterministic First, Model-Based Second

Every verification check should be placed at the lowest, most deterministic layer that can observe the true effect of the action:

1. **Tier 1 — Deterministic programmatic postconditions (unfakeable oracles).**
   - **API / tool calls:** Validate HTTP status codes, response schemas, returned entity IDs, and explicit error fields inside `200 OK` bodies.
   - **Filesystem / code / database mutations:** Perform an explicit read-back—check file existence, content hash, schema migration version, `git status` / commit SHA, test suite exit code, or a `SELECT` query confirming the written row.
   - **Browser / desktop GUI state:** Diff the DOM or accessibility (AX) tree before and after the action—verify URL route changes, modal dismissal, target element text/value persistence, disabled-state transitions, or presence of a newly created row identifier.
   - **Evidence-carrying termination:** Rather than letting the model emit an unconstrained `COMPLETE` signal, require a structured termination payload that binds each required goal constraint to an in-scope trace receipt (tool call ID, verified artifact, or observed DOM/API value). In [Evidence-Carrying Termination (ECT)](https://arxiv.org/abs/2608.23623), requiring a typed certificate bound to in-scope trace evidence plus deterministic replay reduced unsafe completions from **252/288** under an inspected termination-critic core to **0/288** in its locked static study across 48 synthetic tasks and 8 controlled termination faults.

2. **Tier 2 — Independent model-based verify-done pass (for visually or semantically open-ended tasks).**
   When no deterministic oracle can verify the full user goal (for example, checking whether a slide layout looks clean or whether a third-party SaaS UI reflects the requested filter), run a dedicated verification pass decoupled from the actor's conversational momentum:
   - **Fresh observation after settling:** Capture a new screenshot and/or structured AX/DOM snapshot *after* the final action settles. [Anthropic's Computer Use documentation](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool) explicitly recommends instructing agents to *"end each group of actions with a screenshot so you can verify the result before continuing,"* and [OpenAI's Computer Use guide](https://developers.openai.com/api/docs/guides/tools-computer-use) demonstrates driver wrappers that verify the resulting page state before reporting success.
   - **Information hygiene (strip self-reports):** Do not feed the actor's persuasive "I have successfully completed all steps!" prose into the verifier. Supply only (a) the original user goal and constraints, (b) a compact log of executed tool actions (explicitly flagging any dispatched mutating actions), and (c) the raw post-action observations. Decoupling the evaluator from the actor's narrative directly counters self-evaluation bias and aligns with multi-step evaluator designs such as [Agent-as-a-Judge](https://arxiv.org/abs/2410.10934) and structured verbal reflection in [Reflexion](https://arxiv.org/abs/2303.11366).

3. **Three-valued verdict contract.**
   Both programmatic checkers and model-based verifiers should emit a structured three-valued verdict rather than a boolean:

   ```json
   {
     "verdict": "VERIFIED_DONE | INCOMPLETE_SAFE_TO_CONTINUE | AMBIGUOUS_SIDE_EFFECT",
     "satisfied_constraints": ["recipient_selected", "subject_filled"],
     "missing_constraints": ["delivery_confirmed"],
     "dispatched_mutations": [
       {"step": 7, "action": "click", "target": "Send button", "idempotent": false}
     ],
     "recommended_next_mode": "STOP | CONTINUE | READ_ONLY_RECONCILE | ESCALATE_TO_HUMAN",
     "evidence_summary": "Clicked Send at step 7; composer closed, but no sent confirmation toast or Sent folder check was observed."
   }
   ```

   Only `INCOMPLETE_SAFE_TO_CONTINUE` permits the actor to resume mutating execution. `AMBIGUOUS_SIDE_EFFECT` forbids mutating retries and routes the runtime into read-only reconciliation or human confirmation.

### 3.2 Bounding the Verification Loop

An unbounded verify-act loop turns a stubborn UI bug or an overly strict verifier into an infinite token-burning cycle. Production runtimes should enforce four hard bounds:

1. **Settling wait before verification.** Before capturing the post-action observation, wait for a bounded settling signal—network idle, DOM mutation quiet window (for example, 300–800 ms with no layout/DOM mutations), or a short poll-with-backoff for expected postconditions—so normal UI latency is not misclassified as failure.
2. **Per-step and per-task retry caps.** Cap terminal verify-done interceptions (typically **1–2 passes** per task) and cap consecutive retries of any single sub-step (typically **2–3 attempts**). Once the budget is exhausted, stop and report the exact verified vs. unverified constraints to the user rather than guessing.
3. **Monotonic progress / state-fingerprint checks.** Compute a lightweight state fingerprint before and after each retry (URL + focused element + normalized AX/DOM hash or file/API state summary). If a retry produces an identical state fingerprint and identical error signal twice in a row, abort the loop immediately: the agent is stuck, not making progress.
4. **Separate verification token budget.** Track verification tokens and latency separately from execution tokens so teams can monitor verifier overhead and trigger circuit breakers if verification exceeds a configured share of total run cost.

### 3.3 Explicit Irreversible-Action Guards

To close the dual-hazard gap, the runtime must enforce side-effect safety at **both** the tool boundary and the verifier prompt level—never relying on prompt instructions alone.

| Action Tier | Examples | Safe on Verification Failure? | Required Runtime Guard |
|---|---|---|---|
| **Tier 1: Read-only** | `GET`, file read, screenshot, AX query, search | Yes | Safe to re-run freely during reconciliation |
| **Tier 2: Downstream-idempotent write** | `PUT`, upsert by natural key, `POST` with server-enforced `Idempotency-Key` | Yes, *only* with the exact original key & payload | Persist idempotency key per logical operation before first dispatch; verify payload match on retry |
| **Tier 3: Non-idempotent / irreversible** | Form submit, payment, send email/DM, publish, delete, `git push`, arbitrary shell mutation | **No — never blindly retry** | Record dispatch in a mutation ledger; on ambiguous post-state, allow **read-only reconciliation** only, then escalate to human |

Three concrete runtime mechanisms make Tier 3 guards enforceable:

1. **Mutation ledger (write-ahead log per turn).** Before executing any Tier 3 tool or GUI click targeting a high-risk control (e.g., `Submit`, `Send`, `Pay`, `Delete`, `Confirm`), record the intent, target selector/endpoint, and timestamp in the runtime's local state. If the verifier later inspects an uncertain state, the ledger proves a mutation was already dispatched.
2. **Read-only reconciliation mode.** When the verifier returns `AMBIGUOUS_SIDE_EFFECT` for a dispatched Tier 3 action, the runtime temporarily restricts the toolset to **read-only tools** (or read-only browser navigation) for 1–2 reconciliation steps: navigate to the Sent folder, reload the Orders page, query the API for recent records matching the correlation ID, or inspect the destination file.
   - If read-only reconciliation confirms the side effect landed, transition to `VERIFIED_DONE`.
   - If read-only reconciliation proves with positive evidence that the mutation *never occurred* (for example, the form is still open with a visible `"Invalid postal code"` validation error and zero records exist in the ledger), unlock mutating tools to fix the root cause and retry once.
   - If state remains uncertain, escalate to the human operator.
3. **Human confirmation gates.** Both [Anthropic's Computer Use safety guidelines](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool) (recommending human confirmation for actions with meaningful real-world consequences, financial transactions, or affirmative consent) and [OpenAI's Computer Use driver pattern](https://developers.openai.com/api/docs/guides/tools-computer-use) (explicit confirmation callbacks gating sensitive UI controls) treat human-in-the-loop approval as the terminal backstop for irreversible actions. When a post-action verifier cannot resolve whether an irreversible action succeeded, the runtime must surface the exact observed evidence and ask the user whether to retry, rather than gambling on a duplicate execution.

---

## 4. Evaluating Post-Action Verifiers

Tuning a verifier solely on end-to-end task completion rate is misleading: an aggressive verifier that rejects 40% of stops will catch more false completions while quietly multiplying latency, token cost, and duplicate side effects.

Evaluate verifiers using a **paired precision/recall scorecard** alongside explicit safety and cost metrics:

- **False-Done Catch Rate (Recall on premature stops):** Of all trajectories where the actor tried to stop while the task was genuinely incomplete, what fraction did the verifier intercept and reject?
- **True-Done Preservation Rate (Specificity on valid stops):** Of all trajectories where the actor stopped on a genuinely completed task, what fraction did the verifier pass immediately without triggering an unnecessary retry?
- **Duplicate Side-Effect Rate:** Of all trajectories containing a Tier 3 mutating action, what fraction suffered a duplicate execution caused by a verifier-triggered retry? Target: **0%** on guarded mutations.
- **Ambiguity Routing Accuracy:** When a trajectory ends in an ambiguous post-mutation state (e.g., confirmation toast vanished), what fraction of runs enter read-only reconciliation or human escalation instead of blind retry?
- **Verification Overhead:** Median and p95 added latency (ms) and token cost per task.

### Replayable Trace Testing with Fault Injection

Do not evaluate verifiers only against live external services. Build an offline **replayable trace harness** using recorded agent trajectories:

1. **Freeze positive and negative fixtures.** Capture real trajectories labeled with ground-truth completion status, including the user goal, tool call sequence, mutation markers, and pre/post observations (DOM, AX tree, screenshots, API payloads).
2. **Inject synthetic verification faults** into clean trajectories to stress-test both sides of the dual hazard:
   - *False-completion faults (must be caught):* inject an off-screen validation error, truncate a tool's partial response, omit one required constraint from a multi-step update, or freeze the pre-click DOM.
   - *True-completion ambiguity faults (must NOT trigger duplicate mutation):* strip the ephemeral confirmation toast from the final screenshot, redirect to a generic list view after a committed submit, or simulate a 504 timeout after a backend write succeeded.
3. **Gate verifier prompt and model changes in CI.** Any change to the verifier prompt, observation format, or underlying model must hold True-Done Preservation Rate and Duplicate Side-Effect Rate within strict thresholds before shipping.

---

## 5. Implementation Checklist for Agent Runtime Engineers

Use this checklist when adding post-action verification to a GUI, browser, or tool-using agent runtime:

### Postconditions and Evidence
- [ ] **Check deterministic postconditions first** (HTTP status + body error fields, filesystem/DB read-back, DOM/AX-tree diffs) before invoking an LLM verifier.
- [ ] **Wait for UI settling** (network idle, mutation quiet window, or bounded poll) before capturing verification observations.
- [ ] **Strip actor self-reports** from model-based verifier inputs; pass only the user goal, executed action log (with mutation flags), and raw post-action evidence.
- [ ] **Adopt a three-valued verdict** (`VERIFIED_DONE`, `INCOMPLETE_SAFE_TO_CONTINUE`, `AMBIGUOUS_SIDE_EFFECT`) instead of a binary pass/fail gate.

### Loop Bounds and Cost Control
- [ ] **Cap verify-done interceptions** (1–2 per task) and per-step retries (2–3 max) with graceful failure reporting when budgets expire.
- [ ] **Enforce monotonic progress checks** using pre/post state fingerprints; abort if two consecutive retries yield no state delta.
- [ ] **Meter verification tokens and latency separately** from execution turns to detect silent cost regressions.

### Side-Effect and Irreversible-Action Guards
- [ ] **Classify every tool and high-risk UI control** as read-only, downstream-idempotent, or non-idempotent/irreversible.
- [ ] **Generate and persist client-side `Idempotency-Key` values** (V4 UUIDs) per logical operation wherever downstream APIs support them, and reject payload drift on retry.
- [ ] **Maintain a per-turn mutation ledger** recording every dispatched Tier 3 action before execution crosses the boundary.
- [ ] **Enforce read-only reconciliation on `AMBIGUOUS_SIDE_EFFECT`**: lock out mutating tools while the agent checks destination state (Sent folder, order list, API query).
- [ ] **Escalate unresolved post-mutation uncertainty to the human operator** with the exact observed evidence instead of blindly re-executing `submit`, `send`, `pay`, or `delete`.

### Evaluation and Observability
- [ ] **Track both False-Done Catch Rate and True-Done Preservation Rate** on every verifier change, alongside Duplicate Side-Effect Rate.
- [ ] **Maintain a replayable trace suite** with both false-completion faults and true-completion ambiguity faults (missing toasts, post-submit redirects, post-commit timeouts).
