# AESTHETICS.md — PV Station Visual Language

> **Status:** Source of truth for every UI surface in PV Station. Any developer or AI agent building or changing UI follows this file. When a rule here conflicts with a habit, a component library default or a generic "best practice", this file wins. Changes to this file go through a PR like code.
>
> **Visual references:** `documentation/design/references/` (see its `README.md`). They show the *feel*; this document defines the *rules*. Where a reference and a rule disagree, the rule wins.

---

## 1. Core Philosophy & Vibe

PV Station should feel like a **precision instrument you could drop on a workbench**: a machined chassis with modules screwed into it, hardware switches, an LCD readout, and a single orange signal light that tells you what is live. It is not a website and it is not a SaaS dashboard.

### 1.1 The mental model
| Principle | What it means in pixels |
| --- | --- |
| **Chassis + modules** | The window is a chassis (darkest or palest surface). Every panel is a module seated in it, separated by visible `1px` seams. Nothing floats. |
| **Exposed grid** | Structure is shown, not hidden: hairline borders, ruled dividers, labelled compartments. If two regions are different, a line says so. |
| **Functional honesty** | Every visual element maps to a function or a state. A glow means "powered/active". An orange edge means "armed/selected". A recess means "pressed/latched". Decoration that encodes nothing is deleted. |
| **Tactile states** | Controls have physical states: *raised* (idle), *pressed* (momentary), *latched* (on), *disabled* (unpowered). The state is visible from 1 m away. |
| **Labels like silkscreen** | Small, uppercase, monospaced, tracked-out labels, as if printed on the panel. Values are tabular digits, right-aligned, with units. |
| **The image is sacred** | PV Station edits photographs. The UI must never tint, glow onto or compete with the canvas. All character lives in the chrome; the canvas area is neutral grey and silent. |

### 1.2 Vibe words
**Use:** machined, anodised, silkscreened, calibrated, detented, latched, matte, instrument-grade, terse.
**Never:** friendly, bubbly, playful, glassy, airy, soft, delightful, "modern SaaS".

### 1.3 Density
This is a pro desktop tool, not a touch app. Base type is `12px`, control height is `22px`, and panels are dense. Comfort comes from **alignment and rhythm**, not from whitespace.

---

## 2. Color Palette & Surface Hierarchy

Dark mode ("Carbon") is the **default**. Light mode ("Lab") is a full peer, not an afterthought. Both use the same token names; components never hard-code hex values.

### 2.1 Dark mode: Carbon
| Token | Hex | Role |
| --- | --- | --- |
| `--chassis` | `#121211` | Window background, gutters between modules (carbon black) |
| `--surface-1` | `#1C1C1B` | Module body (panel background) |
| `--surface-2` | `#232322` | Compartment inside a module, panel header strip, list rows (alternate) |
| `--surface-raised` | `#2C2C2B` | Idle buttons, knobs, switch thumbs: anything you can press |
| `--surface-recessed` | `#0E0E0D` | Pressed/latched controls, input fields, slider grooves, wells |
| `--lcd-bg` | `#0B0C0B` | LCD readout panels |
| `--hairline` | `#3A3A38` | Default 1px structural border/seam |
| `--hairline-strong` | `#4A4A47` | Module outer frame, focused compartment, ruler ticks |
| `--hairline-highlight` | `#FFFFFF0F` | 1px top-edge bevel highlight on raised controls (6% white) |
| `--text-1` | `#E8E6E1` | Primary text and values (13.7:1 on surface-1) |
| `--text-2` | `#A3A19B` | Labels, secondary text (6.6:1 on surface-1) |
| `--text-3` | `#6F6D68` | Units, placeholder, disabled. Never for essential info (3.3:1) |
| `--lcd-text` | `#DDE8D6` | LCD digits (faint phosphor tint, 15.5:1 on lcd-bg) |
| `--pasteboard` | `#2A2A2A` | Area around the canvas. **Strictly neutral (R=G=B).** |

### 2.2 Light mode: Lab (anodised aluminium + warm PCB off-white)
| Token | Hex | Role |
| --- | --- | --- |
| `--chassis` | `#CFCEC8` | Window background, gutters (anodised aluminium grey) |
| `--surface-1` | `#F1F0EB` | Module body (warm PCB off-white) |
| `--surface-2` | `#E8E7E1` | Compartments, header strips, alternate rows |
| `--surface-raised` | `#FAFAF7` | Idle buttons, knobs, thumbs |
| `--surface-recessed` | `#DEDDD6` | Pressed/latched controls, inputs, grooves |
| `--lcd-bg` | `#D9DAD0` | E-ink style readout |
| `--hairline` | `#C4C3BC` | Default 1px seam |
| `--hairline-strong` | `#A9A8A1` | Module frame, focused compartment |
| `--hairline-highlight` | `#FFFFFFB3` | Top-edge bevel highlight (70% white) |
| `--text-1` | `#1A1A18` | Primary text (15.3:1 on surface-1) |
| `--text-2` | `#55544F` | Labels (6.7:1) |
| `--text-3` | `#86847E` | Units, disabled (3.3:1, non-essential only) |
| `--lcd-text` | `#1E201B` | E-ink digits (11.7:1 on lcd-bg) |
| `--pasteboard` | `#B4B4B4` | Area around the canvas. **Strictly neutral (R=G=B).** |

