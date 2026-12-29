import { useState } from 'react'
import { Bot, Check, Copy, Download, Pencil, X } from 'lucide-react'
import { roleLabel, type Folder, type Role } from '../lib/notes'
import { cleanAgentName, MAX_AGENT_NAME, type Agent } from '../lib/agents'
import { AGENT_GUIDE_URL, AGENT_PROMPT } from '../lib/agentPrompt'
import { t, useT } from '../i18n/index.ts'
import { DeviceGrantsPanel } from './DeviceGrantsPanel'

interface AgentsPanelProps {
  /** Owner uid used to subscribe to pending headless device grants. */
  uid?: string
  agents: Agent[]
  /** Error del listener de Firestore, si la lista no se pudo leer. */
  error?: string | null
  folders: Folder[]
  onRename: (agentId: string, name: string) => Promise<void>
  onLink: (agentUid: string, folder: Folder, role: Role) => Promise<void>
}

/** "hace 2 min", sin dependencias: la lista es corta y se refresca sola. */
function since(date: Date | null): string {
  if (!date) return t('agents.never')
  const minutes = Math.round((Date.now() - date.getTime()) / 60_000)
  if (minutes < 1) return t('agents.justNow')
  if (minutes < 60) return t('agents.minutesAgo', { count: minutes })
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('agents.hoursAgo', { count: hours })
  const days = Math.round(hours / 24)
  return days === 1 ? t('agents.yesterday') : t('agents.daysAgo', { count: days })
}

/**
 * Los agentes conectados a esta cuenta. Cada sesión de la CLI se registra sola
 * al loguearse con tu cuenta, así que no hay códigos que pegar: acá se ve la
 * lista y se le pone nombre. El nombre también se cambia desde la terminal con
 * `firemd name`.
 *
 * El pareado por uid sigue disponible para el modo `login --agent`, que crea
 * una cuenta anónima aparte en vez de usar la tuya.
 */
