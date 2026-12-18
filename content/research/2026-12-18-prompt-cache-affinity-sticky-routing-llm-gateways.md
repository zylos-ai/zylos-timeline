---
date: "2026-12-18"
title: "Prompt Cache Affinity and Sticky Upstream Routing in Multi-Account LLM Gateways for Long-Lived AI Agents"
description: "A systems-level analysis of why naive load balancing destroys prompt-cache economics in multi-account LLM gateways—covering provider cache-isolation boundaries, rate-limit failover amplification, production cache-aware routers, and an implementable sticky-routing blueprint."
tags: ["research", "ai-agents", "prompt-caching", "llm-gateway", "routing", "cost-optimization"]
---

## Executive Summary

Organizations operating fleets of long-lived AI agents rarely route all traffic through a single API key or model endpoint. To scale past per-account rate limits, isolate billing, and survive regional outages, platform teams place a **multi-account, multi-deployment LLM gateway** in front of upstream providers—pooling multiple API keys, cloud accounts, regions, or self-hosted GPU replicas behind a single virtual model name. Yet conventional stateless load-balancing algorithms (`round-robin`, `simple-shuffle`, `least-busy`, or `lowest-latency`) quietly break the single largest cost and latency optimization in modern LLM serving: **prompt caching** (**Inference**).

