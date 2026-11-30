---
date: "2026-11-30"
title: "Enter Is Not Always Enter: IME Composition, Send Keys and Shortcuts in Agent Chat Inputs"
description: "Why the Enter that confirms a Pinyin, Japanese or Korean candidate sends the message, and how to stop it across the web (isComposing, keyCode 229, Safari event order), Flutter (composing range, Shortcuts, macOS embedder), native macOS (marked text), Electron and mobile, with a per-key decision table, testing strategy and accessibility notes."
tags: ["research", "ime", "keyboard", "chat-ui", "flutter", "web", "macos", "accessibility", "ai-agents"]
---

## Executive Summary

Agent products are chat products, and chat products bind Enter to "send." For anyone typing Chinese, Japanese or Korean through an input method editor (IME), Enter has a second meaning: it commits the highlighted candidate. When both meanings fire on one key press, the user sends half-converted text such as `nihongo` instead of 日本語, and the next Enter sends an empty or duplicate message. The same collision hits Escape (cancel the candidate window, and also stop the agent or close the dialog), arrow keys (pick a candidate, and also scroll history), Tab and Backspace.

This bug class keeps coming back. Public trackers from recent months show it in agent composers, a Markdown comment widget, a design-system combo box, a desktop notes app and a Flutter shortcut binding. "Is the user composing?" is a different signal on each platform, and in Safari the signal can arrive in an order that makes the obvious check wrong.

Main conclusions:

- **On the web, check `event.isComposing || event.keyCode === 229` in every handler that acts on Enter, Escape, Tab or arrows.** The UI Events specification says the key that ends a composition carries `isComposing: true`; Safari has historically dispatched `compositionend` first, so that key arrives with `false`. MDN and Chrome's guidance both recommend the pair of checks. Hand-kept `compositionstart`/`compositionend` flags fail for the same ordering reason.
- **Safari is not a solved case.** WebKit shipped, then reverted, a "correct event ordering" change in 2026. Keep the fallback permanently.
- **Korean differs from Chinese and Japanese.** Chromium traces show a composing 229 Enter followed by a second, plain Enter. Swallow the first only.
- **Flutter on macOS also delivers the IME-consumed key to the framework.** Open issue #190525 shows an Enter shortcut firing on the Japanese commit Enter; a maintainer called it working as intended. Guard on `TextEditingValue.composing` yourself.
- **In AppKit, put send-on-Return in `doCommand(by:)`** (`insertNewline:`), not raw `keyDown`, and gate window-level handlers on `hasMarkedText()`.
- **Soft keyboards differ.** Android keyboards commonly report Enter as keyCode 229, so the desktop-Safari heuristic can disable send on phones. Do not bind Enter to send on touch devices.
- **You cannot automate a real IME everywhere.** Test the decision logic synthetically, use Chromium's DevTools Protocol for its real pipeline, and keep a manual checklist for real machines.

This article separates what a primary source says (specifications, MDN, Apple and Flutter documentation, bug trackers) from our own recommendation. Items we could not verify are listed in section 12.

## 1. The failure, step by step

A user types `nihongo` with a Japanese IME. The field shows underlined hiragana (the *composition*; *marked text* on macOS, the *composing region* in Flutter). The user presses Space to convert, sees candidate 日本語, and presses Enter to accept it. Two components want that keystroke: the IME, which uses Enter to commit, and the application, which uses Enter to send.

In browsers the application always receives the key. The UI Events specification requires that `keydown` and `keyup` "MUST still be sent" during a composition session and that they "MUST have the isComposing attribute set to true." A bare `if (e.key === "Enter") send()` therefore runs on the commit key. That is the whole bug.

The specified order for a keyboard-driven composition is: first `keydown` (`isComposing: false`, the key that starts it), `compositionstart`, `compositionupdate`, further key events with `true`, the final `keydown` (`true`, "the key event that exits the composition"), `compositionend`, then `keyup` (`false`). Real browsers differ:

