---
name: Context Redline — Dialogs
description: The three dialog surfaces of Context Redline — the L2 run-creation dialog, the L0 migration confirmation and the run status card — designed as ledger pages you sign.
colors:
  # Chrome — observed from the DSH light theme. The host alias (var(--dsw-alias-*))
  # stays normative at runtime; these literals exist so this file is machine-readable.
  dialog-face: "#f4f4f5"
  surface-card: "#ffffff"
  surface-sunken: "#f4f4f5"
  surface-tint: "#f1f3f5"
  ink-primary: "#18181b"
  ink-secondary: "#52525b"
  ink-tertiary: "#6b7280"
  ink-caption: "#8b8b93"
  line-hairline: "#e4e4e7"
  line-visible: "#d4d4d8"
  brand-fill: "#4f46e5"
  # Host state aliases — fallbacks as written in the dialog CSS; the alias is normative.
  state-success: "#22c55e"
  state-warn: "#f59e0b"
  state-error: "#d92d20"
  # Diagnostics severity — this plugin's own semantic set (light values).
  severity-high: "#b42318"
  severity-notice: "#b54708"
  severity-info: "#175cd3"
typography:
  dialog-title:
    fontFamily: "inherit"
    fontSize: "16px"
    fontWeight: 650
    lineHeight: 1.35
  prose:
    fontFamily: "inherit"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.65
  body:
    fontFamily: "inherit"
    fontSize: "13.5px"
    fontWeight: 400
    lineHeight: 1.65
  label:
    fontFamily: "inherit"
    fontSize: "12.5px"
    fontWeight: 650
    lineHeight: 1.45
  hint:
    fontFamily: "inherit"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.55
  caption:
    fontFamily: "inherit"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.5
  micro:
    fontFamily: "inherit"
    fontSize: "10px"
    fontWeight: 600
    lineHeight: 1.4
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.7
rounded:
  "6": "6px"
  "7": "7px"
  "8": "8px"
  "9": "9px"
  "10": "10px"
  pill: "999px"
spacing:
  "2": "2px"
  "4": "4px"
  "6": "6px"
  "8": "8px"
  "10": "10px"
  "13": "13px"
  "15": "15px"
  "17": "17px"
  "19": "19px"
  "20": "20px"
components:
  dialog-shell:
    backgroundColor: "{colors.dialog-face}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.10}"
    width: "min(720px, calc(100vw - 48px))"
  dialog-confirm-shell:
    backgroundColor: "{colors.dialog-face}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.10}"
    width: "min(620px, calc(100vw - 28px))"
  dialog-head:
    backgroundColor: "{colors.dialog-face}"
    padding: "17px 19px 15px"
  dialog-title:
    textColor: "{colors.ink-primary}"
    typography: "{typography.dialog-title}"
  dialog-body:
    backgroundColor: "{colors.dialog-face}"
    padding: "18px 19px 20px"
  dialog-foot:
    backgroundColor: "{colors.dialog-face}"
    padding: "14px 19px"
  card:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.9}"
    padding: "15px 15px"
  clause-list:
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.8}"
    padding: "0"
  task-block:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.8}"
    padding: "12px 13px"
  input-text:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.6}"
    padding: "9px 11px"
  input-mono:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.mono}"
    rounded: "{rounded.6}"
    padding: "9px 11px"
  picker-bar:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.6}"
    height: "32px"
    padding: "2px"
  tier-option:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.prose}"
    rounded: "{rounded.9}"
    padding: "12px 13px"
  preflight-check:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.7}"
    padding: "10px 12px"
  status-chip:
    backgroundColor: "{colors.surface-tint}"
    textColor: "{colors.ink-secondary}"
    typography: "{typography.hint}"
    rounded: "{rounded.pill}"
    height: "22px"
    padding: "2px 9px"
  button-primary:
    backgroundColor: "{colors.brand-fill}"
    textColor: "#ffffff"
    typography: "{typography.label}"
    rounded: "{rounded.7}"
    height: "38px"
    padding: "0 13px"
  button-quiet:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.7}"
    height: "38px"
    padding: "0 13px"
  merge-section:
    backgroundColor: "{colors.surface-card}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.9}"
    padding: "11px 12px"
