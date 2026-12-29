// @vitest-environment jsdom
/**
 * El diálogo de uso: cuota gratuita visible, packs de recarga y el aviso de
 * saldo bajo. La lógica pura vive en quota/credits; acá se prueba el contrato
 * con la app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { UsagePanel } from '../src/components/UsagePanel'
import { CREDIT_PACKS } from '../src/lib/credits'
import type { UsageTotals } from '../src/lib/usage'
import { FREE_TIER } from '../src/lib/quota'
import type { ServerAllowance } from '../src/lib/allowance'
import { rejectionMessage } from '../src/lib/proxy'

// The panel imports the credit list, which imports `db`; the proxy imports
// `auth`. Neither is used here: the wall text is what this file asserts.
vi.mock('../src/firebase', () => ({ auth: null, db: null, getAppCheckToken: async () => null }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * Fin de período siempre en el futuro. Estaba fijado a mano
 * (`2026-12-23T10:00:00.000Z`) y el 23/12/2026, al pasar ese instante, el panel
 * mostró «Ended» y cuatro tests se cayeron en todas las ramas —incluida `main`. Un
 * fixture derivado del reloj no vence y no afloja ninguna aserción.
 */
const PERIOD_END = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()

let root: Root | null = null
let host: HTMLDivElement | null = null

const usage: UsageTotals = {
  day: '2026-11-22',
  writes: 4100,
  reads: 5300,
  deletes: 3600,
  bytesWritten: 1000,
  bytesRead: 2000,
  storageBytes: 20 * 1024 * 1024,
  humanOps: 1_200,
  agentOps: 120,
}

/**
 * El estado del plan se lee contra el reloj del panel, así que los casos lo
 * fijan: sin esto un `currentPeriodEnd` de diciembre vence solo con el calendario.
 */
const PLAN_NOW = new Date('2026-12-01T12:00:00.000Z')

function mount(
  overrides: Partial<Parameters<typeof UsagePanel>[0]> = {}
) {
  const onRequestTopUp = vi.fn(async () => undefined)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() =>
    root!.render(
      <UsagePanel
        usage={usage}
        credits={{ balanceUsd: 3.5 }}
        notes={12}
        folders={3}
        diagnostics={{
          usedHeap: null,
          heapLimit: null,
          domNodes: 0,
          openNoteSessions: 0,
          pendingBodies: { count: 0, characters: 0 },
          storage: null,
        }}
        onRefreshDiagnostics={vi.fn()}
        onMigrateBodies={vi.fn()}
        onRequestTopUp={onRequestTopUp}
        {...overrides}
      />
    )
  )
  return { host: document.body, onRequestTopUp }
}

/** Tabs hide the panels they do not own, so a test has to pick one first. */
function clickTab(host: HTMLElement, name: string) {
  const tab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(
    (el) => el.textContent?.trim() === name
  )
  if (!tab) throw new Error(`no encontré la pestaña "${name}"`)
  act(() => tab.click())
  return tab
}

function clickText(host: HTMLElement, text: string) {
  const button = [...host.querySelectorAll('button')].find((el) =>
    el.textContent?.includes(text)
  )
  if (!button) throw new Error(`no encontré el botón "${text}"`)
  act(() => button.click())
  return button
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  host?.remove()
  host = null
})

