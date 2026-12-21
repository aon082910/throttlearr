# Throttlearr design rules

Read this before you change `web/index.html` or `web/signin.html`. It is short on purpose. If a change needs something this file does not cover, add the rule here first, then build it.

## Reference

**Sonarr v4** (the *arr app Throttlearr sits in front of). Its web UI is open source: the values below come from `frontend/src/Styles/Themes/light.js` and `dark.js`, `Variables/dimensions.ts` and the component CSS (`PageHeader`, `PageSidebarItem`, `PageToolbar`, `FieldSet`, `Label`, `Button`, `Input`, `DescriptionList`, `Table`) on the `main` branch, read on 2026-12-20. Throttlearr should feel like one more page of the stack you already run:

- A colored header bar across the top (60px), a dark sidebar on the left (210px), and a toolbar strip above the content.
- Sections are a plain heading with a rule under it (Sonarr's settings "legend"), not boxes. Content sits on the page background.
- Tables are dense: bold header cells, 8px padding, a 1px rule above each row, a faint row hover. No zebra stripes.
- Settings are label-on-the-left forms: the label is bold and right-aligned in a fixed column, the input to its right.
- Status is shown with small square labels (2px radius) in a solid color, and with a "description list" (bold right-aligned term, value beside it), not with stat tiles.

What we change on purpose:

- Sonarr's blue button (`#5d9cec`) and its green, red and orange labels fail WCAG AA with white text. They are darkened below.
- The header, sidebar, toolbar and marks use our own navy and blue, from our icon, not Sonarr's cyan and gray-blue.
- No Roboto webfont and no icon font. This app loads nothing from outside the box, so it uses system fonts and text labels.
- No sidebar slide-in menu on phones. Below 768px the sidebar becomes a row of links that scrolls sideways.

## Colors

| Token | Light | Dark | Use |
|---|---|---|---|
| `--header` | `#24407a` | `#2a2a2a` | Header bar. |
| `--header-ink` | `#ffffff` | `#e1e2e3` | Text in the header. |
| `--side` | `#2b3347` | `#2a2a2a` | Sidebar. |
| `--side-ink` | `#e1e2e3` | `#e1e2e3` | Sidebar links. |
| `--side-on` | `#1c2333` | `#333333` | Background of the current sidebar link. |
| `--brand` | `#6ea8ff` | `#6ea8ff` | Light blue: the 3px left border of the current sidebar link and sidebar link hover. Never text on a light background. |
| `--toolbar` | `#45536b` | `#262626` | Toolbar strip. |
| `--toolbar-ink` | `#e1e2e3` | `#e1e2e3` | Text in the toolbar. |
| `--bg` | `#f5f7fa` | `#202020` | Page background. Tables and sections sit on it. |
| `--panel` | `#ffffff` | `#333333` | Inputs, buttons, the sign-in panel. |
| `--ink` | `#515253` | `#cccccc` | Body text. |
| `--ink-soft` | `#6f7275` | `#aaaaaa` | Help text under a section or a field, table header text is `--ink`. |
| `--line` | `#e5e5e5` | `#393f45` | Section rules, row rules. |
| `--input-line` | `#c5cdd2` | `#5a6168` | Input and button borders. |
| `--hover` | `#eef1f5` | `#2c2c2c` | Table row hover. |
| `--link` | `#2f6fc6` | `#6aa8f0` | Links and focus ring. |
| `--primary` | `#2f6fc6` | `#2f6fc6` | Primary button background (white text). One per section. |
| `--ok` | `#1e8540` | `#00853d` | Label: online, sent. |
| `--bad` | `#c93636` | `#c93636` | Label: offline, refused, failed. Text color for errors. |
| `--warn` | `#ffa500` | `#ffa500` | Label: held, name check warning, paused. Its text is `#3a2a00`, never white. |
| `--muted` | `#45536b` | `#595959` | Label: neutral (category, dry run). |

Rules:

- Labels carry the color; body text stays `--ink`. A label always has a word in it.
- Normal is not labeled. "Online" gets a label only because offline is the one that matters and both sit in the same place.
- No purple, no gradients, no shadows except the focus ring.

## Fonts

- Text: `system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`
- Job names, the API key, event lines: `ui-monospace, "Cascadia Mono", "SF Mono", Consolas, monospace` at 13px.

Sizes: 12 (labels, toolbar captions), 13 (help text, small buttons, mono), 14 (body, Sonarr's default), 20 (section headings, Sonarr uses 21), 20 (brand in the header). Weights 400 and 600. Numbers in tables use `font-variant-numeric: tabular-nums` and are right-aligned.

## Spacing and shape

- Spacing (px): 4, 8, 12, 16, 20, 24, 32. Page padding 32px (16px below 768px), like Sonarr's content body.
- Radius: 4px on buttons, inputs and the sign-in panel; 2px on labels.
- Heights: header 60px, toolbar 60px, inputs 35px, buttons 35px, small buttons 28px.

## Header, sidebar, toolbar

- Header: brand on the left in a 210px block that lines up with the sidebar; version, Change password and Sign out on the right as header-colored text buttons.
- Sidebar: one link per section of the page, 12px 24px padding, a 3px left border that turns `--brand` on the current one. The current link follows the scroll position.
- Toolbar: the three switches (Pause releases, Dry run, Fail open) as checkboxes with a caption. They are the page's main controls, so they stay visible: the header and toolbar are sticky.

## Sections

- A section is a 20px heading with a 1px `--line` rule under it, 16px below the rule, 32px between sections.
- The help text for a section is one line or two in `--ink-soft`, 13px, directly under the heading.
- No boxes around sections. No box inside a box.

## Tables

- Header cells: 600 weight, `--ink`, no background, no uppercase.
- Body cells: 8px padding, 1px `--line` rule on top, hover `--hover`.
- Long names wrap (`overflow-wrap: anywhere`); they are mono.
- Numbers (position, size, counts, percentages) are right-aligned with tabular figures.
- Row actions are small default buttons at the end of the row.
- Wide tables scroll sideways inside their section on a phone; the page never scrolls sideways.

## Status list

- The Status section is a description list: term bold and right-aligned in a 160px column, value 20px to its right. Below 768px the term sits above the value.

## Forms and buttons

- Settings (Limits) use Sonarr's form layout: label text 600 weight, right-aligned in a 260px column; input up to 420px wide beside it. Below 768px the label sits above the input.
- A value changed here (overriding the template) gets a 3px `--link` left border on its input, not a colored outline all around.
- Default button: `--panel` background, `--input-line` border, `--ink` text. Primary: `--primary` background, white text. Small (`.sm`): 28px tall, 13px text.
- Disabled buttons keep their color at 0.6 opacity (Sonarr 0.65) and do not react to hover.
- Inputs: 35px, 1px `--input-line`, 4px radius, `--panel` background. Focus: 2px `--link` outline.

## Sign-in page

- Like Sonarr's own sign-in: one 400px panel, centered, its top strip in `--header` with the brand, the form under it on `--panel`, the primary button full width.

## Words in the UI

- Say what the thing is: "Held jobs", "Refused by the checks", "Recent events".
- Buttons are the action: "Release now", "Move up", "Scan now", "Save".
- No marketing words, no emoji.

## Do not

- Stat tiles with big numbers. Use the status list.
- Cards or boxes around sections.
- Uppercase or letter-spaced headings.
- Colors, fonts or radius values that are not in this file.