### 2.3 Functional accents
Accents are **signals, not decoration**. Each has exactly one meaning. Each accent has a **signal** value (fills, LEDs, indicator lines, focus rings; ≥3:1 non-text contrast) and an **ink** value (text and icons; ≥4.5:1 on every surface it is used on).

| Accent | Meaning (the only allowed use) | Dark signal | Dark ink | Light signal | Light ink |
| --- | --- | --- | --- | --- | --- |
| **International Orange** | Active / armed / selected / focus / the one primary action | `#FF5A1F` | `#FF6A33` | `#D94400` | `#B23A00` |
| **Phosphor Green** | OK / running / ready / saved / local (later: local engine) | `#3DFF7F` | `#3DFF7F` | `#0C8A3B` | `#0B6B2E` |
| **Warning Amber** | Caution / pending / unsaved changes / slow / (later: cloud) | `#FFB000` | `#FFB000` | `#A87100` | `#7A5200` |
| **Fault Red** | Error / destructive action / data loss risk | `#FF3B30` | `#FF5A4F` | `#C8221A` | `#A61B14` |

- **Text on an orange fill** is `var(--on-accent)`: `#111111` on dark-mode orange (6.1:1), `#000000` on light-mode orange (4.8:1). Never white (3.1:1, fails).
- **Orange budget:** at most **one** orange-filled control per module, and at most **three** orange elements visible in the whole window at rest (e.g. active tool, active layer edge, primary button). If more things look orange, something is wrong.
- **No other hues** in the chrome. No blue, no purple, no teal. Information that is not one of the four signals is expressed with greyscale, weight, position or an icon.
- Accents never touch the canvas or pasteboard: no orange glow on the canvas edge, no coloured selection fill over the image (selection = marching ants only, black/white).

### 2.4 Surface hierarchy rules
1. Depth order, back to front: `chassis` → `surface-1` (module) → `surface-2` (compartment) → `surface-raised` (control). A control is always the lightest (dark mode) or brightest (light mode) thing in its compartment. `surface-recessed` sits *below* the compartment it is in.
2. Never stack more than **three** surface levels inside one module.
3. Adjacent surfaces of the same level are separated by a `1px var(--hairline)`, never by a colour shift alone.
4. **Colour-critical zones are neutral:** the pasteboard, the area behind colour swatches, the histogram background and the colour picker use pure neutral greys (`R=G=B`), with no grain, no dot pattern and no warm tint.

---

## 3. Typography System

### 3.1 Font stack
All fonts are **bundled with the app** (installed from npm, `@fontsource` packages, SIL OFL 1.1). No CDN, no runtime font requests: the app makes no network calls.

| Role | Family | Package | Weights used |
| --- | --- | --- | --- |
| **UI / grotesk** (panel titles, menus, dialog text) | Space Grotesk | `@fontsource-variable/space-grotesk` | 400, 500, 600 |
| **Data / mono** (labels, values, numbers, status, shortcuts) | JetBrains Mono | `@fontsource-variable/jetbrains-mono` | 400, 500, 600 |
| **Display / dot-matrix** (LCD readouts only) | Doto | `@fontsource/doto` | 500, 700 |

```css
--font-ui:      "Space Grotesk Variable", "Space Grotesk", "Segoe UI", system-ui, sans-serif;
--font-mono:    "JetBrains Mono Variable", "JetBrains Mono", "Cascadia Mono", Consolas, monospace;
--font-display: "Doto", "JetBrains Mono Variable", monospace;
```

### 3.2 Where each family goes
- **Mono is the default for anything that is data:** every number, every label, every unit, layer metadata, coordinates, zoom %, dimensions, shortcuts, status bar text and option-bar labels.
- **Grotesk** is for human sentences and names: menu items, dialog body copy, button captions with more than one word, layer names, document tab names.
- **Doto** is only for LCD readout panels (§5.6) at `≥18px`. Never for body text, never below 18px, never for anything the user must read quickly in a list.

### 3.3 Numeric rules (non-negotiable)
```css
.num, input[type="number"], [data-value] {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums slashed-zero;
  font-feature-settings: "tnum" 1, "zero" 1;
  text-align: right;
}
```
- Values are right-aligned in a fixed-width field so digits do not jump while scrubbing.
- Units follow the value in `--text-3` with a thin space: `100` `%`, `3840 × 2160` `px`, `+1.50` `EV`.
- Signed values show the sign: `+12`, `-4`, `0`.
- Fixed decimals per parameter (opacity `0` decimals, exposure `2`, gamma `2`). Do not drop trailing zeros.
- Use `×` (U+00D7) for dimensions, `−` (U+2212) for negative values in readouts and `–` (U+2013) for ranges.

