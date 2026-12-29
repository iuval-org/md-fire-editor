# DESIGN.md — FireMD

This file is an argument, not a token dump. It exists so that the thousandth decision made in this
codebase matches the first. `docs/design-directions.md` records *what was chosen* (D1–D14, in
Spanish, with its evidence). This file records *why it has to be that way*, and what breaks when it
is not.

Provenance is marked: **[OBSERVED]** measured from the running app or read from the sheet;
**[INFERRED]** a stance derived from those facts; **[SUBSTITUTED]** a value filling a gap.

---

## 1. Visual theme and atmosphere

The app is **a document with an instrument frame around it**. Not a workspace that happens to hold
text: a page, and the machinery that keeps it honest — who else is on it, what it costs, whether it
saved — kept in a thin band at the edges, in a face that is visibly not the reader's face. The page is
quiet, generous and slightly wide-set; the frame is tight, small-typed and factual. Nothing in the
frame is decorative, and nothing in the page is instrumented.

That tension is the whole design: **compressed chrome, expansive page**. Everything that looks
composed here follows from refusing to blur the two — the editor never grows a toolbar-shaped
paragraph, and the sidebar never grows a serif headline.

The atmosphere is closer to a lab notebook than to a note-taking product. It is not cold: the page
takes the user's chosen design (twelve of them, light and dark authored separately), and the warmth
lives there, in the paper, not in the frame.

What a stranger should be able to say after ten seconds: *"The writing area is calm and wide; the
edges are a small, precise instrument panel."* If they instead say *"it's Obsidian with a different
accent"*, the frame has failed to separate itself.

---

## 2. Colour and its roles

Colour is **not owned by this document**. `src/lib/theme.ts` derives thirteen tokens from two seeds
(canvas + accent) chosen by the user; there are 12 designs, six authored on a light canvas and six
authored dark [OBSERVED]. Therefore no rule here may be written as a hex value: a rule stated in hex
is already wrong in the other eleven designs and in the other appearance.

Rules are relationships:

