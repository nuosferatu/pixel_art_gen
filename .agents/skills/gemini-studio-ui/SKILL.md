---
name: gemini-studio-ui
description: >-
  Gemini-inspired minimalist creative studio UI design system (light & dark themes,
  serif display + clean sans-serif typography, squircle composer cards, segmented
  pill controls, adaptive sidebar/floating drawer, container-query canvas, and layered
  modals). Use this skill when designing or styling new pages, dialogs, or web apps
  that should match this project's visual language and interaction polish.
---

# Gemini Studio UI Design System

Use this design system to build calm, minimalist, zero-framework AI studio interfaces with light/dark theme parity, generous rounded geometry, and responsive desktop/mobile ergonomics.

For the exact light and dark CSS custom properties, load [references/tokens.css](./references/tokens.css).

## 1. Visual Language & Typography

- **Color Philosophy**: Neutral cool-white surfaces (`#ffffff`, `#f8fafd`, `#f0f4f9`) in light mode and deep charcoal surfaces (`#131314`, `#1e1f20`, `#282a2c`) in dark mode, paired with hairline borders (`#dde3ea` / `#3c4043`) and a single Google Blue accent (`#0b57d0` light / `#a8c7fa` dark).
- **Semantic Tokens Only**: Never hardcode hex colors inside component rules. Switch themes by toggling `data-theme="dark"` on `<html>` (with `color-scheme: dark`).
- **Editorial Display + Clean UI Sans**:
  - **Brand & Hero Titles** (`h1`, `.home-title`, `.drawer-brand`): High-contrast serif (`"Didot", "Bodoni MT", "Baskerville", "Palatino Linotype", "Book Antiqua", Georgia, serif`), `font-weight: 400`, `letter-spacing: 0.02em`. Brand `20px`, Hero `42px`.
  - **UI Body & Controls**: System sans stack (`-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif`), base `14px`, section titles `15–16px` (`font-weight: 500`), metadata `11–12px`.
  - **Metrics & Counters**: Use `font-variant-numeric: tabular-nums`.
- **Icons**: Inline SVG with `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `stroke-width="2"` (or `2.2` for primary send arrows), `stroke-linecap="round"`, `stroke-linejoin="round"`.

## 2. Radius & Elevation Scale

| Element | Border Radius | Surface / Shadow |
|---|---|---|
| Home Composer Card | `28px` | `--surface`, `--shadow-composer` (elevates on `:has(textarea:focus)`) |
| Main Workspace Panels | `24px` | `--surface`, `--border`, `--shadow-panel` |
| Modals / Floating Drawer / Edit Composer | `20px` | `--surface`, `--border`, `--shadow-modal` / `--shadow-floating-drawer` |
| Viewer Canvas | `18px` | `--surface-canvas`, no border |
| Custom Dropdowns / Attachment Tiles | `16px` | `--surface` + `--shadow-menu` / `--surface-tile` |
| List Rows / Context Menus | `14px` | Transparent resting, `--surface-list-hover` hover, `--accent-soft` active |
| Compact Tiles / Prompt Box / Inputs | `12px` | `--surface-muted` or `--surface-canvas` |
| Segmented Controls / Pills / Action Chips | `999px` | `--surface-muted` track, `--segmented-active-bg` active thumb |
| Icon Buttons | `50%` | `38px` primary/nav, `34px` compact, `28px` inline row actions |

## 3. Layout Architecture & Breakpoints

- **Single-Page Dual View**: Toggle `main.home` (centered hero + composer card, visually centered slightly above midpoint via `padding-bottom: 6vh`) and `main.editor` (viewport-locked `height: 100vh; overflow: hidden` on `body:has(main.editor)` with 2-column grid `minmax(0, 1fr) 380px`, `gap: 20px`, `max-width: 1280px`).
- **Adaptive Sidebar / Floating Drawer**:
  - **Wide (`>= 1400px`)**: Persistent `360px` left sidebar (`--surface-subtle`, right border only, no shadow) displaying the serif brand header at top and fixed theme toggle at bottom-left (`16px` inset). Hide top-left hamburger toggle and duplicate header title.
  - **Medium (`< 1400px`)**: Top-left hamburger button opens a floating rounded drawer (`top: 64px; left: 28px; bottom: 20px; border-radius: 20px; --shadow-floating-drawer`) with transparent backdrop; theme toggle docks inside its bottom-left corner (`left: 40px; bottom: 32px`).
  - **Narrow (`<= 900px`)**: Release viewport lock (`height: auto; overflow: auto`), stack `main` to `1fr`, cap canvas height (`56vh`) and list height (`36vh`).
- **Viewport-Responsive Canvas**: Give the canvas container `container-type: size` and size media via `width: min(calc(100cqw - 32px), calc((100cqh - 32px) * var(--ratio, 1))); aspect-ratio: var(--ratio, 1);`. Apply `image-rendering: pixelated` for pixel-art views.

## 4. Signature Component Patterns

1. **Composer Card (`#generate-panel`, `.edit-composer`)**:
   - Borderless auto-clean `textarea` (`resize: none; outline: none; background: transparent`) above a flex toolbar row.
   - Left: circular `+` upload button (`38px`) + optional segmented pill selector. Right: custom model picker chip + circular solid accent `↑` submit button (`active` scales to `0.95`; `disabled` uses `--disabled-bg` / `--disabled-fg`).
   - Highlight the entire card border and shadow on focus via `:has(textarea:focus)`.