### 3.4 Type scale
| Token | Size / line-height | Family | Weight | Case & tracking | Use |
| --- | --- | --- | --- | --- | --- |
| `--type-micro` | `9px / 12px` | mono | 500 | UPPERCASE, `0.10em` | Tick labels, LED captions, tiny tags |
| `--type-label` | `10px / 14px` | mono | 500 | UPPERCASE, `0.08em` | Control labels, column headers, status bar |
| `--type-value` | `11px / 16px` | mono | 400 | as-is, `0` | Numeric values, fields, coordinates |
| `--type-body` | `12px / 16px` | ui | 400 | sentence case, `0` | Menus, layer names, dialog copy |
| `--type-title` | `11px / 16px` | ui | 600 | UPPERCASE, `0.06em` | Module/panel titles |
| `--type-heading` | `14px / 20px` | ui | 600 | UPPERCASE, `0.04em` | Dialog titles, Models screen section headers |
| `--type-lcd-s` | `18px / 20px` | display | 700 | as-is, `0.02em` | Small readouts (status LCD) |
| `--type-lcd-m` | `28px / 30px` | display | 700 | as-is, `0.02em` | Primary readouts |
| `--type-lcd-l` | `40px / 40px` | display | 700 | as-is, `0.02em` | Hero readout (e.g. zoom in Navigator, later VRAM) |

Rules:
- Only these sizes. No `13px`, no `15px`, no viewport units for type.
- Weights only `400 / 500 / 600` (`700` only for Doto). No light/thin weights.
- **UPPERCASE text always has positive tracking** (`≥0.04em`). Sentence-case text never has tracking.
- No italics anywhere in the chrome.
- Truncate with `text-overflow: ellipsis`; never wrap labels. Layer names may truncate in the middle (`Hero_relit…_v3`).

### 3.5 Copy style
- Terse, technical, uppercase labels: `OPACITY`, `BLEND`, `FEATHER`, not "Layer opacity setting".
- Module titles use the `//` separator for context: `LAYERS // 12`, `PROPERTIES // CURVES`, `HISTORY // 48/50`.
- Counters are zero-padded to their maximum width: `08/16`, `048/050`.
- Status is a noun or state, never a sentence: `SAVED`, `UNSAVED`, `READ ERROR`, `GPU: WEBGL2`.
- No exclamation marks, no emoji, no "Oops!", no "Awesome!".

---

## 4. Layout & Exposed Grid Rules

### 4.1 Base unit
- Base unit: **`4px`**. Every margin, padding, gap, height and width is a multiple of 4, except hairlines (`1px`) and the `2px` press offset.
- Spacing tokens: `--sp-1: 4px`, `--sp-2: 8px`, `--sp-3: 12px`, `--sp-4: 16px`, `--sp-6: 24px`, `--sp-8: 32px`. Nothing else.
- Control heights: `--h-compact: 18px` (dense lists), `--h-control: 22px` (default), `--h-large: 28px` (dialog primary actions). Toolbar buttons: `28 × 28px`.

### 4.2 Borders and seams
- **All structure is drawn with `1px solid` lines.** `var(--hairline)` inside modules, `var(--hairline-strong)` for module frames.
- Adjacent modules share a **single** seam: collapse borders (`margin: -1px` or grid gaps of `1px` showing `--hairline` behind), never `2px` double lines.
- Section dividers inside a module: full-width `1px` rule, with an optional `--type-micro` label set into it on the left (`— ADJUSTMENT —` style: label on `--surface-1`, line continues after it).
- Borders are always solid. No dashed borders except the crop/transform guides on the canvas (`1px dashed`, black/white alternating).

### 4.3 Radii
| Element | Radius |
| --- | --- |
| Modules, panels, dialogs, menus, popovers, tooltips | `0` |
| Buttons, inputs, selects, switch tracks, tags | `2px` (max) |
| LEDs, knob caps, radio dots | `50%` (they are physically round) |
| Everything else | `0` |

- **Chamfered corners** (optional, top-level modules and dialogs only): a `4px` 45° chamfer via `clip-path`, never a rounded corner:
  ```css
  .chamfer { clip-path: polygon(4px 0, 100% 0, 100% calc(100% - 4px), calc(100% - 4px) 100%, 0 100%, 0 4px); }
  ```
  A chamfered element draws its border with an inset `outline` or a pseudo-element, because `border` is clipped.

### 4.4 Module anatomy (bento compartments)
Every panel is a module built from the same parts:
```
┌───────────────────────────────────────────┐  ← 1px --hairline-strong frame
│ LAYERS // 12                  [◉] [≡]     │  ← header strip: 24px, --surface-2, title left, status/LEDs right
├───────────────────────────────────────────┤  ← 1px --hairline
│ BLEND [Normal      ▾]   OPACITY [ 100 %]  │  ← compartment: --surface-1, padding 8px
├───────────────────────────────────────────┤
│ ▣ Background                         🔒   │  ← list rows: 28px (18px compact), 1px seams between rows
│ ...                                       │
├───────────────────────────────────────────┤
│ [+] [▣] [fx] [🗑]                 08 LAYERS │  ← footer strip: 24px, --surface-2, actions left, readout right
└───────────────────────────────────────────┘
```
- Header strip: `24px` tall, `0 8px` padding, `--type-title`. Right side: LEDs, counters, panel menu.
- Compartment padding: `8px`. Gap between controls in a row: `8px`; between label and control: `4px`.
- Labels sit **above** their control (silkscreen style) for knobs and sliders, and **left** of fields in option bars.
- **Fastener marks** (the screw dots in the references) are allowed **only** on the four corners of top-level dock modules and dialogs: a `4px` circle in `--hairline-strong` with a `1px` slot, inset `4px` from the corner. Never inside lists, never on buttons, never on the canvas. They are optional; when in doubt, omit them.

