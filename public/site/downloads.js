// The installers are published by scripts/downloads.mjs at build time. If the
// site was deployed from a checkout that had not built the desktop app, there
// is no manifest and the page says so instead of linking to a 404.
;(async () => {
  const box = document.getElementById('installers')
  const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  const add = (parent, tag, className, text) => {
    const node = document.createElement(tag)
    if (className) node.className = className
    node.textContent = text
    parent.append(node)
    return node
  }

  try {
    const response = await fetch('/downloads/downloads.json', { cache: 'no-cache' })
    if (!response.ok) throw new Error(String(response.status))
    const manifest = await response.json()
    const files = Array.isArray(manifest.files) ? manifest.files : []
    if (files.length === 0) throw new Error('no files')

    for (const file of files) {
      const card = add(box, 'div', 'card', '')
      add(card, 'h3', '', `${file.platform} · ${file.arch}`)
      add(card, 'p', 'meta', `Version ${manifest.version}, ${mb(file.size)}`)
      const hash = add(card, 'p', 'meta', '')
      add(hash, 'code', '', `sha256 ${String(file.sha256).slice(0, 16)}…`).title = file.sha256
      const link = add(card, 'a', 'button', `Download ${file.label}`)
      link.href = `/downloads/${file.latest}`
      link.setAttribute('download', file.file)
    }
    document.getElementById('first-open').hidden = false
  } catch {
    document.getElementById('no-build').hidden = false
    // Nothing to get yet: the opening button offers what does work today.
    const get = document.getElementById('get')
    get.textContent = 'Use it in the browser'
    get.href = '/'
  }
})()
