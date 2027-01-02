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
- **Offline consolidation decouples capture from synthesis.** Letta's *Sleep-time Compute* (Lin et al., 2025) showed that pre-processing context during idle periods reduces test-time compute by **~5×** for equivalent accuracy and improves peak accuracy by **13%–18%** on stateful reasoning benchmarks. Production systems (LangMem, Zep/Graphiti, Mem0) pair fast append-only logging with asynchronous consolidation workers.
- **Checkpointed, code-first pipelines make consolidation deterministic and crash-safe.** Production dreaming jobs scan immutable conversation/event logs using high-water-mark cursors, use deterministic code to filter and batch candidate deltas before invoking an LLM, and model state transitions with bi-temporal validity (superseding old facts rather than deleting history).
- **Unconstrained self-consolidation induces model drift and hallucination loops.** Re-ingesting agent-generated summaries as ground truth mirrors recursive model collapse (Shumailov et al., 2024) and opens the door to query-only memory injection attacks such as MINJA (Dong et al., 2025). Defenses require strict provenance links to primary transcripts, separation of observed facts from inferred beliefs, and hard byte/token budgets on always-loaded memory.
- **Write authority must be tiered behind human promotion gates.** An offline consolidator can safely auto-commit dated session logs and factual project updates, but standing behavioral rules, persona/identity edits, and destructive deletions must pass through an evidence-backed human approval gate backed by a TTL rejection ledger, atomic persistence, and controlled session rotation.

---

## 1. Why Hot-Path Memory Fails at Scale

In early agent frameworks, long-term memory was implemented synchronously in the **hot path**: the primary conversational agent was handed `save_memory` or `update_memory` tools and instructed to persist important facts whenever they arose. While simple to prototype, hot-path memory breaks down rapidly in persistent, multi-session runtimes:

1. **Latency and Token Tax on Live Turns:** Every inline memory decision forces an extra tool-calling round trip, inflating time-to-first-token (TTFT) and polluting the active context with memory-management instructions and tool schemas. As LangMem's architectural guide notes, conscious hot-path formation forces the agent to split its attention budget between solving the user's task and curating its own database.
2. **Partial and Unsettled Context:** Real engineering and operational conversations evolve over dozens of turns. A user proposes approach A in turn 3, discovers a constraint in turn 11, and settles on approach B in turn 18. A hot-path agent that eagerly writes approach A at turn 3 pollutes long-term memory with an aborted intermediate state that later retrieval may surface alongside approach B.
3. **Duplicate and Contradictory Writes:** Without a global view of existing records, isolated turns repeatedly extract paraphrased copies of the same fact ("prefers UTC timestamps", "use UTC for logs", "always format dates in UTC"). Over weeks, flat vector stores accumulate dozens of near-duplicate fragments whose cosine similarity scores drown out authoritative current state.
4. **Multi-Session Lock Contention and Lost Updates:** In a multi-session runtime—where a direct message, multiple group threads, and background subagents run concurrently—uncoordinated hot-path edits to shared markdown files or state tables cause classic read-modify-write races. One session overwrites another's update, or sessions stall waiting on file locks.
5. **Context-Budget Erosion:** When hot-path agents append directly to always-loaded system memory, startup prompts grow monotonically. Chroma's 2025 *Context Rot* study across 18 frontier models demonstrated that retrieval and reasoning accuracy degrade substantially as input length grows—especially when semantically related distractors accumulate—making unbounded hot-path accumulation actively harmful.

The architectural lesson is clear: **the hot path should only capture minimal, immediate working state (such as an active task handoff) and append raw events to an immutable log.** Deep synthesis, cross-session reconciliation, and memory restructuring belong offline.

---

## 2. The Sleep-Time Compute and Offline Consolidation Landscape

Recent literature and production SDKs converge on a two-speed memory model inspired by **Complementary Learning Systems (CLS)** theory—fast episodic capture during interaction, slow structured consolidation during idle windows:

