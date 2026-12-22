import { Check } from 'lucide-react'
import {
  LOCALE_NAMES,
  chooseLocale,
  currentLocale,
  useT,
  type Locale,
} from '../i18n/index.ts'

const LOCALES: Locale[] = ['en', 'es', 'de', 'fr', 'it', 'pt']

/** Two letters, so the tile says which language without saying it in one. */
const ISO: Record<Locale, string> = {
  en: 'EN',
  es: 'ES',
  de: 'DE',
  fr: 'FR',
  it: 'IT',
  pt: 'PT',
}

/**
 * The interface language, as a list of choices.
 *
 * Same choice card as the order list (`SortPanel`): one pressed, so
 * the panel needs no new look. Each language is named in its own language and
 * carries its `lang`, because "Español" read with English phonetics is not the
 * word on screen; neither label ever goes through the catalogue, which is the
 * only way a language selector can avoid translating itself.
 */
export function LanguagePanel() {
  const t = useT()
  // `useT()` already re-renders after a switch; the runtime is what tells the
  // list which card is pressed.
  const active = currentLocale()

  return (
    <>
      <div className="sort-list" role="group" aria-label={t('settings.language.label')}>
        {LOCALES.map((locale) => (
          <button
            key={locale}
            type="button"
            className={`sort-card${active === locale ? ' is-current' : ''}`}
            aria-pressed={active === locale}
            lang={locale}
            onClick={() => void chooseLocale(locale)}
          >
            <span className="sort-icon" aria-hidden="true">
              {ISO[locale]}
            </span>
            <span className="sort-text">
              <span className="sort-title">{LOCALE_NAMES[locale]}</span>
            </span>
            {active === locale && <Check size={14} className="sort-check" aria-hidden="true" />}
          </button>
        ))}
      </div>

      <p className="hint">{t('settings.language.hint')}</p>
    </>
  )
}
