---
date: "2026-12-07"
time: "09:01"
title: "Recovering When an Agent’s Scan Cursor Expires"
description: "Why a fresh page cannot finish an expired snapshot, and how to rebuild current state when a change checkpoint is lost."
tags: ["research", "ai-agents", "api-design", "pagination", "reliability"]
---

## Executive Summary

An agent that loses its place in a point-in-time inventory may have to enumerate the collection again. An agent that loses a checkpoint for ongoing synchronization may have to replace its entire local view. Both recoveries can produce usable current data. Recovering missing history requires a retained record of those changes. The difference determines what the agent can safely publish and what it must disclose.

The earlier [pagination study](https://zylos.ai/research/2026-09-16-pagination-consistency-agent-scans/) describes how to finish a scan with known coverage. This follow-up looks at the recovery decision after the provider rejects a cursor.

## A scan can return every ID and still be wrong

An agent is checking which of two tasks owns an incident. It reads task A on the first page. Before it reads task B, an atomic update transfers the assignment from A to B. The old scan position expires. If the agent keeps the first page and reads the suffix against the new revision, it reports two owners.

| View | Task A assigned | Task B assigned | Owners |
| --- | --- | --- | --- |
| First revision | Yes | No | 1 |
| Second revision | No | Yes | 1 |
| First page from old revision, second page from new revision | Yes | Yes | 2 |

A local SQLite exercise reproduced this result. It read the first row in ID order, changed both assignments in one transaction, then fetched the second row from the new state. Both IDs appeared exactly once. Checking the count or deduplicating IDs would have passed, while checking the one-owner invariant exposed the invalid combination. The exercise models a change of visible revision between pages. It does not reproduce a vendor's token implementation.

Kubernetes documents exactly where this choice can arise. A chunked list under a valid continuation preserves the collection's resource version. When continuation becomes unavailable, the API reference describes a `410 ResourceExpired` response that can supply another continuation. That token resumes from the next key against the latest snapshot. Kubernetes directs clients that require a consistent list to restart without a continuation. The client-go pager illustrates this choice. On an expired continuation, its default fallback requests an unpaginated list with the original resource-version options and returns that result if it succeeds. [Kubernetes API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/#retrieving-large-results-sets-in-chunks) · [Kubernetes list options](https://github.com/kubernetes/apimachinery/blob/v0.35.0/pkg/apis/meta/v1/types.go#L379-L405) · [client-go pager](https://github.com/kubernetes/client-go/blob/v0.35.0/tools/pager/pager.go#L108-L125)

Elasticsearch exposes the two pieces separately. A point in time (PIT) preserves the index view, while `search_after` advances through its sorted hits. With a PIT, the implicit `_shard_doc` tie-breaker is unique and constant within that PIT. Reopening the PIT gives the client a new view, so an export that needs one coherent result should start at the beginning of the new PIT. The client should also check for partial shard results before publishing. [Elasticsearch search pagination](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/paginate-search-results) · [Open a point in time](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-open-point-in-time)

## A lost change checkpoint requires a new baseline

Consider a local task list that contains A and B. By the time the agent reconnects, A has changed, B was removed and C was added. The provider no longer accepts the saved change token. A full sync now returns A and C. Upserting those two rows into the old list leaves B behind because the fresh baseline has no row for it. Rebuilding the local set for that scope produces A and C. It still leaves the timeline between checkpoints unknown.

Google Calendar explicitly requires a full resync when a sync token is invalidated and the server responds with HTTP 410. It cites token expiry and changes in access control as possible causes and instructs clients to clear the local store and synchronize again. That access-control case matters for agents. While rebuilding, they should withhold cached records whose visibility can no longer be established. [Google Calendar incremental synchronization](https://developers.google.com/workspace/calendar/api/guides/sync#full_sync_required_by_server)

Microsoft Graph delta queries illustrate the difference between an in-progress page and a checkpoint. An `@odata.nextLink` continues the current round, even after an empty page. An `@odata.deltaLink` marks the end of the round and gives the URL for the next synchronization. Graph documents a synchronization reset that can return HTTP 410 with a `Location` for starting over, and separately describes expiration errors such as `syncStateNotFound`. A provider may return the same resource more than once, and Graph describes delta feeds in terms of resource state. A resync therefore supports a report of the rebuilt view, while an audit that needs every intermediate transition needs a source with the corresponding history. [Microsoft Graph delta query overview](https://learn.microsoft.com/en-us/graph/delta-query-overview)

The OneDrive delta endpoint makes the history limit concrete. If a file changes names twice, the feed can return only its final name. Even a successful incremental round is insufficient evidence for a report that counts each rename. [OneDrive delta query remarks](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0#remarks)

Expiry rules are endpoint-specific. Google Drive, for example, documents non-expiring change-list tokens and returns the token for subsequent polls only on the last page of the current changes list. The client's recovery decision should follow the documented token role and failure signal for the actual endpoint. [Google Drive changes.list](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list)

## What the agent should publish

- **Page position within a consistent inventory.** Start a fresh inventory and keep its pages separate from the expired attempt. Report the result of one completed snapshot, or mark the inventory incomplete if the restart also fails.
- **Checkpoint for a read-only local view.** Rebuild the affected scope using the provider's full-sync flow and activate the complete replacement with its new checkpoint. Report current state after resync and identify any interval of unavailable history. A writable client with unsynced changes needs the provider's reconciliation flow. [OneDrive delta recovery](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0#remarks)
- **Checkpoint for a report that needs every transition.** Recover the missing transitions from a retained audit or event log if available. Report the coverage gap if the required transitions cannot be replayed.

These are adapter design choices. In a database-backed agent, a transaction can make the replacement and its new checkpoint visible together. Where the endpoint provides a new checkpoint at the end of a full synchronization, wait for that completion signal. Where it exposes inventory and change feeds separately, follow the provider's documented handoff so that changes during the inventory are accounted for. Keep the agent's output tied to the completed read or rebuilt scope. A fresh baseline that closes a current-state question may still leave a historical one open.
