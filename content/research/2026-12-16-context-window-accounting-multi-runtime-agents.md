---
date: "2026-12-16"
title: "Context Window Accounting Across Multi-Runtime AI Agent Supervisors: Nominal Limits, Auto-Compaction Ceilings, and Rotation Thresholds"
description: "A systems-level analysis of context-window accounting in multi-runtime AI agent supervisors—covering why nominal limits mislead, heterogeneous provider and CLI token telemetry, four production rotation failure modes, and a normalized dual-gate accounting blueprint."
tags: ["research", "ai-agents", "context-window", "llm-ops", "reliability", "architecture"]
---

## Executive Summary

Long-lived AI agents increasingly operate under an external **supervisor** that monitors session health, triggers structured handoffs, and rotates sessions across heterogeneous LLM runtimes—such as Claude Code, OpenAI Codex CLI, and Gemini CLI—or directly over provider APIs. A deceptively simple question sits at the core of that supervisor: *"How full is this session's context window, and when should I rotate it?"*

In practice, naive answers—such as rotating at `75%` of a model's advertised context window—fail quietly and repeatedly in production (**Inference**). Across modern LLM APIs and agent CLIs, the advertised nominal window (200K, 400K, 1M tokens) is rarely the effective operational ceiling, and the raw token counters reported by providers and CLIs do not share a common definition of "input tokens" or even a common denominator (**Verified**, [Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching), [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching), [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content), [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md)).

