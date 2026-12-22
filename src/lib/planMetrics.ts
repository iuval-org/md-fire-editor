import { track, type PlanRenderState } from './analytics'
import { postPlanState, proxyEnabled } from './proxy'

const reported = new Set<string>()

export function resetPlanMetricsForTests(): void {
  reported.clear()
}

/**
 * Reports the plan state the app is showing, once per account and state in a
 * browser session. With the proxy configured it goes to the server aggregate;
 * without it (development) there is no aggregate, so it stays in the account's
 * own analytics collection. Fire-and-forget: it never blocks the UI.
 */
export function reportPlanState(uid: string, state: PlanRenderState): void {
  const key = `${uid}:${state}`
  if (reported.has(key)) return
  reported.add(key)
  if (!proxyEnabled) {
    track('plan_state_rendered', uid, { state, source: 'web' })
    return
  }
  void postPlanState(state).catch(() => undefined)
}