describe('diálogo de uso', () => {
  it('muestra la cuota diaria y el uso del día', () => {
    const { host } = mount()
    expect(host.textContent).toContain('Daily quota')
    expect(host.textContent).toContain('Operations')
    expect(host.textContent).toContain('20.0 MB')
    expect(host.textContent).toContain(`${FREE_TIER.humanOpsPerDay.toLocaleString('en-US')}`)
    expect(host.textContent).toContain(`${FREE_TIER.agentOpsPerDay.toLocaleString('en-US')}`)
    expect(host.textContent).toContain('2026-11-22')
  })

  it('muestra los eventos realtime SSE entregados en el día', () => {
    const { host } = mount({ usage: { ...usage, syncEvents: 1234 } })
    expect(host.textContent).toContain('Realtime events')
    expect(host.textContent).toContain('1,234')
  })

  it('separa la escritura humana de las operaciones de agente', () => {
    const { host } = mount()
    const meters = [...host.querySelectorAll<HTMLElement>('.quota-card')]
    const labels = meters.map((meter) => meter.querySelector('.quota-label')?.textContent)
    expect(labels).toEqual(['Storage', 'Your writing', 'Agents'])
    expect(meters[1].textContent).toContain(
      `1,200 / ${FREE_TIER.humanOpsPerDay.toLocaleString('en-US')}`
    )
    expect(meters[2].textContent).toContain(
      `120 / ${FREE_TIER.agentOpsPerDay.toLocaleString('en-US')}`
    )
  })

  it('el proxy manda en la línea humana y no toca la de agentes', () => {
    const { host } = mount({
      serverAllowance: {
        day: '2026-11-22',
        humanOps: 5_000,
        opsUsed: 5_000,
        writes: 4_000,
        deletes: 0,
        quota: FREE_TIER.humanOpsPerDay,
        renewsAt: null,
      },
    })
    const meters = [...host.querySelectorAll<HTMLElement>('.quota-card')]
    expect(meters[1].textContent).toContain(
      `5,000 / ${FREE_TIER.humanOpsPerDay.toLocaleString('en-US')}`
    )
    // El agente no pasa por el proxy: su línea sigue viniendo del bucket.
    expect(meters[2].textContent).toContain(
      `120 / ${FREE_TIER.agentOpsPerDay.toLocaleString('en-US')}`
    )
  })

  it('muestra la cuenta admin sin tope ni fee', () => {
    const { host } = mount({ isAdmin: true })
    expect(host.textContent).toContain('Quota (admin)')
    expect(host.textContent).toContain('No limit')
    expect(host.textContent).toContain('Admin')
    expect(host.textContent).toContain('$0.00')
  })

  it('reparte el contenido en tres pestañas', () => {
    const { host } = mount()
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['Usage', 'Balance', 'Diagnostics'])
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')

    const panels = [...host.querySelectorAll<HTMLElement>('[role="tabpanel"]')]
    expect(panels).toHaveLength(3)
    expect(panels[0].hidden).toBe(false)
    expect(panels[1].hidden).toBe(true)
    expect(panels[2].hidden).toBe(true)

    clickTab(host, 'Balance')
    expect(panels[0].hidden).toBe(true)
    expect(panels[1].hidden).toBe(false)
    expect(panels[1].textContent).toContain('Prepaid balance')
  })

  it('no ofrece el pack de $1', () => {
    const { host } = mount()
    clickTab(host, 'Balance')
    const packs = [...host.querySelectorAll('.pack-btn')].map((button) => button.textContent ?? '')

    expect(packs).toHaveLength(CREDIT_PACKS.length)
    expect(packs.join(' ')).toContain('$20.00')
    expect(packs.join(' ')).not.toContain('$1.00')
  })

  it('un preset llena el monto y no compra solo', () => {
    const { host, onRequestTopUp } = mount()
    clickTab(host, 'Balance')

    clickText(host, 'Top up $5.00')
    const input = host.querySelector<HTMLInputElement>('#custom-amount')!
    expect(input.value).toBe('5')
    expect(onRequestTopUp).not.toHaveBeenCalled()

    const submit = [...host.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Top up'
    )!
    act(() => submit.click())
    expect(onRequestTopUp).toHaveBeenCalledWith(5)
  })

  it('avisa cuando el saldo baja de un dólar', () => {
    const { host } = mount({ credits: { balanceUsd: 0.5 } })
    const alert = host.querySelector('.usage-alert')
    expect(alert?.textContent).toContain('Your balance is under $1.00')
  })

  it('no avisa cuando el saldo llega a un dólar', () => {
    const { host } = mount({ credits: { balanceUsd: 1 } })
    expect(host.querySelector('.usage-alert')).toBeNull()
  })

  it('no avisa en una cuenta admin', () => {
    const { host } = mount({ credits: { balanceUsd: 0.5 }, isAdmin: true })
    expect(host.querySelector('.usage-alert')).toBeNull()
  })
})