| Environment | The confirming Enter | Source |
|---|---|---|
| UI Events spec | `keydown` with `isComposing: true`, then `compositionend` | W3C UI Events 3.6.5 |
| Chrome on macOS, Chinese or Japanese | `keydown` Enter, keyCode 229, `isComposing: true`; `compositionend` after | opencode PR #44826 (description) |
| Chrome on macOS, Korean | `Enter/229/true`, then a second `Enter/13/false` | OpenSearch UI PR #1878 (measured); memry PR #5821 (trace) |
| Chrome on Windows 10, Microsoft Korean IME | `Process/229/true`, then `Enter/13/false` | OpenSearch UI PR #1878 |
| Safari on macOS, old ordering | `compositionend` first; then `keydown` Enter, `isComposing: false`, usually keyCode 229 | WebKit 165004; assistant-ui #8319 |
| Safari 27 on macOS, Korean (one measurement) | single `Enter/13/false` after `compositionend` | OpenSearch UI PR #1878 |

Two points matter later. The Safari fingerprint (229 with `isComposing: false`) is common but not universal: one pull request reported keyCode 13 for the same event, and the Safari Korean measurement above shows 13. And in the Korean rows a plain Enter legitimately follows the composing one.

## 2. What the specifications say

**`isComposing`.** MDN: "returns a boolean value indicating if the event is fired within a composition session, i.e., after `compositionstart` and before `compositionend`." MDN marks it "Limited availability" (not Baseline).

**`keyCode` 229.** UI Events does not define `keyCode` values normatively. Its non-normative appendix (7.3.1) says: "If an Input Method Editor is processing key input and the event is keydown, return 229." MDN deprecates `keyCode`, yet its own `keydown` page uses it for this purpose and carries the note at the heart of this article: "`compositionstart` may fire after `keydown` when typing the first character that opens up the IME, and `compositionend` may fire before `keydown` when typing the last character that closes the IME. In these cases, `isComposing` is false even when the event is part of composition. However, `KeyboardEvent.keyCode` is still `229` in these cases."

**`key` is not authoritative.** The spec's IME section says keyboard events "cannot be used to determine the current state of the input method editor" and that "some key events, or their values, might be suppressed by the IME in use." Firefox reports `key: "Process"` for IME-handled keys (Mozilla bug 354358 and follow-ups), and the Windows Korean row above shows the same in Chrome. So `e.key === "Enter"` alone is too eager (it matches the commit) and too fragile (the commit key may not say "Enter").

**Firefox history.** Before Firefox 65 Firefox did not dispatch `keydown`/`keyup` during composition; since 65 they fire "to improve cross-browser compatibility for CJKT users" (MDN). The bug thread records that other browsers already did so and that WebKit developers believed sites would break otherwise. A comment there also recommends tracking text edits through `input` or `compositionupdate`, since voice and handwriting input methods fire no key events.

**Cancellation.** The spec says that if a `keydown` is canceled, composition events that would have followed "SHOULD not be dispatched," and that a canceled `compositionstart` ends the session. Calling `preventDefault()` on a composing key can therefore break the composition. Do not cancel keys you leave to the IME.

## 3. Web: the guard, and why Safari is special

### 3.1 The guard

Chrome's "Modern Web Guidance" article on IME-safe Enter-to-submit gives the pattern. Its advice: check `isComposing`, add `keyCode === 229` as the fallback, nest the 229 check under the Enter condition (mobile virtual keyboards can report 229 for ordinary typing), submit with `requestSubmit()`, keep a real submit button, and note that Cmd+Enter and Ctrl+Enter "do not conflict with IME confirmation keys." Its snippet calls `preventDefault()` before the composing check. We recommend the reverse, for the cancellation reason above:

```js
el.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  if (e.isComposing || e.keyCode === 229) return;  // leave the key to the IME, untouched
  if (e.shiftKey) return;                          // newline (textarea)
  e.preventDefault();
  send();
});
```

In React the synthetic keyboard event does not expose `isComposing`; read `e.nativeEvent.isComposing` (noted in a survey of merged IME fixes covering tag inputs, renames and autocompletes). React's `onChange` also fires on every composition update (facebook/react #3926, open since 2015), which can corrupt a composition if you transform the value.

### 3.2 Why a hand-written flag fails in Safari

WebKit bug 165004 ("The event order of keydown/keyup events and composition events are wrong on macOS," filed 2016-11-21 by Masayuki Nakano) is why: Safari dispatched `compositionend` before the keydown that ends the composition. A 2018 comment notes the spec says that keydown must carry `isComposing === true`, and concludes that checking keyCode 229 had become the only dependable detector. A flag cleared on `compositionend` is already false when the key arrives: "The root cause is the event order itself, so managing the composition events yourself doesn't get around it either" (one write-up).

