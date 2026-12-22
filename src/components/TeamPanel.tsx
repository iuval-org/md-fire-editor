import { useEffect, useMemo, useState } from 'react'
import { Crown, UserPlus, Users, X } from 'lucide-react'
import { getProfileName, lookupByEmail } from '../lib/directory'
import {
  TEAM_MAX_SEATS,
  seatState,
  teamStatus,
  type Team,
  type TeamStatus,
} from '../lib/team'
import { localeTag, useT, type MessageKey } from '../i18n/index.ts'

interface TeamPanelProps {
  team: Team | null
  currentUid: string
  /** Error del listener de Firestore, si el equipo no se pudo leer. */
  error?: string | null
  onCreate: () => Promise<void>
  onAddMember: (uid: string) => Promise<void>
  onRevoke: (uid: string) => Promise<void>
  onActivate: () => Promise<void>
}

const STATUS_LABELS: Record<TeamStatus, MessageKey> = {
  none: 'team.notActive',
  active: 'team.active',
  past_due: 'team.pastDue',
  canceled: 'team.canceled',
}

/**
 * El plan Equipo: $12/mes hasta 5 personas (D14). Muestra quién ocupa cada
 * seat, deja invitar y revocar, y dice qué pasa al llegar al tope. El tope real
 * lo validan las reglas de Firestore; acá se explica antes de intentar.
 */
export function TeamPanel({
  team,
  currentUid,
  error: listError,
  onCreate,
  onAddMember,
  onRevoke,
  onActivate,
}: TeamPanelProps) {
  const t = useT()
  const [email, setEmail] = useState('')
  const [names, setNames] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const seats = seatState(team)
  const status = teamStatus(team)
  const isOwner = !!team && team.ownerId === currentUid
  const members = useMemo(() => team?.memberIds ?? [], [team])

  // Resolve display names for the seats we don't know yet.
  useEffect(() => {
    let cancelled = false
    const missing = members.filter((uid) => !(uid in names))
    if (missing.length === 0) return
    void Promise.all(
      missing.map(async (uid) => [uid, (await getProfileName(uid)) ?? uid.slice(0, 8)] as const)
    ).then((entries) => {
      if (cancelled) return
      setNames((prev) => {
        const next = { ...prev }
        for (const [uid, name] of entries) next[uid] = name
        return next
      })
    })
    return () => {
      cancelled = true
    }
  }, [members, names])

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const add = async () => {
    const value = email.trim()
    if (!value) return
    setBusy(true)
    setError(null)
    try {
      const entry = await lookupByEmail(value)
      if (!entry) {
        setError(t('team.noAccount'))
        return
      }
      if (members.includes(entry.uid)) {
        setError(t('team.alreadyMember'))
        return
      }
      setNames((prev) => ({ ...prev, [entry.uid]: entry.name }))
      await onAddMember(entry.uid)
      setEmail('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const renews =
    team?.subscription?.currentPeriodEnd && status === 'active'
      ? new Date(team.subscription.currentPeriodEnd).toLocaleDateString(localeTag(), {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : null

  return (
    <div className="settings-section">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
        <div>
          <p className="agent-name">{t('team.planName')}</p>
          <p className="hint">{t('team.price')}</p>
        </div>
        <span className="agent-kind">{t(STATUS_LABELS[status])}</span>
      </div>

      {!team ? (
        <>
          <p className="hint">{t('team.createHint')}</p>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={() => void run(onCreate)} disabled={busy}>
              <Users size={14} /> {t('team.create')}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="hint">
            {t('team.seats', { used: seats.seats, max: TEAM_MAX_SEATS })}
            {renews ? ` · ${t('team.renews', { date: renews })}` : ''}
          </p>

          <ul className="agent-list" aria-label={t('team.heading')}>
            {members.map((uid) => {
              const owner = uid === team.ownerId
              const label = names[uid] ?? uid.slice(0, 8)
              return (
                <li key={uid} className="agent-card">
                  <span className="agent-avatar" aria-hidden="true">
                    {owner ? <Crown size={16} /> : <Users size={16} />}
                  </span>
                  <div className="agent-main">
                    <span className="agent-name">
                      {label}
                      {uid === currentUid ? ` (${t('team.you')})` : ''}
                    </span>
                    <span className="agent-sub">
                      <span className="agent-kind">
                        {owner ? t('team.owner') : t('team.member')}
                      </span>
                    </span>
                  </div>
                  {isOwner && !owner && (
                    <button
                      className="icon-btn icon-btn--sm"
                      aria-label={`${t('team.revoke')}: ${label}`}
                      disabled={busy}
                      onClick={() => void run(() => onRevoke(uid))}
                    >
                      <X size={14} />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>

          {isOwner ? (
            <>
              {seats.full ? (
                <p className="hint tone-danger">
                  {t('team.seatsFull')} {t('team.seatsFullHint')}
                </p>
              ) : (
                <div className="row">
                  <input
                    className="field"
                    type="email"
                    value={email}
                    placeholder={t('team.addPlaceholder')}
                    aria-label={t('team.addLabel')}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={(e) => setEmail(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void add()
                    }}
                  />
                  <button
                    className="btn"
                    onClick={() => void add()}
                    disabled={busy || !email.trim()}
                  >
                    <UserPlus size={14} /> {t('team.add')}
                  </button>
                </div>
              )}
              <p className="hint">{t('team.revokeHint')}</p>
              {status !== 'active' && (
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn" onClick={() => void run(onActivate)} disabled={busy}>
                    {busy ? t('team.activating') : t('team.activate')}
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className="hint">{t('team.memberOf')}</p>
          )}
        </>
      )}

      {(error || listError) && (
        <p className="hint tone-danger" role="alert">
          {error ?? listError}
        </p>
      )}
      <span className="sr-only" role="status" aria-live="polite">
        {busy ? t('common.working') : ''}
      </span>
    </div>
  )
}
