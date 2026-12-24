---
date: "2026-12-24"
time: "09:05"
title: "Requested vs. Effective Model Identity in AI Agent Runtimes"
description: "Detect silent model substitution in long-running agents by preserving configuration intent, outbound model identifiers, provider-reported response metadata, and explicit fallback decisions."
tags: ["research", "ai-agents", "model-routing", "observability", "runtime", "reliability"]
---

## Executive Summary

A model setting can remain correct in a database while an agent runs with a different model. A new runtime version may stop recognizing an override, a gateway may route a request to a backup model, or an alias may start pointing to a new release. A successful completion only establishes that the request produced a response. An agent platform needs additional evidence to establish whether that response satisfied its intended model policy.

This matters especially for coding and autonomous agents. Switching models can affect context limits, tool-call compatibility, reasoning behavior, cost estimates and the interpretation of evaluation results. A substitution may be perfectly acceptable for an interactive brainstorming request and unacceptable for a reproducible review workflow. The runtime needs to preserve the user's selection, identify what it sent on each inference attempt, collect the identity reported by the response, and compare that evidence against an explicit policy. A missing identity should remain unknown.

OpenTelemetry already distinguishes request and response model identifiers. OpenAI, Anthropic and Gemini expose model metadata in different response structures. Routing gateways may additionally expose the serving provider and support an ordered fallback list. These contracts form the basis of a practical detector, provided the platform understands aliases and the evidence's provenance. This article describes the contracts, a lightweight design for long-running multi-runtime agents, and a locally executed example using synthetic response metadata.

## 1. What a Model Selection Actually Identifies

Consider a code-review agent configured to use a model named `review-strong`. The name maps to a provider model. Its runtime starts successfully, receives a task, and eventually returns a sensible review. Several distinct facts are involved.

- **Desired setting.** The user or workflow configures `review-strong`.
- **Resolved target.** The catalog and routing policy select Provider A and `reasoner-v3-20261201`.
- **Outbound request.** The adapter sends `reasoner-v3-20261201` when invoking the API.
- **Response-reported model.** The response envelope or stream reports `reasoner-v2-20261001`.
- **Serving provider.** Gateway or provider metadata may identify Provider B.
- **Backend configuration.** Provider-specific response metadata may include an opaque fingerprint.

These identifiers are fictional. The example illustrates a mismatch between a resolved target and a provider-reported result. The cause still requires investigation. The runtime might have sent a different identifier, the gateway might have substituted another route, or the provider might use a response identifier the application has yet to recognize.

Persisting only a single `model` column destroys the evidence necessary to distinguish those cases. Conversely, every spelling difference need not indicate a problem. A documented alias and its approved snapshot may be different strings that satisfy the same policy.

An effective model should therefore be qualified by the source of the evidence. A response field describes what the service reports about the request it handled. A runtime's launch arguments describe the intended configuration of a local process. A gateway's logs can describe its own routing decisions. Together they give useful operational visibility, subject to the trustworthiness of each reporting layer. A self-reported model name is insufficient to establish the actual weights, inference hardware or every server-side setting.

## 2. Provider Contracts and Versioning

The following interfaces were checked against their official documentation on December 24, 2026. API clients should keep the exact provider identifiers they receive and apply provider-specific rules when determining equivalence.

### OpenAI

The Chat Completions request accepts a model identifier and returns a top-level `model` string in the completed response. The streaming API also exposes a top-level `model` in its `chat.completion.chunk` objects, whose response ID identifies the completion. An adapter can extract this metadata before yielding text downstream and continue checking subsequent chunks for consistency. [Chat Completions API reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create), [streaming events](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events).