- **Sleep-Time Compute (Lin et al., 2025, `arXiv:2504.13171`):** Formalizes shifting inference compute from test time ($q \mid c$) to offline idle periods that transform raw context $c \rightarrow c'$ before queries arrive. On stateful GSM-Symbolic and AIME benchmarks, sleep-time compute achieved **~5× lower test-time compute** at matched accuracy, **+13% to +18%** higher peak accuracy when scaling offline compute, and **2.5× lower per-query cost** when amortized across multi-query workloads. Letta operationalized this via **sleep-time agents** that run asynchronously using tools such as `memory_rethink` to reorganize memory blocks while the primary agent stays responsive.
- **LangMem Background Memory Manager (LangChain, 2025):** Explicitly separates *hot-path* memory tools (`create_manage_memory_tool`) from *background* ("subconscious") extraction (`create_memory_store_manager`). Background workers run after conversations conclude or go quiet, extracting semantic facts and updating structured profiles with zero user-facing latency overhead.
- **Zep & Graphiti (Rasmussen et al., 2025, `arXiv:2501.13956`):** Replaces flat vector dumps with a **bi-temporal knowledge graph** spanning three subgraphs—episodic (raw messages), semantic (extracted entities/facts), and community (clustered summaries). Every fact edge carries both *event time* and *ingestion time* validity windows; contradictions invalidate superseded edges rather than deleting them. On LongMemEval, Zep improved accuracy by up to **18.5%** while cutting response latency by **90%**.
- **Mem0 & $\text{Mem}_0^g$ (Chhikara et al., 2025, `arXiv:2504.19413`):** Combines an extraction phase with an asynchronous update/consolidation phase (`ADD`, `UPDATE`, `DELETE`, `NOOP`) over vector and graph stores. On the LOCOMO benchmark, Mem0 achieved **26% higher LLM-as-a-Judge accuracy** than baseline memory setups while reducing p95 latency by **91%** and token usage by **>90%** relative to full-context prompting.
- **Generative Agents Reflection (Park et al., 2023, `arXiv:2304.03442`):** Pioneered periodic *reflection* passes that synthesize raw episodic memory streams into higher-level abstractions whenever cumulative importance scores cross a threshold.
- **HippoRAG 2 (`arXiv:2502.14802`), A-MEM (`arXiv:2502.12110`), and Hindsight (`arXiv:2512.12818`):** Advance structural consolidation further—HippoRAG 2 pairs knowledge graphs with Personalized PageRank for non-parametric continual learning; A-MEM models Zettelkasten-style dynamic cross-linking that retroactively updates older notes; and Hindsight separates memory into four logical networks (*world facts*, *agent experiences*, *entity summaries*, and *evolving beliefs*) so inferred opinions never masquerade as raw observations.

### Comparison of Memory Consolidation Architectures

| System / Framework | Execution Timing | Primary Representation | Contradiction Handling | Key Strength |
| :--- | :--- | :--- | :--- | :--- |
| **Letta Sleep-Time Agents** | Async background / idle windows | Structured in-context memory blocks + archival store | `memory_rethink` block rewriting | Amortizes heavy reasoning offline; keeps primary turns fast |
| **LangMem (Background)** | Post-turn / quiet-window worker | Typed semantic profiles & collections | Schema-guided profile updates | Clean separation between hot-path tools and background extraction |
| **Zep / Graphiti** | Async ingestion + graph maintenance | Bi-temporal 3-tier graph (episodic, semantic, community) | Edge invalidation (`t_invalid`) preserving history | Strong temporal reasoning and full audit trail |
| **Mem0 / $\text{Mem}_0^g$** | Post-turn extract + consolidate | Vector store + optional entity-relation graph | Explicit `ADD / UPDATE / DELETE / NOOP` ops | Low-latency retrieval; >90% token reduction vs full context |
| **Hindsight** | Retain / Recall / Reflect lifecycle | 4 logical networks (facts, experiences, summaries, beliefs) | Traceable belief updates anchored to evidence | Prevents conflation of observed facts and inferred beliefs |
| **File-Backed Dreaming Pipeline** | Scheduled / idle independent process | Tiered Markdown + indexed topic pages + handoffs | Supersession annotations + human promotion gates | Transparent, git-auditable, zero external DB dependency |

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
                  ▼ (Tier 1 & Tier 2: Auto-Commit)    ▼ (Tier 3: Human-Gated)
  ┌───────────────────────────────┐   ┌─────────────────────────────────┐
  │  Atomic Write + Read-Back     │   │  Candidate Promotion Queue      │
  │  • Dated session logs         │   │  • Standing rules / directives  │
  │  • Scoped project/decision    │   │  • Identity / persona edits     │
  │    topic pages                │   │  • Destructive deletions        │
  │  • Advance HWM cursor on sync │   │  • Checked against TTL ledger   │
  └───────────────────────────────┘   └───────────────┬─────────────────┘
                                                      │ (Explicit Owner OK)
                                                      ▼
                                      ┌─────────────────────────────────┐
                                      │  Backup -> Atomic Rename ->     │
                                      │  Read-Back -> Session Rotation  │
                                      └─────────────────────────────────┘