---

# Design System: Context Redline — Dialogs

Scope: the three dialog surfaces only — **L2 run-creation dialog** (task table, probes, tier, run options, pre-flight), **L0 migration confirmation** (clauses, task, anchor mode, model, exact final bytes), **run status card** (progress, judge, block reason, merge confirmation), plus the two small dialogs they open (baseline gate, merge confirm). The context-browsing panel is out of scope and keeps its own dense, flat language.

## Overview

**Creative North Star: "The Ledger & Lens"**

A dialog in this product is not a form; it is the page you sign before something irreversible happens. The L0 dialog is literally that: a numbered list of clauses — where the session starts, what edits are carried, which task goes first, what is not carried, what cancel means — and then the exact bytes that will be written. The L2 dialog is the same page one level deeper: a task table, the probes the plugin will run itself, the tier that gets frozen, the model that executes and the model that judges, and a pre-flight that lights green, yellow, red or grey before anything moves. The status card afterwards is the same ledger read back to you.

So the dialog language is **evidence first, verdict second**. Prose is one intro sentence; everything else is a clause, a labelled row, a light, or a byte-exact text field. Nothing is decorative, nothing is softened, and no dialog ends without exactly one commitment the human can point at.

**Key Characteristics:**

- The dialog body is a **recessed page**: the shell face sits one step below the paper cards inside it, in both themes.
- One fixed skeleton: fixed head, one scrolling body, fixed foot with exactly one primary action.
- Facts as numbered clauses in a bordered list with dashed separators.
- A light system before a commitment: green / yellow / red / grey, with grey meaning "did not run".
- Byte-exact editors in monospace; every input starts at two rows and grows to four before it scrolls.
- One indigo for the selected tier and the primary action; state tints at 7–12%.
- Two densities: **comfortable** by default (13.5px body, 1.65 line height), compact one step tighter.

## Colors

The dialog is a neutral page with a very small colour budget: one indigo for commitment and selection, and state tints that never fill more than a strip or a badge.

### Primary

- **Selection Indigo** (`brand-fill`; **plugin-owned**, light `#4f46e5`, dark `#8b8bf5`): the checked tier card (10% tint plus an accent border and a filled radio) and **the one primary action** — a solid accent fill with `#ffffff` ink in light and `#16161a` in dark. The host's own `--dsw-alias-brand-primary` is monochrome (near-black in light, near-white in dark), so a coloured primary has to be ours; that is a deliberate cost, accepted on 2026-12-01.

### Secondary

- **State tints** (`state-success` / `state-warn` / `state-error`, host aliases): pre-flight rails and beds, block notices, dirty/conflict statuses, merge outcomes. Always `color-mix(… 7–12%)` for a bed and a solid 3px rail for the severity edge — never a filled panel.

### Tertiary

- **Severity set** (`#b42318` high, `#b54708` notice, `#175cd3` info; dark `#f97066` / `#fdb022` / `#84caff`): the diagnostics card's own semantic trio, borrowed by the pre-flight summary for finding-level counts.

### Neutral

- **Face** (`dialog-face`; light `#f4f4f5`, dark `#1c1c1e`): the dialog shell, its head and its foot. The page recedes so the cards on it do not need a shadow.
- **Paper** (`surface-card`; light `#ffffff`, dark `#2b2b2d`): every card inside the page — option panels, tier cards, pre-flight cards, task blocks, inputs.
- **Sunken** (`surface-sunken`): pills and badges that sit *on* a card, never a card itself.
- **Ink** (`ink-primary` → `ink-caption`): titles and values, prose, hints, placeholders. `ink-tertiary` is `#6b7280` in light and `#9ca3af` in dark so 12px hints clear 4.5:1 in both themes.
- **Lines** (`line-hairline` for head/foot separators and inner dividers; `line-visible` for the shell edge and tier cards; `border-l4` for text fields, where l2 reads too heavy).

