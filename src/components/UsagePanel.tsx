import { useEffect, useRef, useState } from 'react'
import {
  Activity,
  BookOpen,
  CalendarClock,
  Clock,
  Coins,
  CreditCard,
  Database,
  Download,
  FileText,
  Folder,
  Gauge,
  HardDrive,
  Pencil,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  LOW_BALANCE_USD,
  MAX_TOP_UP_USD,
  MIN_TOP_UP_USD,
  RATE_DELETES_PER_100K,
  RATE_READS_PER_100K,
  RATE_WRITES_PER_100K,
  formatBytes,
  formatUsd,
  type CostBreakdown,
  type Credits,
  type UsageTotals,
} from '../lib/usage'
import {
  FREE_TIER,
  dailyCharge,
  dailyChargeBreakdown,
  dailyCostBreakdown,
  freeTierStatus,
  quotaWarning,
  renewalCountdown,
  renewalCountdownLabel,
  renewalLabel,
} from '../lib/quota'
import { localeTag, t, useT, type MessageKey } from '../i18n/index.ts'
import type { ServerAllowance } from '../lib/allowance'
import { wallMessage, type WallState } from '../lib/quotaCopy'
import type { WeighedNote } from '../lib/quotaWall'
import { CREDIT_PACKS, isLowBalance } from '../lib/credits'
import {
  SUBSCRIPTION_PRICE_USD,
  formatPeriodEnd,
  subscriptionState,
  type Subscription,
  type SubscriptionState,
} from '../lib/subscription'
import type { StorageReport } from '../lib/diagnostics'
import type { PersistenceState } from '../lib/storagePersistence'

const TABS = ['usage', 'balance', 'diagnostics'] as const
type UsageTab = (typeof TABS)[number]

const TAB_LABELS: Record<UsageTab, MessageKey> = {
  usage: 'usage.tabs.usage',
  balance: 'usage.tabs.balance',
  diagnostics: 'usage.tabs.diagnostics',
}

export interface Diagnostics {
  /** V8 heap of this tab, and the ceiling that would crash it. */
  usedHeap: number | null
  heapLimit: number | null
  domNodes: number
  openNoteSessions: number
  /** Bodies still travelling in the workspace list (pre-split notes). */
  pendingBodies: { count: number; characters: number }
  storage: StorageReport | null
}

interface UsagePanelProps {
  usage: UsageTotals | null
  credits: Credits | null
  /** Cuota contada por el proxy: es la que se cobra, no la del cliente. */
  serverAllowance?: ServerAllowance | null
  /** Suscripción individual $5/mes (D15); null hasta que el webhook escriba. */
  subscription?: Subscription | null
  /** Cuenta admin: sin tope y sin fee. */
  isAdmin?: boolean
  notes: number
  folders: number
  /**
   * The heaviest notes, biggest first. §2.3: when the storage wall is crossed the
   * panel names what caused it — and offers the export, never a deletion.
   */
  heaviestNotes?: WeighedNote[]
  /** Writes the vault to a file: the way out of the storage wall. */
  onExportNotes?: () => void
  /** Injected by tests so the reset countdown is not clock-dependent. */
  now?: Date
  diagnostics: Diagnostics
  onRefreshDiagnostics: () => void
  onMigrateBodies: () => void
  onRequestTopUp: (amountUsd: number) => Promise<void>
  /** Checkout del plan; sin él (sin proxy) la tarjeta solo explica el plan. */
  onSubscribe?: () => Promise<void>
  /** Portal del MoR: cancela y cambia la tarjeta. */
  onManageSubscription?: () => Promise<void>
}

/**
 * The one number people open this for is the cost, so it leads; everything else
 * is the receipt behind it. Two groups instead of three nested boxes.
 */
