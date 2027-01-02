---
date: "2027-01-02"
time: "09:00"
title: "Sleep-Time Compute and Offline Memory Consolidation for Long-Running AI Agents: Architecture, Drift Control, and Promotion Gates"
description: "An engineering guide to asynchronous sleep-time memory consolidation in persistent multi-session AI agents—covering hot-path failure modes, checkpointed dreaming pipelines, drift and hallucination-loop defenses, tiered human promotion gates, and atomic memory governance."
tags:
  - research
  - ai-agents
  - memory-systems
  - sleep-time-compute
  - agent-architecture
---

## Executive Summary

Long-running, multi-session AI agents cannot rely on ever-growing context windows or inline, turn-by-turn memory writes. As empirical evaluations such as Chroma's *Context Rot* (2025) and Anthropic's *Effective Context Engineering* guidance demonstrate, stuffing raw conversation history into a prompt degrades reasoning long before the nominal context ceiling is reached. Conversely, asking a live agent to extract, deduplicate, and reorganize its own long-term memory during user-facing turns imposes severe latency, token, and consistency penalties.

Across 2025–2026 research and production agent frameworks, the architecture of persistent agent memory has converged on **sleep-time compute and offline memory consolidation**—shifting heavy synthesis, deduplication, and contradiction resolution out of the interactive hot path into asynchronous, checkpointed background jobs ("dreaming" pipelines):