2. **Segmented Pill Control (`.segmented-options`)**:
   - `38px` tall track (`30px` compact inside modals), `3px` padding, `999px` radius, `--surface-muted` background.
   - Visually hide `<input type="radio">` (`opacity: 0; pointer-events: none; position: absolute`) and highlight active option via `label:has(input:checked)` (`--segmented-active-bg`, `--segmented-active-fg`, subtle shadow in light mode).
3. **Custom Dropdown Picker (`.model-picker`)**:
   - Transparent pill trigger (`.model-chip`, `38px` tall, hover/open fills `--surface-muted`, chevron rotates `180deg` when `aria-expanded="true"`).
   - Popover menu (`.model-menu`, `border-radius: 16px`, `padding: 6px`) with `11px`-radius options; selected option uses `--accent-soft` fill and trailing checkmark in `--accent`.
4. **Attachment Tiles (`.upload-tile`)**:
   - Square `96×96` (`68×68` in `.compact-tiles`), `object-fit: cover`, click image to open lightbox.
   - Bottom-left: custom `16×16` translucent checkbox (`rgba(31, 31, 31, 0.35)` with white border, fills `--accent` with crisp CSS checkmark when checked). Unchecked tile dims image to `opacity: 0.42`.
   - Top-right: `22×22` circular dark `×` remove button (`rgba(31, 31, 31, 0.72)`).
5. **List Rows with Hover-Reveal Actions (`.cards li`, `.session-list li`)**:
   - Transparent resting state, `14px` radius, `8px` padding. Hover fills `--surface-list-hover`; selected row fills `--accent-soft` or `--accent-soft-card`.
   - Trailing action button (`i` info or `⋮` menu) stays hidden (`opacity: 0; pointer-events: none`) until row `:hover` or button `:focus-visible`.
   - Group headers in uppercase `11px` muted text (`letter-spacing: 0.03em`) with optional top hairline divider.
6. **Modals, Lightbox & Z-Index Stack**:
   - Always include `[hidden] { display: none !important; }` in base reset.
   - Backdrop scrims use `rgba(0, 0, 0, 0.45)` + `backdrop-filter: blur(2px)` (lightbox uses `rgba(0, 0, 0, 0.78)`).
   - Strict z-index layers: Status bar `800` → Model menu `900` → History drawer `901` → Header / Theme toggle `902` → Context menu `1000` → Info modals `1050` → Image lightbox `1200` → Confirm/Input dialogs `1300`.
   - Support `Esc` to close top-most overlay and `↑`/`↓` arrow buttons/keys when stepping through detail records.
7. **Minimal Loading States**:
   - Centered `28px` circular spinner (`2.5px` border in `--spinner-track`, `border-top-color: --spinner-head`, `0.8s linear infinite`) over `--loading-scrim` (or `18px` inside pending list thumbnails).

## 5. Implementation Checklist

When applying this UI style to a new feature or project:
1. Copy the `:root` and `html[data-theme="dark"]` tokens from [references/tokens.css](./references/tokens.css).
2. Enforce `[hidden] { display: none !important; }` and `box-sizing: border-box`.
3. Verify both Light and Dark themes for contrast, hover states, and focus rings.
4. Check all three responsive tiers (`>= 1400px`, `901–1399px`, `<= 900px`).