export function UsagePanel({
  usage,
  credits,
  serverAllowance = null,
  subscription = null,
  isAdmin = false,
  notes,
  folders,
  heaviestNotes = [],
  onExportNotes,
  now: frozenNow,
  diagnostics,
  onRefreshDiagnostics,
  onMigrateBodies,
  onRequestTopUp,
  onSubscribe,
  onManageSubscription,
}: UsagePanelProps) {
  const t = useT()
  /**
   * Half a minute is enough for a countdown that reads in hours and minutes,
   * and cheap enough not to re-render the dialog four times a minute. A frozen
   * `now` (a test) replaces the tick entirely.
   */
  const [tick, setTick] = useState(() => new Date())
  useEffect(() => {
    if (frozenNow) return
    const timer = setInterval(() => setTick(new Date()), 30_000)
    return () => clearInterval(timer)
  }, [frozenNow])
  const now = frozenNow ?? tick
  const totals: UsageTotals = usage ?? {
    day: '',
    writes: 0,
    reads: 0,
    deletes: 0,
    bytesWritten: 0,
    bytesRead: 0,
    storageBytes: 0,
    humanOps: 0,
    agentOps: 0,
  }
  // Cuando el proxy ya contó el día, su cuenta es la que se cobra: el contador
  // del cliente queda como referencia y para dispositivos sin proxy. Con E4, el
  // proxy también cuenta `agentOps` server-side en `allowance`.
  const chargedTotals: UsageTotals = serverAllowance
    ? {
        ...totals,
        writes: serverAllowance.writes,
        deletes: serverAllowance.deletes,
        humanOps: serverAllowance.humanOps,
        ...(serverAllowance.agentOps !== undefined
          ? { agentOps: Math.max(totals.agentOps, serverAllowance.agentOps) }
          : {}),
      }
    : totals
  // Se cobra solo lo que pasa la cuota diaria; el uso dentro de la cuota es gratis.
  // El héroe y el detalle usan la misma base para no mostrar dos cifras distintas.
  // Same clock as the rest of the panel: a frozen `now` (a test) decides whether
  // the period is still open, so the fixtures never expire with the calendar.
  const planState = subscriptionState(subscription, now)
  const planActive = planState === 'active' || planState === 'grace' || planState === 'cancelled'
  // Con el plan activo el proxy no cobra ni consume cuota humana (D15), así que
  // el diálogo no puede mostrar un cargo que nadie debitó.
  const charge = dailyChargeBreakdown(chargedTotals, isAdmin, planActive)
  const cost = dailyCostBreakdown(chargedTotals, isAdmin, planActive)
  const todayCharge = dailyCharge(chargedTotals, isAdmin, planActive)
  const quota = freeTierStatus(chargedTotals, isAdmin, planActive)
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  /** Monto libre: los presets son atajos, el input manda. */
  const [customAmount, setCustomAmount] = useState('')
  const amountRef = useRef<HTMLInputElement | null>(null)
  const lowBalance = isLowBalance(credits)
  /** Three tabs, because the receipt does not belong on the same page as the bill. */
  const [tab, setTab] = useState<UsageTab>('usage')
  const tabRefs = useRef(new Map<UsageTab, HTMLButtonElement | null>())
  /**
   * The bars can read as used or as left: same numbers, the side the reader
   * thinks from. Defaults back to `used`, which is what the meter always was.
   */
  const [meterView, setMeterView] = useState<'used' | 'left'>('used')

  // What is included today, what is left of it, and the exact moment it lifts.
  const humanLeft = quota.human.unlimited
    ? 0
    : Math.max(0, quota.human.limit - quota.human.used)
  const agentLeft = quota.agent.unlimited
    ? 0
    : Math.max(0, quota.agent.limit - quota.agent.used)
  const renewal = renewalCountdown(serverAllowance?.renewsAt ?? null, now)
  const renewalAt = renewalLabel(serverAllowance?.renewsAt ?? null, now)
  const countdown = renewalCountdownLabel(renewal)

  /**
   * The §4 wall the account is behind right now, derived from the same numbers
   * the proxy bills from. Storage first (space blocks anyway), then the daily
   * writing quota, then an empty balance — the order the proxy refuses in.
   * A wall only appears when no credit could cover it: with balance, the write
   * passes and the day's charge above shows what it cost (§2.7).
   */
  const balanceUsd = credits ? Math.max(0, Number(credits.balanceUsd) || 0) : 0
  const noCredit = credits !== null && balanceUsd <= 0
  const wall: WallState | null = isAdmin || !credits
    ? null
    : quota.storage.over && noCredit
      ? 'storage-over'
      : !planActive && quota.human.over && noCredit
        ? 'free-exhausted'
        : !planActive && noCredit
          ? 'pay-exhausted'
          : null
  /** Invariant 5: the cut is announced at 80 %, before the wall, never after. */
  const soft = !wall && !quota.human.unlimited && quotaWarning(quota.human) === 'soft'

  /** Arrow keys move between tabs, as the tablist pattern expects. */
  const onTabKeyDown = (event: React.KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    const jump = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : null
    if (!step && jump === null) return
    event.preventDefault()
    const index = TABS.indexOf(tab)
    const next = jump ?? (index + step + TABS.length) % TABS.length
    setTab(TABS[next])
    tabRefs.current.get(TABS[next])?.focus()
  }

  /** Un preset llena el monto; la compra sigue siendo el botón explícito. */
  const choosePack = (amountUsd: number) => {
    setCustomAmount(String(amountUsd))
    amountRef.current?.focus()
    amountRef.current?.select()
  }

  const requestPack = async (amountUsd: number) => {
    try {
      if (!Number.isFinite(amountUsd) || amountUsd < MIN_TOP_UP_USD || amountUsd > MAX_TOP_UP_USD) {
        setFeedback({
          tone: 'error',
          text: t('usage.topUp.range', {
            min: formatUsd(MIN_TOP_UP_USD),
            max: formatUsd(MAX_TOP_UP_USD),
          }),
        })
        return
      }
      await onRequestTopUp(amountUsd)
      setFeedback({
        tone: 'ok',
        text: t('usage.topUp.requested', { amount: formatUsd(amountUsd) }),
      })
    } catch (error) {
      setFeedback({ tone: 'error', text: String((error as Error)?.message ?? error) })
    }
  }

  /** El plan abre el checkout del MoR o su portal; un fallo se dice, no se traga. */
  const runPlanAction = async (action?: () => Promise<void>) => {
    if (!action) return
    try {
      await action()
    } catch (error) {
      setFeedback({ tone: 'error', text: String((error as Error)?.message ?? error) })
    }
  }

  return (
    <div className="usage-panel-root">
      {lowBalance && !isAdmin && wall !== 'pay-exhausted' && (
        <p className="usage-alert" role="status">
          {t('usage.balance.lowWarning', { amount: formatUsd(LOW_BALANCE_USD) })}
        </p>
      )}
      <div className="usage-hero">
        <div className="usage-hero-main">
          <span className="usage-hero-value">{formatUsd(todayCharge)}</span>
          <span className="usage-hero-label">
            {t('usage.todayCharge')}
            {totals.day ? ` · ${totals.day}` : ''}
          </span>
        </div>
        <span className={`usage-badge${isAdmin ? ' is-admin' : planActive ? ' is-plan' : ''}`}>
          {isAdmin
            ? t('usage.badge.admin')
            : planActive
              ? t('usage.badge.subscribed')
              : t('usage.badge.prepaid')}
        </span>
      </div>

      <div
        className="usage-tabs"
        role="tablist"
        aria-label={t('usage.heading')}
        onKeyDown={onTabKeyDown}
      >
        {TABS.map((key) => (
          <button
            key={key}
            ref={(element) => {
              tabRefs.current.set(key, element)
            }}
            id={`usage-tab-${key}`}
            className="usage-tab"
            type="button"
            role="tab"
            aria-selected={tab === key}
            aria-controls={`usage-panel-${key}`}
            tabIndex={tab === key ? 0 : -1}
            onClick={() => setTab(key)}
          >
            {t(TAB_LABELS[key])}
          </button>
        ))}
      </div>

      <div
        className="usage-panel"
        role="tabpanel"
        id="usage-panel-usage"
        aria-labelledby="usage-tab-usage"
        hidden={tab !== 'usage'}
      >
        <section className="usage-section">
          <div className="usage-section-head">
            <Gauge size={14} />
            <p className="usage-section-title">{isAdmin ? t('usage.quota.admin') : t('usage.quota.daily')}</p>
            {!quota.human.unlimited && (
              <div className="usage-toggle" role="group" aria-label={t('usage.meter.direction')}>
                <button
                  type="button"
                  className="usage-toggle-btn"
                  aria-pressed={meterView === 'used'}
                  onClick={() => setMeterView('used')}
                >
                  {t('usage.meter.used')}
                </button>
                <button
                  type="button"
                  className="usage-toggle-btn"
                  aria-pressed={meterView === 'left'}
                  onClick={() => setMeterView('left')}
                >
                  {t('usage.meter.left')}
                </button>
              </div>
            )}
          </div>

          {/* §4 state, in the same words the rejected write uses (`wallMessage`). */}
          {wall && (
            <div className={`usage-wall is-${wall}`} data-state={wall} role="status">
              <p className="usage-wall-text">{wallMessage(wall)}</p>
              {wall === 'free-exhausted' && (
                <p className="usage-wall-note">
                  <span>{countdown}</span>
                  <span className="usage-wall-clock">
                    {t('usage.renewal.at', renewalAt)}
                  </span>
                </p>
              )}
              {/* Invariant 3: the cut names the exact amount, not just "empty". */}
              {wall === 'pay-exhausted' && (
                <p className="usage-wall-note">
                  {t('usage.wall.balance', { amount: formatUsd(balanceUsd) })}
                </p>
              )}
              {wall === 'storage-over' && heaviestNotes.length > 0 && (
                <>
                  <p className="usage-wall-note">{t('usage.wall.heaviest')}</p>
                  <ul className="usage-wall-list">
                    {heaviestNotes.map((note) => (
                      <li key={note.id}>
                        <span className="usage-wall-note-name">
                          {note.title || t('note.untitled')}
                        </span>
                        <span className="usage-wall-note-size">{formatBytes(note.bytes)}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <div className="usage-wall-actions">
                {wall !== 'storage-over' && onSubscribe && (
                  <button className="btn ghost" onClick={() => void runPlanAction(onSubscribe)}>
                    {t('usage.plan.subscribe', { price: formatUsd(SUBSCRIPTION_PRICE_USD) })}
                  </button>
                )}
                {wall !== 'storage-over' && (
                  <button className="btn ghost" onClick={() => setTab('balance')}>
                    {t('quotaBand.topUp')}
                  </button>
                )}
                {wall !== 'free-exhausted' && onExportNotes && (
                  <button className="btn ghost" onClick={onExportNotes}>
                    {t('quotaBand.export')}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* What is left today, and the exact moment the daily wall lifts. */}
          <div className="usage-remaining">
            <div className="usage-remaining-main">
              <span className="usage-remaining-value">
                {quota.human.unlimited
                  ? t('usage.unlimited')
                  : humanLeft.toLocaleString(localeTag())}
              </span>
              <span className="usage-remaining-label">
                {!quota.human.unlimited
                  ? t('usage.remaining.label')
                  : isAdmin
                    ? t('usage.remaining.admin')
                    : t('usage.remaining.noCap')}
              </span>
            </div>
            <div className="usage-remaining-meta">
              {!quota.agent.unlimited && (
                <span className="usage-remaining-agents">
                  {t('usage.remaining.agents', { left: agentLeft.toLocaleString(localeTag()) })}
                </span>
              )}
              <span className="usage-renewal">
                <Clock size={12} aria-hidden="true" />
                <span className="usage-renewal-countdown">{countdown}</span>
                <span className="usage-renewal-at">{t('usage.renewal.at', renewalAt)}</span>
              </span>
            </div>
          </div>

          {/* Invariant 5: the cut is announced at 80 %, in numbers, not only in colour. */}
          {soft && (
            <p className="usage-soft" role="status">
              {t('usage.wall.soft', {
                percent: Math.round(quota.human.percent * 100),
                left: humanLeft.toLocaleString(localeTag()),
                utc: renewalAt.utc,
                local: renewalAt.local,
              })}
            </p>
          )}

          <div className="usage-meters">
            <QuotaMeter
              label={t('usage.storage')}
              scope={t('usage.scope.storage')}
              icon={<Database size={14} />}
              used={formatBytes(quota.storage.used)}
              left={
                quota.storage.unlimited
                  ? t('usage.unlimited')
                  : formatBytes(Math.max(0, quota.storage.limit - quota.storage.used))
              }
              limit={
                quota.storage.unlimited ? t('usage.unlimited') : formatBytes(FREE_TIER.storageBytes)
              }
              percent={quota.storage.percent}
              warning={quotaWarning(quota.storage)}
              view={meterView}
              unlimited={Boolean(quota.storage.unlimited)}
            />
            <QuotaMeter
              label={t('usage.humanOps')}
              scope={t('usage.scope.human')}
              icon={<Pencil size={14} />}
              used={quota.human.used.toLocaleString(localeTag())}
              left={
                quota.human.unlimited
                  ? t('usage.unlimited')
                  : humanLeft.toLocaleString(localeTag())
              }
              limit={
                quota.human.unlimited
                  ? t('usage.unlimited')
                  : FREE_TIER.humanOpsPerDay.toLocaleString(localeTag())
              }
              percent={quota.human.percent}
              warning={quotaWarning(quota.human)}
              view={meterView}
              unlimited={Boolean(quota.human.unlimited)}
            />
            <QuotaMeter
              label={t('usage.agentOps')}
              scope={t('usage.scope.agent')}
              icon={<Activity size={14} />}
              used={quota.agent.used.toLocaleString(localeTag())}
              left={
                quota.agent.unlimited
                  ? t('usage.unlimited')
                  : agentLeft.toLocaleString(localeTag())
              }
              limit={
                quota.agent.unlimited
                  ? t('usage.unlimited')
                  : FREE_TIER.agentOpsPerDay.toLocaleString(localeTag())
              }
              percent={quota.agent.percent}
              warning={quotaWarning(quota.agent)}
              view={meterView}
              unlimited={Boolean(quota.agent.unlimited)}
            />
          </div>
          <p className="hint">
            {isAdmin
              ? t('usage.quotaAdminHint')
              : t('usage.quotaHint', {
                  storage: formatBytes(FREE_TIER.storageBytes),
                  human: FREE_TIER.humanOpsPerDay.toLocaleString(localeTag()),
                  agent: FREE_TIER.agentOpsPerDay.toLocaleString(localeTag()),
                })}
          </p>
          {/* The three rules that decide whether the wall surprises you. */}
          <ul className="usage-rules">
            <li>{t('usage.rules.reads')}</li>
            <li>
              {t('usage.rules.agents', {
                human: FREE_TIER.humanOpsPerDay.toLocaleString(localeTag()),
                agent: FREE_TIER.agentOpsPerDay.toLocaleString(localeTag()),
              })}
            </li>
            <li>{t('usage.rules.realtime')}</li>
          </ul>
        </section>

        <section className="usage-section">
          <div className="usage-section-head">
            <Coins size={14} />
            <p className="usage-section-title">{t('usage.chargeTitle')}</p>
            <span className="usage-section-value">{formatUsd(charge.total)}</span>
          </div>
          <CostChart charge={charge} cost={cost} />
          <p className="hint">
            {serverAllowance
              ? t('usage.chargeServerHint', {
                  used: serverAllowance.humanOps.toLocaleString(localeTag()),
                  quota: serverAllowance.quota.toLocaleString(localeTag()),
                })
              : t('usage.chargeHint')}
          </p>
        </section>

        <section className="usage-section">
          <div className="usage-section-head">
            <Activity size={14} />
            <p className="usage-section-title">{t('usage.operations')}</p>
          </div>
          <p className="stat-group-label">{t('usage.group.origin')}</p>
          {/* Item 3: the same day split by who produced it — your edits, your
              deletes and your agent's runs — from the server counters when the
              proxy has them, never from the merged total. */}
          <div className="stat-grid">
            <Stat
              label={t('usage.stat.ownEdits')}
              value={chargedTotals.writes.toLocaleString(localeTag())}
              icon={<Pencil size={14} />}
            />
            <Stat
              label={t('usage.stat.deletes')}
              value={chargedTotals.deletes.toLocaleString(localeTag())}
              icon={<Trash2 size={14} />}
            />
            <Stat
              label={t('usage.stat.agentRuns')}
              value={totals.agentOps.toLocaleString(localeTag())}
              icon={<Activity size={14} />}
            />
          </div>
          <p className="stat-group-label">{t('usage.group.content')}</p>
          <div className="stat-grid">
            <Stat label={t('usage.stat.notes')} value={notes.toLocaleString(localeTag())} icon={<FileText size={14} />} />
            <Stat label={t('usage.stat.folders')} value={folders.toLocaleString(localeTag())} icon={<Folder size={14} />} />
            <Stat label={t('usage.stat.storage')} value={formatBytes(totals.storageBytes)} icon={<HardDrive size={14} />} />
          </div>
          <p className="stat-group-label">{t('usage.group.sync')}</p>
          <div className="stat-grid">
            <Stat label={t('usage.stat.writes')} value={totals.writes.toLocaleString(localeTag())} icon={<Pencil size={14} />} />
            <Stat label={t('usage.stat.reads')} value={totals.reads.toLocaleString(localeTag())} icon={<BookOpen size={14} />} />
            <Stat label={t('usage.stat.deletes')} value={totals.deletes.toLocaleString(localeTag())} icon={<Trash2 size={14} />} />
            <Stat label={t('usage.stat.sent')} value={formatBytes(totals.bytesWritten)} icon={<Upload size={14} />} />
            <Stat label={t('usage.stat.received')} value={formatBytes(totals.bytesRead)} icon={<Download size={14} />} />
            <Stat
              label={t('usage.stat.syncEvents')}
              value={(totals.syncEvents ?? 0).toLocaleString(localeTag())}
              icon={<RefreshCw size={14} />}
            />
          </div>
          {serverAllowance && (
            <>
              <p className="stat-group-label">{t('usage.group.server')}</p>
              <div className="stat-grid">
                <Stat
                  label={t('usage.stat.countedOps')}
                  value={`${serverAllowance.humanOps.toLocaleString(localeTag())} / ${serverAllowance.quota.toLocaleString(localeTag())}`}
                  icon={<Server size={14} />}
                  accent
                />
              </div>
            </>
          )}
        </section>
      </div>

      <div
        className="usage-panel"
        role="tabpanel"
        id="usage-panel-balance"
        aria-labelledby="usage-tab-balance"
        hidden={tab !== 'balance'}
      >
        {/* No hay planes (D20): solo aparece si la cuenta ya trae uno. */}
        {(planState !== 'none' || onSubscribe) && (
        <section className="usage-section">
          <div className="usage-section-head">
            <Sparkles size={14} />
            <p className="usage-section-title">{t('usage.plan.title')}</p>
            <span className="usage-section-value">
              {t('usage.plan.price', { price: formatUsd(SUBSCRIPTION_PRICE_USD) })}
            </span>
          </div>
          {planState !== 'none' && (
            <div className={`plan-card${planActive ? ' is-active' : ''}`}>
              <div className="plan-main">
                <span className="plan-status">{t(PLAN_LABEL[planState])}</span>
                {planActive && (
                  <span className="plan-until">
                    {t('usage.plan.activeUntil', { date: formatPeriodEnd(subscription) })}
                  </span>
                )}
              </div>
              {planActive && onManageSubscription && (
                <button className="btn ghost" onClick={() => void runPlanAction(onManageSubscription)}>
                  <CalendarClock size={14} /> {t('usage.plan.manage')}
                </button>
              )}
            </div>
          )}
          {planState !== 'none' && (
            <p className="hint">
              {t(PLAN_HINT[planState], { date: formatPeriodEnd(subscription) })}
            </p>
          )}
          {(planState === 'none' || planState === 'expired') && (
            <>
              <p className="hint">{t('usage.plan.none')}</p>
              {onSubscribe ? (
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn" onClick={() => void runPlanAction(onSubscribe)}>
                    {t('usage.plan.subscribe', { price: formatUsd(SUBSCRIPTION_PRICE_USD) })}
                  </button>
                </div>
              ) : (
                <p className="hint">{t('usage.plan.unavailable')}</p>
              )}
            </>
          )}
          <p className="hint">
            {t('usage.plan.expiry', {
              storage: formatBytes(FREE_TIER.storageBytes),
              human: FREE_TIER.humanOpsPerDay.toLocaleString(localeTag()),
            })}
          </p>
        </section>
        )}

        <section className="usage-section">
          <div className="usage-section-head">
            <CreditCard size={14} />
            <p className="usage-section-title">{t('usage.balance.title')}</p>
          </div>
          <div className="balance-card">
            <div className="balance-main">
              <span className="balance-value">{credits ? formatUsd(credits.balanceUsd) : t('usage.balance.notLoaded')}</span>
              <span className="balance-label">{t('usage.balance.available')}</span>
            </div>
            <div className="balance-meta">
              <span>{t('usage.balance.model')}</span>
              <strong>
                {isAdmin
                  ? t('usage.balance.modelAdmin')
                  : planActive
                    ? t('usage.balance.modelSubscribed')
                    : t('usage.balance.modelPrepaid')}
              </strong>
              <span>{t('usage.balance.today')}</span>
              <strong>{formatUsd(todayCharge)}</strong>
            </div>
          </div>
          {!credits && <p className="hint">{t('usage.balance.notLoadedHint')}</p>}
          <div className="pack-grid">
            {CREDIT_PACKS.map((pack) => (
              <button
                key={pack}
                className="pack-btn"
                aria-label={t('usage.topUp.pack', { amount: formatUsd(pack) })}
                onClick={() => choosePack(pack)}
              >
                <span className="pack-plus" aria-hidden="true">
                  +
                </span>
                <span className="pack-label">{t('usage.topUp.pack', { amount: formatUsd(pack) })}</span>
              </button>
            ))}
          </div>
          <div className="custom-topup">
            <label className="custom-topup-label" htmlFor="custom-amount">
              {t('usage.topUp.other')}
            </label>
            <div className="row" style={{ gap: 8 }}>
              <input
                id="custom-amount"
                ref={amountRef}
                className="field"
                type="number"
                inputMode="decimal"
                min={MIN_TOP_UP_USD}
                max={MAX_TOP_UP_USD}
                step="0.5"
                placeholder={`${formatUsd(MIN_TOP_UP_USD)} – ${formatUsd(MAX_TOP_UP_USD)}`}
                value={customAmount}
                onChange={(event) => setCustomAmount(event.target.value)}
              />
              <button
                className="btn"
                disabled={!customAmount}
                onClick={() => {
                  void requestPack(Number(customAmount))
                  setCustomAmount('')
                }}
              >
                {t('usage.topUp.submit')}
              </button>
            </div>
          </div>
          <p className="hint">
            {t('usage.topUp.hint', {
              min: formatUsd(MIN_TOP_UP_USD),
              max: formatUsd(MAX_TOP_UP_USD),
            })}
          </p>
          {feedback && (
            <p className={`hint ${feedback.tone === 'error' ? 'tone-danger' : 'tone-ok'}`} role="status">
              {feedback.text}
            </p>
          )}
        </section>

        <p className="hint">
          {t('usage.footer', {
            reads: formatUsd(RATE_READS_PER_100K),
            writes: formatUsd(RATE_WRITES_PER_100K),
            deletes: formatUsd(RATE_DELETES_PER_100K),
          })}
        </p>
      </div>

      <div
        className="usage-panel"
        role="tabpanel"
        id="usage-panel-diagnostics"
        aria-labelledby="usage-tab-diagnostics"
        hidden={tab !== 'diagnostics'}
      >
        <section className="usage-section">
          <div className="usage-section-head">
            <HardDrive size={14} />
            <p className="usage-section-title">{t('usage.diagnostics.title')}</p>
          </div>
          <div className="stat-grid">
            <Stat
              label={t('usage.diagnostics.heap')}
              value={
                diagnostics.usedHeap === null
                  ? t('usage.diagnostics.heapUnavailable')
                  : `${formatBytes(diagnostics.usedHeap)}${diagnostics.heapLimit ? ` ${t('usage.diagnostics.heapOf', { limit: formatBytes(diagnostics.heapLimit) })}` : ''}`
              }
              icon={<Gauge size={14} />}
            />
            <Stat label={t('usage.diagnostics.domNodes')} value={diagnostics.domNodes.toLocaleString(localeTag())} icon={<Activity size={14} />} />
            <Stat label={t('usage.diagnostics.openNotes')} value={String(diagnostics.openNoteSessions)} icon={<FileText size={14} />} />
            <Stat
              label={t('usage.diagnostics.pendingBodies')}
              value={
                diagnostics.pendingBodies.count === 0
                  ? t('usage.diagnostics.pendingNone')
                  : t('usage.diagnostics.pendingListed', {
                      count: diagnostics.pendingBodies.count.toLocaleString(localeTag()),
                      size: formatBytes(diagnostics.pendingBodies.characters * 2),
                    })
              }
              icon={<Database size={14} />}
            />
            <Stat
              label={t('usage.diagnostics.cache')}
              value={diagnostics.storage ? formatBytes(diagnostics.storage.usage) : t('usage.diagnostics.cacheUnavailable')}
              icon={<HardDrive size={14} />}
            />
            <Stat
              label={t('usage.diagnostics.persistence')}
              value={persistenceLabel(diagnostics.storage?.persistence)}
              icon={<ShieldCheck size={14} />}
            />
          </div>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
            {diagnostics.pendingBodies.count > 0 && (
              <button className="btn ghost" onClick={onMigrateBodies}>
                {t('usage.diagnostics.migrate')}
              </button>
            )}
            <button className="btn ghost" onClick={onRefreshDiagnostics}>
              <RefreshCw size={14} />
              {t('usage.diagnostics.refresh')}
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}

/** What the browser promised about the local draft, in words. */function persistenceLabel(state: PersistenceState | undefined): string {
  if (state === 'granted') return t('usage.diagnostics.persistenceGranted')
  if (state === 'denied') return t('usage.diagnostics.persistenceDenied')
  if (state === 'default') return t('usage.diagnostics.persistenceDefault')
  return t('usage.diagnostics.cacheUnavailable')
}

type PlanState = Exclude<SubscriptionState, 'none'>

/** El estado del plan se dice con una palabra y una frase por estado. */
const PLAN_LABEL: Record<PlanState, MessageKey> = {
  active: 'usage.plan.state.active',
  grace: 'usage.plan.state.grace',
  cancelled: 'usage.plan.state.cancelled',
  expired: 'usage.plan.state.expired',
}

const PLAN_HINT: Record<PlanState, MessageKey> = {
  active: 'usage.plan.renews',
  grace: 'usage.plan.grace',
  cancelled: 'usage.plan.cancelled',
  expired: 'usage.plan.expired',
}

/**
 * A quota meter: icon, label, its scope, used/limit and a bar that carries the
 * state. The bar can read as used or as left; `aria-valuenow` always describes
 * the direction it was drawn in, so the number a screen reader announces is the
 * one the pixels show.
 */
function QuotaMeter({
  label,
  scope,
  icon,
  used,
  left,
  limit,
  percent,
  warning,
  view,
  unlimited,
}: {
  label: string
  scope: string
  icon: React.ReactNode
  used: string
  left: string
  limit: string
  percent: number
  warning: 'none' | 'soft' | 'hard'
  view: 'used' | 'left'
  unlimited: boolean
}) {
  const t = useT()
  const readsLeft = view === 'left' && !unlimited
  const shown = readsLeft ? 1 - percent : percent
  const width = Math.max(0, Math.min(100, Math.round(shown * 100)))
  /** What the bar is drawn from, in the same direction: the announced number. */
  const valueText = unlimited
    ? t('usage.unlimited')
    : readsLeft
      ? t('usage.quota.left', { percent: width })
      : t('usage.quota.used', { percent: width })
  const note = unlimited
    ? t('usage.unlimited')
    : warning === 'hard'
      ? t('usage.quota.over')
      : warning === 'soft'
        ? t('usage.quota.near')
        : valueText
  return (
    <div className={`quota-card${warning === 'hard' ? ' is-over' : warning === 'soft' ? ' is-soft' : ''}`}>
      <div className="quota-card-head">
        <span className="quota-icon">{icon}</span>
        <span className="quota-label">{label}</span>
        <span className="quota-value">
          {readsLeft ? left : used} / {limit}
        </span>
      </div>
      <span className="quota-scope">{scope}</span>
      <div
        className="quota-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={width}
        aria-valuetext={valueText}
      >
        <div className="quota-fill" style={{ width: `${width}%` }} />
      </div>
      <span className="quota-note">{note}</span>
    </div>
  )
}

/** The cost lines the chart draws, in stack order. `total` is the sum, not a line. */
type CostKey = Exclude<keyof CostBreakdown, 'total'>

const COST_KEYS: CostKey[] = ['writes', 'reads', 'deletes', 'storage', 'pitr', 'backup', 'egress']

/** One stacked bar plus chips: the charge is a picture, not a table. */
function CostChart({ charge, cost }: { charge: CostBreakdown; cost: CostBreakdown }) {
  const t = useT()
  const total = charge.total
  const margin = Math.max(0, charge.total - cost.total)
  const segments = COST_KEYS.filter((key) => charge[key] > 0)
  const labelOf = (key: CostKey) => t(`usage.cost.${key}`)

  if (segments.length === 0 || total <= 0) {
    return (
      <div className="cost-chart">
        <div className="cost-empty">
          <span className="cost-empty-dot" />
          <span>{t('usage.cost.none')}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="cost-chart">
      <div
        className="cost-stack"
        role="img"
        aria-label={t('usage.cost.title', { amount: formatUsd(total) })}
      >
        {segments.map((key) => {
          const pct = (charge[key] / total) * 100
          const label = labelOf(key)
          return (
            <span
              key={key}
              className={`cost-seg cost-${key}`}
              style={{ width: `${pct}%` }}
              title={`${label}: ${formatUsd(charge[key])}`}
            >
              {pct >= 16 && <span className="cost-seg-label">{label}</span>}
            </span>
          )
        })}
      </div>
      <div className="cost-legend">
        {segments.map((key) => (
          <span className={`cost-chip cost-${key}`} key={key}>
            <span className="cost-dot" />
            <span className="cost-chip-label">{labelOf(key)}</span>
            <span className="cost-chip-value">{formatUsd(charge[key])}</span>
          </span>
        ))}
      </div>
      {margin > 0 && (
        <p className="cost-margin-note">
          {t('usage.cost.margin', { amount: formatUsd(margin) })}
        </p>
      )}
    </div>
  )
}

/** A small stat card: big value, quiet label, optional icon. */
function Stat({
  label,
  value,
  icon,
  accent = false,
}: {
  label: string
  value: string
  icon?: React.ReactNode
  accent?: boolean
}) {
  return (
    <div className={`stat-card${accent ? ' is-accent' : ''}`}>
      <span className="stat-card-head">
        {icon && <span className="stat-icon">{icon}</span>}
        <span className="stat-label">{label}</span>
      </span>
      <span className="stat-value">{value}</span>
    </div>
  )
}
