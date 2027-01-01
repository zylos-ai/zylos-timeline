---
date: "2027-01-01"
time: "09:00"
title: "Structured Agent UI Envelopes, Closed Component Catalogs, and Graceful Channel Degradation"
description: "An architectural guide to declarative structured UI envelopes in multi-channel AI agent runtimes—covering A2UI, AG-UI, MCP Apps, closed component catalogs with pre-send JSON Schema validation, dual-layer fallbackText, immutable interactive interrupt state machines, and out-of-band binary reference indirection."
tags: ["research", "ai-agents", "genui", "protocols", "architecture"]
---

## Executive Summary

Production AI agents rarely live inside a single web chat window. A single agent runtime routinely serves rich web dashboards, mobile apps, enterprise messaging platforms (Slack, Microsoft Teams, Lark/Feishu, Telegram), push notification banners, and terminal CLIs simultaneously. Letting an LLM emit raw HTML, inline JavaScript, or channel-specific JSON directly into this heterogeneous surface creates severe security, reliability, and context-window failures.

- **Raw model-generated HTML/JS collapses trust boundaries.** Because agents routinely ingest untrusted external text (emails, web pages, pull requests, support tickets), indirect prompt injection can coerce a model into emitting malicious scripts or exfiltration links. Even without adversarial input, unvalidated markup breaks across mobile viewports, dark/light themes, and messaging clients that strip HTML entirely.
- **The 2025–2026 protocol ecosystem has converged on two distinct rendering models.** Declarative component protocols (**A2UI v1.0**, **OpenAI ChatKit**, **Adaptive Cards**, **Slack Block Kit**) restrict the agent to a closed catalog of host-owned native components, while sandboxed micro-frontend protocols (**MCP Apps / SEP-1865**) isolate pre-declared HTML views inside CSP-locked iframes communicating via JSON-RPC over `postMessage`. Event transport protocols (**AG-UI 1.0**) standardize the streaming lifecycle connecting agents to frontends across both models.
- **Pre-send validation against a versioned, closed component catalog turns rendering bugs into deterministic self-repair.** Validating every outgoing UI envelope against JSON Schema Draft 2020-12 *before* database persistence or channel delivery—and returning RFC 6901 JSON Pointer diagnostics to the model on failure—eliminates broken client cards and allows the agent to fix malformed payloads before a human ever sees them.
- **Dual-layer `fallbackText` is mandatory for both channel degradation and LLM memory hygiene.** Every envelope *and* every individual component block requires an authoritative plain-text or Markdown representation. This single mechanism powers non-envelope chat channels, mobile push notifications, full-text search, and—critically—clean conversation history projection back into future LLM context windows without bloating prompts with stale UI JSON.
- **Interactive UI belongs in an append-only event log paired with a server-side interrupt state machine.** Choice cards, approval gates, and conditional forms should never mutate historical message rows in place. Keeping stored envelopes immutable while tracking open interrupts, server-side input validation, and resolution/superseding events prevents race conditions, replay bugs, and silent failures on late user clicks.

---

## 1. The Multi-Channel UI Problem

Plain Markdown works well for prose, code blocks, and simple tables, but it breaks down the moment an agent needs to present structured telemetry, collect multi-field parameters, request a high-stakes deployment approval, or display a side-by-side diff. Yet the naive alternative—asking the LLM to output HTML/CSS/JS or letting it construct raw vendor-specific payloads—fails across four axes in production multi-channel runtimes:

1. **Prompt-Injection to XSS Escalation:** An autonomous agent reading third-party content operates across a porous trust boundary. If the UI renderer evaluates model-generated HTML or JavaScript in the host origin, a single indirect prompt injection turns into credential theft, unauthorized API calls, or silent data exfiltration.
2. **Client Heterogeneity:** A web dashboard can render interactive charts, multi-column metric grids, and collapsible diffs; Slack Block Kit and Microsoft Teams Adaptive Cards support bounded interactive subsets; Telegram supports inline keyboards and MarkdownV2; push notifications and CLI terminals accept only plain text. Encoding layout assumptions for one client breaks every other client.
3. **Silent Persistence Corruption:** When an unvalidated UI payload is saved directly into the conversation store, a missing required field or hallucinated component type crashes the frontend renderer—not just on the current turn, but every time the user reloads that thread.
4. **Context-Window Pollution:** If raw UI envelope JSON (layout trees, styling tokens, button metadata, base64 thumbnails) is fed back verbatim into the LLM on subsequent turns, the model wastes thousands of tokens parsing presentation scaffolding and begins mimicking obsolete schema fields in future responses.

