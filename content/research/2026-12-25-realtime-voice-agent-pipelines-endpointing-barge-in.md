---
date: "2026-12-25"
time: "09:05"
title: "Streaming Voice Pipelines for Real-Time AI Agents: Endpointing, Barge-In, and Low-Latency Orchestration"
description: "Engineering patterns for low-latency streaming voice agents across transport selection, semantic endpointing, LLM-to-TTS orchestration, and barge-in cancellation state machines."
tags: ["research", "ai-agents", "voice-agents", "realtime", "streaming", "architecture"]
---

## Executive Summary

A text-based AI agent can wait two seconds for a model response without breaking user flow. A voice agent cannot. In a cross-linguistic study of 10 languages, [Stivers et al. (2009)](https://pmc.ncbi.nlm.nih.gov/articles/PMC2705608/) reported a **+208 ms** cross-language mean across sampled human question–answer transitions, with per-language modes falling within **0–200 ms**. As an illustrative engineering rule of thumb, once mouth-to-ear latency drifts past roughly 800–1,000 ms, speakers frequently assume the listener missed them, repeat themselves, and trigger cascading false interruptions.

Achieving conversational responsiveness in a cascaded STT–LLM–TTS pipeline—or integrating a native speech-to-speech model—is rarely solved by picking a faster model alone. Most latency and awkwardness originate in coordination boundaries: TCP head-of-line blocking on lossy links, fixed silence timers that either cut users off mid-thought or add hundreds of milliseconds of dead air, TTS buffers that stall waiting for character thresholds, and barge-in handlers that silence the speaker without reconciling what the user actually heard.

This article breaks down the engineering contracts behind production real-time voice pipelines as documented across LiveKit Agents, Pipecat, the OpenAI Realtime API, Deepgram, and ElevenLabs. It covers the overlapped latency budget, WebRTC versus WebSocket transport trade-offs, acoustic versus semantic end-of-turn detection, streaming LLM-to-TTS scheduling, and the cancellation state machine required for clean barge-in and transcript alignment.

## 1. Latency Budget Breakdown

In a cascaded voice agent, perceived response latency is measured from the moment the user finishes their final syllable to the moment the first audible frame of the assistant's reply leaves the user's speaker (mouth-to-ear time-to-first-audio, or TTFA). While Stivers et al. observed a +208 ms mean in human question–answer turns, voice-agent teams commonly use **500–800 ms** as an illustrative production target ceiling—fast enough to feel conversational while leaving room for endpointing and inference.

Because stages run incrementally and overlap in a streaming pipeline, mouth-to-ear latency is governed by the **overlapped critical path** rather than the arithmetic sum of every stage's worst-case span (which would reach ~1,230 ms below). Specifically: capture, uplink, and streaming ASR decode continuously *during* the user's speech and the end-of-turn (EOT) decision window, so only the trailing ASR finalization tail (if not already finalized before EOT fires) adds serially; with speculative execution, LLM prefill and first tokens overlap with EOT confirmation; and downlink plus jitter-buffer fill begin as soon as the first TTS audio frame leaves the synthesizer, while later clauses synthesize behind active playback.

An illustrative streaming latency budget by stage:

- **Capture, codec framing & uplink (30–80 ms):** Driven by 20 ms Opus frames, client acoustic echo cancellation (AEC), and network RTT. Overlaps continuously with speaking and with the EOT wait; only the final frame's uplink tail enters the post-speech critical path.
- **End-of-turn (EOT) decision (150–400 ms):** Driven by silence hold versus semantic turn-completion inference. Usually the largest controllable serial span after the final syllable.
- **Final STT emission (50–150 ms):** Driven by streaming ASR lookahead and word finalization. Partially or fully overlapped with the EOT wait; only residual finalization latency after the EOT trigger is serial.
- **LLM time-to-first-clause, TTFC (150–300 ms):** Driven by prompt prefill, time-to-first-token (TTFT), and buffering the first speakable clause. Can overlap with EOT confirmation when speculative generation starts early.
- **TTS time-to-first-audio, TTFA (80–200 ms):** Driven by text buffer threshold (or explicit flush), synthesis startup, and first audio chunk emission. Serial on the first clause unless preemptive TTS is enabled.
- **Downlink, jitter buffer & playout (40–100 ms):** Driven by adaptive jitter buffer depth and local audio device buffering. Serial on the first audio chunk only.
- **Overlapped critical path (~500–950 ms illustrative):** Dominated by the serial chain of final uplink/ASR tail + EOT wait (less any speculative LLM overlap) + LLM TTFC + first-clause TTS TTFA + first-chunk downlink/playout.

Two architectural consequences follow from this budget:

1. **Non-streaming stages break the ceiling.** As an illustrative comparison, waiting for a complete multi-sentence LLM response before invoking TTS can easily add 1,000–3,000 ms of serial wait on its own. Every stage from ingress audio to egress playback must operate on incremental frames.
2. **Endpointing is the largest controllable tax.** A naive 700 ms fixed silence timeout consumes most of an illustrative 500–800 ms budget before the LLM even receives a prompt. Reducing that tax without interrupting mid-sentence pauses requires moving from pure acoustic silence detection to semantic and speculative turn handling.

## 2. Transport Layer: WebRTC vs. WebSocket for Audio Ingress and Egress

Voice pipelines typically have two distinct transport hops: the **edge hop** (between the user's browser, mobile device, or phone and the agent backend) and the **provider hop** (between the agent backend and upstream STT, LLM, and TTS services). Conflating the two leads to poor transport choices.

### Edge hop: Why WebRTC dominates client-to-agent audio

WebRTC runs media over SRTP/DTLS with ICE/STUN/TURN for NAT traversal ([RFC 8825](https://datatracker.ietf.org/doc/html/rfc8825), [RFC 8835](https://datatracker.ietf.org/doc/html/rfc8835)). On its primary **UDP** media path, dropping late packets is a feature rather than a flaw for live human speech:

- **No TCP head-of-line (HOL) blocking on the UDP path.** WebSockets run over TCP, which guarantees ordered delivery. On congested Wi-Fi or cellular links, a single lost TCP packet stalls the stream until retransmission completes, producing a silent gap followed by a compressed burst of stale audio. Over UDP, WebRTC discards unrecoverable packets and preserves real-time pacing. Note the firewall caveat: [RFC 8835](https://datatracker.ietf.org/doc/html/rfc8835) mandates support for TURN over TCP and TURN over TLS when UDP is blocked, and falling back to a TCP/TLS relay reintroduces TCP retransmission and potential HOL blocking on that hop.
- **Mandatory codecs and Opus resilience.** [RFC 7874](https://datatracker.ietf.org/doc/html/rfc7874) mandates WebRTC support for both **Opus** ([RFC 6716](https://datatracker.ietf.org/doc/html/rfc6716)) and **G.711 (PCMA/PCMU)**—recommending Opus first for wideband speech while keeping G.711 for legacy telephony interoperability. Opus provides 2.5–60 ms frame sizes, dynamic bitrate scaling, in-band Forward Error Correction (FEC), Packet Loss Concealment (PLC), and Discontinuous Transmission (DTX) during silence.
- **Adaptive jitter buffers and browser AEC.** WebRTC stacks ship with adaptive jitter buffers that expand only when packet arrival variance spikes, and with built-in Acoustic Echo Cancellation (AEC), noise suppression, and automatic gain control. Without client-side AEC subtracting outbound TTS playback from the microphone feed, the agent hears its own voice and triggers self-interruption loops.

Both LiveKit Agents and OpenAI's Realtime API recommend WebRTC for browser and mobile clients ([LiveKit audio docs](https://docs.livekit.io/agents/multimodality/audio/), [OpenAI Realtime WebRTC guide](https://developers.openai.com/api/docs/guides/voice-webrtc?voice-api=realtime)). In OpenAI's WebRTC mode, media and control travel on separate channels and the transport coordinates playout with the session, reducing client-side audio buffering logic.

### Server-to-server and telephony hops: Where WebSockets fit

WebSockets remain the right tool for backend-to-provider connections (streaming PCM/Opus to STT APIs, streaming text to TTS APIs, or connecting an orchestration server to OpenAI Realtime over [WebSockets](https://developers.openai.com/api/docs/guides/voice-websockets?voice-api=realtime)) and for telephony bridges (such as PSTN/SIP media gateways streaming 8 kHz μ-law audio). Data-center links exhibit low packet loss and stable RTT, making TCP HOL blocking rare, while WebSockets avoid ICE negotiation overhead and simplify firewall traversal.

### Transport comparison

- **Underlying transport:** Edge WebRTC prefers UDP (SRTP/DTLS + ICE, with mandatory TURN over TCP/TLS fallback behind UDP-blocking firewalls per RFC 8835). Server/provider WebSocket uses TCP (TLS).
- **Packet loss behavior:** WebRTC over UDP drops late frames and relies on Opus FEC/PLC (while TURN-over-TCP fallback reintroduces TCP retransmission). WebSocket retransmits in order, risking HOL blocking on lossy edge links.
- **Codecs & media timing:** WebRTC mandates Opus and G.711 (RFC 7874) and includes native adaptive jitter buffers plus browser/device AEC. WebSocket carries raw PCM/μ-law/Opus payloads and requires external jitter-buffer and AEC handling.
- **Primary role:** WebRTC fits browser and mobile real-time voice UX; WebSocket fits server-to-server STT/TTS/LLM streams and PSTN media gateways.

## 3. End-of-Turn Detection: Acoustic VAD, Silence Timeouts, and Semantic Endpointing

Determining when a speaker has finished their turn—versus pausing to think, breathe, or recall a number—is the hardest control problem in real-time voice pipelines. Production systems have converged on a three-tier progression.

### Tier 1: Acoustic VAD and fixed silence timeouts

Lightweight frame-level Voice Activity Detection (such as Silero VAD operating on ~30 ms chunks) classifies speech versus non-speech with negligible latency. Traditional streaming STT endpoints pair VAD with silence timers:

- **Deepgram Nova-3 `endpointing` and `utterance_end_ms`.** Deepgram's `endpointing` parameter uses acoustic VAD to emit `speech_final: true` after a configured silence duration (default 10 ms; commonly tuned to 300–500 ms for voice agents) ([Deepgram Endpointing](https://developers.deepgram.com/docs/endpointing)). Because background noise (music, café chatter, TV) can keep acoustic VAD active indefinitely, Deepgram also provides `utterance_end_ms`, which requires `interim_results=true` and analyzes gaps after **finalized words** using subsequent interim and final results to emit `UtteranceEnd` ([Deepgram Utterance End](https://developers.deepgram.com/docs/utterance-end)). Deepgram documents three important limits for voice agents: because interim results arrive roughly once per second, values below 1,000 ms are unreliable; `UtteranceEnd` does **not** detect gaps contained wholly within a single final result; and it can fire on a pause even while the speaker continues the same thought immediately afterward.
- **OpenAI Realtime `server_vad`.** OpenAI's default speech-to-speech mode chunks audio via volume threshold (`threshold`), `prefix_padding_ms`, and `silence_duration_ms`, emitting `input_audio_buffer.speech_started` and `input_audio_buffer.speech_stopped` before committing the buffer ([OpenAI Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad)).

Fixed silence timers face an unavoidable dilemma: short timers (200–300 ms) cut off speakers during natural mid-sentence hesitations ("My order number is..."), while long timers (800–1,200 ms) make every turn feel sluggish.

### Tier 2: Semantic and acoustic-linguistic turn detection

Modern voice frameworks layer a dedicated end-of-turn classifier on top of VAD so the wait time adapts to whether the utterance sounds complete:

- **LiveKit Agents `TurnDetector` and dynamic endpointing.** LiveKit's default turn detection (`inference.TurnDetector()`) evaluates conversational context and speech cues on top of VAD to estimate turn-completion probability, scaling the endpointing delay between configured `min_delay` and `max_delay` bounds ([LiveKit Turns overview](https://docs.livekit.io/agents/logic/turns/), [LiveKit Turn Detector](https://docs.livekit.io/agents/logic/turns/turn-detector/)). LiveKit also offers an optional `"dynamic"` endpointing mode that adapts delay within that range from session pause statistics rather than staying at a `"fixed"` value ([LiveKit Turn-taking tuning](https://docs.livekit.io/agents/logic/turns/tuning/)).
- **Pipecat Smart Turn (`LocalSmartTurnAnalyzerV3`).** Pipecat's default user turn stop strategy (`TurnAnalyzerUserTurnStopStrategy`) runs an open-weights ONNX model locally on CPU that inspects acoustic prosody (falling vs. rising intonation, pacing) alongside linguistic cues to distinguish a thinking pause from a finished turn ([Pipecat Smart Turn Overview](https://docs.pipecat.ai/api-reference/server/utilities/turn-detection/smart-turn-overview), [smart-turn repository](https://github.com/pipecat-ai/smart-turn)).
- **OpenAI Realtime `semantic_vad`.** Rather than waiting solely on silence, `semantic_vad` estimates semantic completeness from the words spoken and exposes an `eagerness` parameter to trade responsiveness against patience ([OpenAI Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad)).
- **Deepgram Flux STT.** Deepgram's conversational model replaces `endpointing` and `utterance_end_ms` with model-integrated turn state events (`StartOfTurn`, `Update`, `EagerEndOfTurn`, `TurnResumed`, `EndOfTurn`) controlled by `eot_threshold` (default `0.7`), `eager_eot_threshold` (`0.3`–`0.9`), and a hard safety backstop `eot_timeout_ms` (default `5000` ms) ([Deepgram Flux Configuration](https://developers.deepgram.com/docs/flux/configuration), [Deepgram Flux Quickstart](https://developers.deepgram.com/docs/flux/quickstart)).

### Tier 3: Speculative / preemptive generation and commit boundaries

Even a 100 ms semantic EOT classifier adds wait time if the LLM sits idle until confirmation. Both LiveKit and Deepgram Flux solve this with **speculative execution**, which requires explicit commit boundaries:

- **Triggering speculative drafts.** With Deepgram Flux, setting `eager_eot_threshold` enables both `EagerEndOfTurn` (starting speculative LLM work) and `TurnResumed` (signaling the speaker continued). Flux **requires** handling `TurnResumed` to invalidate and cancel the matching speculative draft ([Deepgram Flux Configuration](https://developers.deepgram.com/docs/flux/configuration)). In LiveKit Agents, `preemptive_generation` is enabled by default and starts LLM generation as soon as a **final transcript** arrives, before the turn is confirmed, bounded by `max_speech_duration` and `max_retries` ([LiveKit Turn-taking tuning](https://docs.livekit.io/agents/logic/turns/tuning/)).
- **Gating audible release and side effects.** By default, speculative execution runs only the LLM (`preemptive_tts: False` in LiveKit). Even if `preemptive_tts: True` is enabled to pre-synthesize audio, the runtime **must gate both audible playout release and side-effecting tool dispatch on the matching confirmed turn** (`EndOfTurn` in Flux or confirmed turn end in LiveKit). If the user continues speaking before confirmation, the matching draft (and any buffered preemptive audio) is invalidated and discarded—wasting compute rather than leaking a premature spoken reply or external mutation.

## 4. Streaming LLM-to-TTS Orchestration

Once the LLM begins emitting tokens, the orchestrator must bridge a token stream into a speech synthesis stream without starving prosody or blowing the TTFA budget.

### Clause buffering vs. raw token streaming

Sending single tokens directly to TTS produces choppy cadence and mispronounced abbreviations or numbers (e.g., `"Dr."`, `"$42.50"`, `"2026"`). Waiting for a full paragraph ruins latency. The practical sweet spot is **clause- and sentence-aware incremental buffering**:

1. **Aggressive first clause, relaxed subsequent chunks.** Emit the first speakable clause (e.g., at a comma, colon, or sentence boundary after ~40–80 characters) as soon as possible—**and configure the TTS stream so that short clause actually triggers synthesis** (see below). Once audio is playing, the playback buffer provides headroom for subsequent chunks to batch full sentences for smoother prosody.
2. **Speech normalization before TTS.** Strip markdown syntax (`**`, backticks, bullet prefixes, raw URLs) in a streaming text filter before text enters the TTS socket. Reading `"asterisk asterisk"` or a 60-character query string aloud destroys voice UX.

### Provider WebSocket flush contracts

TTS providers expose explicit buffering controls that must match the orchestrator's chunking strategy. ElevenLabs' WebSocket input-streaming API (`/v1/text-to-speech/{voice_id}/stream-input`) illustrates why naive clause sending fails if the provider contract is ignored ([ElevenLabs WebSocket guide](https://elevenlabs.io/docs/eleven-api/websockets), [Stream-input reference](https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input), [Streaming TTS guide](https://elevenlabs.io/docs/eleven-api/guides/how-to/text-to-speech/streaming)):

- **Per-generation `chunk_length_schedule` thresholds.** `chunk_length_schedule` is an array of character counts consumed **per generation**, not a single cumulative total: with the default `[120, 160, 250, 290]`, the server triggers synthesis after the first 120 characters, then after a further 160 characters, then after a further 250 characters, and then every 290 characters thereafter. Consequently, sending a 40–80-character first clause under the default schedule will **not** trigger synthesis; it sits buffered waiting for more text. To make a short first clause play immediately, the sender must either: (a) configure a lower initial threshold in `chunk_length_schedule` (for example `[50, 120, 160, 290]`, trading some prosody quality for lower TTFA), (b) pass `flush: true` explicitly at the intended first-clause boundary, or (c) enable `auto_mode: true` while feeding complete clauses or sentences.
- **Normal turn completion (`flush: true`) vs. end-of-stream (`{"text": ""}`).** On a **reused WebSocket**, send `flush: true` with the final text chunk at the end of a normal LLM turn to force immediate synthesis of remaining buffered text without closing the socket (note that ElevenLabs closes idle sockets after 20 seconds unless a single-space keepalive `" "` is sent). Sending an empty string `{"text": ""}` signals **end-of-stream**: it also finalizes any pending buffered text, and then closes the WebSocket connection. Failing to send `flush: true` on a reused socket leaves short replies like `"Done."` trapped in the buffer.
- **Interrupted turns must discard, never flush.** On barge-in, the orchestrator must discard pending text/audio and close or reset the TTS stream/context—never send `flush: true` or `{"text": ""}` in a way that synthesizes stale buffered text into the next turn's playout.

For streaming STT on the ingress side, providers such as ElevenLabs Realtime STT follow a complementary pattern—streaming audio frames over a persistent WebSocket and emitting partial versus committed transcripts so downstream turn logic can distinguish provisional hypotheses from finalized text ([ElevenLabs Realtime STT](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/client-side-streaming)).

## 5. Barge-In and Cancellation State Machines

Barge-in—when the user interrupts the assistant mid-sentence—is where naive pipelines break down. Stopping playback is only one part of a two-phase state machine that separates a **reversible pause** (for false-interruption recovery) from a **confirmed interrupt** (which invalidates output, cancels generation, discards buffers, and reconciles history).

```text
Assistant Speaking (turn_id = T1, item_id = M1, played_ms)
        |
        | Speech onset (unconfirmed VAD trigger)
        v
[A. Reversible Pause (requires client-controlled cancel)]
  - Pause/mute playout; snapshot tentative played_ms
  - Keep T1 stream/buffer resumable during guard window
        |
        +--> False alarm (noise/backchannel, no user turn)
        |      -> Resume T1 playout; history untouched
        |
        | Confirmed interrupt (min_duration / word threshold)
        v
[1. Invalidate Output First]
  - Advance monotonic turn_id (T1 -> T2)
  - Reject any late T1 tokens, TTS chunks, or playout frames
        |
[2. Cancel Generation & Discard Egress Audio]
  - Broadcast high-priority cancel (e.g., InterruptionFrame)
  - Abort in-flight LLM & TTS streams (never flush old TTS)
  - Discard unplayed server/client buffers; freeze played_ms
        |
[3. Reconcile History & Capture Input (Gate Closed)]
  - Truncate M1 to played_ms (or conservative bound)
  - Begin listening for T2 input while generation gate stays closed
  - Mark history ready once truncate/reset is acknowledged
        |
[4. Reconcile Pending Tool Calls]
  - Abort cancellable read-only tools
  - Record completed prior side effects (or mark pending/unknown)
        |
[5. Release Generation Gate for T2]
  - With create_response: false, send response.create only after
    input commits, history is ready, and side effects are recorded
```

Notice the ordering at step 1: **invalidating the old `turn_id` happens before cancellation and buffer discard**. If cancellation runs first while the old `turn_id` is still accepted, late async chunks already in flight from the LLM or TTS can refill the playout queue after it is cleared.

### Out-of-band preemption vs. component-specific cleanup

In a queued pipeline, a normal control message sitting behind 50 queued `AudioRawFrame` objects arrives too late. Pipecat distinguishes **frame priority and queue semantics** from **component-specific cleanup** ([Pipecat System Frames](https://docs.pipecat.ai/api-reference/server/frames/system-frames), [Pipecat Pipeline & Frame Processing](https://docs.pipecat.ai/pipecat/learn/pipeline)):

- **Priority and queue semantics:** `SystemFrame` objects (including `InterruptionFrame`) have higher priority than `DataFrame` and `ControlFrame`, are queued and processed in order with other `SystemFrame`s, and are never canceled during user interruptions. When `InterruptionFrame` propagates, the pipeline discards pending interruptible `DataFrame` and `ControlFrame` objects from queues while preserving `SystemFrame`s and frames marked `interruptible=False`.
- **Component-specific and per-transport cleanup:** Aborting upstream LLM requests, clearing TTS text/alignment buffers, and discarding unplayed egress audio are implemented by each processor and transport when it handles the interruption. Cleanup depends on the transport: a **WebSocket / custom client** stops local audio playback and discards queued client chunks; **WebRTC** (such as OpenAI Realtime WebRTC, where media and events use separate channels) clears server-side egress buffers (e.g., `output_audio_buffer.clear`) alongside local playout stop; and a **telephony / media gateway** sends the bridge's clear/reset control message so buffered PCM frames never play out.

### Filtering false interruptions and backchannels

Cutting off the assistant on every cough, keyboard click, or affirmative backchannel (`"mm-hmm"`, `"yeah"`, `"got it"`) makes the agent feel jumpy. Production runtimes guard the transition from **Reversible Pause** to **Confirmed Interrupt** with two layers:

- **Minimum speech duration or word count.** Require a sustained speech burst (e.g., `min_duration` of 300–500 ms or a minimum transcribed word count) before committing an interruption.
- **Adaptive interruption and false-interruption recovery.** LiveKit Agents supports `"mode": "adaptive"` interruption handling with `resume_false_interruption: True` ([LiveKit Turns overview](https://docs.livekit.io/agents/logic/turns/)). Because playout is only paused during the guard window—before `turn_id` invalidation, stream destruction, or history truncation—a brief noise or backchannel that yields no genuine user turn can cleanly resume the paused utterance. Note that a reversible pause requires cancellation to stay under client control: in OpenAI Realtime, keeping `turn_detection.interrupt_response: true` lets the server cancel the upstream response immediately on speech onset, so a local pause alone cannot guarantee that `T1` remains resumable.

### Transcript alignment: Separating Realtime cancellation from truncation

Because LLMs generate tokens far faster than humans speak, an assistant may have already generated a 40-word answer and buffered several seconds of TTS audio when the user interrupts at second 1.4. If the runtime saves all 40 words to conversation history, the LLM will assume on the next turn that the user heard details that were never spoken.

The OpenAI Realtime API separates **response cancellation**, **response creation**, and **audio/history truncation** ([OpenAI Realtime Conversations](https://developers.openai.com/api/docs/guides/realtime-conversations#interruption-and-truncation), [Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad), [Client events](https://developers.openai.com/api/reference/resources/realtime/client-events#conversation.item.truncate)). Under VAD, `turn_detection.interrupt_response` and `turn_detection.create_response` independently control automatic cancellation and automatic next-response creation (both default to `true` via [`session.update`](https://developers.openai.com/api/reference/resources/realtime/client-events#session.update)):

1. **Automatic interruption (`interrupt_response: true`, default):** When VAD detects speech (`input_audio_buffer.speech_started`), the **server** cancels the ongoing response automatically. The client does not need to send `response.cancel`; instead, it immediately stops local playout, discards queued and late audio for that item, measures the locally played duration (`audio_end_ms`), and sends `conversation.item.truncate` (`item_id`, `content_index`, `audio_end_ms`).
2. **Manual interruption with VAD enabled (`interrupt_response: false`):** VAD still emits speech events (`speech_started` / `speech_stopped`), but the server lets the response continue until the application decides to interrupt (which is also required if the client wants a reversible pause before committing cancellation). When it commits an interrupt, the client sends `response.cancel` **only if a response is still in flight**, targeting its `response_id`. If server generation already finished while audio was still queued on the client, `response.cancel` can return an error (the session remains unaffected), and the client still must stop playout, discard queued/late audio, and send `conversation.item.truncate`.
3. **Push-to-talk (`turn_detection: null`, transport-specific):** With VAD disabled, the server does not emit VAD speech events; press/release events drive interruption and input commit differently by transport ([OpenAI Realtime push-to-talk](https://developers.openai.com/api/docs/guides/realtime-conversations#push-to-talk)):
   - *WebSocket:* On press down, start recording locally, send `response.cancel` if a response is in progress, and if audio is playing stop local playout and send `conversation.item.truncate`. On release, send `input_audio_buffer.append` with the captured audio followed by `input_audio_buffer.commit`.
   - *WebRTC / SIP:* Because media and control travel on separate channels, on press down send `input_audio_buffer.clear` to discard prior input, `response.cancel` if a response is in progress, and `output_audio_buffer.clear` if output playback is active (which also truncates the conversation). On release, send `input_audio_buffer.commit`.
   - In both paths, release requests input commit, while sending `response.create` remains subject to the history and tool-reconciliation gates below (including when a quick release races with truncation confirmation).
4. **Truncation semantics and enforceable history gating (`create_response: false`):** `conversation.item.truncate` cuts the server-side audio at `audio_end_ms` and **deletes the server-side text transcript** for that item—no word-aligned spoken prefix survives on the server—confirming with `conversation.item.truncated`. Crucially, if `turn_detection.create_response` stays at its default `true`, a short user interruption can hit VAD stop and trigger the next server response *while* the client is still measuring cutoff or *after* truncation is rejected; blocking local playback cannot undo a generation that already read stale server history. For enforceable gating, configure `turn_detection.create_response: false` before the turn (keeping VAD enabled if desired), and explicitly send `response.create` only after the user input is committed and the matching `conversation.item.truncated` acknowledgment arrives (or conversation history has been rebuilt/reset after a rejection or disconnect).

A **cascaded STT–LLM–TTS pipeline** needs a separate alignment step because the LLM has no native audio buffer: retain word- or character-level timestamps from TTS (such as ElevenLabs `alignment`) to map `played_ms` to the spoken prefix. When device-level playout timing is unavailable, fall back to a **conservative played boundary** (subtracting estimated output-buffer latency or committing only fully confirmed chunks) and mark the stored assistant turn as interrupted so the LLM does not assume unspoken text was heard.

### Tool calls during barge-in

Voice agents frequently invoke tools mid-turn (looking up a booking, creating a ticket, transferring a call). A barge-in cancellation state machine must distinguish read-only lookups from side-effecting mutations:

- **Read-only tools** can be safely canceled via an abort signal when `turn_id` advances, discarding stale results so they are not injected into the new turn.
- **Side-effecting tools** already dispatched to an external system cannot be "un-called" by an audio interruption. Let the execution finish (or reconcile its outcome) and record the actual result in state before the next LLM turn decides how to proceed. Never dispatch side-effecting tools during an unconfirmed speculative turn.

## 6. Failure Modes and Implementation Checklist for Agent Runtimes

### Common production failure modes

- **Self-interruption loop:** *Symptom:* Agent cuts itself off ~300 ms after starting to speak. *Root cause:* Missing or misconfigured client AEC lets speaker output leak back into the microphone. *Mitigation:* Enforce browser/device WebRTC AEC; add echo gating or server-side ducking fallback.
- **Silent tail or first-clause hang:** *Symptom:* Short replies (`"Okay."`) never play, or the first 50-character clause stalls waiting for more tokens. *Root cause:* TTS WebSocket buffer waiting for `chunk_length_schedule` (e.g., default 120 chars) without a lowered threshold, `auto_mode`, or `flush: true`. *Mitigation:* Match the first-clause strategy to the provider's schedule/flush contract and always send `flush: true` on normal turn completion over a reused socket.
- **Ghost context after barge-in:** *Symptom:* Agent says `"As I just mentioned..."` about unspoken text. *Root cause:* Full LLM output committed to history instead of the played prefix, or the next turn ran after a failed/unconfirmed truncation. *Mitigation:* Track `played_ms` with TTS alignment (or a conservative boundary), truncate on interruption, and block the next turn until truncation or state reset completes.
- **Stale turn bleed-through:** *Symptom:* Old TTS audio plays after the user starts a new question. *Root cause:* Cancellation queued behind data frames, buffers discarded before `turn_id` invalidation, or old TTS flushed on interrupt. *Mitigation:* Invalidate monotonic `turn_id` first, propagate out-of-band system cancellation, discard (never flush) queued audio across every transport hop.
- **TCP burstiness on edge audio:** *Symptom:* 1–2 s freeze followed by compressed/fast-forward audio. *Root cause:* Client-to-server audio sent over WebSocket (or forced onto a TCP relay) on lossy Wi-Fi/LTE. *Mitigation:* Prefer WebRTC over UDP with Opus FEC/PLC for the edge hop, and monitor TURN-over-TCP fallback rates.
- **Premature cut-offs:** *Symptom:* Agent interrupts whenever the user pauses to think. *Root cause:* Aggressive fixed VAD silence timer (`250 ms`) or unguarded `UtteranceEnd` firing mid-thought. *Mitigation:* Combine semantic EOT (`TurnDetector`, Smart Turn, Flux, `semantic_vad`) with speculative LLM generation gated on confirmed turn end.

### Implementation checklist

1. **Separate edge and provider transports.** Use WebRTC (UDP with Opus/G.711 and client AEC, monitoring any TURN-over-TCP fallback) between user devices and the agent edge; use persistent WebSockets between the agent backend and STT/LLM/TTS providers.
2. **Tag every turn with a monotonic `turn_id` and invalidate first.** Attach `turn_id` to every STT final, LLM request, TTS chunk, and audio playout frame. On confirmed barge-in, advance `turn_id` *before* canceling streams and discarding buffers so late async callbacks cannot refill playout queues.
3. **Pair semantic EOT with a hard timeout backstop.** Combine a semantic turn detector with both a minimum delay and a maximum silence backstop (e.g., `eot_timeout_ms`) so the pipeline neither interrupts mid-thought nor hangs indefinitely on trailing noise.
4. **Gate speculative release and side effects on confirmed turn end.** Start speculative LLM prefill on eager signals (and handle Flux `TurnResumed` to cancel stale drafts), but gate both audible playout release and side-effecting tool calls on the matching confirmed turn even when preemptive TTS is enabled.
5. **Align TTS chunking, flushes, and interrupt discard.** Filter markdown before TTS, match your first-clause length to `chunk_length_schedule` / `flush: true` / `auto_mode`, send `flush: true` on normal reused-socket turn end (`{"text": ""}` only on end-of-stream), and discard—never flush—pending TTS on barge-in.
6. **Separate pause, cancel, truncate, and next-response creation.** Keep cancellation under client control (e.g., `interrupt_response: false`) if you need a reversible playout pause for false-interruption recovery; on confirmed interrupt, handle automatic vs. manual cancellation properly, truncate history to `played_ms` (or a conservative bound), and enforce the history gate upfront (e.g., `create_response: false` in Realtime) so `response.create` fires only after user input commits and the matching truncation is acknowledged or history rebuilt.
7. **Instrument stage-level percentiles.** Log per-turn `eot_ms`, `stt_final_ms`, `llm_ttft_ms`, `tts_ttfa_ms`, `mouth_to_ear_ms`, false-interruption rate, and speculative-cancel rate at p50/p95/p99. Averages hide the tail stalls that make voice agents feel broken.

## 7. References

- Stivers, T. et al. (2009), *Universals and cultural variation in turn-taking in conversation*, PNAS — [PMC2705608](https://pmc.ncbi.nlm.nih.gov/articles/PMC2705608/)
- IETF RFC 6716, *Definition of the Opus Audio Codec* — [datatracker.ietf.org/doc/html/rfc6716](https://datatracker.ietf.org/doc/html/rfc6716)
- IETF RFC 7874, *WebRTC Audio Codec and Processing Requirements* — [datatracker.ietf.org/doc/html/rfc7874](https://datatracker.ietf.org/doc/html/rfc7874)
- IETF RFC 8825, *Overview: Real-Time Protocols for Browser-Based Applications (WebRTC)* — [datatracker.ietf.org/doc/html/rfc8825](https://datatracker.ietf.org/doc/html/rfc8825)
- IETF RFC 8835, *Transports for WebRTC* — [datatracker.ietf.org/doc/html/rfc8835](https://datatracker.ietf.org/doc/html/rfc8835)
- LiveKit Agents, *Turns overview*, *Turn detector*, *Turn-taking tuning*, and *Audio* — [docs.livekit.io/agents/logic/turns/](https://docs.livekit.io/agents/logic/turns/), [turn-detector](https://docs.livekit.io/agents/logic/turns/turn-detector/), [tuning](https://docs.livekit.io/agents/logic/turns/tuning/), [multimodality/audio](https://docs.livekit.io/agents/multimodality/audio/)
- Pipecat, *System Frames*, *Pipeline & Frame Processing*, *Smart Turn Overview*, and *smart-turn* model — [system-frames](https://docs.pipecat.ai/api-reference/server/frames/system-frames), [pipeline](https://docs.pipecat.ai/pipecat/learn/pipeline), [smart-turn-overview](https://docs.pipecat.ai/api-reference/server/utilities/turn-detection/smart-turn-overview), [github.com/pipecat-ai/smart-turn](https://github.com/pipecat-ai/smart-turn)
- OpenAI Realtime API, *Realtime conversations (interruption and truncation)*, *Client events*, *Voice activity detection (VAD)*, *WebRTC*, and *WebSockets* — [realtime-conversations](https://developers.openai.com/api/docs/guides/realtime-conversations#interruption-and-truncation), [client-events](https://developers.openai.com/api/reference/resources/realtime/client-events#conversation.item.truncate), [realtime-vad](https://developers.openai.com/api/docs/guides/realtime-vad), [voice-webrtc](https://developers.openai.com/api/docs/guides/voice-webrtc?voice-api=realtime), [voice-websockets](https://developers.openai.com/api/docs/guides/voice-websockets?voice-api=realtime)
- Deepgram, *Endpointing*, *Utterance End*, and *Flux STT Configuration & Quickstart* — [endpointing](https://developers.deepgram.com/docs/endpointing), [utterance-end](https://developers.deepgram.com/docs/utterance-end), [flux/configuration](https://developers.deepgram.com/docs/flux/configuration), [flux/quickstart](https://developers.deepgram.com/docs/flux/quickstart)
- ElevenLabs, *WebSockets Guide*, *WebSocket Stream-Input TTS*, *Streaming TTS Guide*, and *Realtime Speech-to-Text* — [eleven-api/websockets](https://elevenlabs.io/docs/eleven-api/websockets), [v-1-text-to-speech-voice-id-stream-input](https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input), [text-to-speech/streaming](https://elevenlabs.io/docs/eleven-api/guides/how-to/text-to-speech/streaming), [speech-to-text/realtime](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/client-side-streaming)