describe('plan mensual en el diálogo de uso', () => {
  const dateLabel = new Date(PERIOD_END).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })

  it('no menciona ningún plan mensual (D20)', () => {
    const { host } = mount()
    clickTab(host, 'Balance')
    expect(host.textContent).not.toContain('Monthly plan')
    expect(host.textContent).not.toContain('$5.00 / month')
    expect(host.textContent).not.toContain('Subscribe for')
  })

  it('ofrece el plan de $5 a quien no lo tiene', async () => {
    const onSubscribe = vi.fn(async () => undefined)
    const { host } = mount({ onSubscribe })
    clickTab(host, 'Balance')

    const button = [...host.querySelectorAll('button')].find((el) =>
      el.textContent?.includes('Subscribe for $5.00/month')
    )
    expect(button).toBeTruthy()
    act(() => button!.click())
    expect(onSubscribe).toHaveBeenCalled()
  })

  it('con plan activo dice hasta cuándo y deja gestionarlo', async () => {
    const onManageSubscription = vi.fn(async () => undefined)
    const { host } = mount({
      now: PLAN_NOW,
      subscription: { status: 'active', currentPeriodEnd: PERIOD_END },
      onSubscribe: async () => undefined,
      onManageSubscription,
    })
    clickTab(host, 'Balance')

    expect(host.textContent).toContain(`Active until ${dateLabel}`)
    expect(host.textContent).toContain('Active')
    expect(host.textContent).toContain('Renews every month')
    // El badge del héroe deja de decir «Prepaid».
    expect(host.querySelector('.usage-badge')?.textContent).toBe('Plan')
    // No se ofrece comprar dos veces.
    expect(host.textContent).not.toContain('Subscribe for')

    const manage = [...host.querySelectorAll('button')].find((el) =>
      el.textContent?.includes('Manage subscription')
    )!
    act(() => manage.click())
    expect(onManageSubscription).toHaveBeenCalled()
  })

  it('cancelada conserva el acceso hasta el fin del período', () => {
    const { host } = mount({
      now: PLAN_NOW,
      subscription: { status: 'cancelled', currentPeriodEnd: PERIOD_END, cancelAtPeriodEnd: true },
    })
    clickTab(host, 'Balance')
    expect(host.textContent).toContain('Cancelled')
    expect(host.textContent).toContain(`Active until ${dateLabel}`)
    expect(host.textContent).toContain('drops to the free daily quota')
  })

  it('en gracia avisa del pago fallido y mantiene el acceso', () => {
    const { host } = mount({
      now: PLAN_NOW,
      subscription: { status: 'grace', currentPeriodEnd: PERIOD_END },
    })
    clickTab(host, 'Balance')
    expect(host.textContent).toContain('Payment failed')
    expect(host.textContent).toContain(`stays active until ${dateLabel}`)
  })

  it('vencida vuelve a ofrecer el plan y dice qué pasó', () => {
    const onSubscribe = vi.fn(async () => undefined)
    const { host } = mount({
      now: PLAN_NOW,
      subscription: { status: 'cancelled', currentPeriodEnd: '2026-11-01T00:00:00.000Z' },
      onSubscribe,
      onManageSubscription: async () => undefined,
    })
    clickTab(host, 'Balance')

    expect(host.textContent).toContain('Ended')
    expect(host.textContent).toContain('free daily quota again')
    expect(host.textContent).toContain('When the plan ends nothing is deleted')
    expect(host.textContent).toContain('Subscribe for $5.00/month')
    // Vencida no hay nada que gestionar.
    expect(host.textContent).not.toContain('Manage subscription')
  })
})

describe('el plan no deja ver un cargo que nadie debitó', () => {
  const heavy: UsageTotals = {
    ...usage,
    writes: 20_000,
    humanOps: 20_000,
    deletes: 3_000,
  }

  it('sin plan, el uso sobre la cuota se muestra como cargo', () => {
    const { host } = mount({ usage: heavy })
    expect(host.querySelector('.usage-hero-value')?.textContent).toBe('$0.073')
  })

  it('con plan activo el cargo es cero y la escritura no tiene tope', () => {
    const { host } = mount({
      now: PLAN_NOW,
      usage: heavy,
      subscription: { status: 'active', currentPeriodEnd: PERIOD_END },
    })
    expect(host.querySelector('.usage-hero-value')?.textContent).toBe('$0.00')
    const meters = [...host.querySelectorAll<HTMLElement>('.quota-card')]
    // El medidor humano dice «No limit»; el de agentes sigue con su tope.
    expect(meters[1].textContent).toContain('No limit')
    expect(meters[2].textContent).toContain(
      FREE_TIER.agentOpsPerDay.toLocaleString('en-US')
    )
  })
})

