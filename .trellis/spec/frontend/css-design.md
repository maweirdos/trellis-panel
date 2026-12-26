# Global CSS and design system

视觉目标与验收遵守 [前端视觉与交互设计规范](./design-principles.md)：通过比例、留白、对齐、层级和连续反馈建立完整设计；精简说明后仍保留内容与操作的清晰度。动效应有交互职责，不制造强制等待或布局抖动。具体颜色、字体、几何与动效值继续使用本文规定的统一设计令牌，不另建平行样式体系。

## 1. Scope and ownership

Every renderer surface, including document/capsule/quick-todo windows, uses the
`my` design system. Read this before adding UI or changing a visual value.

The only bootstrap imports are `my/my.css` then `styles.css` in `main.tsx`.
`my.css` imports `@workspace/theme.css` and `@workspace/workspace.css`
before the desktop-only styles. The first four sheets live under
`packages/workspace-ui/src/styles/`. Preserve this order:

- `my-tokens.css`: canonical colors, fonts, type scale, line heights, weights,
  spacing, radii, control/layout metrics, shadows, motion and stacking levels.
- `my-components.css`: shared control, field, menu, tooltip, modal, focus and
  selection rules. Values come from the token file.
- `my-feedback.css`: neutral activity/result cards, `FeedbackNotice`, and
  `NotificationCard`; imported by the global `my.css` entry. Choose the
  surface with the [feedback mapping](./components.md#feedback-and-recovery).
- `my-shell.css`: shell composition and responsive geometry using those tokens.
- `packages/workspace-ui/src/styles/my-motion.css` & `src/renderer/src/my/my-motion.css`: unified motion system (shared Modal/Popover/Tooltip/DisclosureGrid/ContentClamp/Switch/Checkbox/Segmented/Tabs motion imported via `@workspace/workspace.css`, plus desktop-only True Crossfade routes, window chrome, task drawer and command palette), backed by `packages/workspace-ui/src/controls/presence.ts` and `my/motion.ts`. Full contracts live in [motion-system.md](./motion-system.md).

`styles.css` owns Tailwind directives, reset/native-window rules and Markdown/
architecture presentation. It consumes the same tokens; it is not another palette.
Domain sheets such as `acp/workspace.css` compose these roles without overriding
brand, typography or radius values. Keep theme values in `my-tokens.css` only.

## 2. Public style and component API

- Colors: existing `bg-my-*`, `text-my-*`, `border-my-*` map to `--my-*` variables.
  Shell/sidebar/navigation roles are also available as `bg-my-shell`,
  `bg-my-sidebar`, `bg-my-navigation-hover/selected`, and `border-my-shell-line`.
- Type: `text-my-2xs/xs/sm/md/lg/title/xl/display`; body roles are
  `--my-text-ui/chat/document/activity`, with matching line-height variables.
- Interface names and supporting descriptions share `my-item-title` and
  `my-item-description`. The standard preset uses 13px/400 (crisp 1px CJK strokes
  on Windows DirectWrite) for names and 12px/400 for descriptions; both follow the
  existing density step. Their size
  tokens are `--my-text-item-title/description`, and their colors are
  `--my-txt-item-title/description`. Names use the equal Oklab mix of primary
  and secondary text; descriptions use tertiary text. Domain selectors consume
  these same tokens when geometry already lives in a domain stylesheet.
  Remove conflicting local typography when adopting a role. Do not blanket-style
  `p`, `label` or heading elements, or rely on a class that a stronger local rule
  overrides. Preserve page/section headings, numbers, document/chat/code reading
  roles and status colors. Selected, hovered and filled surfaces must retain
  readable descriptions; use the contextual secondary/on-color role where needed.
  When a label wraps an editor or selector, put the title role on a text span;
  applying it to the wrapper leaks its weight into editable content and values.
- Radii: `--my-radius-base` is the single 10px source for ordinary rectangular
  components. Existing `rounded-my-*` and control/panel/shell aliases all resolve
  to it, independent of density. Functional circles/tracks use `full` or `round`;
  joined edges and fullscreen surfaces may use zero. New pages use the current
  Settings interface and `DESIGN.md` as their visual baseline.
  Declare radius tokens only in `my-tokens.css`; page styles and inline code must
  not redefine them. `check:ui` enforces the source, aliases and consumer values.
- Spacing: ordinary Tailwind 0.5 through 16 steps consume `--my-space-*`.
  Use `px-my-page`, `h-my-header`, `h-my-icon`, `h-my-control`, `h-my-field`
  for semantic layout metrics. Do not introduce unrelated local pixel scales.
- State: `my-control`, `my-input`, `my-menu`, `my-menu-item`, `my-tooltip`,
  `my-modal-backdrop`, `my-modal-panel`, `my-segmented`, `my-segment`,
  `my-chip`, `my-kbd`, `my-scrollbar`, `my-nav-item`, `my-activity-note`, `my-chat-prose`.
- Ordinary window surfaces: `--my-bg-shell` belongs to the title bar and module
  rail; `--my-bg-sidebar` belongs to contextual navigation; canvas belongs to the
  content. `--my-bg-panel`, `--my-bg-panel-header` and `--my-bg-input` separate
  grouped settings, section headings and fields. Theme values live only in
  `my-tokens.css` with three canonical themes: Light (`light`) lifts off muddy grey onto crisp paper white (`#f5f5f5` shell →
  `#f9f9f9` sidebar → `#ffffff` canvas/panel/input, `#141414` ink, strict `R = G = B`); Dark (`dark`) uses a
  relaxed, anti-glare strict `R = G = B` neutral charcoal ladder (`#121212` shell → `#161616`
  sidebar/inspector tray → `#1b1b1b` canvas → `#222222` panel → `#2a2a2a`
  elevated/layer-3 icon tile, `#e6e6e6` / `#b8b8b8` / `#9e9e9e` text, `#161616`
  input + `#333333` border, clean `6%` white `--my-surface-rim` top catchlight
  without an outer haze ring); Midnight (`midnight`, derived from Yokera's dark UI)
  provides a cool obsidian-slate alternative (`#121317` shell → `#17191f` sidebar/input →
  `#1c1e24` canvas → `#24272f` panel → `#2a2d36` panel-header → `#2f323c` elevated/layer-3,
  `#f3f4f7` / `#b8bcc8` / `#9a9fae` cool-white ink, `#fafafb` on `#0a0b0d` primary CTA,
  `11%` specular top rim and Yokera-calibrated status accents `#4da3ff` / `#30d158` / `#ff9f0a` / `#ff453a`). Icon tiles inside `bg-my-panel`/`bg-my-layer-2`
  cards use `bg-my-layer-3` rather than an inverted darker `bg-my-layer-1`.
  `my-app-window` and `my-shell-layout` paint the shell with shared inset/radius/border tokens.
  Utility-window roots do not acquire that frame.
- Conversation geometry: place `my-conversation-column` inside
  `my-conversation-frame`. Transcript and composer use the same 760px maximum and
  24px gutters (20px at the compact breakpoint), including when an inspector changes
  the available width. Symmetric scrollbar gutters keep the center shared.
- Navigation hover/selected states consume dedicated navigation roles. Do not use
  general-purpose panel selection as the navigation background. Ordinary activity
  uses `my-activity-note`; failures and pending permissions retain semantic emphasis.
- Shared React primitives live in `packages/workspace-ui/src/controls/ui.tsx`.
  The desktop `my/ui.tsx` entry re-exports the same primitives. Keep the
  shared implementation independent of desktop stores, routes and preload APIs.
- `Modal` portals into its owning App `.my-root`, outside page stacking and
  clipping contexts. Keep the root's theme/font inheritance and React interaction
  scope; do not portal to an unthemed body or add a nested `.my-root`. Its fixed
  `no-drag` backdrop covers the title bar as well as the page. Keep the existing
  modal stacking token, Escape dispatcher and focus containment/return behavior.
- `Tooltip` also portals into the owning `.my-root` and positions with
  `position: fixed`, so page `overflow: hidden` bands and the `z-50` window
  header can never clip or cover it. It flips to the opposite side when the
  preferred side lacks viewport space and clamps into the viewport. It shows on
  hover and keyboard `:focus-visible` only, hides on trigger activation
  (pointerdown) until the pointer leaves, and dismisses on scroll, resize and
  Escape. Do not reintroduce pure-CSS absolute tooltips inside clipping page
  bands; wrap disabled buttons behind a tooltip with `.my-tooltip-anchor >
  button:disabled { pointer-events: none }` already handled globally.
- Native `title` is taken over globally by `installTitleTooltips()`
  (`packages/workspace-ui/src/title-tooltip.ts`, installed once in each app's
  `main.tsx`): plain `title` renders as the same `.my-tooltip` surface, with no
  per-component work. It is blanked while hovered and restored on leave, so do
  not read `element.title` during hover. Use `<Tooltip>` for rich or
  side-controlled content, never both on one control.
- Page geometry lives in `my/layout/PageLayout.tsx`, with exactly two variants:
  `PageLayout({ variant: 'full'|'centered', ...divProps })`. The exhaustive
  `PAGE_LAYOUTS satisfies Record<Page, PageLayoutVariant>` registry classifies
  every route, including new routes. `PageFrame` consumes that registry; pages
  with their own module header compose the same layout directly.
- Settings destinations share `PageFrame`'s `.my-settings-layout`: a centered
  column using `--my-settings-content-width`, a PageBody scrollbar, and an icon,
  title and purpose description inside PageContent. `settings-catalog.ts` owns
  category names, descriptions, icons, keywords and routes for both the page
  heading and grouped Settings navigation. Do not add a competing leaf sidebar,
  duplicate title or scope badge. The model-provider page bounds its workspace
  and scrolls the provider list and model detail independently, so scrolling a
  long model list keeps the provider list visible. At narrow widths the provider
  list scrolls horizontally; short windows retain access to the page scrollbar.
  Keep `margin-inline: auto` and symmetric scrollbar gutters so the title and
  content column share the remaining main region's center. Settings canvas uses
  `--my-bg-sidebar`; `PreferenceSection` and its heading use `--my-bg-surface-1`
  and `--my-bg-surface-2` for a restrained surface contrast in both themes.
- `SettingsNavigation` filters category names and keywords without silently
  changing the active page. Clearing returns focus to search. Arrow/Home/End
  navigation moves button focus; Enter/Space activates the focused destination.
  Text input, IME and modified shortcuts retain their native behavior.
- Application Settings, including integration and MCP overviews, remain reachable
  without an open project. `pageRequiresProject` controls both the main fallback
  and title-bar search availability; project-specific actions keep their own guards.
- `PreferenceSection` and `PreferenceRow` in `pages/settings/` own Settings groups:
  one neutral panel contains its heading, trailing group action and divided rows.
  Primary labels and descriptions align on the left and controls on the right.
  Fields use `--my-settings-field-width`; narrow containers wrap fields while
  keeping simple toggles beside their labels. Use explicit input labels, named
  actions, actual state and existing focus/feedback primitives. Page switching
  must not hide usable settings behind an entrance animation.
  Row labels and hints consume the shared item title/description roles.
  `--my-settings-label-color` remains an alias of `--my-txt-item-title`.
  Preserve both weight and tone differences
  between names and descriptions rather than relying on a 1px size gap alone.
  Section headings use `--my-text-sm`, medium weight and primary text.
- Settings density is configurable. Compact uses a 20px page title, 12px primary
  labels, 11px descriptions, 32px navigation rows and 16px panel padding.
  Standard raises dimensions modestly; Comfortable is one small step above it. All roles
  come from the three token presets rather than browser zoom or CSS scaling.
  Single actions belong beside page or group identity instead of in standalone
  full-height panels. Empty recent-project data is one secondary line. At the
  user's 1360×862 CSS-pixel viewport, all three General switches and both shortcut
  fields must be visible without scrolling in all three presets. Verify at the
  actual device scale.
- Shared icon hover uses the independent CSS `scale` property and
  `--my-icon-hover-scale`, preserving icon rotation and loading animation.
  A specialized icon tile owns its own scale; do not also scale its inner SVG.
  Selected, disabled, expanded and busy controls remain stable. Reduced-motion
  mode removes nonessential spatial movement.
- Provider and engine overviews use compact identity rows with icons, truthful
  state and trailing actions. Open editing explicitly; provider draft changes
  require Save/Cancel rather than mutating credentials while typing. Shared
  Settings geometry does not require a persistent form for every object.
- `PreferenceRow.detail` spans the whole row below identity and actions. Put
  connection details there, never inside the trailing control column. Keep raw
  diagnostics available on demand; remove redundant explanatory prose.
- Engine Settings refreshes local installation inventory automatically while
  visible. Keep protocol testing and registry version checks manual. Normal
  refresh/test/install completion belongs in compact status/icons and accessible
  announcements, without permanent success paragraphs. Preserve actionable errors
  and actual diagnostics; parameter/environment configuration links to Agent roles.
  Engine rows show identity, one current status and the relevant primary action;
  secondary configuration and diagnostics are disclosed on demand. The connection
  diagram and row reflect the same operation. Use neutral verified marks and lines;
  where no real progress value exists, show indeterminate activity without a percentage.
- Model credentials belong to Models; knowledge connections and retained legacy
  synchronization controls belong to the WeKnora integration; MCP installation
  belongs to MCP. Keep active compatibility controls reachable in the owning
  destination instead of duplicating their editors in Preferences. About names
  this application, its package version, repository and license.
- `PageHeader`, `PageToolbar` and `PageNotice` provide fixed, aligned bands.
  `PageBody` fills the remaining height. A centered body owns one scrollbar;
  a full body delegates scrolling to its real workspace panes. Do not restore
  an additional scrolling wrapper around `PageBody` in `MyApp`.
  The full-width personal homepage is viewport-locked at desktop size:
  `PageBody.my-home-body` never scrolls; the greeting header and metric cards
  are fixed bands and the 9:3 task/record workspace fills the remaining height
  with one 12-column grid. `.my-home-task-rows` is the main column's single
  scroll owner and `.my-home-side-col` scrolls as one pane, both through the
  shared `my-scrollbar` role with stable gutters and contained overscroll.
  The two side cards share the column height with `flex: 1 0 auto`; each card's
  action area (quick-todo form, shortcuts grid) pins to its card bottom, and
  the column scrolls only when content exceeds it.
  Compact shells (the 960px container breakpoint) and short windows
  (≤620px viewport height) release the lock in `my-dashboard.css` and restore
  the `PageBody` page scroll. The homepage keeps global gutters and adds no
  private maximum width; its bottom inset is the block inset. The standalone
  onboarding screen stays centered.
  Framed dashboard routes (`team`, `analytics`, `devtools`) share the same
  viewport-lock through shell classes: `PageFrame` marks their `PageBody` with
  `my-locked-body`, the page root is a `my-locked-canvas` `PageContent` that
  fills the height, and each view owns one `my-locked-scroll` region (add the
  `my-scrollbar` role when that region is the scroll owner). Tool views
  (`GitViewer`, `ApplicationRuntimeView`) fill the region and pin their headers,
  owning their own scroll panes; `architecture` and `studio` already fill the
  body with their own pane chains. Short windows (≤620px viewport height)
  release every locked page to the `PageBody` scroll in `my-shell.css`.
- `PageContent({ variant?: 'full'|'centered', ...divProps })` provides the page's
  horizontal and vertical insets; `PageSection` provides horizontal alignment for
  compact controls and footers. Without a variant they inherit the page contract.
  Nested reader/editor panes explicitly select one of the same two variants.
  Full workspaces can retain edge-to-edge tables, boards and split panes; their
  controls use `PageToolbar` or `my-page-toolbar-row`, and padded workspaces use
  `my-page-workspace-padding`.
- Canonical page content width is1120px, excluding the two24px gutters. The
  gutters become16px at960px. Content starts24px below its band and has48px
  bottom space. These values live only in `my-tokens.css`; headers, scope notes,
  toolbars and contents consume them from `my-shell.css`. Centered fixed bands
  reserve the same symmetric scrollbar gutter as their body. Remove old leaf
  `max-w-*`, `mx-auto`, `px-*`/`p-*` page wrappers when migrating; never stack
  page padding inside `PageContent`. Dialogs, table columns, individual controls
  and message bubbles may retain their own functional dimensions.
- `Avatar({ tone?: 'color'|'accent' })`: use `tone="accent"` with a neutral
  accent background. Arbitrary user identity colors retain semantic on-color ink.
- `BrandMark`, `BrandWordmark` and `BrandMotion` consume canonical Crux assets.
  Product activity uses the state and lifecycle contracts in [brand-system.md](./brand-system.md).

Example:

```tsx
<Button variant="primary" onClick={save}>保存</Button>
<input className="my-input" aria-label="名称" />
<div className="rounded-my-base bg-my-layer-2 p-4 text-my-sm text-my-secondary" />
```

## Selection, hover and result presentation

- `DropdownItem({ selected?, icon?, trailing?, ... })` owns the selected check and
  renders it at the trailing edge. Callers pass `selected` (never a duplicate
  `<Check />` inside `children`), pass leading semantic icons/avatars/org badges
  through `icon`, and pass trailing status text/actions through `trailing`.
  Because `DropdownItem` wraps single-line `children` in a `truncate` span (not
  a flex row), placing leading badges or trailing checks inside `children` causes
  text collision and wrapped double checks. Icon-free items begin directly with
  their label. When a menu mixes `14px` line icons with `20px` avatars/badges,
  give its items a shared modifier class that widens `.my-menu-icon` to `20px`
  for a straight vertical label axis, and scope the default `14px` SVG rule to
  direct children (`.my-menu-icon > svg`) so inner badge icons are not stretched.
  The shared `Select` follows the same trailing-check convention. Table
  bulk-selection and form checkboxes retain their actual checkbox semantics.
- Menu captions use the shared `my-menu-header` role: `--my-menu-title-size`
  (`--my-text-xs`, standard 12px), `--my-menu-title-color` (tertiary), medium weight
  and no option hover treatment. Options use `my-menu-item` / `my-select-option`:
  `--my-menu-option-size` (`--my-text-sm`, standard 13px),
  `--my-menu-option-color` (primary), fixed `30px` row height and `0 8px` padding;
  selected menu rows use medium weight (`--my-weight-medium`).
  Both scale through the same font preset; captions stay smaller (`12px` vs `13px`).
  Do not use secondary color and the same type size for both a caption and an enabled choice.
  Actual page/dialog headings and the selected strength value retain their own stronger heading/value roles.
  All vertical option containers (`my-menu`, `my-menu > .my-scrollbar`, `my-select-menu`,
  command lists and navigation sub-lists) must lay out options with
  `display: flex; flex-direction: column; gap: var(--my-space-2)` (2px) so
  selected, hovered and active pill backgrounds never collide edge-to-edge.
  `.my-menu` uses `6px` outer padding, `.my-menu-divider` insets `4px` horizontally,
  and `.my-menu-divider + .my-menu-header` removes extra top margin so section
  gaps stay balanced; conditional trailing sections must keep their leading
  `<DropdownDivider />` inside the same condition to avoid dangling dividers.
  `my-select-menu` uses `scrollbar-gutter: auto` and omits `my-fade-scroll` so short
  dropdowns do not wash out top/bottom items or reserve a blank trailing scrollbar column.
  `my-select-option` uses the same selected/hover background mixes as `my-menu-item`
  so selected rows stay clearly distinguishable from hovered rows in both themes.
  Focus uses a 3-tier neutral hierarchy: frameless editors/composers and
  `.my-command-search` opt out of focus rings (`.my-focus-none` / `[data-focus-ring='none']`);
  `.my-input` and `.my-select-trigger` emphasize their existing 1px border
  (`--my-border-strong-1` + `--my-focus-shadow`) without heavy 2px outlines;
  and interactive controls/nav items show a restrained `--my-focus-width` (1.5px)
  `--my-focus-ring` only on `:focus-visible`.
- Custom navigation headers (such as the model chooser) compose `my-menu-header`
  rather than inventing a local text style. Keep back-control hit targets, but
  avoid excess leading padding/gaps that push the caption far right. Actions in
  the plus menu, including plan mode and expandable parameters, use the same
  option role. A short action label does not need a duplicate inline instruction.
- All placeholder consumers use `--my-txt-placeholder` with explicit opacity1.
  The palette defines light ink 40% and dark `#e6e6e6` 46%; pages must not stack extra
  opacity or hard-code a grey. The invitation is intentionally quieter than
  entered text, while labels and actual text keep their full readable roles.
  Renderer checks composite alpha against the real surface: menu title/option
  text must reach4.5:1, options must have stronger contrast, and placeholder
  contrast stays between2.2:1 and4.5:1 (separate from actual text).
- Ordinary controls share `--my-control-radius`, resolving to `--my-radius-base`
  at 10px. Button, icon button, menu option, Select and composer actions
  consume this semantic token. Hover, active, expanded and selected states keep
  the same base radius; do not introduce a page-specific 4px/6px hover corner or
  change geometry on hover. Cards and menu containers use the same 10px value;
  functional circular widgets retain their geometric shape.
- Enabled composer actions use the shared neutral hover surface and rounded hit
  area, including plus, session mode/permission, model, popup back and caption
  controls. Hover must not move adjacent controls; open/pressed and keyboard-focus
  feedback remain visible. Disabled controls do not acquire enabled hover states.
  Never apply a blanket background that overrides danger/filled/button variants.
- The shared model selection panel has a preferred width of 340px and opens
  above the composer with an 8px gap. Align its right edge to the composer right
  control group, including Send. Shared
  `Dropdown({ positionAnchorRef?, placement?: 'auto'|'top'|'bottom', gap? })`
  preserves the default auto/4px behavior for other callers. Use measured popup
  dimensions and the actual trigger bounds; negative trigger margins and entry
  animation transforms must not corrupt alignment. Clamp to 8px viewport gutters,
  shrinking to viewport width minus 16px where necessary.
- Model choices have one scroll owner, `.acp-unified-picker-content`.
  Keep search and applicable footer actions available as the results shrink.
  Place model-specific configuration after its model row inside the results.
  Let the category rail scroll if the available height cannot fit its controls.
  Use the shared popup bounds and keep selection, favorites and configuration
  independently focusable.
- The context ring has a quiet pale base (`--my-context-track`), never a dark
  full ring or a center minus that resembles “full/disabled”. Unknown reports use
  a static open outline and a `暂无数据` accessible description; a reported zero
  has a complete pale outline. Neither draws an active progress arc. Actual
  positive usage draws the proportional arc: neutral (`--my-context-used`) below
  75%, warning (`--my-context-warning`) from 75% and critical
  (`--my-context-critical`) from 90%. These are presentation thresholds, not
  runtime limits. Active arcs must contrast at least 3:1; the decorative base is
  deliberately lighter (renderer checks 1.3:1 to below 3:1). Keep the current
  connection/model ownership and exact reported percentage; never invent capacity
  or treat a missing report as zero. No spinning placeholder or center minus.
- Known native mode labels are localized for people, while IDs/capability checks
  remain untouched: `Read-only` → `只读`, `Workspace access` → `工作区访问`,
  `Auto review` → `自动审核`, `Full access` → `完全访问`. Recognize the same known
  labels with case/hyphen/underscore/spacing variation; preserve unknown custom
  names and never infer or broaden their permissions from translated wording.
- Consecutive, structured file-change facts use a single default-closed change
  group, with one row per actual path and real update counts. Preserve original
  events and scope boundaries; keep warnings/errors independently visible.
  Append updates without resetting the user's expansion state. Show concise
  source-relative names where supplied and keep exact identities accessible.
  Real view actions belong inside the expanded list; never invent undo or line
  statistics. A watcher event is a file fact, not proof the current Agent edited
  it or the user approved it.
- Default UI copy names the user's action or an actual state; do not stack
  implementation explanations, internal contracts or defensive caveats in menus,
  placeholders or conversation content. Put optional help behind a labelled info
  icon with hover/focus support or a deliberate disclosure. Keep failure and
  persistence facts discoverable and actionable. Use compact icon + status text
  for real loading/empty/error states. The composer invitation is
  `说说你的想法…` in ready, offline and busy states; connection state belongs to
  its status control. Model menus use the short `选择模型` title; saved-candidate
  validation belongs to recovery help, not a permanent second paragraph.
- Asynchronous conversation work has continuous, compact feedback from local
  submission until authoritative completion. Put one current-status affordance
  after the latest content, independent of recorded process rows; do not wait for
  the first token or leave silent gaps between phases. Use neutral theme roles
  and a reduced-motion-aware spinner for actual engine work, with nonspinning
  user-confirmation states. Do not invent progress percentages, saved events,
  phase transitions or elapsed times to fill a wait.
- Paging actions inside a transcript must look actionable: use a shared neutral
  icon button and a subtle horizontal boundary, with activity-sized text distinct
  from prose. Keep optional coverage metadata behind a labelled information
  disclosure, not a second ambiguous navigation label. Preserve semantic theme
  colors, shared hover radius, loading feedback and the reader's scroll anchor.
- Use `ActivityResult({ icon, title, description?, action?, tone? })` from
  `my/ActivityResult.tsx` for recorded Hook/project/file results. Its neutral full
  border and quiet icon tile align the content with a real action on the right.
  Long paths wrap, narrow layouts can wrap actions, and current font/theme roles
  are inherited. Only show actual operation outcomes: pending/failed edits cannot
  claim completion, file changes do not prove approval, and an injection receipt
  does not prove the model read or obeyed its contents. Do not fabricate Undo,
  change counts or View Changes without the corresponding data/action.
- **No colored left-edge borders or inset colored rails** on notices, result
  cards, errors, warnings, selected items or diff lines. Convey severity with the
  semantic icon/text and, when needed, a subtle surface. Keep frames neutral and
  uniform on all sides. Diff additions/removals retain +/- markers, line numbers
  and subtle row surfaces. Neutral structural pane separators and actual timeline
  connectors are separate layout roles, not severity decoration.

Verify in light/dark and narrow/font-scaled Chromium: label alignment without a
leading check gutter; exactly one trailing check; a subtle stable hover surface;
accessible disabled/selected/focus states; result title/action readability; no
colored left stripe. Run static `npm run check:ui`, typecheck/build and inspect affected consumers.

## 3. Theme and typography contracts

Application roots carry `.my-root`, `data-my-theme="light|dark|midnight"` and
`data-my-font-size="small|standard|large"`. Root document colors also follow
`html.dark` and `html[data-my-theme]` for initial paint (`midnight` keeps `html.dark`
and `color-scheme: dark`). A nested `.my-root` must not reset a parent's
font step: use an ordinary content container inside the App-owned root.

The accent is pure-flat neutral inversion (no gradients or bevel highlights):
primary buttons consume `--my-button-primary-*` (dark matte soft-white `#e2e2e2`
with `#141414` ink; light `#141414` with `#ffffff` ink), and viewports enforce
single-focus primary CTA discipline (when a detail drawer owns the active primary
button, the background list header primary action steps down to `outline`).
Small accent indicators, switches and progress fills use `--my-bg-accent-primary`
(dark `#d8d8d8`, light `#141414`) with `text-my-on-accent`; danger/colored
controls use `text-my-on-color`. Do not reuse constant white text on a white accent fill. Green is a success/
completion or user-label semantic color, never an application brand setting.
No legacy leaf variables/classes, private accent overrides or `@fontsource-variable/inter` package imports.

The default UI font stack is the local self-hosted variable pair `'Inter'` and
`'Source Han Sans SC'` (loaded from `src/renderer/src/assets/fonts/`), falling
back to platform system fonts including Segoe UI and Chinese fallbacks on Windows
(or directly selectable via `[data-my-font='system']`). Code uses the global mono
stack; box-drawing content uses `--my-font-diagram` for its CJK character-width
requirements. There is no external font CDN.

The persisted `small/standard/large` appearance values select Compact/Standard/
Comfortable density with 13/14/15px UI/document/chat text. Missing or invalid values
select Standard. Keep stored values, unrelated settings and
cross-window storage synchronization. Font controls remain in Settings only.
Metadata and activity use a smaller global text role. Heading line-height is1.2.
Changing type never changes reader/session identity. Chat uses the UI font-size
role (13/14/15px), 1.75 line height and the shared 16px paragraph gap. Its light
ink 96% / dark `#e2e2e2` foreground is the canonical `--my-txt-chat` token; do not
fade the entire Markdown container. Titles and strong emphasis retain their
primary text role. Chat lists use compact2px item gaps and4px inner-paragraph gaps,
with deliberate nested-list spacing; do not stack full prose paragraph margins
inside every list item. Document readers retain their own typography contract.
The toolbar uses `--my-shell-chrome-size` (44/48/50px by density). The module rail
is independent: width 48/52/54px, target 32/34/36px, glyph 16/17/18px, resting
stroke 1.55 and active stroke 1.75 (retaining ~48–50% glyph-to-button breathing
room). Rail buttons consume dedicated module tokens (`--my-module-icon-rest` for
quiet resting icons, `--my-module-button-hover-bg` for hover, and
`--my-module-button-active-bg/border/shadow` for the raised keycap selected
surface); do not override resting ink with utility classes such as
`text-my-icon-secondary`. Choose optically balanced icons of consistent density
along the vertical rail (avoid mixing dense multi-pin glyphs like `Cpu`, tilted
silhouettes like `Blocks`, or sparse two-bar glyphs like `Settings2`). Keep
unread badges and status dots off the icon strokes: badges offset slightly
outside the button (`top: -3px; right: -3px` with `overflow: visible` and a `2px`
shell-colored ring), the rail nav reserves enough `padding-top` to avoid clipping
while aligning the first rail button's vertical center (`24px` in standard) with
the adjacent sidebar header row, and active-state status dots switch their ring
color to `--my-module-button-active-bg`. The header brand slot shares rail width,
not rail height; it stays frameless in `--my-txt-primary` (20/22/23px) with a
centered `18px` bottom hairline divider so it is never confused with a rail
button or dominated by a heavy inverted block. Short windows retain an
independently scrollable primary nav (`scrollbar-gutter: auto`) and reachable
footer controls. Fields and ordinary buttons use density-specific compact,
regular and field height roles.

## 4. Interaction and validation matrix

| Case | Required result |
| --- | --- |
| Dark/light primary control | Correct inverse ink; normal text contrast at least 4.5:1 |
| Danger control | On-color text stays readable in every theme |
| Input/select | Same single-line height; textarea may grow |
| Keyboard focus | Neutral visible outline or token focus shadow |
| Text-field focus | One visible inset contour covering the existing border; error color survives hover and focus. Buttons and other controls retain visible keyboard outlines |
| Menu near viewport edge | Actual measured menu remains inside the viewport |
| Narrow dialog | Panel fits the viewport without a document horizontal scrollbar |
| Centered route | Header, scope note and body share1120px content width and the same gutter; body alone scrolls |
| Full route | Header stays fixed; tables/editors/panes fill the remaining space and retain their own scroll owners |
| Viewport-locked pages | Homepage, team, analytics and tools keep page-level scrollbars away at desktop size: fixed bands stay put and each workspace region owns its internal scrolling; a short window (≤620px height) restores `PageBody` scroll |
| Page migration | No old outer max-width or duplicate page padding; reader/session keys and interaction scopes are unchanged |
| Font/theme change | Drafts, reading state and existing choices stay intact |
| Transparent utility root | Canonical font/colors without an opaque root background |
| Reduced motion | Remove nonessential playback; transition-duration is0s |
| Text/code/message selection | Copyable content remains selectable |
| Conversation viewport | Hide only the transcript scrollbar chrome; retain overflow scrolling, keyboard/wheel access, reading anchors and centered composer alignment |

## 5. Good, base and bad cases

Good: add a missing semantic role in `my-tokens.css`, map it in Tailwind, and
compose the shared primitive. Update consumers and the spec together.

Base: user-defined label/identity/chart data may contain colors. They do not
establish a second application palette or justify a green brand fallback.

Bad: add a final CSS override block in a page to defeat the shared theme; write
`text-[13px]`/`rounded-[7px]`; define another local font stack; use a tint/focus
color unrelated to the global accent. Do not use `my.*` alpha suffixes such as
`bg-my-accent/20`; use the corresponding subtle/hover semantic role.

## 6. Required checks

Run `npm run typecheck`, `npm run build` and `npm run check:ui`. The UI command performs static token, palette, brand and source-asset checks; it does not launch Electron or verify rendered geometry/focus.

Inspect actual shared primitives across light/dark and three font presets for contrast, focus, viewport-clamped menus, narrow dialogs and transparent utility roots. For composer changes, check settings/model widths, right-group alignment, the 8px gap, short/scrolling lists, 320/240px viewport clamping and unknown/zero/25%/75%/90%/100% usage. Verify localized modes, change-group folding, per-file deduplication and expansion retention on append. Disable transient menu motion for geometry captures and verify animation separately.

Exercise affected navigation, ACP and reader interactions. Keep native appearance mapping synchronized with `backend/window-appearance.md`. Browser captures do not establish Windows DWM/tray behavior; inspect actual screenshots including open states. Temporary scripts and captures belong in OS TEMP.

## 7. Wrong versus correct

Wrong: `bg-my-accent text-white` or a nested unconfigured `.my-root` in a document.

Correct: `bg-my-accent text-my-on-accent`, and a single App-owned typography root
with normal content wrappers inheriting its selected font scale.

## 8. Foreground and desktop notifications

### Scope / trigger

Use this contract for transient application feedback, task-material changes,
bridge messages, update availability and notifications while minimized or hidden.
Windows owns native notification chrome; CSS tokens apply to renderer surfaces.

### Signatures

- `ToastEvent`: `kind`, `title`, optional `body` and optional
  `task: { projectRoot: string; dirName: string }` navigation target.
- `formatMaterialToast(Pick<MaterialUpdatedEvent, 'title'|'count'|'files'>)` in
  `src/shared/notifications.ts` supplies identical concise foreground/native copy.
- `deliverToast(toast, mainWindow, onClick)` owns main-process delivery.
- `NotificationCard({ notification, onDismiss?, action?, onExpandedChange? })`
  and the App-owned `Toasts` host own renderer presentation and lifetime.

### Contracts

- A live, visible, focused, non-minimized main window receives one toast event.
  Otherwise use one silent native notification with the canonical application icon.
  Bridge notifications never force the window into focus. Do not pair delivery
  with a second toast broadcast or generate toast UI from `materialUpdated`.
  That domain broadcast remains available to conversation/material consumers.
- Native task clicks capture project root and generation; only a matching current
  project may receive the task focus. Renderer actions validate the current root
  again at click time and handle removed tasks visibly.
- Cards use `my-feedback.css` and canonical `--my-notification-*` geometry/stacking
  tokens, shared neutral layer/border/shadow roles, semantic icons and global
  font presets. Titles and descriptions have distinct type roles. Frames never
  carry severity color. Preserve shadow gutters and narrow/short viewport access.
- Clamp title/body to two lines at rest, offer expansion on measured overflow,
  and retain the full message in a bounded keyboard-scrollable expanded area.
  Closing has an accessible name; actions have hover/pressed/focus states.
- The toast slice retains at most three cards and coalesces exact duplicates,
  including their task identities. Mounted items own cancellable timers: 5 seconds
  for info/success, 9 seconds for warn/error. Hover, descendant focus, expansion
  and hidden documents pause dismissal; resuming gives a full reading interval.
- Toast cards include a bottom `2px` countdown bar synchronized with the pause state,
  a subtle spring pop on success icons, and a rotating expand chevron. On dismissal
  or timeout, the card slides/fades out to the right while its outer `.my-toast-slot`
  CSS Grid wrapper smoothly collapses (`grid-template-rows: 1fr → 0fr`, `180ms`) so
  remaining notifications settle down without a hard drop.

### Validation / error matrix

| Condition | Expected result |
| --- | --- |
| Main focused | One renderer toast; no native notification |
| Minimized, hidden, unfocused or missing main | One native notification; no duplicate renderer toast |
| Native API unsupported or fails | Best-effort delivery; no application failure |
| Old native task click after root switch or A→B→A | Show main without focusing a stale task |
| Foreign renderer task target / removed task | Hide foreign action / show unavailable feedback |
| Long paths, large fonts or narrow window | Bounded card, recoverable full content, operable controls |
| Hover/focus/expansion/hidden document | No auto-dismiss until interaction ends |

### Good / base / bad cases

Good: a five-file task update shows the real count and two concise file names,
with a real task action. Base: a save result uses a short neutral card with a
success icon. Bad: long paths grow an unbounded card, or one event fires native
and renderer notifications together.

### Required checks

Run static `npm run check:ui`, typecheck/build and inspect notification/navigation interactions. Verify six theme/font combinations, clamping/expansion, viewport bounds, dismissal/pause/deduplication and task actions. Use OS TEMP for any scripted OS-boundary checks; simulated notifications do not prove Windows notification-center visuals.

### Wrong versus correct

Wrong: each producer constructs `new Notification` or broadcasts a toast and also
invokes native delivery. Correct: main producers call the common delivery route;
local operation results use the same renderer queue and themed card.

## 9. Zero layout shift & interactive hover contrast contract

1. **Interactive state must never shift width or height (Zero Layout Shift)**:
   - Never change `scrollbar-width`, `scrollbar-gutter`, `overflow`, `overflow-x` or `overflow-y` inside `:hover`, `:focus`, `:focus-within`, `:focus-visible` or `:active` rules (`npm run check:ui` statically rejects these).
   - Scroll containers across desktop and team Web are unified under `packages/workspace-ui/src/overlay-scrollbar.ts` (`installOverlayScrollbars()`) and `packages/workspace-ui/src/styles/my-scrollbar.css`. When active (`html[data-my-overlay-scrollbars="true"]`), native scrollbars occupy 0px layout space and floating overlay tracks (3px hairline thumb on scroll/edge proximity, smoothly expanding to 5px on track hover/drag with 10px hit area, auto-fading at rest) render via a portal layer that inherits theme tokens, clipping bounds, stacking `z-index` and `data-my-layer`. Containers that intentionally omit scrollbar chrome declare both `scrollbar-width: none` and `--my-scrollbar: none`. Never add private `::-webkit-scrollbar` styles or `scrollbar-width: thin` in feature stylesheets; non-overlay fallbacks share the 6px slim rule in `my-scrollbar.css`.
   - Inline click-to-edit controls (`.collab-inline-trigger` ↔ `.collab-inline-input`) must share identical `box-sizing: border-box`, fixed height, padding and `1px solid transparent` border at rest so toggling edit mode causes 0px shift on surrounding content.
   - Hover-revealed card actions must overlay via absolute positioning (with a matching surface fade gradient) instead of expanding/collapsing flex flow width.
2. **Single unified dropdown menu system & perceivable hover contrast**:
   - Every dropdown menu across the application (organization switcher, action menus, runtime picker, task menus) must reuse the single shared `.my-menu` / `.my-menu-item` / `.my-menu-header` / `.my-menu-divider` primitives (30px row height, `--my-menu-option-size`, 6px container padding, 2px row gap) rather than creating parallel menu stylesheets.
   - Never use `--my-bg-layer-2` alone as a hover surface inside `--my-bg-elevated` menus. `.my-menu-item` uses `color-mix(in oklab, var(--my-txt-primary) 9%, transparent)` on `:hover`, `8%` on selected (`12%` on selected `:hover`), `14%` on `:active`, and `color-mix(in oklab, var(--my-txt-danger-primary) 11%, transparent)` on danger `:hover`, with transparent rest backgrounds and `cursor: pointer`.
3. **Container-query responsive grids (`@container`) inside split/drawer panes**:
   - Card grids placed inside side-by-side workspaces or resizable drawers must use CSS container queries (`container-type: inline-size` + `@container (min-width: ...)`) rather than viewport breakpoints (`lg:` / `xl:` / `@media (min-width: ...)`), preventing multi-column crowding when an adjacent inspector drawer is open on a wide window.
4. **Registered `rounded-my-*` Tailwind utilities**:
   - Every `rounded-my-*` class used in `src/renderer/src/**/*.{ts,tsx,css}` must be explicitly registered in `tailwind.config.js` `borderRadius` and map to a canonical `--my-radius-*` token in `my-tokens.css` (`npm run check:ui` statically rejects unregistered utilities so they never silently fall back to square corners).

## 10. Global motion, True Crossfade routing & panel collapse contract

Motion tokens live in `my-tokens.css`, presence/window hooks live in `src/renderer/src/my/motion.ts`, and keyframes/state rules live in `src/renderer/src/my/my-motion.css`.

1. **Primary module switching (True Crossfade + keep-alive + prefetch)**:
   - Lazy page chunks register in `src/renderer/src/my/layout/page-registry.ts` with idle batch preloading (`scheduleCorePagePreload`) plus hover/focus prefetch on `.my-module-rail` buttons.
   - The six primary rail modules (`chat`, `crux`, `knowledge`, `machines`, `integrations`, `settings`) stay mounted after first visit with `hidden`, `aria-hidden`, `inert`, and `InteractionScope` isolation.
   - When switching between modules with identical shell context (`hasShellContext(from) === hasShellContext(to)`), keep the outgoing module opaque underneath (`data-route-state="exiting"`, `z-index: 1`, `135ms`, `pointer-events: none`, `inert`) while the incoming module dissolves over it (`data-route-state="entering"`, `z-index: 2`, `opacity: 0 → 1`). Never apply vertical or horizontal whole-page translation/scaling on primary tab switches, and never keep persistent `will-change` on `.my-route-stage`.
   - When switching across shell context layouts (`hasShellContext(from) !== hasShellContext(to)`), use non-overlapping `data-route-state="entering-solo"` and fade `ContextSidebar` in sync.
   - Cold chunk loads exceeding `160ms` surface only the top `2px` `.my-route-pending-bar`; fallback `PageLoading` delays visual reveal by `140ms` (`my-page-loading-indicator`) to eliminate spinner flashes.
   - In-module subviews use zero-displacement `.my-subview-stage` (`125ms` pure opacity fade).
2. **Collapsible side panels (`ContextRegion` & `ConversationRightPanel`)**:
   - Both left contextual sidebars (`.my-context-region`) and right conversation workbench inspector panes (`.conversation-right-region`) keep a persistent CSS Grid track (`grid-template-columns: 0px ↔ target-width`, `200ms var(--my-ease-out)`) with fixed inner content width and `usePresence` unmount delay so content never reflows or squashes during open/close. Disable transitions immediately while drag-resizing (`data-resizing="true"`).
3. **Dual-state overlays, disclosures & controls**:
   - `Modal` (including `DialogHost`, `CommandPalette`, `CruxCommandPalette`, `HelpOverlay`), `IssuePeek`, `Dropdown`/`Select`, `Tooltip` (with `160ms` initial hover delay / `450ms` warm group window), and `TaskDetail` drawer use `usePresence` for smooth enter/exit transitions while releasing Escape layers and focus guards immediately upon close. Callers must pass `open` into `<Modal>` (never short-circuit `if (!open) return null` above `<Modal>`). All resting enter keyframes (`my-pop-in`, `my-modal-center-in`, `my-modal-top-in`, `my-tooltip-in`, `my-drawer-right-in`, `my-peek-in`, `my-command-preview-focus`) terminate at `transform: none; filter: none` and use `animation-fill-mode: backwards` (keeping `both` only for exit animations) so Chromium drops the compositor transform layer completely (`getComputedStyle().transform === 'none'`) and Windows ClearType subpixel rendering stays crisp on text-heavy overlays; reserve `backdrop-filter` for backdrops and low-text floating stage bars.
   - Global and workspace command palettes share one `CommandPaletteSurface` shell (`<Modal bare>` + `.my-command-stage` / `.my-command-panel` / `.my-command-preview`, canonical `10px` radius, opaque `--my-bg-elevated`), featuring `Tabs` category pill filtering, `Tab`/`Backspace`/first-`Esc` entity drill-down scope chips, `ResizeObserver`-measured `170ms` results-height morphing (disabled under reduced motion), trailing active-row action verbs with compact `.my-kbd` footer legends, and a detached `268px` right-side preview card (`70ms` selection debounce, auto-hidden `< 900px`).
   - All `Dropdown` triggers bind `aria-expanded={open}` for subtle expanded anchoring; controls wrapped in `<Tooltip>` must not also set native `title` (prevents double tooltips).
   - In-page vertical disclosures (sidebar groups, modal optional fields, list groups) use shared `<DisclosureGrid>` (`grid-template-rows: 0fr ↔ 1fr`, `180ms var(--my-ease-out)`, interruptible) with a single `<ChevronRight>` rotating `90deg`. List groups exceeding **40 rows** disable height animation (`animated={rows <= 40}`) to guarantee 60/120Hz frame pacing.
   - `Switch` uses subtle pressed-thumb elongation; `Checkbox` uses stroke-draw checkmarks; `Tabs` (`.my-tabs-indicator`) and horizontal segmented controls (`Segmented` / `.my-segmented-indicator`) share a `ResizeObserver`-measured spring sliding pill indicator. High-frequency tab and filter switches stay instant with `tabular-nums`; major layout switches (`list`/`board`/`spreadsheet`/`gantt`/`calendar`) use `.my-subview-stage` (`125ms` zero-displacement fade).
   - `.my-module-rail` relies solely on its raised keycap surface and icon stroke contrast for active selection; never add a left vertical bar or left border indicator to rail buttons.
4. **Window chrome & reduced motion**:
   - Maximized frameless windows smoothly flush edges via `data-window-maximized="true"`; unfocused windows soften top-bar/rail chrome (`opacity: 0.72`); minimize/close actions perform a brief `110ms` opacity fade before native IPC.
   - **Never** scale the entire window on `Alt+Tab` / `visibilitychange` focus return or during maximize/unmaximize transitions.
   - Under `prefers-reduced-motion: reduce`, compress transitions/animations (`0.01ms` / `0s`), skip crossfade overlap (`usePresence` exits immediately), and disable icon hover scaling.

## 11. Global visual weight & emphasis contract (W0–W4)

To prevent weight inflation across CJK (`Source Han Sans SC`) desktop workspaces, every text role, button, card, badge and icon maps to the five-tier visual weight scale defined in `DESIGN.md` (§2.5):

1. **CJK anti-bold-snap ink & weight ladder**:
   - On Windows DirectWrite, `13px` `Source Han Sans SC` snaps weights ≥ `450` into thick 2px strokes. Keep body copy, unselected navigation, inactive tabs, `my-item-title`, menu rows, `my-chip`, and `ghost`/`outline`/`surface`/`soft` buttons at `--my-weight-normal` (`400`) and establish hierarchy via ink luminance (`--my-txt-primary` > `--my-txt-item-title` > `--my-txt-secondary` > `--my-txt-tertiary`).
   - Reserve `--my-weight-medium` (`500`) for active navigation/tab anchors, section/group headings, and `primary`/`danger` (W4) solid submit buttons.
   - Reserve `--my-weight-semibold` (`600`) for page titles (`h1`), modal titles and display KPI metrics only.
2. **Five-tier button emphasis (`ButtonVariant` in `@workspace/controls/ui`)**:
   - `ghost` (**W1**): transparent rest, `400` weight, `--my-txt-secondary` (icons `--my-txt-icon-tertiary`, brightening on hover). Mandatory default for toolbar utility controls (`筛选`, `保存视图`, `显示`) and inline row actions.
   - `outline` (**W2**): transparent rest + `1px` `--my-border-subtle-1` hairline, `400` weight, `--my-txt-secondary`. Used inside cards (`FeedbackNotice`), modal cancel actions and demoted background primary controls while a detail drawer is open.
   - `surface` (**W2**, legacy alias `neutral`): `--my-button-surface-bg` + `1px` `--my-button-surface-border` + `--my-shadow-raised-100`, `400` weight, `--my-txt-primary`. Reserved for active stateful toolbar filters or standalone form triggers.
   - `soft` (**W3**): raised keycap surface (`--my-button-soft-bg/border/shadow`: light crisp `#ffffff` + `14%` rim + subtle lift, dark `#2c2c2c` + `13%` rim; never flat `#ededed` selection gray), `400` weight, `--my-button-soft-text`. Standard primary creation trigger in persistent workspace page headers (`+ 新建任务`), paired with a `1px × 14px` `.my-toolbar-divider` separating view controls from creation actions.
   - `primary` / `danger` (**W4**): high-contrast solid fill (`500` weight), strictly limited to ≤ 1 per visible viewport (modal submission, form save, empty-state sole CTA or approval gate).
3. **Header height alignment & anti-box-in-box rule**:
   - Preserve existing page layouts and control placements; align all controls inside a horizontal `PageHeader` (left `Tabs`, `.my-segmented-sm`, utility actions, primary `soft` button) to `size="sm"` (`--my-control-height-sm`: `26 / 28 / 30px`).
   - Dropdown menus (`.my-menu`) use opaque `--my-bg-elevated` and release `transform` (`transform: none`) at the end of `my-pop-in` so Windows ClearType subpixel rendering stays crisp; unselected `.my-menu-item` / `.my-select-option` rows use `--my-txt-secondary` (icons `--my-txt-icon-tertiary`), brightening to `--my-txt-primary` on hover or selection. Composite filter menus pin `SearchInput size="sm"` at the top, avoid duplicating generic and space-specific status lists, reuse `StateGroupIcon` with the exact same semantic tokens as task list rows/headers, wrap scrollable option sections inside `.my-scrollbar.my-fade-scroll` (keeping short `.my-select-menu` lists fade-free), and keep leading icons aligned on one vertical text rail across all sections.
   - Within one visual unit, never stack more than two nested explicit borders: inside a bordered card (`L2`), icons use borderless tonal wells and trailing buttons step down to `outline` or `ghost`.
4. **Golden workspace & modal form baseline (diffusion standard)**:
   - Lock left module rail, sidebar top header (`h-my-header`), and content `PageHeader` onto one horizontal baseline (`--my-workspace-header-height`: `44 / 48 / 50px`). Unify sidebar `+` triggers to borderless `.my-icon-control`, keep unselected space headings and low-frequency sidebar links at `400` weight, and keep list group headers at `400` `--my-txt-secondary` so `my-item-title` rows hold foreground priority.
   - Creation/assignment modals inherit `bg-my-panel` with `px-6` (`24px`) horizontal inset and `gap-3.5` (`14px`) field spacing; read-only context chips sit beside the left heading rather than inside the top-right action group; header mode toggles reuse `.my-segmented.my-segmented-sm` + `.my-segment-label`.
   - Shared `Field` labels use `12px` (`text-my-xs`), `400` weight, `--my-txt-secondary`, `pl-0.5`; dropdown form fields must use `.my-select-trigger` (`justify-content: space-between`, never centered `Button` or box-in-box section wrappers); textareas use `resize-none` + `.my-scrollbar` so native corner grips never clip the `10px` radius.