The Responses API uses a different object structure. Its `Response` resource contains the model identifier, and a `response.created` event carries the nested Response resource while generation is in progress. An adapter should retain the early model observation and reconcile it with the final Response when available. It should also preserve whether the response completed or ended in an incomplete or failed state. [Responses creation reference](https://developers.openai.com/api/reference/python/resources/responses/methods/create), [Responses streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events).

OpenAI also documents model snapshots and aliases. For example, its GPT-5.4 Pro page lists `gpt-5.4-pro` and `gpt-5.4-pro-2026-03-05`. A pinned snapshot is useful when an evaluation needs a particular version throughout a run. The snapshot contract has a different scope from deterministic output, which can still vary with sampling, infrastructure and execution context. [GPT-5.4 Pro model page](https://developers.openai.com/api/docs/models/gpt-5.4-pro).

The optional Chat Completions `system_fingerprint` represents the backend configuration associated with the completion and is marked deprecated in the current reference. Where an older model/API still returns it, a change is worth keeping as diagnostic evidence. It cannot establish an exact model substitution by itself. The optional `service_tier` response field can also differ from the requested service tier and concerns processing mode. Preserve these fields independently of the model. [Chat completion response schema](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/retrieve).

### Anthropic

The Messages API returns a Message resource containing `model`. In its streaming protocol, the `message_start` event includes the initial Message, including that field. Later events carry content block updates and other changes. An adapter that begins processing at the first text delta can overlook the response's identity. [Messages API](https://platform.claude.com/docs/en/api/messages), [streaming messages](https://platform.claude.com/docs/en/build-with-claude/streaming).

Claude provides a particularly instructive versioning example. Anthropic documents that from the Claude 4.6 generation onward, dateless identifiers such as `claude-sonnet-4-6` identify specific pinned snapshots. Earlier generations use dated snapshot IDs, and some have a shorter convenience alias. Any rule that treats every dateless Claude identifier as a floating alias would therefore misclassify current models. Anthropic documents distinct naming formats for its own API and hosted integrations, including Amazon Bedrock. Use the exact contract for the selected endpoint. [Claude model IDs and versioning](https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions).

### Gemini

The GenerateContent API puts the requested model in the resource path, with an action such as `generateContent` or `streamGenerateContent`. Its GenerateContentResponse defines a `modelVersion` field describing the version that produced the result and a `responseId` field identifying the response. Clients should retain the reported version wherever present in the response sequence and handle missing metadata explicitly. [Gemini GenerateContent reference](https://aistudio.google.com/api-reference/generate-content).

The Models API provides separate metadata such as the full resource name, base model ID, version, and limits. The model documentation also distinguishes stable, preview, latest and experimental versions. Its `latest` naming convention explicitly permits automatic changes to the backing model release. Resolve the accepted target according to the model's documented version semantics. [Models API](https://aistudio.google.com/api-reference/models), [Gemini model version name patterns](https://aistudio.google.com/docs/models#model-versions).

### Routing gateways

Some APIs also accept model fallback policy directly. OpenRouter documents a prioritized `models` array that advances when an eligible error prevents a model from answering. It separately routes between providers of a model. Its response guidance describes both the `model` and `provider` fields in Chat Completions responses. Consequently, two successes with the same reported model may have different serving providers, and a request with several candidate models may return the identity of a later candidate. [Model fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks), [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection), [reading the response](https://learn.openrouter.ai/courses/first-request/read-the-response).

This is an important distinction when comparing two provider routes. If the application has a region, data processing or private-endpoint restriction, the actual serving provider matters even when the model name matches. Conversely, a provider change may be expected if the user permitted several hosting providers. Local policy should represent permitted models and providers together when the provider matters.

## 3. Designing the Selection and Observation Path

### Resolve the policy before dispatching work

A model catalog often contains public labels, aliases, capability descriptions, and pricing. Availability is more contextual. A model advertised by a vendor can still be unavailable for a specific credential, project, endpoint, region, quota state or runtime revision.

A production resolver should retain the desired setting and derive the requested identifier and route from the current applicable configuration. If a stored per-agent override no longer resolves, show the problem before the agent begins a capability-sensitive task. The user's valid override must survive a temporary outage. A change to the default or a workaround for a failed request should never silently rewrite the saved override.

The model policy can remain small. A request specifies an allowed primary identity or alias resolution, an optional ordered set of fallback candidates, and any route restrictions required for that request. Validate the outbound target and route against that policy before dispatch, and capture the chosen target and policy revision. A catalog refresh later in the day should affect subsequent resolution decisions and leave the evidence for an in-flight request interpretable.

Alias mappings need to be explicit. With a mutable alias, the accepted response identities may be defined by the provider's published mapping or by an administrator's deliberate policy for staying on the current release. A pinned experiment should allow its exact snapshot. The resolver should avoid stripping date suffixes, matching prefixes, or comparing human-readable display names across vendor namespaces. Such heuristics can group different releases or even different capability tiers together.

An authenticated model list or get-model call helps identify current offerings and limits. A minimal generation in the same route and credential scope gives evidence that the configured request works at that moment. Neither check proves continuous availability, so the inference path still needs to inspect response metadata. Revalidate cached results at a useful cadence and invalidate on relevant configuration changes or model-not-found errors. A good catalog refresh preserves the last known result and its timestamp independently from whether the latest refresh succeeded.

### Preserve attempt-level facts

A representative sequence for an agent using an inference gateway is:

```text
User or workflow selects a model
        |
Resolve policy and chosen target (catalog revision)
        |
Start logical inference
        |
Record outbound request for attempt 1
        |
        +---- fails before usable output
        |       Record failure and authorized fallback decision
        |       Record outbound request for attempt 2
        |
Capture model, provider and response ID from returned metadata
        |
Compare with the captured policy and classify the observation
        |
Complete inference, record usage and final status
```

Each distinct upstream attempt should retain its own request identifier, attempted model and route, timing and outcome when the application controls the retries. If a gateway executes the fallback internally, the client may see only the candidate list and the chosen response. It can still determine whether that response satisfies the allowed policy. The exact upstream sequence remains unobserved unless the gateway supplies the corresponding evidence.

These distinctions matter in a long agent run. An initial call might use one model, a tool-result follow-up another, and a child agent a third. Label the individual inference spans and summarize the observed distribution at the run level. A single run-wide model label will otherwise assign all tokens and actions to whatever value was captured last.

### Classify observations using the policy

The following statuses are a possible application design:

- **Exact primary match.** Accept the reported identity as matching the primary.
- **Allowed alias resolution.** Accept and retain the returned identifier and catalog revision.
- **Authorized backup.** Record an allowed alternative. If attempt history is visible, include the reason the backup was selected.
- **Mismatch.** Surface the reported identity that falls outside the allowed candidates and apply the workflow's error handling.
- **Unknown identity.** Record unknown when model or required provider evidence is missing.
- **Conflicting metadata.** Flag a protocol or adapter anomaly and retain the conflicting values for diagnosis.

Policy determines the consequence. A casual conversation may allow an alternative with a visible indication of the model actually used. An evaluation that must hold a version constant should stop when a substitution is observed or when required evidence is unavailable. An application with a strict provider restriction should also enforce eligible routes before request transmission. Finding a route violation afterward cannot reverse disclosure of the request.

For autonomous tool calls under strict identity policy, use the final response assessment to decide whether to release an action. A mismatch gives the runtime an opportunity to stop and ask for an authorized alternative.

## 4. Streaming Requires a Metadata-Aware Adapter

Many agent adapters reduce streamed API events to text or tool-call deltas. That is useful for rendering but insufficient for model attribution. The API references above show that model metadata often arrives in an initial event or a top-level envelope separate from those deltas.

An inference adapter should keep metadata alongside the content stream:

- Associate every observation with the same logical response ID and attempt, according to the provider's protocol.
- Extract identity fields from all applicable metadata-bearing events. Preserve the first observation, and treat contradictory metadata as an anomaly.
- Keep completion status independent of identity status. A stream may report an identity and then fail midway through generation. Likewise, a completed stream can lack the identity field needed for policy enforcement.
- Under strict identity policy, buffer tool calls that can produce irreversible effects. Release them only when the provider protocol confirms successful completion and all required identity observations for that attempt have been reconciled against the captured policy. A late contradiction, missing required evidence, terminal error, or interruption before confirmed completion blocks those calls. Discard their buffered actions and record the outcome. Apply the tool's own authorization and argument checks before any execution.

The OpenAI streaming reference also warns that interrupted Chat Completions streams may never deliver their optional final usage chunk. A missing usage observation should be recorded independently from model identity. It would be possible to know the reported model but have incomplete billing evidence for an interrupted stream. [Chat Completions streaming schema](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events).

For workflows that may retry after partial output, keep attempts isolated. If a model stream emits a tool call or user-visible content and then fails, starting a new attempt has to account for that prior output. It should not append a second model's tool arguments to the first attempt's partially assembled call. A user-visible restart can identify which attempt produced the replacement answer. Tool execution should still have its own authorization, argument validation and duplicate-action protections.

## 5. OpenTelemetry and Operational Visibility

The current OpenTelemetry GenAI client inference convention gives concrete fields for several of these observations.

- **`gen_ai.request.model`.** Model identifier requested from the vendor, when available.
- **`gen_ai.response.model`.** Model identifier returned in response metadata.
- **`gen_ai.provider.name`.** Provider as known to instrumentation.
- **`gen_ai.response.id`.** Identifier returned by the response.
- **`server.address`.** GenAI server address, following the convention's guidance on intermediaries.
- **`gen_ai.response.finish_reasons`.** Finish reasons reported for generated choices.
- **`gen_ai.response.cached`.** Evidence of an entire response served from a response cache without invoking the model.

The new GenAI semantic conventions repository marks the client inference span and model-related attributes as Development. Its table makes the requested model conditionally required if available and the returned model recommended. The old general semantic conventions registry marks these entries deprecated because they moved to the GenAI repository. Instrumentation should follow a selected convention version and accommodate migration as necessary. [Current client inference span convention](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/spans/gen_ai.client.inference.md), [former GenAI attribute registry](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/).

The convention also distinguishes provider knowledge from the underlying model identity. `gen_ai.provider.name` is derived from what instrumentation knows about the provider and identifies the provider-specific telemetry conventions in use. With an intermediary, additional response metadata may identify the backend. If the client cannot determine the hosting provider, preserve that uncertainty. [Provider attribute interpretation](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/spans/gen_ai.client.inference.md).

Keep full-response cache evidence separate from the reported model. On a confirmed cache hit, that identifier may satisfy a response attribution policy, while the current call performed no model invocation. Preserve uncertainty about cache status when the evidence is absent. [OpenTelemetry client inference convention](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/spans/gen_ai.client.inference.md).

An agent platform can add its own namespaced application attributes for desired selection, policy revision, chosen candidate, identity status and locally observed fallback reason. For example, an application could record `app.model.identity_status` on the logical inference span and create a child operation for each local upstream attempt. Application-specific attributes should remain distinguishable from the standard OpenTelemetry namespace. A route identifier that includes a private hostname should only go into an appropriately protected trace.

Useful aggregations include the fraction of responses reporting identity metadata, the rate of observed policy mismatches, the distribution of allowed alternatives, and changes in the actual reported model for a mutable alias. Track identity coverage separately from mismatch rate so an adapter that accidentally stops reading response metadata cannot produce a misleading improvement in the mismatch metric.

For example, suppose a monitoring interval contains 1,000 logical calls, with 870 matching the primary, 80 using an approved alternative, 10 reporting a mismatch and 40 lacking sufficient evidence. The observed mismatch rate is 10/960 (1.04% among calls with evidence). The identity coverage rate is 960/1,000 (96%). The hypothetical interval should prompt investigation of both the 10 mismatches and the 40 unknowns. Attributing the unknown calls to the primary would conceal the latter issue.

Operational billing estimates can use reported model, observed token counts and the relevant pricing or service tier. Gateway invoices remain the authoritative reconciliation source when attempt costs, routing fees or caching discounts are unavailable to the client. A cost estimate for an unknown identity should be identified as such. Keep response IDs in traces or restricted logs for reconciliation, and use bounded dimensions for fleet-wide metrics. Model identity detection requires no raw prompts, tool arguments or message content.

## 6. Local Experiment

The following small Python example checks already-normalized model and provider observations. All identifiers and metadata are synthetic. The primary requested target, provider-scoped alias mapping and allowed fallback are captured in the test policy. A production adapter would collect these observations from the applicable documented fields in each provider's response.

```python
def classify(requested, primary, alternatives, frames):
    providers = set()
    models = set()
    for frame in frames:
        provider = frame.get("provider")
        model = frame.get("model")
        if provider is not None:
            providers.add(provider)
        if model is not None:
            models.add(model)

    if len(providers) > 1 or len(models) > 1:
        return "conflicting_metadata"
    if not providers or not models:
        return "unknown"

    observed = (next(iter(providers)), next(iter(models)))
    if observed == requested and observed in primary:
        return "exact"
    if observed in primary:
        return "accepted_resolution"
    if observed in alternatives:
        return "allowed_alternative"
    return "mismatch"


provider = "provider-a"
snapshot = (provider, "reasoner-v3-20261201")
backup = ("provider-b", "reasoner-v2-20261001")
alias = (provider, "reasoner-v3")

def frame(identity):
    return {"provider": identity[0], "model": identity[1]}


cases = [
    ("pinned", snapshot, {snapshot}, set(),
     [frame(snapshot)], "exact"),
    ("single-pass stream", snapshot, {snapshot}, set(),
     (observation for observation in [frame(snapshot)]), "exact"),
    ("alias", alias, {snapshot}, set(),
     [{"provider": provider}, {"model": snapshot[1]}],
     "accepted_resolution"),
    ("permitted backup", alias, {snapshot}, {backup},
     [frame(backup)], "allowed_alternative"),
    ("silent substitution", alias, {snapshot}, set(),
     [frame(backup)], "mismatch"),
    ("missing identity", alias, {snapshot}, set(),
     [{"provider": provider}], "unknown"),
    ("alias only", alias, {snapshot}, set(),
     [frame(alias)], "mismatch"),
    ("different provider", snapshot, {snapshot}, set(),
     [frame(("provider-c", snapshot[1]))], "mismatch"),
    ("contradictory stream", snapshot, {snapshot}, set(),
     [frame(snapshot), frame(backup)], "conflicting_metadata"),
]

for name, requested, primary, alternatives, frames, expected in cases:
    status = classify(requested, primary, alternatives, frames)
    assert status == expected, (name, status, expected)
    print(f"{name}: {status}")
```

Running the extracted example with Python 3 produced the following output, with all nine assertions passing.

```text
pinned: exact
single-pass stream: exact
alias: accepted_resolution
permitted backup: allowed_alternative
silent substitution: mismatch
missing identity: unknown
alias only: mismatch
different provider: mismatch
contradictory stream: conflicting_metadata
```

The example uses a snapshot-specific policy for its alias case. An alias-only response lacks the required snapshot evidence, so it fails that strict policy's allow-list comparison. An application that intentionally accepts a floating alias can allow the alias string directly, and should record the granularity of the available evidence.

The example classifies response observations from one attempt. It accepts a finite iterable of normalized frames, including a single-pass iterator. The adapter supplies non-empty strings for available model and provider fields and leaves unavailable fields absent or null. Provider authentication, alias lookup, JSON decoding, and streaming event parsing belong to the adapter or resolver. Validate outbound targets and routes separately before dispatch. An allowed alternative describes the returned identity. Establishing a prior attempt failure requires attempt history.

## 7. Applying the Design to Agent Systems

For a multi-runtime agent platform, implementation can begin with the existing model resolver and the response adapters:

1. Preserve the configured selection and resolved target using the existing configuration and inference records. Make stale overrides visible with the relevant runtime and endpoint. Avoid replacing the saved selection when a request uses an alternative.
2. Capture the exact outbound identifier and identity metadata in each supported adapter. If a CLI wrapper exposes only its configured model in startup output, record that as launch evidence until richer response metadata becomes accessible.
3. Apply the allowed model and provider policy before acting on results. For irreversible tool calls under strict policy, wait for successful protocol completion and reconcile the attempt's identity evidence as described in §4. A capability-sensitive automated workflow should stop or request an approved change when required evidence is missing, conflicting, or mismatched.
4. Provide a user-facing distinction between configured model and model reported for the latest call or run. Surface fallback and uncertainty in the relevant conversation or task result. For multiple calls, attach per-attempt detail to the trace.

Verification should concentrate on the complete path from saved selection through execution to the resulting user-visible state. Exercise a supported selection, a documented alias resolution, an unavailable pinned model, an authorized fallback, an unexpected result, and a missing response identity. Test the strict action boundary with a matching stream that completes successfully and with streams that emit a complete tool call before a late identity conflict, terminal error, or interruption. The action stays buffered until successful completion with a policy match and is discarded in each failure case. Also check that interrupted streams can lack final usage. When a provider contract changes or a model becomes unavailable, reproduce the path with the same supported endpoint and authorization scope before inferring a cause.

These changes allow a runtime to answer a concrete question about each inference call. Which model did the agent request, what identity did the response report, and did that observation satisfy the selection policy? That is enough to detect many accidental fallbacks, explain routing changes to users, and improve attribution of model evaluations and costs. A stronger claim about the executed model requires evidence from a trusted upstream provider that is specific to the operation.