/**
 * Issue #33: the panel has to answer what is included today, how much is left,
 * when it renews, and what happens at the wall — before the wall, and in the
 * same words the rejected write uses (`docs/prepaid-usage-model.md` §4).
 */
const NOW = new Date('2026-11-23T20:48:00.000Z')
const RENEWS = '2026-11-24T00:00:00.000Z'

function serverAllowance(overrides: Partial<ServerAllowance> = {}): ServerAllowance {
  return {
    day: '2026-11-22',
    humanOps: 0,
    opsUsed: 0,
    writes: 0,
    deletes: 0,
    quota: FREE_TIER.humanOpsPerDay,
    renewsAt: RENEWS,
    ...overrides,
  }
}

function wallText(host: HTMLElement): string {
  const wall = host.querySelector('.usage-wall')
  if (!wall) throw new Error('no wall rendered')
  return wall.querySelector('.usage-wall-text')?.textContent ?? ''
}

function statValue(host: HTMLElement, label: string): string | undefined {
  const card = [...host.querySelectorAll<HTMLElement>('.stat-card')].find(
    (candidate) => candidate.querySelector('.stat-label')?.textContent === label
  )
  return card?.querySelector('.stat-value')?.textContent ?? undefined
}

describe('what the free plan includes, what is left and when it renews', () => {
  it('states the three included numbers, the remaining one and the exact reset', () => {
    const { host } = mount({
      now: NOW,
      usage: { ...usage, humanOps: 4_800 },
      credits: { balanceUsd: 3.5 },
      serverAllowance: serverAllowance({ humanOps: 4_800, opsUsed: 4_800, writes: 4_800 }),
    })
    const text = host.textContent ?? ''
    // Included today: storage, own writing and agent operations.
    expect(text).toContain('100.0 MB')
    expect(text).toContain(FREE_TIER.humanOpsPerDay.toLocaleString('en-US'))
    expect(text).toContain(FREE_TIER.agentOpsPerDay.toLocaleString('en-US'))
    // How much of the writing quota is left.
    expect(host.querySelector('.usage-remaining-value')?.textContent).toBe('1,200')
    expect(text).toContain('writing actions left today')
    // The exact moment it renews, verified against the mocked renewsAt.
    expect(text).toContain('Resets in 3 h 12 min')
    const local = new Date(RENEWS).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
    })
    expect(text).toContain(`00:00 UTC (${local} your time)`)
  })

  it('falls back to the UTC rule when renewsAt is in the past, never a negative', () => {
    const { host } = mount({
      now: NOW,
      serverAllowance: serverAllowance({ humanOps: 10, renewsAt: '2026-11-23T00:00:00.000Z' }),
    })
    const text = host.textContent ?? ''
    // The rule takes over: from 20:48 UTC the next midnight is 3 h 12 min away.
    expect(text).toContain('Resets in 3 h 12 min')
    expect(text).toContain('00:00 UTC')
    expect(text).not.toContain('Resets in -')
  })

  it('says "momentarily" instead of printing a zero', () => {
    const { host } = mount({
      now: NOW,
      serverAllowance: serverAllowance({ humanOps: 10, renewsAt: '2026-11-23T20:48:30.000Z' }),
    })
    expect(host.textContent).toContain('Resets momentarily')
  })

  it('warns at 80% but not one operation earlier', () => {
    // 4,799 of 6,000 is 79.98%: no warning yet.
    const quiet = mount({
      now: NOW,
      usage: { ...usage, humanOps: 4_799 },
      serverAllowance: serverAllowance({ humanOps: 4_799, writes: 4_799 }),
    })
    expect(quiet.host.querySelector('.usage-soft')).toBeNull()
    act(() => root?.unmount())
    document.body.innerHTML = ''

    // 4,800 is exactly 80%: the warning, in numbers and with the reset.
    const { host } = mount({
      now: NOW,
      usage: { ...usage, humanOps: 4_800 },
      serverAllowance: serverAllowance({ humanOps: 4_800, writes: 4_800 }),
    })
    const soft = host.querySelector('.usage-soft')
    expect(soft).not.toBeNull()
    expect(soft?.textContent).toContain('80%')
    expect(soft?.textContent).toContain('1,200')
    expect(soft?.textContent).toContain('00:00 UTC')
    // A warning, not the wall itself.
    expect(host.querySelector('.usage-wall')).toBeNull()
  })

  it('at exactly the cap: nothing left, still a warning, not the wall yet', () => {
    const { host } = mount({
      now: NOW,
      credits: { balanceUsd: 3.5 },
      usage: { ...usage, humanOps: FREE_TIER.humanOpsPerDay },
      serverAllowance: serverAllowance({
        humanOps: FREE_TIER.humanOpsPerDay,
        writes: FREE_TIER.humanOpsPerDay,
      }),
    })
    // The proxy still accepts the operation that sits on the line, so this is
    // the last warning before it, not the wall.
    expect(host.querySelector('.usage-wall')).toBeNull()
    expect(host.querySelector('.usage-remaining-value')?.textContent).toBe('0')
    expect(host.querySelector('.usage-soft')?.textContent).toContain('0')

    act(() => root?.unmount())
    document.body.innerHTML = ''

    // One operation later the wall names both the renewal and the $1.
    const over = mount({
      now: NOW,
      credits: { balanceUsd: 0 },
      usage: { ...usage, humanOps: FREE_TIER.humanOpsPerDay + 1 },
      serverAllowance: serverAllowance({
        humanOps: FREE_TIER.humanOpsPerDay + 1,
        writes: FREE_TIER.humanOpsPerDay + 1,
      }),
    })
    expect(over.host.querySelector('.usage-wall')?.getAttribute('data-state')).toBe(
      'free-exhausted'
    )
  })

  it('the bars can read as left, and aria-valuenow describes what is drawn', () => {
    const { host } = mount({
      now: NOW,
      usage: { ...usage, humanOps: 4_800 },
      serverAllowance: serverAllowance({ humanOps: 4_800, writes: 4_800 }),
    })
    const meter = [...host.querySelectorAll<HTMLElement>('.quota-card')][1]
    const bar = meter.querySelector('[role="progressbar"]')!
    expect(bar.getAttribute('aria-valuenow')).toBe('80')
    expect(bar.getAttribute('aria-valuetext')).toBe('80% used')

    clickText(host, 'Left')
    expect(bar.getAttribute('aria-valuenow')).toBe('20')
    expect(bar.getAttribute('aria-valuetext')).toBe('20% left')
    expect(meter.querySelector('.quota-value')?.textContent).toContain('1,200 / 6,000')
  })
})