Downstream trackers report the sequence `compositionstart`, `input` (`isComposing: true`), `compositionend`, `keydown` Enter with `keyCode: 229` and `isComposing: false` (assistant-ui #8319, September 2026). The Escape that cancels a composition behaves the same way: OpenSearch UI PR #1878 fixed combo boxes, modals, flyouts and popovers closing on it.

### 3.3 The state of the Safari fix

- **2026-04-08:** WebKit bug 311717, "Fix a regression and turn on correct composition event ordering by default." Bug 165004 was closed as a duplicate, with a commenter unable to reproduce on main.
- **2026-06-15:** bug 317127 disabled the behavior everywhere: "We've been getting too many regression reports."
- **2026-09-16:** bug 324380 reports that the "Correct key event ordering with composition events" feature flag does not affect macOS Web Apps added to the Dock, and that sites sending on Enter "may submit partially composed Chinese text." A 2026-10-16 comment reports a messaging site misbehaving in both Safari and the web app on a newer macOS: `compositionend`, then `keydown` Enter keyCode 229 `isComposing=false`, then `keyup` Enter keyCode 13. Guarding only `keydown` did not help that commenter's workaround; stopping propagation across keydown, keypress and keyup did.

Reading: do not assume the spec order in Safari or any WebKit view (WKWebView, Tauri on macOS). Keep the 229 fallback, and guard `keypress`/`keyup` listeners too.

### 3.4 Timestamp guards

Editors cannot rely on `isComposing`, so they add a time window after `compositionend`:

| Project | Mechanism |
|---|---|
| ProseMirror (`input.ts`) | On Safari, a keydown within 500 ms of `compositionEndedAt` is ignored once, then the timestamp resets so "pressing Enter a second time *should* insert a newline." Timestamps must be close, so a mouse-driven confirmation followed by a later Enter is not swallowed. |
| CodeMirror (`input.ts`) | Ignores keys while composing; on non-iOS Safari also ignores one key within 100 ms of `compositionend` while a "pending key" flag is set, then clears it. |
| Chrome's guidance | Record `event.timeStamp` at `compositionend`; skip Enter within 50 ms (Safari fires them "often within 5ms"; use the absolute difference and `timeStamp`, not `Date.now()`). |
| Application fixes | 30 ms (omnara, "a choice, not a measured constant"), 100 ms (opencode), 60 and 80 ms elsewhere. |

Window sizes ranging from 5 to 500 ms suggest none was measured against a population. Two design points hold across careful implementations. Make the guard *one-shot*, consumed when it fires, so the next deliberate Enter works. And prefer the stateless pair where it works: omnara replaced its timer with it before merging (November 3, 2026), and Sentry's composer fix (PR #125665) guards Safari confirmation "without swallowing a later submit." Add a timer only if you observe keyCode 13 in a real trace. Users also press Enter fast (confirm, confirm, send), so a debounce alone is not enough.

### 3.5 Rich-text editors and global guards

Editors that own the contenteditable (ProseMirror, CodeMirror, Lexical) track composition themselves, so wrapping them adds a second place where Enter is interpreted. ProseMirror issue #1190 (2021, closed September 2024 via prosemirror-view PR #97) shows the subtlety: in Safari with the Japanese IME, Enter after composition inserted a line break when stored marks were active, because Safari fires the `MutationObserver` before `keydown` and `compositionend`. assistant-ui #8319 notes Lexical's own Safari handling covers only Backspace, so the confirming Enter reaches `KEY_ENTER_COMMAND`; the fix (PR #8336) is the stateless pair. Intercept in the editor's DOM-event layer and do not cancel the event while composing.

Per-field checks drift. A desktop notes app (memry PR #5821, merged November 25, 2026) counted 143 renderer files with Enter or Escape handlers lacking a composition check and added one capture-phase `keydown` listener on `window` that stops composing events aimed at `<input>` and `<textarea>`, leaving contenteditable editors alone. Another project (thinkrail PR #879, merged November 2, 2026) used per-field helpers, a fix in the dialog and popover primitive (wrapping `onEscapeKeyDown`) and a source-scan test that fails when a file with a text field and a key handler skips the guard. The first buys coverage cheaply but can hide keys from shortcut code; the second is explicit but needs a drift check.

## 4. Mobile soft keyboards

On touch devices "Enter" is a button on a keyboard that is itself an IME.

- Android Chrome with Gboard is reported to deliver Enter as `keydown` keyCode 229 with `key: "Unidentified"`, the line break arriving as a `beforeinput` of type `insertLineBreak` or `insertParagraph`. A bug report (Froala #4546, closed as not planned) quotes Chromium's position as "Chrome will send key code 229 instead of 13, which is intentional behavior that Chrome doesn't intend to change"; we could not read the linked Chromium thread. The `beforeinput` detail comes from community reports.
- One project (imbue PR #1129, merged November 18, 2026) therefore dropped the 229 check, since "some Android on-screen keyboards are reported to give an ordinary Enter that code" and counting it "would stop Enter from sending on those phones." It accepts that "Safari and iOS can still send early."
- HTML `enterkeyhint` (MDN: baseline since November 2021) labels the virtual Enter key with `enter`, `done`, `go`, `next`, `search` or `send`.

Our recommendation, not a sourced rule: on touch-primary devices make Enter insert a newline, send with an on-screen button and use `enterkeyhint="enter"`. You then never interpret Enter, so the 229 conflict disappears. Keep Enter-to-send for hardware keyboards, with the 229 check inside the Enter branch. If you must send on a phone, also handle `beforeinput` `insertLineBreak` and deduplicate; Android Chrome has been reported to ignore `preventDefault` on a 229 `keydown`, so handling both events can send twice.

## 5. Flutter

`TextEditingValue.composing` is "the range of text that is still being composed"; `TextRange.empty` means "the text is not currently being composed." The docs add that it is also used for Latin autocorrect words and, on iOS 17+, inline predictions, so a valid range is not always a CJK conversion. For a send guard that is fine: while it is valid, Enter should not send.

### 5.1 Key events reach the framework first

`DefaultTextEditingShortcuts` documentation: "Shortcuts prevent text input fields from receiving their keystrokes as text input," because the engine first offers each keystroke to the framework as a raw key event, and "only unhandled keys go on to `SystemChannels.textInput`." That is what lets `Shortcuts` override platform bindings, and also what puts app shortcuts ahead of the IME. `KeyEventResult` gives the outcomes of a `Focus.onKeyEvent` handler: `handled` (not propagated further), `ignored` (propagates "even [to] non-Flutter ones") and `skipRemainingHandlers` (returned to the platform "to be propagated to text fields"). `RawKeyboard` is deprecated; use `HardwareKeyboard` and `KeyEvent`.

### 5.2 The macOS issue

Flutter issue #190525 (filed August 4, 2026; `platform-macos`, `a: text input`, found in 3.44) is the Flutter instance of this bug. The reporter binds Enter with `CallbackShortcuts` around a multi-line `TextField`, converts Japanese text and presses Enter: "The enter key both commits the conversion and fires the binding," and `Focus.onKeyEvent` also receives it. Impact: "In 'enter to send' chat UIs, Japanese, Chinese and Korean users send the message every time they confirm a conversion." The reporter says it does not happen on Windows, where IME-consumed keys arrive as `VK_PROCESSKEY` and never reach shortcuts, nor in native macOS apps, and suggests ignoring Enter while `controller.value.composing.isValid`.

Maintainers disagree:

- A text-input contributor (September 3) called it "more of a framework issue": the app's Enter binding overrides the macOS default `SingleActivator(enter): DoNothingAndStopPropagationTextIntent()`, the entry that normally sends the event back to the embedder and on to the IME. They suggested wrapping the field in `DefaultTextEditingShortcuts` and acknowledged "there probably should be an easier way to add shortcuts without breaking IME interactions."
- A member (October 19) said "This works as intended," conceded the platform divergence is not ideal, wrote "I don't think there's a good way to determine on macOS if IME has handled key event or not," and recommended `onEditingComplete`, which "does the right thing" when no candidate selection is active.

The proposed engine fix, PR #190538 ("[macOS] Offer key events to the IME before the framework while composing," open and "waiting for response" on November 12), sends key-downs to the text input system first while marked text exists and swallows the matching key-ups. Reviewers objected that keying off the composing region "feels like a heuristic/not-always-reliable"; another suggested always sending Enter and Escape straight to the text input plugin during composition.

Related: issue #85328 (2021), arrow keys moving the caret instead of choosing a Pinyin candidate on macOS, closed in July 2022 after the engine began sending editing intents; open iOS PR #193573 defers arrow keys to the IME while composing, where a reviewer noted some macOS Japanese IMEs "move cursor even if compositing. This doesn't seem like something we can fix in the framework." Flutter web had a variant (#136460: a key marked handled still reached the IME; fixed October 2023).

### 5.3 A defensible pattern

Do not rely on one layer. Read composition state when the key arrives and decline to claim the key:

```dart
// Sketch only; not compiled or run by us.
KeyEventResult onKey(FocusNode node, KeyEvent event) {
  if (event is! KeyDownEvent) return KeyEventResult.ignored;
  if (event.logicalKey != LogicalKeyboardKey.enter &&
      event.logicalKey != LogicalKeyboardKey.numpadEnter) {
    return KeyEventResult.ignored;
  }
  if (controller.value.composing.isValid) return KeyEventResult.ignored; // IME owns it
  if (HardwareKeyboard.instance.isShiftPressed) return KeyEventResult.ignored; // newline
  send();
  return KeyEventResult.handled;
}
```

Attach it with `Focus(onKeyEvent: ...)` (or the same early return inside a `CallbackShortcuts` callback or `Action`). Returning `ignored` lets the event continue to the platform text input. The check happens at key-down; on macOS the framework sees the key before the commit, so the range is still valid. Apply the same guard to Escape and arrow-key history; the thread says nobody can tell on macOS whether the IME consumed an Escape.

## 6. Native macOS (AppKit)

Apple documents `NSTextInputClient` as "a set of methods that text views need to implement to interact properly with the text input management system." `hasMarkedText()` "returns a Boolean value indicating whether the receiver has marked text"; `unmarkText()` "should accept the marked text as if it had been inserted normally." `interpretKeyEvents(_:)` "sends the character input... to the system input manager for interpretation as text to insert or commands to perform," and the input manager answers with `insertText` and `doCommand(by:)`. `NSTextInputContext.handleEvent(_:)` reports whether the system consumed the event.

Our reading of that contract (the pages do not state it as a rule): do not decide on Return in `keyDown(with:)`. Pass the event to the input system first. Plain Return with no composition arrives as the `insertNewline:` command via `doCommand(by:)`; a Return the IME uses to commit arrives as `insertText`/`unmarkText`. Put send-on-Return in the `insertNewline:` handler and test Shift+Return in `keyDown` before interpretation for a literal newline.

Window- and app-level handlers are where native apps still break. Telegram's macOS client (issue #458, November 20, 2026, open) reports window-level arrow handlers running before the responder chain, so the candidate window never sees the arrows. The proposed guard checks whether `window.firstResponder` is an `NSTextInputClient` with `hasMarkedText()` and, if so, passes the event on; the issue says an earlier PR fixed Return the same way. This is the AppKit analogue of the web's global capture guard.

## 7. Electron and web views

Electron renders with Chromium, so the web guard and the Chromium traces in section 1 apply. Electron's main-process `before-input-event` exposes `isComposing` ("Equivalent to KeyboardEvent.isComposing"), and `event.preventDefault()` there "will prevent the page keydown/keyup events and the menu shortcuts," so main-process shortcuts should check `input.isComposing` first. The structure has no keyCode, so it cannot catch a Safari-style late key; we saw no such case in Chromium traces.

A webview on macOS (WKWebView, Tauri) inherits WebKit's order: omnara PR #541 says the bug "also affects WKWebView-based apps," and memry kept a follow-up WebKit test where Enter arrives as 229 after `compositionend` (#5830). Embedded terminals are special: thinkrail left its terminal's existing 229 handling alone, so review them separately.

## 8. What each key should do

This is our recommendation, built from the specification and the cases above. "Composing" means `isComposing` or `keyCode === 229` (web), a valid `composing` range (Flutter) or `hasMarkedText()` (AppKit). Rule: while composing, the application does nothing and cancels nothing.

| Key | Composing | Not composing |
|---|---|---|
| Enter | Nothing; no `preventDefault`. | Send (Enter-sends mode) or newline (Cmd/Ctrl+Enter-sends mode). |
| Plain Enter after a Korean commit | It is a real Enter: act on it. | Normal. |
| Shift+Enter | Nothing; the IME handles it. | Newline. |
| Cmd/Ctrl+Enter | Nothing (precaution; Chrome's guide says no check is needed). | Send. |
| Escape | Nothing; the IME cancels its candidate. Do not stop the agent, close the dialog or clear the draft. | Stop generation, then close popover, then clear. |
| Up / Down | Nothing; they move through candidates. | Move the caret; recall history only on the first or last line or an empty field. |
| Left / Right | Nothing; some IMEs move inside the composing region. | Move the caret. |
| Tab, Backspace, Space | Nothing. | Accept suggestion or move focus; edit; type. |
| Single-key shortcuts (`/`, `?`) | Never fire inside text inputs (section 10). | Same. |

Escape matters more in agent products than in chat, because it often means "stop the run." One public report (opencode #62290, closed November 6, 2026) has a macOS Pinyin user dismissing the candidate window with Escape and also stopping the agent, with no setting to change it. An Up-arrow history rule needs a caret condition even outside composition, or it replaces a multi-line draft.

## 9. Newline conventions and the send key

Chat products have converged on Enter to send and Shift+Enter for a newline. Third-party guides describe Slack the same way, with a preference that makes Enter start a new line and Cmd/Ctrl+Enter send (we could not open a Slack help page to confirm). Sentry's recent comment composer (PR #125665) takes the same shape: Enter submits, Shift+Enter inserts a line break, Ctrl/Cmd+Enter also submits, and IME composition is checked before the form's key handler.

For an agent product a setting is more justified than in human chat. Prompts are longer and more often multi-line (logs, code), so accidental sends are expensive, and CJK users hit the composition collision most. A Claude Code user (#8455, September 2025) described the expected behavior as "as in Slack, Discord, and Teams": first Enter confirms the conversion, second sends. Another request in that tracker (#89673; we read the title only) asks for a desktop option making Enter a newline and Ctrl+Enter submit. Offer *Enter sends* and *Cmd/Ctrl+Enter sends, Enter inserts a newline*, and show the active mapping next to the input.

## 10. Testing and accessibility

### 10.1 Testing

You cannot reliably drive a real IME from CI, so split the problem.

**Synthetic tests.** Extract the decision into a pure function over a small structure (`key`, `keyCode`, `isComposing`, modifiers, `msSinceCompositionEnd`) returning send, newline, ignore or pass-through, and test the whole table in section 8, including the Safari fingerprint (`isComposing: false`, `keyCode: 229`) and the Korean double Enter. `KeyboardEventInit` accepts `isComposing`, so a synthetic `keydown` can carry it; define legacy `keyCode` explicitly. Dispatch `compositionstart`/`update`/`end` yourself to test one-shot flags. In Flutter, `TestTextInput.updateEditingValue` ("Simulates the user changing the TextEditingValue") can set a non-empty `composing` range, then send Enter and assert nothing was sent; its docs warn it can confuse a real IME connection, so keep it in widget tests. Synthetic tests prove your logic for the shapes you modeled, not that browsers produce them: the Safari bug is exactly where hand-dispatched events pass and reality fails.

**Chromium's real pipeline.** The DevTools Protocol has `Input.imeSetComposition` ("sets the current candidate text for IME," experimental) and `Input.insertText` ("emulates inserting text that doesn't come from a key press, for example an emoji keyboard or an IME"). Community harnesses use `imeSetComposition` then `insertText` through a CDP session so Chromium produces the real event order; we did not run this. It covers Chromium only. Playwright has no IME API: its feature request (#5777) was closed as not planned on October 31, 2026, the maintainer noting this "doesn't mean the request is wrong." Firefox and WebKit have no standard hook.

**Manual checklist on real hardware**, before releases touching the composer; record OS, browser and IME versions, since ordering changed by version:

1. macOS Safari (plus any WKWebView build or Dock web app) with Pinyin and Japanese: type, convert with Space, Enter. Expect commit without sending; a second Enter sends.
2. macOS Chrome with Pinyin, Japanese and Korean (Korean: syllable then Enter; behavior must match the product decision and lose no text).
3. Windows Chrome or Edge with Microsoft Pinyin, Japanese and Korean; Firefox on both desktop systems.
4. Flutter macOS and web builds with Japanese and Pinyin; Windows for comparison.
5. Android Chrome with Gboard and a Chinese keyboard; iOS Safari with Pinyin. Enter must act exactly once.
6. Everywhere: Escape in a candidate window (must not stop the agent), arrows through candidates, Backspace, Shift+Enter, rapid Enter-Enter, and mouse-picking a candidate then Enter (the next Enter must work; this catches timers that swallow too much).

### 10.2 Accessibility

- **Keep a visible, labeled Send button.** Chrome's guide: keyboard shortcuts "must not replace native form submit paths." This also serves voice, switch and screen-reader users.
- **Single-key shortcuts must not fire inside text.** WCAG 2.1 SC 2.1.4 (Level A) requires character-only shortcuts to be turnable off, remappable with a non-printable key, or "only active when that component has focus." Enter-to-send in a focused composer meets the focus condition; a global `/` or `?` firing while the user types does not, and IMEs use those characters too.
- **Do not detect text through key events.** Dictation, handwriting and some IMEs produce text without them; read `beforeinput`/`input`.
- **Let users choose the send key** and show the mapping. It helps IME users, people with tremor who hit Enter by accident, and anyone composing long prompts.
- **Confirm sends to screen readers** with a polite live region ("Message sent"); stay silent when Enter merely commits a candidate. (Our recommendation.)

## 11. Recommendations for an agent chat product

1. **One composition check per platform, called first in every key handler.** Web: `isComposing || keyCode === 229`. Flutter: a valid `composing` range. AppKit: `hasMarkedText()`, or send-on-Return in `doCommand(by:)`. The public record shows missed spots in autocompletes, renames, popovers and dialog Escape; centralize the check (a shared helper plus a drift test, or a global capture guard).
2. **Cover Escape, Tab, arrows and Backspace, not only Enter.** In agent products Escape usually stops the run, so a missed guard costs more than an early send.
3. **Never `preventDefault()` or return "handled" for a key you leave to the IME.** Check composition first, then cancel the default for a true send.
4. **Keep the 229 fallback permanently for Safari and every WebKit view and re-test per OS version.** Add a short, one-shot timestamp window only if you see keyCode 13 in a real trace.
5. **Decide Korean on purpose.** Choose what the plain Enter after a Hangul commit does and test it.
6. **Make the send key a setting, show it, keep a Send button.** Default to Enter-sends on desktop and a newline Enter on touch devices.
7. **In Flutter, guard at the call site** (`Focus.onKeyEvent` or an `Action`) until issues #190525 and #190538 settle, and add a widget test with `TestTextInput.updateEditingValue`.
8. **Share one written table (section 8) and one manual checklist across web, mobile and desktop clients**, and regress all three when one changes.
9. **Test logic synthetically and reality manually**, and record versions.
10. **Make send undoable where you can.** An accidental send in an agent product starts work; an undo or edit-and-resend path limits the damage while platform bugs remain.

## 12. What we could not verify

- **Chromium's stance on Android Enter as keyCode 229:** relied on a bug report quoting a Chromium comment; the thread was not readable. The Gboard `beforeinput` sequence is from community reports.
- **Safari in shipping builds after October 2026:** WebKit's tracker shows a fix landed and was disabled, and a later report says it misses web apps. We tested no Safari release; keyCode 229 versus 13 for the late Enter differs between reports.
- **Korean conventions:** we have measured Chromium traces on two operating systems but no source for what users expect in every chat product, so the Korean row is a product decision.
- **ChatGPT, Slack and Discord:** no primary source found for their IME handling; they appear in trackers only as apps users cite as getting it right. Slack's Enter preference comes from third-party guides.
- **Return during composition in AppKit:** the Apple pages define the methods and routing but do not state when `insertNewline:` is delivered; that is our reading.
- **CDP composition:** we read the protocol definitions; the claim that `imeSetComposition` plus `insertText` reproduces the real event order comes from community harnesses.
- **Flutter on Windows and Linux:** the claim that IME-consumed keys never reach `Shortcuts` on Windows comes from the issue reporter and PR description. We ran no Flutter code; the Dart sketch is untested.
- **Fix contents** for VS Code #336899 (closed November 25, 2026, no linked PR on the page) and opencode's Escape issue #62290 (closed via #62318): status read, code not.

## References

Specifications and platform documentation

- W3C UI Events (3.5.1.1, 3.6.4, 3.6.5, 4.3.3, 7.3.1): https://www.w3.org/TR/uievents/
- MDN `isComposing`: https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/isComposing
- MDN `keydown` event: https://developer.mozilla.org/en-US/docs/Web/API/Element/keydown_event
- MDN `keyCode`: https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/keyCode
- MDN `enterkeyhint`: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes/enterkeyhint
- Chrome for Developers, IME-safe enter-to-submit: https://developer.chrome.com/docs/modern-web-guidance/guides/forms/ime-safe-enter-submit
- Apple `NSTextInputClient`: https://developer.apple.com/documentation/appkit/nstextinputclient ; `hasMarkedText()`: https://developer.apple.com/documentation/appkit/nstextinputclient/hasmarkedtext() ; `interpretKeyEvents(_:)`: https://developer.apple.com/documentation/appkit/nsresponder/interpretkeyevents(_:)
- Flutter `TextEditingValue.composing`: https://api.flutter.dev/flutter/services/TextEditingValue/composing.html ; `DefaultTextEditingShortcuts`: https://api.flutter.dev/flutter/widgets/DefaultTextEditingShortcuts-class.html ; `KeyEventResult`: https://api.flutter.dev/flutter/widgets/KeyEventResult.html ; `TestTextInput.updateEditingValue`: https://api.flutter.dev/flutter/flutter_test/TestTextInput/updateEditingValue.html
- Electron `before-input-event`: https://github.com/electron/electron/blob/main/docs/api/web-contents.md
- Chrome DevTools Protocol, Input domain: https://chromedevtools.github.io/devtools-protocol/tot/Input/
- WCAG 2.1 SC 2.1.4: https://www.w3.org/WAI/WCAG21/Understanding/character-key-shortcuts.html

Browser bug trackers

- WebKit: https://bugs.webkit.org/show_bug.cgi?id=165004 , https://bugs.webkit.org/show_bug.cgi?id=311717 , https://bugs.webkit.org/show_bug.cgi?id=317127 , https://bugs.webkit.org/show_bug.cgi?id=324380
- Mozilla 354358: https://bugzilla.mozilla.org/show_bug.cgi?id=354358

Flutter

- https://github.com/flutter/flutter/issues/190525 , https://github.com/flutter/flutter/pull/190538 , https://github.com/flutter/flutter/issues/85328 , https://github.com/flutter/flutter/pull/193573 , https://github.com/flutter/flutter/issues/136460

Editors, libraries and tooling

- https://github.com/ProseMirror/prosemirror-view/blob/master/src/input.ts , https://github.com/ProseMirror/prosemirror/issues/1190
- https://github.com/codemirror/view/blob/main/src/input.ts
- https://github.com/facebook/react/issues/3926
- https://github.com/assistant-ui/assistant-ui/issues/8319
- https://github.com/microsoft/playwright/issues/5777
- Survey of merged IME fixes: https://dev.to/mahirhir/15-merged-ime-fixes-the-recurring-ways-japanese-typing-breaks-web-apps-55no
- Write-up on isComposing and keyCode 229: https://azukiazusa.dev/en/blog/ime-enter-submit/

Products and applications

- Claude Code: https://github.com/anthropics/claude-code/issues/8455
- VS Code: https://github.com/microsoft/vscode/issues/336899
- OpenSearch UI: https://github.com/opensearch-project/oui/pull/1878
- Sentry: https://github.com/getsentry/sentry/pull/125665
- omnara: https://github.com/omnara-ai/omnara/pull/541
- opencode: https://github.com/anomalyco/opencode/pull/44826 , https://github.com/anomalyco/opencode/issues/62290
- memry: https://github.com/memrynote/memry/pull/5821
- thinkrail: https://github.com/JetBrains/thinkrail/pull/879
- imbue: https://github.com/imbue-ai/default-workspace-template/pull/1129
- Telegram macOS: https://github.com/TelegramMessenger/telegram-macos/issues/458
- Froala: https://github.com/froala/wysiwyg-editor/issues/4546
