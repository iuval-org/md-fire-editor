import { chargeBreakdown, costBreakdown, nextDayStart, type UsageTotals } from './usage'
import { localeTag, t } from '../i18n/index.ts'

/**
 * Cuota gratuita diaria (D6 de `docs/prepaid-usage-model.md`).
 *
 * El tiempo real es pago (D1). La cuota se renueva cada día calendario UTC y
 * tiene tres muros: almacenamiento, escritura humana y operaciones de agente.
 * Leer los datos propios nunca se cobra (D9). Lo que pasa la cuota se cobra
 * **por día**: uso + el porcentaje de ganancia de la app. Las cuentas admin no
 * pagan ni tienen tope.
 *
 * Los dos contadores de acciones están separados porque son dos usos distintos:
 * tipear es el hábito que la app quiere crear y un agente en bucle es consumo
 * legítimo pero acotado. Con un solo pool de 700, el humano llegaba al muro en
 * ~4 minutos de tipeo continuo y el agente le comía la cuota.
 */
export const FREE_TIER = {
  /** 100 MB de storage; es un stock, no un flujo diario. */
  storageBytes: 100 * 1024 * 1024,
  /** 6.000 acciones de escritura humana por día (≈ 35 min de tipeo a 350 ms). */
  humanOpsPerDay: 6_000,
  /** 700 operaciones de agente (CLI/MCP) por día. */
  agentOpsPerDay: 700,
} as const

export interface QuotaLine {
  used: number
  limit: number
  /** 0..1, recortado para barras de progreso. */
  percent: number
  over: boolean
  unlimited?: boolean
}

export function quotaLine(used: number, limit: number): QuotaLine {
  const safeUsed = Math.max(0, Number(used) || 0)
  const safeLimit = Math.max(0, Number(limit) || 0)
  const raw = safeLimit === 0 ? (safeUsed > 0 ? 1 : 0) : safeUsed / safeLimit
  return {
    used: safeUsed,
    limit: safeLimit,
    percent: Math.min(1, raw),
    over: safeUsed > safeLimit,
  }
}

export function unlimitedQuota(used: number): QuotaLine {
  return { used: Math.max(0, Number(used) || 0), limit: 0, percent: 0, over: false, unlimited: true }
}

export interface FreeTierStatus {
  storage: QuotaLine
  /** Escritura humana: bloques y bodies que escribe el editor. */
  human: QuotaLine
  /** Operaciones de agentes CLI/MCP. */
  agent: QuotaLine
}

export function freeTierStatus(
  usage: Pick<UsageTotals, 'storageBytes' | 'humanOps' | 'agentOps'> | null,
  admin = false,
  /**
   * D15: la suscripción apaga el medidor **humano**, no los otros dos. Los
   * agentes siguen con su tope y el storage sigue siendo antabuso.
   */
  subscribed = false
): FreeTierStatus {
  const storageUsed = usage?.storageBytes ?? 0
  const humanUsed = humanOpsUsed(usage)
  const agentUsed = agentOpsUsed(usage)
  return {
    storage: admin ? unlimitedQuota(storageUsed) : quotaLine(storageUsed, FREE_TIER.storageBytes),
    human:
      admin || subscribed ? unlimitedQuota(humanUsed) : quotaLine(humanUsed, FREE_TIER.humanOpsPerDay),
    agent: admin ? unlimitedQuota(agentUsed) : quotaLine(agentUsed, FREE_TIER.agentOpsPerDay),
  }
}

export type QuotaWarning = 'none' | 'soft' | 'hard'

/** Aviso al 80%; tope al 100%. */
export function quotaWarning(line: QuotaLine, softAt = 0.8): QuotaWarning {
  if (line.unlimited) return 'none'
  if (line.over) return 'hard'
  if (line.percent >= softAt) return 'soft'
  return 'none'
}

/** Escritura humana del día: los bloques y bodies que escribió el editor. */
export function humanOpsUsed(usage: Pick<UsageTotals, 'humanOps'> | null): number {
  return Math.max(0, usage?.humanOps ?? 0)
}

/** Operaciones de agente del día: una por comando de la CLI o tool call del MCP. */
export function agentOpsUsed(usage: Pick<UsageTotals, 'agentOps'> | null): number {
  return Math.max(0, usage?.agentOps ?? 0)
}

/** ¿Queda cuota de escritura humana hoy? */
export function humanOpsAllowed(
  usage: Pick<UsageTotals, 'humanOps'> | null,
  admin = false
): boolean {
  if (admin) return true
  return humanOpsUsed(usage) <= FREE_TIER.humanOpsPerDay
}

/** ¿Queda cuota de agente hoy? */
export function agentOpsAllowed(
  usage: Pick<UsageTotals, 'agentOps'> | null,
  admin = false
): boolean {
  if (admin) return true
  return agentOpsUsed(usage) <= FREE_TIER.agentOpsPerDay
}

/**
 * The exact instant the daily wall lifts, in both clocks: UTC, because that is
 * what the quota renews on, and the reader's own, because "00:00 UTC" alone
 * does not say when that is where they live. §4 invariant 3 of
 * `docs/prepaid-usage-model.md`: a cut always names the renewal instant.
 */
export function renewalLabel(
  renewsAt: string | null | undefined,
  now = new Date()
): { utc: string; local: string } {
  const when = renewalInstant(renewsAt, now)
  const pad = (value: number) => String(value).padStart(2, '0')
  return {
    utc: `${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())} UTC`,
    local: when.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' }),
  }
}

