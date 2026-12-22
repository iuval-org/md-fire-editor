import type { Account, CollabMode } from '../proxy'

/**
 * Waits before asking `/v1/account` again after a failure. Once they run out,
 * the next attempt comes from the person returning to the tab (`resume`).
 */
export const MODE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const

/** The mode the server decided, or the same rule for a proxy that predates `mode`. */
export function modeOfAccount(account: Account): CollabMode {
  return (
    account.mode ??
    (account.admin || account.subscribed || account.balanceUsd > 0 ? 'live' : 'free')
  )
}

export interface ModeSync {
  /** Asks for the mode now, replacing any attempt still in progress. */
  sync(): Promise<void>
  /** Asks again only if the last `sync` never got an answer. */
  resume(): void
  /** Forgets everything pending: a late answer is not applied. */
  stop(): void
}

/**
 * Keeps asking for the collaboration mode until the server answers.
 *
 * Free is the safe default while there is no answer (Decision D1), but one
 * failed request must not leave a paid or admin session without presence and
 * fast flush until the page is reloaded.
 */
export function createModeSync(
  fetchAccount: () => Promise<Account>,
  apply: (mode: CollabMode) => void
): ModeSync {
  // Each `sync`/`stop` starts a new run; answers from an older one are stale
  // (another user signed in, a top-up asked again).
  let run = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let state: 'idle' | 'asking' | 'unanswered' = 'idle'

  const clear = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }

  const attempt = async (id: number, failures: number): Promise<void> => {
    state = 'asking'
    let account: Account
    try {
      account = await fetchAccount()
    } catch {
      if (id !== run) return
      state = 'unanswered'
      const delay = MODE_RETRY_DELAYS_MS[failures]
      if (delay === undefined) return
      timer = setTimeout(() => {
        timer = null
        void attempt(id, failures + 1)
      }, delay)
      return
    }
    if (id !== run) return
    state = 'idle'
    apply(modeOfAccount(account))
  }

  const sync = () => {
    clear()
    return attempt(++run, 0)
  }

  return {
    sync,
    resume: () => {
      if (state === 'unanswered') void sync()
    },
    stop: () => {
      clear()
      run++
      state = 'idle'
    },
  }
}
