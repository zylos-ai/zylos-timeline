---
date: "2026-12-31"
time: "09:00"
title: "Multi-Credential LLM Provider Failover, Cooldowns, and Single-Flight Token Refresh in Agent Runtimes"
description: "An engineering guide to multi-credential LLM failover for multi-session agent runtimes—covering provider error taxonomies, scoped cooldown and circuit-breaker state machines, OAuth single-flight refresh locking, mid-stream SSE failure boundaries, and credential-safe observability."
tags: ["research", "ai-agents", "llm-gateways", "failover", "credentials"]
---

## Executive Summary

Multi-session AI agent runtimes—where dozens of concurrent user sessions, subagents, and scheduled jobs share a pool of upstream LLM credentials—cannot survive on a single API key or naive retry loops. While [sticky routing and prompt-cache affinity](/research/2026-12-18-prompt-cache-affinity-sticky-routing-llm-gateways) govern *how* to keep an active session on a warm credential during normal operation, production resilience depends on the companion problem: **deciding when to break stickiness, how long to quarantine a failing credential, how to refresh short-lived OAuth tokens without self-inflicted revocations, and where failover must stop once a stream begins**.

- **HTTP status codes alone are insufficient for LLM failover.** Both Anthropic and OpenAI reuse HTTP `429` for fundamentally opposite conditions: short-lived per-minute rate limits (`rate_limit_error` / `rate_limit_exceeded`, recoverable via `retry-after` or `retry-after-ms`) and hard billing caps (`enforced_spend_limit_reached` / `insufficient_quota`, unrecoverable without human intervention). Conversely, Anthropic can return HTTP `200 OK` on a streaming request and emit a mid-stream `event: error` (`overloaded_error`) instead of HTTP `529`. Treating all `429`s or all `200`s identically either causes infinite retry storms or silently drops failed turns.
- **Health state must be scoped across three independent dimensions.** A flat per-provider boolean conflates credential-scoped failures (revoked key, exhausted prepaid balance), `(credential, model)` quota limits (per-model RPM/ITPM/OTPM), and upstream endpoint capacity overloads (Anthropic `529 overloaded_error`, Gemini `503 UNAVAILABLE`). Cycling through ten API keys on the same overloaded upstream endpoint amplifies congestion instead of failing over to an alternate cloud host or fallback model.
- **Concurrent OAuth refreshes across multi-session runtimes can permanently revoke the entire credential.** Under RFC 9700 Section 4.14 (OAuth 2.0 Security Best Current Practice), authorization servers enforce **refresh token rotation with reuse detection**: if two sessions concurrently hit a `401` and submit the same refresh token, the second arrival looks like a token replay attack and triggers **full token-family revocation**, logging out every session sharing that credential. Multi-session runtimes require **cross-process single-flight refresh** with double-checked locking and atomic credential persistence.
- **Streaming failover has a hard commit boundary at the first semantic delta.** Gateways such as Portkey, OpenRouter, and Agent Router (formerly Envoy AI Gateway) can transparently retry or switch credentials before the first token is flushed downstream (pre-TTFT). Once the first assistant text chunk or tool-call delta leaves the gateway, silent failover is unsafe: it corrupts SSE framing, splices partial JSON tool arguments, and risks duplicate side-effecting tool executions.
- **Credential-safe observability is a first-class requirement.** Health tables, cooldown logs, and failover metrics must key strictly on non-reversible credential IDs or truncated SHA-256 fingerprints—never raw API keys, Bearer tokens, or secret prefixes.

---

## 1. Provider Error Taxonomy and Rate-Limit Header Semantics

A multi-credential failover engine succeeds or fails at its **error classifier**. Misclassifying a hard billing cap as a transient rate limit causes the router to re-probe a dead key every few seconds; misclassifying a provider-wide overload as a single-key failure causes the router to burn through every healthy credential in the pool in milliseconds.

### 1.1 Verified Provider Semantics

Across the three major frontier model APIs, status codes, body error codes, and response headers encode distinct recovery contracts:

- **Anthropic Messages API** ([Errors](https://platform.claude.com/docs/en/api/errors), [Rate Limits](https://platform.claude.com/docs/en/api/rate-limits), [Streaming](https://platform.claude.com/docs/en/build-with-claude/streaming)):
  - **`429 rate_limit_error` (per-minute RPM / ITPM / OTPM / ramp limits):** Transient. Typically includes a `retry-after` header (seconds) alongside proactive tracking headers: `anthropic-ratelimit-requests-{limit,remaining,reset}`, `anthropic-ratelimit-input-tokens-{limit,remaining,reset}`, and `anthropic-ratelimit-output-tokens-{limit,remaining,reset}`.
  - **`429` with `enforced_spend_limit_reached`:** Non-retryable billing/tier cap. Typically omits `retry-after`; retrying will fail until the billing cycle resets or the spend limit is raised.
  - **`529 overloaded_error`:** Global/upstream capacity saturation across Anthropic's infrastructure—not an account quota issue. Retryable with jittered exponential backoff or failover to an alternate hosting surface (e.g., AWS Bedrock or Google Cloud Vertex AI).
  - **`200 OK` with mid-stream `event: error`:** On `stream: true` requests, once HTTP headers are sent, Anthropic cannot change the status code to `529`; it instead emits `event: error` with `{"type": "error", "error": {"type": "overloaded_error", ...}}` over the SSE pipe.

- **OpenAI API** ([Rate Limits](https://developers.openai.com/api/docs/guides/rate-limits), [Error Codes](https://developers.openai.com/api/docs/guides/error-codes)):
  - **`429 rate_limit_exceeded` / `slow_down`:** Transient RPM/TPM or rapid-ramp throttling. OpenAI exposes `retry-after-ms` (millisecond precision), `Retry-After` (seconds/HTTP-date), `x-should-retry` (`false` explicitly forbids retrying), and `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`. OpenAI explicitly recommends using `retry-after-ms` or `Retry-After` rather than scheduling retries directly from `x-ratelimit-reset-*`.
  - **`429 insufficient_quota` / `credit_balance_exhausted`:** Non-retryable billing exhaustion (expired free credits, depleted prepaid balance, or org hard spend cap). Must immediately quarantine the credential rather than retry.

- **Google Gemini API** ([Troubleshooting](https://aistudio.google.com/docs/troubleshooting), [Rate Limits](https://aistudio.google.com/docs/rate-limits)):
  - **`429 RESOURCE_EXHAUSTED`:** Covers both short-term per-minute limits (RPM/TPM, sometimes carrying a `retryDelay` hint) and daily quotas (`GenerateRequestsPerDay`, which reset at midnight Pacific Time). Crucially, **rate limits apply per Google Cloud / AI Studio project, not per API key**—pooling multiple keys from the *same* project provides zero rate-limit isolation.
  - **`503 UNAVAILABLE`:** Upstream service overload or transient infrastructure disruption. Retryable with jittered backoff or model/region fallback.

### 1.2 Error-Class to Failover Action Matrix

An agent runtime should normalize every upstream error into a small, provider-agnostic taxonomy before consulting cooldown or routing policies:

| Normalized Class | Representative Upstream Signals | Failure Scope | Same-Credential Retry? | Cross-Credential Failover? | Cooldown / Quarantine Policy |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`AUTH_EXPIRED`** | `401` on OAuth/short-lived token | `credential_id` | Yes, **once** after single-flight refresh | Only if refresh fails | No cooldown if refresh succeeds; else `TRIPPED_MANUAL` |
| **`AUTH_INVALID`** | `401`/`403` on static API key; revoked OAuth family (`invalid_grant`) | `credential_id` | **No** | **Yes** (immediate) | `TRIPPED_MANUAL` (long quarantine / operator alert) |
| **`BILLING_EXHAUSTED`** | OpenAI `429 insufficient_quota`, Anthropic `429 enforced_spend_limit_reached`, `402` | `credential_id` | **No** | **Yes** (immediate) | `TRIPPED_MANUAL` (or long 15–60 min probe) |
| **`QUOTA_DAILY`** | Gemini `429` daily RPD limit | `project_id` / `(cred, model)` | **No** | **Yes** (different project/account) | Cooldown until quota reset window (e.g., midnight PT) |
| **`RATE_LIMIT_TRANSIENT`** | `429` with `retry-after` / `retry-after-ms` / `slow_down` (and `x-should-retry != false`) | `(cred, model)` or `project_id` | Only if short wait beats cold-cache failover | **Yes** (different isolation domain) | Honor `retry-after-ms` / `Retry-After` (clamped) |
| **`UPSTREAM_OVERLOAD`** | Anthropic `529 overloaded_error`, Gemini `503 UNAVAILABLE`, `502`/`504` | `(endpoint, model)` | Short jittered backoff (1–2 attempts) | Prefer **cross-endpoint** or **fallback model**, not same-endpoint key cycling | Short exponential cooldown (`5s -> 15s -> 30s`) on `(endpoint, model)` |
| **`CLIENT_BAD_REQUEST`** | `400`, `413` context-length exceeded, `422` invalid tool schema | Request-local | **No** | **No** (unless context-window fallback is explicit) | **Never** penalize credential health |
| **`MID_STREAM_ABORT`** | SSE `event: error` or TCP reset **after** first semantic delta | `(endpoint, model)` or `(cred, model)` | **No** at gateway layer | **No** at gateway layer | Record health penalty; surface terminal error to agent loop |

Notice the last two rows: **`400`/`422` client errors must never trip a credential circuit breaker** (otherwise a single malformed tool schema from one agent session will take down every API key in the pool), and **mid-stream aborts still update health state** for *future* turns even though the *current* turn cannot silently fail over.

---

## 2. Scoped Cooldowns and Circuit-Breaker Topology

### 2.1 Why Flat Provider Health Fails

In a multi-credential pool, health tracking must match the actual blast radius of the failure. Tracking health along a single key (e.g., `provider = "anthropic"`) creates two opposite failure modes:

1. **Over-quarantining:** One workspace API key hits its spend cap (`enforced_spend_limit_reached`) and marks the entire Anthropic provider unhealthy, stalling sessions that hold healthy keys in other workspaces.
2. **Under-quarantining (Key-Cycling Storms):** Anthropic returns `529 overloaded_error` globally. Because health is keyed only by `credential_id`, the router tries Key 1 -> `529`, Key 2 -> `529`, ..., Key 8 -> `529`, multiplying upstream load by 8x during an outage before ever reaching a Bedrock/Vertex fallback or secondary model.

Separating health state into **three orthogonal scopes** solves both problems:

- **Scope 1 — `credential_id`:** Authentication state, OAuth refresh status, and account-level billing/spend caps.
- **Scope 2 — `(quota_domain_id, model)`:** Per-model RPM/ITPM/OTPM limits. For Gemini, `quota_domain_id` is the **GCP/AI Studio project ID** (not the individual API key); for Anthropic/OpenAI, it is the workspace or organization ID.
- **Scope 3 — `(upstream_endpoint, model)`:** Service-level availability (`529`, `503`, TLS/TCP failures, elevated TTFT timeouts) for a given hosting surface (e.g., `api.anthropic.com` vs. `bedrock-us-east-1`).

A candidate credential is eligible for routing only when **all three** of its scopes are healthy (or selected for a single half-open probe).

### 2.2 Production Gateway Patterns

Modern LLM gateways implement variations of this cooldown and fallback hierarchy:

- **LiteLLM Router** ([Routing](https://docs.litellm.ai/docs/routing), [Proxy Reliability](https://docs.litellm.ai/docs/proxy/reliability)): Tracks per-deployment failure counters (`allowed_fails`, default `3`) and error-specific thresholds via `allowed_fails_policy`—for example, setting `AuthenticationErrorAllowedFails: 0` (immediate cooldown on first auth error) while allowing `TimeoutErrorAllowedFails: 5`. Cooldown duration follows an explicit precedence chain: **deployment-level `cooldown_time` -> upstream `Retry-After` header -> router-wide `cooldown_time` (default `5s`)**. Across multi-process proxies, cooldown keys are shared in Redis so all workers immediately stop routing to a quarantined deployment. Once all deployments in a model group are cooled down, the router steps through `fallbacks`.
- **Agent Router (formerly Envoy AI Gateway)** ([Agent Router](https://theagentrouter.ai/)): Built on Envoy Proxy and Kubernetes Gateway API policies (`BackendTrafficPolicy`, priority-based provider fallback). Combines transport-level retry rules (`RetryOn` for 5xx/connect errors) with Envoy's battle-tested **outlier detection** and **concurrency circuit breakers** (capping in-flight requests and pending queues) to shed load and fail over across providers without application changes.
- **Cloudflare AI Gateway** ([Docs](https://developers.cloudflare.com/ai-gateway/)): Provides edge-level request retries (`cf-aig-max-attempts` up to 5, `cf-aig-retry-delay`, `cf-aig-backoff` supporting `constant`/`linear`/`exponential`, and `cf-aig-request-timeout` to bound TTFT) paired with Universal Endpoint ordered fallbacks (reporting the winning step via `cf-aig-step`).
- **Portkey & OpenRouter** ([Portkey Fallbacks](https://portkey.ai/docs/product/ai-gateway/fallbacks), [OpenRouter Fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks)): Combine automatic provider-level failover for the same model with declarative ordered model fallback chains, tripping local breakers on `429`/`5xx` and returning a single `200 OK` if a fallback succeeds pre-TTFT.

### 2.3 A Four-State Cooldown Machine for Agent Runtimes

For an agent runtime managing its own credential pool, a compact four-state circuit breaker per scope avoids both premature flapping and permanent blackholing:

```text
                       transient fails >= threshold
                     (or Retry-After > 0 on rate limit)
        ┌──────────┐ ─────────────────────────────────► ┌──────────────┐
        │  CLOSED  │                                    │   COOLDOWN   │
        └──────────┘ ◄───────────────────────────────── └──────────────┘
          ▲      │           probe succeeds                │         ▲
          │      │                                         │ timer   │ probe
          │      │ hard auth / billing error               │ expires │ fails
          │      │ (AUTH_INVALID, BILLING_EXHAUSTED)       ▼         │ (backoff x2)
          │      │                                      ┌──────────────┐
          │      └────────────────────────────────────► │  HALF_OPEN   │
          │                                             │ (1 probe max)│
          │         operator reset / reload             └──────────────┘
          │      ┌─────────────────────────────────────────────┘
          │      ▼
        ┌────────────────┐
        │ TRIPPED_MANUAL │  (requires credential rotation, top-up, or explicit reset)
        └────────────────┘
```

Three implementation details matter enormously in production:
1. **Clamp and jitter `Retry-After`:** Respect `retry-after-ms` / `Retry-After` when present, but enforce a sensible floor (e.g., `1s`) and ceiling (e.g., `300s` for transient limits) plus `±15%` jitter so 20 sessions do not wake up on the exact same millisecond.
2. **Single-probe `HALF_OPEN` admission:** When a cooldown expires, allow **at most one** in-flight request to probe that scope (using an atomic compare-and-swap on `probe_in_flight`). All other concurrent turns continue using healthy credentials until the probe succeeds and transitions the scope back to `CLOSED`.
3. **Proactive header-based soft throttling:** Before hitting a hard `429`, read `anthropic-ratelimit-*-remaining` or `x-ratelimit-remaining-*` on successful `200` responses. When remaining headroom drops below a safety reserve (e.g., `< 10%` of limit or `< estimated_turn_tokens`), mark the `(quota_domain_id, model)` scope as *soft-saturated* so new sessions start on another credential while existing sticky sessions finish cleanly.

---

## 3. OAuth Short-Lived Credentials and Single-Flight Refresh

Many modern agent runtimes do not run exclusively on static API keys; they also authenticate with **OAuth 2.0 short-lived access tokens + rotating refresh tokens** (e.g., subscription-backed coding runtimes, enterprise identity-federated gateways, or workspace connectors). In a multi-session runtime, OAuth refresh introduces a failure mode far more destructive than a `429`.

### 3.1 The Concurrent `401` Thundering Herd and RFC 9700 Token-Family Revocation

Under **RFC 9700 Section 4.14** (*OAuth 2.0 Security Best Current Practice*, [RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700); extending [RFC 6749](https://datatracker.ietf.org/doc/html/rfc6749)), authorization servers issuing refresh tokens to public clients must either sender-constrain them (DPoP/mTLS) or enforce **refresh token rotation with reuse detection**:

1. Every refresh exchange consumes Refresh Token $R_1$ and returns a new Access Token $A_2$ plus a new Refresh Token $R_2$, invalidating $R_1$.
2. All tokens derived from the original grant belong to a **token family**.
3. If the authorization server ever receives an already-consumed refresh token ($R_1$) a second time, it cannot distinguish a legitimate client race from a stolen-token replay—so **it immediately revokes the entire token family** (including the newly issued $R_2$).

Now trace what happens in a multi-session agent runtime without cross-process refresh coordination when Access Token $A_1$ expires at `10:00:00`:

```text
t = 10:00:00.010  Session A (PID 101) sends LLM request with A1 -> 401 Unauthorized
t = 10:00:00.015  Session B (PID 102) sends LLM request with A1 -> 401 Unauthorized
t = 10:00:00.020  Session A calls POST /token with R1 -> succeeds, receives (A2, R2), writes to disk
t = 10:00:00.028  Session B calls POST /token with R1 -> REUSE DETECTED BY AUTH SERVER!
                  -> Auth server REVOKES ENTIRE TOKEN FAMILY (R1 and R2 both invalidated)
t = 10:00:00.040  Session A retries LLM request with A2 -> eventually fails on next refresh with invalid_grant
                  -> ALL sessions sharing this credential are permanently logged out until human re-auth.
```

While some identity providers (such as [Auth0 Refresh Token Rotation](https://auth0.com/docs/secure/tokens/refresh-tokens/refresh-token-rotation)) offer a configurable short overlap/leeway window to absorb benign network retries, **agent runtimes must never depend on server-side leeway**. Many OAuth servers enforce zero overlap, and even a 3-second leeway fails under multi-second network jitter or process stalls.

### 3.2 Cross-Process Single-Flight Refresh Architecture

To eliminate concurrent refresh races across both async tasks (within one process) and independent session workers (across OS processes), combine four invariants:

1. **Proactive refresh window:** Refresh when `now >= expires_at - skew_margin` (e.g., 2–5 minutes before expiry) rather than waiting for a synchronous `401` burst across all active sessions.
2. **Two-tier single-flight lock:**
   - *In-process:* An in-memory `Map<credentialId, Promise<TokenRecord>>` coalesces concurrent async callers in the same worker.
   - *Cross-process:* An OS-level advisory file lock (`flock` / `O_CREAT|O_EXCL` lockfile with PID/TTL staleness recovery) or a SQLite `BEGIN IMMEDIATE` transaction keyed by `credential_id` serializes refreshes across separate agent processes.
3. **Double-checked version re-read inside the lock:** After acquiring the cross-process lock, **re-read the persisted token store before calling `/token`**. If another process already rotated the token while we waited (i.e., `stored.accessToken !== failedAccessToken` or `stored.expiresAt > now + skewMargin`), skip the HTTP refresh and immediately return the fresh token.
4. **Atomic persistence before lock release:** Write the new `(accessToken, refreshToken, expiresAt, version)` to a sibling temp file (`mode 0600`), `fsync`, and atomically `rename()` over the target file (or commit the SQLite transaction) *before* releasing the lock. Never release the lock before the rotated refresh token is durable—a crash between `/token` success and disk flush otherwise loses $R_2$ permanently.

```typescript
// Minimal cross-process single-flight OAuth refresh (Node.js / TypeScript)
const inFlight = new Map<string, Promise<TokenRecord>>();

export async function ensureFreshToken(
  credId: string,
  failedAccessToken?: string,
  skewMs = 180_000,
): Promise<TokenRecord> {
  // 1. In-process coalescing
  const existing = inFlight.get(credId);
  if (existing) return existing;

  const task = (async () => {
    // 2. Cross-process exclusive lock (e.g., flock / lockfile / SQLite BEGIN IMMEDIATE)
    return withCrossProcessLock(`refresh:${credId}`, { timeoutMs: 15_000 }, async () => {
      // 3. Double-check persisted store after acquiring lock
      const current = await readTokenStore(credId);
      const stillExpired = Date.now() >= current.expiresAt - skewMs;
      const wasFailedToken = failedAccessToken && current.accessToken === failedAccessToken;

      if (!stillExpired && !wasFailedToken) {
        // Another process already rotated the token while we waited
        return current;
      }

      // 4. Perform single refresh exchange; fail closed on invalid_grant
      const next = await callOAuthTokenEndpoint(current.refreshToken);
      const updated: TokenRecord = {
        accessToken: next.access_token,
        refreshToken: next.refresh_token ?? current.refreshToken,
        expiresAt: Date.now() + next.expires_in * 1000,
        version: current.version + 1,
      };

      // 5. Atomic write (tmp file 0600 + fsync + rename) BEFORE releasing lock
      await atomicWriteTokenStore(credId, updated);
      return updated;
    });
  })().finally(() => inFlight.delete(credId));

  inFlight.set(credId, task);
  return task;
}
```

If `callOAuthTokenEndpoint` returns `invalid_grant` (revoked family or expired refresh token), the runtime must immediately transition `credential_id` to `TRIPPED_MANUAL`, avoid further refresh retries, failover the turn to another credential in the pool, and emit a high-priority operator alert.

---

## 4. Mid-Stream Failure Boundaries in Streaming Agent Turns

Traditional HTTP reverse proxies treat retries as a transport decision. For streaming LLM calls (`stream: true`, Server-Sent Events), **failover is a semantic state-boundary problem**.

### 4.1 The Commit Boundary: Pre-First-Delta vs. Post-First-Delta

Every streaming LLM turn passes through two sharply separated phases, as documented across [Anthropic Streaming](https://platform.claude.com/docs/en/build-with-claude/streaming), [OpenRouter Errors & Debugging](https://openrouter.ai/docs/api_reference/errors-and-debugging), and [Portkey Fallbacks](https://portkey.ai/docs/product/ai-gateway/fallbacks):

```text
  [Request Sent] ──► [HTTP Headers / 200 OK] ──► [SSE keepalives / message_start] ──► [FIRST SEMANTIC DELTA] ──► [Subsequent Deltas / Tool Calls / Finish]
  │◄────────────────────────── PRE-COMMIT WINDOW ──────────────────────────────────►│◄─────────────── POST-COMMIT WINDOW ────────────────────────────────►│
  │  Safe to transparently retry or fail over to another credential / fallback      │  UNSAFE to silently switch credentials; MUST abort stream & report  │
```

- **Pre-Commit Window (Failover-Safe):** Covers DNS/TCP/TLS errors, non-2xx HTTP responses (`401`, `429`, `503`, `529`), TTFT timeouts, and even an HTTP `200 OK` SSE stream that immediately emits `event: error` (`overloaded_error`) *before* any assistant content, reasoning block, or tool-call delta has been forwarded to the downstream consumer.
- **Post-Commit Window (Failover-Forbidden at the Gateway):** The moment the first semantic delta (text token, thinking delta, or `tool_use` / `tool_calls` fragment) is flushed to the agent runtime or user interface, the gateway **must lock the stream to the current upstream**.

### 4.2 Why Silent Mid-Stream Failover Breaks Agent Runtimes

Attempting to "heal" a broken stream by quietly re-issuing the prompt to a second credential mid-stream causes four severe bugs:

1. **Broken wire framing:** HTTP `200 OK` and initial SSE events have already been written; splicing a second provider's `message_start` or OpenAI `chat.completion.chunk` IDs into the same SSE stream violates client SDK parsers.
2. **Corrupted tool-call JSON:** If Stream 1 emitted `{"path": "/etc/` before dropping and Stream 2 restarts from scratch, concatenating deltas produces unparseable or mutated tool arguments.
3. **Duplicate side effects:** In agent runtimes that start streaming partial outputs to messaging channels (or eagerly parse completed tool blocks in multi-tool turns), re-running the turn invisibly can duplicate user-visible messages or execute non-idempotent tools twice.
4. **Provider-specific state mismatch:** Reasoning signatures, encrypted thinking blocks, and stop-reason metadata are bound to a single upstream generation and cannot be stitched across providers or models.

### 4.3 Practical Implementation: Pre-First-Delta Buffering + Clean Escalation

A clean gateway or provider adapter implements a **one-delta commit latch**:

1. **Hold downstream flush until the first semantic delta:** Upon receiving HTTP `200` from upstream, do *not* immediately commit the response to the caller. Consume initial framing events (e.g., SSE comments, `ping`, or empty `message_start` headers) inside the adapter while running a TTFT timer.
2. **If an error arrives before the latch trips** (network reset, TTFT timeout, or Anthropic `event: error` right after `message_start`): close the upstream connection, record the scoped health penalty, and transparently fail over to the next healthy credential.
3. **Once the first semantic delta arrives:** Trip `committed = true`, flush the buffered opening frame + first delta downstream, and stream all subsequent chunks with zero buffering.
4. **If an error arrives after `committed === true`:** Record a `MID_STREAM_ABORT` penalty on the scope (so the *next* turn avoids the degraded upstream), emit a structured terminal error event to the agent loop, and let the **agent runtime** decide recovery—for example, discarding an uncommitted local draft buffer and retrying the turn cleanly if no user-visible output or side-effecting tool call was dispatched.

---

## 5. Credential Isolation, Security Hygiene, and Health Observability

Multi-credential failover systems sit directly on the hot path of every secret in the runtime. A careless error logger or metrics tag can leak API keys or OAuth tokens into disk logs, dashboards, or crash reports.

### 5.1 Non-Negotiable Secret Hygiene Rules

- **Key health and telemetry by opaque ID + fingerprint, never by secret material:** Assign each pool entry a stable logical `credential_id` (e.g., `anthropic-ws-prod-a`) and optionally a non-reversible fingerprint `sha256(secret).slice(0, 8)` for rotation auditing. Never use API key prefixes (`sk-ant-...`) as map keys, metric labels, or log fields.
- **Scrub upstream error bodies and headers before logging:** Upstream `401`/`403` errors or HTTP client exception objects frequently embed the outbound `Authorization` or `x-api-key` header in serialized request dumps. Always extract only `{ status, error_type, error_code, request_id, retry_after_ms }` into structured error records.
- **Separate credential storage from health state:** Keep secret material in a restricted store (`0600` files, OS keychain, or encrypted secret store) and store ephemeral health/cooldown state in a separate runtime state file or memory/SQLite table containing *only* `credential_id`, scope keys, state enum, failure counts, and `cooldown_until` timestamps.

### 5.2 Minimum Viable Observability Schema

To debug failover behavior without guessing, emit structured counters and state-transition events across four dimensions:

| Metric / Event | Labels (No Secrets) | What It Diagnoses |
| :--- | :--- | :--- |
| `llm_scope_state_transition` | `scope_type`, `scope_key`, `from_state`, `to_state`, `error_class` | Identifies flapping credentials, billing caps (`TRIPPED_MANUAL`), and global `529`/`503` incidents |
| `llm_failover_total` | `from_cred_id`, `to_cred_id`, `error_class`, `phase` (`pre_commit`) | Quantifies how often stickiness is broken and whether failovers succeed on attempt 2 |
| `llm_stream_abort_total` | `cred_id`, `endpoint`, `model`, `error_class`, `phase` (`post_commit`) | Tracks unrecoverable mid-stream drops that require agent-loop recovery |
| `oauth_refresh_total` & `oauth_refresh_lock_wait_ms` | `cred_id`, `outcome` (`rotated`, `coalesced`, `invalid_grant`, `lock_timeout`) | Verifies single-flight coalescing is working and catches lock contention or family revocations early |

---

## 6. Putting It Together: Reference Execution Flow for Multi-Session Agent Runtimes

When combined with sticky routing for prompt-cache preservation, the complete request path for a multi-session agent turn follows a clean, five-stage pipeline:

```text
1. Candidate Ordering (Sticky Affinity + Pool Priority)
   └─ Start with the session's preferred credential (for cache affinity),
      followed by pool backups ordered by distinct quota_domain_id & upstream_endpoint.

2. Three-Scope Health Filter
   └─ Keep candidates where credential_id, (quota_domain_id, model), and
      (upstream_endpoint, model) are CLOSED (or win the single HALF_OPEN probe slot).
   └─ If sticky credential is in short RATE_LIMIT_TRANSIENT cooldown (< wait threshold),
      optionally sleep Retry-After rather than paying a cold-cache write penalty.

3. Single-Flight Auth Preparation
   └─ If credential uses OAuth and is within skew_margin of expiry,
      run ensureFreshToken(credId) under in-process + cross-process lock.

4. Pre-Commit Execution & Failover Loop
   └─ Send request with pre-first-delta buffering and TTFT timeout.
   └─ On pre-commit error: classify error -> update exact failure scope ->
      if AUTH_EXPIRED, refresh once under lock and retry same cred ->
      else advance to next eligible candidate (preferring distinct endpoint on 529/503).

5. Post-Commit Streaming & Feedback
   └─ On first semantic delta, trip commit latch and stream directly downstream.
   └─ On 200 completion, ingest rate-limit remaining headers for proactive soft-throttling.
   └─ On post-commit error, record MID_STREAM_ABORT penalty and surface error to agent loop.
```

This separation of concerns keeps each subsystem small, testable, and independent: prompt-cache stickiness optimizes steady-state cost, the three-scope circuit breaker contains blast radius, cross-process single-flight locking protects rotating OAuth families, and the pre-first-delta latch guarantees that failover never corrupts an in-flight agent turn.

---

## References

1. Anthropic — [API Errors (`429`, `529 overloaded_error`)](https://platform.claude.com/docs/en/api/errors)
2. Anthropic — [Rate Limits & `anthropic-ratelimit-*` Headers](https://platform.claude.com/docs/en/api/rate-limits)
3. Anthropic — [Messages Streaming & Mid-Stream `event: error`](https://platform.claude.com/docs/en/build-with-claude/streaming)
4. OpenAI — [Rate Limits (`retry-after-ms`, `x-should-retry`, `x-ratelimit-*`)](https://developers.openai.com/api/docs/guides/rate-limits)
5. OpenAI — [Error Codes (`insufficient_quota` vs `rate_limit_exceeded`)](https://developers.openai.com/api/docs/guides/error-codes)
6. Google AI Studio — [Gemini API Troubleshooting (`429 RESOURCE_EXHAUSTED`, `503 UNAVAILABLE`)](https://aistudio.google.com/docs/troubleshooting)
7. Google AI Studio — [Gemini API Rate Limits (Per-Project Quotas)](https://aistudio.google.com/docs/rate-limits)
8. LiteLLM — [Router Cooldowns, `allowed_fails_policy`, and Fallbacks](https://docs.litellm.ai/docs/routing)
9. LiteLLM — [Proxy Reliability, Retries, and Cooldowns](https://docs.litellm.ai/docs/proxy/reliability)
10. IETF — [RFC 9700: Best Current Practice for OAuth 2.0 Security (Section 4.14: Refresh Token Protection)](https://datatracker.ietf.org/doc/html/rfc9700)
11. IETF — [RFC 6749: The OAuth 2.0 Authorization Framework](https://datatracker.ietf.org/doc/html/rfc6749)
12. Auth0 — [Refresh Token Rotation & Reuse Detection](https://auth0.com/docs/secure/tokens/refresh-tokens/refresh-token-rotation)
13. Agent Router (formerly Envoy AI Gateway) — [Official Documentation](https://theagentrouter.ai/)
14. Cloudflare — [AI Gateway Documentation (Retries, Timeouts, Fallbacks)](https://developers.cloudflare.com/ai-gateway/)
15. Portkey — [AI Gateway Fallbacks](https://portkey.ai/docs/product/ai-gateway/fallbacks)
16. OpenRouter — [Model Fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks)
17. OpenRouter — [Errors and Debugging (Pre-Stream vs. Mid-Stream)](https://openrouter.ai/docs/api_reference/errors-and-debugging)
