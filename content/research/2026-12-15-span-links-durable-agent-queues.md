---
date: "2026-12-15"
title: "Tracing Durable Agent Queues with OpenTelemetry Span Links"
description: "Preserve causal context across agent queue retries and batches while keeping message state, queue delay, and processing time measurable."
tags: ["agent-infrastructure", "opentelemetry", "observability", "message-queues"]
---

## Executive Summary

A durable agent queue can receive work in one process, wait for a worker to become available, and retry after a restart. Carry the original message's creation context with the queue entry and link each processing span to it. This lets operators navigate from attempts back to the enqueue operation while keeping the worker's local parent span and timing intact. Give each queue entry a stable application ID and each attempt its own record so operators can reconstruct the outcome even when traces are sampled. [OpenTelemetry messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#consumer-spans)

## Give Each Span the Scope of the Work It Measures

Consider a dispatcher that commits message M42 at 10:00:00. A worker starts processing at 10:00:04 and times out 800 ms later. After a restart, a second worker begins at 10:00:30 and finishes 200 ms later. Both processing spans link to the same creation context. Each span measures its own attempt. The queue records show 4 seconds from commit to first processing, 25.2 seconds from the first failure to the next start, and 30.2 seconds from commit to completion. The retry interval can include scheduled backoff, worker startup, and time waiting for a worker. Distinguishing those components requires recording when the retry became eligible. The time from eligibility to the next start measures how long the ready retry waited.

- **Did the agent finish the request?** Check the durable outcome for M42 and its recorded attempts.
- **How long did the second attempt execute?** Check the second processing span or the duration measured by that worker.
- **Why was the user waiting while no worker was processing M42?** Compare queue timestamps and the next eligible time with evidence of worker availability.
- **What initiated both attempts?** Inspect the creation context linked by both processing spans.

For wall-clock intervals across machines, account for clock skew or record the boundaries with a common queue clock. Use monotonic elapsed time inside a worker. Where a queue exposes separate receive, processing, and settlement operations, those scopes can distinguish fetching a delivery, running its handler, and acknowledging it. A successful handler followed by a failed acknowledgement is a useful case to locate because a broker may redeliver it. The application still needs its own duplicate-handling semantics. [OpenTelemetry messaging operations](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#operation-types)

## Preserve the Parent and Link the Causes

A span has at most one parent. When a worker handles a batch containing M42 and M43 from different producers, a batch processing span can remain a child of the worker's active span and link to both messages' creation contexts. With per-message processing spans, each can link to its own creation context while sharing the worker or batch span as parent. OpenTelemetry recommends links for messaging correlation and permits using the message creation context as the processing span's parent for a single-message case. That option gives a direct parent-child path and works best when the consumer has no competing ambient parent. If instrumentation chooses that parent while a valid ambient context exists, the conventions recommend adding the ambient context as a link. The messaging conventions currently carry Development status, so check the version your instrumentation emits before depending on its names. [OpenTelemetry messaging spans](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#consumer-spans) · [OpenTelemetry trace API](https://opentelemetry.io/docs/specs/otel/trace/api/#link)

Persist creation context with the queued message when your transport supports it. When a broker redelivers the same message, reuse its original context. If an application publishes a distinct retry message, its own publication can supply the new message's creation context while the retry span links to the preceding attempt and a durable application ID relates the two records. That distinction makes it possible to inspect which enqueue led to each delivery. A stored W3C Trace Context carrier can convey tracing identifiers and flags. Treat externally supplied context according to the receiving system's trust policy and keep message contents and user data out of propagation fields. [OpenTelemetry message creation context](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#context-propagation) · [W3C Trace Context security considerations](https://www.w3.org/TR/trace-context/#security-considerations) · [W3C Trace Context privacy considerations](https://www.w3.org/TR/trace-context/#privacy-considerations)

## Test With and Without the Producer Trace

Add known links when the span starts so a head sampler can consider them. The standard ParentBased sampler selects a policy based on the actual parent. A link to a sampled producer does not by itself make a new worker trace sampled. The producer can also age out of the tracing backend before the durable delivery runs. In either case, the queue ID and recorded attempt outcome remain available for troubleshooting. On large batches, test how the SDK's span-link limit and the trace viewer affect visibility. [OpenTelemetry trace API](https://opentelemetry.io/docs/specs/otel/trace/api/#link) · [OpenTelemetry trace SDK](https://opentelemetry.io/docs/specs/otel/trace/sdk/#parentbased) · [OpenTelemetry span limits](https://opentelemetry.io/docs/specs/otel/trace/sdk/#span-limits)

A small instrumentation test can check the exported spans alongside the durable records in four runs.

- Force redelivery of the same message across a worker restart. Configure sampling to export both processing spans and verify that they have distinct span IDs and link to the same creation context. If the application publishes a new retry message, verify that the second processing span links to the new message's creation context and that the durable application ID connects both message records.
- Process a batch from two producers and inspect both links in the exported data and the trace viewer. Repeat with batches that supply exactly the configured number of links and one more than that limit. Check which links export and which are dropped according to the SDK's policy.
- Configure the producer sampler to drop the creation span while still propagating a valid creation context. Configure the consumer's sampling policy to export the processing span. Verify that it contains the link even though the producer span is absent from the export, and that the durable records explain the attempt outcomes.
- Keep the message's recorded ready time fixed and delay the start of processing. Verify that the interval from ready to processing start grows by the injected delay while the handler duration stays within its normal range.
