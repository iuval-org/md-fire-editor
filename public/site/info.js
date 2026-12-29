// The two live figures on /info/. The note is a small model of the real thing:
// every change bumps the version in the etag, and an agent that patches with an
// etag it read before somebody else's change is refused. Messages are the ones
// the CLI prints (`agent/i18n.mjs`).
;(() => {
  const ID = '3f9a1c2b'
  const list = document.getElementById('demo-tasks')
  const log = document.getElementById('demo-log')
  const run = document.getElementById('demo-run')
  const record = document.getElementById('demo-version')
  if (!list || !log || !run || !record) return

  const START = [
    ['Write the runbook', true],
    ['Invite the reviewers', false],
    ['Publish the changelog', false],
  ]
  const EDITS = ['Tell support what changes', 'Thank the beta testers']

  let tasks = START.map(([text, done]) => ({ text, done }))
  let version = 4
  let read = null
  let added = 0

  const body = () => tasks.map((t) => `- [${t.done ? 'x' : ' '}] ${t.text}`).join('\n')

  /** Twelve hex digits of the body, enough to look and behave like the etag. */
  const etag = () => {
    let a = 0x811c9dc5
    let b = 0x1b873593
    for (const c of body()) {
      a = Math.imul(a ^ c.charCodeAt(0), 0x01000193)
      b = Math.imul(b ^ a, 0x5bd1e995)
    }
    const hex = (n) => (n >>> 0).toString(16).padStart(8, '0')
    return `${version}-${(hex(a) + hex(b)).slice(0, 12)}`
  }

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const still = !window.matchMedia || matchMedia('(prefers-reduced-motion: reduce)').matches

  const print = (text, className = '') => {
    const line = document.createElement(className === 'cmd' ? 'b' : 'span')
    line.className = className
    line.textContent = `${text}\n`
    log.append(line)
    log.scrollTop = log.scrollHeight
    return line
  }

  /** A command goes in at typing speed, half a second at most; output is instant. */
  const command = async (text) => {
    const line = print('$ ', 'cmd')
    const step = still ? text.length : Math.ceil(text.length / 30)
    for (let i = step; i < text.length + step; i += step) {
      line.textContent = `$ ${text.slice(0, i)}\n`
      log.scrollTop = log.scrollHeight
      if (!still) await pause(16)
    }
  }

  const bump = () => {
    version += 1
    record.textContent = `v${version}`
    // Restarts the animation when two changes land close together.
    record.classList.remove('bumped')
    void record.offsetWidth
    record.classList.add('bumped')
  }

  const row = (task) => {
    const item = document.createElement('li')
    const label = document.createElement('label')
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = task.done
    box.addEventListener('change', () => {
      task.done = box.checked
      bump()
    })
    const text = document.createElement('span')
    text.textContent = task.text
    label.append(box, text)
    item.append(label)
    return item
  }

  const cat = async () => {
    await command(`firemd cat ${ID} --etag`)
    read = etag()
    print(`${read}\n${body()}`)
  }

  /** One attempt. False when the note moved since the agent last read it. */
  const patch = async (text) => {
    const last = tasks[tasks.length - 1].text
    await command(
      `firemd patch ${ID} --etag ${read} --find '${last}' --replace '${last}\n- [ ] ${text}'`
    )
    if (read !== etag()) {
      print(`stale etag (current ${etag()})`, 'no')
      return false
    }
    const task = { text, done: false }
    tasks.push(task)
    bump()
    read = etag()
    print(`ok ${ID} 1 edits +${`\n- [ ] ${text}`.length} ${read}`, 'yes')
    // Added, not repainted: whoever is on a checkbox keeps the focus.
    const item = row(task)
    item.className = 'landed'
    list.append(item)
    return true
  }

  /** Every press runs alone: the button is off until the agent is done. */
  const busy = async (work) => {
    run.disabled = true
    await work()
    run.disabled = false
  }

  const reset = () =>
    busy(async () => {
      tasks = START.map(([text, done]) => ({ text, done }))
      version = 4
      added = 0
      record.textContent = 'v4'
      log.textContent = ''
      list.replaceChildren(...tasks.map(row))
      run.textContent = "Run the agent's edit"
      await cat()
    })

  run.addEventListener('click', () => {
    if (added === EDITS.length) return reset()
    return busy(async () => {
      while (!(await patch(EDITS[added]))) {
        await pause(700)
        await cat()
        await pause(500)
      }
      added += 1
      run.textContent = added === EDITS.length ? 'Start over' : 'Run another edit'
    })
  })

  reset()
  run.hidden = false

  for (const button of document.querySelectorAll('[data-revoke]')) {
    button.hidden = false
    const row = button.closest('tr')
    const role = row.querySelector('[data-role]')
    const original = role.textContent
    button.addEventListener('click', () => {
      const cut = row.classList.toggle('cut')
      role.textContent = cut ? 'No access' : original
      button.textContent = cut ? 'Undo' : 'Revoke'
    })
  }
})()