- **Rotating an active agent session across isolated upstream accounts turns a 90–95% discount into a 10x–25x per-turn cost spike.** Across Anthropic, OpenAI, and Google Gemini, prompt caches are strictly isolated by organization, workspace, project, and processing region (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching), [Gemini Context Caching Docs](https://ai.google.dev/gemini-api/docs/caching)). When a stateless gateway sends Turn 12 of a 100K-token coding or research session to a different upstream account than Turn 11, the provider cannot reuse the warm KV cache; the request pays a full cache-write rate (`1.25x`–`2.0x` base input) instead of a `0.05x`–`0.10x` cache-read rate (**Inference**).
- **Naive HTTP 429 failover amplifies token rate-limit exhaustion instead of relieving it.** On Anthropic's Messages API, `cache_read_input_tokens` do **not** count toward Input Tokens Per Minute (ITPM) rate limits, whereas `cache_creation_input_tokens` and uncached `input_tokens` **do** (**Verified**, [Anthropic Rate Limits Docs](https://platform.claude.com/docs/en/api/rate-limits)). Failing an active 100K-token session over to a cold account on a transient 429 converts a ~1,000-ITPM cache-hit turn into a 100,000-ITPM cache-write turn on the fallback account—magnifying ITPM pressure by ~100x and triggering cascading 429 storms across the pool (**Inference**).
- **Modern inference routers converge on prefix- and session-aware placement with bounded load.** OpenAI exposes `prompt_cache_key` as a routing hint alongside prefix hashing (**Verified**, [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching)); LiteLLM provides `session_affinity` and `deployment_affinity` pre-call checks with configurable failover re-pinning (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing)); Kubernetes Gateway API Inference Extension (GAIE) and `llm-d` Router score backend pods via an Envoy `ext-proc` Endpoint Picker (EPP) (**Verified**, [GAIE Docs](https://gateway-api-inference-extension.sigs.k8s.io/), [llm-d Router](https://github.com/llm-d/llm-d-router)); and SGLang Router / vLLM Production Stack + LMCache balance prefix locality against queue imbalance (**Verified**, [SGLang Docs](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide), [vLLM Production Stack](https://github.com/vllm-project/production-stack), [LMCache](https://github.com/LMCache/LMCache)).
- **Production multi-account gateways require a four-part sticky-routing architecture.** Combining (1) a deterministic affinity-key hierarchy, (2) Consistent Hashing with Bounded Loads (CHBL) backed by a TTL-aligned soft-pin lease table, (3) a wait-versus-failover economic gate for transient 429s, and (4) net cache-miss attribution telemetry preserves warm prefixes across both hosted multi-account pools and self-hosted KV-cache clusters (**Inference**).

**Evidence labels.** **Verified** denotes provider mechanics, pricing multipliers, isolation rules, rate-limit semantics, or open-source router behavior confirmed directly against official documentation, source repositories, or published papers cited inline. **Inference** denotes quantitative cost modeling, failure-mode analysis, or architectural blueprints derived from those mechanisms.

---

## 1. Why Multi-Account LLM Gateways Silently Destroy Prompt Cache Hit Rates

### 1.1 The Economics of Long-Lived Agentic Prefixes

Unlike single-turn chat completions, autonomous AI agents exhibit an extreme **prefix-to-delta ratio**. Before the first user message arrives, an agent runtime assembles a large static prefix—system instructions, workspace rules, memory files, and dozens of tool/MCP schemas—frequently spanning 20K–60K tokens. As the agent executes a multi-step tool loop (reading files, running tests, inspecting diffs, calling APIs), every subsequent turn resends the entire prior conversation history plus a small incremental delta (typically 500–3,000 new tokens per turn) (**Inference**).

Over a 40-turn session whose active context grows from 40K to 140K tokens, the agent transmits roughly **3.6 million cumulative input tokens**, of which **>97%** are exact prefix repetitions of previous turns (**Inference**). Prompt caching exists specifically to make this workload economically viable: by storing precomputed Key-Value (KV) attention tensors for the shared prefix, providers skip redundant prefill computation and discount cached input tokens by 90%–95%.

A multi-account LLM gateway breaks this assumption whenever it treats consecutive turns of the same session as independent stateless HTTP requests. If Turn $t$ and Turn $t+1$ land on upstream credentials belonging to different cache-isolation domains, the KV tensors computed on Turn $t$ are invisible to Turn $t+1$.

### 1.2 Verified Provider Prompt-Caching Mechanics

Because cache-aware routing depends directly on each provider's write/read pricing multipliers, TTL windows, and isolation boundaries, gateway operators must ground routing policies in current provider specifications:

| Provider / Platform | Caching Mode & Controls | Min Prefix Length | Write Multiplier | Read Multiplier (Discount) | TTL / Retention | Cache Isolation Boundary |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Anthropic Messages API** ([Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)) | Opt-in via top-level automatic `cache_control` or explicit block breakpoints (`type: "ephemeral"`) | Model- and platform-specific (shorter prompts silently bypass cache) | `1.25x` (5m TTL)<br>`2.0x` (1h TTL) | `0.10x` (90% off) standard;<br>`0.05x` (95% off) on Claude Opus 5.5 & Sonnet 5.5 | 5 min default (refreshed free on hit) or `ttl: "1h"` | **Workspace-isolated** on Claude API, Claude Platform on AWS, & Microsoft Foundry; **org-isolated** on Amazon Bedrock & Google-managed Cloud |
| **OpenAI Responses / Chat API** ([Docs](https://developers.openai.com/api/docs/guides/prompt-caching)) | Automatic (implicit) + routing hint `prompt_cache_key`; `prompt_cache_options` (`ttl`: `"30m"` / `"12h"`) on GPT-5.6+; `prompt_cache_retention` (`"in_memory"` / `"24h"`) on earlier models | `1,024` tokens (GPT-5.6+; varies by settings on earlier models) | `1.25x` (default 30m TTL on GPT-5.6+); no write surcharge on legacy implicit | Up to **95% off** (model-dependent cached-input rate) | `in_memory`: ~5–10m idle (up to 1h); `24h`: ~30m typical, up to 24h; `30m`/`12h` on GPT-5.6+ | **Organization + regional processing boundary**; individual machines overflow above ~15 RPM per prefix/key |
| **Google Gemini API** ([Docs](https://ai.google.dev/gemini-api/docs/caching)) | Implicit by default on Gemini 2.5+ (Gemini 4 is implicit-only); explicit caching with custom TTL & storage billing on older models | `4,096` tokens on Gemini 4 / 3.8 / 3.6 / 3.1 Pro Preview (`1,024`–`2,048` on older 2.5) | `1.0x` currently; **`1.25x`** on Gemini 4 starting Jan 12, 2027 (opt-out available) | `0.05x` (95% off) on Gemini 4;<br>`0.10x` (90% off) on Gemini 3 / 2.5 (Standard/Priority) | Best-effort up to 24h RAM (+ up to 12h encrypted SSD on Gemini 4, excl. ZDR); guaranteed min 5m TTL on Gemini 4 from Jan 12, 2027 | **Project-isolated** (never shared across projects) |

Every cell in the table above is **Verified** directly against official provider documentation ([Anthropic Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [OpenAI Prompt Caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Gemini Context Caching](https://ai.google.dev/gemini-api/docs/caching)). Notice the industry convergence: across all three major providers, **cache reads are priced at 5%–10% of base input**, while **cache writes carry a 25%–100% surcharge** (`1.25x`–`2.0x`) on modern guaranteed-TTL tiers. That asymmetry—a **12.5x to 40x spread** between a cache hit and a cache write—is what makes upstream stickiness an architectural first-class requirement (**Inference**).

### 1.3 Quantitative Cost Math: The Mid-Conversation Rotation Penalty

Consider a concrete agentic session operating at a steady-state prompt size of **100,000 tokens** (e.g., 40K static prefix + 60K accumulated tool history) adding **2,000 new tokens** per turn over **40 turns**, billed against a representative base input rate of $B = \$2.00 / \text{MTok}$ (the published base input rate for Claude Sonnet 5.5, with `1.25x` 5-minute write and `0.05x` read; we also show the standard `0.10x` read tier for comparison) (**Verified** pricing multipliers, [Anthropic Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching); scenario math **Inference**):

- **Scenario A — Sticky Upstream (100% same account/workspace within TTL):**
  - Turn 1 writes 100K tokens at `1.25x`: $0.100 \times 1.25 \times \$2.00 = \$0.250$.
  - Turns 2–40 (39 turns) each read ~100K cached tokens and write 2K new tokens:
    - At `0.10x` read: $39 \times (0.100 \times 0.10 + 0.002 \times 1.25) \times \$2.00 = 39 \times \$0.025 = \$0.975$. **Total: $1.225.**
    - At `0.05x` read: $39 \times (0.100 \times 0.05 + 0.002 \times 1.25) \times \$2.00 = 39 \times \$0.015 = \$0.585$. **Total: $0.835.**

- **Scenario B — Stateless Round-Robin Across $N = 4$ Isolated Accounts (turns separated by >1.5 min, or 4 accounts rotating faster than cache reuse):**
  - If each turn lands on a different isolated account whose cache for that session is cold (or expired before the session cycles back after 4 turns), every turn rewrites the full ~100K prefix at `1.25x`:
    - $40 \times (0.100 \times 1.25) \times \$2.00 = \mathbf{\$10.00}$.
  - Even in a gentler case where a 4-account `simple-shuffle` pool keeps 4 warm copies alive simultaneously (because turns arrive every 10 seconds, well within the 5-minute TTL), the session still pays **4 cold writes instead of 1** and only matches the prefix from 3–4 turns ago on every hit—re-writing the intervening 6K–8K tokens on every hop.
  - On a **1-hour TTL (`2.0x` write)** with cold misses on account switches, the single-turn penalty jumps from `0.10x` to `2.0x`—a **20x per-turn cost spike** (or **40x** against a `0.05x` read tier) (**Inference**).

In short, an unpinned multi-account pool with $N$ accounts either **multiplies cold-write spend by $N$** (under fast turn cadences) or **destroys caching altogether** (under slower turn cadences where $N \times \Delta t_{\text{turn}} > \text{TTL}$) (**Inference**).

---

## 2. Cache Isolation Boundaries and Production Failure Modes

Routing bugs in multi-account gateways rarely throw HTTP errors; they manifest as silent margin erosion, elevated Time to First Token (TTFT), and mysterious 429 cascades. Five structural mechanisms drive these failures.

### 2.1 Account, Workspace, and Project Isolation Boundaries

A common misconception is that prompt caches are keyed purely by `(model, prompt_bytes)` globally inside a provider. In reality, providers enforce strict tenant-isolation boundaries to prevent side-channel inference across customers:

- **Anthropic:** Different organizations never share caches. Furthermore, on the **Claude API, Claude Platform on AWS, and Microsoft Foundry**, caches are isolated at the **workspace** level—meaning two API keys belonging to different workspaces inside the *same* organization build completely separate caches. Only on **Amazon Bedrock** and **Claude Models on Google Cloud (Google managed)** is isolation scoped to the organization rather than workspace (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#cache-storage-and-sharing)).
- **OpenAI:** Caches are never shared across organizations and cannot be reused across regional processing boundaries. Even *within* a single organization and region, cached states reside on individual inference machines; traffic exceeding roughly **15 requests per minute** for the same prefix/key can trigger overflow routing to cold machines (**Verified**, [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching)).
- **Google Gemini:** Implicit cache entries are isolated to the **Google Cloud / AI Studio project** (never served to another project). While Gemini 4 extends retention by spilling evicted RAM entries to encrypted durable SSD storage for up to 12 hours (except on Zero Data Retention projects, which stay RAM-only), switching API keys across two projects guarantees a miss (**Verified**, [Gemini Context Caching Docs](https://ai.google.dev/gemini-api/docs/caching)).

Any gateway pooling keys across multiple organizations, Anthropic workspaces, or Gemini projects creates **hard cache walls** between deployments in the same virtual model group (**Inference**).

### 2.2 Multi-Region and Multi-Cloud Routing Drift

Enterprise gateways frequently pool the same logical model across multiple clouds or regions—for example, routing Claude requests across Anthropic Direct, Amazon Bedrock (`us-east-1` / `us-west-2`), and Google Vertex AI, or routing OpenAI requests across regional deployments.

Beyond cross-cloud isolation, even *within a single cloud*, cross-region load balancers can silently erode cache hit rates. Amazon Bedrock's official prompt-caching documentation explicitly warns that while prompt caching works alongside **Cross-Region Inference** (which dynamically selects an optimal AWS Region from an inference profile), *"at times of high demand, these optimizations may lead to increased cache writes"* (**Verified**, [Amazon Bedrock Prompt Caching Docs](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)). When a gateway layers its own latency-based cross-region router on top of provider-side cross-region inference, active agent sessions bounce between regional KV pools during peak load—precisely when prefill capacity is scarcest (**Inference**).

### 2.3 Self-Hosted KV-Cache Pools Without Prefix Awareness

The exact same failure mode occurs in self-hosted inference clusters running **vLLM**, **SGLang**, or disaggregated prefill/decode architectures like **Mooncake** (**Verified**, [vLLM Production Stack](https://github.com/vllm-project/production-stack), [SGLang Docs](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide), [Mooncake](https://github.com/kvcache-ai/Mooncake)).

In a self-hosted pool of 8 GPU replicas, KV caches live in each replica's local HBM (unless offloaded to a shared distributed tier such as LMCache or Mooncake's KV store). If an L7 proxy (NGINX, Envoy, or a naive Kubernetes Service) distributes turns of a 64K-token agent loop round-robin across the 8 replicas, every turn lands on a replica that lacks the KV blocks from the previous turn. Instead of paying a dollar write surcharge, the operator pays in **GPU compute saturation and multi-second TTFT spikes**, slashing effective cluster throughput (**Inference**).

### 2.4 Rate-Limit (429) Failover Storms and ITPM Amplification

The most destructive interaction in multi-account gateways occurs when **reactive failover meets cache-aware rate limiting**.

On Anthropic's Messages API, default Input Tokens Per Minute (ITPM) rate limits are explicitly **cache-aware**:
- `input_tokens` (after the last cache breakpoint) **count toward ITPM**;
- `cache_creation_input_tokens` **count toward ITPM**;
- `cache_read_input_tokens` **do NOT count toward ITPM** (**Verified**, [Anthropic Rate Limits Docs](https://platform.claude.com/docs/en/api/rate-limits#cache-aware-itpm)).

Anthropic's own documentation illustrates that a 2,000,000 ITPM limit with an 80% cache hit rate yields 10,000,000 effective input tokens per minute (**Verified**, [Anthropic Rate Limits Docs](https://platform.claude.com/docs/en/api/rate-limits#cache-aware-itpm)). Now trace what happens when a fleet of 50 active 100K-token agent sessions shares Account A and Account B behind a naive failover router (**Inference**):

```text
  Steady State (Account A warm, 99% cache hit):
    100K prompt = 99K cache_read (0 ITPM) + 1K new input (1,000 ITPM)
    50 concurrent turns/min  -->  50,000 ITPM consumed on Account A (well under limit)

  Transient RPM/ITPM Burst --> Account A returns HTTP 429 (Retry-After: 3s)
    Naive Gateway immediately puts Account A in cooldown (30s) & fails over to Account B

  Failover Cascade (Account B is COLD for all 50 sessions):
    100K prompt = 0 cache_read + 100K cache_creation (100,000 ITPM per turn!)
    50 sessions fail over  -->  5,000,000 ITPM slammed into Account B (100x amplification!)
    Account B immediately returns HTTP 429 --> Gateway fails over to Account C (or bounces back)
```

Instead of smoothing load, immediate failover on a transient 429 **multiplies ITPM consumption by ~50x–100x**, turning a 3-second single-account micro-burst into a fleet-wide outage and a massive bill of wasted cache writes (**Inference**). Compounding this, Anthropic notes that a cache entry only becomes available for subsequent hits *after the first response starts* (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#cache-limitations)): if retries or parallel sub-requests race onto a cold account before the first write streams back, every concurrent request pays a duplicate full cache write (**Inference**).

### 2.5 Missing Affinity Keys and Proxy Header Stripping

Even when a gateway *supports* sticky routing, affinity frequently fails silently in the transport layer (**Inference**):

1. **Missing client session IDs:** Many agent CLIs and SDKs call standard `/v1/messages` or `/v1/chat/completions` endpoints without injecting a stable `x-session-id` header or `metadata.session_id` field, forcing the gateway to fall back to random selection.
2. **Route- and method-specific bypasses:** In LiteLLM, for example, official documentation notes that `session_affinity` applies to async Router methods and standard proxy routes (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`), but **sync Router methods** (`completion`, `responses`) skip it, **relay routes** (`/vllm`, `/azure`, `/azure_ai`, `/nvidia_nim`) do not carry the session ID (falling back to `deployment_affinity` only), **Vertex AI pass-through** skips both, and **legacy `usage-based-routing` (v1)** or **`priority` routing groups** bypass `session_affinity` entirely (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing#session-affinity-sticky-sessions)).
3. **Subtle prefix mutations in middleware:** If an intermediate proxy injects per-request timestamps, dynamic trace IDs, or reordered tool JSON into the `system` or `tools` block, it invalidates the prefix on *every* turn regardless of upstream stickiness. Anthropic's cache hierarchy (`tools` → `system` → `messages`) means any change to tool definitions invalidates all three tiers (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#what-invalidates-the-cache)).

---

## 3. Production Routing and Affinity Architectures (Survey)

Real-world LLM serving systems have evolved four distinct patterns to preserve prefix locality without sacrificing load balance.

### 3.1 OpenAI Prefix Hashing and `prompt_cache_key`

OpenAI solves intra-organization routing on the provider side by combining three signals inside each organization and processing region: (1) current machine load and available capacity, (2) a hash of the initial prompt tokens (including tool definitions), and (3) an optional caller-supplied **`prompt_cache_key`** (**Verified**, [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching)).

`prompt_cache_key` acts as a logical shard key: it groups requests that share a common prefix onto the same backend cache bucket while separating unrelated workflows. Crucially, OpenAI documents a **~15 RPM per-machine overflow threshold**: if a gateway assigns a single coarse `prompt_cache_key` (e.g., `"global-coding-agent"`) to hundreds of concurrent sessions, traffic overflows onto cold machines and cache hit rates collapse (**Verified**, [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching)). Effective gateways therefore scope `prompt_cache_key` to a fine-grained session or bounded worker shard—while still pinning the upstream *organization/account* on the gateway side (**Inference**).

### 3.2 LiteLLM Router: Pre-Call Affinity Checks and Cooldown Semantics

LiteLLM's `Router` defaults to `simple-shuffle` across deployments in a model group, alongside `least-busy`, `latency-based-routing`, `cost-based-routing`, and `usage-based-routing-v2` (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing)). To preserve upstream locality, LiteLLM implements **`session_affinity`** (pinning by session ID) and **`deployment_affinity`** (pinning by caller/virtual key) as `optional_pre_call_checks` that narrow the candidate pool to the pinned deployment *before* the primary routing strategy runs (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing#session-affinity-sticky-sessions)).

Two design details in LiteLLM's sticky-session implementation are directly instructive for gateway architects:

- **Idle-TTL refresh:** Every request refreshes the pin's TTL (`deployment_affinity_ttl_seconds`, default `3600` seconds), bounding idle gaps between turns rather than total session lifetime (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing#session-affinity-sticky-sessions)).
- **Sticky retention vs. re-pinning on failover:** When a pinned deployment enters cooldown, LiteLLM falls through to the remaining healthy deployments while **keeping the original pin** by default, so the session returns to its warm deployment once cooldown expires. Operators who prefer permanent migration after a cooldown can opt into `session_affinity_repin_on_failover: true`, which moves the pin only if the replacement succeeds while the original deployment is still cooled down or removed (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing#keep-the-replacement-after-failover)).

However, LiteLLM's `max_parallel_requests` limit fails immediately with a local 429 without queuing, and its default cooldown mechanism immediately diverts traffic away from a cooled-down deployment (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing#max-parallel-requests-async)). For high-token agent sessions, gateways often need a **bounded wait queue** on transient 429s before triggering a cold failover (**Inference**).

### 3.3 Kubernetes Gateway API Inference Extension (GAIE) and `llm-d` Router

For self-hosted Kubernetes inference fleets, the **Kubernetes Gateway API Inference Extension (GAIE)** defines the `InferencePool` API and the Endpoint Picker Protocol, while the **`llm-d` Router** (formerly *Inference Scheduler*, which consolidated the core Endpoint Picker implementation) acts as the production routing brain (**Verified**, [GAIE Docs](https://gateway-api-inference-extension.sigs.k8s.io/), [llm-d Router](https://github.com/llm-d/llm-d-router)).

Rather than relying on blind L4/L7 hashing, the proxy (Envoy, Istio, AgentGateway, or cloud ALB) intercepts each inference request and calls the **Endpoint Picker (EPP)** via Envoy's **`ext-proc`** (External Processing) protocol. The EPP runs an extensible **Filter → Score → Pick** pipeline that scores candidate model-server pods using real-time telemetry: prefix-cache affinity, active queue depth, KV-cache memory pressure, and loaded LoRA adapters (**Verified**, [llm-d Architecture](https://llm-d.ai/docs/architecture), [llm-d Router](https://github.com/llm-d/llm-d-router)). This architecture decouples stateful KV-locality scoring from the data-plane proxy.

### 3.4 SGLang Router and vLLM Production Stack + LMCache

Self-hosted serving stacks highlight two complementary approaches to prefix-aware load balancing:

- **SGLang Router (`sgl-router` / Model Gateway):** Maintains a lightweight, communication-free **approximate radix tree** mirroring SGLang's RadixAttention prefixes at token granularity. To prevent hot-spotting when many sessions share a popular prefix, it dynamically switches from highest-prefix-match routing to shortest-queue routing whenever cluster load imbalance exceeds both an absolute threshold (`balance_abs_threshold`) and a relative multiplier (`balance_rel_threshold`) (**Verified**, [SGLang Docs](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide), [LMSYS SGLang Router](https://lmsys.org/blog/2025-07-17-sglang-router/)).
- **vLLM Production Stack + LMCache:** Coordinates block-aligned KV reuse (matching PagedAttention block hashes) and offloads KV tensors out of GPU HBM into a tiered hierarchy (CPU RAM, local NVMe, and remote shared storage) via **LMCache**, decoupling KV-cache survival from individual engine crashes and allowing cross-instance reuse when a request must spill to another replica (**Verified**, [vLLM Production Stack](https://github.com/vllm-project/production-stack), [LMCache](https://github.com/LMCache/LMCache)).

Hosted API gateways cannot inspect provider GPU HBM or share KV tensors across separate cloud accounts—which means they must approximate these same locality guarantees at the **account/workspace/deployment** layer (**Inference**).

---

## 4. Architectural Blueprint for a Cache-Sticky Multi-Account LLM Gateway

To preserve prompt-cache hit rates across a heterogeneous pool of hosted API accounts (and optional self-hosted replicas) without creating hot spots or 429 storms, a production agent gateway should implement four coordinated subsystems (**Inference**).

### 4.1 Affinity Key Hierarchy

Never rely on a single optional header. Extract a canonical `affinity_key` using a deterministic fallback chain, always namespaced by `(tenant_id, logical_model_group)`:

```text
Incoming Agent Request
  │
  ├─► 1. Explicit Session / Conversation ID
  │      (x-session-id, metadata.session_id, previous_response_id, or thread_id)
  │         └─ Highest precision: pins a single multi-turn agent trajectory
  │
  ├─► 2. Provider Cache Hint
  │      (request.prompt_cache_key)
  │         └─ Explicit workflow/shard hint; respects caller-chosen granularity
  │
  ├─► 3. Canonical Prefix Fingerprint (Fallback for stateless/untagged CLIs)
  │      SHA-256( canonical_json(tools) || system_prompt || messages[0] )
  │         └─ Recovers cache locality even when the client omits session headers;
  │            only hashes stable Turn-0 + first-message prefix so Turn t and Turn t+1
  │            map to the exact same key as messages[] grows!
  │
  └─► 4. Caller / Virtual Key ID (Last-resort coarse affinity)
         └─ Prevents cross-account thrashing for single-agent API keys
```

A subtle trap in Level 3 is hashing the *entire* `messages` array: because `messages` grows on every turn, hashing the full array changes the key on every turn and defeats stickiness. Hashing only `tools + system + messages[0]` (the invariant root of the conversation) keeps the fingerprint stable across Turns 1 through $N$ while still separating distinct sessions (**Inference**).

### 4.2 Consistent Hashing with Bounded Loads (CHBL) + Soft-Pinned Lease Table

Pure consistent hashing keeps sessions sticky when an upstream account is added or removed, but—as Mirrokni, Thorup, and Zadimoghaddam proved—unconstrained consistent hashing suffers $\Theta(\log n / \log\log n)$ load imbalance across $n$ backends (**Verified**, [Mirrokni, Thorup, & Zadimoghaddam, 2016/2017](https://arxiv.org/abs/1608.01350)). Their **Consistent Hashing with Bounded Loads (CHBL)** algorithm resolves this by capping every backend's load at $\lceil c \cdot m / n \rceil$ (for balancing factor $c = 1 + \epsilon > 1$, e.g., $c = 1.25$) and probing clockwise on the ring to the next backend with remaining capacity, preserving minimal key movement while guaranteeing bounded overload (**Verified**, [arXiv:1608.01350](https://arxiv.org/abs/1608.01350)).

In a multi-account LLM gateway, pair CHBL with a **TTL-aligned soft-pin lease table** (stored in Redis for multi-replica gateways):

1. **Lease lookup first:** Check `lease[affinity_key]`. If an active lease exists pointing to upstream $U$, prefer $U$—even if a new upstream account was recently added to the ring—so in-flight sessions never suffer a mid-conversation cache wipe during pool scaling.
2. **TTL alignment:** Set `lease_ttl` slightly above the upstream provider's cache TTL (e.g., `6 minutes` for Anthropic's 5-minute ephemeral tier, `65 minutes` for Anthropic's 1-hour tier, `35 minutes` for OpenAI's 30-minute tier), refreshed on every successful response. Once a session goes idle past the provider's cache TTL, the lease expires naturally and CHBL rebalances the session cleanly on its next wake-up.
3. **Cold placement via CHBL:** When no lease exists (new session or expired cache), compute the upstream via CHBL weighted by each account's effective ITPM/RPM quota and current active-session load, then write `lease[affinity_key] = U`.

### 4.3 Wait-vs-Failover Economics on HTTP 429

When the pinned upstream $U$ returns HTTP `429` (rate limited) or hits a local concurrency cap, the gateway must **not** blindly fail over to a cold account. Instead, evaluate whether waiting briefly on warm upstream $U$ is cheaper and safer than paying a cold cache rewrite on fallback upstream $V$ (**Inference**):

```python
# Cache-Sticky Routing & Wait-vs-Failover Decision Engine (Pseudocode)

def route_request(req, pool):
    key = extract_affinity_key(req)              # session_id > prompt_cache_key > root_prefix_hash
    lease = lease_store.get(key)
    primary = lease.upstream if (lease and lease.upstream.in_pool) else chbl_select(key, pool)

    # Estimate whether primary is likely warm for this session
    is_warm = (
        lease is not None
        and lease.upstream == primary
        and (now() - lease.last_hit_ts) < primary.provider_cache_ttl
        and lease.last_cached_tokens >= primary.min_cache_tokens
    )

    resp = try_dispatch(primary, req)
    if resp.ok:
        lease_store.refresh(key, primary, ttl=primary.lease_ttl, cached_tokens=resp.total_prompt_tokens)
        return resp

    # Hard auth/billing/5xx outage -> failover immediately (do not wait on dead upstream)
    if resp.status in (401, 403, 500, 502, 503, 529) or resp.is_hard_quota_exhausted:
        return failover_cold(req, key, exclude={primary}, repin=True)

    # Transient HTTP 429 (RPM / ITPM / concurrency burst)
    if resp.status == 429:
        retry_after = clamp(resp.retry_after_sec or default_backoff(primary), 0.5, 30.0)

        # Economic & ITPM-amplification gate:
        #   - Cost of waiting: latency_penalty(retry_after)
        #   - Cost of cold failover:
        #       dollar_rewrite_delta = cached_tokens * (write_mult - read_mult) * base_price
        #       itpm_amplification   = cached_tokens / max(1, est_new_tokens)
        max_wait_sec = compute_wait_budget(
            is_warm=is_warm,
            cached_tokens=lease.last_cached_tokens if lease else 0,
            write_to_read_ratio=primary.write_mult / primary.read_mult,
            interactive_sla_sec=req.latency_budget_sec,   # e.g., 8s interactive, 25s background agent
        )

        if is_warm and retry_after <= max_wait_sec and primary.inflight_waiters < primary.max_waiters:
            sleep_with_jitter(retry_after)                # bounded, jittered wait prevents thundering herd
            retry_resp = try_dispatch(primary, req)
            if retry_resp.ok:
                lease_store.refresh(key, primary, ttl=primary.lease_ttl, cached_tokens=retry_resp.total_prompt_tokens)
                return retry_resp

        # Failover only when wait budget is exceeded or retry still 429s.
        # Keep original pin if primary is merely in brief cooldown; repin only if
        # primary is unhealthy/saturated long-term or fallback now holds a larger warm prefix.
        return failover_cold(req, key, exclude={primary}, repin=should_repin(primary, lease))
```

Why this gate works in production (**Inference**):

- **Warm sessions absorb brief micro-bursts instead of amplifying them:** For a 100K-token agent session with a 12.5x–25x write/read spread and a ~100x ITPM amplification factor, waiting **2–8 seconds** (respecting the provider's `retry-after` header with jitter) on the warm account is overwhelmingly superior to failing over to a cold account that will immediately consume 100K ITPM and risk a secondary 429.
- **Cold sessions fail over immediately:** If `is_warm` is `False` (Turn 1 of a new session, or an idle session whose cache already expired), `max_wait_sec = 0`—there is zero warm cache to protect, so the router immediately shifts the request to another healthy account in the pool.
- **Bounded waiter cap prevents queue collapse:** Capping `primary.inflight_waiters` guarantees that if an account truly stalls (rather than experiencing a brief 429), overflow traffic spills cleanly instead of exhausting gateway memory or worker threads.
- **Asymmetric re-pinning prevents ping-pong:** Once a failover request *does* pay the cold cache-write cost on fallback account $V$, bouncing back to account $U$ on the very next turn pays *another* write penalty if $U$'s cache has since expired or diverged. Re-pin to $V$ whenever $V$ successfully writes a fresh prefix while $U$ remains in cooldown; keep $U$ pinned only if $U$'s outage was sub-second and $U$ still holds the warmer history.

### 4.4 Observability and Net Cache-Miss Attribution

Standard gateway dashboards report only aggregate `cache_hit_rate = cached_tokens / total_input_tokens`, which hides *why* misses occurred (Turn-1 cold starts, idle TTL expirations, prompt mutations, or gateway upstream switches). A cache-aware gateway should emit four attribution metrics per logical model group (**Inference**):

1. **`upstream_switch_count` (per session):** How many times an active session switched upstream accounts within a single cache-TTL window. Healthy steady state is near `0`.
2. **`cache_rewrite_after_switch_rate` vs. `same_upstream_rewrite_rate`:** Separating unexpected cache rewrites (where `cache_creation_input_tokens > 0.5 * prev_total_prompt_tokens`) by whether the upstream changed on that turn immediately isolates **gateway routing bugs** from **client-side prefix mutations** (e.g., an agent modifying tool schemas mid-session).
3. **`net_cache_miss_cost_usd`:** Never report total request cost as "miss cost." Attribute the exact counterfactual penalty:
   $$\text{net\_miss\_cost} = \text{unexpected\_rewrite\_tokens} \times (\text{write\_mult} - \text{read\_mult}) \times \text{base\_input\_price}$$
   This measures the true recoverable dollar waste caused by cache-breaking hops.
4. **`wait_vs_failover_savings`:** Track how many warm 429s succeeded after a bounded jittered wait—alongside the avoided cold-write tokens and avoided ITPM amplification—so operators can tune `max_wait_sec` empirically.

### 4.5 Co-Designing Agent Supervisors and Gateways Around Cache TTLs

Finally, prompt-cache affinity is a **co-design problem** between the LLM gateway and the AI agent supervisor (**Inference**):

- **Propagate stable session identity end-to-end:** Agent supervisors should pass a deterministic `session_id` (and `prompt_cache_key` where supported) on every outbound request, and audit proxy configs to ensure relay/pass-through routes never strip it.
- **Align TTL selection with agent cadence:** Use 5-minute ephemeral caching for tight tool-use loops (turns every 5–60 seconds); switch to 1-hour TTL (`2.0x` write) or extended retention (`30m`/`12h`/`24h`) only when the expected inter-turn gap routinely exceeds 5 minutes (e.g., waiting on human approvals or slow external CI jobs), where avoiding repeated `1.25x` cold rewrites pays back the higher initial write cost.
- **Coordinate idle session reclaim and heartbeats with cache TTL:** If a supervisor runs periodic keep-alive checks or schedules background turns slightly *after* the 5-minute TTL (say, every 6 minutes), every tick pays a cold cache write. Either keep active-loop intervals inside the TTL window or allow idle sessions to sleep cleanly until genuinely needed—never run "just-past-TTL" polling loops.
- **Freeze Turn-0 prefixes mid-session:** Keep `tools` and `system` byte-identical across turns; when adding new instructions or tools mid-conversation on supporting models, append them inside `messages` rather than mutating the top-level prefix (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#what-invalidates-the-cache)).

---

## References

- **Anthropic Prompt Caching Documentation** (`cache_control`, 5-minute vs. 1-hour TTLs, `1.25x`/`2.0x`/`0.10x`/`0.05x` multipliers, organization vs. workspace isolation, cache invalidation hierarchy, concurrent request behavior): [platform.claude.com/docs/en/build-with-claude/prompt-caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- **Anthropic Rate Limits Documentation** (cache-aware ITPM: `cache_read_input_tokens` excluded from ITPM, `cache_creation_input_tokens` and `input_tokens` counted toward ITPM, `retry-after` header): [platform.claude.com/docs/en/api/rate-limits](https://platform.claude.com/docs/en/api/rate-limits)
- **OpenAI Prompt Caching Guide** (`prompt_cache_key`, `prompt_cache_retention`, `prompt_cache_options`, 1,024-token minimum, up to 95% discount, ~15 RPM per-machine overflow, organization and regional processing boundaries): [developers.openai.com/api/docs/guides/prompt-caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- **Google Gemini API — Context Caching** (implicit vs. explicit caching, 4,096-token floor on Gemini 4/3, 95%/90% read discounts, Jan 12, 2027 Gemini 4 `1.25x` write & 5m TTL guarantee, project isolation, RAM vs. 12h SSD durable storage): [ai.google.dev/gemini-api/docs/caching](https://ai.google.dev/gemini-api/docs/caching)
- **Amazon Bedrock Prompt Caching Documentation** (explicit/implicit caching, 5m/1h TTLs, Cross-Region Inference increased-cache-writes caveat): [docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)
- **LiteLLM Router Documentation** (routing strategies, `session_affinity`, `deployment_affinity`, `deployment_affinity_ttl_seconds`, `session_affinity_repin_on_failover`, `max_parallel_requests`, cooldowns, and documented bypass conditions): [docs.litellm.ai/docs/routing](https://docs.litellm.ai/docs/routing)
- **Kubernetes Gateway API Inference Extension (GAIE)** (`InferencePool` API, Endpoint Picker Protocol): [gateway-api-inference-extension.sigs.k8s.io](https://gateway-api-inference-extension.sigs.k8s.io/)
- **llm-d Architecture & llm-d Router** (Endpoint Picker via Envoy `ext-proc`, Filter-Score-Pick prefix-cache-aware scheduling): [llm-d.ai/docs/architecture](https://llm-d.ai/docs/architecture), [github.com/llm-d/llm-d-router](https://github.com/llm-d/llm-d-router)
- **SGLang Router / Model Gateway** (approximate radix-tree cache-aware routing, `balance_abs_threshold` and `balance_rel_threshold`): [docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide), [lmsys.org/blog/2025-07-17-sglang-router](https://lmsys.org/blog/2025-07-17-sglang-router/)
- **vLLM Production Stack & LMCache** (prefix-aware request routing, tiered GPU/CPU/SSD/remote KV-cache offloading and reuse): [github.com/vllm-project/production-stack](https://github.com/vllm-project/production-stack), [github.com/LMCache/LMCache](https://github.com/LMCache/LMCache)
- **Mooncake** (KVCache-centric disaggregated prefill/decode architecture): [github.com/kvcache-ai/Mooncake](https://github.com/kvcache-ai/Mooncake)
- **Consistent Hashing with Bounded Loads** (Mirrokni, Thorup, & Zadimoghaddam, 2016/2017): [arxiv.org/abs/1608.01350](https://arxiv.org/abs/1608.01350)
