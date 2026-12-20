---
date: "2026-12-20"
title: "Accessibility-Tree Grounding, Coordinate Normalization, and Deterministic Safety Gates in Desktop GUI Agents"
description: "A systems-level engineering analysis of hybrid OS accessibility-tree and vision grounding, cross-platform DPI and backend coordinate contracts, stale-reference invalidation, and fail-closed pre-execution safety gates with local kill switches for desktop GUI agents."
tags: ["research", "ai-agents", "gui-agents", "accessibility", "security", "desktop-automation"]
---

## Executive Summary

Desktop Graphical User Interface (GUI) agents—models that observe a live operating system and drive arbitrary applications through pointer, keyboard, or semantic UI actions—have moved rapidly from research prototypes to production workflows. Yet the gap between a benchmark demo and a reliable, safe production desktop agent is rarely a model-intelligence problem alone; it is an **OS systems engineering problem** spanning observation fidelity, display geometry, UI state churn, and untrusted-input security (**Inference**).

- **Pure vision-only grounding is fragile and expensive in production, while pure accessibility-tree grounding has blind spots.** On the OSWorld benchmark of 369 real desktop tasks across Ubuntu, Windows, and macOS, humans achieved over 72.36% task completion while the initial best multimodal model scored 12.24%, struggling primarily with GUI grounding and operational knowledge (**Verified**, [OSWorld Paper](https://arxiv.org/abs/2404.07972), [OSWorld Repo](https://github.com/xlang-ai/OSWorld)). Native accessibility trees solve text extraction, semantic roles, and off-screen widget discovery at a fraction of image-token cost, but break on lazily initialized Electron/Chromium renderers, custom-drawn canvases, and deeply nested virtualized DOMs—making **hybrid AX + vision grounding** the production standard (**Verified**, [Microsoft UFO2](https://arxiv.org/abs/2504.14603); **Inference**).
- **Cross-platform OS accessibility and input APIs enforce fundamentally different privilege and coordinate contracts.** macOS splits observation (`AXUIElement`) and input synthesis (`CGEvent`) across TCC Accessibility and Screen Recording permissions, logical-point frames vs. Retina `backingScaleFactor`, and `EnableSecureEventInput` keyboard-interception locks (**Verified**, [Apple AXUIElement](https://developer.apple.com/documentation/applicationservices/axuielement), [Apple CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent), [Apple backingScaleFactor](https://developer.apple.com/documentation/appkit/nsscreen/backingscalefactor)). Windows UI Automation (UIA) exposes semantic Control Patterns (`InvokePattern`, `ValuePattern`) and reports **physical screen coordinates**, requires `PerMonitorV2` DPI awareness to keep sibling Win32 APIs aligned, normalizes `SendInput` absolute pointer coordinates to `0–65535`, and enforces User Interface Privilege Isolation (UIPI) constrained by launch integrity level and administrator membership (**Verified**, [Microsoft UIA Control Patterns](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview), [Microsoft UIA Screen Scaling](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-screenscaling), [Microsoft MOUSEINPUT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput), [Microsoft UIA Security Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview)). Linux on Wayland intentionally prohibits global window coordinates and mediates authorized input synthesis through `xdg-desktop-portal` `RemoteDesktop` (using either `ConnectToEIS` / `libei` regions or D-Bus `Notify*` stream-local logical coordinates) (**Verified**, [Wayland Architecture](https://wayland.freedesktop.org/architecture.html), [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [libei Docs](https://libinput.pages.freedesktop.org/libei/)).
- **Mixed-DPI displays, capture transforms, and asynchronous UI shifts turn unvalidated coordinate replay into a misclick hazard.** Desktop agents translate from downscaled/cropped/letterboxed Vision-Language Model (VLM) image coordinates back through capture space into each backend's native input coordinate contract, rejecting out-of-bounds, non-finite, or stale display mappings rather than clamping them (**Verified**, [Anthropic Computer Use Docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool); **Inference**). Pairing ephemeral snapshot-scoped element indices (`#N`) and monotonic epochs with live target/focus revalidation—including immediately after human confirmation—mitigates stale clicks after toast notifications, dialog popups, or scroll shifts (**Inference**).
- **Prompted safety cannot defend desktop agents against indirect prompt injection; fail-closed local gates, isolated confirmation, and local kill switches are mandatory.** The OS-Harm benchmark (150 safety tasks built on OSWorld) demonstrated that frontier models remain vulnerable to static prompt injections embedded in emails, browsers, and editors, and occasionally perform unsafe actions (**Verified**, [OS-Harm Paper](https://arxiv.org/abs/2506.14866)). Production agents must enforce default-deny app/action policies outside the LLM, redact or withhold secrets across both AX and screenshots, isolate human confirmation from every agent actuator with one-use nonces, and fail closed when the trusted kill-switch mechanism is unavailable (**Inference**).

**Evidence labels.** **Verified** denotes OS API semantics, security boundaries, benchmark designs, or documented framework architectures confirmed directly against official vendor documentation, peer-reviewed/arXiv papers, or public repositories cited inline. **Inference** denotes architectural synthesis, failure-mode modeling, coordinate math, and production engineering recommendations derived from those mechanisms.

---

## 1. Why Pure Vision Fails in Production Desktop Automation—and Where Accessibility Trees Break

### 1.1 The Limits of Vision-Only Grounding

Early computer-use prototypes treated the desktop as a pure pixel stream: capture a full-screen PNG, send it to a VLM, and parse `(x, y)` click coordinates from the model's response. While visually intuitive, pure vision-only grounding hits five structural bottlenecks in production (**Inference**):

1. **Token cost and prefill latency.** A single desktop screenshot consumes roughly 1,000–2,000+ vision tokens depending on resolution tiling. Over a 30-step workflow, appending full-resolution screenshots every turn inflates prompt length and time-to-first-token, forcing aggressive downscaling that degrades small-target legibility (**Inference**).
2. **Coordinate precision on dense UIs.** Toolbars, spreadsheet cells, IDE gutters, and compact 12px icon buttons leave only a 4–8 pixel margin of error. On OSWorld's 369 real-world desktop tasks, GUI grounding errors—knowing *what* to click conceptually but missing the exact pixel target—were a primary contributor to the gap between human performance (72.36%) and early multimodal baselines (12.24%) (**Verified**, [OSWorld Paper](https://arxiv.org/abs/2404.07972)).
3. **Invisible, occluded, and off-screen state.** Screenshots capture only the topmost painted pixels. They cannot reveal whether a button is disabled versus merely styled in muted gray, whether a long scrollable list contains a matching row three screens down, or what exact unclipped string sits inside a truncated 200px table cell (**Inference**).
4. **Error-prone OCR on exact identifiers.** Copying UUIDs, file paths, terminal hashes, or account numbers from compressed screenshots invites single-character transcription errors (`l` vs. `1`, `0` vs. `O`), whereas reading the control's native string attribute is lossless (**Inference**).
5. **No semantic action affordances.** Pixels tell an agent where a widget is drawn, not whether it supports direct programmatic invocation, value assignment, or scroll-into-view without moving the physical cursor (**Inference**).

### 1.2 Where OS Accessibility Trees Fail

OS accessibility trees—originally built for screen readers, magnifiers, and switch controls—expose a structured hierarchy of roles, titles, values, states, bounding rectangles, and semantic actions. However, relying *exclusively* on accessibility trees fails just as decisively on modern desktops (**Inference**):

- **Lazy accessibility activation in Electron and Chromium apps.** Electron automatically enables accessibility features when system assistive technology (such as VoiceOver on macOS or JAWS on Windows) is active, and also supports manual activation via `app.setAccessibilitySupportEnabled(true)` or third-party `AXManualAccessibility` on macOS (**Verified**, [Electron Accessibility Docs](https://www.electronjs.org/docs/latest/tutorial/accessibility)). When neither system assistive technology nor manual activation is active, Electron/Chromium windows can expose incomplete or unpopulated web-content subtrees depending on app version and state (**Inference**).
- **Custom-drawn canvases, WebGL, and remote desktops.** Design tools (Figma), HTML5 `<canvas>` editors, PDF viewers rendered as bitmaps, games, Citrix/RDP windows, and poorly authored custom widgets expose a single opaque `AXGroup` or `Pane` node with zero child semantics (**Inference**).
- **Tree explosion and IPC timeouts.** A complex browser tab (such as a large SaaS spreadsheet or multi-pane web IDE) can contain 10,000–50,000+ accessibility nodes. Walking the entire tree synchronously over cross-process IPC (`AXUIElement` Mach messages, Windows UIA COM calls, or Linux D-Bus calls) can stall for several seconds, trigger per-call IPC timeouts, or overflow the LLM's context window if serialized unpruned (**Inference**).
- **Virtualized lists and stale geometry.** Frameworks like React Window, macOS `NSTableView`, and WPF `VirtualizingStackPanel` instantiate accessibility children only for rows currently near the viewport, and misbehaving apps occasionally report zero-sized or stale bounding rectangles for off-screen or animated elements (**Inference**).

### 1.3 Hybrid AX + Vision Grounding

Production desktop agents converge on **hybrid grounding**: use the OS accessibility tree as the primary source of semantic truth, lossless text, and deterministic bounding boxes, and fuse it with targeted screenshots (or vision-based control detection) whenever the AX tree is sparse, opaque, or visually ambiguous (**Inference**). Microsoft Research's **UFO2** demonstrates this pattern at OS scale by combining Windows UI Automation (UIA) with vision-based control detection and a unified GUI–API action layer across more than 20 real-world Windows applications (**Verified**, [Microsoft UFO2](https://arxiv.org/abs/2504.14603), [microsoft/UFO](https://github.com/microsoft/UFO)).

Comparing the three grounding paradigms across operational dimensions (**Inference**):

- **Token cost per step:** Vision-only grounding incurs high cost (full-screen image tiles every turn); AX-only grounding is low (pruned interactive element table); hybrid AX + vision stays low-to-moderate by defaulting to the AX table and attaching low-resolution frames or local crops only when needed.
- **Exact text & value reading:** Vision-only depends on OCR and is error-prone on hashes and URLs; AX-only reads lossless native string attributes; hybrid uses lossless AX reads by default with OCR fallback for canvas or bitmap text.
- **Canvas / WebGL / custom UI:** Vision-only handles these natively; AX-only is blind (seeing a single opaque container); hybrid switches to vision fallback whenever AX leaf density is low or the target region is opaque.
- **Semantic state (enabled, checked, password):** Vision-only infers state visually and unreliably; AX-only reads explicit OS-reported attributes; hybrid combines explicit OS attributes with visual confirmation when needed.
- **Action execution path:** Vision-only is limited to synthetic mouse and keyboard input; AX-only relies on semantic `AXAction` or UIA Control Patterns; hybrid prefers semantic invocation and falls back to calibrated pointer/keyboard synthesis when controls ignore semantic actions.
- **Primary failure mode:** Vision-only suffers from misclicks, resolution loss, and token bloat; AX-only suffers from unactivated Electron trees, IPC stalls, and opaque canvases; hybrid requires strict coordinate-contract alignment and tree-pruning discipline.

---

## 2. Cross-Platform OS Accessibility Internals and Security Boundaries

A cross-platform desktop agent cannot treat macOS, Windows, and Linux as interchangeable wrappers around "get tree" and "click `(x, y)`." Each operating system enforces distinct permission gates, coordinate contracts, and IPC failure modes (**Inference**).

### 2.1 macOS: AXUIElement, CGEvent, TCC, and Secure Input

On macOS, structural inspection runs through the Accessibility API (`AXUIElement` in `ApplicationServices`), while low-level hardware input synthesis runs through Quartz Event Services (`CGEvent` in `CoreGraphics`) (**Verified**, [Apple AXUIElement](https://developer.apple.com/documentation/applicationservices/axuielement), [Apple CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent)).

- **Two separate TCC permissions.** Transparency, Consent, and Control (TCC) gates Accessibility (`AXUIElement` inspection + `CGEvent` posting) separately from Screen Recording (checked via `CGPreflightScreenCaptureAccess`) (**Verified**, [Apple CGPreflightScreenCaptureAccess](https://developer.apple.com/documentation/coregraphics/cgpreflightscreencaptureaccess())). An agent granted Accessibility but denied Screen Recording receives redacted desktop captures (showing only wallpaper and its own windows) while still being able to read AX trees (**Inference**).
- **Waking up Electron and Chromium (`AXManualAccessibility`).** Electron enables accessibility automatically when assistive technology such as VoiceOver is active, and allows third-party macOS clients to toggle it by setting the boolean `AXManualAccessibility` attribute to `true` on the target application's `AXUIElement` (`AXUIElementCreateApplication(pid)`), or internally via `app.setAccessibilitySupportEnabled(true)` (**Verified**, [Electron Accessibility Docs](https://www.electronjs.org/docs/latest/tutorial/accessibility)). Chrome exposes `AXEnhancedUserInterface` analogously. In practice, web-content subtrees may populate asynchronously after toggling—requiring bounded retry/backoff against the **application's `AXUIElement` (application identity)** rather than a renderer subprocess PID—and must be re-applied if the target application restarts (**Inference**).
- **Semantic actions vs. synthetic pointer events.** `AXUIElementPerformAction` (e.g., `AXPress`, `AXConfirm`, `AXShowMenu`) can activate controls without hijacking the physical cursor or even bringing a window to the front—ideal for background-friendly execution. However, many web/Electron controls ignore `AXPress` or attach listeners exclusively to pointer-down/pointer-up sequences, forcing a fallback to `CGEvent` mouse clicks (**Inference**).
- **Logical points vs. Retina pixels.** `AXFrame` and `CGEvent` locations operate in **global logical points** (origin at top-left of the primary display in Quartz coordinates), whereas raw screenshots captured from a Retina display are in **physical pixels** scaled by `NSScreen.backingScaleFactor` (typically `2.0`) (**Verified**, [Apple backingScaleFactor](https://developer.apple.com/documentation/appkit/nsscreen/backingscalefactor)). Mixing the two causes clicks to land at `(x/2, y/2)`.
- **Password fields vs. Secure Input event interception.** Password fields expose subrole `kAXSecureTextFieldSubrole` (`AXSecureTextField`), and macOS restricts reading their `AXValue` (**Verified**, [Apple kAXSecureTextFieldSubrole](https://developer.apple.com/documentation/applicationservices/kaxsecuretextfieldsubrole)). Separately, when an application or password manager enables `EnableSecureEventInput`, macOS blocks other processes' event taps/monitors from intercepting keyboard events globally—this is a **keyboard event-interception boundary**, not application-wide secret detection: it neither tags non-password fields nor prevents screenshots from capturing visible secrets on screen (**Inference**).

### 2.2 Windows: UI Automation (UIA), Control Patterns, DPI, and UIPI

Windows exposes desktop accessibility through **Microsoft UI Automation (UIA)**, a COM-based client/provider architecture with richer semantic contracts than raw Win32 window handles (**Verified**, [Microsoft UIA Control Patterns](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview)).

- **Control Patterns over raw clicks.** Rather than hardcoding behavior by control class name, UIA models capabilities through **Control Patterns**: `InvokePattern.Invoke()` triggers stateless actions (buttons, menu items), `ValuePattern.SetValue()` writes text directly into inputs, `SelectionItemPattern` selects list items, and `ScrollPattern` navigates virtualized containers (**Verified**, [Microsoft UIA Control Patterns](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview)).
- **Sensitive field detection.** UIA elements expose `UIA_IsPasswordPropertyId` (`IsPassword`), allowing an agent's safety layer to identify password-flagged fields before inspecting or typing into them (**Verified**, [Microsoft UIA Element Properties](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-automation-element-propids)).
- **Physical UIA coordinates, `PerMonitorV2`, and `SendInput` normalization.** Microsoft UI Automation does **not** use logical coordinates: `CurrentBoundingRectangle`, `CachedBoundingRectangle`, `GetClickablePoint`, and `ElementFromPoint` always report or accept **physical screen coordinates**, even when other Win32 functions (such as `GetCursorPos` or non-DPI-aware window queries) return virtualized logical coordinates (**Verified**, [Microsoft UIA Screen Scaling](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-screenscaling)). On mixed-DPI multi-monitor setups (e.g., a 150% laptop screen beside a 100% external monitor), a DPI-unaware or System-DPI-aware host process mixes virtualized Win32 coordinates with physical UIA rectangles and miscomputes positions; declaring `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2` (and using physical cursor APIs such as `GetPhysicalCursorPos`) keeps the host's coordinate queries aligned with UIA (**Verified**, [Microsoft DPI Awareness Context](https://learn.microsoft.com/en-us/windows/win32/hidpi/dpi-awareness-context), [Microsoft UIA Screen Scaling](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-screenscaling)). Separately, `SendInput` absolute mouse motion (`MOUSEINPUT` with `MOUSEEVENTF_ABSOLUTE`) does not accept raw pixel coordinates: `dx` and `dy` must be normalized integers in `[0, 65535]`, mapping to the primary monitor by default or across the entire virtual desktop when `MOUSEEVENTF_VIRTUALDESK` is set (**Verified**, [Microsoft MOUSEINPUT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput)).
- **UIPI, `uiAccess`, and launch integrity level.** Under User Account Control (UAC), **User Interface Privilege Isolation (UIPI)** prevents a medium-integrity automation process from injecting input into or driving UIA controls of an elevated ("high" integrity level) window (**Verified**, [Microsoft UIA Security Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview)). Setting `uiAccess="true"` in the manifest, signing the executable with a trusted certificate, and installing it in a protected directory (such as `\Program Files\`) are necessary conditions, **but they do not by themselves grant access to elevated windows**: launch integrity and administrator membership also govern access. A `uiAccess` application launched by a non-administrator starts at `medium+` IL and still cannot access `high` IL elevated UI; only when launched by a user with administrator privileges does it start at `high` IL and match the elevated window's integrity level (**Verified**, [Microsoft UIA Security Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview)).

### 2.3 Linux: AT-SPI2, Wayland Isolation, and xdg-desktop-portal

Linux desktop automation sits across a sharp architectural divide between legacy **X11** and modern **Wayland**.

- **Wayland's security fence breaks global coordinate snooping.** Unlike X11—where any client can query root-window geometry, read global cursor coordinates, and inject events via `XTest`—Wayland isolates clients so that applications do not know their own global screen position and cannot inspect sibling windows; only the compositor holds global layout state (**Verified**, [Wayland Architecture](https://wayland.freedesktop.org/architecture.html)). As a result, traditional **AT-SPI2** global screen-coordinate queries (`get_extents` in screen space or `get_accessible_at_point`) degrade or fail on pure Wayland compositors unless the compositor provides a privileged accessibility bridge (**Inference**).
- **Authorized input synthesis via `xdg-desktop-portal` (`Notify*` or `libei`/EIS).** On modern Wayland desktops (GNOME/Mutter, KDE Plasma), input synthesis is mediated through the D-Bus `org.freedesktop.portal.RemoteDesktop` interface: the agent calls `CreateSession`, `SelectDevices` (keyboard/pointer/touchscreen bitmask), and `Start` (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html)). An initial `Start` presents a compositor-owned user consent dialog, whereas sessions persisted via `persist_mode` and `restore_token` in `SelectDevices` can be restored without necessarily showing a fresh consent prompt (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html)). Once started, the portal supports **two input methods**:
  1. **EIS (`ConnectToEIS`, recommended when supported):** obtains a Unix socket file descriptor for a **`libei` / `libeis`** sender context so low-latency input events flow directly to the compositor (availability depends on portal/compositor capability and version; once connected, D-Bus `Notify*` methods must not be used). Absolute pointer devices in `libei` advertise explicit rectangular **regions** (`struct ei_region`) defining the valid coordinate surface (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [libei Docs](https://libinput.pages.freedesktop.org/libei/)).
  2. **D-Bus `Notify*` methods:** `NotifyPointerMotion`, `NotifyPointerMotionAbsolute`, `NotifyKeyboardKeycode`, etc. Notably, `NotifyPointerMotionAbsolute` takes `(x, y)` in the **PipeWire stream's logical coordinate space** (`logical_size` from `ScreenCast`), not global desktop pixels (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html)).

Cross-platform platform summary (**Verified** per inline citations above):

- **macOS:**
  - *Accessibility API:* `AXUIElement` (`ApplicationServices`).
  - *Low-level input synthesis:* `CGEvent` (`CoreGraphics`) in global Quartz logical points.
  - *Permission / isolation gate:* Separate TCC Accessibility and Screen Recording grants; `EnableSecureEventInput` blocks keyboard event-tap interception (not app-wide secret detection).
  - *Password field signal:* `AXSecureTextField` (`kAXSecureTextFieldSubrole`).
  - *Coordinate pitfall:* `AXFrame` and `CGEvent` use logical points while Retina screenshots use physical pixels scaled by `backingScaleFactor`.
- **Windows:**
  - *Accessibility API:* UI Automation (`IUIAutomation` / COM), exposing Control Patterns and **physical screen coordinates**.
  - *Low-level input synthesis:* `SendInput` (`MOUSEEVENTF_ABSOLUTE` normalized `0–65535`, plus `MOUSEEVENTF_VIRTUALDESK` for multi-monitor virtual desktop) or UIA Control Patterns.
  - *Permission / isolation gate:* UIPI across UAC integrity levels; accessing `high` IL elevated windows requires `uiAccess="true"`, trusted signing, protected install path, **and** launch by an administrator (`medium+` IL under a non-admin cannot cross into `high` IL).
  - *Password field signal:* `UIA_IsPasswordPropertyId` (`IsPassword`).
  - *Coordinate pitfall:* Mixing physical UIA rectangles with virtualized Win32 coordinates in non-`PerMonitorV2` processes, or passing unnormalized pixels to `SendInput`.
- **Linux (Wayland):**
  - *Accessibility API:* AT-SPI2 (D-Bus), with global screen extents dependent on compositor bridges.
  - *Low-level input synthesis:* `xdg-desktop-portal` `RemoteDesktop` via either `ConnectToEIS` (`libei` regions, recommended where supported) or D-Bus `Notify*` (`NotifyPointerMotionAbsolute` in stream-local logical coordinates).
  - *Permission / isolation gate:* Compositor consent dialog on initial `Start`; persisted sessions restored via `restore_token` may resume without re-prompting.
  - *Password field signal:* AT-SPI2 `ROLE_PASSWORD_TEXT`.
  - *Coordinate pitfall:* Clients lack global window coordinates; stream-local `logical_size` and advertised `ei_region` rectangles must be tracked per stream/output rather than assuming a single global pixel grid.

---

## 3. Coordinate Normalization, DPI Scaling, and Stale-Reference Invalidation

### 3.1 Backend-Specific Coordinate Contracts and Fail-Closed Inverse Transforms

A production GUI agent does not route every OS actuator through a single "logical space." Instead, it translates across **three explicitly typed spaces**, where the final actuator space is **backend-specific** (**Inference**):

1. **Model Image Space (`M`).** The downscaled, potentially cropped and letterboxed image sent to the VLM (width `W_M`, height `H_M`, with active content rectangle `[pad_x, pad_x + scaled_W) × [pad_y, pad_y + scaled_H)`).
2. **Capture Space (`C`).** The raw frame produced by the screen recorder for a specific display or PipeWire stream (e.g., physical framebuffer pixels `(W_P, H_P)` on macOS/Windows, or PipeWire stream frame with associated `logical_size` on Wayland), optionally cropped to sub-rectangle `(crop_x, crop_y, crop_W, crop_H)`.
3. **Backend Native Input Space (`I`).** The exact coordinate contract required by the target OS actuator:
   - **macOS (`CGEvent`):** global Quartz logical points `(ox_L, oy_L, W_L, H_L)`, where secondary displays left of or above the primary display have **negative origins** (e.g., `x in [-1920, 0)`).
   - **Windows (`SendInput` / UIA):** UIA operates in physical virtual-desktop pixels `(ox_P, oy_P, W_P, H_P)` (which can also have negative origins on secondary monitors); `SendInput` absolute motion maps physical virtual-desktop coordinates `(x_P, y_P)` onto normalized `[0, 65535]` integers across the virtual desktop bounds `(v_left, v_top, v_width, v_height)` using `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` (**Verified**, [Microsoft MOUSEINPUT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput)).
   - **Linux Wayland:** stream-local logical coordinates `(0..logical_W, 0..logical_H)` for `NotifyPointerMotionAbsolute`, or region coordinates `(reg_x, reg_y, reg_W, reg_H)` advertised by the compositor's `struct ei_region` for `libei` absolute pointer devices (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [libei Docs](https://libinput.pages.freedesktop.org/libei/)).

Anthropic's Computer Use documentation explicitly warns that whenever an application downscales screenshots before sending them to the model, it **must proportionally rescale returned coordinates back up** before applying them to the target display—otherwise every click drifts off-target (**Verified**, [Anthropic Computer Use Docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)). On heterogeneous multi-monitor setups, the transform must be **per-display / per-stream**, undo any capture crop/resize/letterbox, and **reject** invalid targets rather than clamping them (**Inference**):

```text
  [1] Capture Display/Stream d (topology_id, capture rect (crop_x, crop_y, crop_W, crop_H))
         |   resize to (scaled_W, scaled_H) + letterbox padding (pad_x, pad_y)
         v
  [2] Model Image Space M:  (W_M, H_M)  ---> sent to VLM
         |   VLM emits (x_M, y_M)
         v
  [3] Reject Invalid Model Coordinates (FAIL CLOSED — NEVER CLAMP):
         - Reject non-finite (NaN / Inf) or degenerate display/crop dimensions (<= 1 px)
         - Reject outside active content box [pad_x, pad_x + scaled_W) x [pad_y, pad_y + scaled_H)
         - Reject if current display/stream topology_id or scale changed since capture
         |
         v
  [4] Undo Letterbox, Resize, and Crop -> Capture-Space Fraction (u, v) in [0, 1):
         u = (crop_x + ((x_M - pad_x) / scaled_W) * crop_W) / W_C
         v = (crop_y + ((y_M - pad_y) / scaled_H) * crop_H) / H_C
         |
         v
  [5] Map (u, v) to Backend Native Input Space I (quantize before integer scaling):
         - macOS CGEvent:      x_L = ox_L + u * W_L,  y_L = oy_L + v * H_L
         - Windows SendInput:  px_P = ox_P + floor(u * W_P),  py_P = oy_P + floor(v * H_P)
                               verify v_width >= 2, v_height >= 2,
                                      px_P in [v_left, v_left + v_width - 1],
                                      py_P in [v_top,  v_top  + v_height - 1]
                               dx = round(((px_P - v_left) * 65535) / (v_width  - 1))  [VIRTUALDESK]
                               dy = round(((py_P - v_top)  * 65535) / (v_height - 1))
                               verify dx in [0, 65535], dy in [0, 65535]
         - Wayland NotifyAbs:  x_S = u * stream_logical_W,  y_S = v * stream_logical_H
         - Wayland libei:      x_E = reg_x + u * reg_W,     y_E = reg_y + v * reg_H
         |
         v
  [6] Reject if Quantized/Resolved Hit Point Falls Outside Target Display/Region or Target Window Clip Rect
```

Quantizing physical coordinates via `floor` before scaling into Windows `SendInput`'s `[0, 65535]` virtual-desktop range prevents fractional in-frame points from overshooting `65535`: on a `1920` px display downscaled to `1280` px, `x_M = 1279.9` yields `u * 1920 = 1919.85`, which quantizes to valid pixel index `px_P = 1919` and maps to `dx = 65535` (whereas scaling unquantized `1919.85` directly by `65535 / 1919` would overshoot to `65564`) (**Inference**). Validate virtual-desktop dimensions, the final integer range `[0, 65535]`, and the quantized hit point against the target window clip rect; never silently clamp an out-of-image, letterbox-margin, or off-window coordinate onto the nearest boundary, because clamping turns a hallucinated or stale coordinate into a real click on a window edge, scrollbar, close button, or adjacent application (**Inference**). Return `INVALID_COORDINATE` or `STALE_DISPLAY_TOPOLOGY` instead and force re-observation.

### 3.2 Ephemeral Element Indexing, Live Target Revalidation, and Residual TOCTOU

Even with exact coordinate math, **blind coordinate replay is fundamentally unsafe** on a live desktop. Between the moment an agent captures a snapshot (`t_0`) and the moment the LLM returns a tool call (`t_1`, often 1.5–4.0 seconds later), a notification banner can slide in, a chat list can scroll, an async web component can finish hydrating, or a modal dialog can steal focus. Clicking raw `(x, y)` at `t_1` hits whatever happens to occupy those pixels now—potentially clicking "Delete" or "Approve" on an unexpected dialog (**Inference**).

Robust desktop agents replace raw coordinate targeting with **snapshot-scoped ephemeral element tables** paired with **live dispatch-time revalidation** (**Inference**):

- **Pruned `#N` element table per snapshot.** During observation, the host prunes the raw AX tree to interactive, visible, non-zero-area elements within the target window (collapsing decorative containers, capping traversal depth, enforcing a per-window IPC time budget such as 300–500ms, and deduplicating redundant wrappers) and assigns short sequential indices `#1, #2, ..., #K`. A typical pruned snapshot sent to the planner is compact and lossless (**Inference**):

```text
snapshot_epoch: 42
app: "com.tinyspeck.slackmacgap" (pid=4812, window_id=9104, display=1, scale=2.0)
elements:
  #1  AXTextField   label="Search messages"         val=""          rect=(240, 52, 410, 28)  enabled=true
  #2  AXButton      label="Compose new message"     val=""          rect=(198, 96, 32, 32)   enabled=true
  #3  AXTextArea    label="Message #eng-infra"      val="Deploy..." rect=(310, 812, 780, 44) focused=true
  #4  AXButton      label="Send now"                val=""          rect=(1098, 822, 36, 28) enabled=true
```

- **Monotonic `snapshot_epoch` is necessary but not sufficient.** Every observation increments a monotonic `snapshot_epoch` and binds the snapshot to display/window topology metadata. However, **epoch equality only proves that no newer agent observation has superseded this snapshot—it does not prove the live UI is unchanged.** A recycled widget can occupy the same bounding rectangle, a transient toast or popup can cover the pointer target, or keyboard focus can move to a different field or window while the epoch counter stays at `42` (**Inference**).
- **Live pre-act validation (and post-confirmation revalidation).** Immediately before dispatching any action—and **again immediately after a human confirmation completes**, before the actuator fires—the executor validates:
  1. `action.snapshot_epoch == current_epoch` and display topology is unchanged.
  2. Trusted target process identity (verified executable/bundle identity and `pid`) and `window_id` still match the snapshot.
  3. **Identity, role, and state match:** re-querying `#N`'s native handle confirms the element is still alive, enabled, retains its expected role/identifier/label (and expected value/state where applicable), and its bounding box has not drifted beyond tolerance.
  4. **Actual hit target or keyboard focus:** for pointer actions (including vision-fallback coordinates), perform an OS hit-test at the resolved point (`AXUIElementCopyElementAtPosition` / `ElementFromPoint` where supported) to confirm no overlay or sibling window intercepts the click; for typing, paste, and hotkey actions, verify the **current live keyboard focus** belongs to the authorized target element and process.
  If any check fails, the executor **aborts and returns `STALE_SNAPSHOT` or `TARGET_OCCLUDED`**, requiring fresh grounding (and fresh confirmation if the action was gated) (**Inference**).
- **Residual TOCTOU race and no automatic replay of ambiguous irreversible actions.** Even with dispatch-time revalidation, a microsecond-to-millisecond Time-of-Check to Time-of-Use (TOCTOU) window remains between the final user-space query and the compositor/kernel delivering the input event. When an irreversible action (payment, deletion, message send, privilege grant) times out, errors mid-dispatch, or returns an ambiguous post-action state, the host must **never automatically replay it**—surface the ambiguous outcome to the user/orchestrator for explicit reconciliation (**Inference**).

### 3.3 Post-Action Verification Without Full-Frame Re-Encoding

Every GUI action is open-loop unless verified: a click can be swallowed by an unfocused window, a synthetic keystroke can be dropped during an animation, or a form validation error can prevent submission. Yet taking a full-resolution VLM screenshot after every single click doubles latency and token spend (**Inference**).

A two-tier verification strategy cuts cost while respecting what each signal can actually prove (**Inference**):

1. **Fast AX-attribute assertion (~10–50ms, zero vision tokens).** After typing into `#N`, re-read `AXValue` / `ValuePattern.CurrentValue` to confirm the expected text landed (never logging or echoing password/redacted fields). After clicking a tab, checkbox, or menu trigger, check `AXSelected`, `AXValue`, `AXFocused`, or whether the active window title / child count transitioned as expected.
2. **Targeted crop diff as a change detector—not proof of success.** For canvas or poorly instrumented apps where AX state does not change, capturing a small bounding-box crop around the target before and after the action (e.g., 160×160 logical points) detects whether *no* visual change occurred (catching swallowed clicks cheaply). However, **pixel changes alone do not establish that the intended effect succeeded**: a hover highlight, cursor blink, focus ring, or validation error banner also changes local pixels. For consequential steps, pair crop diffs with semantic AX verification, full-frame re-observation, or application-level confirmation (**Inference**).

---

## 4. Deterministic Pre-Execution Safety Gates and Local Kill Switches

### 4.1 Why Prompted Safety Fails Against On-Screen Prompt Injection

A desktop GUI agent operates in an **inherently adversarial observation channel**. Every email body, Slack message, browser tab, PDF document, GitHub issue, and terminal log visible on screen enters the model's context—both as pixels in screenshots and as strings in the accessibility tree (**Inference**).

In **OS-Harm**, Kuntz et al. evaluated frontier computer-use models (including o4-mini, Claude 3.7 Sonnet, and Gemini 2.5 Pro) across 150 safety tasks spanning deliberate user misuse, indirect prompt injections via browsers and email clients, and model misbehavior; all evaluated models complied with many misuse queries, remained vulnerable to static prompt injections, and occasionally executed unsafe actions (**Verified**, [OS-Harm Paper](https://arxiv.org/abs/2506.14866)). Anthropic's own Computer Use security guidance likewise emphasizes that model-level safeguards cannot eliminate prompt injection alone and recommends defense-in-depth: isolated VM/container sandboxes, strict network allowlists, credential isolation, and explicit human confirmation for high-impact actions (**Verified**, [Anthropic Computer Use Docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)).

The systems conclusion is unambiguous: **the safety boundary cannot live inside the LLM's system prompt.** Once untrusted screen content hijacks the planner, any guardrail that depends on the planner "remembering not to click Submit" has already failed (**Inference**).

### 4.2 Fail-Closed Policy Enforcement Outside the Model

A **deterministic pre-execution safety gate** is a non-LLM policy engine sitting directly between the planner's proposed action and the OS input/AX actuator. It inspects the *live OS metadata* of the target process, window, and accessibility node—never trusting the model's self-reported description of what it is about to click (**Inference**).

A **default-ALLOW** policy paired with a short English button-label denylist fails open: a localized button ("删除", "确认转账"), an icon-only control, a menu item, a custom `<canvas>` payment widget, a keyboard shortcut (`Enter` / `Cmd+Return`), or a semantic `AXAction` / `InvokePattern` invocation can bypass English regex rules completely (**Inference**). Production gates must therefore **fail closed (`default_decision: DENY`)** on an explicit allowlist of supported apps, contexts, and action classes, with explicit handling for **`UNKNOWN`** metadata, and clearly separate hard deterministic boundaries from heuristic label checks (**Inference**):

- **App & Window Allowlist (Hard Boundary):** Verify **trusted process identity** (code-signed bundle ID or canonical executable path + live `pid`, never spoofable window titles alone) against a narrow session allowlist plus a global denylist (Keychain, 1Password, System Settings, banking/admin apps). Any unlisted app or unreadable process identity evaluates as `UNKNOWN` → `DENY`.
- **Action Class & Live Target Resolution (Hard Boundary):** Govern **every** action path—semantic `#N` invocation (`AXPress` / `InvokePattern`), coordinate pointer fallback, and keyboard/hotkey/paste—by resolving the live target at execution time (actual hit-test element for pointer clicks; live focused element and owning process for typing/hotkeys/paste). Unresolvable targets (e.g., opaque canvas or missing AX metadata) evaluate as `UNKNOWN` and require `CONFIRM` or `DENY` rather than silent `ALLOW`.
- **Credential & Secret Redaction / Capture Withholding (Hard Boundary + Configured Scopes):** Detect `AXSecureTextField`, `IsPassword`, `ROLE_PASSWORD_TEXT`, and active macOS Secure Input, **and** redact secrets *before* model observation across **both AX trees and screenshots**—including clipboard reads, configured sensitive windows/regions, and non-password secret surfaces (e.g., API-key panels, `.env` editors, secret managers). When a denylisted/sensitive app is visible in the capture region or Secure Input is active, **withhold the screenshot/AX capture** (returning a redacted placeholder) rather than leaking pixels into model context.
- **Irreversible Action Classification (Heuristic Defense-in-Depth):** Label and role matching (e.g., `Submit`, `Pay`, `Delete`, localized equivalents) is a **heuristic**, not a deterministic guarantee against arbitrary UIs or custom canvases. Scope it accurately: rely on the default-deny app/action allowlist and `UNKNOWN` → `CONFIRM`/`DENY` escalation as the hard boundary, and layer localized/role-based irreversible classifiers on top to escalate high-risk controls within allowlisted apps. Never auto-approve OS TCC, UAC, or polkit privilege dialogs.
- **Shell / Code Execution Guard (Hard Boundary):** Block or escalate typing, pasting, and launcher shortcuts (`Cmd+Space`, `Win+R`, `Alt+F2`) into terminal/IDE shell processes unless explicitly allowlisted for the session.
- **Dry-Run & Preview Mode:** Under `mode=dry_run`, render a non-interactive highlight overlay on the resolved target and return the live OS metadata and policy verdict without synthesizing input.

A fail-closed local policy ruleset expresses these boundaries declaratively outside the model, separating missing security-critical metadata (`DENY`), per-app operation allowlists (`DENY` when disallowed), known permitted contexts requiring human approval (`CONFIRM`), and **positively scoped** autonomous `ALLOW` capabilities (**Inference**):

```yaml
policy_version: 2
evaluation: first_match_wins
default_decision: DENY
unknown_metadata_decision: DENY   # Missing security-critical metadata (process identity, password flag, unresolved target) always fails closed

allowed_apps:
  - id: "com.tinyspeck.slackmacgap"
    trusted_code_identity: "apple-team:BQR82RBBHL"
    allowed_ops: ["ax_invoke", "click", "scroll", "type"]

rules:
  - id: deny_sensitive_apps_and_withhold_capture
    match: { app_id_in: ["com.apple.keychainaccess", "com.apple.systempreferences", "com.1password.1password"] }
    decision: DENY
    withhold_capture: true
    reason: "Privileged credential and system-settings apps are out of scope"

  - id: deny_untrusted_unlisted_or_disallowed_op
    match: { any_of: [{ process_identity_verified: false }, { app_in_allowlist: false }, { op_in_app_allowed_ops: false }, { target_resolution: "UNKNOWN" }] }
    decision: DENY
    reason: "Require verified allowlisted app, independently enforced allowed_ops, and resolvable target"

  - id: deny_password_or_secure_input
    match: { any_of: [{ is_password: true }, { password_metadata: "UNKNOWN" }, { secure_input_active: true }] }
    decision: DENY
    redact_observation: true
    withhold_capture: true
    reason: "Credential fields, unknown password metadata, and Secure Input fail closed"

  - id: heuristic_irreversible_escalation
    match: { role_in: ["AXButton", "Button", "AXMenuItem"], label_regex: "(?i)(pay|transfer|wire|delete|remove|send|submit|grant|allow|支付|转账|删除|发送|提交|允许)" }
    decision: CONFIRM
    require_isolated_approval: true
    reason: "Heuristic irreversible-action escalation (defense-in-depth inside allowlisted apps)"

  - id: confirm_opaque_canvas_or_input_ops
    match: { any_of: [{ target_resolution: "OPAQUE_CANVAS" }, { op_in: ["coordinate_fallback", "type", "hotkey", "paste"] }] }
    decision: CONFIRM
    require_isolated_approval: true
    reason: "Known allowlisted opaque canvas or text/fallback input requires isolated approval and dispatch-time target revalidation"

  - id: allow_positively_scoped_navigation
    match:
      target_resolution: "VERIFIED"
      window_context_in: ["main_workspace"]
      target_capability_in: ["channel_switch", "message_search_focus", "list_scroll"]
      op_in: ["ax_invoke", "click", "scroll"]
    decision: ALLOW
```

Note why autonomous `ALLOW` must match a **positively identified capability and window context** rather than any verified click inside an allowlisted app (**Inference**):

- **Positive case (`ALLOW`):** Verified Slack `main_workspace` window, `op: "ax_invoke"` (in `allowed_ops`), `password_metadata: "NON_PASSWORD"`, `target_resolution: "VERIFIED"`, `target_capability: "channel_switch"` → matches `allow_positively_scoped_navigation` → `ALLOW`.
- **Negative case — generic `"OK"` button (`DENY`):** Verified Slack delete-confirmation dialog (`window_context: "modal_dialog"`) with an ordinary `AXButton` labeled `"OK"`, `target_resolution: "VERIFIED"`, `op: "click"`, `target_capability: "UNCLASSIFIED"` → bypasses the label regex, fails `allow_positively_scoped_navigation`, and falls through to `default_decision: DENY` (an icon-only destructive button fails closed identically).
- **Negative case — unresolved target (`DENY`) vs. allowlisted opaque canvas (`CONFIRM`):** An unreadable hit-target (`target_resolution: "UNKNOWN"`) or missing password flag (`password_metadata: "UNKNOWN"`) is denied at Rules 2–3 (`DENY`). By contrast, a known opaque canvas inside an allowlisted, non-password window (`target_resolution: "OPAQUE_CANVAS"`, `op: "click"` in `allowed_ops`) escalates to `CONFIRM` at Rule 5 and still requires a valid resolved window/hit-target at dispatch after approval.
- **Negative case — disallowed operation (`DENY`):** `op: "paste"` in Slack fails `op_in_app_allowed_ops: false` at Rule 2 → `DENY` before reaching any `CONFIRM` rule.

### 4.3 Isolated Confirmation and Kill Switches at the Serialized Actuator Boundary

When the safety gate escalates an action—or when an agent operates on a live user desktop rather than a headless VM—two human-control primitives are essential, and both must be designed against an adversarial agent rather than relying on fragile desktop signals (**Inference**):

1. **Confirmation surface isolated from every actuator.** A native always-on-top floating bar sitting on the same desktop is still exposed to synthetic pointer/keyboard input and potentially to `AXUIElement` / UIA semantic invocation. Furthermore, checking `CGEventSourceStateID` on macOS or Windows low-level hook flags—where `LLMHF_INJECTED` applies only to mouse hooks (`MSLLHOOKSTRUCT`) and keyboard hooks use a separate `LLKHF_INJECTED` flag (`KBDLLHOOKSTRUCT`) (**Verified**, [Microsoft MSLLHOOKSTRUCT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-msllhookstruct), [Microsoft KBDLLHOOKSTRUCT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-kbdllhookstruct))—does **not** authenticate human presence (same-session processes, semantic AX calls, or hardware/HID relays bypass or evade them). Production systems should:
   - Prefer a **genuinely separate trusted control surface** unreachable by the agent's desktop actuators (such as an authenticated out-of-band mobile/web approval channel, hardware confirmation, or a separate privileged desktop/session).
   - If a local host-owned confirmation overlay is rendered on the same desktop for visual context (showing app name, window title, masked payload, and target highlight), **hard-block all agent actuators—pointer, keyboard, and AX/UIA/AT-SPI2 semantic calls—from targeting the host runtime's own PID or windows**, and treat injected-event hook flags only as secondary defense-in-depth.
   - Bind every approval to a **one-use cryptographic nonce** and an immutable digest of `(action, resolved_target_identity, payload_digest, snapshot_epoch, expires_at)`. Expire unused approvals quickly, reject nonce reuse, and **revalidate live target identity, focus, and hit-target** at dispatch immediately before acting (**Inference**).
2. **Cancellation and kill switches at the serialized actuator boundary.** Route all OS actuation through a **single serialized actuator gate** in the local host daemon so cancellation has a well-defined choke point (**Inference**):
   - **Global hotkey / stop trigger.** Register a local stop chord (e.g., double-Esc within 400ms or dedicated hardware shortcut) at the OS event-tap / low-level keyboard hook layer, plus an out-of-band stop endpoint. When triggered, the daemon immediately sets an atomic `killed` state, rejects new actions, drains all unissued queued events, releases any held synthetic modifier keys or mouse buttons, revokes the active input session (closing the `libei` socket or disabling the `CGEvent`/`SendInput` dispatcher), and marks any in-flight semantic AX/UIA call as cancelled so no follow-up step runs (**Inference**).
   - **Honest capability boundaries and fail-closed startup.** An OS event tap or low-level hook can be unavailable, disabled by the OS (timeout, TCC revocation, Secure Input), or blocked by UIPI, and **an atomic flag cannot undo an OS input event already delivered to the kernel/compositor** or an already-dispatched semantic invocation. Therefore, treat local stop latency (e.g., `<50ms` from trigger receipt to actuator gate closed and queue drained) as a **measured target under normal hook availability**, not a deterministic guarantee over already-delivered events. **Fail closed:** if the trusted kill-switch or human-takeover monitor cannot be registered or is disabled by the OS, refuse to arm or continue autonomous actuation (**Inference**).
   - **Physical pointer-override detection and isolated virtual desktops.** Detecting unexpected physical cursor/key activity pauses the agent before it fights the human for focus; where concurrent human and agent work is needed, running the agent inside an isolated virtual desktop—such as UFO2's Picture-in-Picture (PiP) mode—eliminates physical cursor contention altogether while keeping the agent visually observable (**Verified**, [Microsoft UFO2](https://arxiv.org/abs/2504.14603); **Inference**).

---

## 5. Production Reference Architecture and Engineering Checklist

### 5.1 Layered Execution Pipeline

Combining hybrid grounding, backend-specific coordinate contracts, live target/focus revalidation, and fail-closed gating yields a six-stage closed loop where the LLM proposes plans while a local, deterministic host runtime owns observation, redaction, geometry, policy, and serialized actuation (**Inference**):

```text
  +------------------------------------------------------------------------+
  | 1. OBSERVE & REDACT (Local OS Host)                                    |
  |    - Query AXUIElement / UIA / AT-SPI2 (activate Electron via app AX)  |
  |    - Capture display/stream topology & geometry descriptor             |
  |    - Redact secrets & withhold capture on sensitive apps/Secure Input  |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 2. PRUNE & INDEX                                                       |
  |    - Filter to visible interactive nodes; redact credential values     |
  |    - Emit compact #N table + increment monotonic snapshot_epoch        |
  |    - Attach low-res frame or crop only when AX density is insufficient |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 3. PLAN (LLM / VLM)                                                    |
  |    - Propose structured action: {epoch, target: #N | model_xy, op, arg}|
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 4. FAIL-CLOSED SAFETY GATE (Non-LLM Local Policy Engine)               |
  |    - Verify kill-switch & takeover monitor armed (fail closed if not)  |
  |    - Verify trusted process identity, live hit-target / keyboard focus |
  |    - Default-DENY allowlist + UNKNOWN escalation + heuristic rules     |
  |    - Escalate -> isolated confirmation bound to 1-use nonce & digest   |
  |    - Revalidate epoch, target identity, and hit-target after approval  |
  +-----------------------------------+------------------------------------+
                                      | (APPROVED & REVALIDATED)
                                      v
  +------------------------------------------------------------------------+
  | 5. SERIALIZED ACTUATOR (Backend-Specific Coordinate Contracts)         |
  |    - Block all agent actuators from targeting host confirmation UI     |
  |    - Prefer semantic AXAction / UIA Control Pattern                    |
  |    - Fallback: validate & undo letterbox/resize/crop -> native space   |
  |      (macOS logical / Win SendInput 0-65535 VIRTUALDESK / Wayland      |
  |      stream-local or ei_region); REJECT out-of-bounds or stale mapping |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 6. VERIFY & AUDIT                                                      |
  |    - Re-query AX attributes (+ local crop diff as change detector)     |
  |    - Never auto-replay ambiguous irreversible actions                  |
  |    - Append immutable audit record (redacted payload, nonce, outcome)  |
  +------------------------------------------------------------------------+
```

### 5.2 Operational Metrics and Engineering Checklist

Teams operating desktop GUI agents in production should instrument the pipeline with five core Service Level Indicators (SLIs) (**Inference**):

- **AX Grounding Coverage (%):** Share of actions resolved via verified `#N` AX nodes versus vision-coordinate fallback. Track per app; a sudden drop signals an Electron accessibility regression or an app UI rewrite.
- **Stale-Epoch & Revalidation Abort Rate (%):** Share of proposed actions rejected by pre-act or post-confirmation freshness, hit-test, or focus checks. A healthy non-zero floor catches race conditions; sustained spikes above 15% indicate planner latency is too high for the target UI's churn rate.
- **Post-Action Verification Pass Rate (%):** Share of executed actions producing the expected semantic AX state transition (or verified follow-up observation) on the first try. Drops expose swallowed clicks, focus theft, or coordinate-contract regressions.
- **Gate Escalation & Block Rate:** Count of actions blocked by default-deny allowlists, `UNKNOWN` target handling, or credential guards, or escalated to isolated confirmation. Audit every unexpected block; spikes on untrusted apps indicate potential indirect prompt injection.
- **Kill-Switch Stop Latency (ms):** Measured local wall-clock time from stop-trigger receipt to actuator gate closed and unissued queue drained (target `<50ms` under normal hook availability, independent of LLM/network latency; does not undo OS events already delivered to the kernel/compositor).

**Production Engineering Checklist (**Inference**):**

- **Permissions, integrity, and stop-hooks checked at startup.** Preflight TCC Accessibility + Screen Recording on macOS, `PerMonitorV2` + process integrity level on Windows, and `RemoteDesktop` portal (`ConnectToEIS` vs. `Notify*` capability) on Wayland; fail closed if the trusted kill-switch/takeover monitor cannot be armed.
- **Electron/Chromium activation handled cleanly.** Apply `AXManualAccessibility` / `AXEnhancedUserInterface` against the **application's `AXUIElement`** with bounded retry/backoff when web-content subtrees lag, and re-apply if the application restarts.
- **Backend coordinate contracts tested adversarially.** Write automated geometry unit tests covering negative-origin secondary monitors, mixed scale factors (`1.0x` / `2.0x`, `150%` / `100%`), cropped/letterboxed captures, edge/fractional model coordinates (such as `x_M = 1279.9` on a `1280 → 1920` scale quantized to `px_P = 1919` / `dx = 65535`), Windows `SendInput` `0–65535` `MOUSEEVENTF_VIRTUALDESK` mapping, Wayland stream-local/`ei_region` mapping, and **rejection** of non-finite, off-image, off-window, and stale-topology coordinates.
- **No blind coordinate replay.** Require `snapshot_epoch` matching, trusted process identity, live hit-test or keyboard-focus verification, and post-confirmation revalidation before every action; never auto-replay ambiguous irreversible actions.
- **Secrets never enter model context.** Redact password-flagged fields, clipboard secrets, and configured sensitive windows across **both AX trees and screenshots**, and withhold capture when denylisted apps or Secure Input are active.
- **Fail-closed gate, isolated confirmation, and serialized kill switch run locally.** Default to `DENY` with explicit `UNKNOWN` handling, isolate confirmation from all agent pointer/keyboard/AX actuators with one-use action-bound nonces, and enforce cancellation at a single serialized actuator boundary.
- **Append-only audit trail.** Log every observation epoch, trusted process/target metadata, policy decision, confirmation nonce, and post-action verification outcome (with sensitive inputs redacted) so every desktop action is reconstructable after the fact.