### 4.5 Workspace grid (PV Station)
```
┌ MENU BAR 24px ───────────────────────────────────────────────────────────┐
├ OPTIONS BAR 32px (tool options, all mono labels) ────────────────────────┤
│TOOL│ TABS 24px ─────────────────────────────────────────┤ RIGHT DOCK     │
│BAR │                                                     │ 280px default  │
│40px│                CANVAS on PASTEBOARD                 │ (240–480px)    │
│    │          (neutral grey, no texture, no accents)     │ PROPERTIES     │
│    │                                                     │ ───────────    │
│    │                                                     │ LAYERS         │
├ STATUS BAR 22px: ZOOM │ 3840 × 2160 PX │ 8-BIT SRGB │ GPU: WEBGL2 │ ● SAVED ┤
└──────────────────────────────────────────────────────────────────────────┘
```
- The chassis colour shows through `1px` seams between all regions.
- Rulers: `16px` wide, `--surface-2`, ticks in `--hairline-strong`, numbers in `--type-micro` mono.
- Dock modules stack vertically with `1px` seams; each can collapse to its `24px` header strip.
- The status bar is a row of compartments separated by `1px` vertical seams, every cell mono `--type-label`.

### 4.6 Blueprint spacing
- Align everything to the 4px grid **and** to the left edge of the compartment content box. Labels, values and icons in a column share one left edge.
- Numbers right-align to a shared right edge within a compartment.
- Empty states use a dot-matrix field (§6.2) with one mono line, e.g. `NO DOCUMENT // FILE > NEW (CTRL+N)`.

---

## 5. Tactile Component Specifications

Every interactive component implements these five states, visibly distinct: **idle (raised)**, **hover**, **pressed (momentary)**, **latched/on**, **disabled**. Plus **focus-visible** for keyboard users.

### 5.1 Buttons
```css
.btn {
  height: var(--h-control);
  padding: 0 var(--sp-2);
  font: 500 var(--type-label-size)/1 var(--font-mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-1);
  background: var(--surface-raised);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-control);           /* 2px */
  box-shadow:
    inset 0 1px 0 var(--hairline-highlight),        /* machined top edge */
    0 1px 0 var(--shadow-hard);                     /* hard 1px drop, zero blur */
  transform: translateY(0);
  transition: transform var(--dur-press) var(--ease-snap),
              box-shadow var(--dur-press) var(--ease-snap),
              background-color var(--dur-instant) linear;
}
.btn:hover        { background: var(--surface-raised-hover); }
.btn:active,
.btn[data-pressed] {
  transform: translateY(1px);                       /* physical press: travels down 1px */
  background: var(--surface-recessed);
  box-shadow: inset 0 1px 0 var(--shadow-hard);     /* now recessed */
}
.btn[aria-pressed="true"] {                         /* latched: stays down + LED */
  transform: translateY(1px);
  background: var(--surface-recessed);
  box-shadow: inset 0 1px 0 var(--shadow-hard), inset 0 -2px 0 var(--accent-signal);
  color: var(--accent-ink);
}
.btn:disabled { color: var(--text-3); background: var(--surface-2); box-shadow: none; border-color: var(--hairline); cursor: default; }
.btn:focus-visible { outline: 1px solid var(--accent-signal); outline-offset: 1px; }
```
- **Primary button** (one per module/dialog max): `background: var(--accent-signal)`, `color: var(--on-accent)`, `border-color: var(--accent-signal)`; pressed shifts `1px` and darkens to `--accent-signal-press`.
- **Destructive button:** idle like `.btn` with `color: var(--fault-ink)`; only the confirmation step uses a `--fault-signal` fill.
- **Icon/tool buttons:** `28 × 28px`, icon `16px`, no label. Active tool = latched state with a `2px` orange bar on the **left** edge (toolbar) instead of the bottom. Tooltip shows `NAME (SHORTCUT)` in mono.
- Shadows: `--shadow-hard` is `#000000` at 60% in dark mode and `#00000033` in light mode. **Blur radius is always `0`.**

### 5.2 Toggle switches (hardware slide switch)
- Track: `28 × 14px`, `border-radius: 2px`, `background: var(--surface-recessed)`, `border: 1px solid var(--hairline-strong)`, `box-shadow: inset 0 1px 0 var(--shadow-hard)`.
- Thumb: `12 × 12px` square (`radius 1px`), `var(--surface-raised)`, with three `1px` vertical grip lines in `--hairline-strong` at the centre, `box-shadow: inset 0 1px 0 var(--hairline-highlight), 0 1px 0 var(--shadow-hard)`.
- Off: thumb left. On: thumb right (`transform: translateX(14px)`), track gets a `1px` inner line in the accent signal colour and the switch's LED (§5.3) lights.
- Movement: `transform var(--dur-detent) var(--ease-detent)`. No bounce. No colour fade on the track.
- Always labelled with a mono caption and explicit state text: `OFFLINE [■□] OFF` / `ON`.