The architectural solution is a **channel-agnostic Structured UI Envelope**: a validated, declarative data contract produced by the agent runtime, stored immutably, rendered natively on rich clients, degraded gracefully on text-first channels, and projected cleanly into conversation history.

---

## 2. Protocol and Specification Landscape (2025–2026)

Between 2025 and 2026, the agentic UI ecosystem matured from ad-hoc JSON prompts into formal specifications. Understanding how these protocols divide responsibility—**transport**, **declarative component catalogs**, and **sandboxed micro-frontends**—prevents reinventing primitives or picking the wrong abstraction for a given trust boundary.

### 2.1 Declarative Native-Component Protocols

- **A2UI v1.0** ([Specification](https://a2ui.org/specification/v1.0-a2ui/), [GitHub](https://github.com/a2ui-project/a2ui)): Initiated by Google and developed as an open-source framework, A2UI expresses UI strictly as *data, not code*. An agent streams incremental JSON messages (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`) that bind data models to a client-owned **component catalog**. Because the host owns the catalog, the same stream renders natively in React, Angular, Lit, Flutter, SwiftUI, and Jetpack Compose with zero WebViews, zero executable agent code, and strict trust-boundary enforcement.
- **OpenAI ChatKit Declarative Widgets** ([Guide](https://developers.openai.com/api/docs/guides/chatkit), [Python SDK](https://openai.github.io/chatkit-python/)): ChatKit pairs a `.widget` template format (`version: "1.0"`) with a strict `jsonSchema` data contract. Backends hydrate pre-authored widget templates (`Card`, `ListView`, badges, inputs, buttons) with structured data and stream them to native web/React renderers, routing user clicks back to the server through an `onAction` callback rather than client-side script execution.
- **Microsoft Adaptive Cards** ([Schema Reference](https://learn.microsoft.com/en-us/adaptive-cards/authoring-cards/card-schema), [Portal](https://adaptivecards.microsoft.com/)): The long-standing enterprise benchmark for cross-host declarative cards across Teams, Outlook, and custom apps. Adaptive Cards pioneered two degradation patterns that remain essential today: a root-level `fallbackText` string for clients unable to parse the card version, and per-element `fallback` properties (`"drop"` or an alternate element object) paired with capability `requires` checks.
- **Slack Block Kit** ([Documentation](https://docs.slack.dev/block-kit/), [`chat.postMessage`](https://docs.slack.dev/reference/methods/chat.postMessage/)): A strict, closed catalog of layout blocks (`section`, `header`, `actions`, `input`, `context`, `divider`) with explicit nesting limits. Slack models fallback separation directly in the API contract: while `chat.postMessage` does not enforce `text` as required when `blocks` are provided, Slack's documentation strongly recommends supplying a top-level `text` field as the fallback for mobile/desktop push notifications, screen readers, and clients that cannot render blocks, alongside inline pipe fallbacks for dynamic tokens such as `<!date^timestamp^format|fallback_text>`.

### 2.2 Event Transport and Sandboxed Micro-Frontend Protocols

- **AG-UI 1.0 (Agent–User Interaction Protocol)** ([Specification](https://docs.ag-ui.com/spec/1.0), [GitHub](https://github.com/ag-ui-protocol/ag-ui)): Maintained by the AG-UI / CopilotKit community, AG-UI 1.0 defines a frozen JSON Schema for bidirectional agent-to-frontend event streaming, specifying standard HTTP + Server-Sent Events (SSE) and HTTP + Protobuf transports alongside a conformance contract for custom transport bindings. Rather than dictating a visual design system, it standardizes event families: run/step lifecycles (`RUN_STARTED`, `RUN_FINISHED`, `RUN_ERROR` with human-in-the-loop interrupt outcomes), text streaming (`TEXT_MESSAGE_*`), reasoning streams (`REASONING_*`), tool call streaming (`TOOL_CALL_*`), shared state synchronization, and subagent attribution. Declarative UI specs like A2UI can travel cleanly over AG-UI event streams.
- **MCP Apps (SEP-1865)** ([Overview](https://modelcontextprotocol.io/extensions/apps/overview), [2026-01-26 Spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx), [SDK Repo](https://github.com/modelcontextprotocol/ext-apps)): Co-developed by MCP-UI maintainers alongside Anthropic and OpenAI, MCP Apps extends the Model Context Protocol (`"io.modelcontextprotocol/ui"` capability) so MCP tools can link via `_meta.ui.resourceUri` to pre-declared `ui://` resources served as `text/html;profile=mcp-app`. Hosts render these mini-applications inside tightly **sandboxed iframes** (`connect-src none` by default, declarative CSP allowlists) with bidirectional JSON-RPC communication over `postMessage` and host-mediated user consent for tool invocations.

### 2.3 Protocol Comparison Matrix

| Protocol / Spec | Primary Layer | Rendering Boundary | Security Model | Native Fallback Contract | Best-Fit Use Case |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A2UI v1.0** | Declarative UI + Data Binding | Host-native (React, Flutter, SwiftUI, Compose) | Closed component catalog; zero executable code | Surface/data separation enables text projection | Cross-platform agent UIs requiring native fidelity |
| **AG-UI 1.0** | Agent-to-Client Event Stream | Transport-agnostic (pairs with any renderer) | Typed event schema + HITL interrupt lifecycle | Native `TEXT_MESSAGE_*` stream alongside tools | Connecting arbitrary agent backends to web/CLI frontends |
| **MCP Apps (SEP-1865)** | Tool-Attached Micro-Frontend | Sandboxed iframe (`text/html;profile=mcp-app`) | Default-deny CSP, iframe sandbox, pre-declared `ui://` auditing | Standard MCP text/JSON tool result alongside `_meta.ui` | Rich third-party interactive tools (canvases, complex charts) |
| **OpenAI ChatKit** | Declarative Widget Templates | Host-themed web/React primitives | Pre-authored `.widget` templates + `jsonSchema` | Text message stream + server-side `onAction` | Embedded product chat assistants with branded widgets |
| **Adaptive Cards** | Declarative Card JSON | Host-native enterprise renderers | Closed schema + version/capability negotiation | Root `fallbackText` + per-element `fallback` (`"drop"` or alt) | Enterprise messaging & cross-client notifications |
| **Slack Block Kit** | Declarative Messaging Blocks | Platform-owned Slack clients | Strict block catalog + signed interactive webhooks | Top-level `text` field + inline date/mention fallbacks | Team chat workflows, approvals, and alerts |

---

## 3. Core Architectural Patterns

Whether an agent runtime adopts A2UI directly or defines an internal channel-agnostic envelope that compiles down to Web, Slack, Teams, and Telegram adapters, five architectural patterns separate resilient systems from brittle prototypes.

### 3.1 Closed Component Catalogs and Pre-Send Schema Validation

An agent should never invent UI primitives at runtime. Instead, the runtime publishes a **closed, versioned component catalog**—for example, `markdown@1`, `metric@1`, `table@1`, `diff@1`, `choice@1`, `form@2`, `chart@1`, and `attachment@1`—where every component type is backed by a strict **JSON Schema Draft 2020-12** definition ([Core Spec](https://json-schema.org/draft/2020-12/json-schema-core)) with `additionalProperties: false`.

Crucially, **schema validation must execute as a synchronous gate *before* persistence or channel dispatch**:

```text
  LLM Tool Call / Structured Output (draft envelope)
                        │
                        ▼
        ┌───────────────────────────────┐
        │   Pre-Send Envelope Validator │
        │  - JSON Schema Draft 2020-12  │
        │  - Catalog version allowlist  │
        │  - Layout ID / ref integrity  │
        │  - Attachment lease check     │
        │  - Size & nesting budgets     │
        └───────────────┬───────────────┘
                        │
          ┌─────────────┴─────────────┐
          │ INVALID                   │ VALID
          ▼                           ▼
  Return RFC 6901 JSON Pointer   Persist immutable envelope
  errors to model as tool error  + Register open interrupts
  (bounded self-repair: 1-2x)    + Fan out to channel adapter
```

When validation fails, the runtime rejects the send and returns structured diagnostics keyed by **RFC 6901 JSON Pointer** ([RFC 6901](https://datatracker.ietf.org/doc/html/rfc6901))—for example:

```json
{
  "ok": false,
  "error": "ENVELOPE_VALIDATION_FAILED",
  "violations": [
    {
      "path": "/blocks/1/props/options/0/id",
      "code": "PATTERN_MISMATCH",
      "message": "Option id must match ^[a-z0-9_-]{1,64}$"
    },
    {
      "path": "/blocks/1/fallbackText",
      "code": "REQUIRED_MISSING",
      "message": "Every block must provide a non-empty fallbackText"
    }
  ]
}
```

Because JSON Pointer paths pinpoint the exact offending field, modern frontier models repair schema errors deterministically on the next tool call (typically capping retries at 2 before degrading to plain text). No broken card ever reaches the database or the user's screen.

Versioning at the component level (`form@2` alongside `form@1`) also enables safe forward evolution: older clients that only know `form@1` do not crash on `form@2` because every block carries its own fallback representation.

### 3.2 Layout Separation: `view` Trees vs. Data `blocks`

A common mistake in early declarative UI schemas is nesting layout containers (`row`, `column`, `grid`, `tabs`) directly around raw data payloads inside a single recursive tree. That coupling causes two immediate problems:

1. **Responsive fragility:** A 3-column horizontal metric row looks sharp on a 1440px desktop dashboard, overflows awkwardly on a 375px mobile screen, and has no valid representation in Telegram or a CLI.
2. **Duplicated parsing logic:** Search indexers, fallback generators, and interrupt validators must recursively walk arbitrary layout wrappers just to find the interactive `choice@1` or `metric@1` blocks.

Following the same separation principle used in A2UI (`updateComponents` vs. `updateDataModel`), a cleaner envelope splits **content blocks** (a flat, keyed list of typed semantic payloads) from an optional **layout view** (a lightweight tree referencing block IDs):

- **`blocks` (authoritative content):** Flat array of `{ id, type, props, fallbackText }`. Every channel adapter, validator, interrupt registrar, and fallback renderer operates directly on `blocks` in linear order without needing to understand layout containers.
- **`view` (optional presentation hint):** References block IDs inside semantic layout nodes (`stack`, `columns`, `section` with optional `collapsible: true`). Rich web/mobile renderers honor `view` (collapsing `columns` into a vertical stack below a mobile breakpoint), while constrained channels ignore `view` completely and render `blocks` top-to-bottom.

The validator enforces referential integrity: every `blockId` referenced in `view` must exist in `blocks`, no block ID may be referenced twice, and layout nesting depth is capped (e.g., max depth `3`) to prevent pathological trees.

### 3.3 Graceful Degradation and Dual-Layer `fallbackText`

Degradation is not a single binary switch ("supports UI" vs. "text only"); it is a **capability ladder** across channels and consumers:

| Consumer / Channel | Supported Capability Tier | Rendering Strategy |
| :--- | :--- | :--- |
| **Web / Mobile Dashboard** | Full native catalog + `view` layout | Render known `blocks` via `view`; for any unknown future component version (e.g. `chart@3`), render that block's `fallbackText` inline while keeping the rest of the envelope native |
| **Slack / Teams / Lark** | Platform card subset (Block Kit / Adaptive Cards / Card 2.0) | Compile supported blocks (`markdown`, `metric`, `choice`, simple `form`) into native platform cards; degrade unsupported blocks (`diff`, `chart`) to their block `fallbackText` |
| **Telegram / WhatsApp / SMS** | Text + lightweight actions | Render envelope `fallbackText` (or concatenated block `fallbackText`); attach native inline keyboard buttons if a `choice@1` block is present |
| **Push Notifications / Thread Previews** | Single-line plain text (<= 160 chars) | Use envelope-level `summary` or truncated envelope `fallbackText` |
| **LLM Context History Projection** | Token-efficient semantic transcript | Project envelope `fallbackText` + compact interaction outcome line (e.g., `[User selected: "canary-10%"]`), **never** the raw UI JSON |

This is why **dual-layer `fallbackText`**—required at both the **envelope root** and on **every individual block**—is so effective:

- **Envelope-level `fallbackText`** gives the agent a chance to write a cohesive, human-readable summary of the entire message (avoiding choppy concatenation when the whole message goes to plain text, push notifications, or LLM history).
- **Block-level `fallbackText`** enables **partial degradation**: if a client supports `markdown@1` and `choice@1` but does not yet implement `diff@2`, it renders the markdown and interactive buttons natively and seamlessly substitutes `diff@2.fallbackText` only for that single block.

For **LLM history projection**, projecting `fallbackText` plus structured user response summaries prevents "schema echo" and cuts prompt token overhead by 60–85% compared to replaying full UI JSON blocks across multi-turn sessions.

### 3.4 Immutable Stored Envelopes and Interactive Interrupt State Machines

Interactive components—approval gates, single/multi-select `choice@1` cards, and `form@2` inputs—introduce state transitions over time. A frequent anti-pattern is updating the stored assistant message JSON in place when the user clicks a button (e.g., flipping `"selected": true` inside the original message row). Mutating historical messages breaks auditability, causes cache invalidation bugs across connected clients, and races badly when a user clicks a button twice or clicks an outdated card after the conversation has moved on.

A production-grade runtime treats **stored UI envelopes as strictly immutable** and models interactivity as a **server-side interrupt state machine**:

```text
  Agent sends envelope with interactive block (interrupt_id = "int_9f3a")
                        │
                        ▼
                 ┌─────────────┐
                 │    OPEN     │ ◄── Registered in interrupts table with:
                 └──────┬──────┘     allowed option IDs / form JSON Schema,
                        │            message_id, expires_at, actor_scope
        ┌───────────────┼───────────────┬────────────────┐
        │ valid submit  │ newer turn /  │ TTL reached    │ agent cancels
        │ (server-side  │ user typed    │                │
        │  validated)   │ free-text     │                │
        ▼               ▼               ▼                ▼
  ┌───────────┐  ┌────────────┐  ┌───────────┐    ┌───────────┐
  │ RESOLVED  │  │ SUPERSEDED │  │  EXPIRED  │    │ CANCELLED │
  └───────────┘  └────────────┘  └───────────┘    └───────────┘
```

Four invariants make this state machine safe under real-world concurrency:

1. **Server-Side Validation Against the Registered Contract:** Never trust client-submitted option labels or form payloads blindly. When a user submits `{ interruptId, values }`, the server looks up the registered interrupt record and validates the submitted option IDs, cardinality (`minSelect`/`maxSelect`), or form field schema server-side—just as it validated the outbound envelope.
2. **Atomic Compare-and-Swap Resolution:** Transitioning `OPEN -> RESOLVED` must execute atomically (e.g., `UPDATE interrupts SET status = 'RESOLVED', ... WHERE id = ? AND status = 'OPEN'`). Duplicate double-clicks receive an idempotent acknowledgment instead of triggering two agent turns.
3. **Separate Resolution Events (No Row Mutation):** Store the user's answer as a new append-only event/message referencing `interruptId`. Clients compute the rendered state of the original immutable card by folding the interrupt's current status (`OPEN`, `RESOLVED` with chosen value, `SUPERSEDED`, or `EXPIRED`) over the static envelope—disabling buttons and displaying a receipt badge without ever altering the original message payload.
4. **Explicit Handling of Late or Out-of-Order Answers:** Users routinely ignore an old choice card, type a free-text reply instead (which transitions the open interrupt to `SUPERSEDED`), and then accidentally click the old button ten minutes later. Instead of silently dropping the click or crashing the UI, the server returns a deterministic, user-visible status (`409 INTERRUPT_SUPERSEDED` or `410 INTERRUPT_EXPIRED`) so the client updates the stale card's badge cleanly without injecting a phantom action into the active agent turn.

### 3.5 Attachment and Binary Reference Indirection

Models should never embed base64-encoded images, PDFs, audio clips, or raw local filesystem paths inside UI envelopes:

- **Base64 blobs** bloat JSON validation, database rows, SSE frames, and accidental prompt replays.
- **Local filesystem paths** (`/var/data/...` or `file://...`) leak host internals and create arbitrary file-read vulnerabilities if a channel adapter naively reads whatever path the model writes into an `attachment@1` block.

Instead, use **out-of-band attachment registration with opaque reference IDs and expiry leases**:

1. Before constructing the UI envelope, a tool or runtime helper registers the binary artifact with an attachment service (validating MIME type, byte size, and workspace scope) and receives an opaque handle such as `att_01J9X7K2M4` with a bounded lease TTL.
2. The model references only `{ "attachmentId": "att_01J9X7K2M4", "alt": "P95 latency chart (last 24h)" }` inside an `image@1` or `file@1` block.
3. The pre-send validator verifies that every `attachmentId` exists, belongs to the current session/tenant, and has an active lease.
4. Each channel adapter resolves the opaque ID at delivery time using its own mechanism: signed short-lived HTTPS URLs for web/mobile dashboards, multipart upload for Slack/Telegram, or a plain-text download notice in CLI/fallback text.

---

## 4. Architectural Trade-Offs: Catalogs vs. Sandboxed Iframes vs. Markdown

Production agent platforms rarely need only one rendering mechanism, but choosing the default carefully determines maintenance cost and security posture.

| Dimension | Pure Markdown | Declarative Component Catalog (A2UI / ChatKit / Envelope) | Sandboxed Iframe Micro-Frontends (MCP Apps / SEP-1865) |
| :--- | :--- | :--- | :--- |
| **Security / Trust Boundary** | High (with strict HTML sanitization & link allowlists) | **Highest** (closed schema, zero executable code, host-owned renderers) | High *when properly configured* (opaque-origin iframe, strict CSP, audited `ui://` bundles) |
| **Cross-Channel Portability** | Universal | **High** (compiles cleanly to web, mobile, Slack/Teams cards, and `fallbackText`) | **Low** (requires a browser/WebView; cannot run inside Slack, Telegram, or CLI) |
| **Visual Expressiveness** | Low (prose, lists, code, static tables) | Medium-High (covers 90% of operational UI: metrics, diffs, charts, choices, forms) | **Unlimited** (full interactive canvases, maps, custom editors, live data apps) |
| **Design-System Consistency** | Inherited from host typography | **Native** (automatically matches host theme, dark mode, spacing, accessibility) | Medium (requires CSS token injection / host theming bridge) |
| **Latency & Streaming** | Lowest (token-by-token) | Low (progressive JSON / surface streaming) | Higher (iframe bootstrap + bundle load + `postMessage` handshake) |
| **Maintenance Burden** | Minimal | Owned centrally by host frontend team (catalog versioning) | Distributed to third-party tool/MCP server authors |

### A Practical Hybrid Rule

For most multi-channel agent runtimes, the cleanest split is:

- **Default to Markdown** for conversational prose, explanations, and code snippets.
- **Use a Closed Declarative UI Envelope** for all first-party structured displays and human-in-the-loop controls (approvals, choice cards, parameter forms, KPI summaries, diffs, standard charts) because they must work across web, mobile, and chat platforms with zero XSS surface.
- **Reserve Sandboxed Iframes (MCP Apps)** strictly for third-party MCP tools that genuinely require custom interactive canvases (whiteboards, interactive SQL/notebook explorers, map selectors) on web/desktop hosts—while requiring every such tool to still return a standard text/structured MCP result so non-browser channels degrade cleanly.

---

## 5. Reference Envelope Example and Implementation Checklist

### 5.1 Compact Reference UI Envelope

Below is a minimal, channel-agnostic envelope combining closed versioned blocks, layout separation, dual-layer `fallbackText`, an interactive interrupt, and an opaque attachment reference:

```json
{
  "schemaVersion": "1.0",
  "summary": "Canary rollout ready for api-gateway v2.14.0 — approve traffic shift?",
  "fallbackText": "Canary rollout for api-gateway v2.14.0 is ready (error rate 0.04%, P95 118ms).\nReply with one of: [promote-25] Promote to 25%, [hold] Hold at 5%, [rollback] Rollback to v2.13.9.",
  "blocks": [
    {
      "id": "b_metrics",
      "type": "metric_group@1",
      "props": {
        "items": [
          { "label": "Error Rate", "value": "0.04%", "delta": "-0.01%", "status": "ok" },
          { "label": "P95 Latency", "value": "118 ms", "delta": "+4 ms", "status": "ok" }
        ]
      },
      "fallbackText": "Metrics: Error Rate 0.04% (-0.01%), P95 Latency 118 ms (+4 ms)."
    },
    {
      "id": "b_chart",
      "type": "image@1",
      "props": {
        "attachmentId": "att_01J9X7K2M4",
        "alt": "Canary vs baseline P95 latency over the last 30 minutes"
      },
      "fallbackText": "[Chart: Canary vs baseline P95 latency over the last 30 minutes]"
    },
    {
      "id": "b_approve",
      "type": "choice@1",
      "props": {
        "interruptId": "int_9f3a8c",
        "prompt": "Select next rollout action:",
        "selectionMode": "single",
        "options": [
          { "id": "promote-25", "label": "Promote to 25%", "style": "primary" },
          { "id": "hold", "label": "Hold at 5%", "style": "default" },
          { "id": "rollback", "label": "Rollback to v2.13.9", "style": "danger" }
        ]
      },
      "fallbackText": "Action required — reply with: promote-25, hold, or rollback."
    }
  ],
  "view": {
    "type": "stack",
    "children": [
      { "type": "block", "blockId": "b_metrics" },
      { "type": "block", "blockId": "b_chart" },
      { "type": "block", "blockId": "b_approve" }
    ]
  }
}
```

### 5.2 Production Implementation Checklist

1. **Enforce a Closed, Versioned Catalog:** Define strict JSON Schema Draft 2020-12 definitions (`additionalProperties: false`) for every `component@version`. Reject unknown types and excessive nesting depth before persistence.
2. **Return RFC 6901 JSON Pointer Errors to the Model:** Give the agent exact field-level diagnostics on schema failure and cap automatic self-repair retries (e.g., max 2 attempts) before falling back to plain text.
3. **Require Dual-Layer `fallbackText`:** Validate that both the envelope root and every block contain non-empty `fallbackText`. Never auto-strip fallback fields during serialization.
4. **Separate `blocks` from `view`:** Keep semantic data in a flat `blocks` list and layout composition in an optional `view` tree so constrained channels and mobile breakpoints degrade without layout hacks.
5. **Project `fallbackText` into LLM History:** Feed `fallbackText` plus concise interaction outcome lines—never raw UI JSON—back into the model's context window on subsequent turns.
6. **Keep Stored Envelopes Immutable:** Store interactive submissions as separate append-only resolution events and drive button/form states from a server-side interrupt table (`OPEN` -> `RESOLVED` / `SUPERSEDED` / `EXPIRED` / `CANCELLED`) with atomic CAS transitions.
7. **Validate Interactive Submissions Server-Side:** Re-check submitted option IDs, cardinality, actor permissions, and form schemas against the registered interrupt contract; return explicit status codes for stale/late clicks.
8. **Indirect All Binaries Through Leased Opaque IDs:** Register files/images out-of-band, verify session ownership and lease expiry during pre-send validation, and let each channel adapter materialize downloads safely.

---

## References

1. A2UI Project — [A2UI v1.0 Protocol Specification](https://a2ui.org/specification/v1.0-a2ui/)
2. A2UI Project — [Official Website & Architecture Overview](https://a2ui.org/)
3. A2UI Project — [GitHub Repository (`a2ui-project/a2ui`)](https://github.com/a2ui-project/a2ui)
4. AG-UI Protocol — [AG-UI 1.0 Specification](https://docs.ag-ui.com/spec/1.0)
5. AG-UI Protocol — [Documentation Introduction](https://docs.ag-ui.com/introduction)
6. AG-UI Protocol — [GitHub Repository (`ag-ui-protocol/ag-ui`)](https://github.com/ag-ui-protocol/ag-ui)
7. Model Context Protocol — [MCP Apps Overview](https://modelcontextprotocol.io/extensions/apps/overview)
8. Model Context Protocol — [MCP Apps Specification (`2026-01-26`, SEP-1865)](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)
9. Model Context Protocol — [`ext-apps` Official SDK Repository](https://github.com/modelcontextprotocol/ext-apps)
10. OpenAI — [ChatKit Developer Guide](https://developers.openai.com/api/docs/guides/chatkit)
11. OpenAI — [ChatKit Python SDK Documentation](https://openai.github.io/chatkit-python/)
12. Microsoft — [Adaptive Cards Schema Reference (`fallbackText` & `fallback`)](https://learn.microsoft.com/en-us/adaptive-cards/authoring-cards/card-schema)
13. Microsoft — [Adaptive Cards Portal](https://adaptivecards.microsoft.com/)
14. Slack — [Block Kit Documentation](https://docs.slack.dev/block-kit/)
15. Slack — [`chat.postMessage` API Reference (Top-Level `text` Fallback)](https://docs.slack.dev/reference/methods/chat.postMessage/)
16. IETF — [RFC 6901: JavaScript Object Notation (JSON) Pointer](https://datatracker.ietf.org/doc/html/rfc6901)
17. JSON Schema — [Draft 2020-12 Core Specification](https://json-schema.org/draft/2020-12/json-schema-core)
