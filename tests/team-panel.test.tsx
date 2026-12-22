// @vitest-environment jsdom
/**
 * La pestaña Equipo: quién ocupa cada seat, el tope de 5 y qué pasa al
 * revocar. La lógica pura vive en `src/lib/team.ts`; acá se prueba el contrato
 * con la app (D14 de docs/prepaid-usage-model.md).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { TeamPanel } from '../src/components/TeamPanel'
import type { Team } from '../src/lib/team'

vi.mock('../src/lib/directory', () => ({
  getProfileName: async (uid: string) =>
    ({ owner: 'Iuval', ana: 'Ana', beto: 'Beto' })[uid] ?? null,
  lookupByEmail: async (email: string) =>
    email === 'beto@x.test' ? { uid: 'beto', email, name: 'Beto' } : null,
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement | null = null

const team = (overrides: Partial<Team> = {}): Team => ({
  ownerId: 'owner',
  name: 'Studio',
  memberIds: ['owner', 'ana'],
  seatCount: 2,
  plan: 'team',
  priceUsd: 12,
  maxSeats: 5,
  subscription: null,
  ...overrides,
})

async function mount(overrides: Partial<Parameters<typeof TeamPanel>[0]> = {}) {
  const onCreate = vi.fn(async () => undefined)
  const onAddMember = vi.fn(async () => undefined)
  const onRevoke = vi.fn(async () => undefined)
  const onActivate = vi.fn(async () => undefined)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <TeamPanel
        team={null}
        currentUid="owner"
        onCreate={onCreate}
        onAddMember={onAddMember}
        onRevoke={onRevoke}
        onActivate={onActivate}
        {...overrides}
      />
    )
  })
  // The seat names resolve in an effect; one more tick settles them.
  await act(async () => undefined)
  return { host: document.body, onCreate, onAddMember, onRevoke, onActivate }
}

function clickText(host: HTMLElement, text: string) {
  const button = [...host.querySelectorAll('button')].find((el) => el.textContent?.includes(text))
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

describe('pestaña Equipo', () => {
  it('sin equipo, ofrece crearlo con el precio plano', async () => {
    const { host, onCreate } = await mount()
    expect(host.textContent).toContain('$12/month for up to 5 people')
    expect(host.textContent).toContain('One payer covers up to 5 people')
    clickText(host, 'Create team')
    expect(onCreate).toHaveBeenCalledTimes(1)
  })

  it('muestra quién ocupa cada seat y deja revocar a un miembro', async () => {
    const { host, onRevoke } = await mount({ team: team() })
    expect(host.textContent).toContain('2 of 5 seats')
    expect(host.textContent).toContain('Iuval (You)')
    expect(host.textContent).toContain('Ana')
    expect(host.textContent).toContain('Owner')
    expect(host.textContent).toContain('Member')

    const revoke = [...host.querySelectorAll('button')].find((el) =>
      el.getAttribute('aria-label')?.startsWith('Revoke:')
    )
    expect(revoke).toBeTruthy()
    act(() => revoke!.click())
    expect(onRevoke).toHaveBeenCalledWith('ana')
  })

  it('al llegar a 5 explica el tope y no ofrece invitar', async () => {
    const full = team({
      memberIds: ['owner', 'ana', 'beto', 'caro', 'dani'],
      seatCount: 5,
    })
    const { host } = await mount({ team: full })
    expect(host.textContent).toContain('5 of 5 seats')
    expect(host.textContent).toContain('All 5 seats are taken.')
    expect(host.textContent).toContain('Revoke a seat to invite someone else.')
    expect(host.querySelector('input[type="email"]')).toBeNull()
  })

  it('invita por email y avisa si la cuenta no existe', async () => {
    const { host, onAddMember } = await mount({ team: team() })
    const input = host.querySelector<HTMLInputElement>('input[type="email"]')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'beto@x.test')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => clickText(host, 'Invite'))
    expect(onAddMember).toHaveBeenCalledWith('beto')

    const unknown = host.querySelector<HTMLInputElement>('input[type="email"]')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(unknown, 'nobody@x.test')
      unknown.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => clickText(host, 'Invite'))
    expect(host.textContent).toContain('No account uses that email.')
  })

  it('un miembro no dueño ve el equipo pero no puede gestionar seats', async () => {
    const { host } = await mount({ team: team(), currentUid: 'ana' })
    expect(host.textContent).toContain('You are a member of this team')
    expect(host.querySelector('input[type="email"]')).toBeNull()
    expect(
      [...host.querySelectorAll('button')].some((el) =>
        el.getAttribute('aria-label')?.startsWith('Revoke:')
      )
    ).toBe(false)
  })

  it('activa el plan cuando la suscripción no está activa', async () => {
    const { host, onActivate } = await mount({ team: team() })
    expect(host.textContent).toContain('Not active')
    clickText(host, 'Activate team plan')
    expect(onActivate).toHaveBeenCalledTimes(1)
  })

  it('con la suscripción activa muestra el estado y la renovación', async () => {
    const { host } = await mount({
      team: team({
        subscription: {
          provider: 'polar',
          id: 'sub_1',
          status: 'active',
          currentPeriodEnd: '2027-01-21T00:00:00.000Z',
          updatedAt: '2026-12-21T00:00:00.000Z',
        },
      }),
    })
    expect(host.textContent).toContain('Active')
    expect(host.textContent).toContain('Renews')
    expect(host.textContent).not.toContain('Activate team plan')
  })
})
