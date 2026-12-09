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

| Slicing unit | Typical APIs | What it can split | Immediate symptom | Downstream failure |
| --- | --- | --- | --- | --- |
| UTF-8 bytes | Node `Buffer.subarray(0, n)`, Go `b[:n]`, `head -c` | 2–4 byte sequences (CJK, emoji) | Trailing incomplete bytes | `U+FFFD` replacement or strict UTF-8 rejection |
| UTF-16 code units | JS `str.slice(0, n)`, Java/.NET `substring` | Surrogate pairs (`U+D800`–`U+DFFF`) | Lone high surrogate at tail | Escaped `\ud83d` in JSON; rejected or mangled by strict parsers |
| Unicode code points | JS `[...str].slice(0, n)`, Python `str[:n]`, Go `[]rune`, Rust `floor_char_boundary` | Extended grapheme clusters (ZWJ emoji, flags, combining marks) | Valid UTF-8/UTF-16, broken glyph | Altered meaning (e.g. family emoji becomes single person; accent dropped) |
| Mismatched platform unit | Measuring in JS `.length` for a byte-capped API (or vice versa) | Entire payload or entity offsets | Over-limit rejection or shifted formatting | HTTP 400 / entity bounds errors |

### 1. UTF-8 byte slicing produces invalid UTF-8