### 5.3 LED status indicators
```css
.led {
  width: 6px; height: 6px; border-radius: 50%;
  background: var(--led-off);                       /* dark: #2A2A28, light: #BDBCB5 */
  box-shadow: inset 0 1px 1px rgba(0,0,0,0.5);      /* unlit lens */
}
.led[data-on] {
  background: var(--led-color);                     /* one of the four signal colours */
  box-shadow: 0 0 4px 0 var(--led-glow),            /* --led-color at 55% alpha */
              inset 0 0 1px rgba(255,255,255,0.6);
}
.led[data-blink] { animation: led-blink 1s steps(1, end) infinite; }
@keyframes led-blink { 50% { background: var(--led-off); box-shadow: inset 0 1px 1px rgba(0,0,0,0.5); } }
```
- Sizes: `6px` default, `4px` in dense rows, `8px` max (module header).
- The LED glow is the **only blurred effect allowed** in the entire UI, max `4px`, and it stays inside the chrome.
- LEDs pair with a `--type-micro` caption: `● SAVED`, `● GPU`, `● UNSAVED` (amber).
- Blinking only for live activity (saving, loading, later: model inference). Never blink for decoration. Reduced motion: no blink, solid on.

### 5.4 Rotary controls (knobs)
Knobs are for **cyclic or angular** parameters only: hue shift, rotation angle, brush angle, later: light direction. Linear quantities (opacity, size, exposure) use faders or fields.
- Cap: `28px` (default) or `20px` (compact) circle, `var(--surface-raised)`, `border: 1px solid var(--hairline-strong)`, top highlight `inset 0 1px 0 var(--hairline-highlight)`, hard drop `0 1px 0 var(--shadow-hard)`. Optional knurl: `repeating-conic-gradient(var(--hairline) 0 2deg, transparent 2deg 12deg)` at 50% opacity.
- Indicator: a `2px × 8px` line in `--accent-signal` from the rim towards the centre.
- Tick ring: 270° arc (−135° to +135°), ticks every 27° (`11` ticks), `1px × 3px` in `--hairline-strong`; the zero/default tick is `--text-2`.
- Interaction: **vertical drag**, `1px = 1 step`; `Shift` = fine (0.1 step); `Alt`-click or double-click = reset to default; mouse wheel = one detent per notch; arrow keys = ±1, `Shift`+arrow = ±10.
- Rotation follows the pointer **directly with no easing**. Wheel/keyboard steps snap with `var(--dur-detent) var(--ease-detent)`.
- **Every knob has a numeric readout** directly below it (mono, `--type-value`, editable on click). The knob is never the only way to set a value.
- ARIA: `role="slider"`, `aria-valuemin/max/now`, `aria-valuetext` with the unit.

### 5.5 Linear faders & numeric fields
- **Fader groove:** `2px` tall (horizontal) or wide (vertical), `var(--surface-recessed)`, `1px` inset hard shadow. Tick marks every 10% in `--hairline-strong`, `3px` long.
- **Fader cap:** `10 × 16px` (horizontal: `16 × 10px`), `radius 1px`, `var(--surface-raised)`, with a centred `1px` line in `--accent-signal`. Hard `1px` drop shadow; pressed while dragging (`translateY(1px)`, shadow removed).
- The filled portion of the groove (default → value) is `--text-3`, **not orange**; orange is only the cap's index line.
- **Numeric field:** `height 22px`, `var(--surface-recessed)`, `1px solid var(--hairline)`, `radius 2px`, mono, right-aligned, tabular, unit suffix in `--text-3`. Focus: `1px` orange outline, contents selected.
- **Scrubby labels:** dragging horizontally on a field's label scrubs its value (`cursor: ew-resize`), same modifiers as knobs.
- Faders, fields and knobs commit live while dragging (canvas updates) and push **one** history step on release.

### 5.6 LCD / e-ink readout panels
```css
.lcd {
  background: var(--lcd-bg);
  color: var(--lcd-text);
  font-family: var(--font-display);
  font-variant-numeric: tabular-nums;
  border: 1px solid var(--shadow-hard);
  box-shadow: inset 0 1px 0 var(--shadow-hard),           /* sunk into the panel */
              0 1px 0 var(--hairline-highlight);           /* bezel catch-light */
  border-radius: 0;
  padding: var(--sp-2) var(--sp-3);
  background-image: repeating-linear-gradient(to bottom,   /* scanlines, dark mode only */
    rgba(255,255,255,0.025) 0 1px, transparent 1px 3px);
}
.lcd__ghost { color: var(--lcd-ghost); }                  /* unlit segments: "888.8" behind the value at 8% */
.lcd__caption { font: 500 9px/12px var(--font-mono); letter-spacing: 0.1em; text-transform: uppercase; color: var(--text-2); }
```
- Use LCDs for **live machine state**, never for static labels: zoom %, cursor X/Y, document dimensions in the Navigator, brush size while resizing, later: VRAM, model load, inference progress.
- Layout: big value (`--type-lcd-m`) with its unit in mono `--type-label` baseline-aligned to the right; captions (`ZOOM`, `X`, `Y`) in `.lcd__caption` above or on a second line, as in reference 03.
- Optional **ghost digits** (`888.8` at 8% opacity behind the value) for segment-display realism; only on readouts with fixed digit counts.
- Light mode = e-ink: `--lcd-bg #D9DAD0`, `--lcd-text #1E201B`, **no scanlines, no ghosting**.
- Max **one** `--type-lcd-l` readout per screen.

