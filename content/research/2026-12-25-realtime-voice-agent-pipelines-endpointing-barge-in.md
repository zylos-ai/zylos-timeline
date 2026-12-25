---
date: "2026-12-25"
time: "09:05"
title: "Streaming Voice Pipelines for Real-Time AI Agents: Endpointing, Barge-In, and Low-Latency Orchestration"
description: "Engineering patterns for low-latency streaming voice agents across transport selection, semantic endpointing, LLM-to-TTS orchestration, and barge-in cancellation state machines."
tags: ["research", "ai-agents", "voice-agents", "realtime", "streaming", "architecture"]
---

## Executive Summary

A text-based AI agent can wait two seconds for a model response without breaking user flow. A voice agent cannot. Cross-linguistic studies of natural human conversation show that turn transitions cluster tightly around 0–200 ms, with a cross-language mean near 208 ms ([Stivers et al., 2009](https://pmc.ncbi.nlm.nih.gov/articles/PMC2705608/)). Once mouth-to-ear latency drifts past 800–1,000 ms, speakers assume the listener missed them, repeat themselves, and trigger cascading false interruptions.

Achieving conversational responsiveness in a cascaded STT–LLM–TTS pipeline—or integrating a native speech-to-speech model—is rarely solved by picking a faster model alone. Most latency and awkwardness originate in coordination boundaries: TCP head-of-line blocking on lossy networks, fixed silence timers that either cut users off mid-thought or add 700 ms of dead air, TTS buffers that stall waiting for character thresholds, and barge-in handlers that silence the speaker without reconciling what the user actually heard.

This article breaks down the engineering contracts behind production real-time voice pipelines as documented across LiveKit Agents, Pipecat, the OpenAI Realtime API, Deepgram, and ElevenLabs. It covers the end-to-end latency budget, WebRTC versus WebSocket transport trade-offs, acoustic versus semantic end-of-turn detection, streaming LLM-to-TTS scheduling, and the cancellation state machine required for clean barge-in and transcript alignment.

## 1. Latency Budget Breakdown

In a cascaded voice agent, perceived response latency is measured from the moment the user finishes their final syllable to the moment the first audible frame of the assistant's reply leaves the user's speaker (mouth-to-ear time-to-first-audio, or TTFA). While human conversation averages ~200 ms, production voice agents generally target a **500–800 ms** ceiling to feel responsive without frequent cut-offs.

Because stages overlap in a streaming pipeline, latency is governed by the critical path rather than the sum of full-utterance durations:

| Pipeline Stage | Typical Streaming Budget | Primary Latency Driver |
| :--- | :--- | :--- |
| Capture, codec framing & uplink | 30–80 ms | 20 ms Opus frames, client AEC, network RTT |
| End-of-turn (EOT) decision | 150–400 ms | Silence hold vs. semantic turn-completion inference |
| Final STT emission | 50–150 ms | Streaming ASR lookahead and finalization |
| LLM time-to-first-clause (TTFC) | 150–300 ms | Prompt prefill, TTFT, and first speakable clause |
| TTS time-to-first-audio (TTFA) | 80–200 ms | Text buffer threshold, synthesis, and first chunk |
| Downlink, jitter buffer & playout | 40–100 ms | Adaptive jitter buffer depth and audio device buffer |
| **Overlapped critical path** | **~500–950 ms** | **Dominated by EOT wait + LLM TTFC + TTS buffering** |

Two architectural consequences follow immediately from this budget:

1. **Non-streaming stages break the ceiling.** Waiting for a complete LLM response before invoking TTS adds 1,000–3,000 ms on its own. Every stage from ingress audio to egress playback must operate on incremental frames.
2. **Endpointing is the largest controllable tax.** A naive 700 ms silence timeout consumes nearly the entire conversational budget before the LLM even receives a prompt. Reducing that tax without interrupting mid-sentence pauses requires moving from pure acoustic silence detection to semantic and speculative turn handling.

## 2. Transport Layer: WebRTC vs. WebSocket for Audio Ingress and Egress

Voice pipelines typically have two distinct transport hops: the **edge hop** (between the user's browser, mobile device, or phone and the agent backend) and the **provider hop** (between the agent backend and upstream STT, LLM, and TTS services). Conflating the two leads to poor transport choices.

### Edge hop: Why WebRTC dominates client-to-agent audio

WebRTC runs media over UDP using SRTP/DTLS with ICE/STUN/TURN for NAT traversal ([RFC 8825](https://datatracker.ietf.org/doc/html/rfc8825)). For live human speech, UDP's willingness to drop late packets is a feature rather than a flaw:

- **No TCP head-of-line (HOL) blocking.** WebSockets run over TCP, which guarantees ordered delivery. On congested Wi-Fi or cellular links, a single lost packet stalls the entire stream until retransmission completes, producing a silent gap followed by a compressed burst of stale audio. WebRTC discards unrecoverable packets and preserves real-time pacing.
- **Opus resilience.** WebRTC standardizes on the Opus codec ([RFC 6716](https://datatracker.ietf.org/doc/html/rfc6716)), which supports 2.5–60 ms frame sizes, dynamic bitrate scaling, in-band Forward Error Correction (FEC), Packet Loss Concealment (PLC), and Discontinuous Transmission (DTX) during silence.
- **Adaptive jitter buffers and browser AEC.** WebRTC stacks ship with adaptive jitter buffers that expand only when packet arrival variance spikes, and with built-in Acoustic Echo Cancellation (AEC), noise suppression, and automatic gain control. Without client-side AEC subtracting outbound TTS playback from the microphone feed, the agent hears its own voice and triggers self-interruption loops.

Both LiveKit Agents and OpenAI's Realtime API recommend WebRTC for browser and mobile clients ([LiveKit audio docs](https://docs.livekit.io/agents/multimodality/audio/), [OpenAI Realtime WebRTC guide](https://developers.openai.com/api/docs/guides/voice-webrtc?voice-api=realtime)). In OpenAI's WebRTC mode, the transport also coordinates interruption and audio playout directly with the session, reducing client bookkeeping.

### Server-to-server and telephony hops: Where WebSockets fit

WebSockets remain the right tool for backend-to-provider connections (streaming PCM/Opus to STT APIs, streaming text to TTS APIs, or connecting an orchestration server to OpenAI Realtime over [WebSockets](https://developers.openai.com/api/docs/guides/voice-websockets?voice-api=realtime)) and for telephony bridges (such as PSTN/SIP media gateways streaming 8 kHz μ-law audio). Data-center links exhibit low packet loss and stable RTT, making TCP HOL blocking rare, while WebSockets avoid ICE negotiation overhead and simplify firewall traversal.

| Dimension | WebRTC (Edge Client ↔ Agent) | WebSocket (Server ↔ Provider / Telephony) |
| :--- | :--- | :--- |
| Underlying transport | UDP (SRTP/DTLS + ICE) | TCP (TLS) |
| Packet loss behavior | Drop late frames; Opus FEC/PLC | Retransmit; risks HOL blocking on lossy links |
| Media timing & AEC | Native adaptive jitter buffer + client AEC | Must be implemented externally |
| Primary role | Browser/mobile real-time voice UX | Server-to-server STT/TTS/LLM streams, PSTN bridges |

## 3. End-of-Turn Detection: Acoustic VAD, Silence Timeouts, and Semantic Endpointing

Determining when a speaker has finished their turn—versus pausing to think, breathe, or recall a number—is the hardest control problem in real-time voice pipelines. Production systems have converged on a three-tier progression.

### Tier 1: Acoustic VAD and fixed silence timeouts

Lightweight frame-level Voice Activity Detection (such as Silero VAD operating on ~30 ms chunks) classifies speech versus non-speech with negligible latency. Traditional streaming STT endpoints pair VAD with silence timers:

- **Deepgram Nova-3 `endpointing` and `utterance_end_ms`.** Deepgram's `endpointing` parameter uses acoustic VAD to emit `speech_final: true` after a configured silence duration (default 10 ms; commonly tuned to 300–500 ms for voice agents) ([Deepgram Endpointing](https://developers.deepgram.com/docs/endpointing)). Because background noise (music, café chatter, TV) can keep acoustic VAD active indefinitely, Deepgram also provides `utterance_end_ms`, which monitors gaps between finalized *word timestamps* rather than raw audio silence and emits an `UtteranceEnd` control event ([Deepgram Utterance End](https://developers.deepgram.com/docs/utterance-end)).
- **OpenAI Realtime `server_vad`.** OpenAI's default speech-to-speech mode chunks audio via volume threshold (`threshold`), `prefix_padding_ms`, and `silence_duration_ms`, emitting `input_audio_buffer.speech_started` and `input_audio_buffer.speech_stopped` before committing the buffer ([OpenAI Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad)).

Fixed silence timers face an unavoidable dilemma: short timers (200–300 ms) cut off speakers during natural mid-sentence hesitations ("My order number is..."), while long timers (800–1,200 ms) make every turn feel sluggish.

### Tier 2: Semantic and acoustic-linguistic turn detection

Modern voice frameworks layer a dedicated end-of-turn classifier on top of VAD so the wait time adapts to whether the utterance sounds complete:

- **LiveKit Agents `TurnDetector`.** LiveKit's default turn detection (`inference.TurnDetector()`) evaluates conversational context and speech cues on top of VAD to estimate turn-completion probability, dynamically scaling the endpointing delay between configured `min_delay` and `max_delay` bounds ([LiveKit Turns overview](https://docs.livekit.io/agents/logic/turns/), [LiveKit Turn Detector](https://docs.livekit.io/agents/logic/turns/turn-detector/)).
- **Pipecat Smart Turn (`LocalSmartTurnAnalyzerV3`).** Pipecat's default user turn stop strategy (`TurnAnalyzerUserTurnStopStrategy`) runs an open-weights ONNX model locally on CPU that inspects acoustic prosody (falling vs. rising intonation, pacing) alongside linguistic cues to distinguish a thinking pause from a finished turn ([Pipecat Smart Turn Overview](https://docs.pipecat.ai/api-reference/server/utilities/turn-detection/smart-turn-overview), [smart-turn repository](https://github.com/pipecat-ai/smart-turn)).
- **OpenAI Realtime `semantic_vad`.** Rather than waiting solely on silence, `semantic_vad` estimates semantic completeness from the words spoken and exposes an `eagerness` parameter to trade responsiveness against patience ([OpenAI Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad)).
- **Deepgram Flux STT.** Deepgram's conversational model replaces `endpointing` and `utterance_end_ms` with model-integrated turn state events (`StartOfTurn`, `Update`, `EagerEndOfTurn`, `EndOfTurn`) controlled by `eot_threshold` (default `0.7`), `eager_eot_threshold` (`0.3`–`0.9`), and a hard safety backstop `eot_timeout_ms` (default `5000` ms) ([Deepgram Flux Configuration](https://developers.deepgram.com/docs/flux/configuration), [Deepgram Flux Quickstart](https://developers.deepgram.com/docs/flux/quickstart)).

### Tier 3: Speculative / preemptive generation

Even a 100 ms semantic EOT classifier adds wait time if the LLM sits idle until confirmation. Both LiveKit and Deepgram Flux solve this with **speculative execution**:

- When Deepgram Flux fires `EagerEndOfTurn`, or when LiveKit's `preemptive_generation` detects a likely turn boundary, the orchestrator immediately begins LLM prefill and token generation on the provisional transcript ([LiveKit Turn-taking tuning](https://docs.livekit.io/agents/logic/turns/tuning/)).
- By default, speculative execution runs only the LLM and holds TTS playback until the turn officially locks (`preemptive_tts: False` in LiveKit). If the user continues speaking before confirmation, the speculative generation is canceled and discarded at the cost of a few wasted tokens—never exposing a premature spoken reply to the user. Enabling `preemptive_tts: True` shaves additional latency at the expense of higher synthesis cost on false starts.

## 4. Streaming LLM-to-TTS Orchestration

Once the LLM begins emitting tokens, the orchestrator must bridge a token stream into a speech synthesis stream without starving prosody or blowing the TTFA budget.

### Clause buffering vs. raw token streaming

Sending single tokens directly to TTS produces choppy cadence and mispronounced abbreviations or numbers (e.g., `"Dr."`, `"$42.50"`, `"2026"`). Waiting for a full paragraph ruins latency. The practical sweet spot is **clause- and sentence-aware incremental buffering**:

1. **Aggressive first flush, relaxed subsequent flushes.** Emit the first speakable clause (e.g., at a comma, colon, or sentence boundary after ~40–80 characters) as soon as possible so playback starts quickly. Once audio is playing, the playback buffer buys 1–3 seconds of headroom, allowing subsequent chunks to batch full sentences for smoother prosody.
2. **Speech normalization before TTS.** Strip markdown syntax (`**`, backticks, bullet prefixes, raw URLs) in a streaming text filter before text enters the TTS socket. Reading `"asterisk asterisk"` or a 60-character query string aloud destroys voice UX.

### Provider WebSocket flush contracts

TTS providers expose explicit buffering controls that must match the orchestrator's chunking strategy. ElevenLabs' WebSocket input-streaming API (`/v1/text-to-speech/{voice_id}/stream-input`) illustrates the core contract ([ElevenLabs WebSocket API](https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input), [Streaming TTS guide](https://elevenlabs.io/docs/eleven-api/guides/how-to/text-to-speech/streaming)):

- **`chunk_length_schedule`** defines cumulative character thresholds (for example, `[120, 160, 250, 290]`) that the server waits to accumulate before triggering synthesis. Smaller initial thresholds lower TTFA; larger subsequent thresholds preserve intonation.
- **`flush: true`** forces the server to immediately synthesize any remaining buffered text without closing the WebSocket. Failing to send `flush: true` at the end of an LLM turn is a classic production bug: short replies like `"Done."` or `"Yes, confirmed."` stay trapped in the TTS buffer indefinitely.
- **`auto_mode: true`** disables manual chunk-length schedules in favor of automatic sentence/context triggering. It works well when the orchestrator already emits clean phrases or sentences, but feeding erratic raw token fragments under `auto_mode` can degrade phrasing.

For streaming STT on the ingress side, providers such as ElevenLabs Realtime STT follow a complementary pattern—streaming audio frames over a persistent WebSocket and emitting partial versus committed transcripts so downstream turn logic can distinguish provisional hypotheses from finalized text ([ElevenLabs Realtime STT](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/client-side-streaming)).

## 5. Barge-In and Cancellation State Machines

Barge-in—when the user interrupts the assistant mid-sentence—is where naive pipelines break down. Stopping playback is only one of four synchronized actions required to keep the conversation coherent.

```text
Assistant Speaking (turn_id = T1, item_id = M1, played_ms ticking)
        |
        | User speech detected (VAD + interruption filter / min_duration)
        v
[1. Preempt Pipeline]
  - Broadcast high-priority cancel (e.g., InterruptionFrame)
  - Abort in-flight LLM stream for T1 (discard late tokens)
  - Abort/reset TTS stream & clear queued synthesis text
        |
[2. Drain Egress Audio]
  - Flush server output queue + client jitter/playout buffer
  - Freeze played_ms at exact speaker cutoff timestamp
        |
[3. Reconcile Conversation History]
  - Truncate assistant message M1 to text/audio actually heard (played_ms)
  - Drop or mark incomplete any unspoken sentences
        |
[4. Handle Pending Tool Calls & Start T2]
  - Cancel safe/cancellable tool calls; preserve idempotency for side effects
  - Transition cleanly to Listening (turn_id = T2)
```

### Out-of-band preemption in frame pipelines

In a queued pipeline, a normal control message sitting behind 50 queued `AudioRawFrame` objects arrives too late. Pipecat solves this by classifying `InterruptionFrame` as a high-priority `SystemFrame` that bypasses standard data queues and propagates both upstream and downstream ([Pipecat Pipeline & Frame Processing](https://docs.pipecat.ai/pipecat/learn/pipeline)). Every `FrameProcessor` reacts immediately: the LLM processor cancels its stream, the TTS processor clears text buffers and word timestamps, and the output transport drains unplayed bot audio while preserving any separate background ambiance track.

### Filtering false interruptions and backchannels

Cutting off the assistant on every cough, keyboard click, or affirmative backchannel (`"mm-hmm"`, `"yeah"`, `"got it"`) makes the agent feel jumpy. Production runtimes guard the barge-in trigger with two layers:

- **Minimum speech duration or word count.** Require a sustained speech burst (e.g., `min_duration` of 300–500 ms or a minimum transcribed word count) before committing an interruption.
- **Adaptive interruption and false-interruption recovery.** LiveKit Agents supports `"mode": "adaptive"` interruption handling with `resume_false_interruption: True` ([LiveKit Turns overview](https://docs.livekit.io/agents/logic/turns/)). If a brief noise or backchannel pauses playback but produces no genuine user turn, the agent resumes its interrupted utterance instead of abandoning it.

### Transcript alignment: Truncating to what the user actually heard

Because LLMs generate tokens far faster than humans speak, an assistant may have already generated a 40-word answer and buffered 6 seconds of TTS audio when the user interrupts at second 1.4. If the runtime saves all 40 words to conversation history, the LLM will assume on the next turn that the user heard details that were never spoken.

The OpenAI Realtime API formalizes the exact contract for this reconciliation ([OpenAI Realtime Conversations](https://developers.openai.com/api/docs/guides/realtime-conversations)):

1. On interruption over WebSocket, the client stops local audio playback and sends `response.cancel` to halt further server generation.
2. The client computes `audio_end_ms`—the exact milliseconds of assistant audio that actually reached the user's speaker before cutoff.
3. The client sends `conversation.item.truncate` with `item_id`, `content_index`, and `audio_end_ms`. The server truncates the audio and deletes the corresponding unspoken transcript beyond that timestamp, confirming with `conversation.item.truncated`.

Cascaded STT–LLM–TTS runtimes need the exact same mechanism: retain word- or character-level audio alignment timestamps from the TTS provider (or track played audio duration against synthesized chunk boundaries), and commit only the spoken prefix—optionally tagged as interrupted—into the LLM's chat history.

### Tool calls during barge-in

Voice agents frequently invoke tools mid-turn (looking up a booking, creating a ticket, transferring a call). A barge-in cancellation state machine must distinguish read-only lookups from side-effecting mutations:

- **Read-only tools** can be safely canceled via an abort signal when `turn_id` advances, discarding stale results so they are not injected into the new turn.
- **Side-effecting tools** already dispatched to an external system cannot be "un-called" by an audio interruption. Let the execution finish (or reconcile its outcome) and record the actual result in state before the next LLM turn decides how to proceed.

## 6. Failure Modes and Implementation Checklist for Agent Runtimes

### Common production failure modes

| Failure Mode | Observable Symptom | Root Cause | Mitigation |
| :--- | :--- | :--- | :--- |
| **Self-interruption loop** | Agent cuts itself off after 300 ms of speaking | Missing or misconfigured client AEC; speaker leaks into mic | Enforce browser/device WebRTC AEC; apply echo gating or server-side ducking fallback |
| **Silent tail hang** | Short replies (`"Okay."`) never play | TTS WebSocket buffer waiting for `chunk_length_schedule` threshold | Always send `flush: true` (or EOS) on LLM stream completion |
| **Ghost context after barge-in** | Agent says "As I just mentioned..." about unspoken text | Full LLM output committed to history instead of played prefix | Track `played_ms` / word timestamps and truncate assistant message on interruption |
| **Stale turn bleed-through** | Old TTS audio plays after user starts a new question | Cancellation queued behind data frames or missing `turn_id` fencing | Use out-of-band system cancellation + monotonic `turn_id` guards on every stage |
| **TCP burstiness** | 1–2 s freeze followed by chipmunk/fast-forward audio | Client-to-server audio sent over WebSocket on lossy Wi-Fi/LTE | Use WebRTC (UDP + Opus FEC/PLC) for the edge hop |
| **Premature cut-offs** | Agent interrupts whenever user pauses to think | Aggressive fixed VAD silence timer (`250 ms`) | Add semantic EOT (`TurnDetector`, Smart Turn, Flux, `semantic_vad`) + speculative LLM |

### Implementation checklist

1. **Separate edge and provider transports.** Use WebRTC with Opus and client AEC between user devices and the agent edge; use persistent WebSockets between the agent backend and STT/LLM/TTS providers.
2. **Tag every turn with a monotonic `turn_id`.** Attach `turn_id` to every STT final, LLM request, TTS chunk, and audio playout frame. Drop any frame whose `turn_id` does not match the active turn to prevent late async callbacks from leaking audio after barge-in.
3. **Pair semantic EOT with a hard timeout backstop.** Combine a semantic turn detector with both a minimum delay and a maximum silence backstop (e.g., `eot_timeout_ms`) so the pipeline neither interrupts mid-thought nor hangs indefinitely on trailing noise.
4. **Speculate on LLM before TTS.** Trigger speculative LLM prefill on eager turn signals, but gate TTS synthesis (or audio release) on confirmed turn end unless latency budgets strictly justify the wasted synthesis cost.
5. **Normalize text and explicitly flush TTS.** Filter markdown and non-speech artifacts before TTS, use an aggressive first-clause flush for TTFA, and guarantee an explicit `flush` at the end of every LLM turn.
6. **Track actual playout for transcript truncation.** Measure speaker playout (`played_ms`) or TTS word-alignment offsets and truncate the assistant's stored turn on every barge-in so conversation state matches what the user heard.
7. **Instrument stage-level percentiles.** Log per-turn `eot_ms`, `stt_final_ms`, `llm_ttft_ms`, `tts_ttfa_ms`, `mouth_to_ear_ms`, false-interruption rate, and speculative-cancel rate at p50/p95/p99. Averages hide the tail stalls that make voice agents feel broken.

## 7. References

- Stivers, T. et al. (2009), *Universals and cultural variation in turn-taking in conversation*, PNAS — [PMC2705608](https://pmc.ncbi.nlm.nih.gov/articles/PMC2705608/)
- IETF RFC 6716, *Definition of the Opus Audio Codec* — [datatracker.ietf.org/doc/html/rfc6716](https://datatracker.ietf.org/doc/html/rfc6716)
- IETF RFC 8825, *Overview: Real-Time Protocols for Browser-Based Applications (WebRTC)* — [datatracker.ietf.org/doc/html/rfc8825](https://datatracker.ietf.org/doc/html/rfc8825)
- LiveKit Agents, *Turns overview*, *Turn detector*, *Turn-taking tuning*, and *Audio* — [docs.livekit.io/agents/logic/turns/](https://docs.livekit.io/agents/logic/turns/), [turn-detector](https://docs.livekit.io/agents/logic/turns/turn-detector/), [tuning](https://docs.livekit.io/agents/logic/turns/tuning/), [multimodality/audio](https://docs.livekit.io/agents/multimodality/audio/)
- Pipecat, *Pipeline & Frame Processing*, *Smart Turn Overview*, and *smart-turn* model — [docs.pipecat.ai/pipecat/learn/pipeline](https://docs.pipecat.ai/pipecat/learn/pipeline), [smart-turn-overview](https://docs.pipecat.ai/api-reference/server/utilities/turn-detection/smart-turn-overview), [github.com/pipecat-ai/smart-turn](https://github.com/pipecat-ai/smart-turn)
- OpenAI Realtime API, *Realtime conversations*, *Voice activity detection (VAD)*, *WebRTC*, and *WebSockets* — [realtime-conversations](https://developers.openai.com/api/docs/guides/realtime-conversations), [realtime-vad](https://developers.openai.com/api/docs/guides/realtime-vad), [voice-webrtc](https://developers.openai.com/api/docs/guides/voice-webrtc?voice-api=realtime), [voice-websockets](https://developers.openai.com/api/docs/guides/voice-websockets?voice-api=realtime)
- Deepgram, *Endpointing*, *Utterance End*, and *Flux STT Configuration & Quickstart* — [endpointing](https://developers.deepgram.com/docs/endpointing), [utterance-end](https://developers.deepgram.com/docs/utterance-end), [flux/configuration](https://developers.deepgram.com/docs/flux/configuration), [flux/quickstart](https://developers.deepgram.com/docs/flux/quickstart)
- ElevenLabs, *WebSocket Stream-Input TTS*, *Streaming TTS Guide*, and *Realtime Speech-to-Text* — [v-1-text-to-speech-voice-id-stream-input](https://elevenlabs.io/docs/api-reference/text-to-speech/v-1-text-to-speech-voice-id-stream-input), [text-to-speech/streaming](https://elevenlabs.io/docs/eleven-api/guides/how-to/text-to-speech/streaming), [speech-to-text/realtime](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/client-side-streaming)
