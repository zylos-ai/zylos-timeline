---
date: "2026-12-09"
time: "09:05"
title: "Safe Truncation Boundaries in Agent Tool Outputs and Messaging Bridges"
description: "Why naive byte, code-unit, and code-point slicing corrupts JSON envelopes, database writes, and chat messages, and how to truncate safely across encoding boundaries."
tags: ["research", "ai-agents", "unicode", "encoding", "reliability"]
---

## Executive Summary

Agent runtimes and messaging bridges truncate text continuously—to cap tool outputs at 4–64 KiB, fit chat platform limits, or store log previews. Cutting a string at an arbitrary offset breaks silently or fatally depending on which unit was sliced and which parser sits downstream. UTF-8 byte slicing corrupts multi-byte sequences; UTF-16 code-unit slicing leaves lone surrogates that pass JavaScript serialization and fail strict JSON or UTF-8 receivers; code-point slicing preserves valid encoding while still tearing apart emoji and accented letters.

Safe truncation requires two explicit decisions at every boundary: **which unit the limit counts** (UTF-8 bytes, UTF-16 code units, Unicode scalar values, or extended grapheme clusters) and **which boundary the cut must respect** so that `prefix + suffix` remains both valid and within budget.

## Four ways naive truncation breaks

- **UTF-8 bytes** (`Node Buffer.subarray(0, n)`, `Go b[:n]`, `head -c`): can split 2–4 byte sequences (CJK, emoji), leaving trailing incomplete bytes that decode to `U+FFFD` or fail strict UTF-8 receivers.
- **UTF-16 code units** (`JS str.slice(0, n)`, `Java/.NET substring`): can split surrogate pairs (`U+D800`–`U+DFFF`), leaving a lone high surrogate at the tail that serializes as `\ud83d` in JSON and is rejected or mangled by strict parsers.
- **Unicode code points** (`JS [...str].slice(0, n)`, `Python str[:n]`, `Go []rune`, `Rust floor_char_boundary`): preserves valid encoding on well-formed input, but can split extended grapheme clusters (ZWJ emoji, flags, combining marks), altering visible meaning (e.g., a family emoji becomes a single person or an accent is dropped).
- **Mismatched platform unit** (measuring JS `.length` for a byte-capped API, or vice versa): miscounts payload length or entity offsets, causing HTTP 400 rejections or shifted formatting/entity bounds errors.

### 1. UTF-8 byte slicing produces invalid UTF-8