| Role | Token | Relationship that must hold | Never |
|------|-------|-----------------------------|-------|
| Page (the document sheet) | `--color-page` | one step *away* from the chrome bg — darker in dark designs, whiter in light ones (`derivePalette`'s `PAGE_STEP`; a canvas already at white steps the chrome down instead) | equal to `--color-bg` (see §6) |
| Chrome surface | `--color-bg` | the default surface: sidebar, bars, menus, dialogs | painted behind body content |
| Recessed chrome | `--color-bg-2` | one luminance step from `--color-bg`, used for rows, wells, code | a second accent |
| Raised chrome | `--color-bg-3` | hover and pressed states | anything at rest |
| Hairline | `--color-border` | separators and frames; 1px, `inset` where it must not add height | a shadow stand-in on light designs |
| Body text | `--color-text` | ≥ 7:1 on `--color-page` | muted for prose |
| Metadata | `--color-muted` | machine facts only: counts, dates, states, hints | navigation labels or prose |
| Accent | `--color-accent` | **people and focus**, nothing else by default | primary buttons, headings, decoration |
| Link ink | `--color-accent-ink` | text-safe accent, tenue fill at ~14 % when a link needs a surface | full-saturation fills |
| State | `danger` / `success` / `warning` | only for the state named; always paired with text, never colour alone | success as "saved" decoration |

**The accent budget is the restraint ledger's first line.** The accent belongs to presence: carets,
collaborator chips, the "who is here" signal. A screen with one user should read almost monochrome.
Buttons are ink and borders, not accent fills [INFERRED from D6 + D7].

---

## 3. Typography

### The signature

**The document is set in one variable face at 450/650, and every machine fact is set in mono.**

Two consequences, and they are non-negotiable:

- **Body weight 450, not 400.** Inter's variable axis carries a real 450 instance; at 16px on
  non-retina screens the 400 stem reads thin and the 500 ceiling makes prose look bold. 450 is the
  width at which the page reads as printed rather than typeset by default. Without the variable face
  this weight would be a synthetic smear — it exists *because* the face is variable [OBSERVED].
- **Mono is a semantic, not a style.** Counts, dates, versions, costs, shortcuts, collaborator
  handles, cursor labels. If a string is a fact *about* the document rather than *part of* it, it is
  mono. Using mono for a navigation label, a button, or a sentence destroys the distinction the whole
  design rests on.

### Why Inter, and what that costs

Inter is self-hosted (one 48 kB latin variable woff2, asserted by `tests/fonts.test.ts`), because the
app is an offline PWA and may not call out to a font CDN [OBSERVED]. The constraint is not a
typeface preference; it removes the typeface as a source of character.

Therefore **character must come from measure, rhythm and metadata discipline** — not from a display
face. This is the single most important sentence in this file: a request to "make it more distinctive"
that starts with "choose a nicer font" is answering the wrong question. Distinctiveness here is 70
characters, generous leading, mono facts, one accent gesture.

### The ladder

The chrome has drifted to **fifteen** distinct px sizes, of which four (10.5, 11.5, 12, 12.5) account
for 72 declarations [OBSERVED]. That is not a hierarchy; it is a continuum of optical corrections.
Collapse to:

| Step | Size | Role |
|------|------|------|
| `micro` | 10.5 | uppercase section labels, badges, kbd |
| `meta` | 11.5 | mono facts, timestamps, counts |
| `ui` | 12.5 | tab labels, menu items, buttons — the frame's default |
| `title` | 15 | dialog and panel titles |
| `doc-body` | 16 / 1.65 | prose — 450 weight |
| `doc-h3..h1` | 1.13 / 1.3 / 1.55 em of body | headings, 650, −0.015em tracking |
| `doc-title` | 1.85 em | **the** note's title — the inline field above the page, 650, −0.02em. A `#` heading in the body is the writer's content, not a second title, and the frame never hides or restyles it to match |
| `display` | 20 / 22 / 24 / 28 | one home each: phone page title, credit balance, sign-in headline, usage hero |

Nine chrome and document steps plus a four-step display rung, instead of seventeen sizes anywhere.
The rung is not a free-for-all: each display size has exactly one home, so a new headline is a
question ("which of the four goes away?"), not a new value. `tests/design-scale.test.ts` fails the
build if a size outside this ladder appears (and if a radius, a duration or an easing does).

### Principles

- **Negative tracking only above 20px.** Below that it is a bug, not a style.
- **Weight ceiling 650** for headings, 600 for chrome, 700 only for `<strong>` and tiny badges.
- **No tabular figures setting** — mono already provides the alignment where it matters.
- **Line length is a rule, not a preference:** 60–75 characters in the page body at every width
  [INFERRED — see M1]. Today the body runs ~142 characters at 1440px, which is a defect, not a look.

---

## 4. Components

**Frame rows** are 32px tall (28px icon buttons inside, 44px on touch), because the frame is scanned
vertically in bulk and density *is* its affordance. **The page has no rows at all** — it has
paragraphs separated by 0.55em, headings separated by 1.4em [OBSERVED].

**A row shows three things at most:** identity, one fact, one action revealed on hover/focus. The
count is a fact → mono, muted, right-aligned. Today the count column can be pushed off-canvas by a
long name (see §5) — that is the row failing at its only job.

**Menus and dialogs** are chrome surfaces (`--color-bg`), separated by hairlines and one luminance
step, never by shadow alone (§6). They own focus: a 2px accent ring, offset 1px, no glow.

**Buttons** are ink and hairline. One primary action per dialog, rendered as text-weight and a
hairline, not as an accent fill. Ghost buttons for everything secondary. A row of equally weighted
buttons is a bug.

**Icons** are Lucide at its default stroke, one step per job, and the container sets the ceiling:
`12` marks or dismisses something inside a dense line — a tree mark, a chevron, the quota band's
leading mark, the X drawn inside a tab (`TabStrip`'s `.tab-close`), or the X that clears a filter or
removes a property, even in a 28px `icon-btn--sm` (`PaneBar`'s tag-filter clear, `Menu`'s search
clear, `NotePanels`' property remove); `14` is a standalone control — a menu item, a labelled
button, a standalone 28px `icon-btn--sm`, the X that closes a pane, a band, a notice or a mobile
sheet and each tab listed in that sheet (`TabStrip`'s close-pane button, `FirstVisitBand`, the
sidebar notice, `MobileBar`), and the button that revokes a person's access (`ShareDialog`,
`TeamPanel`); `16` is a tool — a 32px icon button (or a 30px header one), the editor toolbar, a
dialog row's leading tile and its trailing chevron; `18` is a 44px phone-chrome navigation control —
the phone bar's floating buttons and the mobile settings back button (`.settings-back`). Any other
touch target keeps its tier when it grows to 44px. Nine sizes had drifted in before this ladder
existed; `tests/design-scale.test.ts` now rejects a tenth.
**One concept, one glyph**: a canvas is `Workflow` (cards joined by an edge) wherever it appears,
whether in the tree, the sidebar head or the rail, and a canvas group is `Group`. `Frame` reads as
`#` at 10px and collides with tags (`Hash`), so it is not used.

**Empty states teach the surface**: what it is for and the first action, in the `ui` step. "Loading…"
is a state, never an empty state.

---

## 5. Layout

**Measure first.** The page column is capped so body text stays 60–75 characters at 1440, 1280 and
1024. The cap is `--measure: 36rem` on the text column — **not** `ch` (a `ch` is the width of `0`, ~9.6px
in Inter, which overshoots by a fifth), and **not** `em` (an `em` measure resolves against the element's
own font size, so the 29.6px note title gets a 1065px cap while the 16px body gets 576px). Gutters
(40px [OBSERVED]) stay, because they belong to the sheet, not to the text.

**Density has two zones and they never mix:** frame rows 32px, page paragraphs at 1.65 line-height.

**Radius**: three values — `4` controls, `7` panels/cards/menus, `999` pills. The sheet currently
uses ten distinct radii (2,3,4,5,6,7,8,9,10,999) including two declared tokens that lose to ad-hoc
values [OBSERVED]; every one of those is an unratified decision. `--radius-panel` becomes 7.

**Spacing**: one 2px-grid ladder for padding, margin and gap — **2, 4, 6, 8, 12, 16, 24, 32, 40** —
plus `1px`, which is the hairline step (an optical nudge against a 1px border, never a layout
distance). 6 is on the ladder because the frame row is built from it: a 20px line plus 6 + 6 is the
32px row. 32 and 40 are the page's gutters. `10px` was the drift this replaced (39 uses doing the job
of 8 or 12); it moved to 12. `tests/design-scale.test.ts` fails on any other value, so a new
distance is a question ("which step is this?"), not a number.

**Whitespace philosophy.** The page earns generosity; the frame earns density. Extra space in the
frame is a failure (it means a row is pretending to be a section); extra space on the page is the
point.

**The tension, stated:** *dense frame, generous page, and the boundary between them is a hairline, not
a gradient.*

**The margin is where the document speaks about itself.** The text column is capped at the measure,
which leaves a band to its right on any wide pane. That band is not empty space: it carries the note's
own record — `v12`, the last edit date — set in mono at the `micro` step, aligned to the title, with a
22px hairline under it. It is the one place the face reserved for facts touches the page, so it stays a
record: no buttons, no badges, no colour, nothing that wants to be clicked. When the pane is narrower
than measure + margin, the margin goes and the text keeps the room — a container query, not a viewport
one, because a split pane has to lose it the way a phone does.

---

## 6. Depth and elevation

**Depth is luminance, not shadow.** On dark canvases shadows are invisible — the sheet has 15
`box-shadow` declarations and only a handful do structural work [OBSERVED]. The mechanism that
actually reads is: (1) one luminance step between surfaces, (2) a 1px hairline, `inset` where the
line must not add a pixel of height (the pane head uses exactly this, so a selected tab can paint
over the line and flow into the page) [OBSERVED].

Mandatory corollary: **every surface that paints text must paint its own background from the same
step as its container.** The current sheet violates this — `h1…h6` are painted with `--color-bg`
while the page paints `--color-page`, so every heading renders as a full-width band one step lighter
than the paper [OBSERVED, see M2]. That is the exact class of failure this section exists to prevent.

Elevation levels: page → chrome (`bg`) → recessed (`bg-2`) → raised (`bg-3`, interaction only).
Never four at once; a menu over a dialog over a row is already the ceiling.

---

## 7. Do / Don't

| Do | Don't (the failure mode of the Do) |
|----|------------------------------------|
| Set machine facts in mono | Set a navigation label in mono to look technical |
| Cap the page at 60–75 characters | Let the text column grow with the window |
| Paint headings as text | Give a heading a full-bleed background band |
| Spend the accent on presence | Spend it on primary buttons, or on two things per screen |
| Separate surfaces with one luminance step + hairline | Reach for a shadow that is invisible in dark designs |
| Keep frame rows at 32px | Give the frame breathing room it hasn't earned |
| Use one primary action per dialog | Render three equal buttons and call it a choice |
| Put state next to the thing it describes | Put a global status bar at the bottom of the screen |
| Write empty states that teach | Ship "Loading…" as a destination |
| Let a row's actions appear on hover, and stay when the row holds focus | Paint one ⋯ per row, always, so the panel reads as a field of buttons |
| Put the version and the date in the note's margin | Put a sync or usage badge on the page |
| Let a long name truncate with a tooltip | Let it push the count column off-canvas |
| Start every name at one depth on one column; hang a type glyph in the chevron's slot | Give folders a second icon, or let a glyph push a note's title right |
| Add a size by deleting a size | Add a 10th radius because this one control "needs" 9px |

---

## 8. Responsive behaviour

The breakpoints change **what the surface is**, not how wide it is:

- **≥ 1024**: sidebar inline (resizable, 200–320), split panes, page measure capped.
- **768–1023**: sidebar inline but narrower, single pane, page measure capped at the low end.
- **< 768**: the sidebar becomes a drawer (hidden from the tab order, not merely off-canvas); the
  pane head carries an "Open notes" control; every target ≥ 44px; the page keeps its measure by
  dropping the 40px gutter to 16px rather than by running to the edge.

Touch is a different input, not a smaller window: hover-revealed row actions must have a visible
equivalent, and nothing may depend on a 6px resize strip.

---

## 9. Anti-patterns specific to this system

These are the shapes a well-meaning change takes here, and why each one is wrong:

1. **"Let's give the headings some presence"** → a tint band. The page is already the presence.
2. **"The frame feels small"** → raising chrome type to 14px. The frame is *supposed* to be small;
   the page is supposed to be big. Fix the ratio by fixing the page.
3. **"Make it feel more premium"** → shadow, blur, or gradient on the chrome. Depth here is
   luminance (§6); a shadow is invisible in six of twelve designs.
4. **"Brand the primary button with the accent"** → the accent is the collaborator colour. Two
   meanings on one channel means neither reads.
5. **"Add a display face for the editor"** → breaks offline (one 48 kB face, latin subset), and the
   character has to come from measure and rhythm (§3).
6. **"Put the usage meter in a footer bar"** → a global status bar contradicts §7's "state next to
   the thing it describes". The meter lives in **Settings ▸ Usage**, never on the page (D4, decided).
   Not for lack of room — the margin has it — but because usage is accounted **per account**, and a
   number beside a note reads as a property of the note. Until write operations are aggregated per
   document, the honest place for the number is the panel that names its scope.
7. **"Tokenise it as we go"** → adding a token per exception grows the system without constraining
   it. New tokens require a stated relationship (§2), or they are drift with a name.

When the output looks generic, the doc is missing a decision — fix the doc first, then the code.

---

## 6b. Motion

**Two durations per job, one easing for all of them:** `--motion-fast` 120ms for a state that is
hovered or pressed, `--motion-base` 160ms for a surface that opens or changes, `--motion-slow` 220ms
reserved for a move across the screen. The easing is `cubic-bezier(0.22, 1, 0.36, 1)` — decelerating,
no overshoot; a UI that bounces reads as a toy next to a document.

A third duration per job is how a page starts feeling like several pages. Before this rule the sheet
held five (`120ms`, `160ms`, `180ms`, `0.12s`, `0.16s`), which is three values written five ways.

**Reduced motion is a swap, not an omission.** The global `prefers-reduced-motion` rule collapses every
transition and animation to 0.01ms, so a new animation cannot ship without a reduced-motion path: it
is already off. What the reader still gets is the *result* of the change, just not the travel.

**Layout does not move, with one exception.** Widths, heights, margins and padding are not animated —
the frame would re-run layout every frame. The exception is the sidebar collapse: the shell's flex
line has to give the width back, so it moves a margin (and `visibility`) rather than a transform.
Progress bars animate `width` for the same practical reason (a bar has no transform origin that
reads as a fill). Everything else is transform and opacity.

---

## 10. The public pages

Everything above governs the editor. `/info/`, `/pricing/`, `/downloads/` and the legal pages have a
different job, inviting someone in, and their own sheet: `public/site/site.css`.

**Fire over frost.** The frost is `nordico`, the design a first visit paints, so opening the editor
from here reads as stepping inside the same place. The flame field is for the opening and the footer
only; the legal pages keep it to the footer, because someone reading terms came to read.

- **Titles are FireMD Display**, Mona Sans cut to its wide width (its licence reserves the name, so the
  cut has its own). Recursive Casual was too playful and Schibsted Grotesk too plain. This does not
  reopen §9.5: the face never loads in the editor and the service worker does not precache it.
- **One idea, one room.** Each main idea takes the full width and its own ground (page, sheet, recess or
  ink), and no two neighbours share one. A title is one of three sizes, by how much it matters. On a
  single grey ground with equal titles the pages read as cheap, whatever the typeface.
- **Mono means "an agent reads or prints this"** (Recursive Mono), the same semantic as §3.
- **Show the product, not a card about it.** Each claim sits next to a working or literal piece of the
  app: the etag refusal, the access list, the price estimate. A grid of icon, title and text is the
  shape these pages had, and the reason they looked like every other product's.
- **Scripts are files in `public/site/`.** The CSP drops inline ones without an error, which is how the
  downloads page shipped empty. `tests/public-site.test.ts` fails on an inline script.
- **A figure moves the way the thing it shows moves.** People type, a terminal prints, files arrive, the
  mark is drawn and burns. Each plays once, when it is reached. Text never fades in on scroll: that is
  decoration, and it makes the reader wait. Reduced motion gets every figure in its final state.