/**
 * When the wall lifts: the instant the proxy sent while it is still ahead, and
 * the UTC rule (`nextDayStart`) when it is missing or already behind us.
 *
 * A `renewsAt` in the past is a cached snapshot or a clock that jumped; using
 * it would print "resets in -3 h". The rule takes over instead, so the label is
 * never negative and never zero-but-stale.
 */
function renewalInstant(renewsAt: string | null | undefined, now: Date): Date {
  const parsed = typeof renewsAt === 'string' ? Date.parse(renewsAt) : Number.NaN
  if (Number.isNaN(parsed) || parsed < now.getTime()) return nextDayStart(now)
  return new Date(parsed)
}

/** Under a minute: "momentarily", the state right before the wall lifts. */
const MOMENTARILY_MS = 60_000

export type RenewalState = 'now' | 'momentarily' | 'in'

export interface RenewalCountdown {
  state: RenewalState
  /** Milliseconds until the wall lifts; exactly 0 for `now`, never negative. */
  ms: number
  /** The instant it lifts, from `renewsAt` or from the UTC rule. */
  at: Date
}

/**
 * The reset as a state machine, not a timestamp (T3's usage panel does the
 * same): `now`, `momentarily`, `in {duration}`. A countdown that can print
 * "in 0s", or a negative one, is worse than no countdown.
 */
export function renewalCountdown(
  renewsAt: string | null | undefined,
  now = new Date()
): RenewalCountdown {
  const at = renewalInstant(renewsAt, now)
  const ms = Math.max(0, at.getTime() - now.getTime())
  const state: RenewalState = ms === 0 ? 'now' : ms < MOMENTARILY_MS ? 'momentarily' : 'in'
  return { state, ms, at }
}

/** "3 h 12 min", "12 min", "40 s" — the units are catalogue strings. */
export function durationLabel(ms: number): string {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (hours > 0) {
    return minutes > 0
      ? t('usage.duration.hours', { hours, minutes })
      : t('usage.duration.hoursOnly', { hours })
  }
  if (minutes > 0) return t('usage.duration.minutes', { minutes })
  return t('usage.duration.seconds', { seconds: total % 60 })
}

/** "Resets in 3 h 12 min" / "Resets momentarily" / "Resets now". */
export function renewalCountdownLabel(countdown: RenewalCountdown): string {
  if (countdown.state === 'now') return t('usage.renewal.now')
  if (countdown.state === 'momentarily') return t('usage.renewal.momentarily')
  return t('usage.renewal.in', { duration: durationLabel(countdown.ms) })
}

/**
 * Uso facturable de hoy: lo que pasa la cuota diaria, ya descontado.
 * Devuelve ceros para admin y para uso dentro de la cuota.
 *
 * La cuota gratuita que se descuenta es la humana (6.000): el agente se corta
 * en su propio tope de 700 operaciones/día, y lo que escriba por encima de la
 * cuota gratuita se cobra del saldo como cualquier uso real.
 */
export function billableUsage(
  usage: Pick<UsageTotals, 'writes' | 'deletes' | 'reads' | 'storageBytes' | 'bytesRead'> | null,
  admin = false,
  /** D15: con plan activo las operaciones humanas no se cobran. */
  subscribed = false
) {
  if (!usage || admin || subscribed) return { writes: 0, deletes: 0, storageBytes: 0 }
  const free = FREE_TIER.humanOpsPerDay
  const writes = Math.max(0, (usage.writes ?? 0) - free)
  const afterWrites = Math.max(0, free - (usage.writes ?? 0))
  const deletes = Math.max(0, (usage.deletes ?? 0) - afterWrites)
  const storageBytes = Math.max(0, (usage.storageBytes ?? 0) - FREE_TIER.storageBytes)
  return { writes, deletes, storageBytes }
}

/**
 * Lo que se cobra hoy: precio publicado del uso que pasa la cuota diaria.
 * Devuelve 0 para admin y para uso dentro de la cuota.
 */
export function dailyCharge(
  usage: Pick<UsageTotals, 'writes' | 'deletes' | 'reads' | 'storageBytes' | 'bytesRead'> | null,
  admin = false,
  subscribed = false
): number {
  const billable = billableUsage(usage, admin, subscribed)
  // D9: leer los datos propios nunca se cobra. Solo se factura lo que escribe
  // el usuario (o su agente) por encima de la cuota diaria.
  return chargeBreakdown({
    reads: 0,
    writes: billable.writes,
    deletes: billable.deletes,
    storageBytes: billable.storageBytes,
    bytesRead: 0,
  }).total
}

/** Desglose del costo real de hoy con la misma base que `dailyCharge`. */
export function dailyCostBreakdown(
  usage: Pick<UsageTotals, 'writes' | 'deletes' | 'reads' | 'storageBytes' | 'bytesRead'> | null,
  admin = false,
  subscribed = false
) {
  const billable = billableUsage(usage, admin, subscribed)
  return costBreakdown({
    reads: 0,
    writes: billable.writes,
    deletes: billable.deletes,
    storageBytes: billable.storageBytes,
    bytesRead: 0,
  })
}

/** Desglose del cargo de hoy con la misma base que `dailyCharge`. */
export function dailyChargeBreakdown(
  usage: Pick<UsageTotals, 'writes' | 'deletes' | 'reads' | 'storageBytes' | 'bytesRead'> | null,
  admin = false,
  subscribed = false
) {
  const billable = billableUsage(usage, admin, subscribed)
  return chargeBreakdown({
    reads: 0,
    writes: billable.writes,
    deletes: billable.deletes,
    storageBytes: billable.storageBytes,
    bytesRead: 0,
  })
}