### Named Rules

**The One Indigo Rule.** The plugin accent (`--redline-dlg-accent`) appears on the selected tier and on the primary action, nowhere else — it is our colour, not the host's, so every extra use makes the dialogs look like they came from another product.

**The Recessed Page Rule.** The dialog face is always one tonal step below its cards. Structure comes from tone and a hairline, never from a shadow — that is why the same rule survives dark mode unchanged.

**The Rail Rule.** Severity is a 3px left rail plus a 7–8% bed, never a filled card. Yellow warns; red blocks the default launch; grey means nobody checked.

**The Grey Is Not Green Rule.** A skipped check renders grey with the word "跳过" (skipped). It is never green, and it never counts as a pass.

## Typography

**Display Font:** none — the largest type is the dialog title at 16px.
**Body Font:** inherited from the DSH host UI stack; the dialog declares no family of its own.
**Label/Mono Font:** the host's code alias (`ui-monospace, SFMono-Regular, Menlo, monospace`) for bytes, commands, run ids and paths.

**Character:** the dialog speaks in two voices only — a compact UI voice for labels and clauses, and a monospace voice for anything that will be executed, committed or written verbatim. The gap between them is the point: one is readable, the other is exact.

### Hierarchy

Comfortable (default):

- **Dialog title** (650, 16px, 1.35): the page name — "开启普通新会话", "新建带运行时规则的对话", "确认本地合并".
- **Body** (400, 13.5px, 1.65): clause and row text at reading size.
- **Prose** (400, 13px, 1.65): the intro sentence and long hints.
- **Label** (650, 12.5px, 1.45): field labels, option-row titles, clause titles, merge title.
- **Hint** (400, 12px, 1.55): the line under a label that says what the field does.
- **Mono** (400, 12px, 1.7): the final-message editor, task table, probes, run id, merge command.
- **Caption** (400, 11px, 1.5): the run status card's meta rows and the merge block — a step below the dialog body, only inside an in-panel card.
- **Micro** (600, 10px, 1.4): status pills, pre-flight level pills, step flags.

Compact is the same ladder one step tighter: title 15 / body 13 / prose 12.5 / label 12 / hint 11 / mono 11.5, line height 1.55.

### Named Rules

**The Exact Bytes Rule.** Anything that will be sent, committed or executed verbatim is monospace and is shown in full — no ellipsis, no preview, no "…and 12 more".

**The Hint Stays Visible Rule.** A field's hint is part of the field at 12px, not a tooltip. If the hint cannot fit, the dialog gets taller.

**The Tabular Measure Rule.** Elapsed ms, attempt counts, totals and progress use `tabular-nums`; labels and clauses never do.

**The Weight Ladder Rule.** 400, 600 and 650 carry the whole family, and 650 belongs to dialog titles, field labels and the merge title. One line in the merge section (`.redline-merge-reason`) uses 500 today — drift toward 400, not a fourth step.

## Layout

Every dialog in this family shares one skeleton: **fixed head, single scrolling body, fixed foot.** The card is a flex column with `overflow: hidden`; the body is the only scroller (`overscroll-behavior: contain`), so a wheel gesture over a tall textarea scrolls the page instead of being swallowed.

Widths: the L2 creation dialog and the anchored-conversation dialog are `min(720px, calc(100vw - 48px))`; the L0 confirmation and the merge confirmation are `min(620px, calc(100vw - 28px))`. Height caps at `min(740px, calc(100dvh - 28px))` — dvh, not vh, so the mobile URL bar collapsing does not crop the footer. Head 17px 19px 15px, body 18px 19px 20px, foot 14px 19px plus `env(safe-area-inset-bottom)`.

**Two densities, one structure.** Comfortable is the default; compact is the same skeleton with every value one step down. The scale is a single set of custom properties, so a component never hardcodes a size:

| | 舒适（默认） | 紧凑 |
|---|---|---|
| 正文字号 / 行高 | 13.5px / 1.65 | 13px / 1.55 |
| 说明 hint | 12px | 11px |
| 段落 | 13px | 12.5px |
| 标题 | 16px | 15px |
| 区块间距 | 20px | 12px |
| 面板内边距 | 15×15 | 11×12 |
| 输入框内边距 | 9×11 | 7×9 |
| 档位卡 | 12×13 | 8×10 |
| 体检卡 | 10×12 | 7×9 |
| 按钮高度 | 38px | 35px |
| 等宽文本 | 12px | 11.5px |

**Text areas.** Every textarea is at least **two rows** tall, grows with its content to **four rows** (five for the structured multi-line fields — the task table, the probes), and then scrolls inside the box with `resize: vertical` still available. A one-line task never collapses to a one-line box, and a long table never pushes the footer off-screen.

**The Two-Row Rule.** No textarea in this family is shorter than two rows, and none grows past its cap without an explicit drag.

Inside the body the rhythm is a vertical stack at 10–15px: intro prose, clause list, task block, picker bar, option panel, pre-flight. Option rows wrap — the label and hint take `flex: 1 1 200px`, the control sits right and drops under the hint when the dialog narrows. Below 520px the L0 dialog tightens its picker trigger to 58vw; below 420px tier cards and worktree controls stack, and pre-flight checks move the elapsed time under the title.

**The Single Scroller Rule.** One dialog, one scroller — the body. Nothing else in the card scrolls, and the footer is always reachable with a thumb.

## Elevation & Depth

Depth is **tonal, not cast**: the shell sits one step below its cards, and the cards are plain paper with a hairline edge. Nothing inside a dialog carries a shadow. This is the same rule in light and dark — in light the face recedes to `#f4f4f5` while cards stay white; in dark the face drops to `#1c1c1e` while cards rise to `#2b2b2d`. A shadow could not survive that second theme, which is exactly why it is not part of the system.

The shell itself floats: it sits on `bg-mask-1` at 0.45 and carries `--dsw-shadow-lv3` with a literal fallback. Overlay layers (a picker menu, a tooltip) keep their own shadow because they genuinely cover content.

### Shadow Vocabulary

- **Shell** (`var(--dsw-shadow-lv3, 0 12px 32px rgba(0,0,0,.4))`): the dialog card, always over the mask.
- **Menu** (`var(--dsw-elevation-prominent, 0 10px 30px rgba(0,0,0,.18))`): the model/effort picker, positioned fixed because it escapes the card's overflow.

### Named Rules

**The Cast-Shadow Ban.** Inside a dialog, no card, panel, check or tier carries a shadow. If it needs to separate, the face recedes.

**The Mask Rule.** The backdrop uses the host mask alias, the same one the harness's own modal uses.

## Shapes

Corners stay precise and slightly squared: 6px fields, pickers and commands; 7px pre-flight cards, selects and dialog buttons; 8px clause lists and task blocks; 9px option panels, tier cards and the merge section; 10px the dialog shell; `999px` pills.

Three shape behaviours carry meaning:

- **Dashed means optional or informational.** Clause separators, the run-dir row, the "current tier" strip, the two-step progress block, and the informational chips are dashed. A solid border means "this is an edge you act on".
- **A 3px rail marks severity**, always on the left, on pre-flight checks, block notices and merge errors.
- **Pills are state and mode only.** Status chips, pre-flight levels, merge statuses and the applied badge are pills; the anchor-mode selector (首条消息 / 每轮运行时规则) is a pill pair because it is a mutually exclusive mode. Ordinary buttons, tier cards and chips stay 6–9px. The probe-template buttons are the one control that currently wears a pill; treat that as drift and bring them to 6px when touched.

**The Pill Reserve Rule.** `999px` is a state or a mode, never a plain button.

**The Dashed Means Optional Rule.** Dashed = informational, optional, or in progress. Solid = an edge you can act on.