```

### 3.1 Immutable Append-Only Logs and High-Water-Mark Checkpointing

The foundation of crash-safe consolidation is an **immutable, append-only source of truth** (such as a centralized message bridge log or WAL-mode SQLite event table) paired with a durable **high-water-mark (HWM) cursor**:

- **Monotonic Scan Windows:** Each consolidation run reads only records with `event_id > last_committed_cursor` (or `timestamp > watermark` with deterministic tie-breaking on `event_id`).
- **Commit-Last Watermark Advancement:** The cursor is updated *only after* all Stage 2 outputs for that batch are durably written to disk. If the dreaming process crashes mid-batch or hits an upstream LLM outage, the next run resumes from the exact previous watermark.
- **Idempotent Writes:** Because crash recovery may replay a batch, downstream writes must be idempotent—keyed by `(date, source_event_range)` for daily logs and content-hashed or deduplicated for topic updates—so re-processing a window never appends duplicate entries.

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
- **Hard Byte/Token Budgets on Always-Loaded Files:** Enforce strict, automated size ceilings on startup memory files (e.g., a hard byte cap on `identity.md` and `references.md`). If a consolidation pass would exceed the budget, it must either demote detail into an indexed topic page or archive stale entries—never silently expand the startup prompt.
- **Periodic Staleness Sweeps:** Track `last_referenced` or `last_verified` timestamps on durable topic pages and standing rules; flag unreferenced or contradicted rules for human archival during periodic reviews.

---

## 5. Human-Gated Promotion, Verification, and Atomic Persistence

The single most effective architectural defense against memory drift is **tiered write authority**: distinguishing low-risk factual bookkeeping that the consolidator can commit autonomously from high-leverage behavioral changes that require explicit human sign-off.

### 5.1 Tiered Write Authority Matrix

| Memory Tier | Examples | Write Authority | Provenance Requirement | Post-Write Action |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Episodic Daily Logs** | `sessions/YYYY-MM-DD.md` | **Auto-commit** (offline job) | Source event ID range + date | Advance HWM cursor |
| **Tier 2: Scoped Factual Knowledge** | Project status, decision logs, machine specs, user preferences | **Auto-commit** (within byte budget, append/supersede) | Primary-source citation (`date`, `channel`, `event_id`) | Update `INDEX.md`; read-back verify |
| **Tier 3: Standing Rules & Identity** | Global behavioral rules, `identity.md`, security boundaries, trust IDs | **Human-Gated Promotion** (propose only) | Verbatim primary-source quote + rationale + scope | Backup -> atomic write -> read-back -> **session rotation** |
| **Tier 4: Destructive Operations** | Deleting active project pages, purging archives, altering owner identity | **Human-Gated** (explicit confirmation) | Impact summary + diff preview | Backup snapshot before mutation |

### 5.2 Evidence-Backed Candidate Review and Rejection Ledgers

When the offline consolidator identifies a Tier 3 candidate (e.g., a potential new standing rule or an update to agent identity), it should emit a compact, reviewable proposal containing:
1. **The exact proposed diff** (target file, exact wording, byte-budget delta).
2. **Primary-source evidence** (verbatim quote, speaker, timestamp, and conversation scope).
3. **Duplicate and obsolescence check** (confirming whether an existing rule already covers, partially overlaps, or conflicts with the proposal).

Crucially, human-gated systems must maintain a **Rejection Ledger with TTL**. Without one, an offline consolidator scanning recent history or recurring patterns will repeatedly re-propose a rule the owner already declined—creating alert fatigue that pressures operators into rubber-stamping approvals. Recording a normalized signature of rejected candidates with a cooldown TTL (e.g., 30–90 days, bypassed only if the owner explicitly requests the rule later) keeps the review queue high-signal and respectful of human attention.

### 5.3 Atomic Persistence, Read-Back Verification, and Session Rotation

Memory files are shared across live sessions and background workers. Sloppy file writes (`fs.writeFile` in place) risk half-written files on crash, corrupted markdown frontmatter, or silent drift between disk state and active prompt caches. Production consolidation pipelines enforce four persistence invariants:

1. **Backup Before Edit:** Snapshot the previous version of any mutated durable or Tier 3 file (via git commit, timestamped `.bak` outside the active memory tree, or versioned SQLite row) before applying changes.
2. **Atomic Write-and-Rename:** Write the full new content to a sibling temporary file in the same directory (same filesystem), `fsync` the file descriptor, and atomically `rename()` it over the target path so concurrent readers never observe a truncated file.
3. **Read-Back Verification:** Immediately re-read the target file after rename to validate non-empty content, intact structural markers (YAML frontmatter, required headings, byte-budget compliance), and expected diff application before advancing the HWM cursor.
4. **Controlled Session Rotation After Identity Updates:** Live multi-session agents cache their startup system prompt (including `identity.md` and standing directives) at session initialization—often backed by provider prompt-cache prefixes. Mutating Tier 3 files on disk does *not* retroactively update running sessions, and mutating prompts mid-session invalidates prompt caches. After an approved Tier 3 update succeeds, the runtime should trigger a **graceful session rotation** (flush handoff -> start fresh session loading the updated core memory) so the new directive takes effect cleanly and deterministically.

```typescript
// Atomic memory write with backup, byte-budget check, and read-back verification
export async function commitMemoryFile(
  targetPath: string,
  nextContent: string,
  maxBytes: number,
  expectedMarker: string,
): Promise<void> {
  const bytes = Buffer.byteLength(nextContent, "utf8");
  if (bytes > maxBytes) {
    throw new Error(`Budget exceeded for ${targetPath}: ${bytes} > ${maxBytes} bytes`);
  }

  // 1. Snapshot backup before edit (outside always-loaded memory directory)
  await snapshotBackup(targetPath);

  // 2. Write sibling temp file + fsync + atomic rename
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const fh = await fs.open(tmpPath, "w", 0o600);
  try {
    await fh.writeFile(nextContent, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, targetPath);

  // 3. Read-back verification before advancing HWM cursor
  const persisted = await fs.readFile(targetPath, "utf8");
  if (Buffer.byteLength(persisted, "utf8") !== bytes || !persisted.includes(expectedMarker)) {
    throw new Error(`Read-back verification failed for ${targetPath}`);
  }
}
```

### 5.4 Consolidation Observability

Because dreaming runs out-of-band, silent failures (stalled cursors, runaway rejection loops, or creeping budget exhaustion) can go unnoticed for days unless instrumented:

| Metric / Signal | What It Measures | Alert / Action Trigger |
| :--- | :--- | :--- |
| `memory_cursor_lag_events` | Unprocessed events since last HWM commit | Spikes indicate failed runs, schema errors, or upstream LLM outages |
| `memory_batch_tokens_total` | Input/output tokens spent per dreaming cycle | Detects noisy log sources bypassing code-first filtering |
| `memory_startup_budget_ratio` | Current bytes / hard ceiling on always-loaded files | Warn at `> 85%` to schedule demotion or archival before hard failure |
| `memory_promotion_decision_total` | Count by `outcome` (`approved`, `rejected`, `superseded_ttl`) | High rejection rate signals over-eager rule extraction prompts |

---

## 6. Blueprint for Persistent Multi-Session Agent Runtimes

For persistent multi-session runtimes such as `zylos-core` and similar autonomous agent platforms, implementing reliable sleep-time consolidation does not require a heavyweight distributed graph cluster on day one. A disciplined five-part blueprint captures the vast majority of the benefit with minimal operational complexity:

1. **Keep the Hot Path Lean:** Limit live sessions to scoped working-memory handoffs and append-only event logging. Never ask user-facing turns to perform cross-session memory reorganization.
2. **Run Consolidation Out-of-Band on a Cursor:** Execute memory dreaming in an independent supervisor-managed process (on a daily schedule or idle trigger) reading strictly from immutable event logs via a commit-last high-water-mark cursor.
3. **Enforce Code-First Filtering and Hard Budgets:** Use deterministic scripts to filter noise, cap batch sizes, and check byte/token budgets on always-loaded files before invoking an LLM synthesizer.
4. **Gate High-Leverage Writes Behind Human Review:** Auto-commit dated episodic logs and cited factual topic updates; route standing behavioral rules, identity edits, and deletions to an evidence-backed approval queue protected by a TTL rejection ledger.
5. **Make Every Write Atomic and Observable:** Use backup-before-edit, temp-file `fsync` + atomic `rename()`, post-write read-back checks, and explicit session rotation after approved identity updates—logging cursor progression, batch token counts, auto-commits, and promotion outcomes for auditability.

By treating offline memory consolidation as a checkpointed, provenance-tracked, human-gated control plane rather than an autonomous self-rewriting loop, long-running agents gain the compounding recall benefits of sleep-time compute without sacrificing factual accuracy, security boundaries, or operational predictability.

---

## References

1. Kevin Lin, Charlie Snell, Yu Wang, Charles Packer, Sarah Wooders, Ion Stoica, and Joseph E. Gonzalez — [Sleep-time Compute: Beyond Inference Scaling at Test-time (`arXiv:2504.13171`)](https://arxiv.org/abs/2504.13171)
2. Letta — [Sleep-Time Compute Reference Implementation (`letta-ai/sleep-time-compute`)](https://github.com/letta-ai/sleep-time-compute)
3. Letta Documentation — [Sleep-Time Agents Architecture](https://docs.letta.com/guides/agents/architectures/sleeptime)
4. LangChain — [LangMem SDK Documentation](https://langchain-ai.github.io/langmem/)
5. LangChain — [LangMem Conceptual Guide (Hot Path vs. Background Memory Formation)](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)
6. Preston Rasmussen, Pavlo Paliychuk, Travis Beauvais, Jack Ryan, and Daniel Chalef — [Zep: A Temporal Knowledge Graph Architecture for Agent Memory (`arXiv:2501.13956`)](https://arxiv.org/abs/2501.13956)
7. Prateek Chhikara, Dhrumil Khant, Sidharth Aryan, Taranjeet Singh, and Deshraj Yadav — [Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory (`arXiv:2504.19413`)](https://arxiv.org/abs/2504.19413)
8. Joon Sung Park, Joseph C. O'Brien, Carrie J. Cai, Meredith Ringel Morris, Percy Liang, and Michael S. Bernstein — [Generative Agents: Interactive Simulacra of Human Behavior (`arXiv:2304.03442`)](https://arxiv.org/abs/2304.03442)
9. Bernal Jiménez Gutiérrez et al. — [From RAG to Memory: Non-Parametric Continual Learning for Large Language Models (HippoRAG 2, `arXiv:2502.14802`)](https://arxiv.org/abs/2502.14802)
10. Wujiang Xu et al. — [A-MEM: Agentic Memory for LLM Agents (`arXiv:2502.12110`)](https://arxiv.org/abs/2502.12110)
11. Chris Latimer et al. — [Hindsight is 20/20: Building Agent Memory that Retains, Recalls, and Reflects (`arXiv:2512.12818`)](https://arxiv.org/abs/2512.12818)
12. Kelly Hong, Anton Troynikov, and Jeff Huber (Chroma) — [Context Rot: How Increasing Input Tokens Impacts LLM Performance](https://research.trychroma.com/context-rot)
13. Anthropic Engineering — [Effective Context Engineering for AI Agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
14. Ilia Shumailov, Zakhar Shumaylov, Yiren Zhao, Nicolas Papernot, Ross Anderson, and Yarin Gal — [AI models collapse when trained on recursively generated data (*Nature*, 2024)](https://www.nature.com/articles/s41586-024-07566-y)
15. Pengfei Dong et al. — [Memory Injection Attacks on LLM Agents via Query-Only Interaction (MINJA, `arXiv:2503.03704`)](https://arxiv.org/abs/2503.03704)
