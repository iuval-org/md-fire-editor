# i18n migration

Status: **done**, in six languages: English, Spanish, German, French, Italian and
Brazilian Portuguese. The runtime and the catalogues cover the whole app: sign-in,
sidebar, rail, tabs, pane bar, crash screen, the menus and every dialog (usage, move,
share, agents, sort, rename tag, theme, language, guest draft), the editor chrome, the
desktop link page and the canvas. No user-facing string is left inline in Spanish —
and none in English inside `src/i18n/es.ts`, `src/i18n/de.ts`, `src/i18n/fr.ts`,
`src/i18n/it.ts` or `src/i18n/pt.ts`.

What stays in Spanish on purpose: code comments and developer-only invariant messages
(they never reach the UI).

## How it works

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
  A translation that drops a parameter or blanks a label fails there.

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

`es`, `fr`, `it` and `pt` are the worked examples. In short:

1. Copy `src/i18n/en.ts` to `xx.ts`, translate the values, keep every key.
2. Type it as `Messages` — a missing or extra key fails `tsc`.
3. In `src/i18n/index.ts`: add the loader to `LOADERS` (with `await import()`), and
   the tag to `LOCALE_TAGS` and the endonym to `LOCALE_NAMES`.
4. `setLocale('xx')`. It loads lazily, switches `Intl` formatting through
   `localeTag()`, and re-renders every component that used `useT()`.

## Rules for the remaining files

- Never build a sentence by concatenation; add a key with placeholders instead.
- Counts go through `plural()`, not `+ 's'`.
- Keep markup out of the catalogue: `{t('auth.subtitleBefore')}<code>.md</code>`.
- `aria-label` and `title` are user-visible: they take `t()` too.
- Comments stay in Spanish; only string literals and JSX text are user-facing.

## Where the strings live

- `src/i18n/en.ts` is the source catalogue; `es.ts`, `fr.ts`, `it.ts` and `pt.ts` are
  its Spanish, French, Italian and Portuguese pairs. Menus, dialogs and the shell read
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

## Guard on the boot chunk

`tests/bundle-budget.test.ts` allows one nested hop in the static boot graph, and
`src/i18n/` is the only exemption (runtime + `en` catalogue, max 2 modules), so the
catalogue can never grow into a dependency tree behind the login screen. Every other
language is reached through a dynamic `import()`, so it never enters that graph: adding
one grows its own chunk (Spanish is ~11.6 kB gzip) and the boot chunk by the few
hundred bytes of runtime, not by another catalogue.
