---
date: "2026-12-16"
title: "Context Window Accounting Across Multi-Runtime AI Agent Supervisors: Nominal Limits, Auto-Compaction Ceilings, and Rotation Thresholds"
description: "A systems-level analysis of context-window accounting in multi-runtime AI agent supervisors—covering why nominal limits mislead, heterogeneous provider and CLI token telemetry, four production rotation failure modes, and a normalized dual-gate accounting blueprint."
tags: ["research", "ai-agents", "context-window", "llm-ops", "reliability", "architecture"]
---

## Executive Summary

Long-lived AI agents increasingly operate under an external **supervisor** that monitors session health, triggers structured handoffs, and rotates sessions across heterogeneous LLM runtimes—such as Claude Code, OpenAI Codex CLI, and Gemini CLI—or directly over provider APIs. A deceptively simple question sits at the core of that supervisor: *"How full is this session's context window, and when should I rotate it?"*

In practice, naive answers—such as rotating at `75%` of a model's advertised context window—fail quietly and repeatedly in production (**Inference**). Across modern LLM APIs and agent CLIs, the advertised nominal window (200K, 400K, 1M tokens) is rarely the effective operational ceiling, and the raw token counters reported by providers and CLIs do not share a common definition of "input tokens" or even a common denominator (**Verified**, [Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching), [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching), [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content), [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md)).