## Components

### The Dialog Shell

The face is `dialog-face` (light `#f4f4f5`, dark `#1c1c1e`) with a 1px `line-visible` edge, 10px radius, lv3 shadow, and the mask behind it. `display: flex; flex-direction: column; max-height: min(740px, calc(100dvh - 28px)); overflow: hidden`. The head carries a 16px/650 title and a hairline bottom border; the foot is right-aligned with 8–10px gap, a hairline top border, and the safe-area inset in its padding.

### The Clause List

The signature of the L0 dialog: a bordered list (`line-hairline`, 8px radius, clipped) of numbered clauses. Each clause is `8px 11px 9px`, separated by a **dashed** line, with a title row (12.5px/650 + a 13px/600 numeral in secondary ink) and a 12px muted detail line underneath. Five clauses, in the order a person actually asks: where the session starts, what edits are carried, which task goes first, what is *not* carried, what cancel means.

### Task Block and Byte Editor

The first-task block is a paper card (9px radius, `12px 13px`) holding a 12.5px/650 label, a 12px hint, and a textarea with a `l4` border, 6px radius, `9px 11px` padding, 13.5px text. The final-message editor uses the same shell in **12px monospace**, follows the two-row/four-row growth rule, and is the last thing before the footer because it is the thing being signed.

### Text Areas

Paper face, `border-l4`, 6px radius, `9px 11px` (compact `7px 9px`), 13.5px text at 1.65. Sizing: `field-sizing: content` with a `min-height` of two rows and a `max-height` of four rows (five for `.input-multi`: task table and probes); past the cap the box scrolls with a thin themed scrollbar, and `resize: vertical` stays available so a human can pull it taller. Focus is **one grey border** — `border-color: ink-tertiary`, no ring, no glow, no colour, in both themes.

### Model Picker

A 32px bar (`fit-content`, max 100%) with a hairline border, 6px radius, 2px padding, holding a trigger at 13px showing model and effort separated by a 1px divider, a chevron that rotates when open, and a fixed-positioned menu (`min(240px, calc(100vw - 32px))`, 8px radius, prominent shadow, 34px rows).

### The Option Panel (L2)

A stack of labelled rows on one paper card (9px radius, `15px`, 13px gap): left a 12.5px/600 title over a 12px tertiary hint, right the control. Rows wrap so the control drops under the hint on a narrow dialog. Related controls group behind a **dashed** top separator: strict mode, visual evidence, worktree options, fallbacks. A read-only run-directory chip (mono 12px, 6px radius, sunken face, wrapping) states where relative probes resolve before the human commits.

### The Tier Picker

Three radio cards in a wrapping row (`flex: 1 1 200px`, 9px radius, `12px 13px`, 1px hairline edge, white paper): name at 600, hint on its own full-width line at 12px tertiary. Checked = brand border, a 10% brand bed, and a filled brand radio dot — the one place the dialog spends its indigo at rest. Below them a dashed strip repeats the frozen tier, and a 12px hint explains that changing tiers invalidates the old pre-flight.

### The Pre-Flight List

A paper card whose head is "发车前体检" at 12.5px/600 with the measured elapsed ms pushed right in tabular figures. Each check is a 7px-radius card, `10px 12px`, with a 3px left rail: green success, yellow warning (7% bed), red error (8% bed), grey dashed (skipped). The level is a pill (`10px/600`) that carries the **word** as well as the colour. Inside: a 12.5px/600 title and a 12px detail that wraps anywhere. A one-click fix rides right where a fix exists; a manual-fix line explains when it does not. Yellow offers "continue anyway"; red requires the explicit override phrase. An error state says plainly that a failed pre-flight is not a pass.

### The Run Status Card