- **Hot-path memory writes fail under multi-session concurrency.** Inline tool calls add round-trip latency to every turn, capture half-formed or subsequently reversed decisions, duplicate facts across concurrent sessions, and create write-lock contention on shared memory stores.
- **Offline consolidation decouples capture from synthesis.** *Sleep-time Compute* (Lin et al., 2025) showed on stateful reasoning tasks (**Stateful GSM-Symbolic** and **Stateful AIME**, distinct from long-term memory-consolidation benchmarks) that pre-processing context during idle periods reduces test-time compute by **~5×** at matched accuracy and raises accuracy by **up to 13%** on Stateful GSM-Symbolic and **up to 18%** on Stateful AIME when scaling offline compute. Production memory frameworks (LangMem's background manager, Zep/Graphiti, and Mem0) similarly separate interactive turns from asynchronous background extraction, summary refresh, or graph maintenance.
- **Checkpointed, code-first pipelines make consolidation deterministic and crash-safe.** Production dreaming jobs scan immutable conversation/event logs using commit-ordered or composite high-water-mark cursors, use deterministic code to filter and batch candidate deltas before invoking an LLM, and model state transitions with bi-temporal validity (superseding old facts rather than deleting history).
- **Unconstrained self-consolidation induces model drift and hallucination loops.** Re-ingesting agent-generated summaries as ground truth mirrors recursive model collapse (Shumailov et al., 2024) and opens the door to query-only memory injection attacks such as MINJA (Dong et al., 2025). Defenses require strict provenance links to primary transcripts, separation of observed facts from inferred beliefs, and hard byte/token budgets on always-loaded memory.
- **Write authority must be tiered behind human promotion gates.** An offline consolidator can safely auto-commit dated session logs and factual project updates, but standing behavioral rules, persona/identity edits, and destructive deletions must pass through an evidence-backed human approval gate backed by a TTL rejection ledger, atomic persistence, and controlled session rotation.

---

## 1. Why Hot-Path Memory Fails at Scale

In early agent frameworks, long-term memory was implemented synchronously in the **hot path**: the primary conversational agent was handed `save_memory` or `update_memory` tools and instructed to persist important facts whenever they arose. While simple to prototype, hot-path memory breaks down rapidly in persistent, multi-session runtimes:

1. **Latency and Token Tax on Live Turns:** Inline memory decisions add tool-calling round trips and pollute the active context with memory-management instructions and tool schemas. A tool round trip before the user-visible answer inflates time-to-first-token (TTFT), while a tool call triggered after streaming begins delays turn completion without changing TTFT. As LangMem's conceptual guide notes, conscious hot-path formation forces the agent to split its attention budget between solving the user's task and curating its own database.
2. **Partial and Unsettled Context:** Real engineering and operational conversations evolve over dozens of turns. A user proposes approach A in turn 3, discovers a constraint in turn 11, and settles on approach B in turn 18. A hot-path agent that eagerly writes approach A at turn 3 pollutes long-term memory with an aborted intermediate state that later retrieval may surface alongside approach B.
3. **Duplicate and Contradictory Writes:** Without a global view of existing records, isolated turns repeatedly extract paraphrased copies of the same fact ("prefers UTC timestamps", "use UTC for logs", "always format dates in UTC"). Over weeks, flat vector stores accumulate dozens of near-duplicate fragments whose cosine similarity scores drown out authoritative current state.
4. **Multi-Session Lock Contention and Lost Updates:** In a multi-session runtime—where a direct message, multiple group threads, and background subagents run concurrently—uncoordinated hot-path edits to shared markdown files or state tables cause classic read-modify-write races. One session overwrites another's update, or sessions stall waiting on file locks.
5. **Context-Budget Erosion:** When hot-path agents append directly to always-loaded system memory, startup prompts grow monotonically. Chroma's 2025 *Context Rot* study across 18 frontier models demonstrated that retrieval and reasoning accuracy degrade substantially as input length grows—especially when semantically related distractors accumulate—making unbounded hot-path accumulation actively harmful.

The architectural lesson is clear: **the hot path should only capture minimal, immediate working state (such as an active task handoff) and append raw events to an immutable log.** Deep synthesis, cross-session reconciliation, and memory restructuring belong offline.

---

## 2. The Sleep-Time Compute and Offline Consolidation Landscape

Recent literature and production SDKs converge on a two-speed memory model inspired by **Complementary Learning Systems (CLS)** theory—fast episodic capture during interaction, slow structured consolidation during idle windows:

- **Sleep-Time Compute (Lin et al., 2025, `arXiv:2504.13171`):** Formalizes shifting inference compute from test time (answering query `q` given context `c`) to offline idle periods that transform raw context `c -> c'` before queries arrive. On **Stateful GSM-Symbolic** and **Stateful AIME**—stateful reasoning benchmarks rather than long-term memory-consolidation suites—sleep-time compute achieved **~5× lower test-time compute** at matched accuracy and **up to 13%** (Stateful GSM-Symbolic) and **up to 18%** (Stateful AIME) higher accuracy when scaling offline compute. On **Multi-Query GSM-Symbolic** at **10 queries per context**, amortizing offline compute reduced average cost per query by **up to 2.5×** compared to the single-query baseline. Letta operationalizes offline memory maintenance in Letta Code's **Memory & dreaming** workflow, where background agents reorganize memory blocks asynchronously while the primary agent stays responsive.
- **LangMem Background Memory Manager (LangChain, 2025):** Explicitly separates *hot-path* memory tools (`create_manage_memory_tool`) from *background* ("subconscious") extraction (`create_memory_store_manager`). Background workers run after conversations conclude or go quiet, extracting semantic facts and updating structured profiles while keeping extraction off the interactive turn's critical path (trading inline latency for background compute and storage I/O).
- **Zep & Graphiti (Rasmussen et al., 2025, `arXiv:2501.13956`):** Replaces flat vector dumps with a **bi-temporal knowledge graph** spanning three subgraphs—episodic (raw messages), semantic (extracted entities/facts), and community (clustered summaries). Every fact edge carries both *event time* and *ingestion time* validity windows; contradictions invalidate superseded edges rather than deleting them. On LongMemEval, Zep improved accuracy by up to **18.5%** while cutting response latency by **90%**.
- **Mem0 & Mem0g (Chhikara et al., 2025, `arXiv:2504.19413`):** Combines an extraction phase (supported by an **asynchronous summary generation module** in §2.1 that periodically refreshes the conversation summary independently of the main pipeline, rather than guaranteeing that every memory update is asynchronous) with an update phase that selects explicit operations (`ADD`, `UPDATE`, `DELETE`, `NOOP`) over vector and graph stores. On the LOCOMO benchmark, Mem0 reported **26% relative LLM-as-a-Judge improvement over OpenAI's memory system**, while reducing p95 latency by **91%** and token usage by **>90%** relative to full-context prompting.
- **Generative Agents Reflection (Park et al., 2023, `arXiv:2304.03442`):** Pioneered periodic *reflection* passes that synthesize raw episodic memory streams into higher-level abstractions whenever cumulative importance scores cross a threshold.
- **HippoRAG 2 (`arXiv:2502.14802`), A-MEM (`arXiv:2502.12110`), and Hindsight (`arXiv:2512.12818`):** Advance structural consolidation further—HippoRAG 2 pairs knowledge graphs with Personalized PageRank for non-parametric continual learning; A-MEM models Zettelkasten-style dynamic cross-linking that retroactively updates older notes; and Hindsight separates memory into four logical networks (*world facts*, *agent experiences*, *entity summaries*, and *evolving beliefs*) so inferred opinions never masquerade as raw observations.

### Comparison of Memory Consolidation Architectures

- **Letta (Sleep-Time / Memory & dreaming):** *Timing:* async background / idle windows. *Representation:* structured in-context memory blocks + archival store. *Contradiction handling:* background block rewriting. *Key strength:* amortizes heavy reasoning offline while keeping primary turns responsive.
- **LangMem (Background Manager):** *Timing:* post-turn / quiet-window worker. *Representation:* typed semantic profiles & collections. *Contradiction handling:* schema-guided profile updates. *Key strength:* clean separation between hot-path tools and background extraction.
- **Zep / Graphiti:** *Timing:* async ingestion + graph maintenance. *Representation:* bi-temporal 3-tier graph (episodic, semantic, community). *Contradiction handling:* edge invalidation (`t_invalid`) preserving history. *Key strength:* strong temporal reasoning and full audit trail.
- **Mem0 / Mem0g:** *Timing:* extraction (with async summary refresh) + update phase. *Representation:* vector store + optional entity-relation graph. *Contradiction handling:* explicit `ADD`, `UPDATE`, `DELETE`, `NOOP` operations. *Key strength:* 26% relative LLM-as-a-Judge gain over OpenAI memory; 91% lower p95 latency and >90% token savings vs. full context.
- **Hindsight:** *Timing:* Retain / Recall / Reflect lifecycle. *Representation:* 4 logical networks (facts, experiences, summaries, beliefs). *Contradiction handling:* traceable belief updates anchored to evidence. *Key strength:* prevents conflation of observed facts and inferred beliefs.
- **File-Backed Dreaming Pipeline:** *Timing:* scheduled / idle independent process. *Representation:* tiered Markdown + indexed topic pages + scoped handoffs. *Contradiction handling:* supersession annotations + human promotion gates. *Key strength:* transparent, git-auditable, zero external DB dependency.

---

## 3. Architecture of an Offline Consolidation ("Dreaming") Pipeline

Running offline consolidation reliably in production—especially as an independent supervisor-managed process alongside live agent sessions—requires treating memory maintenance like a **distributed data pipeline**, not an ad-hoc prompt.

```text
  Live Multi-Session Agents (DM, Groups, Dashboard, Subagents)
       │
       │  (append-only writes; no global memory locks)
       ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Immutable Event / Conversation Log  +  High-Water-Mark Cursor DB   │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │  (scheduled / idle trigger)
                                  ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Stage 1: Code-First Discovery (Deterministic, Zero LLM Tokens)     │
  │  • Advance read window from last committed cursor                   │
  │  • Filter noise (heartbeats, acks, empty turns, already-indexed)    │
  │  • Partition into bounded token/item batches by scope & topic       │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │
                                  ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Stage 2: Bounded LLM Synthesis & Contradiction Resolution          │
  │  • Extract dated session summaries & factual deltas                 │
  │  • Deduplicate against existing topic indexes                       │
  │  • Mark superseded facts with bi-temporal validity (keep provenance)│
  │  • Classify candidate outputs by Write Authority Tier               │
  └───────────────┬───────────────────────────────────┬─────────────────┘
                  │                                   │
                  ▼ (Tier 1 & Tier 2: Auto-Commit)    ▼ (Tier 3 & Tier 4: Human-Gated)
  ┌───────────────────────────────┐   ┌─────────────────────────────────┐
  │  Atomic Write + Read-Back     │   │  Durable Promotion Queue        │
  │  • Tier 1: Dated session logs │   │  • Tier 3: Standing rules,      │
  │  • Tier 2: Scoped project /   │   │    identity / persona edits     │
  │    decision topic pages       │   │  • Tier 4: Destructive          │
  │                               │   │    deletions / owner changes    │
  │                               │   │  • Checked against TTL ledger   │
  └───────────────┬───────────────┘   └───────────────┬─────────────────┘
                  │                                   │
                  ▼ (After ALL auto-writes &          ▼ (Explicit Owner OK
                     queued proposals persist)           bound to diff+base)
  ┌───────────────────────────────┐   ┌─────────────────────────────────┐
  │  Advance HWM Cursor for       │   │  Verify Base -> Backup ->       │
  │  Contiguous Input Prefix      │   │  Atomic Rename + Dir Sync ->    │
  └───────────────────────────────┘   │  Read-Back -> Session Rotation  │
                                      └─────────────────────────────────┘
```

### 3.1 Immutable Append-Only Logs and High-Water-Mark Checkpointing

The foundation of crash-safe consolidation is an **immutable, append-only source of truth** (such as a centralized message bridge log or WAL-mode SQLite event table) paired with a durable **high-water-mark (HWM) cursor**:

- **Commit-Ordered or Composite Scan Windows:** Never use a strict `timestamp > watermark` filter alone—multiple records sharing the same timestamp across a batch boundary will be silently skipped. Instead, scan by a **commit-ordered monotonic `event_id`** (`event_id > last_committed_event_id`) or a **composite cursor** `(timestamp, event_id) > (wm_ts, wm_id)`. Pair this with an explicit **late-arrival policy** (for example, routing out-of-order events whose event time precedes the watermark through a bounded lookback window or a separate late-event table) so delayed deliveries are neither dropped nor able to corrupt cursor monotonicity.
- **Commit-Last Watermark Advancement Across All Outputs:** A daily log write alone must **not** advance the cursor past pending topic-page updates or an unrecorded human-gated proposal. Advance the HWM cursor for a contiguous input prefix *only after* **all** Stage 2 outputs for that prefix—Tier 1 daily logs, Tier 2 topic/index updates, and any durable Tier 3/4 promotion queue entries—are durably persisted and verified. If the dreaming process crashes mid-batch or hits an upstream LLM outage, the next run resumes from the exact previous watermark.
- **Stable-Key Idempotency and Staged Output Reuse:** Because LLM synthesis is non-deterministic, a regenerated summary on retry can hash differently from an earlier attempt. Do not rely on hashing raw model output for deduplication. Instead, key every staged artifact and upsert target by a **stable scoped input identity** (such as `(scope, date, first_event_id..last_event_id)`) and persist staged synthesis outputs before publication so retries reuse the staged output (or overwrite the same keyed section) rather than appending duplicates.

### 3.2 Memory Tier Separation

A common architectural error is collapsing all persistent state into a single flat file or vector table. Long-running agent runtimes need **four distinct tiers** with sharply different lifecycles and loading rules:

1. **Ephemeral Working Memory (Scoped Handoffs):** Active commitments, pending approvals, and in-progress debugging state for a single session group. Written sparingly on the hot path or before session rotation; cleared once work completes.
2. **Dated Episodic Logs (`sessions/YYYY-MM-DD.md`):** Chronological daily summaries produced offline from raw transcripts. Rarely loaded at startup; queried on demand when reconstructing recent history.
3. **Indexed Durable Knowledge (`projects/`, `decisions/`, `users/`):** Structured topic pages behind lean `INDEX.md` manifests. Startup loads only the lightweight navigation pointers; agents read specific topic pages on demand.
4. **Always-Loaded Core Memory (`identity.md`, standing directives, `references.md`):** Compact, high-trust behavioral rules, identity boundaries, and active IDs loaded into every session's system prompt. Strictly size-bounded and never silently rewritten by background jobs.

### 3.3 Code-First Candidate Discovery vs. Bounded LLM Synthesis

Invoking a frontier LLM over raw, unfiltered daily logs wastes tokens and degrades extraction precision. Split every consolidation run into two phases:

- **Deterministic Code Pre-Pass:** Before spending a single LLM token, run pure code to fetch deltas since the HWM cursor, drop low-signal traffic (health checks, delivery acks, duplicate retries), group messages by session scope and thread, enforce hard batch caps (e.g., max tokens/messages per synthesis call), and short-circuit immediately (`NOOP`) when no meaningful new events exist.
- **Bounded LLM Synthesis:** Feed each curated batch alongside *only* the relevant existing index entries or target topic page (never the entire memory corpus). Instruct the synthesizer to emit structured deltas: new verified facts with source message IDs, explicit supersession markers for outdated claims (e.g., marking a prior decision `superseded_by` with date rather than erasing history), and candidate promotions for higher-trust tiers.

---

## 4. Failure Modes and Drift Control

Offline consolidation solves hot-path latency and bloat, but it introduces a subtler class of long-horizon failure modes. Left unguarded, a dreaming pipeline can steadily corrupt the agent's worldview.

### 4.1 Recursive Hallucination Loops and Memory Poisoning

In *Nature* (2024), Shumailov et al. demonstrated **model collapse**: when generative models recursively train on their own synthetic outputs, tail information vanishes and errors compound across generations. Long-running agents suffer an analogous **in-context memory collapse** when an offline consolidator summarizes yesterday's summary, which summarizes last week's summary, detached from primary transcripts:

- **Echo-Chamber Amplification:** A minor inference error made in a live turn ("the staging cluster uses port 8443") gets logged, picked up by the nightly consolidator as a "fact," and merged into a project reference page. Next week, the agent cites that page with high confidence, reinforcing the hallucination across multiple sessions.
- **Adversarial Memory Injection:** As **MINJA** (Dong et al., 2025, `arXiv:2503.03704`) demonstrated, an attacker interacting *only* through normal queries can trick a memory-enabled agent into writing poisoned reasoning traces into its own long-term store—which later fire during unrelated, trusted tasks.

**Controls:**
1. **Primary-Source Provenance Only:** Offline consolidation must read from raw, immutable conversation/event logs—never re-consolidate synthetic summaries into higher-authority rules without tracing back to primary user or tool-verified evidence.
2. **Observation vs. Belief Separation:** Following Hindsight (`arXiv:2512.12818`), tag every consolidated entry with its epistemic source (`user_directive`, `tool_verified_fact`, `agent_inference`) and require explicit attribution (`source_event_id`, `date`, `speaker`). Agent inferences must never silently upgrade into standing rules.
3. **Trust-Boundary Filtering:** Messages from unverified external participants (e.g., public group members or untrusted web content) must be quarantined from behavioral-rule extraction; only verified owner directives can propose standing policy changes.

### 4.2 Over-Generalization of One-Off Incidents

LLMs are strongly biased toward turning vivid, isolated debugging incidents into sweeping permanent laws. If an operator once says, *"Skip running the full test suite on this hotfix because CI is down,"* an eager consolidator may promote *"Never run the full test suite before merging"* into a standing directive.

**Controls:**
- **Recurrence or Explicit-Directive Threshold:** Require either an explicit standing-rule phrasing from the verified owner ("always", "from now on", "add a rule") *or* multi-incident recurrence across independent sessions before proposing a behavioral rule.
- **Scope Pinning:** Bind every extracted decision or preference to its narrowest valid scope (project, repository, channel, or date window) rather than global agent behavior.

### 4.3 Stale-Rule Accumulation and Context-Budget Bloat

Even accurate rules decay. Deprecated endpoints, retired workflows, and superseded team norms accumulate in always-loaded memory, silently consuming the model's attention budget and triggering the distractor penalties documented in Chroma's *Context Rot* report.

**Controls:**
- **Hard Byte/Token Budgets on Always-Loaded Files:** Enforce strict, automated size ceilings on startup memory files (e.g., a hard byte cap on `identity.md` and `references.md`). If a consolidation pass would exceed the budget, it must never silently expand the startup prompt—nor silently demote or prune core memory on its own. Any budget-driven demotion, compression, or archival of always-loaded core memory must be routed through the same Tier 3/4 human approval gate as other core-memory edits.
- **Periodic Staleness Sweeps:** Track `last_referenced` or `last_verified` timestamps on durable topic pages and standing rules; flag unreferenced or contradicted rules for human archival during periodic reviews.

---

## 5. Human-Gated Promotion, Verification, and Atomic Persistence

The single most effective architectural defense against memory drift is **tiered write authority**: distinguishing low-risk factual bookkeeping that the consolidator can commit autonomously from high-leverage behavioral changes that require explicit human sign-off.

### 5.1 Tiered Write Authority Matrix

- **Tier 1 — Episodic Daily Logs (`sessions/YYYY-MM-DD.md`):** *Write authority:* **Auto-commit** (offline job). *Provenance:* contiguous source event ID range + date. *Post-write action:* verify persistence; advance HWM cursor only once all Tier 1/2 writes and queued Tier 3/4 proposals for the contiguous prefix are durable.
- **Tier 2 — Scoped Factual Knowledge (project status, decision logs, machine specs, user preferences):** *Write authority:* **Auto-commit** (within byte budget, append/supersede). *Provenance:* primary-source citation (`date`, `channel`, `event_id`). *Post-write action:* atomic topic write + `INDEX.md` update + read-back verification before cursor commit.
- **Tier 3 — Standing Rules & Core Identity (global behavioral rules, `identity.md`, security boundaries, trust IDs, budget-driven core-memory edits):** *Write authority:* **Human-Gated Promotion** (propose and enqueue only). *Provenance:* verbatim primary-source quote + rationale + scope + base-file hash. *Post-write action:* verify base version -> backup -> atomic rename + dir sync -> read-back -> **session rotation**.
- **Tier 4 — Destructive Operations (deleting active project pages, purging archives, altering owner identity):** *Write authority:* **Human-Gated** (explicit confirmation bound to exact target and base version). *Provenance:* impact summary + exact diff preview + base-file hash. *Post-write action:* backup snapshot before mutation -> atomic execution / verified removal.

### 5.2 Evidence-Backed Candidate Review and Rejection Ledgers

When the offline consolidator identifies a Tier 3 or Tier 4 candidate (e.g., a potential new standing rule, a budget-driven core-memory trim, or a deletion), it should persist a compact, reviewable proposal in the durable promotion queue before advancing the HWM cursor. Each proposal contains:
1. **The exact proposed diff and base version** (target file, exact wording, byte-budget delta, and the target file's `base_sha256` at proposal time).
2. **Primary-source evidence** (verbatim quote, speaker, timestamp, and conversation scope).
3. **Duplicate and obsolescence check** (confirming whether an existing rule already covers, partially overlaps, or conflicts with the proposal).

Human approval must be **bound to that exact diff and `base_sha256`**. Before applying an approved proposal, the writer re-checks the current target file's hash under an exclusive lock; if the file changed since the proposal was drafted, the stale proposal is rejected and must be re-drafted and **re-reviewed** against the current file rather than force-applied.

Crucially, human-gated systems must maintain a **Rejection Ledger with TTL**. Without one, an offline consolidator scanning recent history or recurring patterns will repeatedly re-propose a rule the owner already declined—creating alert fatigue that pressures operators into rubber-stamping approvals. Recording a normalized signature of rejected candidates with a cooldown TTL (e.g., 30–90 days, bypassed only if the owner explicitly requests the rule later) keeps the review queue high-signal and respectful of human attention.

### 5.3 Atomic Persistence, Read-Back Verification, and Session Rotation

Memory files are shared across live sessions and background workers. Sloppy file writes (`fs.writeFile` in place) risk half-written files on crash, corrupted markdown frontmatter, or silent drift between disk state and active prompt caches. Production consolidation pipelines enforce five persistence invariants:

1. **Pre-Write Validation:** Check non-empty content, byte-budget ceilings, and required structural markers (YAML frontmatter, required headings) *before* touching disk—never validate only after overwriting the target file.
2. **Serialized Base-Version Check and Backup:** Acquire an exclusive per-target writer lock covering the entire read-check-backup-publish-verify sequence. Inside the lock, verify the current file's SHA-256 matches `expectedBaseSha256` (rejecting stale writes), then snapshot a backup (git commit, timestamped `.bak` outside the active memory tree, or versioned SQLite row) before mutating the file.
3. **Exclusive Temp Write, File `fsync`, Atomic `rename()`, and Directory `fsync`:** Create a unique sibling temporary file in the same directory using exclusive creation (`O_CREAT | O_EXCL`, Node's `"wx"` flag) with random bytes so concurrent same-millisecond calls cannot collide or truncate each other, unlink the temp file on failure, call `fsync()` on the file descriptor, atomically `rename()` it over the target path, and then `fsync()` the **parent directory**—as Linux's [`fsync(2)`](https://man7.org/linux/man-pages/man2/fsync.2.html) specifies, syncing the file descriptor alone does not guarantee the directory entry has reached disk.
4. **Exact-Byte Read-Back Verification:** While still holding the writer lock, re-read the target file as raw bytes and verify `persistedBuf.equals(expectedBuf)`—not merely byte length or a marker substring, which would miss a same-length overwrite carrying the same heading.
5. **Multi-File Ordering and Controlled Session Rotation:** POSIX `rename()` is atomic for a single file, not across a topic page, `INDEX.md`, and the cursor database simultaneously. To handle interrupted multi-file updates without claiming cross-file atomicity, write the topic page atomically first, then update `INDEX.md` (which remains deterministically rebuildable from topic frontmatter during crash recovery), and advance the HWM cursor *last*. Finally, because live multi-session agents cache their startup system prompt (including `identity.md` and standing directives) at session initialization—often backed by provider prompt-cache prefixes—mutating Tier 3 files on disk does *not* retroactively update running sessions. After an approved Tier 3 update succeeds, trigger a **graceful session rotation** (flush handoff -> start fresh session loading the updated core memory) so the new directive takes effect cleanly and deterministically.

```typescript
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// Single-file atomic memory commit with pre-write validation, writer serialization,
// base-version check, exclusive temp file, parent-dir fsync, and exact-byte read-back.
export async function commitMemoryFile(
  targetPath: string,
  nextContent: string,
  maxBytes: number,
  expectedMarker: string,
  expectedBaseSha256: string | null,
): Promise<void> {
  // 1. Validate content and budget BEFORE touching disk
  const expectedBuf = Buffer.from(nextContent, "utf8");
  if (expectedBuf.length === 0 || expectedBuf.length > maxBytes) {
    throw new Error(`Invalid size for ${targetPath}: ${expectedBuf.length} (max ${maxBytes})`);
  }
  if (!nextContent.includes(expectedMarker)) {
    throw new Error(`Missing required marker before write for ${targetPath}`);
  }

  const dir = path.dirname(targetPath);
  const lockPath = `${targetPath}.lock`;

  // 2. Serialize writers across base-version check, backup, publish, and verify
  await withExclusiveLock(lockPath, async () => {
    const currentBuf = await fs.readFile(targetPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    const currentSha = currentBuf
      ? crypto.createHash("sha256").update(currentBuf).digest("hex")
      : null;
    if (currentSha !== expectedBaseSha256) {
      throw new Error(`Stale base version for ${targetPath}: expected ${expectedBaseSha256}, got ${currentSha}`);
    }

    // 3. Snapshot backup before edit (outside always-loaded memory directory)
    if (currentBuf !== null) {
      await snapshotBackup(targetPath);
    }

    // 4. Exclusive unique sibling temp file + fsync + atomic rename + cleanup on failure
    const nonce = crypto.randomBytes(8).toString("hex");
    const tmpPath = `${targetPath}.${process.pid}.${nonce}.tmp`;
    let renamed = false;
    try {
      const fh = await fs.open(tmpPath, "wx", 0o600);
      try {
        await fh.writeFile(expectedBuf);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.rename(tmpPath, targetPath);
      renamed = true;
    } finally {
      if (!renamed) {
        await fs.unlink(tmpPath).catch(() => {});
      }
    }

    // 5. Sync parent directory on Linux so the renamed directory entry is durable
    const dirHandle = await fs.open(dir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }

    // 6. Exact-byte read-back verification before caller advances HWM cursor
    const persistedBuf = await fs.readFile(targetPath);
    if (!persistedBuf.equals(expectedBuf)) {
      throw new Error(`Exact-byte read-back mismatch for ${targetPath}`);
    }
  });
}
```

### 5.4 Consolidation Observability

Because dreaming runs out-of-band, silent failures (stalled cursors, runaway rejection loops, or creeping budget exhaustion) can go unnoticed for days unless instrumented:

- **`memory_cursor_lag_events`:** *Measures:* unprocessed events since the last HWM commit. *Alert / action:* spikes indicate failed runs, schema errors, or upstream LLM outages.
- **`memory_batch_tokens_total`:** *Measures:* input/output tokens spent per dreaming cycle. *Alert / action:* detects noisy log sources bypassing code-first filtering.
- **`memory_startup_budget_ratio`:** *Measures:* current bytes divided by hard ceiling on always-loaded files. *Alert / action:* warn at `> 85%` to queue a human-reviewed demotion or archival proposal before hitting the hard ceiling.
- **`memory_promotion_decision_total`:** *Measures:* count by `outcome` (`approved`, `rejected`, `superseded_ttl`). *Alert / action:* high rejection rate signals over-eager rule extraction prompts.

---

## 6. Blueprint for Persistent Multi-Session Agent Runtimes

For persistent multi-session runtimes such as `zylos-core` and similar autonomous agent platforms, implementing reliable sleep-time consolidation does not require a heavyweight distributed graph cluster on day one. A disciplined five-part blueprint captures the vast majority of the benefit with minimal operational complexity:

1. **Keep the Hot Path Lean:** Limit live sessions to scoped working-memory handoffs and append-only event logging. Never ask user-facing turns to perform cross-session memory reorganization.
2. **Run Consolidation Out-of-Band on a Cursor:** Execute memory dreaming in an independent supervisor-managed process (on a daily schedule or idle trigger) reading strictly from immutable event logs via a commit-last high-water-mark cursor.
3. **Enforce Code-First Filtering and Hard Budgets:** Use deterministic scripts to filter noise, cap batch sizes, and check byte/token budgets on always-loaded files before invoking an LLM synthesizer.
4. **Gate High-Leverage Writes Behind Human Review:** Auto-commit dated episodic logs and cited factual topic updates; route standing behavioral rules, identity edits, and deletions to an evidence-backed approval queue protected by a TTL rejection ledger.
5. **Make Every Write Atomic and Observable:** Use pre-write validation, serialized base-version checks, backup-before-edit, exclusive temp-file `fsync` + atomic `rename()` + parent-directory `fsync`, exact-byte read-back checks, and explicit session rotation after approved identity updates—logging cursor progression, batch token counts, auto-commits, and promotion outcomes for auditability.

By treating offline memory consolidation as a checkpointed, provenance-tracked, human-gated control plane rather than an autonomous self-rewriting loop, long-running agents gain the compounding recall benefits of sleep-time compute without sacrificing factual accuracy, security boundaries, or operational predictability.

---

## References

1. Kevin Lin, Charlie Snell, Yu Wang, Charles Packer, Sarah Wooders, Ion Stoica, and Joseph E. Gonzalez — [Sleep-time Compute: Beyond Inference Scaling at Test-time (`arXiv:2504.13171`)](https://arxiv.org/abs/2504.13171)
2. Letta — [Sleep-Time Compute Reference Implementation (`letta-ai/sleep-time-compute`)](https://github.com/letta-ai/sleep-time-compute)
3. Letta Documentation — [Memory & dreaming (Letta Code Documentation)](https://docs.letta.com/configuration/memory)
4. LangChain — [LangMem SDK Documentation](https://langchain-ai.github.io/langmem/)
5. LangChain — [LangMem Conceptual Guide (Hot Path vs. Background Memory Formation)](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)
6. Preston Rasmussen, Pavlo Paliychuk, Travis Beauvais, Jack Ryan, and Daniel Chalef — [Zep: A Temporal Knowledge Graph Architecture for Agent Memory (`arXiv:2501.13956`)](https://arxiv.org/abs/2501.13956)
7. Prateek Chhikara, Dev Khant, Saket Aryan, Taranjeet Singh, and Deshraj Yadav — [Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory (`arXiv:2504.19413`)](https://arxiv.org/abs/2504.19413)
8. Joon Sung Park, Joseph C. O'Brien, Carrie J. Cai, Meredith Ringel Morris, Percy Liang, and Michael S. Bernstein — [Generative Agents: Interactive Simulacra of Human Behavior (`arXiv:2304.03442`)](https://arxiv.org/abs/2304.03442)
9. Bernal Jiménez Gutiérrez, Yiheng Shu, Weijian Qi, Sizhe Zhou, and Yu Su — [From RAG to Memory: Non-Parametric Continual Learning for Large Language Models (HippoRAG 2, `arXiv:2502.14802`)](https://arxiv.org/abs/2502.14802)
10. Wujiang Xu, Zujie Liang, Kai Mei, Hang Gao, Juntao Tan, and Yongfeng Zhang — [A-MEM: Agentic Memory for LLM Agents (`arXiv:2502.12110`)](https://arxiv.org/abs/2502.12110)
11. Chris Latimer, Nicoló Boschi, Andrew Neeser, Chris Bartholomew, Gaurav Srivastava, Xuan Wang, and Naren Ramakrishnan — [Hindsight is 20/20: Building Agent Memory that Retains, Recalls, and Reflects (`arXiv:2512.12818`)](https://arxiv.org/abs/2512.12818)
12. Kelly Hong, Anton Troynikov, and Jeff Huber (Chroma) — [Context Rot: How Increasing Input Tokens Impacts LLM Performance](https://research.trychroma.com/context-rot)
13. Anthropic Engineering — [Effective Context Engineering for AI Agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
14. Ilia Shumailov, Zakhar Shumaylov, Yiren Zhao, Nicolas Papernot, Ross Anderson, and Yarin Gal — [AI models collapse when trained on recursively generated data (*Nature*, 2024)](https://www.nature.com/articles/s41586-024-07566-y)
15. Shen Dong, Shaochen Xu, Pengfei He, Yige Li, Jiliang Tang, Tianming Liu, Hui Liu, and Zhen Xiang — [Memory Injection Attacks on LLM Agents via Query-Only Interaction (MINJA, `arXiv:2503.03704`)](https://arxiv.org/abs/2503.03704)
16. Linux manual page — [`fsync(2)`](https://man7.org/linux/man-pages/man2/fsync.2.html)