- **Nominal windows overstate usable capacity on three independent axes.** Output and reasoning-token reservations consume part of the window; static "Turn-0" overhead (system prompts, workspace instructions, MCP tool schemas, skill catalogs) consumes capacity before the first user turn; and agent CLIs enforce **auto-compaction ceilings** well below the model's nominal limit—for example, Claude Code's `auto` setting uses a 400K auto-compact window on current 1M-native models (compacting near 367K tokens, with documented exceptions that run past 400K), while Gemini CLI defaults `model.compressionThreshold` to `0.5` (**Verified**, [Claude Code Model Config](https://code.claude.com/docs/en/model-config.md#context-window-and-auto-compaction), [Gemini CLI Configuration Reference](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md)).
- **Empirical reasoning quality degrades well before physical limits.** Benchmarks including *Lost in the Middle*, *RULER*, *NoLiMa*, and Chroma's *Context Rot* show workload- and model-dependent declines in retrieval and reasoning accuracy as input length grows, even when models pass naive needle-in-a-haystack checks (**Verified**, [Liu et al., 2023](https://arxiv.org/abs/2307.03172), [Hsieh et al., 2024](https://arxiv.org/abs/2404.06654), [Modarressi et al., 2025](https://arxiv.org/html/2502.05167v3), [Chroma Research, 2025](https://research.trychroma.com/context-rot)).
- **Token-usage semantics diverge across providers—and across CLI versions.** Anthropic's `input_tokens` excludes cached tokens (`total = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`), whereas OpenAI's `input_tokens` and Gemini's `promptTokenCount` *include* cached tokens. Adding cached fields on OpenAI/Gemini double-counts occupancy; omitting them on Anthropic blinds the supervisor to 95%+ of the prompt (**Verified**, [Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching), [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching), [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content)). Worse, CLI percentage gauges can change denominators across releases—Claude Code's `context_window.used_percentage` switched in v2.1.336 from dividing by `context_window_size` to dividing by the auto-compact window (**Verified**, [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md#context-window-fields)).
- **Durable supervisors normalize telemetry into a canonical contract and enforce both post-turn and pre-dispatch dual-gate checks.** Rather than trusting a single opaque percentage, a multi-runtime supervisor should separate `last_turn_prompt_tokens`, `static_prefix_tokens`, `carried_prefix_tokens`, `nominal_window`, `compaction_ceiling`, `compaction_scope`, `reserved_output_tokens`, `telemetry_state`, and `limit_state`—and evaluate both relative headroom and a calibrated absolute token cap before dispatching the next request, while handling empty telemetry, unknown limits, and infeasible budgets explicitly (**Inference**).

**Evidence labels.** **Verified** denotes behavior, field definitions, or empirical findings confirmed directly against official provider/CLI documentation or published papers cited inline. **Inference** denotes systems analysis, failure-mode modeling, or architectural recommendations derived from those mechanisms.

---

## 1. Why Nominal Context Windows Mislead Agent Supervisors

When an operator configures a supervisor against a model's headline context limit—say, `200,000` or `1,000,000` tokens—four independent mechanisms immediately shrink the usable space between Turn 0 and a clean session handoff.

### 1.1 Output and Reasoning-Token Reservations

A model's context window is a shared budget across input *and* generated output, including hidden reasoning tokens. On Anthropic's Messages API, everything in the request—system prompt, conversation history, tool results, images, documents, and tool definitions—plus the output generated for the turn (including extended thinking) counts toward the context window; a single request to a 1M-window model can reserve up to 128K `max_tokens` for output (**Verified**, [Anthropic Context Windows Docs](https://platform.claude.com/docs/en/build-with-claude/context-windows.md)). On models that preserve previous thinking blocks across turns, those blocks also carry forward into subsequent turns' input budgets, whereas models that strip previous thinking blocks count thinking tokens only on the turn they are generated (**Verified**, [Anthropic Context Windows Docs](https://platform.claude.com/docs/en/build-with-claude/context-windows.md)).

Similarly, OpenAI's Responses API reports internal reasoning consumption under `usage.output_tokens_details.reasoning_tokens`, and Google's Gemini API reports thinking tokens separately under `usageMetadata.thoughtsTokenCount` (**Verified**, [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching), [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content)). A supervisor that ignores reserved output headroom risks hitting a hard API validation error—or forcing an emergency truncation—on the very turn it asks the agent to write a detailed handoff summary (**Inference**).

### 1.2 The "Turn-0 Tax": Static Prompt, Memory, and Tool Overhead

Before a user sends a single message, an agent runtime loads a substantial static prefix: the system prompt, environment metadata, workspace instruction files (`AGENTS.md`, `CLAUDE.md`), persistent memory files, MCP server tool definitions, and skill descriptions. Claude Code's official context-window breakdown illustrates this baseline explicitly, showing system prompt, auto memory, environment info, MCP tool names, skill descriptions, and user/project instruction files all occupying the window before the first prompt is typed (**Verified**, [Claude Code Explore the Context Window](https://code.claude.com/docs/en/context-window.md)).

In production agent deployments equipped with dozens of MCP tools and multi-file instruction hierarchies, this Turn-0 floor commonly reaches 20K–60K tokens (**Inference**). On a 200K-token model, a 50K Turn-0 floor consumes 25% of the nominal window before Turn 1 begins; after subtracting output reserves and an auto-compaction buffer, the *dynamic* conversation runway may be barely half the advertised window (**Inference**).

### 1.3 Built-In Auto-Compaction Ceilings

Modern coding and autonomous agent CLIs do not wait for the model's nominal context limit before compacting history—they enforce their own internal compaction ceilings to control cost, latency, and quality:

- **Claude Code:** On current models with a native 1M context window, the default `auto` policy sets a configured **auto-compact window of 400K tokens** rather than 1M, triggering compaction at approximately **367K tokens** (leaving a ~33K buffer for the compaction turn itself); when a user explicitly opts into `/autocompact 1M`, compaction triggers at approximately **967K tokens**. However, Claude Code also documents cases where a session on `auto` runs **past 400K**: when system prompt, tools, and instruction files exceed ~180K tokens per request (the conversation's auto-compact window is raised), when resuming a conversation already past 400K (uses 1M until it compacts), in Desktop/cloud scheduled tasks or self-hosted environments (1M), or on Claude Code versions before v2.1.334 (1M). Conversely, an idle conversation can still compact *below* the configured window unless idle compaction is disabled. `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` can only trigger compaction *earlier* within the auto-compact window; higher values stop at the default threshold (**Verified**, [Claude Code Model Config](https://code.claude.com/docs/en/model-config.md#context-window-and-auto-compaction), [Claude Code Environment Variables](https://code.claude.com/docs/en/env-vars.md)).
- **OpenAI Codex CLI:** Exposes `model_context_window` alongside an explicit `model_auto_compact_token_limit` (unset uses model defaults) and `model_auto_compact_token_limit_scope` (`total`, the default, vs. `body_after_prefix`), which controls whether the threshold counts the full active context or only growth after the carried compaction-window prefix (**Verified**, [OpenAI Codex Config Reference](https://developers.openai.com/codex/config-reference)).
- **Google Gemini CLI:** Triggers automatic conversation compression via `model.compressionThreshold`, which defaults to **`0.5`** (50% of the model's context limit) (**Verified**, [Gemini CLI Configuration Reference](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md)).

For an external supervisor, these internal ceilings are the *true* operational boundary: once a runtime auto-compacts, the supervisor loses control over what state is preserved (**Inference**).

### 1.4 Empirical "Context Rot": Effective Length vs. Nominal Length

Even if a runtime disables auto-compaction and permits a session to grow toward 1M tokens, empirical research consistently demonstrates that model accuracy degrades well before the physical context boundary, in a workload- and model-dependent way:

- **Lost in the Middle** ([Liu et al., 2023 / TACL 2024](https://arxiv.org/abs/2307.03172))
  - **Evaluation:** Multi-document QA and synthetic key-value retrieval across positional offsets.
  - **Finding:** U-shaped accuracy curve: models retrieve reliably from the beginning or end of context, but degrade sharply when relevant facts sit in the middle (**Verified**).
- **RULER** ([Hsieh et al., 2024](https://arxiv.org/abs/2404.06654))
  - **Evaluation:** 13 synthetic tasks spanning multi-needle retrieval, multi-hop tracing, and aggregation across 17 long-context models.
  - **Finding:** Despite near-perfect vanilla NIAH scores, only **half** of 17 models claiming 32K+ windows maintained satisfactory performance at 32K (**Verified**).
- **NoLiMa** ([Modarressi et al., 2025](https://arxiv.org/html/2502.05167v3))
  - **Evaluation:** Long-context retrieval with minimal lexical overlap (preventing literal pattern matching).
  - **Finding:** At 32K tokens, **11 of 13** evaluated models achieved only half of their short-context performance; even top-performing GPT-4o fell from 99.3% to 69.7% (**Verified**).
- **Context Rot** ([Chroma Research, 2025](https://research.trychroma.com/context-rot))
  - **Evaluation:** Large-scale evaluation across 18 frontier models on simple retrieval and repetition tasks as input tokens grow.
  - **Finding:** Performance degrades non-uniformly with input length even on simple tasks; attention dilution makes longer prompts progressively less reliable (**Verified**).

These studies establish that effective context length is workload- and model-dependent rather than fixed at the advertised window, though they do not define a single universal token cliff for every frontier model or agentic tool-use workload. Anthropic's own engineering guidance on agent context echoes this directly, framing context as a finite attention budget that suffers diminishing marginal returns as token count increases and recommending deliberate compaction, structured note-taking, and sub-agent isolation rather than filling windows to capacity (**Verified**, [Effective Context Engineering for AI Agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).

---

## 2. Heterogeneous Token-Usage Telemetry Across LLM APIs and Agent CLIs

A supervisor managing multiple runtimes cannot simply read a field named `input_tokens` or `used_percentage` and compare values across backends. Both the **inclusion semantics of cached tokens** and the **denominator of percentage gauges** vary sharply across the ecosystem.

### 2.1 Provider API Telemetry Comparison

- **Anthropic Messages API** ([Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching), [Context Windows](https://platform.claude.com/docs/en/build-with-claude/context-windows.md))
  - **Prompt / input field:** `usage.input_tokens` (tokens *after* the last cache breakpoint only).
  - **Cached token fields:** `usage.cache_creation_input_tokens`, `usage.cache_read_input_tokens`.
  - **Input field includes cache?** **No** (disjoint partition).
  - **Exact last-turn prompt formula:** `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
  - **Output / reasoning fields:** `usage.output_tokens` (includes thinking tokens).
- **OpenAI Responses API** ([Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching))
  - **Prompt / input field:** `usage.input_tokens`.
  - **Cached token field:** `usage.input_tokens_details.cached_tokens`.
  - **Input field includes cache?** **Yes** (`cached_tokens` is a subset).
  - **Exact last-turn prompt formula:** `usage.input_tokens` *(do NOT add `cached_tokens`)*.
  - **Output / reasoning fields:** `usage.output_tokens`, `usage.output_tokens_details.reasoning_tokens` (subset).
- **Google Gemini API** ([API Reference](https://ai.google.dev/api/generate-content))
  - **Prompt / input field:** `usageMetadata.promptTokenCount`.
  - **Cached token field:** `usageMetadata.cachedContentTokenCount`.
  - **Input field includes cache?** **Yes** (`cachedContentTokenCount` is a subset).
  - **Exact last-turn prompt formula:** `usageMetadata.promptTokenCount` *(do NOT add `cachedContentTokenCount`)*.
  - **Output / reasoning fields:** `candidatesTokenCount`, `thoughtsTokenCount` (output-only).

**Verified** directly from official provider documentation:

- Anthropic explicitly warns that `input_tokens` represents *only* the tokens arriving after the last cache breakpoint, and documents `total_input_tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens` (**Verified**, [Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)).
- OpenAI's Responses API reports total input in `usage.input_tokens` with the cached portion broken out inside `usage.input_tokens_details.cached_tokens` (and similarly in Chat Completions via `prompt_tokens` and `prompt_tokens_details.cached_tokens`) (**Verified**, [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching)).
- Google's Gemini API states that `promptTokenCount` is "still the total effective prompt size meaning this includes the number of tokens in the cached content," while `cachedContentTokenCount` reports the cached subset (**Verified**, [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content)).

### 2.2 Agent CLI Telemetry and Denominator Drift

When a supervisor sits above an agent CLI rather than calling raw HTTP APIs, it encounters a second layer of semantic divergence: **CLI-computed percentages and cumulative vs. per-turn counters**.

1. **Per-turn occupancy (plus next-turn delta) vs. cumulative session billing.** Billing and cost trackers sum `input_tokens` across every API call in a session (e.g., 40 tool-use turns × 80K prompt tokens = 3.2M cumulative input tokens). Context-window pressure, by contrast, is governed by the **most recent turn's prompt size plus the upcoming request's growth** (the last assistant response, newly queued user input, tool results, and re-assembled context)—not the cumulative billing sum, and not the previous turn's prompt alone (**Inference**). Confusing cumulative billing with live occupancy produces nonsensical readings above 100% after just a few turns; ignoring the next-turn delta lets a single large tool result or attachment jump past a compaction trigger before the supervisor reacts.
2. **Shifting percentage denominators and empty post-compact snapshots.** Claude Code's status-line JSON exposes `context_window.total_input_tokens` (already summing `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` for the current window), `context_window.context_window_size`, `context_window.current_usage`, and `context_window.used_percentage`. Crucially, in local sessions `used_percentage` is computed against the **auto-compact window** (or `context_window_size` when auto-compact is disabled)—whereas prior to v2.1.336, `used_percentage` was computed against `context_window_size`. In addition, `current_usage` is `null` before the first API response and `null` or all zeros after `/compact` until the next API call (**Verified**, [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md#context-window-fields)). A supervisor that ingests `used_percentage` without tracking which denominator produced it will silently change rotation behavior on a routine CLI upgrade, and one that treats `null`/zero usage as a live reading will misclassify post-compact idle states (**Inference**).
3. **Gateway and alias ambiguity.** When a CLI connects through a custom `ANTHROPIC_BASE_URL` or LLM gateway alias that it does not recognize, it falls back to an assumed context window unless explicitly configured (**Verified**, [Claude Code Model Config](https://code.claude.com/docs/en/model-config.md)). If the supervisor treats that fallback as ground truth, every derived percentage is suspect (**Inference**).

---

## 3. Four Production Failure Modes in Multi-Runtime Session Rotation

When the telemetry discrepancies above meet real long-running agent workloads, four predictable failure modes emerge (**Inference**).

### Failure Mode 1: Silent Auto-Compaction Before Handoff

Suppose a supervisor is configured to rotate sessions at `80%` of a model's 1M nominal window (`800K` tokens), instructing the agent to write a structured handoff file containing active task IDs, pending commitments, and exact file paths before restarting. If the underlying runtime runs with an `auto` compaction ceiling of 400K (compacting at ~367K) or Gemini CLI's default `0.5` compression threshold (`500K`), the runtime's internal compactor fires **hundreds of thousands of tokens before the supervisor ever acts**.

The supervisor sees context occupancy suddenly drop from ~365K back to ~60K and concludes the session is healthy—unaware that the runtime just collapsed exact tool outputs, pending user constraints, and uncommitted plan state into a lossy free-text summary. Because the supervisor never ran its structured handoff protocol, subtle state loss accumulates across silent compactions (**Inference**).

### Failure Mode 2: Denominator Mismatch

Consider a multi-runtime fleet running both 200K-window sessions and 1M-window sessions with a 400K auto-compact ceiling:

- **Case A (Mixing CLI percentages across runtimes):** Runtime A reports `used_percentage = 75%` against its 400K auto-compact ceiling (`300K` tokens). Runtime B reports `used_percentage = 75%` against its 1M nominal window (`750K` tokens). A supervisor applying a uniform `rotate_at_pct = 80%` policy rotates Runtime A at 320K while letting Runtime B run past 800K—deep into context-rot territory or past a hidden 50% compression threshold.
- **Case B (Cumulative numerator over nominal denominator):** A telemetry adapter accidentally reads cumulative session input tokens (e.g., `240K` across 6 turns of 40K each) and divides by a `200K` nominal window, reporting `120%` and triggering an immediate thrash-rotation loop on a nearly empty context.

### Failure Mode 3: Cache-Blind Undercounting and Cache Double-Counting

Prompt caching creates two opposite accounting bugs when supervisors parse raw API usage payloads:

- **Undercounting (Anthropic-style disjoint fields):** On a cached turn with `cache_read_input_tokens: 178,000`, `cache_creation_input_tokens: 1,800`, and `input_tokens: 200`, a parser that reads only `usage.input_tokens` sees **200 tokens** (`0.1%` of a 200K window) while the session is actually at `90%` occupancy and seconds away from hitting the API limit or emergency compaction.
- **Double-counting (OpenAI/Gemini inclusive fields):** Conversely, an engineer who fixes the Anthropic bug by blindly summing `promptTokenCount + cachedContentTokenCount` on Gemini (or `input_tokens + cached_tokens` on OpenAI) across a 95%-cached prompt at `100K` tokens reports **`195K` tokens**—triggering premature rotation at half the intended budget and wasting handoff overhead.

### Failure Mode 4: Turn-0 Floor Inflation and Compaction Thrashing

In heavily instrumented agent workspaces (large system prompts + 40 MCP tool schemas + long memory files), Turn-0 static overhead can reach 60K–80K tokens. On a 200K model with a 167K compaction ceiling:

- A naive `70%` rotation threshold (`140K` of nominal 200K) leaves only `60K–80K` of dynamic runway before rotation—and if `auto_compact` fires at `167K` while the supervisor waits for `85%` (`170K`), the runtime compacts back down to `Turn-0 + summary` (~90K), leaving even less room on the second cycle.
- Codex CLI's `model_auto_compact_token_limit_scope = "body_after_prefix"` exists specifically to gate compaction on growth after the carried compaction-window prefix rather than on the full active context (**Verified**, [OpenAI Codex Config Reference](https://developers.openai.com/codex/config-reference)). Without measuring static Turn-0 overhead (and tracking the carried prefix separately after any compaction), supervisors cannot tell whether a session is filling because of genuine work or because static bloat left almost no runway to begin with (**Inference**).

---

## 4. Architectural Blueprint for Normalized Context-Pressure Accounting

To eliminate these failure modes across heterogeneous runtimes, an agent supervisor should treat context accounting as a **typed, normalized telemetry pipeline** rather than a single percentage check (**Inference**).

### 4.1 Budget-Band Anatomy Across Window Sizes

The diagram below contrasts how the same physical mechanisms map onto a **200K-nominal** model versus a **1M-nominal** model with a 400K auto-compact window (compacting near 367K):

```text
Model A: 200K Nominal Window (Provider Output Reserve = 18K -> 182K Input Limit;
                              Runtime Auto-Compact Trigger = 167K)
=============================================================================
| Turn-0 Tax |         Dynamic Work Runway          | Handoff |Compact| Out |
|  (30K)     |               (102K)                 |  (35K)  | (15K) |(18K)|
0           30K                                    132K      167K    182K 200K
                                                    ^         ^       ^
                                         Supervisor Rotate  Runtime  Provider
                                         (167K - 35K = 132K Auto-    Input
                                          < 0.80*167K=133K) Compact  Limit

Model B: 1M Nominal Window (Auto-Compact Window = 400K, Fires @ ~367K)
=============================================================================
| Turn-0 |    Dynamic Work Runway     | Handoff |Headroom|  Above Default   |
|  (30K) |          (240K)            |  (35K)  | (62K)  |   Auto-Compact   |
0       30K                         270K      305K      367K              1000K
                                     ^                   ^
                          Supervisor Rotate         Runtime Auto-Compact (~367K)
                          (Illustrative policy cap; (Default auto=400K window;
                           calibrate per workload)   see §1.3 for exceptions)
```

In Model A, the segments partition cleanly between **supervisor-side** and **runtime/provider-side** budgets:
- **`0–30K` (`30K`)**: Turn-0 static prefix (`static_prefix_tokens`).
- **`30K–132K` (`102K`)**: Dynamic work runway before `rotate_threshold = 132K`.
- **`132K–167K` (`35K`)**: Supervisor handoff reserve (`handoff_reserve_tokens`), held below the `167K` runtime auto-compact trigger so the supervisor can run its handoff turn before compaction fires.
- **`167K–182K` (`15K`)**: Runtime compaction headroom—space between the runtime's `167K` auto-compact trigger and the provider's `182K` input limit (`nominal_window - reserved_output_tokens`).
- **`182K–200K` (`18K`)**: Provider output reservation (`reserved_output_tokens`).

Because `effective_ceiling = min(compaction_ceiling=167K, nominal_window - reserved_output_tokens=182K) = 167K`, subtracting `handoff_reserve_tokens = 35K` puts `rotate_threshold` at `min(floor(0.80 * 167K), 167K - 35K) = min(133K, 132K) = 132K`, matching the diagram directly.

Three invariants fall out of this anatomy (**Inference**):

1. **Rotation must precede compaction by at least one full handoff budget—and account for the next request's growth:** `rotate_threshold <= effective_ceiling - handoff_reserve_tokens` is necessary, but checking only `last_turn_prompt_tokens` after a turn is not sufficient when the next request can jump by tens of thousands of tokens. A pre-dispatch check must budget the assembled next request (previous prompt + previous response + newly queued input/tool outputs) against the applicable ceiling and handoff reserve.
2. **Large-window models benefit from a calibrated absolute policy cap:** On a 1M-window model with `/autocompact 1M` (compacting near ~967K), `80%` of the ceiling is ~770K tokens. Because the cited studies show workload- and model-dependent quality degradation as inputs lengthen, teams can add an absolute policy cap—using **`250K–350K` tokens as an illustrative starting range** rather than a universal measured cliff—and calibrate it on their own workload by replaying representative multi-step agent trajectories at stepped context fills (e.g., 100K, 200K, 300K, 400K) while tracking task completion rate, tool-argument accuracy, p95 turn latency, and cache-miss recovery cost.
3. **Turn-0 tax must be subtracted when evaluating runway health—and checked for feasibility:** `dynamic_runway = rotate_threshold - static_prefix_tokens`. If `dynamic_runway <= 0`, the session cannot fit a single ordinary turn within policy and must enter an infeasible-budget alert state rather than rotating in a loop.

### 4.2 Canonical Telemetry Contract

Every runtime adapter (Anthropic API, OpenAI API, Gemini API, Claude Code, Codex CLI, Gemini CLI) should emit a single normalized snapshot after each turn—and expose its limit scope and health state explicitly—rather than leaking raw provider fields into supervisor policy logic (**Inference**):

```json
{
  "runtime": "claude-code",
  "model_id": "claude-opus-4-7",
  "telemetry_state": "ok",
  "limit_state": "known",
  "last_turn_prompt_tokens": 148200,
  "last_turn_output_tokens": 2410,
  "static_prefix_tokens": 31500,
  "carried_prefix_tokens": 31500,
  "nominal_window": 1000000,
  "compaction_ceiling": 367000,
  "compaction_scope": "total",
  "reserved_output_tokens": 32000,
  "telemetry_source": "statusline.current_usage",
  "cached_input_tokens": 141900,
  "uncached_input_tokens": 6300
}
```

**Adapter normalization rules:**

- **Never ingest an opaque `used_percentage` as primary truth** when raw token counts are available. Always compute pressure directly from raw token counts against the normalized provider and runtime ceilings.
- **Encode cache-inclusion semantics in each adapter unit test:**
  - Anthropic adapter: `last_turn_prompt_tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
  - OpenAI Responses adapter: `last_turn_prompt_tokens = usage.input_tokens` (assert `cached_tokens <= input_tokens`).
  - Gemini adapter: `last_turn_prompt_tokens = usageMetadata.promptTokenCount` (assert `cachedContentTokenCount <= promptTokenCount`).
- **Preserve the runtime compaction threshold's accounting scope (`compaction_scope`).**
  - When a runtime gates compaction on total active context (`compaction_scope: "total"`, e.g., Claude Code or Codex default), compare total prompt tokens against `compaction_ceiling`.
  - When a runtime gates compaction on growth after the carried compaction-window prefix (`compaction_scope: "body_after_prefix"`, e.g., Codex CLI with `model_auto_compact_token_limit_scope = "body_after_prefix"`), keep the scoped check separate from the provider total-window check—or convert it using the runtime's *current* `carried_prefix_tokens` (`effective_compaction_total = carried_prefix_tokens + compaction_ceiling`), not Turn-0 `static_prefix_tokens`, because the carried prefix changes after compaction. If `carried_prefix_tokens` is unavailable for a `body_after_prefix` runtime, set `limit_state: "unknown"` rather than comparing total prompt tokens against a post-prefix limit.
- **Represent empty or stale telemetry explicitly (`telemetry_state`).** Before the first API response, or immediately after Claude Code's `/compact` (where `current_usage` is documented as `null` or all zeros until the next API call, [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md#context-window-fields)), emit `telemetry_state: "empty"` with `last_turn_prompt_tokens: null`. If a turn completes without a fresh usage record, emit `telemetry_state: "stale"`.
- **Measure `static_prefix_tokens` without conflating it with Turn 1 user input.** A first completed request's `last_turn_prompt_tokens` already includes the first user message (plus any attachments or Turn-1 tool output). Measure `static_prefix_tokens` instead via: (a) a pre-turn token-counting call on the static prefix alone (system prompt + instruction files + tool schemas + memory), (b) a dedicated minimal bootstrap probe with a fixed tiny prompt whose known token count is subtracted, or (c) subtracting the tokenized first user message from Turn 1's prompt tokens and marking the value as approximate. If `static_prefix_tokens / effective_ceiling > 0.30`, emit an operational warning for prompt/tool bloat.
- **Track `limit_state` explicitly—do not guess a hardcoded ceiling for unknown aliases.** When running behind an unrecognized LLM gateway alias or proxy where neither the CLI nor a verified model registry confirms the window size, set `limit_state: "unknown"`. A hardcoded fallback guess such as `160K` can silently exceed a smaller alias (for example, a `64K` model). Instead, require an operator-configured conservative ceiling for that specific alias—or enter `unknown_limit` degraded-monitoring mode and alert the operator.

### 4.3 Dual-Gate Rotation Policy (Post-Turn + Pre-Dispatch)

With normalized telemetry in hand, the supervisor runs a **two-stage dual-gate evaluation**: once after each completed turn, and again **before dispatching the next request** with an estimate of the upcoming prompt growth (`estimated_next_delta_tokens`: newly queued user input, tool results, and re-assembled context) (**Inference**):

```text
# 1. Resolve limits and scope ("total" vs "body_after_prefix")
if limit_state != "known" or nominal_window == null or compaction_ceiling == null:
  return { decision: "unknown_limit" }         # alert operator; require explicit alias ceiling

provider_input_ceiling = nominal_window - reserved_output_tokens

if compaction_scope == "body_after_prefix":
  if carried_prefix_tokens == null:
    return { decision: "unknown_limit" }
  compaction_total_ceiling = carried_prefix_tokens + compaction_ceiling
else:
  compaction_total_ceiling = compaction_ceiling

effective_ceiling = min(compaction_total_ceiling, provider_input_ceiling)

relative_limit = min(
  floor(effective_ceiling * relative_ratio),   # e.g., 0.80
  effective_ceiling - handoff_reserve_tokens   # e.g., 35,000 tokens
)

rotate_threshold = min(relative_limit, absolute_quality_cap_tokens)  # illustrative e.g. 300,000

# 2. Infeasible-budget guard (prevents infinite restart loops on fresh or compacted sessions)
active_prefix_tokens = (
  carried_prefix_tokens if compaction_scope == "body_after_prefix" else static_prefix_tokens
)
if (
  rotate_threshold <= 0
  or (static_prefix_tokens != null and static_prefix_tokens >= rotate_threshold)
  or (active_prefix_tokens != null and active_prefix_tokens >= rotate_threshold)
):
  return { decision: "budget_infeasible" }     # halt auto-rotation; alert operator to trim prefix/reserve

# 3. Unavailable telemetry guard (startup, post-/compact, or stale usage)
if telemetry_state != "ok" or last_turn_prompt_tokens == null or last_turn_prompt_tokens <= 0:
  if counted_assembled_prompt_tokens != null:
    # Independent pre-dispatch count (e.g., count_tokens API or static_prefix + counted first prompt)
    if (
      counted_assembled_prompt_tokens >= rotate_threshold
      or (counted_assembled_prompt_tokens + handoff_reserve_tokens) > provider_input_ceiling
    ):
      return { decision: "request_oversized" } # split, reduce, route to larger window, or reject
    return { decision: "dispatch_with_independent_bound" }
  return { decision: "defer_until_telemetry_ready" }  # do NOT rotate or flag compaction; probe or alert

# 4. Post-turn and pre-dispatch occupancy checks
projected_next_prompt_tokens = (
  last_turn_prompt_tokens
  + max(0, last_turn_output_tokens or 0)
  + max(0, estimated_next_delta_tokens)
)

scoped_body_exceeded = (
  compaction_scope == "body_after_prefix"
  and (projected_next_prompt_tokens - carried_prefix_tokens)
      >= (compaction_ceiling - handoff_reserve_tokens)
)

should_rotate_post_turn = (last_turn_prompt_tokens >= rotate_threshold)
should_rotate_pre_dispatch = (
  projected_next_prompt_tokens >= rotate_threshold
  or (projected_next_prompt_tokens + handoff_reserve_tokens) > provider_input_ceiling
  or scoped_body_exceeded
)

if not should_rotate_post_turn and not should_rotate_pre_dispatch:
  return { decision: "dispatch" }

# 5. Fresh-session fit check (do not rotate in a loop for an inherently oversized payload)
if not should_rotate_post_turn:
  fresh_session_projected_tokens = (
    (static_prefix_tokens or 0)
    + max(0, expected_restored_handoff_tokens)
    + max(0, queued_payload_tokens)
  )
  fresh_scoped_exceeded = (
    compaction_scope == "body_after_prefix"
    and (max(0, expected_restored_handoff_tokens) + max(0, queued_payload_tokens))
        >= (compaction_ceiling - handoff_reserve_tokens)
  )
  if (
    fresh_session_projected_tokens >= rotate_threshold
    or (fresh_session_projected_tokens + handoff_reserve_tokens) > provider_input_ceiling
    or fresh_scoped_exceeded
  ):
    return { decision: "request_oversized" }   # split, reduce, route to larger window, or reject

# 6. Pre-flight check on the old-session handoff request itself
projected_handoff_prompt_tokens = (
  last_turn_prompt_tokens
  + max(0, last_turn_output_tokens or 0)
  + handoff_prompt_tokens
)
handoff_fits_old_session = (
  projected_handoff_prompt_tokens < compaction_total_ceiling
  and (projected_handoff_prompt_tokens + handoff_output_reserve_tokens) <= nominal_window
  and (
    compaction_scope != "body_after_prefix"
    or (projected_handoff_prompt_tokens - carried_prefix_tokens) < compaction_ceiling
  )
)

if handoff_fits_old_session:
  return { decision: "rotate_with_handoff" }
return { decision: "rotate_with_external_checkpoint" }  # skip in-session handoff; checkpoint externally or escalate
```

Why every part of this policy is required:

- **Pre-dispatch projection closes the single-turn overshoot gap—and verifies that rotation can actually make the request fit:** A post-turn-only check against a `100K` compaction ceiling with a `35K` handoff reserve yields a `65K` threshold—which permits ordinary work at `64K` even if the last response plus a large queued tool output or attachment adds `41K` tokens and pushes the next request straight to `105K`, past the `100K` compaction trigger. Pre-dispatch budgeting catches that jump before sending the request. Before rotating for a queued payload, step 5 checks `fresh_session_projected_tokens` against a fresh-session baseline (static prefix + expected restored handoff state + queued payload): for example, with the same `65K` threshold, a `30K` static prefix plus a `40K` queued payload projects to `70K` even on a brand-new session, so rotating would only loop. Returning `request_oversized` stops the rotation loop and forces an explicit disposition—splitting or summarizing the payload, routing it to a larger-window runtime, or rejecting it. (If the old session itself is already past `rotate_threshold`, the supervisor rotates the old session cleanly and the fresh session still applies the oversized-request check before dispatching that payload.) Note the remaining boundary: if a CLI runs multiple autonomous tool calls inside a single opaque turn without a supervisor pre-call hook, pre-dispatch gating protects every supervisor-controlled turn boundary while mid-turn spikes remain best-effort unless the runtime exposes an inner hook.
- **Unavailable telemetry is gated by an independent bound rather than bypassed or stalled:** On startup (before the first API response) or right after `/compact` (where Claude Code documents `current_usage` as `null` or all zeros until the next API call), `telemetry_state` is `"empty"`. Step 3 allows dispatch only when the supervisor has an independent pre-dispatch token count of the assembled prompt (`counted_assembled_prompt_tokens`, via a provider token-counting endpoint or `static_prefix_tokens + counted_queued_payload_tokens` on a fresh session) and that count fits within `rotate_threshold` and `provider_input_ceiling`. When no trustworthy independent bound exists—for example, immediately after an opaque `/compact` whose summary size is unknown, or when `telemetry_state == "stale"`—step 3 returns `defer_until_telemetry_ready`, deferring ordinary payloads until a bounded probe turn restores `telemetry_state == "ok"` (or alerting the operator if telemetry remains stale), without rotating or flagging silent compaction.
- **In-session handoffs are pre-flight checked with a bounded external fallback:** A rotation decision alone is not sufficient authorization to send a handoff prompt into the old session. With a `100K` compaction trigger, an `80K` last prompt, and a `19K` retained assistant response, even a `4K` handoff prompt projects to `103K` before generating a single output token—triggering the exact silent compaction or API error rotation was meant to avoid. Step 6 checks `projected_handoff_prompt_tokens` against both `compaction_total_ceiling` (including `body_after_prefix` scope) and `nominal_window - handoff_output_reserve_tokens`. When the handoff cannot fit, the supervisor returns `rotate_with_external_checkpoint` and falls back to a bounded path: assemble a checkpoint externally from supervisor-owned durable state (task ledger, git status/diff, recent tool outputs, or an out-of-band summarizer call on a fresh context) and seed the new session from it, or escalate to the operator if durable state is insufficient to preserve active commitments safely.
- **Unknown-limit and infeasible-budget branches prevent silent misreads and restart loops:** Consider a `64K` compaction trigger, `60K` static prefix, and `35K` handoff reserve: the raw formula yields a `29K` threshold (`64K - 35K`), which is *below* the `60K` Turn-0 floor and would trigger rotation on every fresh session forever. Returning `budget_infeasible` breaks the restart loop and surfaces the configuration mismatch immediately. Likewise, returning `unknown_limit` on an unmapped alias prevents acting on a fabricated fallback ceiling like `160K`.
- **The calibrated absolute policy cap bounds quality, latency, and cache-miss blast radius:** On 1M-window sessions where auto-compaction is raised or disabled, `absolute_quality_cap_tokens` (using an illustrative `250K–350K` starting range calibrated against team-specific evals as described in §4.1) guards against the workload- and model-dependent quality degradation observed in RULER, NoLiMa, and Context Rot while keeping per-turn latency and cache-miss recovery cost bounded.
- **Compaction detection is a signal pending corroboration, not an automatic confirmation:** Only compare two consecutive valid snapshots where `telemetry_state == "ok"` and both prompt counts are non-zero (explicitly ignoring `null`/zero post-`/compact` transitions). When `last_turn_prompt_tokens` drops by more than 40% between valid turns without a supervisor-initiated rotation, emit a `suspected_compaction` signal and corroborate it against manual `/compact` commands, idle-compaction settings, and runtime logs/hooks before alerting on an unexpected silent auto-compaction.

### 4.4 Practical Operational Checklist

For teams operating multi-runtime agent supervisors in production (**Inference**):

1. **Audit every runtime's actual compaction ceiling and scope** (Claude Code's 400K `auto` window / ~367K trigger plus its exceptions that run past 400K, Gemini CLI's `model.compressionThreshold`, and Codex CLI's `model_auto_compact_token_limit` + `model_auto_compact_token_limit_scope`) rather than copying nominal context numbers from model marketing pages.
2. **Pin or explicitly configure compaction behavior and alias limits** where supported (e.g., recording `autoCompactWindow` or `model_auto_compact_token_limit` in supervisor-managed launch configs, and defining explicit per-alias ceilings for custom gateways instead of guessing a global fallback like `160K`).
3. **Separate billing counters from context-pressure gauges** in dashboards and alerts—label them `cumulative_session_tokens` vs. `last_turn_prompt_tokens` (and `projected_next_prompt_tokens` for pre-dispatch checks).
4. **Measure Turn-0 static overhead cleanly and guard against infeasible budgets:** measure `static_prefix_tokens` separately from Turn-1 user input, alert when `static_prefix_tokens / effective_ceiling` exceeds 25–30%, and halt automatic rotation with an operator alert if `static_prefix_tokens >= rotate_threshold`.
5. **Budget handoff generation and calibrate your absolute cap empirically:** measure the P95 token cost of your handoff prompt + handoff output + one safety retry to set `handoff_reserve_tokens`, and calibrate `absolute_quality_cap_tokens` against representative multi-step agent trajectories for your target model.

---

## References

- **Anthropic Prompt Caching Documentation** (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, total input formula): [docs.anthropic.com/en/docs/build-with-claude/prompt-caching](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
- **Anthropic Context Windows Documentation** (request accounting, `max_tokens`, thinking block preservation vs. stripping): [platform.claude.com/docs/en/build-with-claude/context-windows](https://platform.claude.com/docs/en/build-with-claude/context-windows.md)
- **Anthropic Engineering — Effective Context Engineering for AI Agents**: [anthropic.com/engineering/effective-context-engineering-for-ai-agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- **Claude Code Model Configuration & Auto-Compaction** (`auto` 400K window / ~367K trigger on 1M models, cases that run past 400K, `/autocompact`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`): [code.claude.com/docs/en/model-config](https://code.claude.com/docs/en/model-config.md#context-window-and-auto-compaction)
- **Claude Code Status Line Reference** (`context_window.total_input_tokens`, `current_usage` null/zero after `/compact`, `used_percentage` denominator change in v2.1.336): [code.claude.com/docs/en/statusline](https://code.claude.com/docs/en/statusline.md#context-window-fields)
- **Claude Code Environment Variables** (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `DISABLE_AUTO_COMPACT`): [code.claude.com/docs/en/env-vars](https://code.claude.com/docs/en/env-vars.md)
- **Claude Code — Explore the Context Window** (Turn-0 static overhead breakdown): [code.claude.com/docs/en/context-window](https://code.claude.com/docs/en/context-window.md)
- **OpenAI Prompt Caching Guide** (`usage.input_tokens_details.cached_tokens`, Responses API usage): [platform.openai.com/docs/guides/prompt-caching](https://platform.openai.com/docs/guides/prompt-caching)
- **OpenAI Codex CLI Configuration Reference** (`model_context_window`, `model_auto_compact_token_limit`, `model_auto_compact_token_limit_scope`): [developers.openai.com/codex/config-reference](https://developers.openai.com/codex/config-reference)
- **Google Gemini API Reference — `usageMetadata`** (`promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`): [ai.google.dev/api/generate-content](https://ai.google.dev/api/generate-content)
- **Google Gemini CLI Configuration Reference** (`model.compressionThreshold` default `0.5`): [github.com/google-gemini/gemini-cli — docs/reference/configuration.md](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md)
- **Lost in the Middle: How Language Models Use Long Contexts** (Liu et al., 2023 / TACL 2024): [arxiv.org/abs/2307.03172](https://arxiv.org/abs/2307.03172)
- **RULER: What's the Real Context Size of Your Long-Context Language Models?** (Hsieh et al., 2024): [arxiv.org/abs/2404.06654](https://arxiv.org/abs/2404.06654)
- **NoLiMa: Long-Context Evaluation Beyond Literal Matching** (Modarressi et al., 2025): [arxiv.org/html/2502.05167v3](https://arxiv.org/html/2502.05167v3)
- **Context Rot: How Increasing Input Tokens Impacts LLM Performance** (Chroma Research, 2025): [research.trychroma.com/context-rot](https://research.trychroma.com/context-rot)