### 5.7 Inputs, selects, menus, tooltips
- **Selects/dropdowns:** look like fields (recessed), caret is a `▾` glyph in mono, the menu opens **instantly** (no animation), `0` radius, `1px --hairline-strong` frame, `0 2px 0 var(--shadow-hard)` hard drop, rows `22px`, the hovered row inverts (`--text-1` background, `--surface-1` text) like a selected LCD line.
- **Menu bar menus:** same as selects. Shortcuts right-aligned in mono `--text-2`. Disabled items in `--text-3` with the reason as a suffix (`COMING IN A LATER PHASE`).
- **Tooltips:** `--surface-2`, `1px --hairline-strong`, mono `--type-label`, `0` radius, appear after `400ms` hover with no fade, disappear instantly.
- **Checkboxes:** `12 × 12px` square, recessed; checked = a `6 × 6px` orange square in the centre (no tick mark). **Radios:** `12px` circle, recessed; selected = `6px` orange dot.

### 5.8 Dialogs
- Modal dialogs are modules: `0` radius (optional chamfer), `1px --hairline-strong` frame, header strip with `--type-heading` title, footer strip with actions right-aligned (primary rightmost).
- Backdrop: flat `#000000` at 50% (dark) / `#1A1A18` at 30% (light). **No blur.**
- Width: multiples of 40px (`400px`, `480px`, `560px`). Open/close in ≤`100ms` with no scale animation (see §7).

### 5.9 Layers panel rows (signature component)
- Row height `28px` (compact mode `22px`), `1px` seams, thumbnail `20 × 20px` on a neutral checkerboard (`#808080` / `#A0A0A0` 4px squares, colour-critical).
- Active layer: `--surface-2` background + a `2px` orange bar on the left edge. **Not** a full orange fill.
- Visibility toggle: a square eye icon button; hidden layers render the name in `--text-3`.
- Lock: icon only when locked. Blend mode and opacity appear in mono `--text-2` on the right when not `Normal / 100`.
- Adjustment layers show a `16px` monoline glyph (curve, levels bars, HSL wheel, ±EV) instead of a thumbnail.

---

## 6. Texture & Depth

### 6.1 Depth is built from three things only
1. **Hairlines** (`1px` borders and seams).
2. **Hard bevels:** a `1px` top highlight (`--hairline-highlight`) and a `1px` bottom hard shadow (`--shadow-hard`), blur `0`.
3. **Recess:** a `1px` inset hard shadow on wells, fields, grooves and pressed controls.

Elevation is **never** shown with blurred drop shadows, glows (other than LEDs), gradients or translucency. The only allowed non-zero blur values in the whole stylesheet are the LED glow (`≤4px`) and the LED lens inset (`1px`).

### 6.2 Grain and dot matrix
- **Grain:** a static noise texture on the **chassis** and **module bodies** only, at `opacity 0.035` (dark) / `0.05` (light), via an inline SVG data URI. Never animated.
  ```css
  --grain: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 1 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>");
  .chassis::before { content: ""; position: absolute; inset: 0; background-image: var(--grain); opacity: var(--grain-opacity); pointer-events: none; mix-blend-mode: overlay; }
  ```
- **Dot matrix:** a `1px` dot on an `8px` grid for empty states, the welcome screen, header strips of empty modules and the area behind LCD captions:
  ```css
  --dot-matrix: radial-gradient(circle, var(--hairline) 0.75px, transparent 1px) 0 0 / 8px 8px;
  ```
- **Forbidden zones for any texture or pattern:** the canvas, the pasteboard, colour swatches, the colour picker, histograms, layer thumbnails and any image preview. These stay flat and neutral so colour judgement is never biased.

### 6.3 Dividers
- Use `1px` rules for every separation. Never use spacing alone to separate unrelated groups inside a module, and never use a shadow to separate.
- Vertical dividers in option bars and the status bar: `1px` × full height of the bar, `--hairline`.

### 6.4 Banned depth effects
Glassmorphism, `backdrop-filter` of any kind, frosted panels, neumorphism (soft double shadows), gradient fills on surfaces or buttons, inner glows, coloured shadows and `filter: drop-shadow` on UI elements.

---

## 7. Motion & Micro-interactions

### 7.1 Principles
- **Mechanical, not organic.** Things snap, latch and detent. They do not float, drift, bounce or breathe.
- **Instant feedback:** the visual response to a pointer-down starts in the same frame (`≤16ms`). Hover changes are instant (`0ms` colour swap is fine).
- **Motion encodes physical travel only:** a switch thumb sliding, a button travelling 1px, a fader cap moving. Nothing appears by fading in from nowhere or scaling up from a point.