- **Nominal windows overstate usable capacity on three independent axes.** Output and reasoning-token reservations consume part of the window; static "Turn-0" overhead (system prompts, workspace instructions, MCP tool schemas, skill catalogs) consumes capacity before the first user turn; and agent CLIs enforce **auto-compaction ceilings** well below the model's nominal limit—for example, Claude Code's `auto` setting compacts 1M-native models near 367K tokens (a 400K auto-compact window minus safety buffer), while Gemini CLI defaults `model.compressionThreshold` to `0.5` (**Verified**, [Claude Code Model Config](https://code.claude.com/docs/en/model-config.md), [Gemini CLI Configuration Reference](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md)).
- **Empirical reasoning quality degrades well before physical limits.** Benchmarks including *Lost in the Middle*, *RULER*, *NoLiMa*, and Chroma's *Context Rot* show that effective retrieval and multi-hop reasoning fall sharply as input length grows, even when models pass naive needle-in-a-haystack checks (**Verified**, [Liu et al., 2023](https://arxiv.org/abs/2307.03172), [Hsieh et al., 2024](https://arxiv.org/abs/2404.06654), [Modarressi et al., 2025](https://arxiv.org/abs/2502.05167), [Chroma Research, 2025](https://research.trychroma.com/context-rot)).
- **Token-usage semantics diverge across providers—and across CLI versions.** Anthropic's `input_tokens` excludes cached tokens (`total = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`), whereas OpenAI's `input_tokens` and Gemini's `promptTokenCount` *include* cached tokens. Adding cached fields on OpenAI/Gemini double-counts occupancy; omitting them on Anthropic blinds the supervisor to 95%+ of the prompt (**Verified**, [Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching), [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching), [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content)). Worse, CLI percentage gauges can change denominators across releases—Claude Code's `context_window.used_percentage` switched in v2.1.336 from dividing by `context_window_size` to dividing by the auto-compact window (**Verified**, [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md)).
- **Durable supervisors normalize telemetry into a canonical contract and enforce dual-gate rotation.** Rather than trusting a single opaque percentage, a multi-runtime supervisor should separate `last_turn_prompt_tokens`, `static_prefix_tokens`, `nominal_window`, `compaction_ceiling`, `reserved_output_tokens`, and an `exact_window_known` flag—and trigger rotation using *both* a relative fraction of the effective ceiling and an absolute token cap with explicit handoff headroom (**Inference**).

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

- **Claude Code:** On current native 1M-window models, the default `auto` policy sets an **auto-compact window of 400K tokens** rather than 1M, triggering compaction at approximately **367K tokens** (leaving a ~33K buffer for the compaction turn itself). Even when a user explicitly opts into `/autocompact 1M`, compaction triggers at approximately **967K tokens**. The `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` environment variable can only trigger compaction *earlier* within the auto-compact window; higher values stop at the default threshold (**Verified**, [Claude Code Model Config](https://code.claude.com/docs/en/model-config.md), [Claude Code Environment Variables](https://code.claude.com/docs/en/env-vars.md)).
- **OpenAI Codex CLI:** Exposes `model_context_window` alongside an explicit `model_auto_compact_token_limit` (which defaults to model-specific limits when unset) and `model_auto_compact_token_limit_scope` (`total` vs. `body_after_prefix`), allowing compaction to be gated either on total active context or solely on post-prefix growth (**Verified**, [OpenAI Codex Config Reference](https://developers.openai.com/codex/config-reference)).
- **Google Gemini CLI:** Triggers automatic conversation compression via `model.compressionThreshold`, which defaults to **`0.5`** (50% of the model's context limit) (**Verified**, [Gemini CLI Configuration Reference](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md)).

For an external supervisor, these internal ceilings are the *true* operational boundary: once a runtime auto-compacts, the supervisor loses control over what state is preserved (**Inference**).

### 1.4 Empirical "Context Rot": Effective Length vs. Nominal Length

Even if a runtime disables auto-compaction and permits a session to grow toward 1M tokens, empirical research consistently demonstrates that model accuracy degrades well before the physical context boundary:

| Study | Core Evaluation | Headline Empirical Finding |
| :--- | :--- | :--- |
| **Lost in the Middle** ([Liu et al., 2023 / TACL 2024](https://arxiv.org/abs/2307.03172)) | Multi-document QA and synthetic key-value retrieval across positional offsets | U-shaped accuracy curve: models retrieve reliably from the beginning or end of context, but degrade sharply when relevant facts sit in the middle (**Verified**). |
| **RULER** ([Hsieh et al., 2024](https://arxiv.org/abs/2404.06654)) | 13 synthetic tasks spanning multi-needle retrieval, multi-hop tracing, and aggregation across 17 long-context models | Despite near-perfect vanilla NIAH scores, only **half** of 17 models claiming 32K+ windows maintained satisfactory performance at 32K (**Verified**). |
| **NoLiMa** ([Modarressi et al., 2025](https://arxiv.org/abs/2502.05167)) | Long-context retrieval with minimal lexical overlap (preventing literal pattern matching) | At 32K tokens, **11 of 13** evaluated models dropped below 50% of their short-context baseline; even top-performing GPT-4o fell from 99.3% to 69.7% (**Verified**). |
| **Context Rot** ([Chroma Research, 2025](https://research.trychroma.com/context-rot)) | Large-scale evaluation across 18 frontier models on simple retrieval and repetition tasks as input tokens grow | Performance degrades non-uniformly with input length even on simple tasks; attention dilution makes longer prompts progressively less reliable (**Verified**). |

Anthropic's own engineering guidance on agent context echoes this directly, framing context as a finite attention budget that suffers diminishing marginal returns as token count increases and recommending deliberate compaction, structured note-taking, and sub-agent isolation rather than filling windows to capacity (**Verified**, [Effective Context Engineering for AI Agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).

---

## 2. Heterogeneous Token-Usage Telemetry Across LLM APIs and Agent CLIs

A supervisor managing multiple runtimes cannot simply read a field named `input_tokens` or `used_percentage` and compare values across backends. Both the **inclusion semantics of cached tokens** and the **denominator of percentage gauges** vary sharply across the ecosystem.

### 2.1 Provider API Telemetry Comparison

| Provider / API | Prompt / Input Field | Cached Token Field | Does Input Field Include Cache? | Exact Formula for Last-Turn Prompt Occupancy | Output / Reasoning Fields |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Anthropic Messages API** ([Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching), [Context Windows](https://platform.claude.com/docs/en/build-with-claude/context-windows.md)) | `usage.input_tokens` (tokens *after* last cache breakpoint only) | `usage.cache_creation_input_tokens`, `usage.cache_read_input_tokens` | **No** (disjoint partition) | `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` | `usage.output_tokens` (includes thinking tokens) |
| **OpenAI Responses API** ([Guide](https://platform.openai.com/docs/guides/prompt-caching)) | `usage.input_tokens` | `usage.input_tokens_details.cached_tokens` | **Yes** (`cached_tokens` is a subset) | `usage.input_tokens` *(do NOT add `cached_tokens`)* | `usage.output_tokens`, `usage.output_tokens_details.reasoning_tokens` (subset) |
| **Google Gemini API** ([Reference](https://ai.google.dev/api/generate-content)) | `usageMetadata.promptTokenCount` | `usageMetadata.cachedContentTokenCount` | **Yes** (`cachedContentTokenCount` is a subset) | `usageMetadata.promptTokenCount` *(do NOT add `cachedContentTokenCount`)* | `candidatesTokenCount`, `thoughtsTokenCount` (output-only) |

**Verified** directly from official provider documentation:

- Anthropic explicitly warns that `input_tokens` represents *only* the tokens arriving after the last cache breakpoint, and documents `total_input_tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens` (**Verified**, [Anthropic Prompt Caching Docs](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)).
- OpenAI's Responses API reports total input in `usage.input_tokens` with the cached portion broken out inside `usage.input_tokens_details.cached_tokens` (and similarly in Chat Completions via `prompt_tokens` and `prompt_tokens_details.cached_tokens`) (**Verified**, [OpenAI Prompt Caching Guide](https://platform.openai.com/docs/guides/prompt-caching)).
- Google's Gemini API states that `promptTokenCount` is "still the total effective prompt size meaning this includes the number of tokens in the cached content," while `cachedContentTokenCount` reports the cached subset (**Verified**, [Gemini API `usageMetadata`](https://ai.google.dev/api/generate-content)).

### 2.2 Agent CLI Telemetry and Denominator Drift

When a supervisor sits above an agent CLI rather than calling raw HTTP APIs, it encounters a second layer of semantic divergence: **CLI-computed percentages and cumulative vs. per-turn counters**.

1. **Per-turn occupancy vs. cumulative session billing.** Billing and cost trackers sum `input_tokens` across every API call in a session (e.g., 40 tool-use turns × 80K prompt tokens = 3.2M cumulative input tokens). Context-window pressure, by contrast, is strictly a function of the **most recent turn's prompt size** (80K tokens), not the cumulative sum (**Inference**). Confusing the two produces nonsensical readings above 100% after just a few turns.
2. **Shifting percentage denominators.** Claude Code's status-line JSON exposes `context_window.total_input_tokens` (already summing `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` for the current window), `context_window.context_window_size`, and `context_window.used_percentage`. Crucially, in local sessions `used_percentage` is computed against the **auto-compact window** (or `context_window_size` when auto-compact is disabled)—whereas prior to v2.1.336, `used_percentage` was computed against `context_window_size` (**Verified**, [Claude Code Status Line Docs](https://code.claude.com/docs/en/statusline.md)). A supervisor that ingests `used_percentage` without tracking which denominator produced it will silently change rotation behavior on a routine CLI upgrade (**Inference**).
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
- Codex CLI's `model_auto_compact_token_limit_scope = "body_after_prefix"` exists specifically to distinguish static prefix size from post-prefix conversation growth (**Verified**, [OpenAI Codex Config Reference](https://developers.openai.com/codex/config-reference)). Without measuring Turn-0 overhead explicitly, supervisors cannot tell whether a session is filling because of genuine work or because static bloat left almost no runway to begin with (**Inference**).

---

## 4. Architectural Blueprint for Normalized Context-Pressure Accounting

To eliminate these failure modes across heterogeneous runtimes, an agent supervisor should treat context accounting as a **typed, normalized telemetry pipeline** rather than a single percentage check (**Inference**).

### 4.1 Budget-Band Anatomy Across Window Sizes

The diagram below contrasts how the same physical mechanisms map onto a **200K-nominal** model versus a **1M-nominal** model with a 400K auto-compact ceiling:

```text
Model A: 200K Nominal Window (Auto-Compact @ ~167K)
=============================================================================
| Turn-0 Tax |         Dynamic Work Runway          | Handoff |  Buffer  |Out|
|  (30K)     |               (102K)                 |  (35K)  |  (15K)   |18K|
0           30K                                    132K      167K       182K 200K
                                                    ^         ^
                                         Supervisor Rotate   Runtime Auto-Compact
                                         (min(0.80*ceil,     (MUST NOT BE HIT
                                          ceil - reserve))    BEFORE HANDOFF)

Model B: 1M Nominal Window (Auto-Compact Window = 400K, Fires @ ~367K)
=============================================================================
| Turn-0 |    Dynamic Work Runway     | Handoff |Buf|    Unreachable by     |
|  (30K) |          (240K)            |  (35K)  |   |   Default Auto-Compact|
0       30K                         270K      305K 367K                   1000K
                                     ^              ^
                          Supervisor Rotate        Runtime Auto-Compact (~367K)
                          (Absolute Quality Cap    (Even if raised to 1M,
                           beats 1M nominal %)      Context Rot degrades >300K)
```

Three invariants immediately fall out of this diagram (**Inference**):

1. **Rotation must precede compaction by at least one full handoff budget:** `rotate_at_tokens <= compaction_ceiling - handoff_reserve_tokens`.
2. **Large-window models need an absolute quality cap:** On a 1M-window model with `/autocompact 1M`, `80%` of the ceiling is ~770K tokens—far past the point where empirical context rot degrades multi-hop tool reliability. An absolute cap (e.g., `250K–350K` tokens, tunable per workload) keeps long-running sessions crisp without disabling large single-turn reads when needed.
3. **Turn-0 tax must be subtracted when evaluating runway health:** `dynamic_runway = rotate_at_tokens - static_prefix_tokens`.

### 4.2 Canonical Telemetry Contract

Every runtime adapter (Anthropic API, OpenAI API, Gemini API, Claude Code, Codex CLI, Gemini CLI) should emit a single normalized snapshot after each turn rather than leaking raw provider fields into supervisor policy logic (**Inference**):

```json
{
  "runtime": "claude-code",
  "model_id": "claude-opus-4-7",
  "last_turn_prompt_tokens": 148200,
  "last_turn_output_tokens": 2410,
  "static_prefix_tokens": 31500,
  "nominal_window": 1000000,
  "compaction_ceiling": 367000,
  "reserved_output_tokens": 32000,
  "exact_window_known": true,
  "telemetry_source": "statusline.current_usage",
  "cached_input_tokens": 141900,
  "uncached_input_tokens": 6300
}
```

**Adapter normalization rules:**

- **Never ingest an opaque `used_percentage` as primary truth** when raw token counts are available. Always compute pressure directly from `last_turn_prompt_tokens` against your normalized `compaction_ceiling` and `nominal_window`.
- **Encode cache-inclusion semantics in each adapter unit test:**
  - Anthropic adapter: `last_turn_prompt_tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
  - OpenAI Responses adapter: `last_turn_prompt_tokens = usage.input_tokens` (assert `cached_tokens <= input_tokens`).
  - Gemini adapter: `last_turn_prompt_tokens = usageMetadata.promptTokenCount` (assert `cachedContentTokenCount <= promptTokenCount`).
- **Capture `static_prefix_tokens` on Turn 1** of every fresh session (immediately after bootstrap, before multi-turn history accumulates). If `static_prefix_tokens / compaction_ceiling > 0.30`, emit an operational warning for prompt/tool bloat so operators can trim MCP schemas or move instructions to on-demand skills.
- **Track `exact_window_known` explicitly.** When running behind an unrecognized LLM gateway alias or proxy where neither the CLI nor a verified model registry confirms the window size, set `exact_window_known: false` and fall back to a conservative ceiling (e.g., `160K` tokens) rather than assuming `1M`.

### 4.3 Dual-Gate Rotation Policy

With normalized telemetry in hand, the supervisor evaluates a **dual-gate** trigger after every completed turn (**Inference**):

```text
effective_ceiling = min(
  compaction_ceiling,
  nominal_window - reserved_output_tokens
)

relative_limit = min(
  floor(effective_ceiling * relative_ratio),       # e.g., 0.80
  effective_ceiling - handoff_reserve_tokens        # e.g., 35,000 tokens
)

rotate_threshold = min(relative_limit, absolute_quality_cap_tokens)  # e.g., 300,000

should_rotate = (last_turn_prompt_tokens >= rotate_threshold)
```

Why both gates are required:

- **The relative + headroom gate** (`min(0.80 * effective_ceiling, effective_ceiling - 35_000)`) protects smaller windows (e.g., 128K or 200K) from hitting runtime auto-compaction before the supervisor can run its handoff turn. Even on a 128K window, subtracting `35K` guarantees enough remaining budget for the agent to read state, serialize its handoff artifact, and confirm completion without triggering lossy compaction mid-handoff.
- **The absolute quality cap** (`absolute_quality_cap_tokens`) protects 1M-window sessions from drifting into multi-hundred-thousand-token regimes where RULER, NoLiMa, and Context Rot show degraded multi-hop fidelity—and keeps per-turn latency and cache-miss blast radius bounded.
- **Compaction detection as a secondary alarm:** If `last_turn_prompt_tokens` drops by more than 40% between consecutive turns *without* a supervisor-initiated rotation, log a `silent_compaction_detected` event. That single metric immediately exposes misconfigured `compaction_ceiling` estimates across any runtime.

### 4.4 Practical Operational Checklist

For teams operating multi-runtime agent supervisors in production (**Inference**):

1. **Audit every runtime's actual compaction ceiling** (default `auto` window, `model.compressionThreshold`, `model_auto_compact_token_limit`) rather than copying nominal context numbers from model marketing pages.
2. **Pin or explicitly configure compaction behavior** where supported (e.g., recording `autoCompactWindow` or `model_auto_compact_token_limit` in supervisor-managed launch configs) so CLI upgrades do not silently shift compaction below your rotation threshold.
3. **Separate billing counters from context-pressure gauges** in dashboards and alerts—label them `cumulative_session_tokens` vs. `last_turn_prompt_tokens`.
4. **Monitor Turn-0 static overhead as a first-class metric** (`static_prefix_tokens` and `static_prefix_ratio`); treat anything above 25–30% of `effective_ceiling` as technical debt in tool/skill loading.
5. **Budget handoff generation explicitly:** measure the token cost of your handoff prompt + expected handoff output + one safety retry, and set `handoff_reserve_tokens` above that P95 value.

---

## References

- **Anthropic Prompt Caching Documentation** (`input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, total input formula): [docs.anthropic.com/en/docs/build-with-claude/prompt-caching](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
- **Anthropic Context Windows Documentation** (request accounting, `max_tokens`, thinking block preservation vs. stripping): [platform.claude.com/docs/en/build-with-claude/context-windows](https://platform.claude.com/docs/en/build-with-claude/context-windows.md)
- **Anthropic Engineering — Effective Context Engineering for AI Agents**: [anthropic.com/engineering/effective-context-engineering-for-ai-agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- **Claude Code Model Configuration & Auto-Compaction** (`auto` 400K window / ~367K trigger on 1M models, `/autocompact`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`): [code.claude.com/docs/en/model-config](https://code.claude.com/docs/en/model-config.md)
- **Claude Code Status Line Reference** (`context_window.total_input_tokens`, `current_usage`, `used_percentage` denominator change in v2.1.336): [code.claude.com/docs/en/statusline](https://code.claude.com/docs/en/statusline.md)
- **Claude Code Environment Variables** (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `DISABLE_AUTO_COMPACT`): [code.claude.com/docs/en/env-vars](https://code.claude.com/docs/en/env-vars.md)
- **Claude Code — Explore the Context Window** (Turn-0 static overhead breakdown): [code.claude.com/docs/en/context-window](https://code.claude.com/docs/en/context-window.md)
- **OpenAI Prompt Caching Guide** (`usage.input_tokens_details.cached_tokens`, Responses API usage): [platform.openai.com/docs/guides/prompt-caching](https://platform.openai.com/docs/guides/prompt-caching)
- **OpenAI Codex CLI Configuration Reference** (`model_context_window`, `model_auto_compact_token_limit`, `model_auto_compact_token_limit_scope`): [developers.openai.com/codex/config-reference](https://developers.openai.com/codex/config-reference)
- **Google Gemini API Reference — `usageMetadata`** (`promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`): [ai.google.dev/api/generate-content](https://ai.google.dev/api/generate-content)
- **Google Gemini CLI Configuration Reference** (`model.compressionThreshold` default `0.5`): [github.com/google-gemini/gemini-cli — docs/reference/configuration.md](https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/reference/configuration.md)
- **Lost in the Middle: How Language Models Use Long Contexts** (Liu et al., 2023 / TACL 2024): [arxiv.org/abs/2307.03172](https://arxiv.org/abs/2307.03172)
- **RULER: What's the Real Context Size of Your Long-Context Language Models?** (Hsieh et al., 2024): [arxiv.org/abs/2404.06654](https://arxiv.org/abs/2404.06654)
- **NoLiMa: Long-Context Evaluation Beyond Literal Matching** (Modarressi et al., 2025): [arxiv.org/abs/2502.05167](https://arxiv.org/abs/2502.05167)
- **Context Rot: How Increasing Input Tokens Impacts LLM Performance** (Chroma Research, 2025): [research.trychroma.com/context-rot](https://research.trychroma.com/context-rot)
