---
date: "2026-12-20"
title: "Accessibility-Tree Grounding, Coordinate Normalization, and Deterministic Safety Gates in Desktop GUI Agents"
description: "A systems-level engineering analysis of hybrid OS accessibility-tree and vision grounding, cross-platform DPI and coordinate normalization, stale-reference invalidation, and deterministic pre-execution safety gates with hardware kill switches for desktop GUI agents."
tags: ["research", "ai-agents", "gui-agents", "accessibility", "security", "desktop-automation"]
---

## Executive Summary

Desktop Graphical User Interface (GUI) agents—models that observe a live operating system and drive arbitrary applications through pointer, keyboard, or semantic UI actions—have moved rapidly from research prototypes to production workflows. Yet the gap between a benchmark demo and a reliable, safe production desktop agent is rarely a model-intelligence problem alone; it is an **OS systems engineering problem** spanning observation fidelity, display geometry, UI state churn, and untrusted-input security (**Inference**).

- **Pure vision-only grounding is fragile and expensive in production, while pure accessibility-tree grounding has blind spots.** On the OSWorld benchmark of 369 real desktop tasks across Ubuntu, Windows, and macOS, humans achieved over 72.36% task completion while the initial best multimodal model scored 12.24%, struggling primarily with GUI grounding and operational knowledge (**Verified**, [OSWorld Paper](https://arxiv.org/abs/2404.07972), [OSWorld Repo](https://github.com/xlang-ai/OSWorld)). Native accessibility trees solve text extraction, semantic roles, and off-screen widget discovery at a fraction of image-token cost, but break on lazily initialized Electron/Chromium renderers, custom-drawn canvases, and deeply nested virtualized DOMs—making **hybrid AX + vision grounding** the production standard (**Verified**, [Microsoft UFO2](https://arxiv.org/abs/2504.14603); **Inference**).
- **Cross-platform OS accessibility and input APIs enforce fundamentally different privilege and coordinate boundaries.** macOS splits observation (`AXUIElement`) and input synthesis (`CGEvent`) across TCC Accessibility and Screen Recording permissions, logical-point frames vs. Retina `backingScaleFactor`, and `EnableSecureEventInput` password locks (**Verified**, [Apple AXUIElement](https://developer.apple.com/documentation/applicationservices/axuielement), [Apple CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent), [Apple backingScaleFactor](https://developer.apple.com/documentation/appkit/nsscreen/backingscalefactor)). Windows UI Automation (UIA) exposes semantic Control Patterns (`InvokePattern`, `ValuePattern`) but requires `PerMonitorV2` DPI awareness and enforces User Interface Privilege Isolation (UIPI) across elevated windows (**Verified**, [Microsoft UIA Control Patterns](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview), [Microsoft DPI Awareness Context](https://learn.microsoft.com/en-us/windows/win32/hidpi/dpi-awareness-context), [Microsoft UIA Security Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview)). Linux on Wayland intentionally prohibits global window coordinates and requires `xdg-desktop-portal` `RemoteDesktop` + `libei` for authorized input synthesis (**Verified**, [Wayland Architecture](https://wayland.freedesktop.org/architecture.html), [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [libei Docs](https://libinput.pages.freedesktop.org/libei/)).
- **Mixed-DPI displays and asynchronous UI shifts turn unvalidated coordinate replay into a misclick hazard.** Desktop agents operate across three distinct coordinate spaces—OS logical points, physical framebuffer pixels, and downscaled Vision-Language Model (VLM) image coordinates (**Verified**, [Anthropic Computer Use Docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool); **Inference**). Binding actions to ephemeral snapshot-scoped element indices (`#N`) paired with monotonic snapshot epochs and post-action verification prevents stale clicks after toast notifications, dialog popups, or scroll shifts (**Inference**).
- **Prompted safety cannot defend desktop agents against indirect prompt injection; deterministic gates and hardware-level kill switches are mandatory.** The OS-Harm benchmark (150 safety tasks built on OSWorld) demonstrated that frontier models remain vulnerable to static prompt injections embedded in emails, browsers, and editors, and occasionally perform unsafe actions (**Verified**, [OS-Harm Paper](https://arxiv.org/abs/2506.14866)). Production agents must enforce app/window policies, password-field blocking (`AXSecureTextField` / `IsPassword`), irreversible-action classification, out-of-band confirmation bars, and hardware/OS-level kill switches strictly outside the LLM (**Inference**).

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

- **Lazy initialization in Electron and Chromium apps.** To conserve memory and CPU, Chromium-based apps (Chrome, VS Code, Slack, Discord, and Electron apps) keep the full native accessibility tree disabled until an assistive client explicitly activates it. Without activation, querying an Electron window returns only a shallow shell containing the top-level frame (**Verified**, [Electron Accessibility Docs](https://www.electronjs.org/docs/latest/tutorial/accessibility)).
- **Custom-drawn canvases, WebGL, and remote desktops.** Design tools (Figma), HTML5 `<canvas>` editors, PDF viewers rendered as bitmaps, games, Citrix/RDP windows, and poorly authored custom widgets expose a single opaque `AXGroup` or `Pane` node with zero child semantics (**Inference**).
- **Tree explosion and IPC timeouts.** A complex browser tab (such as a large SaaS spreadsheet or multi-pane web IDE) can contain 10,000–50,000+ accessibility nodes. Walking the entire tree synchronously over cross-process IPC (`AXUIElement` Mach messages, Windows UIA COM calls, or Linux D-Bus calls) can stall for several seconds, trigger per-call IPC timeouts, or overflow the LLM's context window if serialized unpruned (**Inference**).
- **Virtualized lists and stale geometry.** Frameworks like React Window, macOS `NSTableView`, and WPF `VirtualizingStackPanel` instantiate accessibility children only for rows currently near the viewport, and misbehaving apps occasionally report zero-sized or stale bounding rectangles for off-screen or animated elements (**Inference**).

### 1.3 Hybrid AX + Vision Grounding

Production desktop agents converge on **hybrid grounding**: use the OS accessibility tree as the primary source of semantic truth, lossless text, and deterministic bounding boxes, and fuse it with targeted screenshots (or vision-based control detection) whenever the AX tree is sparse, opaque, or visually ambiguous (**Inference**). Microsoft Research's **UFO2** demonstrates this pattern at OS scale by combining Windows UI Automation (UIA) with vision-based control detection and a unified GUI–API action layer across more than 20 real-world Windows applications (**Verified**, [Microsoft UFO2](https://arxiv.org/abs/2504.14603), [microsoft/UFO](https://github.com/microsoft/UFO)).

| Dimension | Vision-Only Grounding | Accessibility-Tree-Only Grounding | Hybrid AX + Vision Grounding |
| :--- | :--- | :--- | :--- |
| **Token cost per step** | High (full-screen image tiles every turn) | Low (pruned interactive element table) | Low-to-moderate (AX table default; screenshot on demand or low-res + crop) |
| **Exact text & value reading** | OCR-dependent; error-prone on hashes/URLs | Lossless native string attributes | Lossless via AX; OCR fallback for canvas/bitmap text |
| **Canvas / WebGL / custom UI** | Supported natively | Blind (single opaque container) | Supported via vision fallback when AX leaf density is low |
| **Semantic state (enabled, checked, password)** | Inferred visually (unreliable) | Explicit OS-reported attributes | Explicit OS attributes + visual confirmation |
| **Action execution path** | Synthetic mouse/keyboard only | Semantic `AXAction` / UIA Control Patterns | Semantic invoke preferred; calibrated pointer fallback |
| **Failure mode** | Misclicks, resolution loss, token bloat | Lazy Electron trees, IPC stalls, opaque canvases | Requires coordinate alignment & tree pruning discipline |

---

## 2. Cross-Platform OS Accessibility Internals and Security Boundaries

A cross-platform desktop agent cannot treat macOS, Windows, and Linux as interchangeable wrappers around "get tree" and "click `(x, y)`." Each operating system enforces distinct permission gates, coordinate conventions, and IPC failure modes (**Inference**).

### 2.1 macOS: AXUIElement, CGEvent, TCC, and Secure Input

On macOS, structural inspection runs through the Accessibility API (`AXUIElement` in `ApplicationServices`), while low-level hardware input synthesis runs through Quartz Event Services (`CGEvent` in `CoreGraphics`) (**Verified**, [Apple AXUIElement](https://developer.apple.com/documentation/applicationservices/axuielement), [Apple CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent)).

- **Two separate TCC permissions.** Transparency, Consent, and Control (TCC) gates Accessibility (`AXUIElement` inspection + `CGEvent` posting) separately from Screen Recording (checked via `CGPreflightScreenCaptureAccess`) (**Verified**, [Apple CGPreflightScreenCaptureAccess](https://developer.apple.com/documentation/coregraphics/cgpreflightscreencaptureaccess())). An agent granted Accessibility but denied Screen Recording receives redacted desktop captures (showing only wallpaper and its own windows) while still being able to read AX trees (**Inference**).
- **Waking up Electron and Chromium (`AXManualAccessibility`).** Electron apps expose their accessibility tree on macOS only when VoiceOver is active or when an automation client sets the boolean attribute `AXManualAccessibility` to `true` on the target application's `AXUIElement` (or when the app calls `app.setAccessibilitySupportEnabled(true)`) (**Verified**, [Electron Accessibility Docs](https://www.electronjs.org/docs/latest/tutorial/accessibility)). Chrome uses `AXEnhancedUserInterface` analogously. Two operational gotchas apply: first, the renderer populates the tree asynchronously (requiring a ~100–200ms poll before reading children); second, if a Chromium renderer subprocess crashes or respawns, the agent must re-apply the attribute to the new PID (**Inference**).
- **Semantic actions vs. synthetic pointer events.** `AXUIElementPerformAction` (e.g., `AXPress`, `AXConfirm`, `AXShowMenu`) can activate controls without hijacking the physical cursor or even bringing a window to the front—ideal for background-friendly execution. However, many web/Electron controls ignore `AXPress` or attach listeners exclusively to pointer-down/pointer-up sequences, forcing a fallback to `CGEvent` mouse clicks (**Inference**).
- **Logical points vs. Retina pixels.** `AXFrame` and `CGEvent` locations operate in **global logical points** (origin at top-left of the primary display in Quartz coordinates), whereas raw screenshots captured from a Retina display are in **physical pixels** scaled by `NSScreen.backingScaleFactor` (typically `2.0`) (**Verified**, [Apple backingScaleFactor](https://developer.apple.com/documentation/appkit/nsscreen/backingscalefactor)). Mixing the two causes clicks to land at `(x/2, y/2)`.
- **Password fields and Secure Input.** Password fields expose subrole `kAXSecureTextFieldSubrole` (`AXSecureTextField`), and macOS restricts reading their `AXValue` (**Verified**, [Apple kAXSecureTextFieldSubrole](https://developer.apple.com/documentation/applicationservices/kaxsecuretextfieldsubrole)). Furthermore, when an application or password manager calls `EnableSecureEventInput`, macOS blocks user-space `CGEventTap` interception globally—an intentional security boundary that agents must detect and respect rather than attempt to circumvent (**Inference**).

### 2.2 Windows: UI Automation (UIA), Control Patterns, DPI, and UIPI

Windows exposes desktop accessibility through **Microsoft UI Automation (UIA)**, a COM-based client/provider architecture with richer semantic contracts than raw Win32 window handles (**Verified**, [Microsoft UIA Control Patterns](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview)).

- **Control Patterns over raw clicks.** Rather than hardcoding behavior by control class name, UIA models capabilities through **Control Patterns**: `InvokePattern.Invoke()` triggers stateless actions (buttons, menu items), `ValuePattern.SetValue()` writes text directly into inputs, `SelectionItemPattern` selects list items, and `ScrollPattern` navigates virtualized containers (**Verified**, [Microsoft UIA Control Patterns](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview)).
- **Sensitive field detection.** UIA elements expose `UIA_IsPasswordPropertyId` (`IsPassword`), allowing an agent's safety layer to deterministically identify credential fields before inspecting or typing into them (**Verified**, [Microsoft UIA Element Properties](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-automation-element-propids)).
- **Mixed-DPI corruption (`PerMonitorV2`).** If a Windows automation host process is DPI-unaware or only System-DPI-aware, Windows silently virtualizes coordinates on secondary monitors with different scale factors (e.g., a 150% laptop screen beside a 100% external monitor), causing UIA `BoundingRectangle` values to diverge from actual screen coordinates. Declaring `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2` in the agent process manifest or via `SetProcessDpiAwarenessContext` is mandatory for accurate cross-monitor grounding (**Verified**, [Microsoft DPI Awareness Context](https://learn.microsoft.com/en-us/windows/win32/hidpi/dpi-awareness-context); **Inference**).
- **UIPI and the `uiAccess` boundary.** Under User Account Control (UAC), **User Interface Privilege Isolation (UIPI)** prevents a standard-integrity automation process from injecting input into or driving UIA controls of an elevated (Administrator) window (**Verified**, [Microsoft UIA Security Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview)). Bypassing UIPI legitimately requires setting `uiAccess="true"` in the application manifest, signing the executable with a trusted digital certificate, and installing it in a protected system directory such as `\Program Files\` (**Verified**, [Microsoft UIA Security Overview](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview)).

### 2.3 Linux: AT-SPI2, Wayland Isolation, and xdg-desktop-portal

Linux desktop automation sits across a sharp architectural divide between legacy **X11** and modern **Wayland**.

- **Wayland's security fence breaks global coordinate snooping.** Unlike X11—where any client can query root-window geometry, read global cursor coordinates, and inject events via `XTest`—Wayland isolates clients so that applications do not know their own global screen position and cannot inspect sibling windows; only the compositor holds global layout state (**Verified**, [Wayland Architecture](https://wayland.freedesktop.org/architecture.html)). As a result, traditional **AT-SPI2** global screen-coordinate queries (`get_extents` in screen space or `get_accessible_at_point`) degrade or fail on pure Wayland compositors unless the compositor provides a privileged accessibility bridge (**Inference**).
- **Authorized input synthesis via `xdg-desktop-portal` + `libei`.** On modern Wayland desktops (GNOME/Mutter, KDE Plasma), input synthesis is mediated through the D-Bus `org.freedesktop.portal.RemoteDesktop` interface: the agent calls `CreateSession`, `SelectDevices` (keyboard/pointer/touchscreen bitmask), and `Start` (which presents a compositor-owned user consent dialog), then calls `ConnectToEIS` to obtain a Unix socket file descriptor for the **`libei` / `libeis`** (Emulated Input) protocol (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html), [libei Docs](https://libinput.pages.freedesktop.org/libei/)). Once connected to EIS, low-latency input streams flow directly to the compositor without per-event D-Bus overhead (**Verified**, [XDG RemoteDesktop Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html)).

| OS Platform | Accessibility API | Low-Level Input Synthesis | Permission / Isolation Gate | Password Field Signal | Key Multi-DPI / Coordinate Pitfall |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **macOS** | `AXUIElement` (`ApplicationServices`) | `CGEvent` (`CoreGraphics`) | TCC Accessibility + Screen Recording; `EnableSecureEventInput` | `AXSecureTextField` (`kAXSecureTextFieldSubrole`) | `AXFrame` in logical points vs. Retina `backingScaleFactor` pixel screenshots |
| **Windows** | UI Automation (`IUIAutomation` / COM) | `SendInput` / UIA Control Patterns | UIPI across UAC integrity levels (`uiAccess="true"` + code signing) | `UIA_IsPasswordPropertyId` (`IsPassword`) | Unaware/System-aware process gets virtualized `BoundingRectangle` on mixed-DPI monitors |
| **Linux (Wayland)** | AT-SPI2 (D-Bus) | `xdg-desktop-portal` `RemoteDesktop` + `libei` | Compositor consent dialog per session (`Start` + `restore_token`) | AT-SPI2 `ROLE_PASSWORD_TEXT` | Clients lack global window coordinates; AT-SPI2 screen extents depend on compositor bridge |

---

## 3. Coordinate Normalization, DPI Scaling, and Stale-Reference Invalidation

### 3.1 The Three Coordinate Spaces of a Desktop Agent

A production GUI agent continuously translates between **three distinct coordinate spaces** (**Inference**):

1. **OS Logical Space (`L`).** The virtual desktop coordinate space used by `AXFrame`, `CGEvent`, and DPI-aware window managers. On multi-monitor setups, secondary displays positioned to the left of or above the primary display have **negative coordinates** (e.g., `x in [-1920, 0)`).
2. **Physical Framebuffer Space (`P`).** The raw pixel grid captured by the screen recorder for a specific display `d` with scale factor `s_d` (e.g., a 1440×900 logical Retina display produces a 2880×1800 physical image at `s_d = 2.0`).
3. **Model Image Space (`M`).** The downscaled resolution sent to the VLM to stay within image dimension and token budgets (for example, scaling a 2880×1800 capture down to 1280×800).

Anthropic's Computer Use documentation explicitly warns that whenever an application downscales screenshots before sending them to the model, it **must proportionally rescale returned coordinates back up** before applying them to the target display—otherwise every click drifts off-target (**Verified**, [Anthropic Computer Use Docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)). On heterogeneous multi-monitor setups, the transform must be **per-display**, not a single global scalar (**Inference**):

```text
  [1] Capture Display d (origin_L = (ox_d, oy_d), logical size = (W_L, H_L), scale = s_d)
         |
         v
  [2] Physical Framebuffer P:  (W_P, H_P) = (W_L * s_d, H_L * s_d)
         |   (downscale by r_x = W_M / W_P,  r_y = H_M / H_P)
         v
  [3] Model Image Space M:     (W_M, H_M)  ---> sent to VLM
         |   VLM emits (x_M, y_M)
         v
  [4] Inverse Transform to OS Logical Space L:
         x_L = ox_d + (x_M / W_M) * W_L
         y_L = oy_d + (y_M / H_M) * H_L
         |
         v
  [5] Clamp to Display d Bounds & Target Window Clip Rect before Synthesis
```

Using normalized display-relative fractions `(x_M / W_M, y_M / H_M)` mapped directly onto `(ox_d, oy_d, W_L, H_L)` eliminates an entire class of Retina rounding bugs because `s_d` cancels out cleanly when both capture and synthesis reference the same display descriptor (**Inference**).

### 3.2 Ephemeral Element Indexing and Snapshot Epochs

Even with exact coordinate math, **blind coordinate replay is fundamentally unsafe** on a live desktop. Between the moment an agent captures a snapshot (`t_0`) and the moment the LLM returns a tool call (`t_1`, often 1.5–4.0 seconds later), a notification banner can slide in, a chat list can scroll, an async web component can finish hydrating, or a modal dialog can steal focus. Clicking raw `(x, y)` at `t_1` hits whatever happens to occupy those pixels now—potentially clicking "Delete" or "Approve" on an unexpected dialog (**Inference**).

Robust desktop agents replace raw coordinate targeting with **snapshot-scoped ephemeral element tables** (**Inference**):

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
- **Monotonic `snapshot_epoch` (generation counter).** Every observation increments a monotonic `snapshot_epoch` (and hashes the active window ID + focused element + bounding box). Every model action must reference `(snapshot_epoch, target=#N)` rather than raw coordinates (unless explicitly invoking a vision-fallback coordinate action).
- **Pre-act freshness validation.** Immediately before executing an action on `#N`, the executor verifies:
  1. `action.snapshot_epoch == current_epoch` (no newer snapshot has superseded it).
  2. The frontmost window (or target window in background mode) still matches the snapshot's `pid` and `window_id`.
  3. Re-querying `#N`'s native AX handle confirms the element is still alive, enabled, and its `AXFrame` / `BoundingRectangle` center has not shifted by more than a small tolerance (e.g., `<= 8` logical points).
  If any check fails, the executor **aborts the action and returns a `STALE_SNAPSHOT` error** with a fresh diff, forcing the planner to re-ground instead of misclicking (**Inference**).

### 3.3 Post-Action Verification Without Full-Frame Re-Encoding

Every GUI action is open-loop unless verified: a click can be swallowed by an unfocused window, a synthetic keystroke can be dropped during an animation, or a form validation error can prevent submission. Yet taking a full-resolution VLM screenshot after every single click doubles latency and token spend (**Inference**).

A two-tier verification strategy cuts cost while catching silent failures (**Inference**):

1. **Fast AX-attribute assertion (~10–50ms, zero vision tokens).** After typing into `#N`, re-read `AXValue` / `ValuePattern.CurrentValue` to confirm the expected text landed (masking password fields). After clicking a tab, checkbox, or menu trigger, check `AXSelected`, `AXValue`, `AXFocused`, or whether the active window title / child count changed.
2. **Targeted crop diff before full-frame escalation.** For canvas or poorly instrumented apps where AX state does not change, capture only a small bounding-box crop around the target `(x_L, y_L)` before and after the action (e.g., 160×160 logical points) and compute a fast pixel diff. Only escalate to a full-screen VLM observation when both AX state and local pixels remain unchanged—or when a major structural transition (new window, new URL, modal dialog) occurs (**Inference**).

---

## 4. Deterministic Pre-Execution Safety Gates and Human Kill Switches

### 4.1 Why Prompted Safety Fails Against On-Screen Prompt Injection

A desktop GUI agent operates in an **inherently adversarial observation channel**. Every email body, Slack message, browser tab, PDF document, GitHub issue, and terminal log visible on screen enters the model's context—both as pixels in screenshots and as strings in the accessibility tree (**Inference**).

In **OS-Harm**, Kuntz et al. evaluated frontier computer-use models (including o4-mini, Claude 3.7 Sonnet, and Gemini 2.5 Pro) across 150 safety tasks spanning deliberate user misuse, indirect prompt injections via browsers and email clients, and model misbehavior; all evaluated models complied with many misuse queries, remained vulnerable to static prompt injections, and occasionally executed unsafe actions (**Verified**, [OS-Harm Paper](https://arxiv.org/abs/2506.14866)). Anthropic's own Computer Use security guidance likewise emphasizes that model-level safeguards cannot eliminate prompt injection alone and recommends defense-in-depth: isolated VM/container sandboxes, strict network allowlists, credential isolation, and explicit human confirmation for high-impact actions (**Verified**, [Anthropic Computer Use Docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)).

The systems conclusion is unambiguous: **the safety boundary cannot live inside the LLM's system prompt.** Once untrusted screen content hijacks the planner, any guardrail that depends on the planner "remembering not to click Submit" has already failed (**Inference**).

### 4.2 Deterministic Policy Enforcement Outside the Model

A **deterministic pre-execution safety gate** is a non-LLM policy engine sitting directly between the planner's proposed action and the OS input/AX actuator. It inspects the *live OS metadata* of the target process, window, and accessibility node—never trusting the model's self-reported description of what it is about to click (**Inference**).

| Gate Layer | Deterministic Signal Checked (OS-Level) | Policy Action |
| :--- | :--- | :--- |
| **App & Window Scope** | Target `bundle_id` / executable path / `pid` / window title against session allowlist & global denylist | Hard-block actions targeting denylisted apps (Keychain, 1Password, System Settings, banking apps) unless explicitly elevated |
| **Credential & Secret Guard** | `AXSecureTextField` (macOS), `IsPassword` (Windows UIA), `ROLE_PASSWORD_TEXT` (AT-SPI2), or macOS Secure Input active | Redact `AXValue` during observation; block reading/clipboard exfiltration; require explicit human approval or direct human typing |
| **Irreversible Action Classifier** | Semantic role + normalized label + app context (e.g., `Submit`, `Pay`, `Transfer`, `Send`, `Delete`, `Allow`, `Grant`, `Install`) | Pause execution and route to out-of-band human confirmation; never auto-approve OS TCC/UAC/polkit privilege dialogs |
| **Shell / Code Execution Guard** | Active window is terminal/IDE shell or shortcut invokes command runner (`Cmd+Space`, `Win+R`, `Alt+F2`) | Enforce explicit command allowlist or require confirmation; block arbitrary paste-and-enter into terminal windows |
| **Dry-Run & Preview Mode** | Policy flag `mode=dry_run` or high-risk action class | Render a non-interactive highlight overlay on the target bounding box and return the resolved element metadata without synthesizing input |

Critically, the gate evaluates **target-resolved metadata at execution time** (`t_1`), not the planner's intent string. If a prompt injection tricks the model into calling `click(#14)` while claiming "clicking Next page," the gate inspects `#14`'s live OS attributes (`bundle_id=com.apple.Terminal` or `title="Confirm Wire Transfer"`) and blocks it deterministically (**Inference**). A minimal local policy ruleset expresses these boundaries declaratively outside the model (**Inference**):

```yaml
policy_version: 1
default_decision: ALLOW
rules:
  - id: block_password_fields
    match: { is_password: true }
    decision: DENY
    reason: "Credential fields require direct human input"

  - id: block_sensitive_apps
    match: { app_id_in: ["com.apple.keychainaccess", "com.apple.systempreferences", "com.1password.1password"] }
    decision: DENY
    reason: "Privileged credential and system-settings apps are out of scope"

  - id: confirm_irreversible_buttons
    match: { role_in: ["AXButton", "Button"], label_regex: "(?i)\\b(pay|transfer|wire|delete|remove|send|submit|grant|allow)\\b" }
    decision: CONFIRM
    require_out_of_band_nonce: true

  - id: confirm_terminal_input
    match: { app_id_in: ["com.apple.Terminal", "com.googlecode.iterm2", "WindowsTerminal.exe"], op_in: ["type", "hotkey", "paste"] }
    decision: CONFIRM
    reason: "Arbitrary shell execution requires human review"
```

### 4.3 Out-of-Band Confirmation and Hardware-Level Kill Switches

When the deterministic gate escalates an action—or when an agent is operating on a user's live desktop rather than a headless VM—two human-control primitives are essential (**Inference**):

1. **Out-of-band confirmation surface.** Never ask for confirmation inside the target application or rely solely on a chat reply if the user is looking at the desktop. Render a **native, always-on-top floating confirmation bar** owned by the local host runtime (outside the browser/app DOM so web content cannot spoof or click it), displaying:
   - Target application name and window title,
   - Resolved action type (`click`, `type`, `hotkey`) and masked payload preview,
   - Visual highlight box drawn directly over the target `AXFrame` on screen,
   - Explicit **Approve / Reject** controls bound to a short-lived nonce that cannot be triggered by the agent's own synthetic input stream (e.g., rejecting events whose `CGEventSourceStateID` or `LLMHF_INJECTED` flag marks them as synthetic) (**Inference**).
2. **Hardware-level kill switches and human takeover detection.** An agent driving a live desktop must yield control *instantly*—even if the remote LLM is mid-stream or a runaway retry loop is firing actions every 200ms:
   - **Global hardware hotkey (e.g., double-Esc within 400ms or dedicated chord).** Registered at the OS event-tap / low-level keyboard hook layer inside the local host daemon. Triggering it immediately sets an atomic `killed` flag, drops all queued synthetic events, revokes the active input session (closing the `libei` socket or disabling the `CGEvent` dispatcher), and notifies the orchestrator (**Inference**).
   - **Physical pointer-override detection.** By tagging the agent's own synthetic mouse events (or comparing cursor deltas against expected synthetic trajectories), the host detects physical mouse movement or keystrokes from the human user and automatically pauses the agent before it fights the user for cursor focus (**Inference**).
   - **Isolated virtual desktop execution.** Where full concurrency is needed, running the agent inside an isolated virtual desktop—such as UFO2's Picture-in-Picture (PiP) mode—eliminates physical cursor contention altogether while keeping the agent visually observable (**Verified**, [Microsoft UFO2](https://arxiv.org/abs/2504.14603)).

---

## 5. Production Reference Architecture and Engineering Checklist

### 5.1 Layered Execution Pipeline

Combining hybrid grounding, normalized geometry, epoch-checked references, and deterministic gating yields a six-stage closed loop where the LLM proposes plans, while a local, deterministic host runtime owns observation, geometry, policy, and actuation (**Inference**):

```text
  +------------------------------------------------------------------------+
  | 1. OBSERVE (Local OS Host)                                             |
  |    - Query AXUIElement / UIA / AT-SPI2 (wake Electron/Chromium lazy AX)|
  |    - Capture display geometry (origin_L, size_L, backingScaleFactor)   |
  |    - Capture screenshot only when needed (low-res or fallback crop)    |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 2. PRUNE & INDEX                                                       |
  |    - Filter to visible interactive nodes; redact password AXValues     |
  |    - Emit compact #N table + increment monotonic snapshot_epoch        |
  |    - Detect opaque canvas/low-AX-density regions -> attach vision crop |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 3. PLAN (LLM / VLM)                                                    |
  |    - Propose structured action: {epoch, target: #N | norm_xy, op, arg} |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 4. DETERMINISTIC SAFETY GATE (Non-LLM Local Policy Engine)             |
  |    - Check kill-switch state & human pointer-override lock             |
  |    - Validate snapshot_epoch + live target window PID + rect drift     |
  |    - Enforce app allowlist/denylist, password guard, irreversible rule |
  |    - Escalate high-risk actions -> out-of-band floating confirmation   |
  +-----------------------------------+------------------------------------+
                                      | (APPROVED)
                                      v
  +------------------------------------------------------------------------+
  | 5. ACT (Normalized OS Actuator)                                        |
  |    - Prefer semantic AXAction / UIA Control Pattern                    |
  |    - Fallback: inverse-transform to logical coords -> CGEvent/SendInput|
  |      / libei (reject synthetic events on confirmation UI)              |
  +-----------------------------------+------------------------------------+
                                      |
                                      v
  +------------------------------------------------------------------------+
  | 6. VERIFY & AUDIT                                                      |
  |    - Re-query AX attributes + optional local crop diff                 |
  |    - Append immutable audit record (epoch, app, #N, policy, outcome)   |
  +------------------------------------------------------------------------+
```

### 5.2 Operational Metrics and Engineering Checklist

Teams operating desktop GUI agents in production should instrument the pipeline with five core Service Level Indicators (SLIs) (**Inference**):

| Metric | What It Measures | Target / Alert Signal |
| :--- | :--- | :--- |
| **AX Grounding Coverage (%)** | Share of actions resolved via semantic `#N` AX nodes vs. vision-coordinate fallback | Track per-app; sudden drop signals Electron lazy-AX regression or app UI rewrite |
| **Stale-Epoch Abort Rate (%)** | Share of proposed actions rejected by pre-act freshness/drift checks | Healthy non-zero floor catches race conditions; spikes >15% indicate planner latency too high for dynamic UI |
| **Post-Action Verification Pass Rate (%)** | Share of executed actions producing the expected AX/crop state transition on first try | Drops expose swallowed clicks, focus theft, or DPI transform regressions |
| **Gate Escalation & Block Rate** | Count of actions blocked by denylist/password guard or escalated to confirmation | Audit every unexpected block; spikes on untrusted apps indicate potential indirect prompt injection |
| **Kill-Switch Latency (ms)** | Wall-clock time from hardware hotkey press to zero synthetic events emitted | Must be deterministic and `< 50ms` locally, independent of LLM/network latency |

**Production Engineering Checklist (**Inference**):**

- **Permissions & capabilities checked at startup.** Preflight TCC Accessibility + Screen Recording on macOS, `PerMonitorV2` + integrity level on Windows, and `RemoteDesktop` portal + `libei` session on Wayland before accepting tasks.
- **Electron/Chromium wake-up handled cleanly.** Apply `AXManualAccessibility` / `AXEnhancedUserInterface`, poll briefly for renderer hydration, and re-apply on renderer PID restart.
- **Per-display coordinate normalization tested on mixed-DPI setups.** Verify negative secondary-monitor coordinates and mixed `1.0x` / `2.0x` (or `150%` / `100%`) scale factors with automated geometry unit tests.
- **No blind coordinate replay.** Require `snapshot_epoch` matching, window PID verification, and bounding-box drift bounds before every click or keystroke.
- **Secrets never enter model context.** Deterministically redact `AXSecureTextField` / `IsPassword` values at the observer layer before serialization, and respect OS Secure Input locks.
- **Deterministic gate and kill switch run locally.** Keep policy evaluation, out-of-band confirmation, synthetic-event rejection on confirmation buttons, and hardware kill switches inside the local host daemon—never inside the LLM prompt or remote orchestrator.
- **Append-only audit trail.** Log every observation epoch, resolved target metadata, policy decision, confirmation nonce, and post-action verification outcome (with sensitive inputs redacted) so every desktop action is reconstructable after the fact.