### 7.2 Tokens
| Token | Value | Use |
| --- | --- | --- |
| `--dur-instant` | `0ms` | Hover colour, menu open, tooltip show/hide, tab switch |
| `--dur-press` | `40ms` | Button press/release travel |
| `--dur-detent` | `80ms` | Switch thumb, knob/fader keyboard step, segmented control |
| `--dur-panel` | `100ms` | Panel collapse/expand, dialog open/close (max anything may take) |
| `--ease-snap` | `cubic-bezier(0.2, 0, 0, 1)` | Press, panel, dialog: fast start, hard stop |
| `--ease-detent` | `cubic-bezier(0.5, 0, 0.1, 1)` | Switch/knob detents: a decisive click into place |
| `steps(n, end)` | n = number of detents | Stepped value changes, LED blink, LCD digit roll |

- **Maximum duration anywhere: `100ms`.** Nothing in the UI animates longer, except progress indicators, which are driven by real progress.
- **No overshoot** (`cubic-bezier` y-values stay within `0..1`), no spring physics, no `ease-in-out` on UI chrome.
- Direct manipulation (dragging a knob, fader, canvas pan, layer reorder) follows the pointer **1:1 with no easing and no inertia**.
- Layer drag-reorder: the dragged row lifts with a `1px --accent-signal` outline (no shadow); the drop target is a `2px` orange insertion line. Rows snap into place in `--dur-detent`.
- Dialogs: appear at full size with an `opacity 0 → 1` over `--dur-panel` at most, with no scale or slide. Close instantly.
- Loading: an LED blinking (`steps`) plus a mono counter (`LOADING 042%`) or a segmented bar (10 segments filling in `steps(10)`), never a spinner circle and never a shimmer skeleton.

### 7.3 Detent feedback
- Knobs and faders with discrete values (blend modes, brush presets, ticks) snap to detents; the LCD/readout value changes in the same frame.
- Optional detent "tick": the tick mark under the indicator briefly brightens to `--text-1` for `--dur-detent`.
- No audio in Phase 1.

### 7.4 Reduced motion
```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0ms !important; animation: none !important; }
}
```
LEDs stay solid instead of blinking; all state changes remain visible through colour and position.

---

## 8. Anti-Patterns (Strict "DO NOT" List)

Any of these in a PR is a review blocker.

**Colour**
- ❌ Purple, violet, indigo or blue in the chrome. No blue links, no blue focus rings, no blue selection highlights.
- ❌ Gradients of any kind on surfaces, buttons, headers or text (`linear-gradient` is allowed only for scanlines, checkerboards and the knob knurl defined above).
- ❌ Orange used as decoration, or more than one orange-filled control per module.
- ❌ Tinted greys around the canvas. The pasteboard and colour-critical zones are `R=G=B`.
- ❌ White text on orange fills (use `--on-accent`).

**Shape**
- ❌ `border-radius` above `2px` on anything rectangular. Specifically no `8px`, `12px`, `16px`, `24px` or `9999px` pill buttons.
- ❌ Cards with rounded corners and soft shadows. Modules are rectangles with hairline frames.
- ❌ Floating action buttons, floating panels with gaps around them, centred hero layouts.

**Depth**
- ❌ Blurred drop shadows (`box-shadow` with blur > 0), except the LED glow.
- ❌ `backdrop-filter`, glassmorphism, frosted overlays, neumorphism.
- ❌ Elevation by shadow stacks (Material-style z-levels).

**Type**
- ❌ **Inter**, Roboto, Open Sans, Poppins, Montserrat, SF Pro as a brand face, or any font loaded from a CDN.
- ❌ Proportional digits in any value, table or readout.
- ❌ Font sizes outside the scale, light/thin weights, italics in the chrome, letter-spaced lowercase.
- ❌ Doto below `18px` or outside LCD panels.

**Content**
- ❌ Corporate Memphis: flat cartoon people, blobby abstract shapes, wavy section dividers, confetti.
- ❌ Stock photos or filler illustrations in empty states, onboarding or dialogs. Empty states are dot-matrix plus one mono line.
- ❌ Emoji, exclamation marks, cutesy microcopy ("Oops!", "Let's get creative!").
- ❌ Marketing-style badges ("NEW!", "PRO") with coloured pill backgrounds.

**Motion**
- ❌ Animations longer than `100ms`, bounce/spring/overshoot easing, parallax, hover lift (`translateY(-2px)` on hover), scale-on-hover, shimmer skeletons and spinner circles.
- ❌ Animating anything on the canvas or pasteboard as UI decoration.

**Components**
- ❌ Importing a component library's default theme (MUI, Chakra, Ant, shadcn defaults, Bootstrap). Primitives may be used for behaviour/accessibility only, restyled entirely to these tokens.
- ❌ Hard-coded hex values in components. Use the tokens below.
- ❌ Icons with rounded, filled or duotone styles. Icons are `16px` monoline, `1.5px` stroke, `stroke-linecap: square`, `stroke-linejoin: miter`, aligned to the pixel grid.

---

## 9. Accessibility Floor (part of the aesthetic, not an exception to it)
- Text contrast ≥ **4.5:1** (`--text-1`, `--text-2`, all `*-ink` colours on their surfaces, verified above). `--text-3` is for non-essential information only.
- Non-text indicators (focus rings, LEDs, switch states, fader index lines) ≥ **3:1** against their background.
- State is never colour-only: latched = recessed + accent line, LED + caption text, errors carry a text label.
- Focus is always visible: `outline: 1px solid var(--accent-signal); outline-offset: 1px;` on `:focus-visible`. Never remove outlines without a replacement.
- Minimum pointer target `20 × 20px` (desktop density); toolbar targets `28 × 28px`.
- Every knob/fader/switch is keyboard operable with the bindings in §5.4 and exposes ARIA value attributes.