export function AgentsPanel({ uid: ownerUid, agents, error: listError, folders, onRename, onLink }: AgentsPanelProps) {
  const t = useT()
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  /**
   * The prompt is the whole onboarding: the agent reads `/agent.md` and asks the
   * user only for what its environment cannot provide. One button, no secret.
   */
  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(AGENT_PROMPT)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError(t('agents.copyFailed'))
    }
  }

  const [uid, setUid] = useState('')
  const [folderId, setFolderId] = useState(folders[0]?.id ?? '')
  const [role, setRole] = useState<Role>('editor')
  const [done, setDone] = useState<string | null>(null)

  const startRename = (agent: Agent) => {
    setEditing(agent.id)
    setDraft(agent.name)
    setError(null)
  }

  const saveRename = async (agentId: string) => {
    const name = cleanAgentName(draft)
    if (!name) {
      setError(t('error.emptyAgentName'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onRename(agentId, name)
      setEditing(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const submitLink = async () => {
    const clean = uid.trim()
    const folder = folders.find((f) => f.id === folderId)
    if (!folder) {
      setError(t('agents.pickFolder'))
      return
    }
    if (!/^[A-Za-z0-9]{16,40}$/.test(clean)) {
      setError(t('agents.uidInvalid'))
      return
    }

    setBusy(true)
    setError(null)
    try {
      await onLink(clean, folder, role)
      setDone(
        t('agents.linked', {
          action: role === 'editor' ? t('agents.actionEdit') : t('agents.actionRead'),
          folder: folder.name,
        })
      )
      setUid('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="agents-panel-root">
      <p className="share-hint-box">
        {t('agents.intro')}{' '}
        <a href={AGENT_GUIDE_URL} target="_blank" rel="noreferrer">
          firemd.app/agent.md
        </a>
        .
      </p>

      {/* The other half of the tab: notes on a desktop or phone without an
          agent. It sits above the prompt because it is the shorter path —
          install, sign in, done — and the prompt is the longer one. */}
      <section className="agent-prompt" aria-labelledby="agent-sync-title">
        <p id="agent-sync-title" className="agent-prompt-title">
          {t('agents.syncTitle')}
        </p>
        <p className="hint">{t('agents.syncApp')}</p>
        <div className="row">
          <a className="btn ghost" href="/downloads/" target="_blank" rel="noreferrer">
            <Download size={14} /> {t('agents.syncAppLink')}
          </a>
        </div>
      </section>

      {listError && (
        <p className="hint tone-danger">
          {t('agents.listError', { message: listError })}
        </p>
      )}

      {ownerUid && <DeviceGrantsPanel uid={ownerUid} folders={folders} />}

      {agents.length === 0 ? (
        <p className="hint">
          {t('agents.empty')}
        </p>
      ) : (
        <ul className="agent-list">
          {agents.map((agent) => (
            <li key={agent.id} className="agent-card">
              <span className="agent-avatar" aria-hidden="true">
                <Bot size={16} />
              </span>
              {editing === agent.id ? (
                <div className="agent-edit">
                  <input
                    className="field"
                    value={draft}
                    maxLength={MAX_AGENT_NAME}
                    aria-label={t('agents.nameOf', { name: agent.name })}
                    autoFocus
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void saveRename(agent.id)
                      if (e.key === 'Escape') setEditing(null)
                    }}
                  />
                  <button
                    className="icon-btn"
                    onClick={() => void saveRename(agent.id)}
                    disabled={busy}
                    aria-label={t('agents.saveName')}
                  >
                    <Check size={16} />
                  </button>
                  <button className="icon-btn" onClick={() => setEditing(null)} aria-label={t('common.cancel')}>
                    <X size={16} />
                  </button>
                </div>
              ) : (
                <>
                  <div className="agent-main">
                    <span className="agent-name">{agent.name}</span>
                    <span className="agent-sub">
                      <span className="agent-kind">{agent.kind}</span>
                      <span className="agent-meta">{since(agent.lastSeenAt)}</span>
                    </span>
                  </div>
                  <button
                    className="icon-btn icon-btn--sm"
                    onClick={() => startRename(agent)}
                    aria-label={t('agents.renameOf', { name: agent.name })}
                  >
                    <Pencil size={14} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <section className="agent-prompt" aria-labelledby="agent-prompt-title">
        <p id="agent-prompt-title" className="agent-prompt-title">
          {t('agents.giveTitle')}
        </p>
        <p className="hint">{t('agents.giveHelp')}</p>
        <pre className="agent-prompt-text">{AGENT_PROMPT}</pre>
        <div className="row">
          <button className="btn" onClick={() => void copyPrompt()}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {t('agents.copyPrompt')}
          </button>
          <span className="sr-only" role="status" aria-live="polite">
            {copied ? t('agents.copied') : ''}
          </span>
        </div>
      </section>

      <details className="agent-anon">
        <summary>{t('agents.anonTitle')}</summary>
        <p className="hint">
          {t('agents.anonHelp')}
        </p>

        <label className="hint" htmlFor="agent-uid">
          {t('agents.uidLabel')}
        </label>
        <input
          id="agent-uid"
          className="field"
          placeholder={t('agents.uidPlaceholder')}
          value={uid}
          onChange={(e) => setUid(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />

        <div className="row">
          <select
            className="field"
            value={folderId}
            aria-label={t('agents.folder')}
            onChange={(e) => setFolderId(e.target.value)}
          >
            {folders.length === 0 && <option value="">{t('agents.createFolderFirst')}</option>}
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
              </option>
            ))}
          </select>
          <select
            className="role-select"
            value={role}
            aria-label={t('agents.role')}
            onChange={(e) => setRole(e.target.value as Role)}
          >
            <option value="viewer">{roleLabel('viewer')}</option>
            <option value="editor">{roleLabel('editor')}</option>
          </select>
        </div>

        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={() => void submitLink()} disabled={busy || !uid.trim()}>
            <Bot size={14} /> {t('agents.link')}
          </button>
        </div>

        {done && <p className="hint tone-ok">{done}</p>}
      </details>

      {error && <p className="hint tone-danger">{error}</p>}
    </div>
  )
}