In-panel, not modal: the same language as its host surface, but the dialog's rules still apply. Header: 13px/600 title, a status pill (active / blocked / completed / paused at 12% tint with a 45% border), and a tabular progress count pushed right. Then a mono run id, the current task at 12.5px/600, an evaluator line at 11px tabular, and alerts as 7px beds with a 3px rail and two-line anatomy. Actions wrap into one row of 30px buttons at 6px radius — continue, switch executor fallback, switch evaluator fallback, and the danger variant (transparent bed, 40% error border). A collapsible trajectory lists each step as a 6px-radius sunken row; a blocked-run notice states the reason, the suggestion, and — when the session is gone — the read-only explanation.

### Merge Confirmation

A 9px-radius paper card (`11px 12px`) that appears only when every task is done: title at 12.5px/650, a status pill (ok / warn / bad borders), source and target lines with mono branch@sha, a read-only command preview in mono on a sunken face, and a declaration line: local `--no-ff` only — no push, no tag, no publish, no branch deletion. The confirm action is the brand primary inside a 620px dialog; a clipboard failure falls back to a selectable command block instead of failing silently.

### Buttons

Dialog actions are 38px tall (compact 35px), 7px radius, `0 13px`, 12.5px text. Cancel is paper with primary ink and a `line-visible` border; **the primary action is a solid brand fill with the theme foreground ink** (white on indigo in light, near-black on light-indigo in dark) and carries the only shadow in the card's interior — a 40% brand offset — because it is the one thing meant to be pressed. Focus is a 2px brand outline at 2px offset. Disabled drops to 0.56 opacity. Recovery actions compress to 30px/6px inside the status card, and the danger variant is a transparent bed with a 40% error border.

**The One Commitment Rule.** The rightmost footer button is the only brand-filled control in the dialog; everything else is paper, hairline, or a tint.

### Fields and Status Pills

Fields: paper face, `border-l4`, 6px radius, `9px 11px`, 13.5px, placeholder in `ink-caption`, focus as specified above (one grey border). Checkbox rows are full-width clickable labels at 13px/1.5 with the box top-aligned at 2px. Status pills are 22px tall, `2px 9px`, 10px text, `surface-sunken` bed, `line-visible` border, and a 6px dot where a live state needs one.

## Do's and Don'ts

### Do:

- **Do** keep the fixed head / one scrolling body / fixed foot skeleton in every dialog, including new ones.
- **Do** keep the dialog face one tonal step below its cards, and use that tone — not a shadow — to separate layers.
- **Do** start every textarea at two rows, let it grow to four (five for the task table and probes), then scroll with the drag handle still available.
- **Do** state facts as numbered clauses in one bordered list with dashed separators, and keep prose outside it to a single intro line.
- **Do** show every verbatim payload (final message, command, run id, path) in monospace, in full, with wrapping rather than truncation.
- **Do** use the green / yellow / red / grey light with a word in the pill — grey is never a pass.
- **Do** tint state beds at 7–12% and put severity on a 3px left rail.
- **Do** make the rightmost footer button the only accent-filled control, and put the cancel 8–10px beside it.
- **Do** give inputs a single grey focus border — no ring, no colour, in both themes.
- **Do** include `env(safe-area-inset-bottom)` in the footer padding and cap height with `100dvh`.

### Don't:

- **Don't** put a second scroller in a dialog, and never let a textarea trap the page wheel.
- **Don't** give a card, panel, check or tier a shadow inside a dialog — the recessed page is the whole depth system.
- **Don't** let a textarea collapse to one row or grow tall enough to push the footer out of reach.
- **Don't** fill a state colour across a panel; a rail and a bed are the whole budget.
- **Don't** soften a red light into a continue-by-default; red blocks the launch unless the human explicitly overrides.
- **Don't** summarise the final message, the probe command or the merge command. Show the bytes.
- **Don't** use a pill for an ordinary button (the probe-template chips are drift to fix, not a pattern to copy).
- **Don't** introduce a radius outside 6/7/8/9/10/999, a fourth font weight, or a second accent hue.
- **Don't** hide a field hint in a tooltip or behind an info glyph.
- **Don't** show a status as colour alone; the pill always carries the word.