---

## 10. Implementation Notes
- Tokens live in `src/app/theme.css` as CSS custom properties, exactly as in §11. Themes switch by `data-theme="carbon" | "lab"` on `<html>`; default `carbon`.
- Components consume tokens only (`var(--…)`). Adding a token means editing this document first.
- Fonts are imported once in `src/main.tsx` from the `@fontsource` packages listed in §3.1.
- Before merging UI work, compare it side by side with the references in `documentation/design/references/` and run through §8.

---

## 11. CSS Custom Properties

```css
:root,
[data-theme="carbon"] {
  /* surfaces */
  --chassis: #121211;
  --surface-1: #1C1C1B;
  --surface-2: #232322;
  --surface-raised: #2C2C2B;
  --surface-raised-hover: #333331;
  --surface-recessed: #0E0E0D;
  --pasteboard: #2A2A2A;
  --lcd-bg: #0B0C0B;
  /* lines & bevels */
  --hairline: #3A3A38;
  --hairline-strong: #4A4A47;
  --hairline-highlight: #FFFFFF0F;
  --shadow-hard: #00000099;
  /* text */
  --text-1: #E8E6E1;
  --text-2: #A3A19B;
  --text-3: #6F6D68;
  --lcd-text: #DDE8D6;
  --lcd-ghost: #DDE8D614;
  /* accents: signal (fills, LEDs, lines) / ink (text, icons) */
  --accent-signal: #FF5A1F;  --accent-signal-press: #E04A12;  --accent-ink: #FF6A33;
  --ok-signal: #3DFF7F;      --ok-ink: #3DFF7F;
  --warn-signal: #FFB000;    --warn-ink: #FFB000;
  --fault-signal: #FF3B30;   --fault-ink: #FF5A4F;
  --on-accent: #111111;
  --led-off: #2A2A28;
  /* texture */
  --grain-opacity: 0.035;
  --dot-matrix: radial-gradient(circle, var(--hairline) 0.75px, transparent 1px) 0 0 / 8px 8px;

  /* type */
  --font-ui: "Space Grotesk Variable", "Space Grotesk", "Segoe UI", system-ui, sans-serif;
  --font-mono: "JetBrains Mono Variable", "JetBrains Mono", "Cascadia Mono", Consolas, monospace;
  --font-display: "Doto", "JetBrains Mono Variable", monospace;
  --type-micro-size: 9px;    --type-micro-lh: 12px;
  --type-label-size: 10px;   --type-label-lh: 14px;
  --type-value-size: 11px;   --type-value-lh: 16px;
  --type-body-size: 12px;    --type-body-lh: 16px;
  --type-title-size: 11px;   --type-title-lh: 16px;
  --type-heading-size: 14px; --type-heading-lh: 20px;
  --type-lcd-s: 18px; --type-lcd-m: 28px; --type-lcd-l: 40px;
  --track-label: 0.08em; --track-title: 0.06em; --track-micro: 0.10em;

  /* layout */
  --sp-1: 4px; --sp-2: 8px; --sp-3: 12px; --sp-4: 16px; --sp-6: 24px; --sp-8: 32px;
  --h-compact: 18px; --h-control: 22px; --h-large: 28px; --h-strip: 24px;
  --radius-0: 0; --radius-control: 2px; --chamfer: 4px;
  --line: 1px;

  /* motion */
  --dur-instant: 0ms; --dur-press: 40ms; --dur-detent: 80ms; --dur-panel: 100ms;
  --ease-snap: cubic-bezier(0.2, 0, 0, 1);
  --ease-detent: cubic-bezier(0.5, 0, 0.1, 1);

  color-scheme: dark;
}

[data-theme="lab"] {
  --chassis: #CFCEC8;
  --surface-1: #F1F0EB;
  --surface-2: #E8E7E1;
  --surface-raised: #FAFAF7;
  --surface-raised-hover: #FFFFFF;
  --surface-recessed: #DEDDD6;
  --pasteboard: #B4B4B4;
  --lcd-bg: #D9DAD0;
  --hairline: #C4C3BC;
  --hairline-strong: #A9A8A1;
  --hairline-highlight: #FFFFFFB3;
  --shadow-hard: #00000033;
  --text-1: #1A1A18;
  --text-2: #55544F;
  --text-3: #86847E;
  --lcd-text: #1E201B;
  --lcd-ghost: transparent;
  --accent-signal: #D94400;  --accent-signal-press: #BF3C00;  --accent-ink: #B23A00;
  --ok-signal: #0C8A3B;      --ok-ink: #0B6B2E;
  --warn-signal: #A87100;    --warn-ink: #7A5200;
  --fault-signal: #C8221A;   --fault-ink: #A61B14;
  --on-accent: #000000;
  --led-off: #BDBCB5;
  --grain-opacity: 0.05;
  color-scheme: light;
}
```
