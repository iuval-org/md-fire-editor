# i18n migration

Status: **done** across the frozen surface list below, with English (`en`) as the
enforced default on every user-visible runtime. The web app ships in six languages
(`en` + lazy `es`, `de`, `fr`, `it`, `pt`) and the catalogues cover the whole app:
sign-in, sidebar, rail, tabs, pane bar, crash screen, the menus and every dialog
(usage, move, share, agents, sort, rename tag, theme, language, guest draft), the
editor chrome, the desktop link page and the canvas. No user-facing string is left
inline in Spanish — and none in English inside `src/i18n/es.ts`, `src/i18n/de.ts`,
`src/i18n/fr.ts`, `src/i18n/it.ts` or `src/i18n/pt.ts`. CLI, MCP, Desktop, landing and
public pages ship with English as the source of truth and their own catalogue/loader
ready for per-language tickets (#25 and follow-ups).

## Frozen surface list

Every surface that renders copy a person reads is in scope:

| Surface | Files | Mechanism | Default |
|---|---|---|---|
| Web app | `src/` (`src/i18n/index.ts`, `src/i18n/en.ts`, lazy `src/i18n/es.ts`) | Typed TS runtime (`t()`, `useT()`, `plural()`), lazy `import()` per non-default locale | `en` (only `en` in boot chunk) |
| CLI | `agent/cli.mjs`, `agent/agents.mjs`, `agent/core.mjs`, `agent/auth.mjs`, `agent/proxy.mjs`, `agent/vault.mjs`, `agent/rate-limit.mjs` | Zero-dependency `agent/i18n.mjs` catalogue shipped in `CLI_FILES` | `en` (`FIREMD_LANG` override) |
| MCP server | `agent/mcp.mjs` | Shared `agent/i18n.mjs` catalogue; tool descriptions stay one line | `en` (headless contract; `FIREMD_LANG` override) |
| Desktop (Rust) | every `desktop/src/*.rs` (`lib`, `auth`, `backend`, `commands`, `engine`, `error`, `firestore`, `link`, `proxy`, `sync`, …) | `desktop/src/i18n.rs` + `include_str!("../locales/en.json")` (zero extra crates) | `en` (`FIREMD_LANG` override) |
| Desktop WebView UI | `desktop/ui/index.html`, `desktop/ui/app.js` | `ui.*` keys of `desktop/locales/en.json`, delivered by the `get_strings` Tauri command and applied through `data-i18n` | `en` (`FIREMD_LANG` override) |
| Landing page | `landing/index.html` (published at `/info/`) | Static prerendered HTML with `lang="en"`, canonical, `hreflang` alternates | `en` |
| Public pages | `public/{privacy,terms,refund,pricing,downloads}/index.html` | Static prerendered HTML with `lang="en"`, canonical, `hreflang` alternates, and `public/sitemap.xml` `xhtml:link` alternates | `en` |
| Public text files | `public/llms.txt`, `public/agent.md` | Plain text / markdown in English; no `lang` or `hreflang` of their own (the format has none) | `en` |
| Third-party agent prompt | `src/lib/agentPrompt.ts` | English source sent to external agents | `en` |

### Explicitly out of scope (developer-only text)

These classes stay outside catalogues and may remain in Spanish by rule:

- Code comments (`//`, `/* */`, `///`, `//!`, `<!-- -->`).
- Console / debug log lines (`console.*`, `eprintln!`, `println!` diagnostics).
- Developer invariant / panic / assertion messages (`expect(...)`, `panic!(...)`,
  `import.meta.env.DEV` throws).
- Developer documentation (`docs/*.md`, `README.md`, `DESIGN.md`, `desktop/README.md`).
- Build and deploy scripts (`scripts/*.mjs`).
- Test files and fixtures (`tests/*`).

Names written to disk are data, not copy: the `.conflicto-` suffix and the `sin-titulo`
fallback stay as they are, because renaming them would orphan files already in people's
vaults. Changing them is a compatibility decision, not a translation.

## How it works

### Web app (`src/`)

`src/i18n/index.ts` is the runtime, `src/i18n/en.ts` is the source catalogue, and
`es.ts`, `de.ts`, `fr.ts`, `it.ts` and `pt.ts` are the translations. No dependency.

```ts
import { t } from './i18n/index.ts'       // non-React code
const t = useT()                          // components: subscribes to locale changes

t('sidebar.newNote')                      // 'New note'
t('tabs.close', { title: 'Recipes' })     // 'Close Recipes'
plural(n, { one: '{count} note', other: '{count} notes' })
```

- Keys are a dot path into the catalogue and **typed**: an unknown key is a compile
  error, so a typo can never reach a user as `[missing]`.
- Placeholders are `{name}` and come from the params object. A missing param leaves
  the placeholder visible instead of printing `undefined`.
- A numeric param is written the way the language writes it (`1,234`, `1.234`), so
  callers pass the number. An identifier that is a number (a version) goes in as a string.
- In development a missing key throws (`i18n: missing key "…"`).
- `tests/i18n.test.ts` asserts every catalogue has the same keys and the same
  `{placeholders}`, that no value is blank, and that neither is a copy of the other.

### CLI and MCP (`agent/`)

`agent/i18n.mjs` holds a flat dot-key dictionary (`CATALOGUES.en`) and zero-dependency
`resolveLocale()` / `t()` / `localeTag()` helpers. Because the CLI ships standalone
without `src/` (see `scripts/cli-bundle.mjs`), `i18n.mjs` is listed in `CLI_FILES` and
downloaded alongside `cli.mjs` and `mcp.mjs`.

- Locale selection reads `FIREMD_LANG`. An unset, empty, or unknown value always
  resolves to `'en'` — never to a `[missing]` string or the developer's local OS
  language.
- **MCP protocol rule:** tool descriptions are part of the contract read by the model
  *and* shown to the user. A headless MCP server therefore reports in `en` by default
  unless the operator explicitly sets `FIREMD_LANG` to another supported locale.

### Desktop (`desktop/`)

`desktop/src/i18n.rs` embeds `desktop/locales/en.json` via `include_str!` and parses
it once with `serde_json` (already a dependency of `firemd-desktop`, so no new crate
was added).

- `i18n::t(key)` and `i18n::tf(key, &[("name", value)])` look up keys in the active
  locale, falling back to `en`.
- `FIREMD_LANG` selects a supported locale; unset or unknown values always resolve to
  `"en"`.
- A Rust unit test in `desktop/src/i18n.rs` enforces key parity, placeholder parity,
  and non-empty values across every catalogue registered in `CATALOGUES` (the Rust
  equivalent of typing a web catalogue as `Messages`).

**The window (`desktop/ui/`)** has no catalogue of its own. On load, `app.js` calls the
`get_strings` command, which answers `{ locale, strings }`: the active locale and every
`ui.*` key, already resolved with the `en` fallback. One file per language serves the
tray, the Rust errors and the window.

- Static text: `<h2 data-i18n="ui.vault.title"></h2>`. The HTML carries no copy.
- Markup inside a sentence: the string says `under {menu} on that folder` and a child with
  `data-i18n-slot="menu"` takes that place, so each language orders the sentence freely
  and no HTML enters the catalogue.
- Text from code: `t("ui.sync.last", { time })`, and `tCount("ui.wall.pending", n)` for
  counts (`.one` / `.other`, by `Intl.PluralRules`). Dates use the same `locale`.
- `<body>` stays hidden until the strings are applied, so the window never paints empty
  buttons.

### Landing, public pages, and legal authority rule

Static pages (`landing/index.html` and `public/{privacy,terms,refund,pricing,downloads}/index.html`)
are prerendered HTML, so localization is build-time templating per locale rather than
a runtime loader. Every page declares:

- `<html lang="en">` (and matching `<meta>` title/description)
- `<link rel="canonical" href="..." />`
- `<link rel="alternate" hreflang="en" href="..." />` and `hreflang="x-default"`
- Matching `<xhtml:link rel="alternate" hreflang="en" .../>` and `hreflang="x-default"`
  entries in `public/sitemap.xml`

**Legal-page authority rule:** For `privacy`, `terms`, and `refund`, **English is the
authoritative, legally binding version**. Any translation added later is a courtesy
copy only; in case of conflict, the English text governs. This clause is stated
directly in `<section id="language">` on all three legal pages.

## Languages

English is the default and the only catalogue in the boot chunk. Spanish, German,
French, Italian and Portuguese each ship as a lazy chunk (`import()` inside `LOADERS`),
so the boot chunk carries the runtime and English only.

The choice lives in `localStorage['firemd-locale']` and is applied by `startLocale()`
before the tree mounts, so a returning visitor never sees a flash of the other
language. With nothing stored, it comes from `navigator.languages`: the first tag with
a translation wins (Spanish, German, French, Italian or Portuguese), anything else gets
English. `setLocale()` also rewrites the `lang` of `<html>`, which is what a screen
reader reads out loud.

The selector is **Settings → Language**: one card per language, each named in its own
language (`LOCALE_NAMES`, deliberately outside the catalogue — a selector whose labels
come from the catalogue translates itself). Switching re-renders every component that
used `useT()`, so no reload and no stale copy.

## German (`de`, de-DE)

`src/i18n/de.ts` ships as its own lazy chunk, like Spanish. Its header holds the
glossary, the typography rules and who reviewed it; read it before editing a value.

**It ships web-only.** Decided per surface in #30:

| Surface | German | Why |
|---|---|---|
| Web app | yes | the whole catalogue |
| CLI and MCP (`agent/`) | no | output and tool descriptions are a contract read by agents |
| Desktop (`desktop/`) | no | German copy quotes its buttons in English ("Sign in with my account") |
| Landing, pricing, downloads | no | static pages: a translation means new URLs and `hreflang`, not a catalogue |
| Privacy, terms, refund | no | legal text: the English version is the one that binds |

**Plurals.** German has only `one` and `other`, and zero is `other` ("0 Notizen"), so two
forms would be enough. `plural()` also takes the optional `many` of French and Spanish;
German never selects that category, so `src/i18n/de.ts` repeats the `other` wording for
the `*Many` keys. A sentence that shows a count *outside* `plural()` is worded so nothing
agrees with it ("Importierte Notizen: 1").

**Numbers.** `formatBytes()` and `formatUsd()` follow `localeTag()`: "2,0 KB", "5,00 $".
The byte units live in the catalogue (`units.*`).

`tests/i18n-de.test.ts` covers the plural forms, `Intl` output, typography, values left
in English and the length of fixed-size labels.

## French (`fr`, fr-FR)

`src/i18n/fr.ts` ships as its own lazy chunk, like Spanish. Its header holds the
glossary, the typography rules and who reviewed it; read it before editing a value.

**It ships web-only.** Decided per surface in #29:

| Surface | French | Why |
|---|---|---|
| Web app | yes | the whole catalogue |
| CLI and MCP (`agent/`) | no, English | output and tool descriptions are a contract read by agents |
| Desktop (`desktop/`) | no, English | French copy quotes its buttons in English ("Sign in with my account") |
| Landing, pricing, downloads | no, English | static pages: a translation means new URLs and `hreflang`, not a catalogue |
| Privacy, terms, refund | no, English | legal text: the English version is the one that binds |

**Plurals.** `plural()` takes an optional `many`, the third CLDR category of French,
Italian and Spanish: `Intl` selects it for exact millions ("1 000 000 de notes"). Zero is singular
in French ("0 note"). `{count}` is formatted by `plural()` itself, so callers pass the
raw template: `one: t('note.tagOne')`. A sentence that shows a count *outside*
`plural()` is worded so nothing agrees with it ("Notes importées : 1").

**Numbers.** `formatBytes()` and `formatUsd()` follow `localeTag()`: "2,0 Ko",
"5,00 $US". The byte units live in the catalogue (`units.*`).

`tests/i18n-fr.test.ts` covers the three plural forms, `Intl` output, non-breaking
spaces, values left in English and the length of fixed-size labels.

## Italian (`it`, it-IT)

`src/i18n/it.ts` ships as its own lazy chunk. Its header holds the glossary, the
typography rules and who reviewed it; read it before editing a value.

**It ships web-only.** Decided per surface in #32:

| Surface | Italian | Why |
|---|---|---|
| Web app | yes | the whole catalogue |
| CLI and MCP (`agent/`) | no, English | output and tool descriptions are a contract read by agents |
| Desktop (`desktop/`) | no, English | Italian copy quotes its buttons in English ("Sign in with my account") |
| Landing, pricing, downloads | no, English | static pages: a translation means new URLs and `hreflang`, not a catalogue |
| Privacy, terms, refund | no, English | legal text: the English version is the one that binds |

**Plurals.** Three categories, like French, but zero is plural ("0 note") and only 1 is
singular. Exact millions take `many` ("1.000.000 di note").

**Dates.** An article elides before 8 and 11 ("l’8 dicembre"), so no value puts "il", "al"
or "del" right before `{date}`: it says "in data {date}" or uses a colon.

**Numbers.** `Intl` groups Italian thousands from five digits ("6000", "12.345") and writes
dollars as "5,00 USD"; the prose follows both.

`tests/i18n-it.test.ts` covers the plural forms, `Intl` output, typography, elision
before dates, values left in English and the length of fixed-size labels.

## Brazilian Portuguese (`pt`, pt-BR)

`src/i18n/pt.ts` ships as its own lazy chunk, like Spanish. Its header holds the
glossary, the typography rules and who reviewed it; read it before editing a value.
There is one Portuguese catalogue, so a `pt-PT` browser starts in it too.

**It ships web-only.** Decided per surface in #31:

| Surface | Portuguese | Why |
|---|---|---|
| Web app | yes | the whole catalogue |
| CLI and MCP (`agent/`) | no, English | output and tool descriptions are a contract read by agents |
| Desktop (`desktop/`) | no, English | Portuguese copy quotes its buttons in English ("Sign in with my account") |
| Landing, pricing, downloads | no, English | static pages: a translation means new URLs and `hreflang`, not a catalogue |
| Privacy, terms, refund | no, English | legal text: the English version is the one that binds |

**Plurals.** Zero is singular ("0 nota") and an exact million takes the `many` form
("1.000.000 de notas"). `{count}` is formatted by `plural()` itself, so callers pass the
raw template: `one: t('note.tagOne')`. A count shown *outside* `plural()` is worded so
nothing agrees with it ("Notas importadas: 1").

**Numbers.** Numeric params of `t()`, `formatBytes()` and `formatUsd()` follow
`localeTag()`: "6.000", "2,0 KB", "US$ 5,00". An identifier that is a number (a note
version) goes into `t()` as a string.

`tests/i18n-pt.test.ts` covers the plural forms, `Intl` output, the glossary, European
Portuguese forms, values left in English and the length of fixed-size labels.

## Adding a language

`es`, `de`, `fr`, `it` and `pt` are the worked examples. In short:

1. **Web:** Copy `src/i18n/en.ts` to `xx.ts`, translate values, type as `Messages`,
   and add lazy loader + `LOCALE_TAGS` + `LOCALE_NAMES` in `src/i18n/index.ts`.
2. **CLI / MCP:** Add `xx` to `CATALOGUES` and `LOCALE_TAGS` in `agent/i18n.mjs`.
3. **Desktop:** Copy `desktop/locales/en.json` to `desktop/locales/xx.json`, register it
   in `CATALOGUES` in `desktop/src/i18n.rs`, and run `cargo test`.
4. **Landing / public pages:** Generate localized static HTML under `/xx/...`, update
   `hreflang` alternates across the HTML pages, and add the matching `<xhtml:link>`
   alternates in `public/sitemap.xml`.

## Rules for UI copy

- Never build a sentence by concatenation; add a key with placeholders instead.
- Counts go through `plural()`, not `+ 's'`.
- Keep markup out of the catalogue: `{t('auth.subtitleBefore')}<code>.md</code>`.
- `aria-label` and `title` are user-visible: they take `t()` too.
- Comments stay in Spanish; only string literals and JSX text are user-facing.

## Where the strings live

- `src/i18n/en.ts` is the source catalogue; `es.ts`, `de.ts`, `fr.ts`, `it.ts` and
  `pt.ts` are its Spanish, German, French, Italian and Portuguese pairs. Menus, dialogs and the shell read
  from them through `t()`/`useT()`; `aria-label`, `title` and `placeholder` go through
  them too.
- `src/DesktopLink.tsx` (the desktop handshake page) is fully migrated and lazy-loads
  its own copy, so it never drags Firebase into the boot chunk.
- Canvas colours, connection labels and property fields all use catalogue keys.

## Menu copy

Menus are read while the pointer is already moving, so they carry no prose:

- One word per item wherever the icon and the menu title make it unambiguous
  (`Share`, `Rename`, `Order`, `Delete`). Two words only when the pair is needed
  (`New note`, `New folder`, `Move up`, `Sign out`).
- No second line under an item and no subtitle under the menu title: a menu that
  needs a sentence is a menu with a bad label.
- No section headers. Groups are separated by a divider (`separatorBefore`), which
  costs 9px instead of a heading row.
- A disabled item may carry a hover `title` for the reason; nothing else is hidden
  in a tooltip.
- The one exception is the canvas: it is a spatial surface, so its menu keeps the
  object name as its title (`Card`, `Connection`, `Canvas`).

## Guards

- **Boot chunk (`tests/bundle-budget.test.ts`):** allows one nested hop in the static
  boot graph, and `src/i18n/` is the only exemption (runtime + `en` catalogue, max 2
  modules). Every other language is reached through a dynamic `import()`.
- **Full-app audit (`tests/i18n-audit.test.ts`):** checks every surface in the frozen
  list for English default resolution, zero empty catalogue values, SEO `hreflang`/`lang`/
  `canonical` metadata, `sitemap.xml` alternates, and the legal-page language clause.
- **Spanish scan (`tests/i18n-scan.ts`, run by the audit):** reads every string literal of
  every file on a frozen surface, listed by directory so new files join on their own, and
  flags Spanish diacritics, Spanish function words, any word that `es.ts` uses and the
  English catalogues do not, and `lang` attributes that are not English. Exceptions are
  named per file, with the reason, in `ALLOWED`.
- **Catalogue keys:** every `t('…')` in `agent/`, `i18n::t("…")` in `desktop/src/` and
  `data-i18n` / `t("…")` in `desktop/ui/` exists, and no key is unused. The window is also
  booted in jsdom against a marked catalogue, so text that bypasses it fails.
- **Pseudo-localization & length (`tests/i18n-pseudo.test.ts`):** expands every
  catalogue string by +40% (preserving `{placeholders}`) and asserts fixed-size chrome
  width budgets (mobile bar, settings tabs, tray menu items, MCP tool descriptions).
- **Desktop key parity (`desktop/src/i18n.rs` tests):** verifies key set parity,
  placeholder parity, non-empty values, and English fallback via `cargo test`.
