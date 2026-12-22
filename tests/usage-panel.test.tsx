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

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
  const PERIOD_END = '2026-12-23T10:00:00.000Z'
  const dateLabel = new Date(PERIOD_END).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })

  it('sin proxy explica el plan en vez de ofrecer un botón muerto', () => {
    const { host } = mount()
    clickTab(host, 'Balance')
    expect(host.textContent).toContain('$5.00 / month')
    expect(host.textContent).toContain('Subscriptions open once card payments are enabled')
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
      subscription: { status: 'cancelled', currentPeriodEnd: PERIOD_END, cancelAtPeriodEnd: true },
    })
    clickTab(host, 'Balance')
    expect(host.textContent).toContain('Cancelled')
    expect(host.textContent).toContain(`Active until ${dateLabel}`)
    expect(host.textContent).toContain('drops to the free daily quota')
  })

  it('en gracia avisa del pago fallido y mantiene el acceso', () => {
    const { host } = mount({
      subscription: { status: 'grace', currentPeriodEnd: PERIOD_END },
    })
    clickTab(host, 'Balance')
    expect(host.textContent).toContain('Payment failed')
    expect(host.textContent).toContain(`stays active until ${dateLabel}`)
  })

  it('vencida vuelve a ofrecer el plan y dice qué pasó', () => {
    const onSubscribe = vi.fn(async () => undefined)
    const { host } = mount({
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
      usage: heavy,
      subscription: { status: 'active', currentPeriodEnd: '2026-12-23T10:00:00.000Z' },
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