describe('the §4 walls, in the panel', () => {
  it('names the renewal and the $1 once the daily quota is spent', () => {
    const onSubscribe = vi.fn(async () => undefined)
    const { host } = mount({
      now: NOW,
      credits: { balanceUsd: 0 },
      usage: { ...usage, humanOps: 6_001 },
      serverAllowance: serverAllowance({ humanOps: 6_001, opsUsed: 6_001, writes: 6_001 }),
      onSubscribe,
    })
    const wall = host.querySelector('.usage-wall')
    expect(wall?.getAttribute('data-state')).toBe('free-exhausted')
    expect(wallText(host)).toContain('$1')
    expect(wallText(host)).toContain('00:00 UTC')
    // The exact instant, not only the rule, plus both ways out.
    expect(wall?.textContent).toContain('Resets in 3 h 12 min')
    const labels = [...wall!.querySelectorAll('button')].map((button) => button.textContent)
    expect(labels).toContain('Add credit')
    expect(labels).toContain('Subscribe for $5.00/month')
  })

  it('does not show a wall when credit can cover the extra usage', () => {
    const { host } = mount({
      now: NOW,
      credits: { balanceUsd: 5 },
      usage: { ...usage, humanOps: 6_001 },
      serverAllowance: serverAllowance({ humanOps: 6_001, opsUsed: 6_001, writes: 6_001 }),
    })
    expect(host.querySelector('.usage-wall')).toBeNull()
  })

  it('the empty balance names the amount and offers credit and export', () => {
    const onExportNotes = vi.fn()
    const { host } = mount({
      now: NOW,
      credits: { balanceUsd: 0 },
      onExportNotes,
    })
    expect(host.querySelector('.usage-wall')?.getAttribute('data-state')).toBe('pay-exhausted')
    expect(wallText(host)).toContain('No balance left')
    expect(wallText(host)).toContain('Add credit')
    // Invariant 3: the exact amount, not a vague "empty".
    expect(host.querySelector('.usage-wall')?.textContent).toContain('Your balance: $0.00')
    clickText(host, 'Export vault')
    expect(onExportNotes).toHaveBeenCalledTimes(1)
  })

  it('names the heaviest notes when storage is over, and offers the export only', () => {
    const onExportNotes = vi.fn()
    const { host } = mount({
      now: NOW,
      credits: { balanceUsd: 0 },
      usage: { ...usage, storageBytes: 110 * 1024 * 1024 },
      heaviestNotes: [
        { id: 'n1', title: 'Field notes', bytes: 26_214_400 },
        { id: 'n2', title: 'Archive', bytes: 5_242_880 },
      ],
      onExportNotes,
    })
    const wall = host.querySelector('.usage-wall')!
    expect(wall.getAttribute('data-state')).toBe('storage-over')
    expect(wall.textContent).toContain('Field notes')
    expect(wall.textContent).toContain('Archive')
    expect(wall.textContent).toContain('100 MB')
    // Space is the wall: exporting is the way out, and there is no delete
    // callback in this component at all — the wall cannot reach one.
    expect([...wall.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
      'Export vault',
    ])
    clickText(host, 'Export vault')
    expect(onExportNotes).toHaveBeenCalledTimes(1)
  })

  it('the panel and the rejected write say the same thing for all three walls', () => {
    const cases = [
      {
        state: 'free-exhausted' as const,
        usage: { ...usage, humanOps: 6_001 },
        allowance: serverAllowance({ humanOps: 6_001, opsUsed: 6_001, writes: 6_001 }),
      },
      { state: 'pay-exhausted' as const, usage, allowance: undefined },
      {
        state: 'storage-over' as const,
        usage: { ...usage, storageBytes: 110 * 1024 * 1024 },
        allowance: undefined,
      },
    ]
    for (const [index, current] of cases.entries()) {
      if (index > 0) {
        act(() => root?.unmount())
        document.body.innerHTML = ''
      }
      const { host } = mount({
        now: NOW,
        credits: { balanceUsd: 0 },
        usage: current.usage,
        serverAllowance: current.allowance,
      })
      expect(host.querySelector('.usage-wall')?.getAttribute('data-state')).toBe(current.state)
      expect(wallText(host)).toBe(rejectionMessage(current.state))
    }
  })
})

describe('the day split by origin', () => {
  it('counts own edits, deletes and agent runs apart, from the server numbers', () => {
    const allowance = serverAllowance({
      humanOps: 5_000,
      opsUsed: 5_000,
      writes: 4_900,
      deletes: 12,
    })
    const { host } = mount({
      now: NOW,
      credits: { balanceUsd: 3.5 },
      usage: { ...usage, agentOps: 120, writes: 9, deletes: 9 },
      serverAllowance: allowance,
    })
    // The proxy counted the day: its split wins over the client's bucket.
    expect(statValue(host, 'Own edits')).toBe(allowance.writes.toLocaleString('en-US'))
    expect(statValue(host, 'Deletes')).toBe(allowance.deletes.toLocaleString('en-US'))
    // An agent never goes through the proxy, so its line comes from the bucket.
    expect(statValue(host, 'Agent runs')).toBe('120')

    const meters = [...host.querySelectorAll<HTMLElement>('.quota-card')]
    expect(meters[1].textContent).toContain(
      `${allowance.humanOps.toLocaleString('en-US')} / ${FREE_TIER.humanOpsPerDay.toLocaleString('en-US')}`
    )
    expect(meters[2].textContent).toContain('120 / 700')
  })
})