Slicing a UTF-8 buffer at a fixed byte offset cuts through 3-byte CJK characters or 4-byte supplementary-plane symbols. In a local Node.js v24.23.0 and Python 3.12.3 exercise, slicing `"中文测试"` (12 UTF-8 bytes) to 4 bytes yielded `"中\uFFFD"` in Node's `Buffer.prototype.toString("utf8")` and raised `UnicodeDecodeError: 'utf-8' codec can't decode byte 0xe6 in position 3: unexpected end of data` in Python `bytes.decode("utf-8")`. Slicing `"🚀ok"` to 2 bytes yielded a lone `U+FFFD`.

When those raw bytes reach a strict receiver instead of a lossy decoder, the write fails outright. PostgreSQL rejects any byte sequence that is invalid for the database's character set encoding rather than substituting `U+FFFD`. [PostgreSQL character types](https://www.postgresql.org/docs/current/datatype-character.html)

### 2. UTF-16 code-unit slicing leaks lone surrogates into JSON

JavaScript strings are sequences of UTF-16 code units, so `String.prototype.slice(0, n)` can bisect a surrogate pair. In the same local exercise, `"A🚀B".slice(0, 2)` produced an ill-formed string (`isWellFormed() === false`) ending in high surrogate `0xD83D`.

Since ES2019, `JSON.stringify` escapes lone surrogates as `\uXXXX` (`"A\ud83d"`) so that the serialized JSON text itself contains only valid Unicode characters. [ECMA-262 QuoteJSONString](https://tc39.es/ecma262/multipage/structured-data.html) However, that escape only defers the failure to the receiver:

- **RFC 8259** requires UTF-8 for JSON exchanged outside a closed ecosystem ([§8.1](https://datatracker.ietf.org/doc/html/rfc8259#section-8.1)) and warns that strings containing unpaired surrogates produce unpredictable behavior across receivers ([§8.2](https://datatracker.ietf.org/doc/html/rfc8259#section-8.2)).
- **I-JSON (RFC 7493)** explicitly forbids lone surrogates in member names and string values ([§2.1](https://datatracker.ietf.org/doc/html/rfc7493#section-2.1)).
- **Python 3.12.3** (verified locally): `json.loads('"A\\ud83d"')` succeeds and returns `'A\ud83d'`, but calling `.encode("utf-8")` on the parsed string raises `UnicodeEncodeError: 'utf-8' codec can't encode character '\ud83d' in position 1: surrogates not allowed`.
- **Go `encoding/json`**: unmarshaling replaces invalid UTF-8 or unpaired surrogates with `U+FFFD` rather than returning an error (whereas `encoding/json/v2` treats invalid UTF-8 as an error by default). [Go encoding/json](https://pkg.go.dev/encoding/json)
- **Rust `serde_json`**: rejects `\ud83d` at parse time with `LoneLeadingSurrogateInHexEscape`. [serde_json Error](https://docs.rs/serde_json/latest/serde_json/error/struct.Error.html)

An agent runtime written in TypeScript that slices tool output with `.slice(0, 32768)` and wraps it in JSON can therefore pass local tests and still trigger hard HTTP 400 or UTF-8 encoding crashes in Python or Rust peers.

### 3. Code-point slicing still splits visible characters

Iterating by Unicode scalar values prevents invalid UTF-8 and lone surrogates, but a single user-perceived character can span many code points. Measured locally in Node.js v24.23.0 with `Intl.Segmenter`:

| Text | UTF-8 bytes | UTF-16 code units | Code points | Grapheme clusters | `Array.from(s).slice(0, 1)` |
| --- | ---: | ---: | ---: | ---: | --- |
| `👨‍👩‍👧‍👦` (ZWJ family) | 25 | 11 | 7 | 1 | `👨` |
| `🇸🇬` (regional indicator flag) | 8 | 4 | 2 | 1 | `🇸` |
| `é` (`e` + `U+0301`) | 3 | 2 | 2 | 1 | `e` |

In Python 3.12.3, `"👨‍👩‍👧‍👦"[:1]` likewise returns `'👨'`. For machine-consumed logs or byte-capped buffers, code-point boundaries are usually sufficient; for user-facing previews or chat splits, cutting mid-grapheme visibly corrupts the message.

### 4. APIs count limits in incompatible units

A bridge cannot assume one universal "character" unit across endpoints:

- **Telegram Bot API**: `sendMessage` caps `text` at `1-4096 characters after entities parsing`, while `MessageEntity` `offset` and `length` are explicitly counted in **UTF-16 code units**—so a single non-BMP emoji advances entity offsets by 2 even though it is 1 code point and 4 UTF-8 bytes. [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage) · [Telegram MessageEntity](https://core.telegram.org/bots/api#messageentity)
- **AT Protocol Lexicon**: string schemas separate `maxLength` (counted in **UTF-8 bytes**) from `maxGraphemes` (counted in **Unicode grapheme clusters**). Measuring a UTF-8 byte cap with JavaScript `.length` undercounts 3-byte CJK and 4-byte emoji payloads. [AT Protocol Lexicon](https://atproto.com/specs/lexicon)
- **PostgreSQL**: `varchar(n)` and `char(n)` measure length in **characters (not bytes)**, while the storage layer strictly enforces valid encoding on every byte sequence. [PostgreSQL character types](https://www.postgresql.org/docs/current/datatype-character.html)

## Practical truncation patterns for agent systems

1. **Reserve suffix budget in the limit's unit first.** Always compute `budget = maxLimit - measure(suffix)` in the exact unit enforced by the target (bytes, UTF-16 code units, or graphemes) before finding the cut point, so `prefix + suffix` never overflows. Handle the edge case where `maxLimit <= measure(suffix)` by truncating the suffix safely or returning empty output.
2. **UTF-8 byte caps: scan backward past continuation bytes.** On a valid UTF-8 buffer, a cut index `end` falls mid-character if and only if `buf[end]` is a continuation byte (`(buf[end] & 0xc0) === 0x80`). Decrementing `end` until `(buf[end] & 0xc0) !== 0x80` steps back at most 3 bytes to the start of the interrupted sequence, leaving valid UTF-8 of length `<= budget`. In Rust (1.91.0+), `str::floor_char_boundary(budget)` provides this directly in O(1). [Rust str::floor_char_boundary](https://doc.rust-lang.org/std/primitive.str.html#method.floor_char_boundary)
3. **UTF-16 code-unit caps: step back off a trailing high surrogate.** Before returning `str.slice(0, end)`, check whether `end > 0 && end < str.length` and `str.charCodeAt(end - 1)` is in `0xD800..0xDBFF`; if so, decrement `end` by 1. Avoid relying on `String.prototype.toWellFormed()` as a truncation step—it replaces a lone surrogate with `U+FFFD` rather than stepping cleanly to the boundary, though it remains useful as a final defensive sanitizer on untrusted input before JSON serialization. [MDN String.prototype.toWellFormed](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String/toWellFormed)
4. **User-facing previews and chat bridges: accumulate whole graphemes.** Use `new Intl.Segmenter(locale, { granularity: "grapheme" })` and append complete segments while `used + measure(segment) <= budget`, where `measure` matches the downstream transport's unit (UTF-8 bytes, UTF-16 code units, or grapheme count). [MDN Intl.Segmenter](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/Segmenter)

All three boundary algorithms (backward UTF-8 continuation scan, surrogate-aware UTF-16 stepping, and byte-budgeted `Intl.Segmenter` grapheme accumulation with suffix reservation) were verified locally in Node.js v24.23.0 against CJK, supplementary-plane emoji, and ZWJ family sequences; every output remained well-formed and within its declared budget.

Separating **limit accounting** (what the receiver measures) from **cut granularity** (UTF-8 scalar boundary for wire/tool buffers, grapheme cluster for human-visible text) eliminates an entire class of intermittent JSON, database, and chat-bridge failures that only surface when real multilingual or emoji output lands on an unlucky offset.
