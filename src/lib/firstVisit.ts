/**
 * First visit state for the visitor's orientation band.
 *
 * The band is a one-line answer to "what is this?", shown at the top of the
 * pane until the visitor dismisses it. Dismissal is remembered per browser
 * (localStorage), so a returning visitor is never told again what the product
 * is. It is the visitor's affordance only: a signed-in account is not a first
 * visit, even on a brand-new machine, and its workspace already has the tour
 * note since the migration carried it over.
 */
export const FIRST_VISIT_KEY = 'firemd-first-visit-dismissed'

/** True when the visitor has not dismissed the band in this browser. */
export function firstVisitDismissed(): boolean {
  try {
    return localStorage.getItem(FIRST_VISIT_KEY) === '1'
  } catch {
    // A browser that refuses storage still deserves the explanation: show it
    // once per load rather than never.
    return false
  }
}

export function dismissFirstVisit(): void {
  try {
    localStorage.setItem(FIRST_VISIT_KEY, '1')
  } catch {
    // Nothing to remember; the band stays hidden for this session anyway.
  }
}

/** A visitor who has not dismissed the band yet. */
export function shouldShowFirstVisit(input: { guest: boolean; dismissed: boolean }): boolean {
  return input.guest && !input.dismissed
}
