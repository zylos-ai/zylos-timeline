---
date: "2026-12-18"
title: "Prompt Cache Affinity and Sticky Upstream Routing in Multi-Account LLM Gateways for Long-Lived AI Agents"
description: "A systems-level analysis of why naive load balancing destroys prompt-cache economics in multi-account LLM gateways—covering provider cache-isolation boundaries, rate-limit failover amplification, production cache-aware routers, and an implementable sticky-routing blueprint."
tags: ["research", "ai-agents", "prompt-caching", "llm-gateway", "routing", "cost-optimization"]
---

## Executive Summary

Organizations operating fleets of long-lived AI agents rarely route all traffic through a single API key or model endpoint. To scale past per-account rate limits, isolate billing, and survive regional outages, platform teams place a **multi-account, multi-deployment LLM gateway** in front of upstream providers—pooling multiple API keys, cloud accounts, regions, or self-hosted GPU replicas behind a single virtual model name. Yet conventional stateless load-balancing algorithms (`round-robin`, `simple-shuffle`, `least-busy`, or `lowest-latency`) quietly break the single largest cost and latency optimization in modern LLM serving: **prompt caching** (**Inference**).

- **Rotating an active agent session across isolated upstream accounts can turn a 90–95% read discount into a ~10x–23x per-turn cost spike on modern write-surcharge tiers.** Across Anthropic, OpenAI, and Google Gemini, prompt caches are strictly isolated by organization, workspace, project, or processing region (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching), [Gemini Context Caching Docs](https://ai.google.dev/gemini-api/docs/caching)). When a stateless gateway sends Turn 12 of a 102K-token coding or research session to an isolated upstream account with no warm entry for that prefix, the request pays a full cache-write rate (`1.25x`–`2.5x` base input on documented write-surcharge tiers, or `1.0x` on no-surcharge implicit tiers) instead of a model-specific `0.05x`–`0.10x` cache-read rate; in the 100K-prefix + 2K-delta worked example below, that is a `10.2x`–`22.7x` per-turn jump on Anthropic's 5m/1h tiers (**Inference**).
- **Naive HTTP 429 failover can sharply amplify attempted token rate-limit demand on cache-aware endpoints.** On Anthropic's Messages API, default `cache_read_input_tokens` do **not** count toward Input Tokens Per Minute (ITPM) rate limits, whereas `cache_creation_input_tokens` and uncached `input_tokens` **do** (**Verified**, [Anthropic Rate Limits Docs](https://platform.claude.com/docs/en/api/rate-limits)). In an illustrative 100K-token session with 99% cache hit rate on that endpoint, failing over to a cold account turns ~1,000 ITPM of steady-state demand into 100,000 ITPM of attempted cache-write demand—a ~100x demand spike on the fallback account that can trigger cascading 429 storms across the pool (**Inference**).
- **Modern inference routers converge on prefix- and session-aware placement with bounded load.** OpenAI exposes `prompt_cache_key` as a routing hint alongside prefix hashing (**Verified**, [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching)); LiteLLM provides `session_affinity` and `deployment_affinity` pre-call checks with configurable failover re-pinning (**Verified**, [LiteLLM Router Docs](https://docs.litellm.ai/docs/routing)); Kubernetes Gateway API Inference Extension (GAIE) and `llm-d` Router score backend pods via an Envoy `ext-proc` Endpoint Picker (EPP) (**Verified**, [GAIE Docs](https://gateway-api-inference-extension.sigs.k8s.io/), [llm-d Router](https://github.com/llm-d/llm-d-router)); and SGLang Router / vLLM Production Stack + LMCache balance prefix locality against queue imbalance (**Verified**, [SGLang Router](https://github.com/sgl-project/sglang/tree/main/sgl-router), [SGLang DP/DPA Router Guide](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide), [vLLM Production Stack](https://github.com/vllm-project/production-stack), [LMCache](https://github.com/LMCache/LMCache)).
- **Production multi-account gateways require a four-part sticky-routing architecture.** Combining (1) a deterministic affinity-key hierarchy, (2) Consistent Hashing with Bounded Loads (CHBL) backed by a TTL-aligned soft-pin lease table, (3) a wait-versus-failover economic gate for transient 429s, and (4) net cache-miss attribution telemetry preserves warm prefixes across both hosted multi-account pools and self-hosted KV-cache clusters (**Inference**).

**Evidence labels.** **Verified** denotes provider mechanics, pricing multipliers, isolation rules, rate-limit semantics, or open-source router behavior confirmed directly against official documentation, source repositories, or published papers cited inline. **Inference** denotes quantitative cost modeling, failure-mode analysis, or architectural blueprints derived from those mechanisms.

---

## 1. Why Multi-Account LLM Gateways Silently Destroy Prompt Cache Hit Rates

### 1.1 The Economics of Long-Lived Agentic Prefixes

Unlike single-turn chat completions, autonomous AI agents exhibit an extreme **prefix-to-delta ratio**. Before the first user message arrives, an agent runtime assembles a large static prefix—system instructions, workspace rules, memory files, and dozens of tool/MCP schemas—frequently spanning 20K–60K tokens. As the agent executes a multi-step tool loop (reading files, running tests, inspecting diffs, calling APIs), every subsequent turn resends the entire prior conversation history plus a small incremental delta (typically 500–3,000 new tokens per turn) (**Inference**).

Over a 40-turn session whose active context grows from 40K to 140K tokens, the agent transmits roughly **3.6 million cumulative input tokens**, of which **>97%** are exact prefix repetitions of previous turns (**Inference**). Prompt caching exists specifically to make this workload economically viable: by storing precomputed Key-Value (KV) attention tensors for the shared prefix, providers skip redundant prefill computation and discount cached input tokens by 90%–95%.

A multi-account LLM gateway breaks this assumption whenever it treats consecutive turns of the same session as independent stateless HTTP requests. If Turn $t$ and Turn $t+1$ land on upstream credentials belonging to different cache-isolation domains, the KV tensors computed on Turn $t$ are invisible to Turn $t+1$.

### 1.2 Verified Provider Prompt-Caching Mechanics

Because cache-aware routing depends directly on each provider's write/read pricing multipliers, guaranteed vs. best-effort lifetime windows, and isolation boundaries, gateway operators must ground routing policies in current, model-specific provider specifications (all details below **Verified** against official provider documentation):

- **Anthropic Messages API** ([Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching))
  - **Caching Mode & Controls:** Opt-in via top-level automatic `cache_control` or explicit block breakpoints (`type: "ephemeral"`).
  - **Min Prefix Length:** Model- and platform-specific (prompts below the model's threshold silently bypass caching).
  - **Write Multiplier:** `1.25x` base input for the 5-minute TTL tier; `2.0x` base input for the 1-hour TTL tier (`ttl: "1h"`).
  - **Read Multiplier (Discount):** `0.10x` (90% off) on standard models; `0.05x` (95% off) on Claude Opus 5.5 and Sonnet 5.5.
  - **TTL / Retention (Guaranteed vs. Best-Effort):** Ephemeral 5-minute default TTL (refreshed at no extra write charge on cache hit) or explicit 1-hour TTL (`ttl: "1h"`).
  - **Cache Isolation Boundary:** **Workspace-isolated** on Claude API, Claude Platform on AWS, and Microsoft Foundry; **organization-isolated** on Amazon Bedrock and Claude Models on Google Cloud (Google-managed).

- **OpenAI Responses / Chat API** ([Docs](https://developers.openai.com/api/docs/guides/prompt-caching))
  - **Caching Mode & Controls:** Automatic (implicit) plus caller routing hint `prompt_cache_key`; `prompt_cache_options` (`ttl`: `"30m"` or `"12h"`) on GPT-5.6+ (with explicit-only breakpoint control available); `prompt_cache_retention` (`"in_memory"` or `"24h"`) on earlier models.
  - **Min Prefix Length:** `1,024` tokens on GPT-5.6+ (varies by model and settings on earlier models).
  - **Write Multiplier (Model-Specific):** On GPT-5.6+, `1.25x` standard uncached input for the default 30-minute lifetime and `2.5x` for the 12-hour lifetime; earlier models using legacy implicit caching carry no write surcharge (`1.0x`).
  - **Read Multiplier (Discount):** Model-dependent cached-input rate: `0.10x` (90% off) on GPT-5.6+ tiers, and up to **95% off** on documented discounted models (check API pricing per model).
  - **TTL / Retention (Guaranteed vs. Best-Effort):** On GPT-5.6+, documented minimum lifetimes of `30m` (default) or `12h`; on earlier models, best-effort `in_memory` (~5–10m idle, up to 1h) or `24h` (~30m typical, up to 24h) subject to eviction.
  - **Cache Isolation Boundary:** **Organization + regional processing boundary**; even within the same org/region, individual inference machines can overflow onto cold machines above ~15 requests per minute per prefix/key.

- **Google Gemini API** ([Docs](https://ai.google.dev/gemini-api/docs/caching))
  - **Caching Mode & Controls:** Implicit by default on Gemini 2.5+ (Gemini 4 is implicit-only); explicit caching with custom TTL and storage billing on supported older models.
  - **Min Prefix Length:** `4,096` tokens on Gemini 4, Gemini 3.8 Flash, Gemini 3.6 Flash, and Gemini 3.1 Pro Preview (`1,024`–`2,048` on older Gemini 2.5 models).
  - **Write Multiplier (Current vs. Scheduled):** No write surcharge today (`1.0x` on implicit caching); starting **January 12, 2027**, cache writes on all **Gemini 4** models cost **`1.25x`** the service tier's base input rate (opt-out available).
  - **Read Multiplier (Discount):** `0.05x` (95% off) on Gemini 4 (all tiers); `0.10x` (90% off) on Gemini 3.8 Flash / 3.6 Flash (all tiers) and Gemini 3.1 Pro Preview (Standard/Priority; 80% off on Flex/Batch), and up to 90% off on Gemini 2.5 models.
  - **TTL / Retention (Guaranteed vs. Best-Effort):** Currently opportunistic/best-effort (no guaranteed retention window: up to 24h in RAM, plus up to 12h in encrypted durable SSD on Gemini 4 except Zero Data Retention projects); starting **January 12, 2027**, Gemini 4 adds a **guaranteed default minimum 5-minute TTL**.
  - **Cache Isolation Boundary:** **Project-isolated** (never shared across Google Cloud / AI Studio projects).

Notice the industry convergence: on documented modern tiers, **cache reads are priced at 5%–10% of base input** (model- and tier-dependent), while **minimum-lifetime cache writes carry a 25%–150% surcharge** (`1.25x`–`2.5x`, with no-surcharge `1.0x` writes remaining on legacy/opportunistic implicit tiers). That asymmetry—a **12.5x to 40x raw prefix-token spread** between a cache hit and a cache write on write-surcharge tiers—makes upstream stickiness an architectural first-class requirement (**Inference**).

### 1.3 Quantitative Cost Math: The Mid-Conversation Rotation Penalty

Consider a concrete illustrative agentic workload with a **fixed, identical 100,000-token reusable prefix** (for example, a static system/workspace/codebase prefix) plus **2,000 new tokens** per turn (**102,000 identical total input tokens on every turn**, totaling **4.08M input tokens** over **40 turns**; note that naive sliding-window compaction of conversation history would alter the prefix and invalidate cache hits, while an uncompacted append-only history would grow monotonically each turn). We bill both scenarios against identical 102K-token inputs at a representative base input rate of $B = \$2.00 / \text{MTok}$ (the published base input rate for Claude Sonnet 5.5, with `1.25x` 5-minute write and `0.05x` read; we also show Anthropic's standard `0.10x` read tier for comparison) (**Verified** pricing multipliers, [Anthropic Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching); scenario math **Inference**):

- **Scenario A — Sticky Upstream (100% same account/workspace within TTL, no unexpected eviction):**
  - Turn 1 writes all 102K input tokens into cache at `1.25x`: $0.102 \times 1.25 \times \$2.00 = \$0.255$.
  - Turns 2–40 (39 turns) each read 100K cached tokens and write the 2K new tokens into cache at `1.25x` (if the 2K tail sits after the last breakpoint and is billed as uncached `1.0x` input instead, each warm turn is $\$0.001$ lower):
    - At `0.10x` read: $39 \times (0.100 \times 0.10 + 0.002 \times 1.25) \times \$2.00 = 39 \times \$0.025 = \$0.975$. **40-turn total: $1.230.**
    - At `0.05x` read: $39 \times (0.100 \times 0.05 + 0.002 \times 1.25) \times \$2.00 = 39 \times \$0.015 = \$0.585$. **40-turn total: $0.840.**

- **Scenario B — Stateless Round-Robin Across $N = 4$ Isolated Accounts (each turn lands on an account whose cache is cold or expired because $N \times \Delta t_{\text{turn}} > \text{TTL}$):**
  - Every turn sends the exact same 102K input tokens and rewrites all 102K tokens cold at `1.25x`:
    - $40 \times (0.102 \times 1.25) \times \$2.00 = 40 \times \$0.255 = \mathbf{\$10.200}$ (**8.3x** Scenario A at `0.10x` read and **12.1x** at `0.05x` read across the session; **10.2x** and **17.0x** per warm turn).
  - Separately, in a **growing append-only conversation** (where each turn appends 2K new tokens to uncompacted history) under a fast 10-second turn cadence across 4 `simple-shuffle` accounts (keeping 4 warm copies alive within a 5-minute TTL), the session still pays **4 cold writes instead of 1** and only matches the prefix from 3–4 turns ago on every hop—re-writing the intervening 6K–8K newly appended tokens on every switch.
  - On a **1-hour TTL (`2.0x` write)** with cold misses on account switches in the fixed-prefix 102K workload, a cold turn costs $\$0.408$ versus a warm turn of $\$0.028$ (`0.10x` read, **14.6x**) or $\$0.018$ (`0.05x` read, **22.7x**) (**Inference**).

In short, an unpinned multi-account pool with $N$ isolated accounts either **multiplies cold-write spend by up to $N$** (under fast turn cadences) or **destroys caching altogether** (under slower turn cadences where $N \times \Delta t_{\text{turn}} > \text{TTL}$). Note that switching accounts forces a cold miss specifically when the destination isolated domain holds no matching warm entry—and conversely, staying on the same domain still cannot prevent misses caused by TTL expiry, capacity eviction, or provider-side overflow (**Inference**).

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

Beyond cross-cloud isolation, even *within a single cloud*, cross-region load balancers can silently erode cache hit rates. Amazon Bedrock's official prompt-caching documentation explicitly warns that while prompt caching works alongside **Cross-Region Inference** (which dynamically selects an optimal AWS Region from an inference profile), *"At times of high demand, these optimizations may lead to increased cache writes."* (**Verified**, [Amazon Bedrock Prompt Caching Docs](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html)). When a gateway layers its own latency-based cross-region router on top of provider-side cross-region inference, active agent sessions bounce between regional KV pools during peak load—precisely when prefill capacity is scarcest (**Inference**).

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
    100K prompt = 0 cache_read + 100K cache_creation (100,000 ITPM attempted per turn!)
    50 sessions fail over  -->  5,000,000 ITPM attempted demand sent to Account B (100x spike!)
    Account B rejects excess requests with HTTP 429 --> Gateway fails over to Account C (or bounces back)
```

Instead of smoothing load, immediate failover on a transient 429 **multiplies attempted ITPM demand by ~50x–100x** in this high-hit-rate Anthropic Messages API scenario (even when Account B rejects most of those 5,000,000 attempted tokens with 429 before admitting or billing them), turning a 3-second single-account micro-burst into a fleet-wide outage and wasted cold cache writes on whichever requests do slip through (**Inference**). Compounding this, Anthropic notes that a cache entry only becomes available for subsequent hits *after the first response starts* (**Verified**, [Anthropic Prompt Caching Docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#cache-limitations)): if retries or parallel sub-requests race onto a cold account before the first write streams back, every concurrent request pays a duplicate full cache write (**Inference**).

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

- **SGLang Router (`sgl-router`):** Tokenizes incoming requests and maintains a local **radix tree** built from engine-published KV-cache events (or delegates prefix lookup to an optional external KV indexer) to match cached prefixes at token granularity (`--policy cache_aware`, requiring at least `--cache-affinity-min-matched-tokens`, default `1024`, alongside `--policy session_aware` for session-header affinity). To prevent hot-spotting when many sessions share a popular prefix, `--affinity-mode balanced` samples an alternative engine and switches away from the preferred engine only when its load exceeds **both** a relative factor (`alternative * --affinity-load-factor`, default `4`) and an absolute gap (`alternative + --affinity-load-gap`), measured by `--affinity-balanced-by` (`prefill-tokens` by default, or `running-requests`), falling back to `power_of_two` when no preferred engine exists or admission caps are reached (**Verified**, [SGLang Router README](https://github.com/sgl-project/sglang/tree/main/sgl-router), [SGLang DP/DPA Router Guide](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide)).
- **vLLM Production Stack + LMCache:** Coordinates block-aligned KV reuse (matching PagedAttention block hashes) and offloads KV tensors out of GPU HBM into a tiered hierarchy (CPU RAM, local NVMe, and remote shared storage) via **LMCache**, decoupling KV-cache survival from individual engine crashes and allowing cross-instance reuse when a request must spill to another replica (**Verified**, [vLLM Production Stack](https://github.com/vllm-project/production-stack), [LMCache](https://github.com/LMCache/LMCache)).

Hosted API gateways cannot inspect provider GPU HBM or share KV tensors across separate cloud accounts—which means they must approximate these same locality guarantees at the **account/workspace/deployment** layer (**Inference**).

---

## 4. Architectural Blueprint for a Cache-Sticky Multi-Account LLM Gateway

To preserve prompt-cache hit rates across a heterogeneous pool of hosted API accounts (and optional self-hosted replicas) without creating hot spots or 429 storms, a production agent gateway should implement four coordinated subsystems (**Inference**).

### 4.1 Stateful Continuation Binding and Affinity Key Hierarchy

First, **separate provider-stateful continuations from stateless cache affinity.** Request fields that reference server-side conversation state—such as OpenAI's `previous_response_id` (which identifies a specific prior response and **changes on every continuation turn**) or provider-managed `thread_id` handles—cannot be hashed directly as a stable session key (hashing `previous_response_id` produces a different key every turn) and **cannot generally be replayed under a different upstream account, model, or provider** (**Inference**; [OpenAI Prompt Caching Guide](https://developers.openai.com/api/docs/guides/prompt-caching)). When a request carries a provider continuation reference:

1. **Resolve to tenant-authorized origin:** Look up `(tenant_id, continuation_ref)` in a gateway state table mapping each response/thread ID to `(stable_session_id, origin_deployment, model_id)`. Reject cross-tenant references.
2. **Route strictly to origin—or reconstruct explicitly:** Continue on `origin_deployment`. If `origin_deployment` is unavailable, **never** silently replay `previous_response_id` against another account. Either (a) explicitly reconstruct the full conversation history from gateway-stored transcripts and submit a fresh stateless request when the API/caller contract allows it, or (b) fail closed (e.g., `503 Service Unavailable` / `409 Conflict`) and let the caller decide whether to rebuild state.

For stateless requests (or after resolving a continuation reference to its `stable_session_id`), extract a canonical `affinity_key` using a deterministic fallback chain, always namespaced by `(tenant_id, logical_model_group)`:

```text
Incoming Agent Request
  │
  ├─► 0. Provider-Stateful Continuation Ref (previous_response_id, provider thread_id)
  │        └─ Resolve via tenant-authorized map -> (stable_session_id, origin_deployment)
  │           Hard-bound to origin_deployment; on outage, reconstruct full history or fail closed
  │
  ├─► 1. Explicit Stable Session / Conversation ID
  │      (x-session-id, metadata.session_id, or resolved stable_session_id)
  │         └─ Highest precision for stateless APIs: pins a single multi-turn agent trajectory
  │
  ├─► 2. Provider Cache Hint
  │      (request.prompt_cache_key)
  │         └─ Explicit workflow/shard hint; respects caller-chosen granularity
  │
  ├─► 3. Framed Prefix Fingerprint (Heuristic fallback for untagged CLIs)
  │      SHA-256( len_frame(canonical_json(tools)) + len_frame(system) + len_frame(messages[0]) )
  │         └─ Recovers locality when headers are omitted without hashing growing messages[];
  │            heuristic only—not a unique or invariant session ID
  │
  └─► 4. Caller / Virtual Key ID (Last-resort coarse affinity)
         └─ Prevents cross-account thrashing for single-agent API keys
```

Two subtleties govern Level 3: first, **frame every component with explicit length prefixes** (or a structured canonical JSON array) rather than bare concatenation so distinct `(tools, system, messages[0])` tuples cannot collide across field boundaries. Second, treat Level 3 strictly as a **best-effort heuristic**, not a unique or invariant session identifier: mid-session context compaction, tool-list updates, or multiple sessions sharing the same initial prompt (`messages[0]`) can either shift the fingerprint or map distinct sessions to the same key (**Inference**).

### 4.2 Consistent Hashing with Bounded Loads (CHBL) + Soft-Pinned Lease Table

Pure consistent hashing keeps sessions sticky when an upstream account is added or removed, but—as Mirrokni, Thorup, and Zadimoghaddam proved—unconstrained consistent hashing suffers $\Theta(\log n / \log\log n)$ load imbalance across $n$ backends (**Verified**, [Mirrokni, Thorup, & Zadimoghaddam, 2016/2017](https://arxiv.org/abs/1608.01350)). Their **Consistent Hashing with Bounded Loads (CHBL)** algorithm caps every backend's load at $\lceil c \cdot m / n \rceil$ (for balancing factor $c = 1 + \epsilon > 1$, e.g., $c = 1.25$) and probes clockwise on the ring to the next backend with remaining capacity (**Verified**, [arXiv:1608.01350](https://arxiv.org/abs/1608.01350)).

Crucially, that theorem assumes **unit-weight balls** across homogeneous bins. A multi-account LLM gateway runs **weighted, heterogeneous token/RPM quotas** plus **persistent soft-pin leases**, so it cannot inherit the unit-ball CHBL bound automatically. It must enforce its own explicit admission control across both new placements and existing pins (**Inference**):

1. **Separate lease validity from transient local admission (Redis Lua / CAS):** Concurrent Turn-1 requests for the same `affinity_key` must not independently pick different upstreams and overwrite each other's leases. Perform `get-or-place` atomically (e.g., Redis `SET NX` / Lua script returning `(upstream, generation)`): if an active lease exists and its `upstream` is still **in the pool** (`upstream.in_pool`), preserve that lease and its `generation`—do **not** silently replace a warm lease merely because local concurrency or token capacity is momentarily full. Replace the lease inside `get-or-place` only when no active lease exists or the pinned upstream has been removed from the pool; otherwise, let a transient local admission rejection flow through the warm wait gate in §4.3, and install a replacement lease only after a fallback attempt succeeds under the re-pin policy.
2. **Stale-generation CAS refresh & real cache accounting:** Update a lease **only after confirmed successful completion**, guarded by `expected_generation` (so a slow in-flight request cannot overwrite a newer failover pin). Record **provider-reported eligible cache tokens** (`cache_read_tokens + cache_write_tokens`, or `usage_known=False` when the provider omits cache telemetry or the prompt was uncacheable)—never blindly record `total_prompt_tokens`, because a `200 OK` does not imply the entire prompt was cached.
3. **Separate warmth TTL from lease TTL:** Setting `lease_ttl` slightly longer than `provider_cache_ttl` (e.g., `6 minutes` vs. Anthropic's `5-minute` ephemeral TTL) intentionally keeps the lease record alive across the boundary for observability and brief jitter, while **warmth checks (`is_warm`) strictly compare `now() - lease.last_hit_ts` against `provider_cache_ttl`**. Once a session stays idle past `lease_ttl`, the lease expires and CHBL rebalances the session cleanly on its next wake-up.
4. **Shared cross-replica admission reservations & waiter accounting:** In multi-replica gateways, track per-upstream in-flight requests, weighted token budgets, and 429 waiter slots in a shared atomic store (e.g., Redis counters/leases with TTL safety nets). Atomically reserve admission capacity (`admission.try_reserve`) before every primary, retry, or fallback dispatch, and release both admission reservations and waiter slots in `finally` blocks on completion, error, or caller cancellation so neither primary nor fallback paths can leak capacity.

### 4.3 Wait-vs-Failover Economics, Error Classification, and Replay Safety

When an upstream returns an error, a production gateway must combine **economic wait-vs-failover gating** with **explicit error classification, `Retry-After` compliance, single-deadline budgeting, and post-commit replay safety** (**Inference**; [RFC 9110 §9.2.2, §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html)):

- **Never fail over on caller/validation/policy errors:** HTTP `400`, `404` (unsupported model), `422`, or caller-scoped `403` (policy/content filter or caller auth) are terminal responses—return them directly to the caller without switching accounts or re-pinning. Only **account-scoped** failures (`401`/`403` upstream credential or billing failure, hard account quota exhaustion, or pre-commit `502`/`503`/`529` / transport failures) justify failover.
- **Enforce post-commit & replay safety ([RFC 9110 §9.2.2](https://www.rfc-editor.org/rfc/rfc9110.html)):** LLM inference uses `POST`, which is not inherently idempotent and may stream tokens incrementally. Once response headers or downstream tokens have been committed to the caller (`committed=True`), **never retry or switch upstreams** on a mid-stream failure—abort the stream cleanly. Even before downstream commit, retry `5xx` or transport errors only when the failure is known pre-commit/replay-safe (e.g., connection refused, upstream `503`/`529` before execution, or an explicit provider idempotency key is active).
- **Honor `Retry-After` without shortening it ([RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html)):** Parse both delay-seconds and HTTP-date formats. If `retry_after_sec` (plus jitter) exceeds either the economic `max_wait_sec` or the remaining overall request `deadline`, **bypass waiting** and proceed to bounded fallback (or return the `429`)—never clamp a long `Retry-After` down to fit the wait budget.
- **Classify every retry result anew:** If a warm `429` waits and retries on `primary`, and the retry returns `400`, `403` (caller policy), cancellation, or a post-commit stream error, handle that new outcome directly instead of falling through into cold failover.

```python
# Cache-Sticky Routing, Error Classification & Wait-vs-Failover Engine (Pseudocode)

def route_request(req, pool):
    deadline = now() + req.total_budget_sec

    # 0. Provider-stateful continuation (e.g., previous_response_id) -> origin-bound
    if req.continuation_ref is not None:
        origin = state_store.resolve_origin(req.tenant_id, req.continuation_ref)
        if origin is None:
            return error_response(404, "unknown_or_unauthorized_continuation")
        if not origin.upstream.in_pool:
            if req.can_reconstruct_stateless:
                req = reconstruct_stateless_request(req, origin.session_id)
            else:
                return error_response(503, "stateful_origin_unavailable")
        else:
            # Origin-locked dispatch: reserves admission atomically (with bounded wait if full),
            # releases in finally, and never replays stateful IDs on another account.
            return dispatch_origin_locked(origin, req, deadline)

    # 1. Stateless affinity key + atomic lease lookup/placement
    # Only replace an existing lease if its upstream was removed from the pool—
    # NOT on transient local capacity exhaustion (which must enter the warm wait gate).
    key = extract_affinity_key(req)  # stable session_id > prompt_cache_key > framed_prefix_hash > caller_id
    lease = lease_store.get_or_place_atomic(
        key,
        is_valid=lambda u: u.in_pool,
        selector=lambda: chbl_select_admitted(key, pool, req),
    )
    if lease is None:
        return error_response(503, "no_admitted_upstream")
    primary = lease.upstream

    # Warmth uses provider_cache_ttl (not the longer lease_ttl) and verified cache usage
    is_warm = (
        lease.usage_known
        and (now() - lease.last_hit_ts) < primary.provider_cache_ttl
        and lease.last_cached_tokens >= primary.min_cache_tokens
    )

    outcome = dispatch_with_admission(primary, req, deadline=deadline)
    kind = classify_outcome(outcome)

    if kind == "SUCCESS":
        record_confirmed_success(key, lease, primary, outcome)
        return outcome.resp

    # Terminal caller/policy errors, cancellations, or post-commit stream failures: never failover
    if kind in ("CLIENT_OR_POLICY_TERMINAL", "CANCELLED", "POST_COMMIT_STREAM_ERROR", "NON_REPLAYABLE_5XX"):
        return outcome.resp_or_error()

    # Transient HTTP 429 or local admission cap: honor full Retry-After; wait if within budget & deadline
    if kind in ("TRANSIENT_429", "LOCAL_ADMISSION_FULL"):
        retry_after = parse_retry_after_sec(outcome.resp) if kind == "TRANSIENT_429" else None
        wait_base = retry_after if retry_after is not None else default_backoff(primary)
        max_wait_sec = compute_wait_budget(
            is_warm=is_warm,
            cached_tokens=lease.last_cached_tokens if lease.usage_known else 0,
            write_to_read_ratio=primary.write_mult / primary.read_mult,
            interactive_sla_sec=req.latency_budget_sec,
        )
        jitter = bounded_jitter(wait_base)
        remaining = deadline - now()

        if is_warm and (wait_base + jitter) <= min(max_wait_sec, remaining):
            if waiter_limiter.try_acquire(primary.id, req.id):  # atomic cross-replica slot
                try:
                    sleep_or_cancel(wait_base + jitter, req.cancel_token)
                    if req.cancel_token.is_cancelled():
                        return error_response(499, "client_cancelled")
                    retry_outcome = dispatch_with_admission(primary, req, deadline=deadline)
                finally:
                    waiter_limiter.release(primary.id, req.id)

                retry_kind = classify_outcome(retry_outcome)
                if retry_kind == "SUCCESS":
                    record_confirmed_success(key, lease, primary, retry_outcome)
                    return retry_outcome.resp
                if retry_kind in ("CLIENT_OR_POLICY_TERMINAL", "CANCELLED", "POST_COMMIT_STREAM_ERROR", "NON_REPLAYABLE_5XX"):
                    return retry_outcome.resp_or_error()
                outcome, kind = retry_outcome, retry_kind  # re-classified retryable failure

    # Account-scoped hard failure or warm 429/local cap that exceeded wait budget / waiter cap / retry:
    # failover_cold_bounded reserves admission atomically per candidate (releasing in finally)
    # and updates the lease via CAS only on confirmed success when repin_on_success is True.
    if kind in ("ACCOUNT_HARD_FAILURE", "TRANSIENT_429", "LOCAL_ADMISSION_FULL"):
        repin_on_success = (kind == "ACCOUNT_HARD_FAILURE") or should_repin(primary, lease)
        return failover_cold_bounded(
            req, key, lease, exclude={primary}, deadline=deadline,
            max_attempts=2, repin_on_success=repin_on_success,
        )

    # Defensive fallback: never return None on any unhandled outcome
    return outcome.resp_or_error()


def dispatch_with_admission(upstream, req, deadline):
    if req.cancel_token.is_cancelled():
        return Outcome(err="cancelled")
    reservation = admission.try_reserve(upstream, req)  # atomic weighted token/concurrency reservation
    if reservation is None:
        return Outcome(err="local_admission_full")
    try:
        return try_dispatch(upstream, req, deadline=deadline)
    finally:
        admission.release(reservation)  # always release on success, error, timeout, or cancellation


def record_confirmed_success(key, lease, upstream, outcome):
    # Provider-specific cache usage (never assume total_prompt_tokens was cached)
    usage_known, cached_tokens = extract_provider_cache_tokens(upstream.provider, outcome.resp.usage)
    lease_store.refresh_cas(
        key,
        expected_gen=lease.generation,
        upstream=upstream,
        ttl=upstream.lease_ttl,
        last_hit_ts=now(),
        usage_known=usage_known,
        cached_tokens=cached_tokens,
    )
```

Why this design holds up in production (**Inference**):

- **Warm sessions absorb brief micro-bursts instead of amplifying them:** For a 100K-token agent session with a 12.5x–25x write/read spread and high ITPM amplification on Anthropic's Messages API, waiting **2–8 seconds** (respecting the full `Retry-After` plus jitter within the overall deadline) on the warm account avoids slamming a cold fallback account.
- **Cold sessions fail over immediately:** When `is_warm` is `False` (Turn 1, expired `provider_cache_ttl`, or unknown/uncacheable usage), `max_wait_sec = 0`—there is no verified warm cache to protect, so the router shifts immediately to an admitted fallback account.
- **Atomic waiter slots prevent queue collapse:** Acquiring shared waiter capacity atomically and releasing it in `finally` guarantees that stalled upstreams spill cleanly without leaking slots on timeouts or client cancellations.
- **Asymmetric re-pinning prevents ping-pong:** Once a bounded fallback request *does* pay the cold cache-write cost on fallback account $V$, bouncing back to account $U$ on the very next turn pays *another* write penalty if $U$'s cache has since expired or diverged. Re-pin to $V$ via CAS whenever $V$ confirms a successful write while $U$ remains in cooldown; keep $U$ pinned only if $U$'s outage was sub-second and $U$ still holds the warmer history.

### 4.4 Observability and Net Cache-Miss Attribution (Estimates)

Standard gateway dashboards report only aggregate `cache_hit_rate = cached_tokens / total_input_tokens`, which hides *why* misses occurred (Turn-1 cold starts, idle TTL expirations, provider evictions, prompt mutations, or gateway upstream switches). A cache-aware gateway should log structured per-turn evidence—**cache-domain identity** (account/workspace/project/region), **model and cache policy/TTL**, **prefix fingerprint change**, and **elapsed inter-turn gap**—and emit four attribution metrics per logical model group (**Inference**):

1. **`upstream_switch_count` (per session):** How many times an active session switched isolated cache domains within a single `provider_cache_ttl` window. Healthy steady state is near `0`.
2. **Stratified rewrite rates (`rewrite_after_switch_rate`, `same_domain_rewrite_rate`, `unknown_cause_rewrite_rate`):** A cache rewrite following an upstream switch **cannot by itself prove routing caused the miss**—TTL expiration, provider eviction, breakpoint changes, or client prefix mutations may coincide. Conversely, a same-domain rewrite is not always a client bug: it can also stem from provider-side overflow (e.g., OpenAI >15 RPM per prefix/key), cross-region inference drift, or cache eviction. Cross-tabulate rewrites against prefix-hash changes and inter-turn TTL gaps, and bucket ambiguous turns into `unknown` rather than over-attributing them.
3. **`est_net_cache_miss_cost_usd` (counterfactual estimate):** Never report total request cost as "miss cost," and always label the counterfactual penalty as an **estimate** using provider-specific token fields (`cache_creation_input_tokens`, `cache_write_tokens`, or uncached `input_tokens`) and explicit units (dividing token counts by $10^6$ when base price is in USD/MTok):
   $$\text{est\_net\_miss\_cost\_usd} = \frac{\text{est\_unexpected\_rewrite\_tokens}}{10^6} \times (\text{write\_or\_uncached\_mult} - \text{read\_mult}) \times \text{base\_input\_price\_usd\_per\_mtok}$$
   Because providers bill writes, reads, and uncached tokens at different model-specific rates (e.g., `1.0x` vs. `1.25x` vs. `2.0x`/`2.5x` writes), compute this per provider/model tariff rather than with a single global multiplier.
4. **`wait_vs_failover_savings`:** Track how many warm `429`s succeeded after a bounded jittered wait—alongside estimated avoided cold-write tokens and avoided ITPM demand—so operators can tune `max_wait_sec` empirically.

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
- **SGLang Router (`sgl-router`)** (token-granularity radix tree from engine KV events, `cache_aware` / `session_aware` / `power_of_two`, `--affinity-mode balanced` with `--affinity-load-factor` and `--affinity-load-gap`): [github.com/sgl-project/sglang/tree/main/sgl-router](https://github.com/sgl-project/sglang/tree/main/sgl-router), [docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide](https://docs.sglang.ai/docs/advanced_features/dp_dpa_router_guide)
- **vLLM Production Stack & LMCache** (prefix-aware request routing, tiered GPU/CPU/SSD/remote KV-cache offloading and reuse): [github.com/vllm-project/production-stack](https://github.com/vllm-project/production-stack), [github.com/LMCache/LMCache](https://github.com/LMCache/LMCache)
- **Mooncake** (KVCache-centric disaggregated prefill/decode architecture): [github.com/kvcache-ai/Mooncake](https://github.com/kvcache-ai/Mooncake)
- **Consistent Hashing with Bounded Loads** (Mirrokni, Thorup, & Zadimoghaddam, 2016/2017): [arxiv.org/abs/1608.01350](https://arxiv.org/abs/1608.01350)
- **RFC 9110 — HTTP Semantics** (§9.2.2 Idempotent Methods, §10.2.3 `Retry-After` delay-seconds and HTTP-date): [rfc-editor.org/rfc/rfc9110.html](https://www.rfc-editor.org/rfc/rfc9110.html)
