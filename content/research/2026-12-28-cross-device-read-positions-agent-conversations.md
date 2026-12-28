---
date: "2026-12-28"
title: "Cross-Device Read Positions for AI Agent Conversations"
description: "How to sync unread state across phones, browsers, and voice clients using ordered read positions, scoped acknowledgments, and explicit recovery from timeline gaps."
tags: ["research", "ai-agents", "messaging", "synchronization", "reliability"]
---

## Executive Summary

A phone shows an agent's finished reply. A headset opens the same conversation a minute later and starts reading that reply aloud. Both devices fetched the right messages. The headset acted on an old read position.

For an agent conversation shared by several devices, keep one server-authoritative **read position per user and conversation stream**. Store the position in the server's stable message order. Advance it only through a known prefix of personalized, eligible messages the user has seen, heard, or explicitly cleared. An older device can safely retry an advance because applying it twice or after a larger advance leaves the same position.

Three kinds of evidence matter at different points. A sync cursor says which changes a client fetched. Presentation state says what that client displayed or played. The read position decides which messages still deserve the user's attention. Each can move at a different time.

## What messaging protocols expose

**Matrix** separates a room's fully read marker from its read receipt. The `m.fully_read` event lives in room account data and marks the end of the prefix the user considers read or cleared. A public `m.read` receipt and a private `m.read.private` receipt may be at different events. Matrix uses the farther-ahead receipt for the sender's notification counts. Only that user receives their private receipt. Threaded receipts target a thread root or `main`, while an unthreaded receipt covers the room timeline across threads. These are Matrix-specific rules, especially useful for deciding which state should be shared, private, or scoped to a thread. [Matrix read and unread markers](https://spec.matrix.org/v1.20/client-server-api/#read-and-unread-markers) · [Private receipts](https://spec.matrix.org/v1.20/client-server-api/#private-read-receipts) · [Threaded receipts](https://spec.matrix.org/v1.20/client-server-api/#threaded-read-receipts)

**Slack** exposes a channel read cursor via `conversations.mark`. The caller supplies a channel and a particular message's `ts` identifier. The update is for the identity that owns the token, which must be a member of the conversation. That contract is a useful boundary for agents: a bot moving its own cursor and a user acknowledging a reply are separate actions with separate identities. [Slack conversations.mark](https://docs.slack.dev/reference/methods/conversations.mark/)

**IMAP CONDSTORE** tracks synchronization with modification sequences. A client can request metadata changed since a recorded sequence. That sequence can advance when message flags change, so it answers a different question from whether a particular message has the `\Seen` flag. A chat application can use the same separation when it delivers message edits and read-position changes through one incremental sync feed. [RFC 7162 §3.1](https://www.rfc-editor.org/rfc/rfc7162.html#section-3.1) · [RFC 9051 §2.3.2](https://www.rfc-editor.org/rfc/rfc9051.html#section-2.3.2)

**Synapse**, a Matrix homeserver implementation, gives a concrete example of stale-write protection. In the receipt insertion path at commit `5c580eb`, it looks up the acknowledged event's local stream order and skips the write if a stored receipt in the same room, type, user, and thread scope is already at an equal or later position. That comparison runs for known events and describes this receipt path specifically. [Synapse receipt insertion](https://github.com/element-hq/synapse/blob/5c580eb4f447a6f6f6c3d6eb3f71777a8f0e21d1/synapse/storage/databases/main/receipts.py#L919-L986)

## A read position represents a prefix

Consider a stream of finalized messages identified by server positions 40 through 44. A user has read through 40. The phone presents 41 and 42, then acknowledges 42. Meanwhile, a browser that was offline submits an older acknowledgment of 41. The end result should be 42 whichever request reaches the server first.

A practical contract for ordinary advances has three parts:

1. **Scope and identity.** Derive the user from the authenticated session. Resolve the supplied message ID inside its conversation or thread, verify membership and visibility, then look up its sort position. A thread-only acknowledgment changes the thread's position.
2. **Atomic advance.** Keep the greater of the stored position and the requested position in the write that commits the update. Return the stored result. The same rule handles duplicate requests, overlapping windows, and a timeout after commit followed by a retry.
3. **Stable order.** A server sequence is useful when it reflects the order in which messages become visible. In databases where concurrent writers can allocate a number and commit out of order, a high number alone cannot prove a visible prefix. Establish finalized order through serialized append, a stable published range, or the existing feed's equivalent contract. If history must be reset to a new ordering generation, old positions become invalid and devices reload from the server.

Distinguish a missing **eligible message** from a missing integer. Deletion, filtered records, and IDs shared across conversations can create numerical gaps. Conversely, a jump to the latest page can leave several undisplayed replies behind. To advance automatically, a client needs a complete eligible range from its prior authoritative position, or a feed contract that proves the omitted section contains nothing eligible. An explicit “Mark all read” action can instead acknowledge a specified server snapshot. Messages appended after that snapshot stay unread. Matrix provides an example of the feed signal: a limited sync response can leave a gap that the client fills through the room messages API. [Matrix syncing](https://spec.matrix.org/v1.20/client-server-api/#syncing)

A one-position model treats a whole prefix as acknowledged. It fits sequential listening and conventional chat badges. If a product promises users can keep individual earlier messages unread while reading newer ones, model those exceptions separately, or implement an explicit reminder anchor. Rewinding the shared position to implement a reminder can let the next ordinary write from another device erase the reminder. Matrix uses a separate room-level boolean, `m.marked_unread`, and advises clients to keep the fully read marker in place when setting it. [Matrix unread markers](https://spec.matrix.org/v1.20/client-server-api/#unread-markers)

## Apply the policy where the user encounters the reply

**Visual clients.** Decide what qualifies as presentation, such as a completed reply in a foreground conversation long enough to be seen. Mounting a row, prefetching it, or receiving a push can each occur while the user is elsewhere. Intersection Observer can report geometry that informs the policy. The application still owns foreground state and the decision about what to mark read. [W3C Intersection Observer specification](https://www.w3.org/TR/intersection-observer/)

**Voice clients.** On opening a conversation, reconcile with the server's current read position before deriving the initial playlist. Drop queued items at or below the returned position. When a device cannot verify read state, it can still display messages and offer manual playback. Automatic playback can resume once reconciliation succeeds. If another device reads while a reply is already playing, decide whether to stop or finish that reply and revalidate the remaining queue. This provides practical protection from stale replays. Two devices can still begin the same reply concurrently before either acknowledges it. Preventing every duplicate start would require a separate playback claim and recovery policy.

**Streaming replies.** Streaming deltas need their own transport position. Use a finalized, stable reply as the unit for unread status unless the product explicitly supports partial acknowledgments. If the glasses stop halfway through a reply, their last-spoken offset can remain local while the shared read position stays at the previous reply. Give failed and cancelled responses a terminal policy too, so an abandoned stream cannot leave the cursor blocked. A later edit to an acknowledged reply can be surfaced as a new notification only if the product defines an explicit policy for substantive revisions.

**Badges and filters.** Define which records count once and apply that filter to both badges and automatic playback. User-authored prompts, tool progress, and drafts are common candidates for exclusion. Compute the badge from eligible records after the authoritative position, including any explicit reminder policy. Subtracting one sequence number from another counts hidden records, deletions, and unrelated gaps as unread.

## Failure cases worth testing

- **The phone wins a write race.** Start at 40, apply phone acknowledgment 42 and offline browser acknowledgment 41 in both orders, and retry 42 after a simulated timeout. All paths end at 42 and leave 43 and 44 unread.
- **The latest page hides a gap.** Start at 40 and return only 43 and 44 with a pagination indicator. A client may show the latest page but should leave 41 and 42 unread until it loads the eligible range or the user explicitly clears the snapshot.
- **Read-state verification fails.** Start with a headset snapshot at 40 and server state at 42. Deliver replies through 44 while the read-state call fails. The headset can render the replies immediately. After verification returns 42, its automatic queue starts at 43.
- **Playback stops mid-reply.** Replay duplicate deltas for 43, finalize it once, then interrupt halfway through. The shared position remains 42 and a local replay can resume 43. Completing 43 advances the position once.
- **A thread is read on one device.** Acknowledge the last reply within a thread. A separate unread main-timeline reply still appears in its own badge and playback queue.

The most useful end-to-end check starts with two devices and the same account. Read a reply on one, reconnect the other with a deliberately stale cache, and observe its badge and playback queue after reconciliation. This checks the path that produces the user's experience, including message order, write durability, and the actual source of the recovered read position.