Slicing a UTF-8 buffer at a fixed byte offset cuts through 3-byte CJK characters or 4-byte supplementary-plane symbols. In a local Node.js v24.23.0 and Python 3.12.3 exercise, slicing `"中文测试"` (12 UTF-8 bytes) to 4 bytes yielded `"中\uFFFD"` in Node's `Buffer.prototype.toString("utf8")` and raised `UnicodeDecodeError: 'utf-8' codec can't decode byte 0xe6 in position 3: unexpected end of data` in Python `bytes.decode("utf-8")`. Slicing `"🚀ok"` to 2 bytes yielded a lone `U+FFFD`.

When those raw bytes reach a strict receiver instead of a lossy decoder, the write fails outright. In a UTF-8 database (and any other non-`SQL_ASCII` server encoding), PostgreSQL validates incoming bytes against the database's character set encoding and rejects invalid sequences rather than substituting `U+FFFD`; by contrast, a server configured with `SQL_ASCII` treats bytes 128–255 as uninterpreted and does not validate non-ASCII byte sequences. [PostgreSQL character-set support](https://www.postgresql.org/docs/current/multibyte.html) · [PostgreSQL character types](https://www.postgresql.org/docs/current/datatype-character.html)

### 2. UTF-16 code-unit slicing leaks lone surrogates into JSON

JavaScript strings are sequences of UTF-16 code units, so `String.prototype.slice(0, n)` can bisect a surrogate pair. In the same local exercise, `"A🚀B".slice(0, 2)` produced an ill-formed string (`isWellFormed() === false`) ending in high surrogate `0xD83D`.

Since ES2019, `JSON.stringify` escapes lone surrogates as `\uXXXX` (`"A\ud83d"`) so that the serialized JSON text itself contains only valid Unicode characters. [ECMA-262 QuoteJSONString](https://tc39.es/ecma262/multipage/structured-data.html) However, that escape only defers the failure to the receiver:

- **RFC 8259** requires UTF-8 for JSON exchanged outside a closed ecosystem ([§8.1](https://datatracker.ietf.org/doc/html/rfc8259#section-8.1)) and warns that strings containing unpaired surrogates produce unpredictable behavior across receivers ([§8.2](https://datatracker.ietf.org/doc/html/rfc8259#section-8.2)).
- **I-JSON (RFC 7493)** explicitly forbids lone surrogates in member names and string values ([§2.1](https://datatracker.ietf.org/doc/html/rfc7493#section-2.1)).
- **Python 3.12.3** (verified locally): `json.loads('"A\\ud83d"')` succeeds and returns `'A\ud83d'`, but calling `.encode("utf-8")` on the parsed string raises `UnicodeEncodeError: 'utf-8' codec can't encode character '\ud83d' in position 1: surrogates not allowed`.
- **Go `encoding/json`**: unmarshaling replaces invalid UTF-8 or unpaired surrogates with `U+FFFD` rather than returning an error (whereas `encoding/json/v2` treats invalid UTF-8 as an error by default). [Go encoding/json](https://pkg.go.dev/encoding/json)
- **Rust `serde_json`** (1.0.157): when deserializing into a Rust Unicode string (`String`, `&str`, or `serde_json::Value`), parsing `"A\ud83d"`—a trailing escaped high surrogate followed immediately by the closing quote—takes the `UnexpectedEndOfHexEscape` error branch, while `LoneLeadingSurrogateInHexEscape` is raised when a high surrogate is followed by another `\uXXXX` escape that is not a low surrogate (or when a lone low surrogate appears first). Deserializing via the byte-string path (`validate == false`, e.g., `serde_bytes`) accepts lone surrogates instead of rejecting them. [serde_json parser source](https://docs.rs/crate/serde_json/1.0.157/source/src/read.rs) · [serde_json Error](https://docs.rs/serde_json/latest/serde_json/error/struct.Error.html)

An agent runtime written in TypeScript that slices tool output with `.slice(0, 32768)` and wraps it in JSON can therefore pass local tests and still trigger hard HTTP 400 or UTF-8 encoding crashes in Python or Rust peers.

### 3. Code-point slicing still splits visible characters

Iterating well-formed text by Unicode scalar values avoids creating new invalid UTF-8 or lone surrogates (note that in JavaScript, `[...str]` and `Intl.Segmenter` still preserve any lone surrogate already present in the input), yet a single user-perceived character can span many code points. Measured locally in Node.js v24.23.0 with `Intl.Segmenter`:

- **`👨‍👩‍👧‍👦` (ZWJ family)**: 25 UTF-8 bytes · 11 UTF-16 code units · 7 code points · 1 grapheme cluster · `Array.from(s)[0]` returns `👨`.
- **`🇸🇬` (regional indicator flag)**: 8 UTF-8 bytes · 4 UTF-16 code units · 2 code points · 1 grapheme cluster · `Array.from(s)[0]` returns `🇸`.
- **`é` (`e` + `U+0301`)**: 3 UTF-8 bytes · 2 UTF-16 code units · 2 code points · 1 grapheme cluster · `Array.from(s)[0]` returns `e`.

In Python 3.12.3, `"👨‍👩‍👧‍👦"[:1]` likewise returns `'👨'`. For machine-consumed logs or byte-capped buffers, code-point boundaries are usually sufficient; for user-facing previews or chat splits, cutting mid-grapheme visibly corrupts the message.

### 4. APIs count limits in incompatible units

A bridge cannot assume one universal "character" unit across endpoints:

- **Telegram Bot API**: `sendMessage` caps `text` at `1-4096 characters after entities parsing`, while `MessageEntity` `offset` and `length` are explicitly counted in **UTF-16 code units**—so a single non-BMP emoji advances entity offsets by 2 even though it is 1 code point and 4 UTF-8 bytes. [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage) · [Telegram MessageEntity](https://core.telegram.org/bots/api#messageentity)
- **AT Protocol Lexicon**: string schemas separate `maxLength` (counted in **UTF-8 bytes**) from `maxGraphemes` (counted in **Unicode grapheme clusters**). Measuring a UTF-8 byte cap with JavaScript `.length` undercounts 3-byte CJK and 4-byte emoji payloads. [AT Protocol Lexicon](https://atproto.com/specs/lexicon)
- **PostgreSQL**: `varchar(n)` and `char(n)` measure length in **characters (not bytes)**, while in a UTF-8 (or any non-`SQL_ASCII`) database the server validates every incoming byte sequence against the database encoding (`SQL_ASCII` does not validate non-ASCII bytes). [PostgreSQL character-set support](https://www.postgresql.org/docs/current/multibyte.html) · [PostgreSQL character types](https://www.postgresql.org/docs/current/datatype-character.html)

## Practical truncation patterns for agent systems

1. **Sanitize or require well-formed text, then check whether the original fits before reserving a suffix.** Require valid UTF-8 / well-formed UTF-16 input—or normalize untrusted JS strings with `toWellFormed()` before measuring—because backward continuation-byte scans assume valid UTF-8 and JS string iteration (`[...str]` and `Intl.Segmenter`) preserves existing lone surrogates. Next, check `measure(input) <= maxLimit` and return the input unchanged if it already fits; only when truncation is actually needed compute `budget = maxLimit - measure(suffix)` in the target's exact unit so `prefix + suffix` never overflows. Handle `maxLimit <= measure(suffix)` by truncating the suffix safely or returning empty output (or failing closed if even an empty serialized envelope exceeds the cap).
2. **Account for JSON serialization when the cap applies to the wire envelope.** Measuring raw UTF-8 text bytes is only sufficient when the limit is on the unescaped string. If the cap is on the serialized JSON envelope, check the final encoded byte size with quotes, escaping, and surrounding framing included: under [ECMA-262 QuoteJSONString](https://tc39.es/ecma262/multipage/structured-data.html#sec-quotejsonstring), control characters, quotes, and backslashes expand when serialized (for example, a newline is 1 UTF-8 byte as text, but `JSON.stringify("\n")` produces the 4-byte JSON text `"\n"`, including quotes).
3. **UTF-8 byte caps: scan backward past continuation bytes.** On a validated UTF-8 buffer, a cut index `end` falls mid-character if and only if `buf[end]` is a continuation byte (`(buf[end] & 0xc0) === 0x80`). Decrementing `end` until `(buf[end] & 0xc0) !== 0x80` steps back at most 3 bytes to the start of the interrupted sequence, leaving valid UTF-8 of length `<= budget`. In Rust (1.91.0+), `str::floor_char_boundary(budget)` provides this directly in O(1). [Rust str::floor_char_boundary](https://doc.rust-lang.org/std/primitive.str.html#method.floor_char_boundary)
4. **UTF-16 code-unit caps: step back off a trailing high surrogate.** On a well-formed UTF-16 string, before returning `str.slice(0, end)`, check whether `end > 0 && end < str.length` and `str.charCodeAt(end - 1)` is in `0xD800..0xDBFF`; if so, decrement `end` by 1. Do not use `String.prototype.toWellFormed()` as the truncation step itself—it replaces a newly split surrogate with `U+FFFD` rather than stepping cleanly to the boundary—though it is the right pre-measurement sanitizer for untrusted input that may already contain lone surrogates. [MDN String.prototype.toWellFormed](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String/toWellFormed)
5. **User-facing previews and chat bridges: accumulate whole graphemes and always guard the suffix join.** Use `new Intl.Segmenter(locale, { granularity: "grapheme" })` and append complete segments while `measure(prefix + segment + suffix) <= maxLimit`, where `measure` matches the downstream transport's unit (raw UTF-8 bytes, serialized JSON bytes, UTF-16 code units, or grapheme count). For unrestricted input, apply the final join segmentation check to **every** suffix—even fixed ASCII or punctuation markers like `"..."` and `"…"`—and step `prefix` back if `prefix + suffix` merges or shifts a grapheme boundary under [Unicode UAX #29](https://www.unicode.org/reports/tr29/#Grapheme_Cluster_Boundary_Rules). [MDN Intl.Segmenter](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/Segmenter)

### Reproducible boundary fixtures (Node.js v24.23.0)

- **Exact fit without suffix**: `"hello"` (`5` UTF-8 bytes) with `maxBytes = 5` and `suffix = "..."` (`3` bytes) must return `"hello"` unchanged rather than reserving the suffix first and emitting `"he..."`.
- **Pre-existing lone surrogate**: for `const s = "A\uD83DB"`, both `[...s].join("").isWellFormed()` and `[...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s)].map(x => x.segment).join("").isWellFormed()` return `false`; sanitizing first with `s.toWellFormed()` yields `"A\uFFFDB"` (`isWellFormed() === true`, `5` UTF-8 bytes).
- **JSON escaping expansion**: `Buffer.byteLength("\n", "utf8")` is `1`, whereas `Buffer.byteLength(JSON.stringify("\n"), "utf8")` (the 4-byte JSON text `"\n"`, including quotes) is `4`.
- **Suffix shifting a grapheme boundary**: joining a single regional indicator prefix `"\u{1F1FA}"` (`🇺`, 1 grapheme) with an intact flag suffix `"\u{1F1FA}\u{1F1F8}"` (`🇺🇸`, 1 grapheme) segments under UAX #29 GB12/GB13 as `["\u{1F1FA}\u{1F1FA}", "\u{1F1F8}"]` (`["🇺🇺", "🇸"]`), pairing across the join and splitting the suffix's flag unless the join is re-segmented and stepped back. Fixed punctuation markers are not exempt on unrestricted input: with `"\u0600\nrest"` and a 5-byte cap, `U+0600` (2 UTF-8 bytes) is its own first grapheme because the following LF forces a break, yet appending `"…"` or `"..."` (3 bytes each) merges across the join under [UAX #29 rule GB9b](https://www.unicode.org/reports/tr29/#GB9b)—producing a single cluster `["\u0600…"]` or merging the first dot (`["\u0600.", ".", "."]`) unless the join check steps `prefix` back.

All boundary algorithms (backward UTF-8 continuation scan, surrogate-aware UTF-16 stepping, and `Intl.Segmenter` grapheme accumulation with pre-sanitization, fit-before-suffix checks, JSON-size accounting, and suffix-join verification) were verified locally in Node.js v24.23.0 against CJK, supplementary-plane emoji, ZWJ sequences, and the four fixtures above; every output remained well-formed and within its declared budget.

Separating **limit accounting** (what the receiver measures) from **cut granularity** (UTF-8 scalar boundary for wire/tool buffers, grapheme cluster for human-visible text) eliminates an entire class of intermittent JSON, database, and chat-bridge failures that only surface when real multilingual or emoji output lands on an unlucky offset.
